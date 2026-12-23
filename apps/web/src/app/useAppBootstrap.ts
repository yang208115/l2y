import { useCallback, useEffect, useState } from 'react';
import {
  DEFAULT_APPROVAL_MODE,
  type AgentKind,
  type ApprovalMode,
  type Persona,
  type PluginAgent,
  type ResolvedPluginPanel,
  type Room,
  type Skill,
  type UtilityAiSettingsStatus,
  type Workspace,
} from '@l2y/shared';
import {
  getPersonalCapabilities,
  getSettings,
  getUtilityAiSettings,
  listPersonas,
  listPlugins,
  listRoomShares,
  listRooms,
  listWorkspaces,
} from '../api/client.js';
import type { SettingsTab } from '../components/SettingsModal.js';
import { usePetsSettings, type PetSessionSignal } from '../pets/store.js';
import { useSoundEnabled } from '../sound.js';
import { useColorScheme } from '../theme.js';
import {
  persistAgentBySession,
  persistCollapsedWorkspaces,
  persistWorkbenchOpen,
  readAgentBySession,
  readCollapsedWorkspaces,
  readInitialWorkbenchOpen,
} from './storage.js';
import { useAgentCapabilities } from './useAgentCapabilities.js';
import { useRoomActions } from './useRoomActions.js';

export function useAppBootstrap() {
  const [rooms, setRooms] = useState<Room[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeId, setActiveId] = useState<string>();
  const [draftWorkspacePath, setDraftWorkspacePath] = useState('');
  const [draftPersonaId, setDraftPersonaId] = useState<string>();
  const [defaultApprovalMode, setDefaultApprovalMode] = useState<ApprovalMode>(DEFAULT_APPROVAL_MODE);
  const [draftApprovalMode, setDraftApprovalMode] = useState<ApprovalMode | undefined>();
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>(
    readCollapsedWorkspaces,
  );
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [defaultId, setDefaultId] = useState('default-personal');
  const [skills, setSkills] = useState<Skill[]>([]);
  const [pluginAgents, setPluginAgents] = useState<PluginAgent[]>([]);
  const [pluginPanels, setPluginPanels] = useState<ResolvedPluginPanel[]>([]);
  const [extensionsRefreshSeq, setExtensionsRefreshSeq] = useState(0);
  const [agentBySession, setAgentBySession] = useState<Record<string, AgentKind>>(readAgentBySession);
  const [utilityAiStatus, setUtilityAiStatus] = useState<UtilityAiSettingsStatus>();
  const [online, setOnline] = useState(false);
  const [error, setError] = useState('');
  const [errorSeq, setErrorSeq] = useState(0);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [shareRefreshSeq, setShareRefreshSeq] = useState(0);
  const [hasActiveShare, setHasActiveShare] = useState(false);
  const bumpShareRefresh = useCallback(() => setShareRefreshSeq((n) => n + 1), []);
  const [petSignal, setPetSignal] = useState<PetSessionSignal>({
    mood: 'idle',
    approvalCount: 0,
    eventId: 0,
  });
  const [settings, setSettings] = useState<SettingsTab>();
  const [activeView, setActiveView] = useState<'chat' | 'plugin-console'>('chat');
  const [consolePluginId, setConsolePluginId] = useState<string | undefined>();
  const [runtimePluginSummary, setRuntimePluginSummary] = useState<{
    total: number;
    running: number;
  }>({ total: 0, running: 0 });
  const [folder, setFolder] = useState<'workspace' | 'bind'>();
  const [pendingDelete, setPendingDelete] = useState<Room>();
  const [deleting, setDeleting] = useState(false);
  const [collapsed, setCollapsed] = useState(() => matchMedia('(max-width: 780px)').matches);
  const [workbenchOpen, setWorkbenchOpen] = useState<boolean>(readInitialWorkbenchOpen);
  const [workbenchMaximized, setWorkbenchMaximized] = useState(false);
  const { dark, toggle: toggleTheme } = useColorScheme();
  const { enabled: soundEnabled, toggle: toggleSound } = useSoundEnabled();
  const { settings: petsSettings, toggleEnabled: togglePetsEnabled } = usePetsSettings();

  const room = rooms.find((r) => r.id === activeId);
  const activeWorkspacePath = room ? room.workspacePath : draftWorkspacePath;
  const approvalMode: ApprovalMode = room
    ? (room.approvalMode ?? (room.autoApprove ? 'auto' : 'manual'))
    : (draftApprovalMode ?? defaultApprovalMode);
  const safetyGuardReady = Boolean(
    utilityAiStatus?.safetyGuardReady
    ?? (utilityAiStatus && utilityAiStatus.apiKeySource !== 'none' && utilityAiStatus.apiKeySource !== 'oauth'),
  );
  const sessionKey = room?.id ?? `draft:${draftWorkspacePath}`;
  const selectedAgent: AgentKind = activeWorkspacePath ? (agentBySession[sessionKey] ?? 'personal') : 'personal';

  const setSessionAgent = useCallback((key: string, next: AgentKind) => {
    setAgentBySession((prev) => {
      if (prev[key] === next) return prev;
      const updated = { ...prev, [key]: next };
      persistAgentBySession(updated);
      return updated;
    });
  }, []);

  const selectAgent = useCallback((next: AgentKind) => {
    setSessionAgent(sessionKey, next);
  }, [sessionKey, setSessionAgent]);

  const persona =
    personas.find((p) => p.id === (room?.defaultPersonaId ?? draftPersonaId ?? defaultId)) ??
    personas[0];

  const recentWorkspaces = Array.from(
    new Set([
      ...workspaces.map((w) => w.path),
      ...rooms.map((r) => r.workspacePath).filter(Boolean),
    ]),
  ).slice(0, 6);

  const clearError = useCallback(() => {
    setError('');
  }, []);

  const report = useCallback((err: Error) => {
    setError(err.message);
    setErrorSeq((n) => n + 1);
  }, []);

  const handlePetSignal = useCallback((next: PetSessionSignal) => {
    setPetSignal((prev) =>
      prev.mood === next.mood &&
      prev.agent === next.agent &&
      prev.label === next.label &&
      prev.approvalCount === next.approvalCount &&
      prev.eventId === next.eventId
        ? prev
        : next,
    );
  }, []);

  const effectivePetSignal: PetSessionSignal =
    error && petSignal.mood === 'idle'
      ? { mood: 'error', label: '哎呀出错了', approvalCount: 0, eventId: errorSeq }
      : petSignal;

  const upsertWorkspaceState = useCallback((ws: Workspace) => {
    setWorkspaces((prev) => [ws, ...prev.filter((item) => item.path !== ws.path)]);
  }, []);

  const replaceRoom = useCallback((updated: Room) => {
    setRooms((prev) =>
      prev.map((r) => (r.id === updated.id ? updated : r)).sort((a, b) => b.updatedAt - a.updatedAt),
    );
  }, []);

  const expandWorkspace = useCallback((workspacePath: string) => {
    if (!workspacePath) return;
    setCollapsedWorkspaces((prev) => {
      if (!prev[workspacePath]) return prev;
      const next = { ...prev, [workspacePath]: false };
      persistCollapsedWorkspaces(next);
      return next;
    });
  }, []);

  const toggleWorkspace = useCallback((workspacePath: string) => {
    setCollapsedWorkspaces((prev) => {
      const next = { ...prev, [workspacePath]: !prev[workspacePath] };
      persistCollapsedWorkspaces(next);
      return next;
    });
  }, []);

  const openWorkbench = useCallback(() => {
    setWorkbenchOpen((prev) => {
      if (prev) return prev;
      persistWorkbenchOpen(true);
      return true;
    });
  }, []);

  const toggleWorkbench = useCallback(() => {
    setWorkbenchOpen((prev) => {
      const next = !prev;
      if (!next) setWorkbenchMaximized(false);
      persistWorkbenchOpen(next);
      return next;
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        toggleWorkbench();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toggleWorkbench]);

  useEffect(() => {
    let disposed = false;
    void Promise.all([listRooms(), listWorkspaces(), listPersonas()])
      .then(([sessions, wsList, profiles]) => {
        if (disposed) return;
        setRooms(sessions);
        setWorkspaces(wsList);
        if (sessions.length > 0) {
          setActiveId(sessions[0].id);
          if (sessions[0].workspacePath) {
            expandWorkspace(sessions[0].workspacePath);
          }
        } else {
          setActiveId(undefined);
          setDraftWorkspacePath('');
        }
        setDefaultId(profiles.defaultPersonaId);
        setPersonas(profiles.personas);
        setOnline(true);
      })
      .catch(report);
    void getUtilityAiSettings()
      .then((next) => {
        if (!disposed) setUtilityAiStatus(next);
      })
      .catch(() => {});
    void getSettings()
      .then((next) => {
        if (!disposed) setDefaultApprovalMode(next.defaultApprovalMode);
      })
      .catch(() => {});
    const mobile = matchMedia('(max-width: 780px)');
    const resize = () => setCollapsed(mobile.matches);
    mobile.addEventListener('change', resize);
    return () => {
      disposed = true;
      mobile.removeEventListener('change', resize);
    };
  }, [expandWorkspace, report]);

  const activePersonaId = room?.defaultPersonaId ?? draftPersonaId ?? defaultId;
  const refreshExtensions = useCallback(async () => {
    try {
      const [capabilities, pluginRes] = await Promise.all([
        getPersonalCapabilities({
          workspacePath: activeWorkspacePath || undefined,
          personaId: activePersonaId || undefined,
        }),
        listPlugins(activeWorkspacePath || undefined).catch(() => null),
      ]);
      setSkills(capabilities.skills);
      setPluginAgents(capabilities.pluginAgents ?? []);
      setPluginPanels(capabilities.panels ?? []);
      if (pluginRes) {
        const runtimePlugins = pluginRes.plugins.filter((p) => Boolean(p.runtime));
        const running = runtimePlugins.filter((p) => p.runtimeState?.status === 'running').length;
        setRuntimePluginSummary({ total: runtimePlugins.length, running });
      }
      setExtensionsRefreshSeq((n) => n + 1);
    } catch {
      // Non-fatal background refresh
    }
  }, [activeWorkspacePath, activePersonaId]);

  useEffect(() => {
    void refreshExtensions();
  }, [refreshExtensions]);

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
          (s) => s.status !== 'revoked' && (s.expiresAt === undefined || Date.now() <= s.expiresAt),
        );
        setHasActiveShare(live);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [room?.id, shareRefreshSeq]);

  const openPluginConsole = useCallback((pluginId?: string) => {
    if (pluginId) setConsolePluginId(pluginId);
    setActiveView('plugin-console');
    setSettings(undefined);
    clearError();
    if (matchMedia('(max-width: 780px)').matches) setCollapsed(true);
  }, [clearError]);

  const agentCaps = useAgentCapabilities(activeWorkspacePath, report);
  const actions = useRoomActions({
    rooms,
    setRooms,
    setWorkspaces,
    room,
    activeId,
    setActiveId,
    draftWorkspacePath,
    setDraftWorkspacePath,
    draftPersonaId,
    setDraftPersonaId,
    draftApprovalMode,
    setDraftApprovalMode,
    defaultApprovalMode,
    defaultId,
    setDefaultId,
    persona,
    setPersonas,
    agentBySession,
    setAgentBySession,
    selectedAgent,
    setSessionAgent,
    pendingDelete,
    setPendingDelete,
    deleting,
    setDeleting,
    folder,
    setActiveView,
    setShareModalOpen,
    setSettings,
    setCollapsed,
    clearError,
    report,
    upsertWorkspaceState,
    replaceRoom,
    expandWorkspace,
    bumpShareRefresh,
  });

  return {
    rooms,
    workspaces,
    room,
    activeWorkspacePath,
    draftWorkspacePath,
    draftPersonaId,
    collapsedWorkspaces,
    personas,
    defaultId,
    persona,
    skills,
    pluginAgents,
    pluginPanels,
    extensionsRefreshSeq,
    agentBySession,
    sessionKey,
    selectedAgent,
    selectAgent,
    ...agentCaps,
    approvalMode,
    defaultApprovalMode,
    setDefaultApprovalMode,
    safetyGuardReady,
    utilityAiStatus,
    setUtilityAiStatus,
    online,
    error,
    clearError,
    report,
    shareModalOpen,
    setShareModalOpen,
    shareRefreshSeq,
    hasActiveShare,
    setHasActiveShare,
    bumpShareRefresh,
    effectivePetSignal,
    handlePetSignal,
    settings,
    setSettings,
    activeView,
    setActiveView,
    consolePluginId,
    setConsolePluginId,
    runtimePluginSummary,
    folder,
    setFolder,
    pendingDelete,
    setPendingDelete,
    deleting,
    collapsed,
    setCollapsed,
    workbenchOpen,
    workbenchMaximized,
    setWorkbenchMaximized,
    openWorkbench,
    toggleWorkbench,
    dark,
    toggleTheme,
    soundEnabled,
    toggleSound,
    petsSettings,
    togglePetsEnabled,
    recentWorkspaces,
    toggleWorkspace,
    refreshExtensions,
    openPluginConsole,
    replaceRoom,
    ...actions,
  };
}
