import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  HASH_BATCH_SIZE,
  isSensitiveFilePath,
  MAX_SNAPSHOT_FILE_BYTES,
  ZERO_OID,
  type DiffTreeEntry,
  type GitRepoInfo,
  type GitTreeSnapshot,
  type SpecialFileEntry,
} from './mime-and-types.js';
import { hashFileBounded, hashString } from './non-git-snapshot.js';

const execFileAsync = promisify(execFile);

export async function git(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  maxBuffer = 2 * 1024 * 1024,
): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, env, timeout: 10_000, maxBuffer });
  return stdout;
}

export function gitWithStdin(
  cwd: string,
  args: string[],
  stdinData: string,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      { cwd, env, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
    child.stdin?.end(stdinData);
  });
}

export async function probeGitRepo(canonicalCwd: string): Promise<GitRepoInfo | null> {
  try {
    const [topOut, gitDirOut, commonDirOut, prefixOut] = await Promise.all([
      git(canonicalCwd, ['rev-parse', '--show-toplevel']),
      git(canonicalCwd, ['rev-parse', '--git-dir']),
      git(canonicalCwd, ['rev-parse', '--git-common-dir']),
      git(canonicalCwd, ['rev-parse', '--show-prefix']),
    ]);
    const repoTopLevel = fs.realpathSync(topOut.replace(/\r?\n$/, ''));
    const gitDir = fs.realpathSync(path.resolve(canonicalCwd, gitDirOut.replace(/\r?\n$/, '')));
    const commonDir = fs.realpathSync(path.resolve(canonicalCwd, commonDirOut.replace(/\r?\n$/, '')));
    const objectsDir = path.join(commonDir, 'objects');
    const repoPrefix = prefixOut.replace(/\r?\n$/, '');
    return { workspacePath: canonicalCwd, repoTopLevel, gitDir, objectsDir, repoPrefix };
  } catch {
    return null;
  }
}

export function buildGitSnapshotEnv(
  repoInfo: GitRepoInfo,
  tempIndexPath: string,
  tempObjectsDir: string,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_DIR: repoInfo.gitDir,
    GIT_WORK_TREE: repoInfo.repoTopLevel,
    GIT_INDEX_FILE: tempIndexPath,
    GIT_OBJECT_DIRECTORY: tempObjectsDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: repoInfo.objectsDir,
  };
}

export function toWorkspaceRelative(repoRel: string, repoPrefix: string): string | undefined {
  if (!repoPrefix) return repoRel;
  if (!repoRel.startsWith(repoPrefix)) return undefined;
  return repoRel.slice(repoPrefix.length);
}

export async function buildGitTreeSnapshot(
  repoInfo: GitRepoInfo,
  tempDir: string,
  tempObjectsDir: string,
  indexFileName: string,
): Promise<GitTreeSnapshot> {
  const tempIndexPath = path.join(tempDir, indexFileName);
  const realIndexPath = path.join(repoInfo.gitDir, 'index');
  if (fs.existsSync(realIndexPath)) {
    fs.copyFileSync(realIndexPath, tempIndexPath);
  } else {
    fs.rmSync(tempIndexPath, { force: true });
  }

  // Read-only status against the real worktree/index without modifying or locking the real index.
  const [statusOut, cachedOut] = await Promise.all([
    git(repoInfo.workspacePath, [
      '--no-optional-locks',
      'status',
      '--porcelain=v2',
      '-z',
      '--no-renames',
      '--untracked-files=all',
      '--',
      '.',
    ]),
    git(repoInfo.workspacePath, ['--no-optional-locks', 'ls-files', '-z', '-v', '--stage', '--full-name', '--', '.']),
  ]);

  const dirtyWorktreeRepoPaths = new Set<string>();
  const unmergedRepoPaths = new Set<string>();
  const untrackedRepoPaths = new Set<string>();
  const untrackedSet = new Set<string>();

  const tokens = statusOut.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith('? ')) {
      const repoRel = token.slice(2);
      const wsRel = toWorkspaceRelative(repoRel, repoInfo.repoPrefix);
      if (wsRel) {
        untrackedRepoPaths.add(repoRel);
        untrackedSet.add(wsRel);
      }
      continue;
    }
    if (token.startsWith('1 ')) {
      const fields = token.split(' ');
      const xy = fields[1] ?? '..';
      const repoRel = fields.slice(8).join(' ');
      if (xy[1] !== '.' && toWorkspaceRelative(repoRel, repoInfo.repoPrefix)) {
        dirtyWorktreeRepoPaths.add(repoRel);
      }
      continue;
    }
    if (token.startsWith('2 ')) {
      const fields = token.split(' ');
      const xy = fields[1] ?? '..';
      const repoRel = fields.slice(9).join(' ');
      if (xy[1] !== '.' && toWorkspaceRelative(repoRel, repoInfo.repoPrefix)) {
        dirtyWorktreeRepoPaths.add(repoRel);
      }
      // Consume the extra original-path NUL token even with --no-renames if emitted.
      i++;
      continue;
    }
    if (token.startsWith('u ')) {
      const fields = token.split(' ');
      const repoRel = fields.slice(10).join(' ');
      if (toWorkspaceRelative(repoRel, repoInfo.repoPrefix)) {
        unmergedRepoPaths.add(repoRel);
        dirtyWorktreeRepoPaths.add(repoRel);
      }
    }
  }

  // A scoped diff can still be useful when the tree is not a full review target.
  let complete = repoInfo.repoTopLevel === repoInfo.workspacePath && !repoInfo.repoPrefix
    && !unmergedRepoPaths.size && !cachedOut.includes('\uFFFD') && !statusOut.includes('\uFFFD');
  const sensitiveTrackedRepoPaths = new Set<string>();
  for (const entry of cachedOut.split('\0')) {
    if (!entry) continue;
    // -v marks assume-unchanged with lowercase and skip-worktree with S.
    // Gitlinks identify a commit, not the current contents of a nested workspace.
    if (!/^H (100644|100755|120000) [0-9a-f]+ 0\t/.test(entry)) complete = false;
    const repoRel = entry.slice(entry.indexOf('\t') + 1);
    const wsRel = toWorkspaceRelative(repoRel, repoInfo.repoPrefix);
    if (wsRel && isSensitiveFilePath(wsRel)) {
      sensitiveTrackedRepoPaths.add(repoRel);
    }
  }

  const pathsToInspect = new Set<string>([
    ...dirtyWorktreeRepoPaths,
    ...untrackedRepoPaths,
    ...sensitiveTrackedRepoPaths,
  ]);

  const env = buildGitSnapshotEnv(repoInfo, tempIndexPath, tempObjectsDir);
  const specialFiles = new Map<string, SpecialFileEntry>();
  const removals = new Set<string>(unmergedRepoPaths);
  const regularToHash: Array<{ repoRel: string; absPath: string; mode: '100644' | '100755' }> = [];
  const symlinksToAdd: Array<{ repoRel: string; target: string }> = [];

  for (const repoRel of pathsToInspect) {
    const wsRel = toWorkspaceRelative(repoRel, repoInfo.repoPrefix);
    if (!wsRel) continue;
    const absPath = path.join(repoInfo.repoTopLevel, repoRel);
    const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });

    if (isSensitiveFilePath(wsRel)) {
      removals.add(repoRel);
      if (stat) {
        specialFiles.set(wsRel, {
          kind: 'sensitive',
          size: stat.size,
          digest: stat.isSymbolicLink()
            ? hashString(`symlink:${fs.readlinkSync(absPath)}`)
            : stat.isFile()
              ? hashFileBounded(absPath, stat.size)
              : 'non-file',
        });
      }
      continue;
    }

    if (!stat) {
      removals.add(repoRel);
      continue;
    }

    if (stat.isSymbolicLink()) {
      symlinksToAdd.push({ repoRel, target: fs.readlinkSync(absPath) });
      continue;
    }

    if (stat.isFile()) {
      if (stat.size > MAX_SNAPSHOT_FILE_BYTES) {
        removals.add(repoRel);
        specialFiles.set(wsRel, {
          kind: 'oversized',
          size: stat.size,
          digest: hashFileBounded(absPath, stat.size),
        });
        continue;
      }
      const mode = (stat.mode & 0o111) !== 0 ? '100755' : '100644';
      regularToHash.push({ repoRel, absPath, mode });
      continue;
    }

    // Directories / sockets / FIFOs cannot be staged directly; drop any conflict stage.
    complete = false;
    removals.add(repoRel);
  }

  const indexUpdates: string[] = [];
  for (const repoRel of removals) {
    indexUpdates.push(`0 ${ZERO_OID}\t${repoRel}\0`);
  }

  for (let i = 0; i < regularToHash.length; i += HASH_BATCH_SIZE) {
    const batch = regularToHash.slice(i, i + HASH_BATCH_SIZE);
    const oidsOut = await git(
      repoInfo.repoTopLevel,
      ['hash-object', '-w', '--no-filters', '--', ...batch.map((b) => b.absPath)],
      env,
    );
    const oids = oidsOut.trim().split(/\r?\n/);
    if (oids.length !== batch.length) {
      throw new Error('git hash-object returned unexpected OID count');
    }
    for (let j = 0; j < batch.length; j++) {
      indexUpdates.push(`${batch[j].mode} ${oids[j].trim()}\t${batch[j].repoRel}\0`);
    }
  }

  for (const link of symlinksToAdd) {
    const oid = (await gitWithStdin(repoInfo.repoTopLevel, ['hash-object', '-w', '--stdin'], link.target, env)).trim();
    indexUpdates.push(`120000 ${oid}\t${link.repoRel}\0`);
  }

  if (indexUpdates.length > 0) {
    await gitWithStdin(repoInfo.repoTopLevel, ['update-index', '-z', '--index-info'], indexUpdates.join(''), env);
  }

  const treeOid = (await git(repoInfo.repoTopLevel, ['write-tree'], env)).trim();
  return { treeOid, complete: complete && !specialFiles.size, specialFiles, untrackedSet };
}

export function parseDiffTreeNameStatus(raw: string): DiffTreeEntry[] {
  const tokens = raw.split('\0').filter(Boolean);
  const entries: DiffTreeEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (oldPath !== undefined && newPath !== undefined) {
        entries.push({ status, oldPath, path: newPath });
      }
      i += 2;
    } else {
      const filePath = tokens[i + 1];
      if (filePath !== undefined) {
        entries.push({ status, path: filePath });
      }
      i += 1;
    }
  }
  return entries;
}

export function collectChangedSpecials(
  before: ReadonlyMap<string, SpecialFileEntry>,
  after: ReadonlyMap<string, SpecialFileEntry>,
): Array<{ status: string; path: string; reason: string }> {
  const keys = Array.from(new Set([...before.keys(), ...after.keys()])).sort();
  const changed: Array<{ status: string; path: string; reason: string }> = [];
  for (const key of keys) {
    const prev = before.get(key);
    const curr = after.get(key);
    if (!prev && curr) {
      changed.push({
        status: 'A',
        path: key,
        reason: curr.kind === 'sensitive' ? 'sensitive file redacted' : `oversized file ${curr.size}B`,
      });
    } else if (prev && !curr) {
      changed.push({
        status: 'D',
        path: key,
        reason: prev.kind === 'sensitive' ? 'sensitive file redacted' : `oversized file ${prev.size}B`,
      });
    } else if (prev && curr && (prev.kind !== curr.kind || prev.size !== curr.size || prev.digest !== curr.digest)) {
      changed.push({
        status: 'M',
        path: key,
        reason: curr.kind === 'sensitive' ? 'sensitive file redacted' : `oversized file ${curr.size}B`,
      });
    }
  }
  return changed;
}
