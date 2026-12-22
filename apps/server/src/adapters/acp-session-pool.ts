import type { TeamworkSessionKeepAlive } from '@l2y/shared';
import type { AcpClient } from './acp-client.js';
import type { AcpOptions } from './acp-client/constants-and-parsers.js';
import type { AdapterRunContext } from './types.js';

export interface AcpSessionPoolOptions {
  idleTtlMs?: number;
  backgroundTtlMs?: number;
  backgroundCheckIntervalMs?: number;
  maxSessions?: number;
  hasAliveSubagents?: (sessionId: string) => { alive: boolean; count: number };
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

export class AcpSessionPool {
  private readonly idleTtlMs: number;
  private readonly backgroundTtlMs: number;
  private readonly backgroundCheckIntervalMs: number;
  private readonly maxSessions: number;
  private readonly entries = new Map<string, PooledAcpEntry>();
  private bgSweepTimer?: NodeJS.Timeout;

  constructor(private readonly options: AcpSessionPoolOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
    this.backgroundTtlMs = options.backgroundTtlMs ?? DEFAULT_BACKGROUND_TTL_MS;
    this.backgroundCheckIntervalMs = options.backgroundCheckIntervalMs ?? DEFAULT_BACKGROUND_CHECK_INTERVAL_MS;
    this.maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MAX_SESSIONS);
  }

  private reconcileBackgroundEntry(entry: PooledAcpEntry): boolean {
    if (entry.state !== 'background_teamwork') return false;
    if (entry.client.isClosed()) {
      if (this.entries.get(entry.key) === entry) {
        this.entries.delete(entry.key);
      }
      this.clearTimer(entry);
      entry.bgAbortController?.abort();
      entry.bgAbortController = undefined;
      this.options.onStatusChange?.(entry.roomId);
      return true;
    }

    const sessionId = entry.client.getSessionId();
    const aliveInfo = sessionId
      ? (this.options.hasAliveSubagents?.(sessionId) ?? { alive: false, count: 0 })
      : { alive: false, count: 0 };

    if (!aliveInfo.alive) {
      entry.state = 'idle_warm';
      entry.aliveSubagentCount = 0;
      this.scheduleExpiry(entry, this.idleTtlMs);
      this.options.onStatusChange?.(entry.roomId, sessionId || undefined);
      return true;
    }

    if (aliveInfo.count !== entry.aliveSubagentCount) {
      entry.aliveSubagentCount = aliveInfo.count;
      this.options.onStatusChange?.(entry.roomId, sessionId || undefined);
      return true;
    }

    return false;
  }

  private syncBackgroundSweep(): void {
    const hasBg = [...this.entries.values()].some((entry) => entry.state === 'background_teamwork');
    if (hasBg && !this.bgSweepTimer && this.backgroundCheckIntervalMs > 0) {
      this.bgSweepTimer = setInterval(() => {
        for (const entry of [...this.entries.values()]) {
          if (entry.state === 'background_teamwork') {
            this.reconcileBackgroundEntry(entry);
          }
        }
        this.syncBackgroundSweep();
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
        this.entries.delete(key);
        this.clearTimer(entry);
        entry.bgAbortController?.abort();
        this.options.onStatusChange?.(roomId);
      }
      return undefined;
    }

    const currentSid = entry.client.getSessionId();
    if (expectedSessionId && currentSid && currentSid !== expectedSessionId) {
      void this.closeEntry(entry);
      return undefined;
    }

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
    };
    this.entries.set(key, entry);
    this.options.onStatusChange?.(roomId, client.getSessionId() || undefined);
  }

  releaseAfterTurn(
    roomId: string,
    workspacePath: string,
    client: AcpClient,
    taskId: string,
    createBgContext: (signal: AbortSignal) => Pick<AdapterRunContext, 'task' | 'emit' | 'requestApproval' | 'signal' | 'telemetry'>,
    bgOptions: AcpOptions,
  ): void {
    const key = makePoolKey(roomId, workspacePath);
    const entry = this.entries.get(key);
    if (!entry || entry.client !== client) return;

    if (client.isClosed()) {
      this.entries.delete(key);
      this.clearTimer(entry);
      entry.bgAbortController?.abort();
      this.options.onStatusChange?.(roomId);
      return;
    }

    const sessionId = client.getSessionId();
    const aliveInfo = sessionId
      ? (this.options.hasAliveSubagents?.(sessionId) ?? { alive: false, count: 0 })
      : { alive: false, count: 0 };

    const bgAbortController = new AbortController();
    entry.bgAbortController?.abort();
    entry.bgAbortController = bgAbortController;
    entry.lastTaskId = taskId;
    entry.lastUsedAt = Date.now();
    entry.aliveSubagentCount = aliveInfo.count;
    entry.state = aliveInfo.alive ? 'background_teamwork' : 'idle_warm';

    client.enterBackgroundMode(createBgContext(bgAbortController.signal), bgOptions);
    this.scheduleExpiry(entry, aliveInfo.alive ? this.backgroundTtlMs : this.idleTtlMs);
    this.syncBackgroundSweep();
    this.options.onStatusChange?.(roomId, sessionId || undefined);
  }

  remove(roomId: string, workspacePath: string, client?: AcpClient): void {
    const key = makePoolKey(roomId, workspacePath);
    const entry = this.entries.get(key);
    if (!entry) return;
    if (client && entry.client !== client) return;
    this.entries.delete(key);
    this.clearTimer(entry);
    entry.bgAbortController?.abort();
    entry.bgAbortController = undefined;
    this.syncBackgroundSweep();
    this.options.onStatusChange?.(roomId);
  }

  touch(roomId: string): void {
    for (const entry of this.entries.values()) {
      if (entry.roomId !== roomId || entry.state === 'active_turn') continue;
      if (entry.client.isClosed()) {
        this.entries.delete(entry.key);
        this.clearTimer(entry);
        entry.bgAbortController?.abort();
        continue;
      }
      entry.lastUsedAt = Date.now();
      const sessionId = entry.client.getSessionId();
      const aliveInfo = sessionId
        ? (this.options.hasAliveSubagents?.(sessionId) ?? { alive: false, count: 0 })
        : { alive: false, count: 0 };
      const nextState = aliveInfo.alive ? 'background_teamwork' : 'idle_warm';
      const stateChanged = nextState !== entry.state || aliveInfo.count !== entry.aliveSubagentCount;
      entry.state = nextState;
      entry.aliveSubagentCount = aliveInfo.count;
      this.scheduleExpiry(entry, aliveInfo.alive ? this.backgroundTtlMs : this.idleTtlMs);
      if (stateChanged) {
        this.options.onStatusChange?.(roomId, sessionId || undefined);
      }
    }
    this.syncBackgroundSweep();
  }

  getRoomStatus(roomId: string): TeamworkSessionKeepAlive {
    let best: PooledAcpEntry | undefined;
    for (const entry of this.entries.values()) {
      if (entry.roomId !== roomId) continue;
      if (entry.client.isClosed()) {
        this.entries.delete(entry.key);
        this.clearTimer(entry);
        entry.bgAbortController?.abort();
        continue;
      }
      best = entry;
      break;
    }
    if (!best) {
      this.syncBackgroundSweep();
      return { state: 'none', aliveSubagentCount: 0 };
    }
    if (best.state === 'background_teamwork') {
      this.reconcileBackgroundEntry(best);
      this.syncBackgroundSweep();
      if (this.entries.get(best.key) !== best) {
        return { state: 'none', aliveSubagentCount: 0 };
      }
    }
    const sessionId = best.client.getSessionId() || undefined;
    const aliveInfo = sessionId
      ? (this.options.hasAliveSubagents?.(sessionId) ?? { alive: false, count: best.aliveSubagentCount })
      : { alive: false, count: 0 };
    return {
      state: best.state,
      ...(sessionId ? { sessionId } : {}),
      ...(best.expiresAt !== undefined ? { expiresAt: best.expiresAt } : {}),
      aliveSubagentCount: aliveInfo.count,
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
