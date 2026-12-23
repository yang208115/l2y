import type { TeamworkSessionKeepAlive } from '@l2y/shared';
import type { AcpClient } from './acp-client.js';
import type { AcpOptions } from './acp-client/constants-and-parsers.js';
import type { AdapterRunContext } from './types.js';

export interface AcpSessionPoolOptions {
  idleTtlMs?: number;
  backgroundTtlMs?: number;
  backgroundCheckIntervalMs?: number;
  maxSessions?: number;
  hasAliveSubagents?: (
    sessionId: string,
  ) => { alive: boolean; count: number } | Promise<{ alive: boolean; count: number }>;
  onStatusChange?: (roomId: string, sessionId?: string) => void;
}

interface PooledAcpEntry {
  key: string;
  roomId: string;
  workspacePath: string;
  client: AcpClient;
  state: 'active_turn' | 'idle_warm' | 'background_teamwork';
  lastTaskId?: string;
  lastUsedAt: number;
  expiresAt?: number;
  aliveSubagentCount: number;
  epoch: number;
  reconciling?: Promise<boolean>;
  timer?: NodeJS.Timeout;
  bgAbortController?: AbortController;
}

const DEFAULT_IDLE_TTL_MS = 3 * 60_000;
const DEFAULT_BACKGROUND_TTL_MS = 45 * 60_000;
const DEFAULT_BACKGROUND_CHECK_INTERVAL_MS = 15_000;
const DEFAULT_MAX_SESSIONS = 6;

function makePoolKey(roomId: string, workspacePath: string): string {
  return `${roomId}\0${workspacePath}`;
}

function isThenable<T>(value: unknown): value is Promise<T> {
  return typeof value === 'object' && value !== null && typeof (value as Promise<T>).then === 'function';
}

export class AcpSessionPool {
  private readonly idleTtlMs: number;
  private readonly backgroundTtlMs: number;
  private readonly backgroundCheckIntervalMs: number;
  private readonly maxSessions: number;
  private readonly entries = new Map<string, PooledAcpEntry>();
  private bgSweepTimer?: NodeJS.Timeout;
  private sweepInFlight = false;

  constructor(private readonly options: AcpSessionPoolOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.backgroundTtlMs = options.backgroundTtlMs ?? DEFAULT_BACKGROUND_TTL_MS;
    this.backgroundCheckIntervalMs = options.backgroundCheckIntervalMs ?? DEFAULT_BACKGROUND_CHECK_INTERVAL_MS;
    this.maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MAX_SESSIONS);
  }

  private checkAliveSubagents(
    sessionId: string | undefined,
    fallbackCount = 0,
  ): { alive: boolean; count: number } | Promise<{ alive: boolean; count: number }> {
    if (!sessionId) return { alive: false, count: 0 };
    if (!this.options.hasAliveSubagents) return { alive: false, count: fallbackCount };
    try {
      const result = this.options.hasAliveSubagents(sessionId);
      if (isThenable<{ alive: boolean; count: number }>(result)) {
        return result.catch(() => ({ alive: false, count: fallbackCount }));
      }
      return result;
    } catch {
      return { alive: false, count: fallbackCount };
    }
  }

  private reconcileBackgroundEntry(entry: PooledAcpEntry, allowUpgrade = false): Promise<boolean> {
    if (entry.state === 'active_turn') return Promise.resolve(false);
    if (!allowUpgrade && entry.state !== 'background_teamwork') return Promise.resolve(false);
    if (entry.reconciling) return entry.reconciling;

    if (entry.client.isClosed()) {
      entry.epoch += 1;
      if (this.entries.get(entry.key) === entry) {
        this.entries.delete(entry.key);
      }
      this.clearTimer(entry);
      entry.bgAbortController?.abort();
      entry.bgAbortController = undefined;
      this.syncBackgroundSweep();
      this.options.onStatusChange?.(entry.roomId);
      return Promise.resolve(true);
    }

    const startEpoch = entry.epoch;
    const startState = entry.state;
    const sessionId = entry.client.getSessionId();

    const apply = (aliveInfo: { alive: boolean; count: number }): boolean => {
      if (
        this.entries.get(entry.key) !== entry
        || entry.epoch !== startEpoch
        || entry.state !== startState
        || entry.client.isClosed()
      ) {
        return false;
      }

      if (!aliveInfo.alive && entry.state === 'background_teamwork') {
        entry.state = 'idle_warm';
        entry.aliveSubagentCount = 0;
        this.scheduleExpiry(entry, this.idleTtlMs);
        this.syncBackgroundSweep();
        this.options.onStatusChange?.(entry.roomId, sessionId || undefined);
        return true;
      }

      if (allowUpgrade && aliveInfo.alive && entry.state === 'idle_warm') {
        entry.state = 'background_teamwork';
        entry.aliveSubagentCount = aliveInfo.count;
        this.scheduleExpiry(entry, this.backgroundTtlMs);
        this.syncBackgroundSweep();
        this.options.onStatusChange?.(entry.roomId, sessionId || undefined);
        return true;
      }

      if (aliveInfo.alive && aliveInfo.count !== entry.aliveSubagentCount) {
        entry.aliveSubagentCount = aliveInfo.count;
        this.options.onStatusChange?.(entry.roomId, sessionId || undefined);
        return true;
      }

      return false;
    };

    const aliveRes = this.checkAliveSubagents(sessionId);
    if (!isThenable<{ alive: boolean; count: number }>(aliveRes)) {
      return Promise.resolve(apply(aliveRes));
    }

    let task!: Promise<boolean>;
    task = aliveRes.then(apply).finally(() => {
      if (entry.reconciling === task) {
        entry.reconciling = undefined;
      }
    });
    entry.reconciling = task;
    return task;
  }

  private syncBackgroundSweep(): void {
    const hasBg = [...this.entries.values()].some((entry) => entry.state === 'background_teamwork');
    if (hasBg && !this.bgSweepTimer && this.backgroundCheckIntervalMs > 0) {
      this.bgSweepTimer = setInterval(() => {
        if (this.sweepInFlight) return;
        this.sweepInFlight = true;
        void (async () => {
          try {
            for (const entry of [...this.entries.values()]) {
              if (entry.state === 'background_teamwork') {
                await this.reconcileBackgroundEntry(entry);
              }
            }
          } finally {
            this.sweepInFlight = false;
            this.syncBackgroundSweep();
          }
        })();
      }, this.backgroundCheckIntervalMs);
      this.bgSweepTimer.unref?.();
    } else if (!hasBg && this.bgSweepTimer) {
      clearInterval(this.bgSweepTimer);
      this.bgSweepTimer = undefined;
    }
  }

  private clearTimer(entry: PooledAcpEntry): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.expiresAt = undefined;
  }

  private scheduleExpiry(entry: PooledAcpEntry, ttlMs: number): void {
    this.clearTimer(entry);
    if (ttlMs <= 0) return;
    entry.expiresAt = Date.now() + ttlMs;
    entry.timer = setTimeout(() => {
      if (this.entries.get(entry.key) === entry && entry.state !== 'active_turn') {
        void this.closeEntry(entry);
      }
    }, ttlMs);
    entry.timer.unref?.();
  }

  private async closeEntry(entry: PooledAcpEntry): Promise<void> {
    entry.epoch += 1;
    if (this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key);
    }
    this.clearTimer(entry);
    entry.bgAbortController?.abort();
    entry.bgAbortController = undefined;
    this.syncBackgroundSweep();
    this.options.onStatusChange?.(entry.roomId, entry.client.getSessionId() || undefined);
    await entry.client.closeGracefully().catch(() => {});
  }

  private evictIfNeeded(excludeKey?: string): void {
    if (this.entries.size < this.maxSessions) return;
    const candidates = [...this.entries.values()].filter(
      (entry) => entry.key !== excludeKey && entry.state !== 'active_turn',
    );
    if (candidates.length === 0) return;
    // Prefer evicting idle_warm before background_teamwork, oldest first.
    candidates.sort((a, b) => {
      if (a.state !== b.state) {
        return a.state === 'idle_warm' ? -1 : 1;
      }
      return a.lastUsedAt - b.lastUsedAt;
    });
    const victim = candidates[0];
    if (victim) {
      void this.closeEntry(victim);
    }
  }

  acquire(
    roomId: string,
    workspacePath: string,
    expectedSessionId?: string,
  ): AcpClient | undefined {
    const key = makePoolKey(roomId, workspacePath);

    // Close stale entries for the same room on a different workspace path.
    for (const entry of [...this.entries.values()]) {
      if (entry.roomId === roomId && entry.key !== key && entry.state !== 'active_turn') {
        void this.closeEntry(entry);
      }
    }

    const entry = this.entries.get(key);
    if (!entry) return undefined;

    if (entry.client.isClosed() || entry.client.isInTurn()) {
      if (entry.client.isClosed()) {
        entry.epoch += 1;
        this.entries.delete(key);
        this.clearTimer(entry);
        entry.bgAbortController?.abort();
        entry.bgAbortController = undefined;
        this.syncBackgroundSweep();
        this.options.onStatusChange?.(roomId);
      }
      return undefined;
    }

    const currentSid = entry.client.getSessionId();
    if (expectedSessionId && currentSid && currentSid !== expectedSessionId) {
      void this.closeEntry(entry);
      return undefined;
    }

    entry.epoch += 1;
    this.clearTimer(entry);
    entry.bgAbortController?.abort();
    entry.bgAbortController = undefined;
    entry.state = 'active_turn';
    entry.lastUsedAt = Date.now();
    this.syncBackgroundSweep();
    this.options.onStatusChange?.(roomId, currentSid || undefined);
    return entry.client;
  }

  register(
    roomId: string,
    workspacePath: string,
    client: AcpClient,
    taskId: string,
  ): void {
    const key = makePoolKey(roomId, workspacePath);
    const existing = this.entries.get(key);
    if (existing && existing.client !== client) {
      void this.closeEntry(existing);
    }
    this.evictIfNeeded(key);
    const entry: PooledAcpEntry = {
      key,
      roomId,
      workspacePath,
      client,
      state: 'active_turn',
      lastTaskId: taskId,
      lastUsedAt: Date.now(),
      aliveSubagentCount: 0,
      epoch: 0,
    };
    this.entries.set(key, entry);
    this.options.onStatusChange?.(roomId, client.getSessionId() || undefined);
  }

  async releaseAfterTurn(
    roomId: string,
    workspacePath: string,
    client: AcpClient,
    taskId: string,
    createBgContext: (signal: AbortSignal) => Pick<AdapterRunContext, 'task' | 'emit' | 'requestApproval' | 'signal' | 'telemetry'>,
    bgOptions: AcpOptions,
  ): Promise<void> {
    const key = makePoolKey(roomId, workspacePath);
    const entry = this.entries.get(key);
    if (!entry || entry.client !== client) return;

    if (client.isClosed()) {
      entry.epoch += 1;
      this.entries.delete(key);
      this.clearTimer(entry);
      entry.bgAbortController?.abort();
      entry.bgAbortController = undefined;
      this.syncBackgroundSweep();
      this.options.onStatusChange?.(roomId);
      return;
    }

    const releaseEpoch = ++entry.epoch;
    const bgAbortController = new AbortController();
    entry.bgAbortController?.abort();
    entry.bgAbortController = bgAbortController;
    entry.lastTaskId = taskId;
    entry.lastUsedAt = Date.now();
    this.clearTimer(entry);
    entry.state = 'idle_warm';

    // Switch to background context immediately before awaiting so late permissions never hit the ended turn.
    client.enterBackgroundMode(createBgContext(bgAbortController.signal), bgOptions);

    const sessionId = client.getSessionId();
    const aliveRes = this.checkAliveSubagents(sessionId);
    const aliveInfo = isThenable<{ alive: boolean; count: number }>(aliveRes)
      ? await aliveRes
      : aliveRes;

    if (
      this.entries.get(key) !== entry
      || entry.client !== client
      || entry.epoch !== releaseEpoch
      || client.isClosed()
    ) {
      return;
    }

    entry.aliveSubagentCount = aliveInfo.count;
    entry.state = aliveInfo.alive ? 'background_teamwork' : 'idle_warm';
    this.scheduleExpiry(entry, aliveInfo.alive ? this.backgroundTtlMs : this.idleTtlMs);
    this.syncBackgroundSweep();
    this.options.onStatusChange?.(roomId, sessionId || undefined);
  }

  remove(roomId: string, workspacePath: string, client?: AcpClient): void {
    const key = makePoolKey(roomId, workspacePath);
    const entry = this.entries.get(key);
    if (!entry) return;
    if (client && entry.client !== client) return;
    entry.epoch += 1;
    this.entries.delete(key);
    this.clearTimer(entry);
    entry.bgAbortController?.abort();
    entry.bgAbortController = undefined;
    this.syncBackgroundSweep();
    this.options.onStatusChange?.(roomId);
  }

  touch(roomId: string): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.roomId !== roomId || entry.state === 'active_turn') continue;
      if (entry.client.isClosed()) {
        entry.epoch += 1;
        this.entries.delete(entry.key);
        this.clearTimer(entry);
        entry.bgAbortController?.abort();
        entry.bgAbortController = undefined;
        continue;
      }
      entry.lastUsedAt = Date.now();
      this.scheduleExpiry(
        entry,
        entry.state === 'background_teamwork' ? this.backgroundTtlMs : this.idleTtlMs,
      );
      void this.reconcileBackgroundEntry(entry, true);
    }
    this.syncBackgroundSweep();
  }

  private findLiveEntry(roomId: string): PooledAcpEntry | undefined {
    let best: PooledAcpEntry | undefined;
    for (const entry of [...this.entries.values()]) {
      if (entry.roomId !== roomId) continue;
      if (entry.client.isClosed()) {
        entry.epoch += 1;
        this.entries.delete(entry.key);
        this.clearTimer(entry);
        entry.bgAbortController?.abort();
        entry.bgAbortController = undefined;
        continue;
      }
      best = entry;
      break;
    }
    return best;
  }

  getRoomStatus(roomId: string): TeamworkSessionKeepAlive {
    const best = this.findLiveEntry(roomId);
    if (!best) {
      this.syncBackgroundSweep();
      return { state: 'none', aliveSubagentCount: 0 };
    }
    this.syncBackgroundSweep();
    const sessionId = best.client.getSessionId() || undefined;
    return {
      state: best.state,
      ...(sessionId ? { sessionId } : {}),
      ...(best.expiresAt !== undefined ? { expiresAt: best.expiresAt } : {}),
      aliveSubagentCount: best.aliveSubagentCount,
    };
  }

  async resolveRoomStatus(roomId: string): Promise<TeamworkSessionKeepAlive> {
    const best = this.findLiveEntry(roomId);
    if (!best) {
      this.syncBackgroundSweep();
      return { state: 'none', aliveSubagentCount: 0 };
    }
    if (best.state === 'background_teamwork') {
      await this.reconcileBackgroundEntry(best);
      this.syncBackgroundSweep();
      if (this.entries.get(best.key) !== best || best.client.isClosed()) {
        return { state: 'none', aliveSubagentCount: 0 };
      }
      const sessionId = best.client.getSessionId() || undefined;
      return {
        state: best.state,
        ...(sessionId ? { sessionId } : {}),
        ...(best.expiresAt !== undefined ? { expiresAt: best.expiresAt } : {}),
        aliveSubagentCount: best.aliveSubagentCount,
      };
    }

    const sessionId = best.client.getSessionId() || undefined;
    let aliveSubagentCount = best.aliveSubagentCount;
    if (sessionId) {
      const aliveRes = this.checkAliveSubagents(sessionId, best.aliveSubagentCount);
      const aliveInfo = isThenable<{ alive: boolean; count: number }>(aliveRes)
        ? await aliveRes
        : aliveRes;
      if (this.entries.get(best.key) !== best || best.client.isClosed()) {
        return { state: 'none', aliveSubagentCount: 0 };
      }
      aliveSubagentCount = aliveInfo.count;
    } else {
      aliveSubagentCount = 0;
    }
    this.syncBackgroundSweep();
    return {
      state: best.state,
      ...(sessionId ? { sessionId } : {}),
      ...(best.expiresAt !== undefined ? { expiresAt: best.expiresAt } : {}),
      aliveSubagentCount,
    };
  }

  async closeRoom(roomId: string): Promise<void> {
    const matching = [...this.entries.values()].filter((e) => e.roomId === roomId);
    await Promise.allSettled(matching.map((entry) => this.closeEntry(entry)));
  }

  async closeAll(): Promise<void> {
    if (this.bgSweepTimer) {
      clearInterval(this.bgSweepTimer);
      this.bgSweepTimer = undefined;
    }
    const all = [...this.entries.values()];
    await Promise.allSettled(all.map((entry) => this.closeEntry(entry)));
  }
}
