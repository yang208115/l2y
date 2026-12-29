import { useEffect, useState } from 'react';
import { titleTranslationKey, type ReasoningEffort } from '@l2y/shared';
import { resolveApproval } from '../api/client.js';
import { ApprovalBanner } from '../components/ApprovalBanner.js';
import { ChatTimeline } from '../components/ChatTimeline.js';
import { MessageComposer } from '../components/MessageComposer.js';
import { Modal } from '../components/Modal.js';
import { PausedHandoffBar } from '../components/PausedHandoffBar.js';
import { SessionSettingsModal } from '../components/SessionSettingsModal.js';
import { WorkspaceBar } from '../components/WorkspaceBar.js';
import {
  WorkbenchSidebar,
  type WorkbenchOpenRequest,
} from '../components/workbench/WorkbenchSidebar.js';
import { useNavigation } from '../router/useNavigation.js';
import { useSoundEnabled } from '../sound.js';
import { useColorScheme } from '../theme.js';
import { useSession, type SessionOutcome } from '../useSession.js';
import { derivePetSessionSignal, inferEffectiveSelectedAgent } from './session-helpers.js';
import { useAgentCapabilitiesContext, useExtensions } from './state/CapabilitiesContext.js';
import { useRooms } from './state/RoomContext.js';
import { useSettings } from './state/SettingsContext.js';
import { useAppUiActions, useSidebarUi } from './state/ShellUiContext.js';
import { reportPetSignal, resetPetSignal } from './state/stores.js';
import { useWorkbenchUi } from './state/WorkbenchUiContext.js';
import { BASE_TITLE } from './storage.js';
import { useSessionHandlers } from './useSessionHandlers.js';

export function SessionView() {
  const {
    room,
    activeWorkspacePath: workspacePath,
    persona,
    selectedAgent,
    hasExplicitAgent,
    selectAgent,
    selectPersona,
    approvalMode,
    renameCurrentRoom,
    updateParticipants,
    changeApprovalMode,
    replaceRoom,
    startDraft,
    send,
    generateCurrentRoomTitle,
    handleTranslateMessage,
    handleTranslateDraft,
    hasActiveShare,
    bumpShareRefresh,
  } = useRooms();

  const {
    personas,
    defaultPersonaId,
    safetyGuardReady,
    utilityAiConfigured,
    changePersonaReasoningEffort,
  } = useSettings();

  const { skills, pluginAgents, pluginPanels, extensionsRefreshSeq } = useExtensions();
  const {
    agyCaps,
    agyLoading,
    agyUsage,
    agyUsageLoading,
    agyUsageError,
    codex,
    loadAgyModels,
    changeAgyConfig,
    loadAgyUsage,
    loadCodexCapabilities,
    changeCodexConfig,
  } = useAgentCapabilitiesContext();

  const { collapsed } = useSidebarUi();
  const { openSettings, openUsageStats } = useNavigation();
  const { expandSidebar, openFolderModal, openShareModal, report } = useAppUiActions();
  const { workbenchOpen, workbenchMaximized, toggleWorkbench, toggleWorkbenchMaximize } =
    useWorkbenchUi();
  const { dark } = useColorScheme();
  const { enabled: soundEnabled } = useSoundEnabled();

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
  } = useSession(room?.id, replaceRoom, report, soundEnabled);

  const generatingTitle = Boolean(
    room?.id && translationStatuses[titleTranslationKey(room.id)]?.status === 'running',
  );
  const [transientOutcome, setTransientOutcome] = useState<SessionOutcome | null>(null);
  const [sessionSettingsTarget, setSessionSettingsTarget] = useState<'default' | 'stats' | null>(
    null,
  );
  const [confirmCancelTaskId, setConfirmCancelTaskId] = useState<string | null>(null);
  const [workbenchOpenRequest, setWorkbenchOpenRequest] = useState<WorkbenchOpenRequest | null>(
    null,
  );
  const [jumpToTurnRequest, setJumpToTurnRequest] = useState<{ turnId: string; seq: number }>();
  const [restoreDraft, setRestoreDraft] = useState<{
    id: number;
    content: string;
    artifactIds: string[];
  }>();

  const handlers = useSessionHandlers({
    btwThreads,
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
      bumpShareRefresh();
    }
  }, [shareUpdateSeq, bumpShareRefresh]);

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
    reportPetSignal(derivePetSessionSignal({ approvals, streaming, messages, transientOutcome }));
  }, [approvals, streaming, messages, transientOutcome]);

  useEffect(() => {
    return () => {
      resetPetSignal();
    };
  }, []);

  useEffect(() => {
    document.title =
      approvals.length > 0 ? `(${approvals.length}) 待审批 · ${BASE_TITLE}` : BASE_TITLE;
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

  const handleBind = () => openFolderModal('bind');
  const handleChangeReasoningEffort = async (effort: ReasoningEffort | '') => {
    if (!persona) return;
    await changePersonaReasoningEffort(persona.id, effort);
  };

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
            onExpand={expandSidebar}
            onBind={handleBind}
            onRename={renameCurrentRoom}
            utilityAiConfigured={utilityAiConfigured}
            generatingTitle={generatingTitle}
            onGenerateTitle={generateCurrentRoomTitle}
            onChangeApprovalMode={changeApprovalMode}
            onOpenUtilityAiSettings={() => openSettings('Utility AI')}
            onOpenCollaborators={() => openSettings('Collaborators')}
            onOpenSessionSettings={() => setSessionSettingsTarget('default')}
            onNewChat={() => startDraft(workspacePath)}
            onOpenShare={openShareModal}
            hasActiveShare={hasActiveShare}
            teamwork={teamwork}
            onOpenTeamwork={() => handlers.handleOpenTeamwork()}
            workbenchOpen={workbenchOpen}
            onToggleWorkbench={toggleWorkbench}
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
              className="flex items-center justify-between gap-3 border-b border-border bg-subtle px-[22px] py-2 text-[13px] [overflow-wrap:anywhere] max-[780px]:px-3.5"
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
              onTranslateMessage={handleTranslateMessage}
              onTranslateDraft={handleTranslateDraft}
              onSelectArtifact={handlers.handleOpenArtifact}
              onOpenTeamwork={handlers.handleOpenTeamwork}
              onPreviewLocalFile={handlers.handlePreviewLocalFile}
              jumpToTurnRequest={jumpToTurnRequest}
              workspacePath={workspacePath}
              onAnswerQuestions={(content, targetAgent) =>
                send({ content, targetAgent, inputArtifactIds: [] })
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
              void resolveApproval(id, approved).catch(report);
            }}
            onAutoApprove={() => changeApprovalMode('auto')}
            onOpenTeamwork={handlers.handleOpenTeamwork}
          />

          <MessageComposer
            room={room}
            workspacePath={workspacePath}
            persona={persona}
            personas={personas}
            defaultPersonaId={defaultPersonaId}
            skills={skills}
            pluginAgents={pluginAgents}
            selectedAgent={effectiveSelectedAgent}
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
            onChangeApprovalMode={changeApprovalMode}
            onAskBtw={async (question, targetAgent) => {
              await handlers.handleAskBtw(question, targetAgent);
            }}
            empty={loaded && !messages.length && !streaming}
            artifacts={artifacts}
            onSettings={() => openSettings('Personas')}
            onOpenSessionSettings={() => setSessionSettingsTarget('stats')}
            onOpenGlobalStats={() => openUsageStats()}
            contextRefreshSeq={usageUpdateSeq + messages.length + extensionsRefreshSeq}
            statsRefreshSeq={usageUpdateSeq + taskUpdateSeq + messages.length}
            liveSpeed={liveSpeed}
            onOpenSkills={() => openSettings('Skills')}
            onOpenMcp={() => openSettings('MCP')}
            onOpenMemory={() => openSettings('Memory')}
            onOpenCollaborators={() => openSettings('Collaborators')}
            onBind={handleBind}
            onChangeReasoningEffort={handleChangeReasoningEffort}
            onLoadAgyModels={loadAgyModels}
            onUpdateAgyConfig={changeAgyConfig}
            onLoadAgyUsage={loadAgyUsage}
            onLoadCodexCapabilities={loadCodexCapabilities}
            onUpdateCodexConfig={changeCodexConfig}
            onCancel={
              streaming
                ? streaming.agent === 'agy' && (teamwork?.aliveSubagentCount ?? 0) > 0
                  ? async () => {
                      setConfirmCancelTaskId(streaming.taskId);
                    }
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
              send({ content, targetAgent, inputArtifactIds }, files)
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
          codexCaps={codex?.caps}
          liveSpeed={liveSpeed}
          pluginPanels={pluginPanels}
          openRequest={workbenchOpenRequest}
          onToggleMaximize={toggleWorkbenchMaximize}
          onClose={toggleWorkbench}
          onBindWorkspace={handleBind}
          onSendArtifactToAgent={handlers.handleSendArtifactToAgent}
          onOpenPluginSettings={() => openSettings('Plugins')}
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
              取消当前 AGY 任务会同时关闭底层的 <code>agy acp</code> 会话进程，所有正在执行的
              Teamwork 子智能体将被中断。确定要停止吗？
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
          onOpenGlobalStats={() => openUsageStats()}
          onBind={handleBind}
          onRename={renameCurrentRoom}
          onSelectPersona={selectPersona}
          onUpdateParticipants={updateParticipants}
          onChangeApprovalMode={changeApprovalMode}
        />
      )}
    </>
  );
}
