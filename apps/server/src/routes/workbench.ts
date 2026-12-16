import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Hono, type Context } from 'hono';
import { inferMimeType } from '../core/artifacts.js';
import type { TerminalManager } from '../core/terminal.js';
import { isLoopbackHost } from '../siwc/constants.js';
import { resolveInWorkspace } from '../tools/fs.js';

const execFileAsync = promisify(execFile);

const MAX_FILE_READ_BYTES = 2 * 1024 * 1024;
const MAX_UNTRACKED_DIFF_BYTES = 256 * 1024;
const MAX_PATCH_CHARS_PER_FILE = 120 * 1024;
const SEARCH_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.l2y',
  'dist',
  '.next',
  '.venv',
  '.turbo',
  'coverage',
]);

const IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
]);

export interface WorkbenchTreeEntry {
  name: string;
  path: string;
  absPath: string;
  kind: 'directory' | 'file';
  size?: number;
}

export interface WorkbenchFilePayload {
  path: string;
  absPath: string;
  name: string;
  size: number;
  mtimeMs: number;
  mimeType: string;
  isBinary: boolean;
  isImage: boolean;
  isPdf?: boolean;
  inWorkspace?: boolean;
  readOnly?: boolean;
  content: string;
  truncated: boolean;
  lineCount: number;
}

export type GitDiffScope = 'all' | 'unstaged' | 'staged';
export type GitFileStatus = 'M' | 'A' | 'D' | 'R' | 'U' | 'C';

export interface WorkbenchGitDiffFile {
  path: string;
  oldPath?: string;
  status: GitFileStatus;
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
  isBinary: boolean;
  patch: string;
}

export interface WorkbenchGitDiffResponse {
  isGitRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  scope: GitDiffScope;
  totalAdditions: number;
  totalDeletions: number;
  files: WorkbenchGitDiffFile[];
}

export interface WorkbenchRoutesOptions {
  available: boolean;
  terminals: TerminalManager;
}

function isAllowedLocalRequest(c: Context): boolean {
  const secFetchSite = c.req.header('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;

  const origin = c.req.header('origin')?.trim();
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (!isLoopbackHost(parsed.hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, 8192);
  return sample.includes(0);
}

function validateWorkspaceDir(rawWorkspace?: string): string {
  const trimmed = rawWorkspace?.trim() || '';
  if (!trimmed) {
    throw new Error('请先为当前会话绑定本地工作区目录');
  }
  const resolved = path.resolve(trimmed);
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) {
    throw new Error(`工作区目录不存在：${resolved}`);
  }
  return resolved;
}

function resolveStrictLocalPath(rawPath?: string): string | null {
  if (!rawPath || /[\0\r\n]/.test(rawPath)) return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const home = os.homedir();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(path.join(home, trimmed.slice(2)));
  }
  if (!path.isAbsolute(trimmed)) return null;
  return path.resolve(trimmed);
}

async function readWorkbenchFilePayload(options: {
  absPath: string;
  displayPath: string;
  stat: fs.Stats;
  inWorkspace: boolean;
  readOnly: boolean;
}): Promise<WorkbenchFilePayload> {
  const { absPath, displayPath, stat, inWorkspace, readOnly } = options;
  const name = path.basename(absPath);
  const mimeType = inferMimeType(absPath);
  const isImage = IMAGE_MIMES.has(mimeType) && mimeType !== 'image/svg+xml';
  const isPdf = mimeType === 'application/pdf';

  if (isImage || isPdf) {
    return {
      path: displayPath,
      absPath,
      name,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      mimeType,
      isBinary: true,
      isImage,
      isPdf,
      inWorkspace,
      readOnly,
      content: '',
      truncated: false,
      lineCount: 0,
    };
  }

  const probeLen = Math.min(stat.size, 8192);
  const handle = await fs.promises.open(absPath, 'r');
  try {
    const probe = Buffer.alloc(probeLen);
    if (probeLen > 0) {
      await handle.read(probe, 0, probeLen, 0);
    }

    if (isLikelyBinaryBuffer(probe)) {
      return {
        path: displayPath,
        absPath,
        name,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        mimeType,
        isBinary: true,
        isImage: false,
        isPdf: false,
        inWorkspace,
        readOnly,
        content: '',
        truncated: false,
        lineCount: 0,
      };
    }

    const readLen = Math.min(stat.size, MAX_FILE_READ_BYTES);
    let buf = probe;
    if (readLen > probeLen) {
      buf = Buffer.alloc(readLen);
      probe.copy(buf, 0, 0, probeLen);
      await handle.read(buf, probeLen, readLen - probeLen, probeLen);
    }

    const content = buf.toString('utf8');
    const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;
    return {
      path: displayPath,
      absPath,
      name,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      mimeType,
      isBinary: false,
      isImage: mimeType === 'image/svg+xml',
      isPdf: false,
      inWorkspace,
      readOnly,
      content,
      truncated: stat.size > MAX_FILE_READ_BYTES,
      lineCount,
    };
  } finally {
    await handle.close();
  }
}

interface ParsedUnifiedFileDiff {
  oldPath?: string;
  newPath: string;
  additions: number;
  deletions: number;
  isBinary: boolean;
  patch: string;
}

function stripDiffPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  let cleaned = raw.trim();
  if (cleaned.startsWith('"') && cleaned.endsWith('"')) {
    try {
      cleaned = JSON.parse(cleaned) as string;
    } catch {
      cleaned = cleaned.slice(1, -1);
    }
  }
  if (cleaned === '/dev/null') return cleaned;
  if (cleaned.startsWith(prefix)) return cleaned.slice(2);
  return cleaned;
}

export function parseUnifiedGitDiff(rawDiff: string): Map<string, ParsedUnifiedFileDiff> {
  const map = new Map<string, ParsedUnifiedFileDiff>();
  if (!rawDiff.trim()) return map;

  const chunks = rawDiff.split(/^diff --git /m);
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const fullBlock = `diff --git ${chunk}`;
    const lines = fullBlock.split('\n');
    const headerMatch = /^diff --git a\/(.+?) b\/(.+)$/.exec(lines[0] ?? '');

    let oldPath = headerMatch ? headerMatch[1] : undefined;
    let newPath = headerMatch ? headerMatch[2] : '';
    let additions = 0;
    let deletions = 0;
    let isBinary = false;
    let inHunk = false;
    const patchLines: string[] = [];

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (!inHunk) {
        if (line.startsWith('rename from ')) {
          oldPath = line.slice('rename from '.length).trim();
          continue;
        }
        if (line.startsWith('rename to ')) {
          newPath = line.slice('rename to '.length).trim();
          continue;
        }
        if (line.startsWith('--- ')) {
          const parsed = stripDiffPrefix(line.slice(4), 'a/');
          if (parsed !== '/dev/null') oldPath = parsed;
          continue;
        }
        if (line.startsWith('+++ ')) {
          const parsed = stripDiffPrefix(line.slice(4), 'b/');
          if (parsed !== '/dev/null') newPath = parsed;
          continue;
        }
        if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
          isBinary = true;
          continue;
        }
        if (line.startsWith('@@ ')) {
          inHunk = true;
          patchLines.push(line);
          continue;
        }
      } else {
        if (line.startsWith('@@ ')) {
          patchLines.push(line);
        } else if (line.startsWith('+')) {
          additions++;
          patchLines.push(line);
        } else if (line.startsWith('-')) {
          deletions++;
          patchLines.push(line);
        } else if (line.startsWith(' ') || line.startsWith('\\')) {
          patchLines.push(line);
        }
      }
    }

    const key = newPath || oldPath || '';
    if (!key) continue;

    let patch = patchLines.join('\n').trimEnd();
    if (patch.length > MAX_PATCH_CHARS_PER_FILE) {
      patch = `${patch.slice(0, MAX_PATCH_CHARS_PER_FILE)}\n... (diff truncated)`;
    }

    map.set(key, {
      oldPath: oldPath && oldPath !== key ? oldPath : undefined,
      newPath: key,
      additions,
      deletions,
      isBinary,
      patch,
    });
  }

  return map;
}

async function synthesizeUntrackedFileDiff(
  workspaceRoot: string,
  relPath: string,
): Promise<{ additions: number; isBinary: boolean; patch: string }> {
  const absPath = resolveInWorkspace(workspaceRoot, relPath);
  const stat = await fs.promises.stat(absPath).catch(() => null);
  if (!stat || !stat.isFile()) {
    return { additions: 0, isBinary: false, patch: '' };
  }
  if (stat.size > MAX_UNTRACKED_DIFF_BYTES) {
    return {
      additions: 0,
      isBinary: false,
      patch: `@@ -0,0 +1,1 @@\n+... (new file ${Math.round(stat.size / 1024)} KiB; open in File tab to view full contents)`,
    };
  }
  const buf = await fs.promises.readFile(absPath);
  if (isLikelyBinaryBuffer(buf)) {
    return { additions: 0, isBinary: true, patch: '' };
  }
  const text = buf.toString('utf8');
  if (!text) {
    return { additions: 0, isBinary: false, patch: '' };
  }
  const rawLines = text.replace(/\r\n/g, '\n').split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '' && text.endsWith('\n')) {
    rawLines.pop();
  }
  const additions = rawLines.length;
  let patch = [
    `@@ -0,0 +1,${additions} @@`,
    ...rawLines.map((line) => `+${line}`),
  ].join('\n');
  if (patch.length > MAX_PATCH_CHARS_PER_FILE) {
    patch = `${patch.slice(0, MAX_PATCH_CHARS_PER_FILE)}\n... (diff truncated)`;
  }
  return { additions, isBinary: false, patch };
}

function stripRepoPrefix(gitPath: string, repoPrefix: string): string | null {
  const norm = gitPath.replaceAll('\\', '/');
  if (!repoPrefix) return norm;
  if (norm.startsWith(repoPrefix)) {
    return norm.slice(repoPrefix.length);
  }
  return null;
}

interface PorcelainItem {
  x: string;
  y: string;
  path: string;
  oldPath?: string;
}

function parsePorcelainZ(stdout: string): PorcelainItem[] {
  const tokens = stdout.split('\0');
  const items: PorcelainItem[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = tokens[i + 1] || undefined;
      if (origPath !== undefined) i++;
      items.push({ x, y, path: filePath, oldPath: origPath });
    } else {
      items.push({ x, y, path: filePath });
    }
  }
  return items;
}

export function createWorkbenchRoutes(options: WorkbenchRoutesOptions): Hono {
  const app = new Hono();

  app.use('*', async (c, next) => {
    if (!options.available) {
      return c.json(
        {
          error: '工作台本地能力仅在回环地址（127.0.0.1）模式下可用',
          code: 'LOOPBACK_ONLY',
        },
        403,
      );
    }
    if (!isAllowedLocalRequest(c)) {
      return c.json({ error: '禁止跨站访问本地工作台接口', code: 'FORBIDDEN_ORIGIN' }, 403);
    }
    await next();
  });

  app.get('/tree', async (c) => {
    let workspaceRoot: string;
    try {
      workspaceRoot = validateWorkspaceDir(c.req.query('workspacePath'));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '无效工作区路径' }, 400);
    }

    const relDir = c.req.query('dir')?.trim() || '.';
    const includeGit = c.req.query('includeGit') === '1';

    let targetDir: string;
    try {
      targetDir = resolveInWorkspace(workspaceRoot, relDir);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '目录越界' }, 400);
    }

    const stat = await fs.promises.stat(targetDir).catch(() => null);
    if (!stat?.isDirectory()) {
      return c.json({ error: `目录不存在：${relDir}` }, 404);
    }

    const dirEntries = await fs.promises.readdir(targetDir, { withFileTypes: true }).catch(() => null);
    if (!dirEntries) {
      return c.json({ error: `无法读取目录：${relDir}` }, 400);
    }

    const entries: WorkbenchTreeEntry[] = [];
    for (const entry of dirEntries) {
      if (!includeGit && entry.name === '.git') continue;
      const fullPath = path.join(targetDir, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      let size: number | undefined;

      if (entry.isSymbolicLink()) {
        const linked = await fs.promises.stat(fullPath).catch(() => null);
        if (!linked) continue;
        // Verify symlink target remains inside workspace boundary.
        try {
          resolveInWorkspace(workspaceRoot, path.relative(workspaceRoot, fullPath));
        } catch {
          continue;
        }
        isDir = linked.isDirectory();
        isFile = linked.isFile();
        if (isFile) size = linked.size;
      } else if (isFile) {
        const fstat = await fs.promises.stat(fullPath).catch(() => null);
        size = fstat?.size;
      }

      if (!isDir && !isFile) continue;

      const relPath = path.relative(workspaceRoot, fullPath).replaceAll(path.sep, '/');
      entries.push({
        name: entry.name,
        path: relPath,
        absPath: fullPath,
        kind: isDir ? 'directory' : 'file',
        ...(size !== undefined ? { size } : {}),
      });
    }

    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });

    return c.json({
      workspacePath: workspaceRoot,
      workspaceName: path.basename(workspaceRoot) || workspaceRoot,
      dir: relDir === '.' ? '' : relDir.replaceAll('\\', '/'),
      entries,
    });
  });

  app.get('/files/search', async (c) => {
    let workspaceRoot: string;
    try {
      workspaceRoot = validateWorkspaceDir(c.req.query('workspacePath'));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '无效工作区路径' }, 400);
    }

    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    const limit = Math.min(80, Math.max(5, Number(c.req.query('limit')) || 40));
    const matches: Array<{ path: string; name: string }> = [];
    let visitedDirs = 0;

    const walk = async (dir: string): Promise<void> => {
      if (matches.length >= limit || visitedDirs > 600) return;
      visitedDirs++;
      const list = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
      list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
      for (const entry of list) {
        if (matches.length >= limit) return;
        if (SEARCH_IGNORED_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const rel = path.relative(workspaceRoot, full).replaceAll(path.sep, '/');
          if (!q || rel.toLowerCase().includes(q)) {
            matches.push({ path: rel, name: entry.name });
          }
        }
      }
    };

    await walk(workspaceRoot);
    return c.json({ files: matches });
  });

  app.get('/file', async (c) => {
    let workspaceRoot: string;
    try {
      workspaceRoot = validateWorkspaceDir(c.req.query('workspacePath'));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '无效工作区路径' }, 400);
    }

    const rawRel = c.req.query('path')?.trim();
    if (!rawRel) {
      return c.json({ error: '缺少文件路径参数 path' }, 400);
    }

    let absPath: string;
    try {
      absPath = resolveInWorkspace(workspaceRoot, rawRel);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '文件路径越界' }, 400);
    }

    const stat = await fs.promises.stat(absPath).catch(() => null);
    if (!stat) {
      return c.json({ error: `文件不存在：${rawRel}` }, 404);
    }
    if (!stat.isFile()) {
      return c.json({ error: `该路径不是普通文件：${rawRel}` }, 400);
    }

    const relPath = path.relative(workspaceRoot, absPath).replaceAll(path.sep, '/');
    const payload = await readWorkbenchFilePayload({
      absPath,
      displayPath: relPath,
      stat,
      inWorkspace: true,
      readOnly: false,
    });
    return c.json(payload);
  });

  app.get('/local-file', async (c) => {
    const absPath = resolveStrictLocalPath(c.req.query('path'));
    if (!absPath) {
      return c.json({ error: '请提供有效的本地绝对路径', code: 'INVALID_PATH' }, 400);
    }

    const stat = await fs.promises.stat(absPath).catch(() => null);
    if (!stat) {
      return c.json({ error: `文件不存在：${absPath}`, code: 'NOT_FOUND' }, 404);
    }
    if (stat.isDirectory()) {
      return c.json({ error: `该路径是目录：${absPath}`, code: 'IS_DIRECTORY' }, 400);
    }
    if (!stat.isFile()) {
      return c.json({ error: `该路径不是普通文件：${absPath}`, code: 'NOT_A_FILE' }, 400);
    }

    try {
      await fs.promises.access(absPath, fs.constants.R_OK);
    } catch {
      return c.json({ error: `无权读取文件：${absPath}`, code: 'ACCESS_DENIED' }, 403);
    }

    let inWorkspace = false;
    let readOnly = true;
    let displayPath = absPath;

    const rawWorkspace = c.req.query('workspacePath')?.trim();
    if (rawWorkspace) {
      const resolvedWs = path.resolve(rawWorkspace);
      const wsStat = await fs.promises.stat(resolvedWs).catch(() => null);
      if (wsStat?.isDirectory()) {
        try {
          const [realRoot, realAbs] = await Promise.all([
            fs.promises.realpath(resolvedWs),
            fs.promises.realpath(absPath),
          ]);
          const rel = path.relative(realRoot, realAbs);
          if (rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)) {
            inWorkspace = true;
            readOnly = false;
            displayPath = rel.replaceAll(path.sep, '/');
          }
        } catch {
          // Treat as external read-only file if realpath resolution fails.
        }
      }
    }

    const payload = await readWorkbenchFilePayload({
      absPath,
      displayPath,
      stat,
      inWorkspace,
      readOnly,
    });
    return c.json(payload);
  });

  app.put('/file', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      workspacePath?: unknown;
      path?: unknown;
      content?: unknown;
    } | null;

    if (!body || typeof body.path !== 'string' || typeof body.content !== 'string') {
      return c.json({ error: '请求参数格式无效' }, 400);
    }

    let workspaceRoot: string;
    try {
      workspaceRoot = validateWorkspaceDir(
        typeof body.workspacePath === 'string' ? body.workspacePath : undefined,
      );
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '无效工作区路径' }, 400);
    }

    let absPath: string;
    try {
      absPath = resolveInWorkspace(workspaceRoot, body.path);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '文件路径越界' }, 400);
    }

    await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
    await fs.promises.writeFile(absPath, body.content, 'utf8');
    const stat = await fs.promises.stat(absPath);
    return c.json({
      ok: true,
      path: path.relative(workspaceRoot, absPath).replaceAll(path.sep, '/'),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  });

  app.get('/git-diff', async (c) => {
    let workspaceRoot: string;
    try {
      workspaceRoot = validateWorkspaceDir(c.req.query('workspacePath'));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '无效工作区路径' }, 400);
    }

    const rawScope = c.req.query('scope');
    const scope: GitDiffScope =
      rawScope === 'staged' || rawScope === 'unstaged' ? rawScope : 'all';

    let isGitRepo = false;
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: workspaceRoot,
        timeout: 5000,
      });
      isGitRepo = stdout.trim() === 'true';
    } catch {
      isGitRepo = false;
    }

    if (!isGitRepo) {
      const empty: WorkbenchGitDiffResponse = {
        isGitRepo: false,
        branch: null,
        ahead: 0,
        behind: 0,
        scope,
        totalAdditions: 0,
        totalDeletions: 0,
        files: [],
      };
      return c.json(empty);
    }

    const branch = await execFileAsync('git', ['symbolic-ref', '--short', 'HEAD'], {
      cwd: workspaceRoot,
      timeout: 3000,
    })
      .then((res) => res.stdout.trim())
      .catch(async () =>
        execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
          cwd: workspaceRoot,
          timeout: 3000,
        })
          .then((res) => res.stdout.trim())
          .catch(() => 'HEAD'),
      );

    let ahead = 0;
    let behind = 0;
    try {
      const { stdout: counts } = await execFileAsync(
        'git',
        ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'],
        { cwd: workspaceRoot, timeout: 3000 },
      );
      const parts = counts.trim().split(/\s+/);
      if (parts.length === 2) {
        ahead = Number(parts[0]) || 0;
        behind = Number(parts[1]) || 0;
      }
    } catch {
      /* No upstream configured. */
    }

    const repoPrefix = await execFileAsync('git', ['rev-parse', '--show-prefix'], {
      cwd: workspaceRoot,
      timeout: 3000,
    })
      .then((res) => res.stdout.trim().replaceAll('\\', '/'))
      .catch(() => '');

    const { stdout: porcelainOut } = await execFileAsync(
      'git',
      ['status', '--porcelain=v1', '-z', '-uall', '--', '.'],
      {
        cwd: workspaceRoot,
        timeout: 8000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    const statusItems = parsePorcelainZ(porcelainOut);

    let hasHead = true;
    try {
      await execFileAsync('git', ['rev-parse', '--verify', 'HEAD'], {
        cwd: workspaceRoot,
        timeout: 3000,
      });
    } catch {
      hasHead = false;
    }

    let rawDiff = '';
    if (scope === 'staged') {
      const { stdout } = await execFileAsync(
        'git',
        ['-c', 'core.quotepath=false', 'diff', '--cached', '--relative', '--no-color', '--unified=3', '--', '.'],
        { cwd: workspaceRoot, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 },
      );
      rawDiff = stdout;
    } else if (scope === 'unstaged') {
      const { stdout } = await execFileAsync(
        'git',
        ['-c', 'core.quotepath=false', 'diff', '--relative', '--no-color', '--unified=3', '--', '.'],
        {
          cwd: workspaceRoot,
          timeout: 10_000,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      rawDiff = stdout;
    } else if (hasHead) {
      const { stdout } = await execFileAsync(
        'git',
        ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--relative', '--no-color', '--unified=3', '--', '.'],
        { cwd: workspaceRoot, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 },
      );
      rawDiff = stdout;
    } else {
      const [{ stdout: stagedOut }, { stdout: unstagedOut }] = await Promise.all([
        execFileAsync(
          'git',
          ['-c', 'core.quotepath=false', 'diff', '--cached', '--relative', '--no-color', '--unified=3', '--', '.'],
          {
            cwd: workspaceRoot,
            timeout: 10_000,
            maxBuffer: 16 * 1024 * 1024,
          },
        ),
        execFileAsync(
          'git',
          ['-c', 'core.quotepath=false', 'diff', '--relative', '--no-color', '--unified=3', '--', '.'],
          {
            cwd: workspaceRoot,
            timeout: 10_000,
            maxBuffer: 16 * 1024 * 1024,
          },
        ),
      ]);
      rawDiff = `${stagedOut}\n${unstagedOut}`;
    }

    const parsedDiffs = parseUnifiedGitDiff(rawDiff);
    const files: WorkbenchGitDiffFile[] = [];

    for (const item of statusItems) {
      const relPath = stripRepoPrefix(item.path, repoPrefix);
      if (!relPath) continue;
      const relOldPath = item.oldPath
        ? (stripRepoPrefix(item.oldPath, repoPrefix) ?? item.oldPath)
        : undefined;

      const isUntracked = item.x === '?' && item.y === '?';
      const isStaged = item.x !== ' ' && item.x !== '?';
      const isUnstaged = (item.y !== ' ' && item.y !== '?') || isUntracked;

      if (scope === 'staged' && !isStaged) continue;
      if (scope === 'unstaged' && !isUnstaged) continue;

      if (isUntracked) {
        const synth = await synthesizeUntrackedFileDiff(workspaceRoot, relPath);
        files.push({
          path: relPath,
          status: 'U',
          staged: false,
          unstaged: true,
          additions: synth.additions,
          deletions: 0,
          isBinary: synth.isBinary,
          patch: synth.patch,
        });
        continue;
      }

      const codeChar = scope === 'staged' ? item.x : item.y !== ' ' ? item.y : item.x;
      let status: GitFileStatus = 'M';
      if (codeChar === 'A') status = 'A';
      else if (codeChar === 'D') status = 'D';
      else if (codeChar === 'R') status = 'R';
      else if (codeChar === 'C') status = 'C';

      const diffEntry = parsedDiffs.get(relPath);
      files.push({
        path: relPath,
        oldPath: relOldPath ?? diffEntry?.oldPath,
        status,
        staged: isStaged,
        unstaged: isUnstaged,
        additions: diffEntry?.additions ?? 0,
        deletions: diffEntry?.deletions ?? 0,
        isBinary: diffEntry?.isBinary ?? false,
        patch: diffEntry?.patch ?? '',
      });
    }

    let totalAdditions = 0;
    let totalDeletions = 0;
    for (const file of files) {
      totalAdditions += file.additions;
      totalDeletions += file.deletions;
    }

    const response: WorkbenchGitDiffResponse = {
      isGitRepo: true,
      branch,
      ahead,
      behind,
      scope,
      totalAdditions,
      totalDeletions,
      files,
    };
    return c.json(response);
  });

  app.get('/terminals', (c) => {
    const workspacePath = c.req.query('workspacePath');
    return c.json({ sessions: options.terminals.list(workspacePath) });
  });

  app.post('/terminals', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      workspacePath?: unknown;
      cols?: unknown;
      rows?: unknown;
      title?: unknown;
    };
    const session = await options.terminals.create({
      workspacePath: typeof body?.workspacePath === 'string' ? body.workspacePath : undefined,
      cols: typeof body?.cols === 'number' ? body.cols : undefined,
      rows: typeof body?.rows === 'number' ? body.rows : undefined,
      title: typeof body?.title === 'string' ? body.title : undefined,
    });
    return c.json({ session }, 201);
  });

  app.delete('/terminals/:id', (c) => {
    const removed = options.terminals.kill(c.req.param('id'));
    if (!removed) {
      return c.json({ error: '终端会话不存在或已关闭' }, 404);
    }
    return c.json({ ok: true });
  });

  return app;
}
