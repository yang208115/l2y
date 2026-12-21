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
  getKeepAliveStatus?: (roomId: string) => TeamworkSessionKeepAlive;
}

interface RoomWatchState {
  refCount: number;
  timer?: NodeJS.Timeout;
  debounceTimer?: NodeJS.Timeout;
  lastRevision?: string;
  lastHadData: boolean;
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
    if (!sessionId) {
      this.activeSessions.delete(roomId);
      return;
    }
    this.activeSessions.set(roomId, sessionId);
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

  resolveSubagent(rootSessionId: string | undefined, subagentConversationId: string): SubagentOrigin {
    return resolveSubagentOrigin(this.agyHomeDir, rootSessionId, subagentConversationId);
  }

  hasAliveSubagents(rootSessionId: string | undefined): { alive: boolean; count: number } {
    return hasAliveSubagents(this.agyHomeDir, rootSessionId);
  }

  getSnapshot(roomId: string): TeamworkSnapshot {
    const rootSessionId = this.resolveRootSessionId(roomId);
    const keepAlive = this.options.getKeepAliveStatus?.(roomId) ?? DEFAULT_KEEP_ALIVE;
    return readTeamworkSnapshot(this.agyHomeDir, roomId, rootSessionId, keepAlive);
  }

  getMessageFull(roomId: string, messageId: string) {
    const rootSessionId = this.resolveRootSessionId(roomId);
    return readTeamworkMessageFull(this.agyHomeDir, rootSessionId, messageId);
  }

  getAgentTranscript(
    roomId: string,
    convId: string,
    options?: { afterStep?: number; limit?: number; fullStepIndex?: number },
  ): TeamworkTranscriptResponse | null {
    const rootSessionId = this.resolveRootSessionId(roomId);
    return readTeamworkAgentTranscript(this.agyHomeDir, rootSessionId, convId, options);
  }

  getWorkspaceFile(roomId: string, relativePath: string): TeamworkFilePreview | null {
    const rootSessionId = this.resolveRootSessionId(roomId);
    return readTeamworkWorkspaceFile(this.agyHomeDir, rootSessionId, relativePath);
  }

  private pollRoom(roomId: string): void {
    if (this.closed) return;
    const state = this.watchers.get(roomId);
    if (!state || state.refCount <= 0) return;

    const snapshot = this.getSnapshot(roomId);
    const hasData = snapshot.hasTeamwork || snapshot.keepAlive.state !== 'none';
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
  }

  acquireWatch(roomId: string): () => void {
    if (this.closed) return () => {};
    let state = this.watchers.get(roomId);
    if (!state) {
      const initial = this.getSnapshot(roomId);
      state = {
        refCount: 0,
        lastRevision: initial.revision,
        lastHadData: initial.hasTeamwork || initial.keepAlive.state !== 'none',
      };
      this.watchers.set(roomId, state);
    }
    state.refCount += 1;
    if (!state.timer) {
      state.timer = setInterval(() => {
        this.pollRoom(roomId);
      }, this.pollIntervalMs);
      state.timer.unref?.();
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
    if (sessionId) {
      this.activeSessions.set(roomId, sessionId);
      clearTeamworkTopologyCache(sessionId);
    }
    const state = this.watchers.get(roomId);
    if (!state || state.refCount <= 0) return;
    if (state.debounceTimer) return;
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = undefined;
      this.pollRoom(roomId);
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
