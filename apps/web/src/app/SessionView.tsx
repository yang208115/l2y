import { useEffect, useState } from 'react';
import {
  titleTranslationKey,
  type AgentKind,
  type AgyCapabilities,
  type AgyUsageSnapshot,
  type ApprovalMode,
  type CodexCapabilities,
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
  type UpdateCodexConfigInput,
} from '@l2y/shared';
import { resolveApproval } from '../api/client.js';
import { ApprovalBanner } from '../components/ApprovalBanner.js';
import { ChatTimeline } from '../components/ChatTimeline.js';
import { MessageComposer } from '../components/MessageComposer.js';
import { Modal } from '../components/Modal.js';
import { PausedHandoffBar } from '../components/PausedHandoffBar.js';
import { SessionSettingsModal } from '../components/SessionSettingsModal.js';
import type { SettingsTab } from '../components/SettingsModal.js';
import { WorkspaceBar } from '../components/WorkspaceBar.js';
import {
  WorkbenchSidebar,
  type WorkbenchOpenRequest,
} from '../components/workbench/WorkbenchSidebar.js';
import type { PetSessionSignal } from '../pets/store.js';
import { useSession, type SessionOutcome } from '../useSession.js';
import { derivePetSessionSignal, inferEffectiveSelectedAgent } from './session-helpers.js';
import { BASE_TITLE } from './storage.js';
import { useSessionHandlers } from './useSessionHandlers.js';

export interface SessionProps {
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
  onUpdateCodexConfig: (input: UpdateCodexConfigInput) => Promise<void>;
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

export function SessionView({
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
  onUpdateCodexConfig,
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
    teamwork,
    refreshTeamwork,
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
  } = useSession(room?.id, onRoom, onError, soundEnabled);

  const generatingTitle = Boolean(
    room?.id && translationStatuses[titleTranslationKey(room.id)]?.status === 'running',
  );
  const [transientOutcome, setTransientOutcome] = useState<SessionOutcome | null>(null);
  const [sessionSettingsTarget, setSessionSettingsTarget] = useState<'default' | 'stats' | null>(null);
  const [confirmCancelTaskId, setConfirmCancelTaskId] = useState<string | null>(null);
  const [workbenchOpenRequest, setWorkbenchOpenRequest] = useState<WorkbenchOpenRequest | null>(null);
  const [jumpToTurnRequest, setJumpToTurnRequest] = useState<{ turnId: string; seq: number }>();
  const [restoreDraft, setRestoreDraft] = useState<{
    id: number;
    content: string;
    artifactIds: string[];
  }>();

  const handlers = useSessionHandlers({
    room,
    workspacePath,
    btwThreads,
    workbenchMaximized,
    onEnsureRoom,
    onPromoteRoom,
    onOpenWorkbench,
    onExitWorkbenchMaximize,
    onSelectAgent,
    onError,
    refreshPausedHandoffs,
    setWorkbenchOpenRequest,
    setJumpToTurnRequest,
    setRestoreDraft,
  });

  useEffect(() => {
    setRestoreDraft(undefined);
    setSessionSettingsTarget(null);
    setConfirmCancelTaskId(null);
    handlers.setHandoffActing(false);
    setWorkbenchOpenRequest(null);
    setJumpToTurnRequest(undefined);
  }, [room?.id]);

  useEffect(() => {
    if (shareUpdateSeq > 0) {
      onShareUpdate();
    }
  }, [shareUpdateSeq, onShareUpdate]);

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
    onPetSignal(derivePetSessionSignal({ approvals, streaming, messages, transientOutcome }));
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

  const effectiveSelectedAgent = inferEffectiveSelectedAgent({
    room,
    workspacePath,
    hasExplicitAgent,
    selectedAgent,
    messages,
  });

  return (
    <>
      <div className="flex min-h-0 min-w-0 flex-auto overflow-clip">
        <div
          className="relative flex min-h-0 min-w-0 flex-1 flex-col @container/chatcol [&[hidden]]:hidden!"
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
            onOpenCollaborators={() => onSettings('Collaborators')}
            onOpenSessionSettings={() => setSessionSettingsTarget('default')}
            onOpenShare={onOpenShare}
            hasActiveShare={hasActiveShare}
            teamwork={teamwork}
            onOpenTeamwork={() => handlers.handleOpenTeamwork()}
            workbenchOpen={workbenchOpen}
            onToggleWorkbench={onToggleWorkbench}
          />

          <PausedHandoffBar
            pausedHandoffs={pausedHandoffs}
            busy={Boolean(streaming)}
            queuedCount={queuedMessages.length}
            acting={handlers.handoffActing}
            onResume={handlers.handleResumeHandoff}
            onDiscard={handlers.handleDiscardHandoff}
          />

          {!connected && loaded && (
            <div
              role="status"
              className="flex items-center justify-between gap-3 border-b border-border bg-subtle px-[22px] py-2 text-[13px] [overflow-wrap:anywhere]"
            >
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
              onSelectArtifact={handlers.handleOpenArtifact}
              onOpenTeamwork={handlers.handleOpenTeamwork}
              onPreviewLocalFile={handlers.handlePreviewLocalFile}
              jumpToTurnRequest={jumpToTurnRequest}
              workspacePath={workspacePath}
              onAnswerQuestions={(content, targetAgent) =>
                onSend({ content, targetAgent, inputArtifactIds: [] })
              }
              onAnswerLiveQuestions={handlers.handleAnswerLiveQuestions}
              onRollbackMessage={handlers.handleRollbackMessage}
              onEditMessage={handlers.handleEditMessage}
              persona={persona}
              dark={dark}
            />
          )}

          {!loaded && !streaming && (
            <div className="m-auto text-[13.5px] text-ink-muted">
              {connected ? '正在加载会话...' : '正在连接...'}
            </div>
          )}

          <ApprovalBanner
            approvals={approvals}
            onResolve={(id, approved) => {
              void resolveApproval(id, approved).catch(onError);
            }}
            onAutoApprove={() => onChangeApprovalMode('auto')}
            onOpenTeamwork={handlers.handleOpenTeamwork}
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
              await handlers.handleAskBtw(question, targetAgent);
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
            onUpdateCodexConfig={onUpdateCodexConfig}
            onCancel={
              streaming
                ? streaming.agent === 'agy' && (teamwork?.aliveSubagentCount ?? 0) > 0
                  ? async () => { setConfirmCancelTaskId(streaming.taskId); }
                  : handlers.handleCancelTask(streaming.taskId)
                : undefined
            }
            runningAgent={streaming?.agent}
            queuedMessages={queuedMessages}
            onEnqueue={handlers.handleEnqueue}
            onSendQueuedNow={handlers.handleSendQueuedNow}
            onEditQueued={handlers.handleEditQueued}
            onDeleteQueued={handlers.handleDeleteQueued}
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
          teamwork={teamwork}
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
          onSendArtifactToAgent={handlers.handleSendArtifactToAgent}
          onOpenPluginSettings={() => onSettings('Plugins')}
          onRefreshTeamwork={refreshTeamwork}
          onStopTeamworkSession={
            handlers.handleStopTeamworkSession
              ? async () => {
                  await handlers.handleStopTeamworkSession?.();
                  await refreshTeamwork();
                }
              : undefined
          }
          onAskBtw={handlers.handleAskBtw}
          onCancelBtw={handlers.handleCancelBtw}
          onDismissBtw={handlers.handleDismissBtw}
          onPromoteBtw={handlers.handlePromoteBtw}
          onShowAnchor={handlers.handleShowAnchor}
          onInsertToMainChat={handlers.handleInsertToMainChat}
          onPreviewLocalFile={handlers.handlePreviewLocalFile}
        />
      </div>

      {confirmCancelTaskId && (
        <Modal
          title="确认停止当前任务与 Teamwork 团队？"
          subtitle={`当前有 ${teamwork?.aliveSubagentCount ?? 0} 个后台子智能体正在运行`}
          onClose={() => setConfirmCancelTaskId(null)}
        >
          <div className="flex flex-col gap-4">
            <p className="text-[13px] leading-relaxed text-ink-secondary">
              取消当前 AGY 任务会同时关闭底层的 <code>agy acp</code> 会话进程，所有正在执行的 Teamwork 子智能体将被中断。确定要停止吗？
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setConfirmCancelTaskId(null)}
              >
                继续执行
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  const targetTaskId = confirmCancelTaskId;
                  setConfirmCancelTaskId(null);
                  const cancelFn = handlers.handleCancelTask(targetTaskId);
                  void cancelFn?.();
                }}
              >
                确认停止
              </button>
            </div>
          </div>
        </Modal>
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
