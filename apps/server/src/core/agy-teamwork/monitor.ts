import os from 'node:os';
import path from 'node:path';
import type {
  SubagentOrigin,
  TeamworkFilePreview,
  TeamworkSessionKeepAlive,
  TeamworkSnapshot,
  TeamworkTranscriptResponse,
} from '@l2y/shared';
import type { Repositories } from '../../db/repos.js';
import type { RoomEventBus } from '../events.js';
import {
  clearTeamworkTopologyCache,
  hasAliveSubagents,
  readTeamworkAgentTranscript,
  readTeamworkMessageFull,
  readTeamworkSnapshot,
  readTeamworkWorkspaceFile,
  resolveSubagentOrigin,
} from './reader.js';

export interface AgyTeamworkMonitorOptions {
  repos: Repositories;
  bus: RoomEventBus;
  agyHomeDir?: string;
  pollIntervalMs?: number;
  getKeepAliveStatus?: (
    roomId: string,
  ) => TeamworkSessionKeepAlive | Promise<TeamworkSessionKeepAlive>;
}

interface RoomWatchState {
  refCount: number;
  timer?: NodeJS.Timeout;
  debounceTimer?: NodeJS.Timeout;
  lastRevision?: string;
  lastHadData: boolean;
  initialized: boolean;
  emitOnInit: boolean;
  inFlight: boolean;
  pendingPoll: boolean;
  generation: number;
}

const DEFAULT_KEEP_ALIVE: TeamworkSessionKeepAlive = {
  state: 'none',
  aliveSubagentCount: 0,
};

export class AgyTeamworkMonitor {
  private readonly agyHomeDir: string;
  private readonly pollIntervalMs: number;
  private readonly watchers = new Map<string, RoomWatchState>();
  private readonly activeSessions = new Map<string, string>();
  private closed = false;

  constructor(private readonly options: AgyTeamworkMonitorOptions) {
    this.agyHomeDir = options.agyHomeDir || path.join(os.homedir(), '.gemini');
    this.pollIntervalMs = options.pollIntervalMs ?? 1200;
  }

  getAgyHomeDir(): string {
    return this.agyHomeDir;
  }

  setActiveSession(roomId: string, sessionId: string | undefined): void {
    const prev = this.activeSessions.get(roomId);
    if (!sessionId) {
      this.activeSessions.delete(roomId);
    } else {
      this.activeSessions.set(roomId, sessionId);
    }
    if (prev !== sessionId) {
      if (prev) clearTeamworkTopologyCache(prev);
      if (sessionId) clearTeamworkTopologyCache(sessionId);
      const state = this.watchers.get(roomId);
      if (state) {
        state.generation += 1;
        state.emitOnInit = true;
        if (state.inFlight) {
          state.pendingPoll = true;
        }
      }
    }
  }

  resolveRootSessionId(roomId: string): string | undefined {
    const bound = this.activeSessions.get(roomId);
    if (bound) return bound;

    const room = this.options.repos.rooms.getById(roomId);
    if (room?.workspacePath) {
      const latest = this.options.repos.tasks.getLatestExternalSessionId(
        roomId,
        'agy',
        room.workspacePath,
      );
      if (latest) return latest;
    }

    const tasks = this.options.repos.tasks.listByRoom(roomId);
    for (let i = tasks.length - 1; i >= 0; i--) {
      const task = tasks[i];
      if (task.agent === 'agy' && task.externalSessionId) {
        return task.externalSessionId;
      }
    }
    return undefined;
  }

  async resolveSubagent(
    rootSessionId: string | undefined,
    subagentConversationId: string,
  ): Promise<SubagentOrigin> {
    return resolveSubagentOrigin(this.agyHomeDir, rootSessionId, subagentConversationId);
  }

  async hasAliveSubagents(
    rootSessionId: string | undefined,
  ): Promise<{ alive: boolean; count: number }> {
    return hasAliveSubagents(this.agyHomeDir, rootSessionId);
  }

  async getSnapshot(roomId: string): Promise<TeamworkSnapshot> {
    const keepAlive = (await this.options.getKeepAliveStatus?.(roomId)) ?? DEFAULT_KEEP_ALIVE;
    const rootSessionId = this.resolveRootSessionId(roomId);
    return readTeamworkSnapshot(this.agyHomeDir, roomId, rootSessionId, keepAlive);
  }

  async getMessageFull(roomId: string, messageId: string) {
    const rootSessionId = this.resolveRootSessionId(roomId);
    return readTeamworkMessageFull(this.agyHomeDir, rootSessionId, messageId);
  }

  async getAgentTranscript(
    roomId: string,
    convId: string,
    options?: { afterStep?: number; limit?: number; fullStepIndex?: number },
  ): Promise<TeamworkTranscriptResponse | null> {
    const rootSessionId = this.resolveRootSessionId(roomId);
    return readTeamworkAgentTranscript(this.agyHomeDir, rootSessionId, convId, options);
  }

  async getWorkspaceFile(roomId: string, relativePath: string): Promise<TeamworkFilePreview | null> {
    const rootSessionId = this.resolveRootSessionId(roomId);
    return readTeamworkWorkspaceFile(this.agyHomeDir, rootSessionId, relativePath);
  }

  private async pollRoom(roomId: string): Promise<void> {
    if (this.closed) return;
    const state = this.watchers.get(roomId);
    if (!state || state.refCount <= 0) return;

    if (state.inFlight) {
      state.pendingPoll = true;
      return;
    }

    state.inFlight = true;
    state.pendingPoll = false;
    const startGen = state.generation;
    const startSessionId = this.resolveRootSessionId(roomId);

    try {
      const snapshot = await this.getSnapshot(roomId);
      if (this.closed || this.watchers.get(roomId) !== state || state.refCount <= 0) {
        return;
      }
      if (state.generation !== startGen || this.resolveRootSessionId(roomId) !== startSessionId) {
        state.pendingPoll = true;
        return;
      }

      const hasData = snapshot.hasTeamwork || snapshot.keepAlive.state !== 'none';
      if (!state.initialized) {
        state.initialized = true;
        state.lastRevision = snapshot.revision;
        state.lastHadData = hasData;
        const shouldEmit = state.emitOnInit && hasData;
        state.emitOnInit = false;
        if (shouldEmit) {
          this.options.bus.emit(roomId, {
            type: 'teamwork_updated',
            roomId,
            snapshot,
          });
        }
        return;
      }

      state.emitOnInit = false;
      if (snapshot.revision === state.lastRevision) return;
      if (!hasData && !state.lastHadData) {
        state.lastRevision = snapshot.revision;
        return;
      }

      state.lastRevision = snapshot.revision;
      state.lastHadData = hasData;
      this.options.bus.emit(roomId, {
        type: 'teamwork_updated',
        roomId,
        snapshot,
      });
    } catch {
      // Ignore transient filesystem errors during background polling.
    } finally {
      state.inFlight = false;
      if (!this.closed && this.watchers.get(roomId) === state && state.refCount > 0 && state.pendingPoll) {
        state.pendingPoll = false;
        queueMicrotask(() => {
          void this.pollRoom(roomId);
        });
      }
    }
  }

  acquireWatch(roomId: string, initialSnapshot?: TeamworkSnapshot): () => void {
    if (this.closed) return () => {};
    let state = this.watchers.get(roomId);
    if (!state) {
      state = {
        refCount: 0,
        lastRevision: initialSnapshot?.revision,
        lastHadData: Boolean(
          initialSnapshot && (initialSnapshot.hasTeamwork || initialSnapshot.keepAlive.state !== 'none'),
        ),
        initialized: Boolean(initialSnapshot),
        emitOnInit: false,
        inFlight: false,
        pendingPoll: false,
        generation: 0,
      };
      this.watchers.set(roomId, state);
    }
    state.refCount += 1;
    if (!state.timer) {
      state.timer = setInterval(() => {
        void this.pollRoom(roomId);
      }, this.pollIntervalMs);
      state.timer.unref?.();
    }
    if (!state.initialized) {
      void this.pollRoom(roomId);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.watchers.get(roomId);
      if (!current) return;
      current.refCount = Math.max(0, current.refCount - 1);
      if (current.refCount === 0) {
        if (current.timer) clearInterval(current.timer);
        if (current.debounceTimer) clearTimeout(current.debounceTimer);
        this.watchers.delete(roomId);
      }
    };
  }

  notifyActivity(roomId: string, sessionId?: string): void {
    if (this.closed) return;
    const state = this.watchers.get(roomId);
    if (sessionId) {
      const prev = this.activeSessions.get(roomId);
      this.activeSessions.set(roomId, sessionId);
      if (prev && prev !== sessionId) {
        clearTeamworkTopologyCache(prev);
      }
      clearTeamworkTopologyCache(sessionId);
      if (state && prev !== sessionId) {
        state.generation += 1;
      }
    }
    if (!state || state.refCount <= 0) return;
    state.emitOnInit = true;
    if (state.inFlight) {
      state.pendingPoll = true;
      return;
    }
    if (state.debounceTimer) return;
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = undefined;
      void this.pollRoom(roomId);
    }, 150);
    state.debounceTimer.unref?.();
  }

  closeAll(): void {
    this.closed = true;
    for (const state of this.watchers.values()) {
      if (state.timer) clearInterval(state.timer);
      if (state.debounceTimer) clearTimeout(state.debounceTimer);
    }
    this.watchers.clear();
    this.activeSessions.clear();
  }
}
