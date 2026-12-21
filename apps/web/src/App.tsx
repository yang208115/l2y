import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_APPROVAL_MODE,
  titleTranslationKey,
  type AgentKind,
  type AgyCapabilities,
  type AgyUsageSnapshot,
  type ApprovalMode,
  type Artifact,
  type BtwState,
  type CodexCapabilities,
  type CreateRoomShareInput,
  type CustomAgent,
  type Persona,
  type ReasoningEffort,
  type ResolvedPluginPanel,
  type Room,
  type SendMessageInput,
  type Skill,
  type TranslateDraftInput,
  type TranslateMessageInput,
  type UpdateAgyConfigInput,
  type UtilityAiSettingsStatus,
  type Workspace,
} from '@l2y/shared';
import { X } from 'lucide-react';
import {
  addWorkspace,
  askBtw,
  cancelBtw,
  cancelTask,
  createRoom,
  createRoomShare,
  deleteQueuedMessage,
  deleteRoom,
  discardPausedHandoff,
  dismissBtw,
  editAndResendMessage,
  enqueueMessage,
  generateRoomTitle,
  getAgyModels,
  getAgyUsage,
  getCachedAgyUsage,
  getCodexCapabilities,
  getPersonalCapabilities,
  getSettings,
  getUtilityAiSettings,
  getWorkbenchLocalFile,
  isWorkbenchFilePreviewable,
  listPersonas,
  listPlugins,
  listRoomShares,
  listRooms,
  listWorkspaces,
  promoteBtw,
  removeWorkspace,
  resolveApproval,
  resumePausedHandoff,
  rollbackMessage,
  sendMessage,
  sendQueuedMessageNow,
  setDefaultPersona,
  translateDraft,
  translateMessage,
  updateAgyConfig,
  updateCodexConfig,
  updatePersona,
  updateQueuedMessage,
  updateRoom,
  uploadRoomFiles,
  type ApiRequestError,
} from './api/client.js';
import { ApprovalBanner } from './components/ApprovalBanner.js';
import { ArtifactDrawer } from './components/ArtifactDrawer.js';
import { RoomShareModal } from './components/RoomShareModal.js';
import { ChatTimeline } from './components/ChatTimeline.js';
import type { LocalFilePreviewOutcome } from './components/MarkdownContent.js';
import { MessageComposer } from './components/MessageComposer.js';
import { ConfirmModal } from './components/Modal.js';
import { PausedHandoffBar } from './components/PausedHandoffBar.js';
import { PluginConsoleView } from './components/PluginConsoleView.js';
import { SessionSettingsModal } from './components/SessionSettingsModal.js';
import { SettingsModal, type SettingsTab } from './components/SettingsModal.js';
import { Sidebar } from './components/Sidebar.js';
import { WorkspaceBar, WorkspaceModal } from './components/WorkspaceBar.js';
import { resolveBtwThreadTitle } from './components/workbench/SideQuestionPane.js';
import {
  WorkbenchSidebar,
  type WorkbenchOpenRequest,
} from './components/workbench/WorkbenchSidebar.js';
import type { ParsedLocalFileUrl } from './localFileUrl.js';
import { PetOverlay } from './pets/PetOverlay.js';
import { usePetsSettings, type PetSessionSignal } from './pets/store.js';
import { useSoundEnabled } from './sound.js';
import { folderName } from './format.js';
import { useColorScheme } from './theme.js';
import { useSession, type SessionOutcome } from './useSession.js';

const BASE_TITLE = 'l2y — 个人智能体工作室';

interface SessionProps {
  room?: Room;
  workspacePath: string;
  persona?: Persona;
  personas: Persona[];
  defaultPersonaId: string;
  skills: Skill[];
  customAgents: CustomAgent[];
  pluginPanels: ResolvedPluginPanel[];
  extensionsRefreshSeq: number;
  selectedAgent: AgentKind;
  hasExplicitAgent: boolean;
  onSelectAgent: (agent: AgentKind) => void;
  onSelectPersona: (personaId: string) => Promise<void> | void;
  agyCaps?: AgyCapabilities;
  agyLoading?: boolean;
  agyUsage?: AgyUsageSnapshot | null;
  agyUsageLoading?: boolean;
  agyUsageError?: string;
  codexCaps?: CodexCapabilities;
  codexLoading?: boolean;
  approvalMode: ApprovalMode;
  safetyGuardReady: boolean;
  dark: boolean;
  soundEnabled: boolean;
  collapsed: boolean;
  onExpand: () => void;
  onBind: () => void;
  onRename: (title: string) => Promise<void>;
  onUpdateParticipants: (participants: AgentKind[]) => Promise<void>;
  onChangeApprovalMode: (next: ApprovalMode) => Promise<void>;
  onSettings: (tab: SettingsTab) => void;
  onChangeReasoningEffort?: (effort: ReasoningEffort | '') => Promise<void>;
  onLoadAgyModels?: (refresh?: boolean) => Promise<void>;
  onUpdateAgyConfig?: (input: UpdateAgyConfigInput) => Promise<void>;
  onLoadAgyUsage?: (refresh?: boolean) => Promise<void>;
  onLoadCodexCapabilities?: (refresh?: boolean) => Promise<void>;
  onSelectCodexModel: (model: string | null) => Promise<void>;
  onRoom: (room: Room) => void;
  onError: (error: Error) => void;
  onPetSignal: (signal: PetSessionSignal) => void;
  onSend: (input: SendMessageInput, files?: File[]) => Promise<void>;
  onEnsureRoom: (preferredAgent?: AgentKind) => Promise<Room>;
  onPromoteRoom: (promoted: Room, preferredAgent?: AgentKind) => void;
  utilityAiConfigured: boolean;
  onGenerateTitle: () => Promise<void>;
  onTranslateMessage: (messageId: string, input: TranslateMessageInput) => Promise<void>;
  onTranslateDraft: (input: TranslateDraftInput) => Promise<void>;
  workbenchOpen: boolean;
  workbenchMaximized: boolean;
  onOpenWorkbench: () => void;
  onExitWorkbenchMaximize: () => void;
  onToggleWorkbench: () => void;
  onToggleWorkbenchMaximize: () => void;
  onOpenShare: () => void;
  hasActiveShare: boolean;
  onShareUpdate: () => void;
}

function Session({
  room,
  workspacePath,
  persona,
  personas,
  defaultPersonaId,
  skills,
  customAgents,
  pluginPanels,
  extensionsRefreshSeq,
  selectedAgent,
  hasExplicitAgent,
  onSelectAgent,
  onSelectPersona,
  agyCaps,
  agyLoading,
  agyUsage,
  agyUsageLoading,
  agyUsageError,
  codexCaps,
  codexLoading,
  approvalMode,
  safetyGuardReady,
  dark,
  soundEnabled,
  collapsed,
  onExpand,
  onBind,
  onRename,
  onUpdateParticipants,
  onChangeApprovalMode,
  onSettings,
  onChangeReasoningEffort,
  onLoadAgyModels,
  onUpdateAgyConfig,
  onLoadAgyUsage,
  onLoadCodexCapabilities,
  onSelectCodexModel,
  onRoom,
  onError,
  onPetSignal,
  onSend,
  onEnsureRoom,
  onPromoteRoom,
  utilityAiConfigured,
  onGenerateTitle,
  onTranslateMessage,
  onTranslateDraft,
  workbenchOpen,
  workbenchMaximized,
  onOpenWorkbench,
  onExitWorkbenchMaximize,
  onToggleWorkbench,
  onToggleWorkbenchMaximize,
  onOpenShare,
  hasActiveShare,
  onShareUpdate,
}: SessionProps) {
  const {
    messages,
    artifacts,
    approvals,
    queuedMessages,
    pausedHandoffs,
    btwThreads,
    refreshPausedHandoffs,
    streaming,
    translationStatuses,
    loaded,
    connected,
    lastOutcome,
    taskUpdateSeq,
    usageUpdateSeq,
    shareUpdateSeq,
    liveSpeed,
  } = useSession(
    room?.id,
    onRoom,
    onError,
    soundEnabled,
  );
  const generatingTitle = Boolean(
    room?.id && translationStatuses[titleTranslationKey(room.id)]?.status === 'running',
  );
  const [transientOutcome, setTransientOutcome] = useState<SessionOutcome | null>(null);
  const [drawer, setDrawer] = useState<Artifact | true>();
  const [sessionSettingsTarget, setSessionSettingsTarget] = useState<'default' | 'stats' | null>(null);
  const [handoffActing, setHandoffActing] = useState(false);
  const [workbenchOpenRequest, setWorkbenchOpenRequest] = useState<WorkbenchOpenRequest | null>(null);
  const workbenchRequestSeqRef = useRef(0);
  const [jumpToTurnRequest, setJumpToTurnRequest] = useState<{ turnId: string; seq: number }>();
  const [restoreDraft, setRestoreDraft] = useState<{
    id: number;
    content: string;
    artifactIds: string[];
  }>();

  useEffect(() => {
    setRestoreDraft(undefined);
    setSessionSettingsTarget(null);
    setHandoffActing(false);
    setWorkbenchOpenRequest(null);
    setJumpToTurnRequest(undefined);
  }, [room?.id]);

  const handleAskBtw = useCallback(
    async (question: string, targetAgent: AgentKind, threadId?: string): Promise<BtwState> => {
      try {
        const targetRoom = room ?? (await onEnsureRoom(targetAgent));
        const created = await askBtw(targetRoom.id, {
          question,
          targetAgent,
          ...(threadId ? { threadId } : {}),
        });
        onOpenWorkbench();
        if (room && room.id === targetRoom.id) {
          const seq = ++workbenchRequestSeqRef.current;
          setWorkbenchOpenRequest({
            seq,
            kind: 'btw',
            btwThreadId: created.id,
            title: resolveBtwThreadTitle(created),
          });
        }
        return created;
      } catch (err) {
        onError(err as Error);
        throw err;
      }
    },
    [room, onEnsureRoom, onOpenWorkbench, onError],
  );

  useEffect(() => {
    if (shareUpdateSeq > 0) {
      onShareUpdate();
    }
  }, [shareUpdateSeq, onShareUpdate]);

  const handlePreviewLocalFile = useCallback(
    async (file: ParsedLocalFileUrl): Promise<LocalFilePreviewOutcome> => {
      try {
        const payload = await getWorkbenchLocalFile(
          file.filePath,
          workspacePath.trim() || undefined,
        );
        if (!isWorkbenchFilePreviewable(payload)) {
          return { status: 'fallback', reason: 'not_previewable' };
        }
        onOpenWorkbench();
        const seq = ++workbenchRequestSeqRef.current;
        setWorkbenchOpenRequest({
          seq,
          kind: 'file',
          filePath: payload.path,
          line: file.line,
          endLine: file.endLine,
          payload,
        });
        return { status: 'previewed' };
      } catch (err) {
        const apiErr = err as ApiRequestError;
        if (apiErr.code === 'IS_DIRECTORY') {
          return { status: 'fallback', reason: 'directory' };
        }
        return {
          status: 'error',
          code: apiErr.code,
          statusCode: apiErr.status,
          message: apiErr.message,
        };
      }
    },
    [workspacePath, onOpenWorkbench],
  );

  useEffect(() => {
    if (!lastOutcome) {
      setTransientOutcome(null);
      return;
    }
    setTransientOutcome(lastOutcome);
    const timer = window.setTimeout(() => {
      setTransientOutcome((curr) => (curr?.at === lastOutcome.at ? null : curr));
    }, 3800);
    return () => window.clearTimeout(timer);
  }, [lastOutcome]);

  useEffect(() => {
    if (approvals.length > 0) {
      const first = approvals[0];
      onPetSignal({
        mood: 'waiting_approval',
        agent: first.agent,
        label: approvals.length > 1 ? `${approvals.length} 项待审批` : `待审批: ${first.toolName}`,
        approvalCount: approvals.length,
        eventId: 0,
      });
      return;
    }

    let pendingQuestionAgent: AgentKind | undefined;
    let hasPendingQuestion = Boolean(streaming?.questions);
    if (streaming?.questions) {
      pendingQuestionAgent = streaming.agent;
    } else {
      for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg.senderType === 'user') break;
        if (msg.questions) {
          hasPendingQuestion = true;
          pendingQuestionAgent =
            msg.senderType === 'agy' || msg.senderType === 'codex' || msg.senderType === 'personal'
              ? msg.senderType
              : undefined;
          break;
        }
      }
    }

    if (hasPendingQuestion) {
      onPetSignal({
        mood: 'question',
        agent: pendingQuestionAgent,
        label: '等你回答',
        approvalCount: 0,
        eventId: 0,
      });
      return;
    }

    if (streaming) {
      let runningToolName: string | undefined;
      for (let i = streaming.toolCalls.length - 1; i >= 0; i--) {
        if (streaming.toolCalls[i].status === 'running') {
          runningToolName = streaming.toolCalls[i].toolName;
          break;
        }
      }
      const label = runningToolName
        ? `工具: ${runningToolName.slice(0, 16)}`
        : streaming.statusDetail?.trim()
          ? streaming.statusDetail.trim().slice(0, 18)
          : streaming.reasoning && !streaming.content
            ? '思考中...'
            : '输出回复中...';
      onPetSignal({
        mood: 'working',
        agent: streaming.agent,
        label,
        approvalCount: 0,
        eventId: 0,
      });
      return;
    }

    if (transientOutcome) {
      onPetSignal({
        mood: transientOutcome.kind === 'failed' ? 'error' : 'celebrate',
        agent: transientOutcome.agent,
        label: transientOutcome.kind === 'failed' ? '哎呀出错了' : '搞定啦!',
        approvalCount: 0,
        eventId: transientOutcome.at,
      });
      return;
    }

    onPetSignal({ mood: 'idle', approvalCount: 0, eventId: 0 });
  }, [approvals, streaming, messages, transientOutcome, onPetSignal]);

  useEffect(() => {
    return () => {
      onPetSignal({ mood: 'idle', approvalCount: 0, eventId: 0 });
    };
  }, [onPetSignal]);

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

  async function runHandoffAction<T>(fn: () => Promise<T>): Promise<T | undefined> {
    if (handoffActing) return undefined;
    setHandoffActing(true);
    try {
      return await fn();
    } catch (err) {
      onError(err as Error);
      return undefined;
    } finally {
      setHandoffActing(false);
    }
  }

  return (
    <>
      <div className="session-workbench-shell">
        <div
          className="session-chat-column"
          hidden={workbenchOpen && workbenchMaximized ? true : undefined}
        >
      <WorkspaceBar
        room={room}
        workspacePath={workspacePath}
        approvalMode={approvalMode}
        safetyGuardReady={safetyGuardReady}
        collapsed={collapsed}
        onExpand={onExpand}
        onBind={onBind}
        onRename={onRename}
        utilityAiConfigured={utilityAiConfigured}
        generatingTitle={generatingTitle}
        onGenerateTitle={onGenerateTitle}
        onChangeApprovalMode={onChangeApprovalMode}
        onOpenUtilityAiSettings={() => onSettings('Utility AI')}
        artifactCount={artifacts.length}
        onOpenArtifacts={() => setDrawer(true)}
        onOpenCollaborators={() => onSettings('Collaborators')}
        onOpenSessionSettings={() => setSessionSettingsTarget('default')}
        onOpenShare={onOpenShare}
        hasActiveShare={hasActiveShare}
        workbenchOpen={workbenchOpen}
        onToggleWorkbench={onToggleWorkbench}
      />

      <PausedHandoffBar
        pausedHandoffs={pausedHandoffs}
        busy={Boolean(streaming)}
        queuedCount={queuedMessages.length}
        acting={handoffActing}
        onResume={(sourceTaskId) => {
          if (!room) return;
          void runHandoffAction(async () => {
            await resumePausedHandoff(room.id, sourceTaskId);
            await refreshPausedHandoffs();
          });
        }}
        onDiscard={(sourceTaskId) => {
          if (!room) return;
          void runHandoffAction(async () => {
            await discardPausedHandoff(room.id, sourceTaskId);
            await refreshPausedHandoffs();
          });
        }}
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
          utilityAiConfigured={utilityAiConfigured}
          translationStatuses={translationStatuses}
          onTranslateMessage={onTranslateMessage}
          onTranslateDraft={onTranslateDraft}
          onSelectArtifact={setDrawer}
          onPreviewLocalFile={handlePreviewLocalFile}
          jumpToTurnRequest={jumpToTurnRequest}
          workspacePath={workspacePath}
          onAnswerQuestions={(content, targetAgent) =>
            onSend({ content, targetAgent, inputArtifactIds: [] })
          }
          onAnswerLiveQuestions={
            room
              ? async (content, targetAgent) => {
                  try {
                    const res = await enqueueMessage(room.id, {
                      content,
                      targetAgent,
                      inputArtifactIds: [],
                    });
                    if (res.queued) {
                      await sendQueuedMessageNow(room.id, res.queuedMessage.id);
                    }
                    if (targetAgent) {
                      onSelectAgent(targetAgent);
                    }
                  } catch (err) {
                    onError(err as Error);
                    throw err;
                  }
                }
              : undefined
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
        onAutoApprove={() => onChangeApprovalMode('auto')}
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
        agyUsage={agyUsage}
        agyUsageLoading={agyUsageLoading}
        agyUsageError={agyUsageError}
        codexCaps={codexCaps}
        codexLoading={codexLoading}
        approvalMode={approvalMode}
        onChangeApprovalMode={onChangeApprovalMode}
        onAskBtw={async (question, targetAgent) => {
          await handleAskBtw(question, targetAgent);
        }}
        empty={loaded && !messages.length && !streaming}
        artifacts={artifacts}
        onSettings={() => onSettings('Personas')}
        onOpenSessionSettings={() => setSessionSettingsTarget('stats')}
        contextRefreshSeq={usageUpdateSeq + messages.length + extensionsRefreshSeq}
        statsRefreshSeq={usageUpdateSeq + taskUpdateSeq + messages.length}
        liveSpeed={liveSpeed}
        onOpenAgents={() => onSettings('Agents')}
        onOpenSkills={() => onSettings('Skills')}
        onOpenMcp={() => onSettings('MCP')}
        onOpenMemory={() => onSettings('Memory')}
        onOpenCollaborators={() => onSettings('Collaborators')}
        onBind={onBind}
        onChangeReasoningEffort={onChangeReasoningEffort}
        onLoadAgyModels={onLoadAgyModels}
        onUpdateAgyConfig={onUpdateAgyConfig}
        onLoadAgyUsage={onLoadAgyUsage}
        onLoadCodexCapabilities={onLoadCodexCapabilities}
        onSelectCodexModel={onSelectCodexModel}
        onCancel={
          room && streaming
            ? async () => {
                await cancelTask(room.id, streaming.taskId).catch(onError);
              }
            : undefined
        }
        runningAgent={streaming?.agent}
        queuedMessages={queuedMessages}
        onEnqueue={
          room
            ? async (content, targetAgent, inputArtifactIds, files) => {
                try {
                  let uploadedIds: string[] = [];
                  if (files.length > 0) {
                    const uploaded = await uploadRoomFiles(room.id, files);
                    uploadedIds = uploaded.map((a) => a.id);
                  }
                  await enqueueMessage(room.id, {
                    content,
                    targetAgent,
                    inputArtifactIds: [...inputArtifactIds, ...uploadedIds],
                  });
                  if (targetAgent) {
                    onSelectAgent(targetAgent);
                  }
                } catch (err) {
                  onError(err as Error);
                  throw err;
                }
              }
            : undefined
        }
        onSendQueuedNow={
          room
            ? async (queuedId) => {
                try {
                  await sendQueuedMessageNow(room.id, queuedId);
                } catch (err) {
                  onError(err as Error);
                  throw err;
                }
              }
            : undefined
        }
        onEditQueued={
          room
            ? async (queuedId, content) => {
                try {
                  await updateQueuedMessage(room.id, queuedId, { content });
                } catch (err) {
                  onError(err as Error);
                  throw err;
                }
              }
            : undefined
        }
        onDeleteQueued={
          room
            ? async (queuedId) => {
                try {
                  await deleteQueuedMessage(room.id, queuedId);
                } catch (err) {
                  onError(err as Error);
                  throw err;
                }
              }
            : undefined
        }
        restoreDraft={restoreDraft}
        onSend={(content, targetAgent, inputArtifactIds, files) =>
          onSend({ content, targetAgent, inputArtifactIds }, files)
        }
      />
        </div>

        <WorkbenchSidebar
          open={workbenchOpen}
          maximized={workbenchMaximized}
          room={room}
          roomId={room?.id}
          workspacePath={workspacePath}
          dark={dark}
          refreshKey={taskUpdateSeq}
          messages={messages}
          streaming={streaming}
          artifacts={artifacts}
          btwThreads={btwThreads}
          selectedAgent={effectiveSelectedAgent}
          persona={persona}
          agyCaps={agyCaps}
          codexCaps={codexCaps}
          liveSpeed={liveSpeed}
          pluginPanels={pluginPanels}
          openRequest={workbenchOpenRequest}
          onToggleMaximize={onToggleWorkbenchMaximize}
          onClose={onToggleWorkbench}
          onBindWorkspace={onBind}
          onOpenArtifacts={() => setDrawer(true)}
          onOpenPluginSettings={() => onSettings('Plugins')}
          onAskBtw={handleAskBtw}
          onCancelBtw={
            room
              ? async (threadId) => {
                  try {
                    await cancelBtw(room.id, threadId);
                  } catch (err) {
                    onError(err as Error);
                  }
                }
              : undefined
          }
          onDismissBtw={
            room
              ? async (threadId) => {
                  try {
                    await dismissBtw(room.id, threadId);
                  } catch (err) {
                    onError(err as Error);
                  }
                }
              : undefined
          }
          onPromoteBtw={
            room
              ? async (threadId) => {
                  try {
                    const targetThread = btwThreads.find((item) => item.id === threadId);
                    const promoted = await promoteBtw(room.id, threadId);
                    onPromoteRoom(promoted, targetThread?.agent);
                  } catch (err) {
                    onError(err as Error);
                  }
                }
              : undefined
          }
          onShowAnchor={(messageId) => {
            if (workbenchMaximized) {
              onExitWorkbenchMaximize();
            }
            setJumpToTurnRequest((prev) => ({
              turnId: messageId,
              seq: (prev?.seq ?? 0) + 1,
            }));
          }}
          onInsertToMainChat={(text, agent) => {
            if (workbenchMaximized) {
              onExitWorkbenchMaximize();
            }
            onSelectAgent(agent);
            setRestoreDraft({
              id: Date.now(),
              content: text,
              artifactIds: [],
            });
          }}
          onPreviewLocalFile={handlePreviewLocalFile}
        />
      </div>

      {drawer && (
        <ArtifactDrawer
          artifacts={artifacts}
          selected={drawer === true ? undefined : drawer}
          workspacePath={workspacePath}
          onSendArtifactToAgent={(artifact, targetAgent) => {
            if (targetAgent) onSelectAgent(targetAgent);
            setRestoreDraft({
              id: Date.now(),
              content: `请查看并处理附件「${artifact.title}」：`,
              artifactIds: [artifact.id],
            });
          }}
          onClose={() => setDrawer(undefined)}
          onSettings={() => {
            setDrawer(undefined);
            onSettings('Collaborators');
          }}
        />
      )}

      {sessionSettingsTarget && (
        <SessionSettingsModal
          room={room}
          workspacePath={workspacePath}
          persona={persona}
          personas={personas}
          defaultPersonaId={defaultPersonaId}
          approvalMode={approvalMode}
          refreshKey={taskUpdateSeq + usageUpdateSeq}
          initialSection={sessionSettingsTarget === 'stats' ? 'stats' : undefined}
          onClose={() => setSessionSettingsTarget(null)}
          onBind={onBind}
          onRename={onRename}
          onSelectPersona={onSelectPersona}
          onUpdateParticipants={onUpdateParticipants}
          onChangeApprovalMode={onChangeApprovalMode}
        />
      )}
    </>
  );
}

const COLLAPSED_WS_KEY = 'l2y.collapsedWorkspaces';
const AGENT_BY_SESSION_KEY = 'l2y.agentBySession';
const WORKBENCH_OPEN_KEY = 'l2y.workbench.open';

function readInitialWorkbenchOpen(): boolean {
  try {
    const stored = localStorage.getItem(WORKBENCH_OPEN_KEY);
    if (stored === '1') return true;
    if (stored === '0') return false;
  } catch {
    // Ignore storage access errors
  }
  return typeof window !== 'undefined' && window.matchMedia('(min-width: 1100px)').matches;
}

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
  const [defaultApprovalMode, setDefaultApprovalMode] = useState<ApprovalMode>(DEFAULT_APPROVAL_MODE);
  const [draftApprovalMode, setDraftApprovalMode] = useState<ApprovalMode | undefined>();
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>(
    readCollapsedWorkspaces,
  );
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [defaultId, setDefaultId] = useState('default-personal');
  const [skills, setSkills] = useState<Skill[]>([]);
  const [customAgents, setCustomAgents] = useState<CustomAgent[]>([]);
  const [pluginPanels, setPluginPanels] = useState<ResolvedPluginPanel[]>([]);
  const [extensionsRefreshSeq, setExtensionsRefreshSeq] = useState(0);
  const [agentBySession, setAgentBySession] = useState<Record<string, AgentKind>>(readAgentBySession);
  const [agyCaps, setAgyCaps] = useState<AgyCapabilities>();
  const [agyLoading, setAgyLoading] = useState(false);
  const [agyUsage, setAgyUsage] = useState<AgyUsageSnapshot | null>(() => getCachedAgyUsage());
  const [agyUsageLoading, setAgyUsageLoading] = useState(false);
  const [agyUsageError, setAgyUsageError] = useState('');
  const [codexState, setCodexState] = useState<{
    cwd: string;
    caps?: CodexCapabilities;
    loading: boolean;
  }>();
  const agyLoadedCwdRef = useRef<string | undefined>(undefined);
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
  const codex = codexState?.cwd === activeWorkspacePath ? codexState : undefined;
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

  const openWorkbench = useCallback(() => {
    setWorkbenchOpen((prev) => {
      if (prev) return prev;
      try {
        localStorage.setItem(WORKBENCH_OPEN_KEY, '1');
      } catch {
        // Ignore storage quota errors
      }
      return true;
    });
  }, []);

  const toggleWorkbench = useCallback(() => {
    setWorkbenchOpen((prev) => {
      const next = !prev;
      if (!next) setWorkbenchMaximized(false);
      try {
        localStorage.setItem(WORKBENCH_OPEN_KEY, next ? '1' : '0');
      } catch {
        // Ignore storage quota errors
      }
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
      setCustomAgents(capabilities.customAgents);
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

  function select(id?: string) {
    setActiveView('chat');
    setActiveId(id);
    setShareModalOpen(false);
    clearError();
    if (id) {
      const target = rooms.find((r) => r.id === id);
      if (target?.workspacePath) {
        expandWorkspace(target.workspacePath);
      }
    }
    if (matchMedia('(max-width: 780px)').matches) setCollapsed(true);
  }

  function startDraft(workspacePath = '') {
    setActiveView('chat');
    setActiveId(undefined);
    setDraftWorkspacePath(workspacePath);
    setDraftPersonaId(undefined);
    setDraftApprovalMode(undefined);
    setShareModalOpen(false);
    clearError();
    if (workspacePath) {
      expandWorkspace(workspacePath);
    }
    if (matchMedia('(max-width: 780px)').matches) setCollapsed(true);
  }

  const openPluginConsole = useCallback((pluginId?: string) => {
    if (pluginId) setConsolePluginId(pluginId);
    setActiveView('plugin-console');
    setSettings(undefined);
    clearError();
    if (matchMedia('(max-width: 780px)').matches) setCollapsed(true);
  }, [clearError]);

  async function handleCreateShareFromDraft(input: CreateRoomShareInput) {
    clearError();
    let created: Room | undefined;
    try {
      const roomTitle = input.title?.trim() || (draftWorkspacePath ? `${folderName(draftWorkspacePath)} 外部协作` : '外部协作');
      created = await createRoom({
        workspacePath: draftWorkspacePath,
        title: roomTitle,
        defaultPersonaId: draftPersonaId,
        approvalMode: draftApprovalMode ?? defaultApprovalMode,
      });
      await createRoomShare(created.id, {
        ...input,
        title: roomTitle,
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
      setDraftApprovalMode(undefined);
      const nextAgent = agentBySession[`draft:${draftWorkspacePath}`] ?? 'personal';
      setSessionAgent(created.id, nextAgent);
      setActiveId(created.id);
      bumpShareRefresh();
    } catch (err) {
      if (created) {
        void deleteRoom(created.id).catch(() => {});
      }
      report(err as Error);
      throw err;
    }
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

  async function ensureDraftRoom(preferredAgent?: AgentKind): Promise<Room> {
    if (room) return room;
    clearError();
    const created = await createRoom({
      workspacePath: draftWorkspacePath,
      title: '新对话',
      defaultPersonaId: draftPersonaId,
      approvalMode: draftApprovalMode ?? defaultApprovalMode,
    });
    setRooms((prev) => [created, ...prev]);
    if (created.workspacePath) {
      upsertWorkspaceState({
        path: created.workspacePath,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      });
      expandWorkspace(created.workspacePath);
    }
    setDraftPersonaId(undefined);
    setDraftApprovalMode(undefined);
    const nextAgent = preferredAgent ?? agentBySession[`draft:${draftWorkspacePath}`] ?? 'personal';
    setSessionAgent(created.id, nextAgent);
    setActiveId(created.id);
    return created;
  }

  function activatePromotedRoom(promoted: Room, preferredAgent?: AgentKind): void {
    setRooms((prev) =>
      [promoted, ...prev.filter((r) => r.id !== promoted.id)].sort(
        (a, b) => b.updatedAt - a.updatedAt,
      ),
    );
    if (promoted.workspacePath) {
      upsertWorkspaceState({
        path: promoted.workspacePath,
        createdAt: promoted.createdAt,
        updatedAt: promoted.updatedAt,
      });
      expandWorkspace(promoted.workspacePath);
    }
    if (preferredAgent) {
      setSessionAgent(promoted.id, preferredAgent);
    }
    setActiveId(promoted.id);
  }

  async function send(input: SendMessageInput, files: File[] = []) {
    clearError();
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
        approvalMode: draftApprovalMode ?? defaultApprovalMode,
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
      setDraftApprovalMode(undefined);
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
    clearError();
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

  async function generateCurrentRoomTitle() {
    if (!room) return;
    clearError();
    try {
      replaceRoom(await generateRoomTitle(room.id));
    } catch (err) {
      report(err as Error);
    }
  }

  async function handleTranslateMessage(messageId: string, input: TranslateMessageInput) {
    if (!room) return;
    await translateMessage(room.id, messageId, input);
  }

  async function handleTranslateDraft(input: TranslateDraftInput) {
    if (!room) return;
    await translateDraft(room.id, input);
  }

  async function updateParticipants(participants: AgentKind[]) {
    if (!room) return;
    try {
      const updated = await updateRoom(room.id, { participants });
      replaceRoom(updated);
      if (!updated.participants.includes(selectedAgent)) {
        setSessionAgent(room.id, updated.participants[0] ?? 'personal');
      }
    } catch (err) {
      report(err as Error);
      throw err;
    }
  }

  async function changeApprovalMode(next: ApprovalMode) {
    clearError();
    if (!room) {
      setDraftApprovalMode(next);
      return;
    }
    try {
      replaceRoom(await updateRoom(room.id, { approvalMode: next }));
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
    clearError();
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

  useEffect(() => {
    const targetCwd = activeWorkspacePath || '';
    if (agyLoadedCwdRef.current !== undefined && agyLoadedCwdRef.current !== targetCwd) {
      agyLoadedCwdRef.current = undefined;
      setAgyCaps(undefined);
    }
  }, [activeWorkspacePath]);

  const loadAgyModels = useCallback(async (refresh = false) => {
    const targetCwd = activeWorkspacePath || '';
    setAgyLoading(true);
    try {
      const caps = await getAgyModels({ refresh, cwd: targetCwd || undefined });
      agyLoadedCwdRef.current = targetCwd;
      setAgyCaps(caps);
    } catch (err) {
      report(err as Error);
    } finally {
      setAgyLoading(false);
    }
  }, [activeWorkspacePath, report]);

  const changeAgyConfig = useCallback(async (input: UpdateAgyConfigInput) => {
    try {
      const targetCwd = activeWorkspacePath || '';
      const caps = await updateAgyConfig(input, targetCwd || undefined);
      agyLoadedCwdRef.current = targetCwd;
      setAgyCaps(caps);
    } catch (err) {
      report(err as Error);
    }
  }, [activeWorkspacePath, report]);

  const loadAgyUsage = useCallback(async (refresh = false) => {
    setAgyUsageLoading(true);
    setAgyUsageError('');
    try {
      const snapshot = await getAgyUsage({ refresh });
      if (snapshot.available) {
        setAgyUsage(snapshot);
      } else {
        setAgyUsage((prev) => (prev?.available && prev.groups.length > 0 ? prev : snapshot));
        setAgyUsageError(snapshot.error || '查询 Antigravity 额度失败');
      }
    } catch (err) {
      setAgyUsageError(err instanceof Error ? err.message : '查询 Antigravity 额度失败');
    } finally {
      setAgyUsageLoading(false);
    }
  }, []);

  const loadCodexCapabilities = useCallback(async (refresh = false) => {
    const cwd = activeWorkspacePath;
    setCodexState((prev) => ({ cwd, loading: true, caps: prev?.cwd === cwd ? prev.caps : undefined }));
    try {
      const caps = await getCodexCapabilities({ refresh, cwd });
      setCodexState((prev) => prev?.cwd === cwd ? { cwd, caps, loading: false } : prev);
    } catch (err) {
      const error = err instanceof Error ? err.message : '无法读取 Codex 模型，请刷新重试';
      setCodexState((prev) => prev?.cwd === cwd ? {
        cwd, loading: false,
        caps: { available: false, commands: [], models: [], ...prev.caps, error, modelsError: error },
      } : prev);
    }
  }, [activeWorkspacePath]);

  const selectCodexModel = useCallback(async (model: string | null) => {
    const cwd = activeWorkspacePath;
    const caps = await updateCodexConfig({ model }, cwd);
    setCodexState((prev) => prev?.cwd === cwd ? { cwd, caps, loading: false } : prev);
  }, [activeWorkspacePath]);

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
            activeWorkspacePath={activeWorkspacePath}
            collapsedWorkspaces={collapsedWorkspaces}
            online={online}
            dark={dark}
            soundEnabled={soundEnabled}
            petsEnabled={petsSettings.enabled}
            activeView={activeView}
            runningRuntimePluginCount={runtimePluginSummary.running}
            hasRuntimePlugins={runtimePluginSummary.total > 0}
            onOpenPluginConsole={() => openPluginConsole()}
            onToggleWorkspace={toggleWorkspace}
            onToggleTheme={toggleTheme}
            onToggleSound={toggleSound}
            onTogglePets={togglePetsEnabled}
            onCollapse={() => setCollapsed(true)}
            onSettings={() => setSettings('General')}
            onNewChat={startDraft}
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
            <div className="notice-strip-actions">
              <button
                type="button"
                className="icon-btn"
                title="关闭提示"
                aria-label="关闭提示"
                onClick={clearError}
              >
                <X size={15} />
              </button>
            </div>
          </div>
        )}

        {activeView === 'plugin-console' ? (
          <PluginConsoleView
            workspacePath={activeWorkspacePath}
            personas={personas}
            dark={dark}
            collapsed={collapsed}
            selectedPluginId={consolePluginId}
            onSelectPlugin={setConsolePluginId}
            onExpandSidebar={() => setCollapsed(false)}
            onBackToChat={() => setActiveView('chat')}
            onOpenPluginSettings={() => setSettings('Plugins')}
            onExtensionsChanged={() => void refreshExtensions()}
          />
        ) : (
          <Session
            key={room?.id ?? `draft:${draftWorkspacePath}`}
            room={room}
            workspacePath={activeWorkspacePath}
            persona={persona}
            personas={personas}
            defaultPersonaId={defaultId}
            skills={skills}
            customAgents={customAgents}
            pluginPanels={pluginPanels}
            extensionsRefreshSeq={extensionsRefreshSeq}
            selectedAgent={selectedAgent}
            hasExplicitAgent={Boolean(agentBySession[sessionKey])}
            onSelectAgent={selectAgent}
            onSelectPersona={selectPersona}
            agyCaps={agyCaps}
            agyLoading={agyLoading}
            agyUsage={agyUsage}
            agyUsageLoading={agyUsageLoading}
            agyUsageError={agyUsageError}
            codexCaps={codex?.caps}
            codexLoading={codex?.loading}
            approvalMode={approvalMode}
            safetyGuardReady={safetyGuardReady}
            dark={dark}
            soundEnabled={soundEnabled}
            collapsed={collapsed}
            onExpand={() => setCollapsed(false)}
            onBind={() => setFolder('bind')}
            onRename={renameCurrentRoom}
            onUpdateParticipants={updateParticipants}
            onChangeApprovalMode={changeApprovalMode}
            onSettings={setSettings}
            onChangeReasoningEffort={changeReasoningEffort}
            onLoadAgyModels={loadAgyModels}
            onUpdateAgyConfig={changeAgyConfig}
            onLoadAgyUsage={loadAgyUsage}
            onLoadCodexCapabilities={loadCodexCapabilities}
            onSelectCodexModel={selectCodexModel}
            onRoom={replaceRoom}
            onError={report}
            onPetSignal={handlePetSignal}
            onSend={send}
            onEnsureRoom={ensureDraftRoom}
            onPromoteRoom={activatePromotedRoom}
            utilityAiConfigured={Boolean(utilityAiStatus?.configured)}
            onGenerateTitle={generateCurrentRoomTitle}
            onTranslateMessage={handleTranslateMessage}
            onTranslateDraft={handleTranslateDraft}
            workbenchOpen={workbenchOpen}
            workbenchMaximized={workbenchMaximized}
            onOpenWorkbench={openWorkbench}
            onExitWorkbenchMaximize={() => setWorkbenchMaximized(false)}
            onToggleWorkbench={toggleWorkbench}
            onToggleWorkbenchMaximize={() => setWorkbenchMaximized((prev) => !prev)}
            onOpenShare={() => setShareModalOpen(true)}
            hasActiveShare={hasActiveShare}
            onShareUpdate={bumpShareRefresh}
          />
        )}
      </main>

      {shareModalOpen && (
        <RoomShareModal
          room={room}
          defaultTitle={activeWorkspacePath ? `${folderName(activeWorkspacePath)} 外部协作` : '外部协作'}
          shareUpdateSeq={shareRefreshSeq}
          onClose={() => setShareModalOpen(false)}
          onOpenGeneralSettings={() => setSettings('General')}
          onCreateFromDraft={handleCreateShareFromDraft}
          onShareChanged={setHasActiveShare}
        />
      )}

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
          onOpenPluginConsole={(pluginId) => openPluginConsole(pluginId)}
          onDefaultPersonaChange={changeDefaultPersona}
          defaultApprovalMode={defaultApprovalMode}
          safetyGuardReady={safetyGuardReady}
          onDefaultApprovalModeChange={setDefaultApprovalMode}
          onUtilityAiChanged={setUtilityAiStatus}
          personas={personas}
          currentId={room?.defaultPersonaId ?? draftPersonaId}
          defaultId={defaultId}
          agyUsage={agyUsage}
          agyUsageLoading={agyUsageLoading}
          agyUsageError={agyUsageError}
          onLoadAgyUsage={loadAgyUsage}
          onSave={savePersona}
          onDeletePersona={handleDeletePersona}
        />
      )}

      <PetOverlay
        signal={effectivePetSignal}
        onOpenSettings={() => setSettings('General')}
      />
    </div>
  );
}
