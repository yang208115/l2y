import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';
import type { Hono } from 'hono';
import { resolveInWorkspace } from '../../tools/fs.js';
import {
  isLikelyBinaryBuffer,
  MAX_PATCH_CHARS_PER_FILE,
  MAX_UNTRACKED_DIFF_BYTES,
  validateWorkspaceDir,
  type GitDiffScope,
  type GitFileStatus,
  type WorkbenchGitDiffFile,
  type WorkbenchGitDiffResponse,
} from './types-and-guards.js';

const execFileAsync = promisify(execFile);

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

export async function synthesizeUntrackedFileDiff(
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

export function stripRepoPrefix(gitPath: string, repoPrefix: string): string | null {
  const norm = gitPath.replaceAll('\\', '/');
  if (!repoPrefix) return norm;
  if (norm.startsWith(repoPrefix)) {
    return norm.slice(repoPrefix.length);
  }
  return null;
}

export interface PorcelainItem {
  x: string;
  y: string;
  path: string;
  oldPath?: string;
}

export function parsePorcelainZ(stdout: string): PorcelainItem[] {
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

export function registerWorkbenchGitDiffRoutes(app: Hono): void {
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
    } else {
      // Before the first commit, compare directly against the repository's empty tree.
      let base = 'HEAD';
      if (!hasHead) {
        const { stdout } = await execFileAsync('git', ['hash-object', '-t', 'tree', os.devNull], {
          cwd: workspaceRoot,
          timeout: 3000,
        });
        base = stdout.trim();
      }
      const { stdout } = await execFileAsync(
        'git',
        ['-c', 'core.quotepath=false', 'diff', base, '--relative', '--no-color', '--unified=3', '--', '.'],
        { cwd: workspaceRoot, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 },
      );
      rawDiff = stdout;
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

      const initialAdd = scope === 'all' && !hasHead && item.x === 'A' && item.y === 'M';
      const codeChar = scope === 'staged' || initialAdd || item.y === ' ' ? item.x : item.y;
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
}
