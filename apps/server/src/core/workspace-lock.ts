import fs from 'node:fs';
import path from 'node:path';

export interface WorkspaceLockEntry {
  taskId: string;
  requestedPath: string;
  canonicalPath: string;
  acquiredAt: number;
}

export class WorkspaceLockError extends Error {
  constructor(
    message: string,
    readonly code: 'LOCK_CONFLICT' | 'INVALID_WORKSPACE',
    readonly conflict?: WorkspaceLockEntry,
  ) {
    super(message);
    this.name = 'WorkspaceLockError';
  }
}

export function isOverlappingPath(a: string, b: string): boolean {
  if (a === b) return true;
  const relAB = path.relative(a, b);
  if (relAB !== '' && relAB !== '..' && !relAB.startsWith('..' + path.sep) && !path.isAbsolute(relAB)) {
    return true;
  }
  const relBA = path.relative(b, a);
  if (relBA !== '' && relBA !== '..' && !relBA.startsWith('..' + path.sep) && !path.isAbsolute(relBA)) {
    return true;
  }
  return false;
}

export class WorkspaceLockManager {
  private readonly locksByTaskId = new Map<string, WorkspaceLockEntry>();

  canonicalize(workspacePath: string): string {
    const trimmed = workspacePath.trim();
    if (!trimmed) {
      throw new WorkspaceLockError('Workspace path cannot be empty.', 'INVALID_WORKSPACE');
    }
    const resolved = path.resolve(trimmed);
    let canonical: string;
    try {
      canonical = fs.realpathSync(resolved);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new WorkspaceLockError(
        `Workspace path does not exist or cannot be resolved: ${resolved} (${detail})`,
        'INVALID_WORKSPACE',
      );
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(canonical);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new WorkspaceLockError(
        `Workspace path cannot be inspected: ${resolved} (${detail})`,
        'INVALID_WORKSPACE',
      );
    }
    if (!stat.isDirectory()) {
      throw new WorkspaceLockError(
        `Workspace path is not a directory: ${resolved}`,
        'INVALID_WORKSPACE',
      );
    }
    return canonical;
  }

  findConflict(canonicalPath: string): WorkspaceLockEntry | undefined {
    for (const entry of this.locksByTaskId.values()) {
      if (isOverlappingPath(entry.canonicalPath, canonicalPath)) {
        return entry;
      }
    }
    return undefined;
  }

  /**
   * Synchronously validates and acquires an exclusive lock for a workspace and its ancestors/descendants.
   */
  acquire(workspacePath: string, taskId: string): WorkspaceLockEntry {
    const canonicalPath = this.canonicalize(workspacePath);
    const conflict = this.findConflict(canonicalPath);
    if (conflict) {
      throw new WorkspaceLockError(
        `Workspace "${workspacePath}" conflicts with active task (${conflict.taskId}) on "${conflict.requestedPath}". Wait for it to finish or cancel it first.`,
        'LOCK_CONFLICT',
        conflict,
      );
    }

    const entry: WorkspaceLockEntry = {
      taskId,
      requestedPath: path.resolve(workspacePath),
      canonicalPath,
      acquiredAt: Date.now(),
    };
    this.locksByTaskId.set(taskId, entry);
    return entry;
  }

  release(taskId: string): boolean {
    return this.locksByTaskId.delete(taskId);
  }

  isLocked(workspacePath: string): boolean {
    const canonicalPath = this.canonicalize(workspacePath);
    return this.findConflict(canonicalPath) !== undefined;
  }

  listActive(): WorkspaceLockEntry[] {
    return Array.from(this.locksByTaskId.values());
  }
}
