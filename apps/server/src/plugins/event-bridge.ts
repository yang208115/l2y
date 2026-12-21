import path from 'node:path';
import {
  sanitizeTaskTelemetry,
  type PluginEventTopic,
  type PluginRoomEvent,
  type PluginRoomTaskEntry,
  type PluginRoomTaskStatsSnapshot,
  type PluginTaskTimingSummary,
  type PluginTaskUsageSummary,
  type RoomStreamEvent,
  type Task,
  type TaskStatus,
  type TaskTelemetry,
  type TokenUsage,
} from '@l2y/shared';
import type { RoomEventBus } from '../core/events.js';

export const DEFAULT_PLUGIN_EVENT_QUEUE_SIZE = 64;
const MAX_SNAPSHOT_TASKS = 100;

export interface BoundedAsyncDispatcherOptions<T> {
  maxQueueSize?: number;
  onItem: (item: T) => Promise<void> | void;
  onOverflow?: (droppedCount: number) => Promise<void> | void;
  onError?: (error: unknown) => void;
}

export interface BoundedAsyncDispatcherStats {
  queued: number;
  droppedTotal: number;
  closed: boolean;
}

/**
 * Isolates slow async consumers from synchronous producers using a fixed-capacity
 * FIFO ring/queue. When full, the oldest queued item is dropped and overflow is
 * flushed before delivering subsequent items.
 */
export class BoundedAsyncDispatcher<T> {
  private readonly maxQueueSize: number;
  private readonly onItem: (item: T) => Promise<void> | void;
  private readonly onOverflow?: (droppedCount: number) => Promise<void> | void;
  private readonly onError?: (error: unknown) => void;
  private readonly queue: T[] = [];
  private draining = false;
  private closed = false;
  private pendingDropped = 0;
  private droppedTotal = 0;

  constructor(options: BoundedAsyncDispatcherOptions<T>) {
    this.maxQueueSize = Math.max(1, Math.floor(options.maxQueueSize ?? DEFAULT_PLUGIN_EVENT_QUEUE_SIZE));
    this.onItem = options.onItem;
    this.onOverflow = options.onOverflow;
    this.onError = options.onError;
  }

  enqueue(item: T): boolean {
    if (this.closed) return false;
    if (this.queue.length >= this.maxQueueSize) {
      this.queue.shift();
      this.pendingDropped += 1;
      this.droppedTotal += 1;
    }
    this.queue.push(item);
    this.scheduleDrain();
    return true;
  }

  close(): void {
    this.closed = true;
    this.queue.length = 0;
    this.pendingDropped = 0;
  }

  stats(): BoundedAsyncDispatcherStats {
    return {
      queued: this.queue.length,
      droppedTotal: this.droppedTotal,
      closed: this.closed,
    };
  }

  private scheduleDrain(): void {
    if (this.draining || this.closed) return;
    this.draining = true;
    queueMicrotask(() => {
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    try {
      while (!this.closed && (this.pendingDropped > 0 || this.queue.length > 0)) {
        if (this.pendingDropped > 0) {
          const dropped = this.pendingDropped;
          this.pendingDropped = 0;
          if (this.onOverflow) {
            await this.onOverflow(dropped);
          }
          continue;
        }
        const next = this.queue.shift();
        if (next === undefined) break;
        await this.onItem(next);
      }
    } catch (error) {
      this.onError?.(error);
      this.close();
    } finally {
      this.draining = false;
      if (!this.closed && (this.pendingDropped > 0 || this.queue.length > 0)) {
        this.scheduleDrain();
      }
    }
  }
}

interface RegisteredPanelStream {
  pluginId: string;
  workspacePath: string;
  close: () => void;
}

/**
 * Tracks active plugin panel SSE streams so disabling, upgrading, or uninstalling
 * a plugin immediately disconnects its streams and releases RoomEventBus listeners.
 */
export class PluginPanelStreamRegistry {
  private readonly entries = new Set<RegisteredPanelStream>();

  private normalizeWorkspace(workspacePath: string): string {
    const trimmed = workspacePath.trim();
    return trimmed ? path.resolve(trimmed) : '';
  }

  register(pluginId: string, workspacePath: string, closeFn: () => void): () => void {
    const entry: RegisteredPanelStream = {
      pluginId,
      workspacePath: this.normalizeWorkspace(workspacePath),
      close: closeFn,
    };
    this.entries.add(entry);
    return () => {
      this.entries.delete(entry);
    };
  }

  revoke(pluginId: string, workspacePath?: string): number {
    const normalizedWs =
      workspacePath !== undefined ? this.normalizeWorkspace(workspacePath) : undefined;
    const toClose: RegisteredPanelStream[] = [];
    for (const entry of this.entries) {
      if (entry.pluginId !== pluginId) continue;
      if (normalizedWs !== undefined && entry.workspacePath !== normalizedWs) continue;
      toClose.push(entry);
    }
    for (const entry of toClose) {
      this.entries.delete(entry);
      try {
        entry.close();
      } catch {
        // Isolate stream teardown errors
      }
    }
    return toClose.length;
  }

  activeCount(pluginId?: string): number {
    if (pluginId === undefined) return this.entries.size;
    let count = 0;
    for (const entry of this.entries) {
      if (entry.pluginId === pluginId) count += 1;
    }
    return count;
  }
}

function safeNonNegativeInt(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}

function safeNonNegativeNumber(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

/**
 * Strictly projects task lifecycle & timing metadata using an explicit allowlist.
 * Never spreads `Task` so prompts, summaries, errors, paths, and session IDs cannot leak.
 */
export function projectTaskLifecycle(
  task: Task,
  now = Date.now(),
  statusOverride?: TaskStatus,
  telemetryOverride?: TaskTelemetry,
): PluginTaskTimingSummary {
  const status = statusOverride ?? task.status;
  const startedAt = safeNonNegativeInt(task.startedAt) ?? now;
  const finishedAt = safeNonNegativeInt(task.finishedAt);
  const endRef = finishedAt ?? now;
  const durationMs = Math.max(0, endRef - startedAt);
  const telemetry = telemetryOverride ?? task.telemetry;

  const modelTimeMs = safeNonNegativeInt(telemetry?.modelTimeMs);
  const decodeTimeMs = safeNonNegativeInt(telemetry?.decodeTimeMs);
  const toolTimeMs = safeNonNegativeInt(telemetry?.toolTimeMs);
  const approvalWaitMs = safeNonNegativeInt(telemetry?.approvalWaitMs);
  const firstTokenMs = safeNonNegativeInt(telemetry?.firstTokenMs);
  const stepCount = safeNonNegativeInt(telemetry?.stepCount);

  return {
    status,
    startedAt,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    durationMs,
    ...(modelTimeMs !== undefined ? { modelTimeMs } : {}),
    ...(decodeTimeMs !== undefined ? { decodeTimeMs } : {}),
    ...(toolTimeMs !== undefined ? { toolTimeMs } : {}),
    ...(approvalWaitMs !== undefined ? { approvalWaitMs } : {}),
    ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
    ...(stepCount !== undefined ? { stepCount } : {}),
  };
}

/**
 * Strictly projects task token usage & speed metadata using an explicit allowlist.
 */
export function projectTaskUsage(
  task?: Task,
  usageOverride?: TokenUsage,
  telemetryOverride?: TaskTelemetry,
): PluginTaskUsageSummary | undefined {
  const usage = usageOverride ?? task?.usage;
  const rawTelemetry = telemetryOverride ?? task?.telemetry;
  const telemetry = rawTelemetry
    ? sanitizeTaskTelemetry(rawTelemetry, {
        agent: task?.agent,
        usage,
      })
    : undefined;
  if (!usage && !telemetry) return undefined;

  const latestSpeedTokPerSec = safeNonNegativeNumber(telemetry?.latestSpeedTokPerSec);
  const peakSpeedTokPerSec = safeNonNegativeNumber(telemetry?.peakSpeedTokPerSec);
  const model = typeof telemetry?.model === 'string' && telemetry.model.trim()
    ? telemetry.model.trim().slice(0, 120)
    : undefined;

  if (!usage && latestSpeedTokPerSec === undefined && peakSpeedTokPerSec === undefined && !model) {
    return undefined;
  }

  const inputTokens = safeNonNegativeInt(usage?.inputTokens) ?? 0;
  const outputTokens = safeNonNegativeInt(usage?.outputTokens) ?? 0;
  const totalTokens = safeNonNegativeInt(usage?.totalTokens) ?? inputTokens + outputTokens;
  const cachedInputTokens = safeNonNegativeInt(usage?.cachedInputTokens);
  const cacheWriteTokens = safeNonNegativeInt(usage?.cacheWriteTokens);
  const reasoningTokens = safeNonNegativeInt(usage?.reasoningTokens);

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(latestSpeedTokPerSec !== undefined ? { latestSpeedTokPerSec } : {}),
    ...(peakSpeedTokPerSec !== undefined ? { peakSpeedTokPerSec } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

function isActiveStatus(status: TaskStatus): boolean {
  return status === 'queued' || status === 'running' || status === 'waiting_approval';
}

export function buildPluginRoomTaskStatsSnapshot(
  roomId: string,
  tasks: readonly Task[],
  grantedEvents: readonly PluginEventTopic[],
  now = Date.now(),
): PluginRoomTaskStatsSnapshot {
  const grantedSet = new Set(grantedEvents);
  const allowLifecycle = grantedSet.has('task_lifecycle');
  const allowUsage = grantedSet.has('task_usage');

  let activeCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  let totalDurationMs = 0;
  let totalModelTimeMs = 0;
  let totalToolTimeMs = 0;
  let totalApprovalWaitMs = 0;

  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let cachedInputTokens = 0;

  const sorted = [...tasks].sort((a, b) => b.startedAt - a.startedAt);
  const entries: PluginRoomTaskEntry[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const task = sorted[i];
    const lifecycle = allowLifecycle ? projectTaskLifecycle(task, now) : undefined;
    const usage = allowUsage ? projectTaskUsage(task) : undefined;

    if (lifecycle) {
      if (isActiveStatus(lifecycle.status)) activeCount += 1;
      else if (lifecycle.status === 'completed') completedCount += 1;
      else if (lifecycle.status === 'failed') failedCount += 1;
      else if (lifecycle.status === 'cancelled') cancelledCount += 1;

      totalDurationMs += lifecycle.durationMs;
      totalModelTimeMs += lifecycle.modelTimeMs ?? 0;
      totalToolTimeMs += lifecycle.toolTimeMs ?? 0;
      totalApprovalWaitMs += lifecycle.approvalWaitMs ?? 0;
    }

    if (usage) {
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
      totalTokens += usage.totalTokens;
      cachedInputTokens += usage.cachedInputTokens ?? 0;
    }

    if (i < MAX_SNAPSHOT_TASKS) {
      entries.push({
        taskId: task.id,
        agent: task.agent,
        round: task.round,
        ...(lifecycle ? { lifecycle } : {}),
        ...(usage ? { usage } : {}),
      });
    }
  }

  return {
    roomId,
    generatedAt: now,
    grantedEvents: Array.from(grantedSet),
    totals: {
      taskCount: sorted.length,
      ...(allowLifecycle
        ? {
            activeCount,
            completedCount,
            failedCount,
            cancelledCount,
            totalDurationMs,
            totalModelTimeMs,
            totalToolTimeMs,
            totalApprovalWaitMs,
          }
        : {}),
      ...(allowUsage
        ? {
            inputTokens,
            outputTokens,
            totalTokens,
            cachedInputTokens,
          }
        : {}),
    },
    tasks: entries,
  };
}

/**
 * Maps a raw RoomStreamEvent into zero or more strictly sanitized plugin summary events.
 * Any event carrying messages, drafts, prompts, tool payloads, or artifacts is dropped.
 */
export function projectRoomStreamEventToPluginEvents(
  roomId: string,
  event: RoomStreamEvent,
  grantedEvents: ReadonlySet<PluginEventTopic>,
  lookupTask: (taskId: string) => Task | undefined,
  now = Date.now(),
): PluginRoomEvent[] {
  const allowLifecycle = grantedEvents.has('task_lifecycle');
  const allowUsage = grantedEvents.has('task_usage');
  if (!allowLifecycle && !allowUsage) return [];

  if (event.type === 'task_updated') {
    const task = event.task;
    if (task.roomId !== roomId) return [];
    const out: PluginRoomEvent[] = [];
    if (allowLifecycle) {
      out.push({
        type: 'task_lifecycle',
        roomId,
        timestamp: now,
        taskId: task.id,
        agent: task.agent,
        round: task.round,
        lifecycle: projectTaskLifecycle(task, now),
      });
    }
    if (allowUsage) {
      const usage = projectTaskUsage(task);
      if (usage) {
        out.push({
          type: 'task_usage',
          roomId,
          timestamp: now,
          taskId: task.id,
          agent: task.agent,
          round: task.round,
          usage,
        });
      }
    }
    return out;
  }

  if (event.type === 'agent_event') {
    if (event.roomId !== roomId) return [];
    const inner = event.event;
    if (inner.type === 'status') {
      if (!allowLifecycle) return [];
      const task = lookupTask(event.taskId);
      if (!task || task.roomId !== roomId) return [];
      return [
        {
          type: 'task_lifecycle',
          roomId,
          timestamp: now,
          taskId: task.id,
          agent: task.agent,
          round: task.round,
          lifecycle: projectTaskLifecycle(task, now, inner.status),
        },
      ];
    }
    if (inner.type === 'usage_updated') {
      if (!allowUsage) return [];
      const task = lookupTask(event.taskId);
      if (!task || task.roomId !== roomId) return [];
      const usage = projectTaskUsage(task, inner.usage);
      if (!usage) return [];
      return [
        {
          type: 'task_usage',
          roomId,
          timestamp: now,
          taskId: task.id,
          agent: task.agent,
          round: task.round,
          usage,
        },
      ];
    }
    if (inner.type === 'telemetry_updated') {
      const task = lookupTask(event.taskId);
      if (!task || task.roomId !== roomId) return [];
      const out: PluginRoomEvent[] = [];
      if (allowLifecycle) {
        out.push({
          type: 'task_lifecycle',
          roomId,
          timestamp: now,
          taskId: task.id,
          agent: task.agent,
          round: task.round,
          lifecycle: projectTaskLifecycle(task, now, undefined, inner.telemetry),
        });
      }
      if (allowUsage) {
        const usage = projectTaskUsage(task, undefined, inner.telemetry);
        if (usage) {
          out.push({
            type: 'task_usage',
            roomId,
            timestamp: now,
            taskId: task.id,
            agent: task.agent,
            round: task.round,
            usage,
          });
        }
      }
      return out;
    }
  }

  return [];
}

export interface SubscribePluginRoomEventsOptions {
  bus: RoomEventBus;
  roomId: string;
  grantedEvents: readonly PluginEventTopic[];
  lookupTask: (taskId: string) => Task | undefined;
  maxQueueSize?: number;
  onRoomUpdated?: (workspacePath: string) => void;
  onEvent: (event: PluginRoomEvent) => Promise<void> | void;
  onError?: (error: unknown) => void;
}

export interface PluginRoomEventSubscription {
  unsubscribe: () => void;
  stats: () => BoundedAsyncDispatcherStats;
}

export function subscribePluginRoomEvents(
  options: SubscribePluginRoomEventsOptions,
): PluginRoomEventSubscription {
  const grantedSet = new Set<PluginEventTopic>(options.grantedEvents);
  const dispatcher = new BoundedAsyncDispatcher<PluginRoomEvent>({
    maxQueueSize: options.maxQueueSize ?? DEFAULT_PLUGIN_EVENT_QUEUE_SIZE,
    onItem: options.onEvent,
    onOverflow: async (droppedCount) => {
      await options.onEvent({
        type: 'overflow',
        roomId: options.roomId,
        timestamp: Date.now(),
        droppedCount,
      });
    },
    onError: options.onError,
  });

  const detach = options.bus.subscribe(options.roomId, (rawEvent) => {
    // Process workspace changes synchronously, ahead of any queued panel events.
    if (rawEvent.type === 'room_updated') {
      if (rawEvent.room.id === options.roomId) options.onRoomUpdated?.(rawEvent.room.workspacePath);
      return;
    }
    const projected = projectRoomStreamEventToPluginEvents(
      options.roomId,
      rawEvent,
      grantedSet,
      options.lookupTask,
    );
    for (const item of projected) {
      dispatcher.enqueue(item);
    }
  });

  let disposed = false;
  return {
    unsubscribe: () => {
      if (disposed) return;
      disposed = true;
      detach();
      dispatcher.close();
    },
    stats: () => dispatcher.stats(),
  };
}
