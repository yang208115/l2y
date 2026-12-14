import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ApprovalRequest, ChatMessage, Task } from '@l2y/shared';
import type { Repositories } from '../db/repos.js';
import type { SqliteDb } from '../db/sqlite.js';
import type { RoomEventBus } from './events.js';

export const DEFAULT_INTERRUPTED_TASK_ERROR = 'Task interrupted by server restart before completion.';

interface LockPayload {
  pid: number;
  instanceId: string;
  startedAt: number;
}

export interface InstanceLockOptions {
  currentPid?: number;
  isPidAlive?: (pid: number) => boolean;
}

export interface InstanceLockAcquireResult {
  acquired: boolean;
  activePid?: number;
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export class InstanceLock {
  private readonly instanceId = crypto.randomUUID();
  private readonly currentPid: number;
  private readonly isPidAlive: (pid: number) => boolean;
  private held = false;
  private activePid?: number;

  constructor(
    private readonly lockPath: string,
    options: InstanceLockOptions = {},
  ) {
    this.currentPid = options.currentPid ?? process.pid;
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  }

  isHeld(): boolean {
    return this.held;
  }

  getActivePid(): number | undefined {
    return this.activePid;
  }

  acquire(): InstanceLockAcquireResult {
    if (this.held) return { acquired: true };
    fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(this.lockPath, 'wx', 0o600);
        try {
          const payload: LockPayload = {
            pid: this.currentPid,
            instanceId: this.instanceId,
            startedAt: Date.now(),
          };
          fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        this.held = true;
        this.activePid = this.currentPid;
        return { acquired: true };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
        const existing = this.readLockPayload();
        if (
          existing &&
          Number.isInteger(existing.pid) &&
          existing.pid > 0 &&
          existing.pid !== this.currentPid &&
          this.isPidAlive(existing.pid)
        ) {
          this.held = false;
          this.activePid = existing.pid;
          return { acquired: false, activePid: existing.pid };
        }
        // Stale or malformed lock file from an exited process: remove once and retry.
        try {
          fs.unlinkSync(this.lockPath);
        } catch (unlinkErr) {
          if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') {
            this.held = false;
            this.activePid = existing?.pid;
            return { acquired: false, activePid: existing?.pid };
          }
        }
      }
    }

    const existing = this.readLockPayload();
    this.held = false;
    this.activePid = existing?.pid;
    return { acquired: false, activePid: existing?.pid };
  }

  release(): void {
    if (!this.held) return;
    this.held = false;
    try {
      const existing = this.readLockPayload();
      if (!existing || existing.instanceId === this.instanceId) {
        fs.unlinkSync(this.lockPath);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Ignore cleanup errors during process shutdown.
      }
    }
  }

  private readLockPayload(): LockPayload | undefined {
    try {
      const raw = fs.readFileSync(this.lockPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LockPayload>;
      if (typeof parsed.pid === 'number' && typeof parsed.instanceId === 'string') {
        return {
          pid: parsed.pid,
          instanceId: parsed.instanceId,
          startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0,
        };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
}

export interface RecoveryResult {
  skipped: boolean;
  reason?: 'database_in_use';
  activePid?: number;
  recoveredTasks: Task[];
  resolvedApprovals: ApprovalRequest[];
}

export function recoverInterruptedState(params: {
  db: SqliteDb;
  repos: Repositories;
  bus?: RoomEventBus;
  instanceLock?: InstanceLock;
}): RecoveryResult {
  const { db, repos, bus, instanceLock } = params;
  if (instanceLock && !instanceLock.isHeld()) {
    return {
      skipped: true,
      reason: 'database_in_use',
      activePid: instanceLock.getActivePid(),
      recoveredTasks: [],
      resolvedApprovals: [],
    };
  }

  const recoveredTasks: Task[] = [];
  const resolvedApprovals: ApprovalRequest[] = [];
  const emittedMessages: ChatMessage[] = [];

  db.transaction(() => {
    const now = Date.now();
    const nonTerminalTasks = repos.tasks.listNonTerminal();
    for (const task of nonTerminalTasks) {
      const result = repos.tasks.updateIfNonTerminal(task.id, {
        status: 'failed',
        error: task.error ?? DEFAULT_INTERRUPTED_TASK_ERROR,
        finishedAt: task.finishedAt ?? now,
      });
      if (!result?.transitioned) continue;

      recoveredTasks.push(result.task);
      const sysMsg = repos.messages.create({
        roomId: result.task.roomId,
        senderType: 'system',
        senderName: 'system',
        content: `Task interrupted (${result.task.agent}): Server restarted before completion. Please retry if needed.`,
        taskId: result.task.id,
        artifactIds: result.task.outputArtifactIds,
      });
      emittedMessages.push(sysMsg);
    }

    const pendingApprovals = repos.approvals.listPending();
    for (const approval of pendingApprovals) {
      const result = repos.approvals.resolveIfPending(approval.id, 'denied');
      if (result?.transitioned) {
        resolvedApprovals.push(result.approval);
      }
    }
  })();

  if (bus) {
    for (const task of recoveredTasks) {
      bus.emit(task.roomId, { type: 'task_updated', task });
    }
    for (const message of emittedMessages) {
      bus.emit(message.roomId, { type: 'message_created', message });
    }
    for (const approval of resolvedApprovals) {
      bus.emit(approval.roomId, { type: 'approval_resolved', approval });
    }
  }

  return {
    skipped: false,
    recoveredTasks,
    resolvedApprovals,
  };
}
