import fs from 'node:fs';
import path from 'node:path';
import type { Hono } from 'hono';
import { inferMimeType } from '../../core/artifacts.js';
import { resolveInWorkspace } from '../../tools/fs.js';
import {
  IMAGE_MIMES,
  isLikelyBinaryBuffer,
  MAX_FILE_READ_BYTES,
  resolveStrictLocalPath,
  SEARCH_IGNORED_DIRS,
  validateWorkspaceDir,
  type WorkbenchFilePayload,
  type WorkbenchTreeEntry,
} from './types-and-guards.js';

export async function readWorkbenchFilePayload(options: {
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

export function registerWorkbenchFileRoutes(app: Hono): void {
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
}
