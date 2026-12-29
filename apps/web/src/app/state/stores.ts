import type {
  AgentKind,
  ApprovalMode,
  Room,
  UtilityAiSettingsStatus,
  Workspace,
} from '@l2y/shared';
import type { PetSessionSignal } from '../../pets/store.js';
import {
  persistAgentBySession,
  persistCollapsedWorkspaces,
  readAgentBySession,
  readCollapsedWorkspaces,
} from '../storage.js';
import { queueUiPreferencesPatch } from '../ui-preferences-sync.js';

export const IDLE_PET_SIGNAL: PetSessionSignal = {
  mood: 'idle',
  approvalCount: 0,
  eventId: 0,
};

export function resolveEffectivePetSignal(
  petSignal: PetSessionSignal,
  error: string,
  errorSeq: number,
): PetSessionSignal {
  return error && petSignal.mood === 'idle'
    ? { mood: 'error', label: '哎呀出错了', approvalCount: 0, eventId: errorSeq }
    : petSignal;
}

export function deriveSafetyGuardReady(
  utilityAiStatus?: UtilityAiSettingsStatus,
): boolean {
  return Boolean(
    utilityAiStatus?.safetyGuardReady ??
      (utilityAiStatus &&
        utilityAiStatus.apiKeySource !== 'none' &&
        utilityAiStatus.apiKeySource !== 'oauth'),
  );
}

export function deriveApprovalMode(
  room: Room | undefined,
  draftApprovalMode: ApprovalMode | undefined,
  defaultApprovalMode: ApprovalMode,
): ApprovalMode {
  return room
    ? (room.approvalMode ?? (room.autoApprove ? 'auto' : 'manual'))
    : (draftApprovalMode ?? defaultApprovalMode);
}

export function deriveDraftKey(draftToken: string): string {
  return draftToken ? `token:${draftToken}` : 'token:initial';
}

export function deriveSessionKey(
  room: Room | undefined,
  draftWorkspacePath: string,
): string {
  return room?.id ?? `draft:${draftWorkspacePath}`;
}

export function deriveSessionViewKey(
  room: Room | undefined,
  draftKey: string,
): string {
  return room?.id ?? `draft-view:${draftKey}`;
}

export function resolveWorkspaceScopedPlugins<T>(
  loaded: { workspacePath: string; items: readonly T[] },
  currentWorkspacePath: string,
): readonly T[] {
  return loaded.workspacePath === currentWorkspacePath ? loaded.items : [];
}

export function resolveShareModalCloseOnRouteChange(
  preserveTargetPath: string | null,
  nextPathname: string,
): boolean {
  return preserveTargetPath !== nextPathname;
}

export interface ExtensionsRefreshContext {
  workspacePath: string;
  personaId: string;
}

export async function executeRefreshExtensions<TCaps, TPlugins>(params: {
  seq: number;
  getCurrentSeq: () => number;
  getCurrentContext: () => ExtensionsRefreshContext;
  fetchCapabilities: (ctx: ExtensionsRefreshContext) => Promise<TCaps>;
  fetchPlugins: (workspacePath: string) => Promise<TPlugins | null>;
}): Promise<
  | { kind: 'stale' }
  | {
      kind: 'applied';
      context: ExtensionsRefreshContext;
      capabilities: TCaps;
      pluginRes: TPlugins | null;
    }
> {
  const originCtx = params.getCurrentContext();
  const [capabilities, pluginRes] = await Promise.all([
    params.fetchCapabilities(originCtx),
    params.fetchPlugins(originCtx.workspacePath),
  ]);
  const latestCtx = params.getCurrentContext();
  if (
    params.seq !== params.getCurrentSeq() ||
    latestCtx.workspacePath !== originCtx.workspacePath ||
    latestCtx.personaId !== originCtx.personaId
  ) {
    return { kind: 'stale' };
  }
  return { kind: 'applied', context: originCtx, capabilities, pluginRes };
}

export interface RoomSyncTracker {
  captureLoadBaseline: () => number;
  recordRoomUpsert: (room: Room) => void;
  recordRoomUpdate: (room: Room) => boolean;
  recordRoomDelete: (roomId: string) => void;
  isRoomDeleted: (roomId: string) => boolean;
  recordWorkspaceUpsert: (workspace: Workspace) => void;
  recordWorkspaceDelete: (workspacePath: string) => void;
  reconcileRooms: (snapshot: readonly Room[], baselineSeq: number) => Room[];
  reconcileWorkspaces: (snapshot: readonly Workspace[], baselineSeq: number) => Workspace[];
}

/**
 * Tracks local room/workspace mutations against in-flight list snapshots so a slow
 * initial or manual reload never resurrects deleted items or erases newly created ones.
 */
export function createRoomSyncTracker(): RoomSyncTracker {
  let seq = 0;
  const upsertedRooms = new Map<string, { room: Room; seq: number }>();
  const deletedRoomIds = new Map<string, number>();
  const upsertedWorkspaces = new Map<string, { workspace: Workspace; seq: number }>();
  const deletedWorkspacePaths = new Map<string, number>();

  return {
    captureLoadBaseline: () => seq,

    recordRoomUpsert: (room) => {
      seq += 1;
      deletedRoomIds.delete(room.id);
      upsertedRooms.set(room.id, { room, seq });
    },

    recordRoomUpdate: (room) => {
      if (deletedRoomIds.has(room.id)) return false;
      seq += 1;
      upsertedRooms.set(room.id, { room, seq });
      return true;
    },

    recordRoomDelete: (roomId) => {
      seq += 1;
      upsertedRooms.delete(roomId);
      deletedRoomIds.set(roomId, seq);
    },

    isRoomDeleted: (roomId) => deletedRoomIds.has(roomId),

    recordWorkspaceUpsert: (workspace) => {
      seq += 1;
      deletedWorkspacePaths.delete(workspace.path);
      upsertedWorkspaces.set(workspace.path, { workspace, seq });
    },

    recordWorkspaceDelete: (workspacePath) => {
      seq += 1;
      upsertedWorkspaces.delete(workspacePath);
      deletedWorkspacePaths.set(workspacePath, seq);
    },

    reconcileRooms: (snapshot, baselineSeq) => {
      const merged = new Map<string, Room>();
      for (const room of snapshot) {
        merged.set(room.id, room);
      }
      for (const [id, delSeq] of deletedRoomIds) {
        if (delSeq > baselineSeq) {
          merged.delete(id);
        } else {
          deletedRoomIds.delete(id);
        }
      }
      for (const [id, entry] of upsertedRooms) {
        if (entry.seq > baselineSeq) {
          merged.set(id, entry.room);
        } else {
          upsertedRooms.delete(id);
        }
      }
      return Array.from(merged.values()).sort((a, b) => b.updatedAt - a.updatedAt);
    },

    reconcileWorkspaces: (snapshot, baselineSeq) => {
      const deleted = new Set<string>();
      for (const [wsPath, delSeq] of deletedWorkspacePaths) {
        if (delSeq > baselineSeq) {
          deleted.add(wsPath);
        } else {
          deletedWorkspacePaths.delete(wsPath);
        }
      }
      const pendingUpserts: Workspace[] = [];
      const upsertedPaths = new Set<string>();
      for (const [wsPath, entry] of upsertedWorkspaces) {
        if (entry.seq > baselineSeq) {
          pendingUpserts.push(entry.workspace);
          upsertedPaths.add(wsPath);
        } else {
          upsertedWorkspaces.delete(wsPath);
        }
      }
      const base = snapshot.filter((ws) => !deleted.has(ws.path) && !upsertedPaths.has(ws.path));
      return [...pendingUpserts, ...base];
    },
  };
}

export function applyRoomReplacement(
  rooms: readonly Room[],
  updated: Room,
  tracker: RoomSyncTracker,
): { rooms: Room[]; applied: boolean } {
  if (tracker.isRoomDeleted(updated.id) || !rooms.some((r) => r.id === updated.id)) {
    return { rooms: rooms as Room[], applied: false };
  }
  if (!tracker.recordRoomUpdate(updated)) {
    return { rooms: rooms as Room[], applied: false };
  }
  return {
    rooms: rooms
      .map((r) => (r.id === updated.id ? updated : r))
      .sort((a, b) => b.updatedAt - a.updatedAt),
    applied: true,
  };
}

export function deriveSelectedAgent(
  activeWorkspacePath: string,
  sessionKey: string,
  agentBySession: Record<string, AgentKind>,
): AgentKind {
  return activeWorkspacePath ? (agentBySession[sessionKey] ?? 'personal') : 'personal';
}

export function deriveRecentWorkspaces(
  workspaces: readonly Workspace[],
  rooms: readonly Room[],
  limit = 6,
): string[] {
  return Array.from(
    new Set([
      ...workspaces.map((w) => w.path),
      ...rooms.map((r) => r.workspacePath).filter(Boolean),
    ]),
  ).slice(0, limit);
}

export interface PetSignalStore {
  getSnapshot: () => PetSessionSignal;
  subscribe: (listener: () => void) => () => void;
  report: (next: PetSessionSignal) => void;
  reset: () => void;
}

export function createPetSignalStore(): PetSignalStore {
  let snapshot: PetSessionSignal = IDLE_PET_SIGNAL;
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const report = (next: PetSessionSignal) => {
    if (
      snapshot.mood === next.mood &&
      snapshot.agent === next.agent &&
      snapshot.label === next.label &&
      snapshot.approvalCount === next.approvalCount &&
      snapshot.eventId === next.eventId
    ) {
      return;
    }
    snapshot = next;
    notify();
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    report,
    reset: () => report(IDLE_PET_SIGNAL),
  };
}

export const petSignalStore = createPetSignalStore();
export const reportPetSignal = petSignalStore.report;
export const resetPetSignal = petSignalStore.reset;
export const subscribePetSignal = petSignalStore.subscribe;
export const getPetSignalSnapshot = petSignalStore.getSnapshot;

export function isWorkspaceCollapsed(
  state: Record<string, boolean>,
  workspacePath: string,
): boolean {
  return state[workspacePath] !== false;
}

export interface CollapsedWorkspacesStore {
  getSnapshot: () => Record<string, boolean>;
  subscribe: (listener: () => void) => () => void;
  expand: (workspacePath: string) => void;
  toggle: (workspacePath: string) => void;
  collapseAll: (workspacePaths: string[]) => void;
  expandAll: (workspacePaths: string[]) => void;
  hydrate: (serverMap: Record<string, boolean>, dirtyKeys?: ReadonlySet<string>) => void;
}

export function createCollapsedWorkspacesStore(
  read: () => Record<string, boolean>,
  persist: (next: Record<string, boolean>) => void,
  onPatch?: (patch: Record<string, boolean>) => void,
): CollapsedWorkspacesStore {
  let state: Record<string, boolean> | undefined;
  const listeners = new Set<() => void>();

  const ensureState = (): Record<string, boolean> => {
    if (state === undefined) {
      state = read();
    }
    return state;
  };

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    getSnapshot: ensureState,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    expand: (workspacePath) => {
      if (!workspacePath) return;
      const current = ensureState();
      if (current[workspacePath] === false) return;
      state = { ...current, [workspacePath]: false };
      persist(state);
      onPatch?.({ [workspacePath]: false });
      notify();
    },
    toggle: (workspacePath) => {
      if (!workspacePath) return;
      const current = ensureState();
      const nextVal = !isWorkspaceCollapsed(current, workspacePath);
      state = { ...current, [workspacePath]: nextVal };
      persist(state);
      onPatch?.({ [workspacePath]: nextVal });
      notify();
    },
    collapseAll: (workspacePaths) => {
      const current = ensureState();
      let changed = false;
      const next = { ...current };
      const patch: Record<string, boolean> = {};
      for (const workspacePath of workspacePaths) {
        if (!workspacePath || next[workspacePath] === true) continue;
        next[workspacePath] = true;
        patch[workspacePath] = true;
        changed = true;
      }
      if (!changed) return;
      state = next;
      persist(state);
      onPatch?.(patch);
      notify();
    },
    expandAll: (workspacePaths) => {
      const current = ensureState();
      let changed = false;
      const next = { ...current };
      const patch: Record<string, boolean> = {};
      for (const workspacePath of workspacePaths) {
        if (!workspacePath || next[workspacePath] === false) continue;
        next[workspacePath] = false;
        patch[workspacePath] = false;
        changed = true;
      }
      if (!changed) return;
      state = next;
      persist(state);
      onPatch?.(patch);
      notify();
    },
    hydrate: (serverMap, dirtyKeys) => {
      const current = ensureState();
      const next: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(serverMap)) {
        if (!dirtyKeys?.has(k)) {
          next[k] = v;
        }
      }
      if (dirtyKeys) {
        for (const k of dirtyKeys) {
          if (k in current) {
            next[k] = current[k];
          }
        }
      }
      state = next;
      persist(state);
      notify();
    },
  };
}

export const collapsedWorkspacesStore = createCollapsedWorkspacesStore(
  readCollapsedWorkspaces,
  persistCollapsedWorkspaces,
  (patch) => queueUiPreferencesPatch({ collapsedWorkspaces: patch }),
);
export const expandWorkspace = collapsedWorkspacesStore.expand;
export const toggleWorkspace = collapsedWorkspacesStore.toggle;
export const collapseAllWorkspaces = collapsedWorkspacesStore.collapseAll;
export const expandAllWorkspaces = collapsedWorkspacesStore.expandAll;
export const subscribeCollapsedWorkspaces = collapsedWorkspacesStore.subscribe;
export const getCollapsedWorkspacesSnapshot = collapsedWorkspacesStore.getSnapshot;

export interface AgentBySessionStore {
  getSnapshot: () => Record<string, AgentKind>;
  subscribe: (listener: () => void) => () => void;
  set: (sessionKey: string, agent: AgentKind) => void;
  remove: (sessionKey: string) => void;
  hydrate: (serverMap: Record<string, AgentKind>, dirtyKeys?: ReadonlySet<string>) => void;
}

export function createAgentBySessionStore(
  read: () => Record<string, AgentKind>,
  persist: (next: Record<string, AgentKind>) => void,
  onPatch?: (patch: Record<string, AgentKind | null>) => void,
): AgentBySessionStore {
  let state: Record<string, AgentKind> | undefined;
  const listeners = new Set<() => void>();

  const ensureState = (): Record<string, AgentKind> => {
    if (state === undefined) {
      state = read();
    }
    return state;
  };

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    getSnapshot: ensureState,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (sessionKey, agent) => {
      if (!sessionKey) return;
      const current = ensureState();
      if (current[sessionKey] === agent) return;
      state = { ...current, [sessionKey]: agent };
      persist(state);
      onPatch?.({ [sessionKey]: agent });
      notify();
    },
    remove: (sessionKey) => {
      if (!sessionKey) return;
      const current = ensureState();
      if (!(sessionKey in current)) return;
      const { [sessionKey]: _removed, ...rest } = current;
      state = rest;
      persist(state);
      onPatch?.({ [sessionKey]: null });
      notify();
    },
    hydrate: (serverMap, dirtyKeys) => {
      const current = ensureState();
      const next: Record<string, AgentKind> = {};
      for (const [k, v] of Object.entries(serverMap)) {
        if (!dirtyKeys?.has(k)) {
          next[k] = v;
        }
      }
      if (dirtyKeys) {
        for (const k of dirtyKeys) {
          if (k in current) {
            next[k] = current[k];
          }
        }
      }
      state = next;
      persist(state);
      notify();
    },
  };
}

export const agentBySessionStore = createAgentBySessionStore(
  readAgentBySession,
  persistAgentBySession,
  (patch) => queueUiPreferencesPatch({ agentBySession: patch }),
);
export const setSessionAgentInStore = agentBySessionStore.set;
export const removeSessionAgentInStore = agentBySessionStore.remove;
export const subscribeAgentBySession = agentBySessionStore.subscribe;
export const getAgentBySessionSnapshot = agentBySessionStore.getSnapshot;
