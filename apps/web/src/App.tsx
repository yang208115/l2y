import { useCallback, useEffect, useState } from 'react';
import type {
  AgentKind,
  AgyCapabilities,
  Artifact,
  CustomAgent,
  Persona,
  ReasoningEffort,
  Room,
  SendMessageInput,
  Skill,
  UpdateAgyConfigInput,
  Workspace,
} from '@l2y/shared';
import { X } from 'lucide-react';
import {
  addWorkspace,
  cancelTask,
  createRoom,
  deleteRoom,
  editAndResendMessage,
  getAgyModels,
  listCustomAgents,
  listPersonas,
  listRooms,
  listSkills,
  listWorkspaces,
  removeWorkspace,
  resolveApproval,
  rollbackMessage,
  sendMessage,
  setDefaultPersona,
  updateAgyConfig,
  updatePersona,
  updateRoom,
  uploadRoomFiles,
} from './api/client.js';
import { ApprovalBanner } from './components/ApprovalBanner.js';
import { ArtifactDrawer } from './components/ArtifactDrawer.js';
import { ChatTimeline } from './components/ChatTimeline.js';
import { MessageComposer } from './components/MessageComposer.js';
import { ConfirmModal } from './components/Modal.js';
import { SettingsModal, type SettingsTab } from './components/SettingsModal.js';
import { Sidebar } from './components/Sidebar.js';
import { WorkspaceBar, WorkspaceModal } from './components/WorkspaceBar.js';
import { useSoundEnabled } from './sound.js';
import { useColorScheme } from './theme.js';
import { useSession } from './useSession.js';

const BASE_TITLE = 'l2y — 个人智能体工作室';

interface SessionProps {
  room?: Room;
  workspacePath: string;
  persona?: Persona;
  personas: Persona[];
  defaultPersonaId: string;
  skills: Skill[];
  customAgents: CustomAgent[];
  selectedAgent: AgentKind;
  hasExplicitAgent: boolean;
  onSelectAgent: (agent: AgentKind) => void;
  onSelectPersona: (personaId: string) => Promise<void> | void;
  agyCaps?: AgyCapabilities;
  agyLoading?: boolean;
  autoApprove: boolean;
  dark: boolean;
  soundEnabled: boolean;
  collapsed: boolean;
  onExpand: () => void;
  onBind: () => void;
  onRename: (title: string) => Promise<void>;
  onToggleAutoApprove: (next: boolean) => Promise<void>;
  onSettings: (tab: SettingsTab) => void;
  onChangeReasoningEffort?: (effort: ReasoningEffort | '') => Promise<void>;
  onLoadAgyModels?: (refresh?: boolean) => Promise<void>;
  onUpdateAgyConfig?: (input: UpdateAgyConfigInput) => Promise<void>;
  onRoom: (room: Room) => void;
  onError: (error: Error) => void;
  onSend: (input: SendMessageInput, files?: File[]) => Promise<void>;
}

function Session({
  room,
  workspacePath,
  persona,
  personas,
  defaultPersonaId,
  skills,
  customAgents,
  selectedAgent,
  hasExplicitAgent,
  onSelectAgent,
  onSelectPersona,
  agyCaps,
  agyLoading,
  autoApprove,
  dark,
  soundEnabled,
  collapsed,
  onExpand,
  onBind,
  onRename,
  onToggleAutoApprove,
  onSettings,
  onChangeReasoningEffort,
  onLoadAgyModels,
  onUpdateAgyConfig,
  onRoom,
  onError,
  onSend,
}: SessionProps) {
  const { messages, artifacts, approvals, streaming, loaded, connected } = useSession(
    room?.id,
    onRoom,
    onError,
    soundEnabled,
  );
  const [drawer, setDrawer] = useState<Artifact | true>();
  const [restoreDraft, setRestoreDraft] = useState<{
    id: number;
    content: string;
    artifactIds: string[];
  }>();

  useEffect(() => {
    setRestoreDraft(undefined);
  }, [room?.id]);

  useEffect(() => {
    document.title = approvals.length > 0 ? `(${approvals.length}) 待审批 · ${BASE_TITLE}` : BASE_TITLE;
    return () => {
      document.title = BASE_TITLE;
    };
  }, [approvals.length]);

  let inferredAgent: AgentKind | undefined;
  if (room && workspacePath && !hasExplicitAgent && messages.length > 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      const candidate =
        m.targetAgent ??
        (m.senderType === 'personal' || m.senderType === 'codex' || m.senderType === 'agy'
          ? m.senderType
          : undefined);
      if (candidate && room.participants.includes(candidate)) {
        inferredAgent = candidate;
        break;
      }
    }
  }
  const effectiveSelectedAgent = hasExplicitAgent ? selectedAgent : (inferredAgent ?? selectedAgent);

  return (
    <>
      <WorkspaceBar
        room={room}
        workspacePath={workspacePath}
        autoApprove={autoApprove}
        collapsed={collapsed}
        onExpand={onExpand}
        onBind={onBind}
        onRename={onRename}
        onToggleAutoApprove={onToggleAutoApprove}
        artifactCount={artifacts.length}
        onOpenArtifacts={() => setDrawer(true)}
        onOpenCollaborators={() => onSettings('Collaborators')}
      />

      {!connected && loaded && (
        <div role="status" className="notice-strip">
          <span>正在重新连接会话流...</span>
        </div>
      )}

      {(messages.length > 0 || streaming) && (
        <ChatTimeline
          messages={messages}
          streaming={streaming}
          artifacts={artifacts}
          busy={Boolean(streaming)}
          onSelectArtifact={setDrawer}
          onAnswerQuestions={(content, targetAgent) =>
            onSend({ content, targetAgent, inputArtifactIds: [] })
          }
          onRollbackMessage={
            room
              ? async (msg) => {
                  try {
                    const res = await rollbackMessage(room.id, msg.id);
                    setRestoreDraft({
                      id: Date.now(),
                      content: res.message.content,
                      artifactIds: res.message.artifactIds,
                    });
                    if (res.message.targetAgent) {
                      onSelectAgent(res.message.targetAgent);
                    }
                  } catch (err) {
                    onError(err as Error);
                  }
                }
              : undefined
          }
          onEditMessage={
            room
              ? async (msg, nextContent) => {
                  try {
                    await editAndResendMessage(room.id, msg.id, {
                      content: nextContent,
                      targetAgent: msg.targetAgent,
                    });
                  } catch (err) {
                    onError(err as Error);
                    throw err;
                  }
                }
              : undefined
          }
          persona={persona}
          dark={dark}
        />
      )}

      {!loaded && !streaming && (
        <div className="m-auto text-[13.5px] text-[var(--ink-muted)]">
          {connected ? '正在加载会话...' : '正在连接...'}
        </div>
      )}

      <ApprovalBanner
        approvals={approvals}
        onResolve={(id, approved) => {
          void resolveApproval(id, approved).catch(onError);
        }}
        onAutoApprove={() => onToggleAutoApprove(true)}
      />

      <MessageComposer
        room={room}
        workspacePath={workspacePath}
        persona={persona}
        personas={personas}
        defaultPersonaId={defaultPersonaId}
        skills={skills}
        customAgents={customAgents}
        selectedAgent={effectiveSelectedAgent}
        onSelectAgent={onSelectAgent}
        onSelectPersona={onSelectPersona}
        agyCaps={agyCaps}
        agyLoading={agyLoading}
        autoApprove={autoApprove}
        onToggleAutoApprove={onToggleAutoApprove}
        empty={loaded && !messages.length && !streaming}
        artifacts={artifacts}
        onSettings={() => onSettings('Personas')}
        onOpenAgents={() => onSettings('Agents')}
        onOpenSkills={() => onSettings('Skills')}
        onOpenMcp={() => onSettings('MCP')}
        onOpenMemory={() => onSettings('Memory')}
        onOpenCollaborators={() => onSettings('Collaborators')}
        onBind={onBind}
        onChangeReasoningEffort={onChangeReasoningEffort}
        onLoadAgyModels={onLoadAgyModels}
        onUpdateAgyConfig={onUpdateAgyConfig}
        onCancel={
          room && streaming
            ? async () => {
                await cancelTask(room.id, streaming.taskId).catch(onError);
              }
            : undefined
        }
        restoreDraft={restoreDraft}
        onSend={(content, targetAgent, inputArtifactIds, files) =>
          onSend({ content, targetAgent, inputArtifactIds }, files)
        }
      />

      {drawer && (
        <ArtifactDrawer
          artifacts={artifacts}
          selected={drawer === true ? undefined : drawer}
          onClose={() => setDrawer(undefined)}
          onSettings={() => {
            setDrawer(undefined);
            onSettings('Collaborators');
          }}
        />
      )}
    </>
  );
}

const COLLAPSED_WS_KEY = 'l2y.collapsedWorkspaces';
const AGENT_BY_SESSION_KEY = 'l2y.agentBySession';

function isAgentKind(value: unknown): value is AgentKind {
  return value === 'personal' || value === 'codex' || value === 'agy';
}

function readAgentBySession(): Record<string, AgentKind> {
  try {
    const raw = localStorage.getItem(AGENT_BY_SESSION_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, AgentKind> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (isAgentKind(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function persistAgentBySession(next: Record<string, AgentKind>): void {
  try {
    localStorage.setItem(AGENT_BY_SESSION_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
}

function readCollapsedWorkspaces(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(COLLAPSED_WS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'boolean') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export default function App() {
  const [rooms, setRooms] = useState<Room[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeId, setActiveId] = useState<string>();
  const [draftWorkspacePath, setDraftWorkspacePath] = useState('');
  const [draftPersonaId, setDraftPersonaId] = useState<string>();
  const [draftAutoApprove, setDraftAutoApprove] = useState(false);
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>(
    readCollapsedWorkspaces,
  );
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [defaultId, setDefaultId] = useState('default-personal');
  const [skills, setSkills] = useState<Skill[]>([]);
  const [customAgents, setCustomAgents] = useState<CustomAgent[]>([]);
  const [agentBySession, setAgentBySession] = useState<Record<string, AgentKind>>(readAgentBySession);
  const [agyCaps, setAgyCaps] = useState<AgyCapabilities>();
  const [agyLoading, setAgyLoading] = useState(false);
  const [online, setOnline] = useState(false);
  const [error, setError] = useState('');
  const [settings, setSettings] = useState<SettingsTab>();
  const [folder, setFolder] = useState<'workspace' | 'bind'>();
  const [pendingDelete, setPendingDelete] = useState<Room>();
  const [deleting, setDeleting] = useState(false);
  const [collapsed, setCollapsed] = useState(() => matchMedia('(max-width: 780px)').matches);
  const { dark, toggle: toggleTheme } = useColorScheme();
  const { enabled: soundEnabled, toggle: toggleSound } = useSoundEnabled();

  const room = rooms.find((r) => r.id === activeId);
  const activeWorkspacePath = room ? room.workspacePath : draftWorkspacePath;
  const autoApprove = room ? room.autoApprove : draftAutoApprove;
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
  const report = useCallback((err: Error) => setError(err.message), []);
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
      try {
        localStorage.setItem(COLLAPSED_WS_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage quota errors
      }
      return next;
    });
  }, []);

  const toggleWorkspace = useCallback((workspacePath: string) => {
    setCollapsedWorkspaces((prev) => {
      const next = { ...prev, [workspacePath]: !prev[workspacePath] };
      try {
        localStorage.setItem(COLLAPSED_WS_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage quota errors
      }
      return next;
    });
  }, []);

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
    const mobile = matchMedia('(max-width: 780px)');
    const resize = () => setCollapsed(mobile.matches);
    mobile.addEventListener('change', resize);
    return () => {
      disposed = true;
      mobile.removeEventListener('change', resize);
    };
  }, [expandWorkspace, report]);

  const refreshExtensions = useCallback(async () => {
    try {
      const [skillList, agentList] = await Promise.all([
        listSkills({ workspacePath: activeWorkspacePath || undefined }),
        listCustomAgents(),
      ]);
      setSkills(skillList);
      setCustomAgents(agentList);
    } catch {
      // Non-fatal background refresh
    }
  }, [activeWorkspacePath]);

  useEffect(() => {
    void refreshExtensions();
  }, [refreshExtensions]);

  function select(id?: string) {
    setActiveId(id);
    setError('');
    if (id) {
      const target = rooms.find((r) => r.id === id);
      if (target?.workspacePath) {
        expandWorkspace(target.workspacePath);
      }
    }
    if (matchMedia('(max-width: 780px)').matches) setCollapsed(true);
  }

  function startDraft(workspacePath = '') {
    setActiveId(undefined);
    setDraftWorkspacePath(workspacePath);
    setDraftPersonaId(undefined);
    setDraftAutoApprove(false);
    setError('');
    if (workspacePath) {
      expandWorkspace(workspacePath);
    }
    if (matchMedia('(max-width: 780px)').matches) setCollapsed(true);
  }

  async function confirmRemove() {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    try {
      await deleteRoom(pendingDelete.id);
      const remaining = rooms.filter((r) => r.id !== pendingDelete.id);
      setRooms(remaining);
      setAgentBySession((prev) => {
        if (!(pendingDelete.id in prev)) return prev;
        const { [pendingDelete.id]: _removed, ...rest } = prev;
        persistAgentBySession(rest);
        return rest;
      });
      if (pendingDelete.id === activeId) {
        const deletedWs = pendingDelete.workspacePath;
        if (deletedWs) {
          const sameWs = remaining.find((r) => r.workspacePath === deletedWs);
          if (sameWs) {
            select(sameWs.id);
          } else {
            startDraft(deletedWs);
          }
        } else {
          const nextIndependent = remaining.find((r) => !r.workspacePath);
          if (nextIndependent) {
            select(nextIndependent.id);
          } else {
            startDraft('');
          }
        }
      }
      setPendingDelete(undefined);
    } catch (err) {
      report(err as Error);
      setPendingDelete(undefined);
    } finally {
      setDeleting(false);
    }
  }

  async function send(input: SendMessageInput, files: File[] = []) {
    setError('');
    if (room) {
      try {
        let uploadedIds: string[] = [];
        if (files.length > 0) {
          const uploaded = await uploadRoomFiles(room.id, files);
          uploadedIds = uploaded.map((a) => a.id);
        }
        await sendMessage(room.id, {
          ...input,
          inputArtifactIds: [...input.inputArtifactIds, ...uploadedIds],
        });
        if (input.targetAgent) {
          setSessionAgent(room.id, input.targetAgent);
        }
      } catch (err) {
        report(err as Error);
        throw err;
      }
      return;
    }

    let created: Room | undefined;
    try {
      created = await createRoom({
        workspacePath: draftWorkspacePath,
        title: '新对话',
        defaultPersonaId: draftPersonaId,
        autoApprove: draftAutoApprove,
      });
      let uploadedIds: string[] = [];
      if (files.length > 0) {
        const uploaded = await uploadRoomFiles(created.id, files);
        uploadedIds = uploaded.map((a) => a.id);
      }
      await sendMessage(created.id, {
        ...input,
        inputArtifactIds: [...input.inputArtifactIds, ...uploadedIds],
      });
      setRooms((prev) => [created!, ...prev]);
      if (created.workspacePath) {
        upsertWorkspaceState({
          path: created.workspacePath,
          createdAt: created.createdAt,
          updatedAt: created.updatedAt,
        });
        expandWorkspace(created.workspacePath);
      }
      setDraftPersonaId(undefined);
      setDraftAutoApprove(false);
      const nextAgent = input.targetAgent ?? agentBySession[`draft:${draftWorkspacePath}`] ?? 'personal';
      setSessionAgent(created!.id, nextAgent);
      setActiveId(created.id);
    } catch (err) {
      if (created) {
        void deleteRoom(created.id).catch(() => {});
      }
      report(err as Error);
      throw err;
    }
  }

  async function handleAddWorkspace(workspacePath: string) {
    const ws = await addWorkspace(workspacePath);
    upsertWorkspaceState(ws);
    expandWorkspace(ws.path);
    startDraft(ws.path);
  }

  async function handleRemoveWorkspace(workspacePath: string) {
    setError('');
    try {
      await removeWorkspace(workspacePath);
      setWorkspaces((prev) => prev.filter((w) => w.path !== workspacePath));
      if (!activeId && draftWorkspacePath === workspacePath) {
        setDraftWorkspacePath('');
      }
    } catch (err) {
      report(err as Error);
    }
  }

  async function renameCurrentRoom(title: string) {
    if (!room) return;
    try {
      replaceRoom(await updateRoom(room.id, { title }));
    } catch (err) {
      report(err as Error);
    }
  }

  async function toggleAutoApprove(next: boolean) {
    setError('');
    if (!room) {
      setDraftAutoApprove(next);
      return;
    }
    try {
      replaceRoom(await updateRoom(room.id, { autoApprove: next }));
    } catch (err) {
      report(err as Error);
    }
  }

  async function savePersona(saved: Persona, here: boolean, asDefault: boolean) {
    setPersonas((prev) => [...prev.filter((p) => p.id !== saved.id), saved]);
    if (asDefault && saved.id !== defaultId) {
      await setDefaultPersona(saved.id);
      setDefaultId(saved.id);
    }
    if (here) {
      if (room && saved.id !== room.defaultPersonaId) {
        replaceRoom(await updateRoom(room.id, { defaultPersonaId: saved.id }));
      } else if (!room) {
        setDraftPersonaId(saved.id);
      }
    }
    setSettings(undefined);
  }

  async function selectPersona(personaId: string) {
    setError('');
    if (!room) {
      setDraftPersonaId(personaId);
      return;
    }
    if (personaId === room.defaultPersonaId) return;
    try {
      replaceRoom(await updateRoom(room.id, { defaultPersonaId: personaId }));
    } catch (err) {
      report(err as Error);
    }
  }

  async function changeDefaultPersona(personaId: string) {
    await setDefaultPersona(personaId);
    setDefaultId(personaId);
  }

  function handleDeletePersona(deletedId: string, fallbackPersonaId: string) {
    setPersonas((prev) => prev.filter((p) => p.id !== deletedId));
    setRooms((prev) =>
      prev.map((r) =>
        r.defaultPersonaId === deletedId ? { ...r, defaultPersonaId: fallbackPersonaId } : r,
      ),
    );
    if (draftPersonaId === deletedId) {
      setDraftPersonaId(fallbackPersonaId);
    }
  }

  async function changeReasoningEffort(effort: ReasoningEffort | '') {
    if (!persona) return;
    try {
      const updated = await updatePersona(persona.id, { reasoningEffort: effort });
      setPersonas((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
    } catch (err) {
      report(err as Error);
    }
  }

  const loadAgyModels = useCallback(async (refresh = false) => {
    setAgyLoading(true);
    try {
      setAgyCaps(await getAgyModels({ refresh, cwd: activeWorkspacePath || undefined }));
    } catch (err) {
      report(err as Error);
    } finally {
      setAgyLoading(false);
    }
  }, [activeWorkspacePath, report]);

  const changeAgyConfig = useCallback(async (input: UpdateAgyConfigInput) => {
    try {
      setAgyCaps(await updateAgyConfig(input));
    } catch (err) {
      report(err as Error);
    }
  }, [report]);

  return (
    <div className="app">
      {!collapsed && (
        <>
          <button
            type="button"
            className="scrim"
            aria-label="关闭侧边栏"
            onClick={() => setCollapsed(true)}
          />
          <Sidebar
            rooms={rooms}
            workspaces={workspaces}
            current={room}
            draftWorkspacePath={draftWorkspacePath}
            collapsedWorkspaces={collapsedWorkspaces}
            online={online}
            dark={dark}
            soundEnabled={soundEnabled}
            onToggleWorkspace={toggleWorkspace}
            onToggleTheme={toggleTheme}
            onToggleSound={toggleSound}
            onCollapse={() => setCollapsed(true)}
            onSettings={() => setSettings('General')}
            onNewChat={() => startDraft('')}
            onNewInWorkspace={(wsPath) => startDraft(wsPath)}
            onAddWorkspace={() => setFolder('workspace')}
            onRemoveWorkspace={(wsPath) => void handleRemoveWorkspace(wsPath)}
            onSelect={select}
            onDelete={(target) => setPendingDelete(target)}
          />
        </>
      )}

      <main className="main-stage">
        {error && (
          <div role="alert" className="notice-strip error">
            <span>{error}</span>
            <button
              type="button"
              className="icon-btn"
              title="关闭提示"
              aria-label="关闭提示"
              onClick={() => setError('')}
            >
              <X size={15} />
            </button>
          </div>
        )}

        <Session
          key={room?.id ?? `draft:${draftWorkspacePath}`}
          room={room}
          workspacePath={activeWorkspacePath}
          persona={persona}
          personas={personas}
          defaultPersonaId={defaultId}
          skills={skills}
          customAgents={customAgents}
          selectedAgent={selectedAgent}
          hasExplicitAgent={Boolean(agentBySession[sessionKey])}
          onSelectAgent={selectAgent}
          onSelectPersona={selectPersona}
          agyCaps={agyCaps}
          agyLoading={agyLoading}
          autoApprove={autoApprove}
          dark={dark}
          soundEnabled={soundEnabled}
          collapsed={collapsed}
          onExpand={() => setCollapsed(false)}
          onBind={() => setFolder('bind')}
          onRename={renameCurrentRoom}
          onToggleAutoApprove={toggleAutoApprove}
          onSettings={setSettings}
          onChangeReasoningEffort={changeReasoningEffort}
          onLoadAgyModels={loadAgyModels}
          onUpdateAgyConfig={changeAgyConfig}
          onRoom={replaceRoom}
          onError={report}
          onSend={send}
        />
      </main>

      {folder && (
        <WorkspaceModal
          mode={folder}
          workspacePath={activeWorkspacePath}
          recentWorkspaces={recentWorkspaces}
          onClose={() => setFolder(undefined)}
          onSave={async (workspacePath) => {
            if (folder === 'workspace') {
              await handleAddWorkspace(workspacePath);
              return;
            }
            if (!room) {
              if (workspacePath) {
                const ws = await addWorkspace(workspacePath);
                upsertWorkspaceState(ws);
                expandWorkspace(ws.path);
                setDraftWorkspacePath(ws.path);
              } else {
                setDraftWorkspacePath('');
              }
              return;
            }
            const updated = await updateRoom(room.id, { workspacePath });
            replaceRoom(updated);
            if (updated.workspacePath) {
              upsertWorkspaceState({
                path: updated.workspacePath,
                createdAt: updated.updatedAt,
                updatedAt: updated.updatedAt,
              });
              expandWorkspace(updated.workspacePath);
            }
          }}
        />
      )}

      {pendingDelete && (
        <ConfirmModal
          title="删除会话？"
          message={`「${pendingDelete.title}」及其全部消息将被永久删除。`}
          confirmLabel={deleting ? '删除中...' : '删除会话'}
          busy={deleting}
          onConfirm={confirmRemove}
          onClose={() => setPendingDelete(undefined)}
        />
      )}

      {settings && (
        <SettingsModal
          initialTab={settings}
          workspacePath={activeWorkspacePath}
          onClose={() => {
            setSettings(undefined);
            void refreshExtensions();
          }}
          onExtensionsChanged={() => void refreshExtensions()}
          onDefaultPersonaChange={changeDefaultPersona}
          personas={personas}
          currentId={room?.defaultPersonaId ?? draftPersonaId}
          defaultId={defaultId}
          onSave={savePersona}
          onDeletePersona={handleDeletePersona}
        />
      )}
    </div>
  );
}
