import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import type {
  AgentKind,
  ApprovalMode,
  CreateRoomShareInput,
  Persona,
  Room,
  SendMessageInput,
  TranslateDraftInput,
  TranslateMessageInput,
  Workspace,
} from '@l2y/shared';
import {
  listRoomShares,
  listRooms,
  listWorkspaces,
  subscribeCatalogEvents,
} from '../../api/client.js';
import {
  resolveChatRouteViewState,
  resolvePluginSourceRoomState,
  type ChatRouteViewState,
  type NavigationIdentity,
  type PluginSourceRoomState,
  type RoomsLoadState,
} from '../../router/navigation.js';
import { useAppRoute, useNavigation } from '../../router/useNavigation.js';
import type { WorkspaceModalTarget } from '../room-action-guards.js';
import { useRoomActions } from '../useRoomActions.js';
import { useSettings } from './SettingsContext.js';
import { useAppUiActions } from './ShellUiContext.js';
import {
  createRoomSyncTracker,
  deriveApprovalMode,
  deriveDraftKey,
  deriveRecentWorkspaces,
  deriveSelectedAgent,
  deriveSessionKey,
  deriveSessionViewKey,
  expandWorkspace,
  getAgentBySessionSnapshot,
  setSessionAgentInStore,
  subscribeAgentBySession,
} from './stores.js';

interface DraftOverrides {
  key: string;
  personaId?: string;
  approvalMode?: ApprovalMode;
}

export interface RoomContextValue {
  rooms: Room[];
  workspaces: Workspace[];
  roomsLoadState: RoomsLoadState;
  roomsLoadError: string;
  reloadRooms: () => Promise<void>;
  room: Room | undefined;
  chatRouteState: ChatRouteViewState;
  pluginContextRoom: Room | undefined;
  pluginSourceRoomState: PluginSourceRoomState;
  activeWorkspacePath: string;
  draftWorkspacePath: string;
  draftPersonaId: string | undefined;
  activePersonaId: string;
  persona: Persona | undefined;
  agentBySession: Record<string, AgentKind>;
  sessionKey: string;
  sessionViewKey: string;
  selectedAgent: AgentKind;
  hasExplicitAgent: boolean;
  selectAgent: (next: AgentKind) => void;
  approvalMode: ApprovalMode;
  online: boolean;
  recentWorkspaces: string[];
  shareRefreshSeq: number;
  hasActiveShare: boolean;
  setHasActiveShare: Dispatch<SetStateAction<boolean>>;
  bumpShareRefresh: () => void;
  replaceRoom: (updated: Room) => void;
  select: (id?: string) => void;
  startDraft: (workspacePath?: string) => void;
  handleCreateShareFromDraft: (input: CreateRoomShareInput) => Promise<void>;
  deleteRoomById: (target: Room) => Promise<void>;
  ensureDraftRoom: (preferredAgent?: AgentKind) => Promise<Room>;
  activatePromotedRoom: (
    promoted: Room,
    preferredAgent?: AgentKind,
    expectedOriginNav?: NavigationIdentity,
  ) => void;
  send: (input: SendMessageInput, files?: File[]) => Promise<void>;
  handleRemoveWorkspace: (workspacePath: string) => Promise<void>;
  renameCurrentRoom: (title: string) => Promise<void>;
  generateCurrentRoomTitle: () => Promise<void>;
  handleTranslateMessage: (messageId: string, input: TranslateMessageInput) => Promise<void>;
  handleTranslateDraft: (input: TranslateDraftInput) => Promise<void>;
  updateParticipants: (participants: AgentKind[]) => Promise<void>;
  changeApprovalMode: (next: ApprovalMode) => Promise<void>;
  selectPersona: (personaId: string) => Promise<void>;
  applyRoomPersona: (personaId: string) => Promise<void>;
  replaceDeletedPersona: (deletedId: string, fallbackPersonaId: string) => void;
  saveWorkspaceModal: (
    mode: 'workspace' | 'bind',
    workspacePath: string,
    target?: WorkspaceModalTarget,
  ) => Promise<void>;
}

const RoomContext = createContext<RoomContextValue | null>(null);

export function RoomProvider({ children }: { children: ReactNode }) {
  const nav = useNavigation();
  const {
    activeView,
    isNewChatRoute,
    roomId: routeRoomId,
    pluginRoomId,
    usageRoomId,
    draftWorkspacePath,
    draftToken,
  } = useAppRoute();
  const {
    setShareModalOpen,
    preserveShareModalForPath,
    collapseSidebarOnMobile,
    clearError,
    report,
  } = useAppUiActions();
  const { personas, defaultPersonaId, defaultApprovalMode } = useSettings();

  const [rooms, setRooms] = useState<Room[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [roomsLoadState, setRoomsLoadState] = useState<RoomsLoadState>('loading');
  const [roomsLoadError, setRoomsLoadError] = useState('');
  const [draftOverrides, setDraftOverrides] = useState<DraftOverrides | null>(null);
  const agentBySession = useSyncExternalStore(
    subscribeAgentBySession,
    getAgentBySessionSnapshot,
    getAgentBySessionSnapshot,
  );
  const [online, setOnline] = useState(false);
  const [shareRefreshSeq, setShareRefreshSeq] = useState(0);
  const [hasActiveShare, setHasActiveShare] = useState(false);

  const [syncTracker] = useState(createRoomSyncTracker);
  const roomsRef = useRef(rooms);
  roomsRef.current = rooms;
  const loadSeqRef = useRef(0);

  const draftKey = deriveDraftKey(draftToken);
  const draftPersonaId = draftOverrides?.key === draftKey ? draftOverrides.personaId : undefined;
  const draftApprovalMode =
    draftOverrides?.key === draftKey ? draftOverrides.approvalMode : undefined;

  const setDraftPersonaId = useCallback(
    (personaId: string | undefined) => {
      setDraftOverrides((prev) => ({
        key: draftKey,
        approvalMode: prev?.key === draftKey ? prev.approvalMode : undefined,
        personaId,
      }));
    },
    [draftKey],
  );

  const setDraftApprovalMode = useCallback(
    (approvalMode: ApprovalMode | undefined) => {
      setDraftOverrides((prev) => ({
        key: draftKey,
        personaId: prev?.key === draftKey ? prev.personaId : undefined,
        approvalMode,
      }));
    },
    [draftKey],
  );

  const clearDraftOverridesForKey = useCallback((targetKey: string) => {
    setDraftOverrides((prev) => (prev?.key === targetKey ? null : prev));
  }, []);

  const bumpShareRefresh = useCallback(() => setShareRefreshSeq((n) => n + 1), []);

  const upsertWorkspaceState = useCallback(
    (ws: Workspace) => {
      syncTracker.recordWorkspaceUpsert(ws);
      setWorkspaces((prev) => [ws, ...prev.filter((item) => item.path !== ws.path)]);
    },
    [syncTracker],
  );

  const removeWorkspaceState = useCallback(
    (workspacePath: string) => {
      syncTracker.recordWorkspaceDelete(workspacePath);
      setWorkspaces((prev) => prev.filter((item) => item.path !== workspacePath));
    },
    [syncTracker],
  );

  const upsertRoomState = useCallback(
    (updated: Room) => {
      syncTracker.recordRoomUpsert(updated);
      setRooms((prev) =>
        [updated, ...prev.filter((r) => r.id !== updated.id)].sort(
          (a, b) => b.updatedAt - a.updatedAt,
        ),
      );
    },
    [syncTracker],
  );

  const removeRoomState = useCallback(
    (roomId: string) => {
      syncTracker.recordRoomDelete(roomId);
      setRooms((prev) => prev.filter((r) => r.id !== roomId));
    },
    [syncTracker],
  );

  const replaceDeletedPersonaInRooms = useCallback(
    (deletedId: string, fallbackPersonaId: string) => {
      for (const existing of roomsRef.current) {
        if (existing.defaultPersonaId === deletedId && !syncTracker.isRoomDeleted(existing.id)) {
          syncTracker.recordRoomUpdate({ ...existing, defaultPersonaId: fallbackPersonaId });
        }
      }
      setRooms((prev) =>
        prev.map((r) =>
          r.defaultPersonaId === deletedId ? { ...r, defaultPersonaId: fallbackPersonaId } : r,
        ),
      );
    },
    [syncTracker],
  );

  // Only update rooms that still exist locally and have not been deleted so late PATCH
  // responses can never resurrect a deleted room in the sidebar.
  const replaceRoom = useCallback(
    (updated: Room) => {
      if (
        syncTracker.isRoomDeleted(updated.id) ||
        !roomsRef.current.some((r) => r.id === updated.id)
      ) {
        return;
      }
      if (!syncTracker.recordRoomUpdate(updated)) return;
      setRooms((prev) =>
        prev.some((r) => r.id === updated.id)
          ? prev
              .map((r) => (r.id === updated.id ? updated : r))
              .sort((a, b) => b.updatedAt - a.updatedAt)
          : prev,
      );
    },
    [syncTracker],
  );

  const setSessionAgent = useCallback((key: string, next: AgentKind) => {
    setSessionAgentInStore(key, next);
  }, []);

  const reloadRooms = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const baselineSeq = syncTracker.captureLoadBaseline();
    setRoomsLoadState('loading');
    setRoomsLoadError('');
    try {
      const [sessions, wsList] = await Promise.all([listRooms(), listWorkspaces()]);
      if (seq !== loadSeqRef.current) return;
      setRooms(syncTracker.reconcileRooms(sessions, baselineSeq));
      setWorkspaces(syncTracker.reconcileWorkspaces(wsList, baselineSeq));
      setRoomsLoadState('ready');
      setOnline(true);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      const error = err instanceof Error ? err : new Error(String(err));
      setRoomsLoadState('error');
      setRoomsLoadError(error.message);
      setOnline(false);
      report(error);
    }
  }, [report, syncTracker]);

  useEffect(() => {
    void reloadRooms();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [reloadRooms]);

  const catalogHandlersRef = useRef({
    upsertRoomState,
    replaceRoom,
    removeRoomState,
    upsertWorkspaceState,
    removeWorkspaceState,
    syncTracker,
    nav,
    reloadRooms,
  });
  catalogHandlersRef.current = {
    upsertRoomState,
    replaceRoom,
    removeRoomState,
    upsertWorkspaceState,
    removeWorkspaceState,
    syncTracker,
    nav,
    reloadRooms,
  };

  useEffect(() => {
    const unsubscribe = subscribeCatalogEvents(
      (event) => {
        const h = catalogHandlersRef.current;
        switch (event.type) {
          case 'room_created':
            h.upsertRoomState(event.room);
            break;
          case 'room_updated':
            if (h.syncTracker.isRoomDeleted(event.room.id)) return;
            if (roomsRef.current.some((r) => r.id === event.room.id)) {
              h.replaceRoom(event.room);
            } else {
              h.upsertRoomState(event.room);
            }
            break;
          case 'room_deleted':
            h.removeRoomState(event.roomId);
            h.nav.markRoomDeleted(event.roomId);
            break;
          case 'workspace_upserted':
            h.upsertWorkspaceState(event.workspace);
            break;
          case 'workspace_deleted':
            h.removeWorkspaceState(event.path);
            break;
          default:
            break;
        }
      },
      () => {
        void catalogHandlersRef.current.reloadRooms();
      },
    );
    const onOnline = () => {
      void catalogHandlersRef.current.reloadRooms();
    };
    window.addEventListener('online', onOnline);
    return () => {
      unsubscribe();
      window.removeEventListener('online', onOnline);
    };
  }, []);

  const room = routeRoomId ? rooms.find((r) => r.id === routeRoomId) : undefined;
  const sourceRoomId = pluginRoomId ?? usageRoomId;
  const pluginContextRoom = sourceRoomId ? rooms.find((r) => r.id === sourceRoomId) : undefined;
  const chatRouteState = routeRoomId
    ? resolveChatRouteViewState({ roomExists: Boolean(room), loadState: roomsLoadState })
    : 'ready';
  const pluginSourceRoomState = resolvePluginSourceRoomState({
    roomId: pluginRoomId,
    roomExists: Boolean(pluginRoomId && rooms.some((r) => r.id === pluginRoomId)),
    loadState: roomsLoadState,
  });

  const activeWorkspacePath =
    activeView === 'plugin-console' || activeView === 'usage'
      ? (pluginContextRoom?.workspacePath ?? '')
      : routeRoomId
        ? (room?.workspacePath ?? '')
        : isNewChatRoute
          ? draftWorkspacePath
          : '';

  const sessionKey = deriveSessionKey(room, draftWorkspacePath);
  const sessionViewKey = deriveSessionViewKey(room, draftKey);
  const selectedAgent = deriveSelectedAgent(activeWorkspacePath, sessionKey, agentBySession);
  const hasExplicitAgent = Boolean(agentBySession[sessionKey]);
  const approvalMode = deriveApprovalMode(room, draftApprovalMode, defaultApprovalMode);
  const activePersonaId = room?.defaultPersonaId ?? draftPersonaId ?? defaultPersonaId;
  const persona = personas.find((p) => p.id === activePersonaId) ?? personas[0];

  const recentWorkspaces = useMemo(
    () => deriveRecentWorkspaces(workspaces, rooms),
    [workspaces, rooms],
  );

  const selectAgent = useCallback(
    (next: AgentKind) => {
      setSessionAgent(sessionKey, next);
    },
    [sessionKey, setSessionAgent],
  );

  useEffect(() => {
    if (room?.workspacePath) {
      expandWorkspace(room.workspacePath);
    }
  }, [room?.workspacePath]);

  useEffect(() => {
    if (isNewChatRoute && draftWorkspacePath) {
      expandWorkspace(draftWorkspacePath);
    }
  }, [isNewChatRoute, draftWorkspacePath]);

  useEffect(() => {
    if (!room?.id) {
      setHasActiveShare(false);
      return;
    }
    let cancelled = false;
    void listRoomShares(room.id)
      .then((res) => {
        if (cancelled) return;
        const live = res.shares.some(
          (s) =>
            s.status !== 'revoked' && (s.expiresAt === undefined || Date.now() <= s.expiresAt),
        );
        setHasActiveShare(live);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [room?.id, shareRefreshSeq]);

  const actions = useRoomActions({
    nav,
    rooms,
    roomsRef,
    room,
    draftKey,
    draftWorkspacePath,
    draftPersonaId,
    setDraftPersonaId,
    draftApprovalMode,
    setDraftApprovalMode,
    clearDraftOverridesForKey,
    defaultApprovalMode,
    agentBySession,
    selectedAgent,
    setSessionAgent,
    setShareModalOpen,
    preserveShareModalForPath,
    collapseSidebarOnMobile,
    clearError,
    report,
    upsertRoomState,
    removeRoomState,
    replaceDeletedPersonaInRooms,
    upsertWorkspaceState,
    removeWorkspaceState,
    replaceRoom,
    bumpShareRefresh,
  });

  const value = useMemo<RoomContextValue>(
    () => ({
      rooms,
      workspaces,
      roomsLoadState,
      roomsLoadError,
      reloadRooms,
      room,
      chatRouteState,
      pluginContextRoom,
      pluginSourceRoomState,
      activeWorkspacePath,
      draftWorkspacePath,
      draftPersonaId,
      activePersonaId,
      persona,
      agentBySession,
      sessionKey,
      sessionViewKey,
      selectedAgent,
      hasExplicitAgent,
      selectAgent,
      approvalMode,
      online,
      recentWorkspaces,
      shareRefreshSeq,
      hasActiveShare,
      setHasActiveShare,
      bumpShareRefresh,
      replaceRoom,
      ...actions,
    }),
    [
      rooms,
      workspaces,
      roomsLoadState,
      roomsLoadError,
      reloadRooms,
      room,
      chatRouteState,
      pluginContextRoom,
      pluginSourceRoomState,
      activeWorkspacePath,
      draftWorkspacePath,
      draftPersonaId,
      activePersonaId,
      persona,
      agentBySession,
      sessionKey,
      sessionViewKey,
      selectedAgent,
      hasExplicitAgent,
      selectAgent,
      approvalMode,
      online,
      recentWorkspaces,
      shareRefreshSeq,
      hasActiveShare,
      bumpShareRefresh,
      replaceRoom,
      actions,
    ],
  );

  return <RoomContext.Provider value={value}>{children}</RoomContext.Provider>;
}

export function useRooms(): RoomContextValue {
  const ctx = useContext(RoomContext);
  if (!ctx) throw new Error('useRooms must be used within RoomProvider');
  return ctx;
}
