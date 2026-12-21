import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  IGNORED_NON_GIT_DIRS,
  isSensitiveFilePath,
  MAX_NON_GIT_FILES,
  MAX_SNAPSHOT_FILE_BYTES,
  type NonGitFileEntry,
  type NonGitWorkspaceBaseline,
} from './mime-and-types.js';

export function hashString(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function hashFileBounded(absPath: string, size: number): string {
  const hash = crypto.createHash('sha256');
  hash.update(String(size));
  hash.update(':');
  const fd = fs.openSync(absPath, 'r');
  try {
    if (size <= 128 * 1024) {
      const buf = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const read = fs.readSync(fd, buf, offset, size - offset, offset);
        if (read <= 0) break;
        offset += read;
      }
      hash.update(buf.subarray(0, offset));
    } else {
      const chunkSize = 64 * 1024;
      const head = Buffer.allocUnsafe(chunkSize);
      const tail = Buffer.allocUnsafe(chunkSize);
      const headRead = fs.readSync(fd, head, 0, chunkSize, 0);
      const tailRead = fs.readSync(fd, tail, 0, chunkSize, Math.max(0, size - chunkSize));
      hash.update(head.subarray(0, headRead));
      hash.update(tail.subarray(0, tailRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const sliced = new TextDecoder().decode(buf.subarray(0, maxBytes), { stream: true });
  return `${sliced}\n\n[diff truncated at ${maxBytes} bytes]`;
}

export async function textPreview(file: string, limit: number): Promise<string | undefined> {
  try {
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return;
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(limit));
      const bytes = buffer.subarray(0, bytesRead);
      if (bytes.includes(0)) return;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: stat.size > bytesRead });
      return stat.size > bytesRead ? text + '\n[truncated]' : text;
    } finally {
      await handle.close();
    }
  } catch {
    // Keep unreadable, non-text and symlink entries in the listing only.
    return;
  }
}

export function snapshotNonGitWorkspace(workspacePath: string): NonGitWorkspaceBaseline {
  const files = new Map<string, NonGitFileEntry>();
  let degradedReason: string | undefined;

  const walk = (dir: string): void => {
    if (degradedReason) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      degradedReason = `Directory read failed: ${error instanceof Error ? error.message : String(error)}`;
      return;
    }

    for (const entry of entries) {
      if (degradedReason) return;
      if (IGNORED_NON_GIT_DIRS.has(entry.name)) continue;
      const absPath = path.join(dir, entry.name);
      const relPath = path.relative(workspacePath, absPath).replaceAll(path.sep, '/');
      const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
      if (!stat) continue;

      if (stat.isSymbolicLink()) {
        if (files.size >= MAX_NON_GIT_FILES) {
          degradedReason = `Workspace exceeds ${MAX_NON_GIT_FILES} files`;
          return;
        }
        const linkTarget = fs.readlinkSync(absPath);
        files.set(relPath, {
          kind: isSensitiveFilePath(relPath) ? 'sensitive' : 'symlink',
          size: stat.size,
          digest: hashString(`symlink:${linkTarget}`),
          linkTarget: isSensitiveFilePath(relPath) ? undefined : linkTarget,
        });
        continue;
      }

      if (stat.isDirectory()) {
        walk(absPath);
        continue;
      }

      if (!stat.isFile()) continue;
      if (files.size >= MAX_NON_GIT_FILES) {
        degradedReason = `Workspace exceeds ${MAX_NON_GIT_FILES} files`;
        return;
      }

      if (isSensitiveFilePath(relPath)) {
        files.set(relPath, {
          kind: 'sensitive',
          size: stat.size,
          digest: hashFileBounded(absPath, stat.size),
        });
      } else if (stat.size > MAX_SNAPSHOT_FILE_BYTES) {
        files.set(relPath, {
          kind: 'oversized',
          size: stat.size,
          digest: hashFileBounded(absPath, stat.size),
        });
      } else {
        files.set(relPath, {
          kind: 'file',
          size: stat.size,
          digest: hashFileBounded(absPath, stat.size),
        });
      }
    }
  };

  walk(workspacePath);
  return {
    kind: 'non_git',
    workspacePath,
    files,
    degradedReason,
    cleanup: () => {},
  };
}
