import crypto from 'node:crypto';
import type { AgentKind, ApprovalRequest, ApprovalStatus } from '@l2y/shared';
import type { ApprovalRepo, ResolveApprovalResult } from '../db/repos.js';
import type { RoomEventBus } from './events.js';

export interface CreateApprovalParams {
  roomId: string;
  taskId: string;
  agent: AgentKind;
  toolName: string;
  description: string;
  payload: Record<string, unknown>;
  timeoutMs?: number;
}

interface PendingWaiter {
  approval: ApprovalRequest;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
}

export class ApprovalGate {
  private readonly pending = new Map<string, PendingWaiter>();

  constructor(
    private readonly repo: ApprovalRepo,
    private readonly bus: RoomEventBus,
    private readonly defaultTimeoutMs = 5 * 60 * 1000,
  ) {}

  private transition(
    id: string,
    status: Exclude<ApprovalStatus, 'pending'>,
  ): ResolveApprovalResult | undefined {
    const result = this.repo.resolveIfPending(id, status);
    if (!result) return undefined;

    const waiter = this.pending.get(id);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.pending.delete(id);
      waiter.resolve(result.approval.status === 'approved');
    }

    if (result.transitioned) {
      this.bus.emit(result.approval.roomId, {
        type: 'approval_resolved',
        approval: result.approval,
      });
    }

    return result;
  }

  request(params: CreateApprovalParams): Promise<boolean> {
    const approval: ApprovalRequest = {
      id: crypto.randomUUID(),
      roomId: params.roomId,
      taskId: params.taskId,
      agent: params.agent,
      toolName: params.toolName,
      description: params.description,
      payload: params.payload,
      status: 'pending',
      createdAt: Date.now(),
    };

    this.repo.create(approval);

    const timeoutMs = params.timeoutMs ?? this.defaultTimeoutMs;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        const transitioned = this.transition(approval.id, 'timeout');
        if (!transitioned) {
          this.pending.delete(approval.id);
          resolve(false);
        }
      }, timeoutMs);

      this.pending.set(approval.id, { approval, resolve, timer });
      this.bus.emit(approval.roomId, { type: 'approval_requested', approval });
    });
  }

  autoApprove(params: CreateApprovalParams): ApprovalRequest {
    const now = Date.now();
    const approval: ApprovalRequest = {
      id: crypto.randomUUID(),
      roomId: params.roomId,
      taskId: params.taskId,
      agent: params.agent,
      toolName: params.toolName,
      description: params.description,
      payload: params.payload,
      status: 'approved',
      createdAt: now,
      resolvedAt: now,
    };
    return this.repo.create(approval);
  }

  autoDeny(params: CreateApprovalParams): ApprovalRequest {
    const now = Date.now();
    const approval: ApprovalRequest = {
      id: crypto.randomUUID(),
      roomId: params.roomId,
      taskId: params.taskId,
      agent: params.agent,
      toolName: params.toolName,
      description: params.description,
      payload: params.payload,
      status: 'denied',
      createdAt: now,
      resolvedAt: now,
    };
    return this.repo.create(approval);
  }

  resolveDetailed(id: string, approved: boolean): ResolveApprovalResult | undefined {
    return this.transition(id, approved ? 'approved' : 'denied');
  }

  resolve(id: string, approved: boolean): ApprovalRequest | undefined {
    return this.resolveDetailed(id, approved)?.approval;
  }

  approveAllForRoom(roomId: string): ApprovalRequest[] {
    const ids = new Set<string>(this.repo.listPending(roomId).map((a) => a.id));
    for (const [id, waiter] of this.pending.entries()) {
      if (waiter.approval.roomId === roomId) ids.add(id);
    }
    const resolved: ApprovalRequest[] = [];
    for (const id of ids) {
      const res = this.transition(id, 'approved');
      if (res?.transitioned) resolved.push(res.approval);
    }
    return resolved;
  }

  denyAllForTask(taskId: string): ApprovalRequest[] {
    const ids = new Set<string>(this.repo.listPendingByTask(taskId).map((a) => a.id));
    for (const [id, waiter] of this.pending.entries()) {
      if (waiter.approval.taskId === taskId) ids.add(id);
    }
    const resolved: ApprovalRequest[] = [];
    for (const id of ids) {
      const res = this.transition(id, 'denied');
      if (res?.transitioned) resolved.push(res.approval);
    }
    return resolved;
  }
}
