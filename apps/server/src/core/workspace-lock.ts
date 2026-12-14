import fs from 'node:fs';
import path from 'node:path';

export interface WorkspaceLockMetadata {
  roomId?: string;
  roomTitle?: string;
  agent?: string;
  agentLabel?: string;
}

export interface WorkspaceLockEntry extends WorkspaceLockMetadata {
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
  acquire(workspacePath: string, taskId: string, metadata: WorkspaceLockMetadata = {}): WorkspaceLockEntry {
    const canonicalPath = this.canonicalize(workspacePath);
    const requestedPath = path.resolve(workspacePath);
    const conflict = this.findConflict(canonicalPath);
    if (conflict) {
      throw new WorkspaceLockError(
        formatWorkspaceConflictMessage(workspacePath, requestedPath, conflict),
        'LOCK_CONFLICT',
        conflict,
      );
    }

    const entry: WorkspaceLockEntry = {
      taskId,
      requestedPath,
      canonicalPath,
      acquiredAt: Date.now(),
      ...metadata,
    };
    this.locksByTaskId.set(taskId, entry);
    return entry;
  }

  updateMetadata(taskId: string, patch: Partial<WorkspaceLockMetadata>): void {
    const entry = this.locksByTaskId.get(taskId);
    if (!entry) return;
    Object.assign(entry, patch);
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

function formatWorkspaceConflictMessage(
  workspacePath: string,
  requestedPath: string,
  conflict: WorkspaceLockEntry,
): string {
  const samePath = conflict.requestedPath === requestedPath;
  if (conflict.roomTitle || conflict.agentLabel) {
    const holder = conflict.roomTitle && conflict.agentLabel
      ? `会话「${conflict.roomTitle}」的 ${conflict.agentLabel}`
      : conflict.roomTitle
        ? `会话「${conflict.roomTitle}」`
        : `${conflict.agentLabel}`;
    return samePath
      ? `工作区 "${workspacePath}" 正被${holder}占用，请等待其完成或先停止该任务。`
      : `工作区 "${workspacePath}" 与正在使用 "${conflict.requestedPath}" 的${holder}冲突，请等待其完成或先停止该任务。`;
  }
  return samePath
    ? `工作区 "${workspacePath}" 正被运行中的任务（${conflict.taskId}）占用，请等待其完成或先停止该任务。`
    : `工作区 "${workspacePath}" 与正在使用 "${conflict.requestedPath}" 的任务（${conflict.taskId}）冲突，请等待其完成或先停止该任务。`;
}
