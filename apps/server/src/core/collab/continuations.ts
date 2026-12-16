import path from 'node:path';
import type { AgentHandoff, ChatMessage, Task } from '@l2y/shared';
import type { Repositories } from '../../db/repos.js';

// Room handoffs are task-scoped continuations.
export class Continuations {
  constructor(private readonly repos: Repositories) {}

  next(
    roomId: string,
    handoff?: AgentHandoff,
    uncertainDelivery = false,
    brakeReason?: 'stagnation',
  ) {
    const queued = this.repos.queuedMessages.peekFirst(roomId);
    const steer = this.repos.tasks.nextSteer(roomId);
    if (handoff && (queued || steer || uncertainDelivery || brakeReason)) {
      const reason = queued
        ? 'queue'
        : steer
          ? 'steer'
          : uncertainDelivery
            ? 'uncertain'
            : brakeReason!;
      this.repos.tasks.pauseHandoff(roomId, handoff, reason);
    }
    if (queued) return { kind: 'queue', id: queued.item.id } as const;
    if (steer) return { kind: 'steer', ...steer } as const;
    if (handoff && !uncertainDelivery && !brakeReason) return { kind: 'handoff', handoff } as const;
    return undefined;
  }

  resumable(roomId: string, sourceTaskId: string, maxDepth: number): AgentHandoff | undefined {
    const room = this.repos.rooms.getById(roomId);
    const task = this.repos.tasks.getById(sourceTaskId);
    const pending = this.repos.tasks.pausedHandoffs(roomId).find(({ handoff }) => handoff.sourceTaskId === sourceTaskId);
    if (!room || !pending || !task || task.roomId !== roomId || task.status !== 'completed') return;
    const { handoff } = pending;
    const message = this.repos.messages.getById(handoff.sourceMessageId);
    if (message?.roomId !== roomId || message.taskId !== task.id || message.senderType !== task.agent
      || handoff.sourceAgent !== task.agent || !room.participants.includes(task.agent)
      || handoff.depth > maxDepth || handoff.depth !== (task.handoff?.depth ?? 0) + 1
      || task.workspacePath !== (room.workspacePath ? path.resolve(room.workspacePath) : '')
      || this.next(roomId)) return;
    return handoff;
  }
}

// The adapter finishes its delivery receipts on exit. Never let a broken receipt
// hold the workspace lock forever, or treat an unknown delivery as safe to replay.
export class SteerReceipts {
  private readonly receipts: Promise<void>[] = [];
  private readonly missed: string[] = [];
  private uncertain = false;
  private accepting?: Promise<void>;

  // send-now can still be awaiting adapter.steer() when the runner exits.
  beginSteer(): () => void {
    let finish!: () => void;
    this.accepting = new Promise<void>((resolve) => { finish = resolve; });
    return finish;
  }

  track(message: ChatMessage, delivery: Promise<'delivered' | 'not_delivered'>): void {
    this.receipts.push(delivery.then((status) => {
      if (status === 'not_delivered') this.missed.push(message.id);
    }, () => { this.uncertain = true; }));
  }

  async finish(task: Task, repos: Repositories, signal: AbortSignal): Promise<boolean> {
    if (!this.accepting && !this.receipts.length) return false;
    let timer: NodeJS.Timeout | undefined;
    let stop!: () => void;
    const timeout = new Promise<void>((resolve) => {
      stop = resolve;
      timer = setTimeout(() => { this.uncertain = true; resolve(); }, 2000);
      signal.addEventListener('abort', stop, { once: true });
    });
    try {
      const received = Promise.resolve(this.accepting).then(() => Promise.all(this.receipts));
      await Promise.race([received, timeout]);
      if (!signal.aborted) {
        for (const id of this.missed) repos.tasks.deferSteer(task.roomId, id, task.id);
      }
      return this.uncertain;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  }
}
