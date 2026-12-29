import {
  advanceDraft,
  finalizeDraftSegments,
  finalizePartialDraft,
  resolveCompletedText,
  slimPersistedToolCall,
  type AgentEvent,
  type AgentHandoff,
  type ChatMessage,
  type PluginAgent,
  type Room,
  type Task,
} from '@l2y/shared';
import { parseHandoffDirective } from '../../adapters/prompt-builder.js';
import type { AdapterRunContext } from '../../adapters/types.js';
import type { CreateApprovalParams } from '../approvals.js';
import { extractSafetyTarget } from '../safety-engine.js';
import type { TaskTelemetryTracker } from '../task-telemetry.js';
import type { TaskTranslationHelpers } from './task-runner-translations.js';
import {
  extractDraftSafetyContext,
  getRecentUserTurns,
  type HubContext,
  type RunningTaskHandle,
} from './types.js';

export interface TaskRunOutcomeState {
  settled: boolean;
  partialFlushed: boolean;
  completedNormally: boolean;
  askedQuestions: boolean;
  pendingHandoff?: AgentHandoff;
  blockedFeedback?: string;
}

export function createTaskStreamHandlers(params: {
  hub: HubContext;
  task: Task;
  room: Room | undefined;
  pluginAgent: PluginAgent | undefined;
  senderDisplayName: string;
  normalizedWorkspace: string;
  handoffDepth: number;
  maxHandoffs: number;
  signal: AbortSignal;
  taskMessageIds: string[];
  telemetryTracker: TaskTelemetryTracker;
  refreshLazyAdapterModel: () => void;
  updateTaskStatus: (patch: Partial<Task>) => void;
  translations: TaskTranslationHelpers;
  getHandle: () => RunningTaskHandle | undefined;
  getRunCtx: () => AdapterRunContext | undefined;
  state: TaskRunOutcomeState;
}): {
  persistPartialDraft: (reason: 'failed' | 'cancelled') => ChatMessage | undefined;
  emit: (event: AgentEvent) => void;
  requestApproval: (req: CreateApprovalParams) => Promise<boolean>;
} {
  const {
    hub,
    task,
    room,
    pluginAgent,
    senderDisplayName,
    normalizedWorkspace,
    handoffDepth,
    maxHandoffs,
    signal,
    taskMessageIds,
    telemetryTracker,
    refreshLazyAdapterModel,
    updateTaskStatus,
    translations,
    getHandle,
    getRunCtx,
    state,
  } = params;

  const taskId = task.id;
  let boundSession: string | undefined;
  let priorQuestionToolCallIds: Set<string> | undefined;

  const isStalePersistedQuestion = (toolCallId: string): boolean => {
    if (!toolCallId || toolCallId === 'ask_question' || toolCallId === 'codex_ask_question') {
      return false;
    }
    if (!priorQuestionToolCallIds) {
      priorQuestionToolCallIds = new Set<string>();
      for (const msg of hub.repos.messages.listByRoom(task.roomId)) {
        const existingId = msg.questions?.toolCallId;
        if (existingId && existingId !== 'ask_question' && existingId !== 'codex_ask_question') {
          priorQuestionToolCallIds.add(existingId);
        }
      }
    }
    return priorQuestionToolCallIds.has(toolCallId);
  };

  const persistPartialDraft = (reason: 'failed' | 'cancelled'): ChatMessage | undefined => {
    const handle = getHandle();
    if (state.partialFlushed || !handle) return undefined;
    state.partialFlushed = true;
    const partial = finalizePartialDraft(handle.draft, Date.now(), {
      fallbackLastMessage: handle.hasFlushedCheckpoint ? undefined : handle.lastMessage,
      interruptedToolNote: reason === 'cancelled' ? '任务已停止，工具未完成' : '任务异常中断，工具未完成',
    });
    const postArtifactIds = handle.pendingOutputArtifactIds.splice(0);
    if (!partial && postArtifactIds.length === 0) return undefined;

    const partialMsg = hub.repos.messages.create({
      roomId: task.roomId,
      senderType: task.agent,
      senderName: senderDisplayName,
      content: partial?.content ?? '',
      reasoning: partial?.reasoning,
      ...(partial?.reasoningTranslated ? { reasoningTranslated: partial.reasoningTranslated } : {}),
      reasoningDurationMs: partial?.reasoningDurationMs,
      toolCalls: partial?.toolCalls,
      segments: partial?.segments,
      questions: partial?.questions,
      taskId,
      artifactIds: postArtifactIds,
    });
    taskMessageIds.push(partialMsg.id);
    hub.repos.rooms.touch(task.roomId);
    hub.bus.emit(task.roomId, { type: 'message_created', message: partialMsg });
    if (!signal.aborted) {
      translations.scheduleMissingReasoningTranslations(partialMsg);
    }
    return partialMsg;
  };

  const emit = (event: AgentEvent): void => {
    const handle = getHandle()!;
    if (state.settled || (signal.aborted && event.type !== 'artifact_created')) return;
    if (event.type === 'session_bound') {
      if (event.externalSessionId === boundSession) return;
      boundSession = event.externalSessionId;
    }
    if (event.type === 'questions_asked' && isStalePersistedQuestion(event.prompt.toolCallId)) {
      return;
    }
    const eventNow = Date.now();
    const prevLastSegment = handle.draft.segments?.at(-1);
    const closedReasoningContent =
      event.type !== 'reasoning_delta'
      && prevLastSegment?.type === 'reasoning'
      && prevLastSegment.startedAt !== undefined
        ? prevLastSegment.content
        : undefined;
    handle.draft = advanceDraft(handle.draft, event, eventNow);
    if (event.type === 'usage_updated') {
      refreshLazyAdapterModel();
    }
    const telemetrySnapshot = telemetryTracker.onEvent(event, eventNow);
    if (telemetrySnapshot) {
      handle.draft = advanceDraft(
        handle.draft,
        { type: 'telemetry_updated', telemetry: telemetrySnapshot },
        eventNow,
      );
    }
    const publishEvent = () => {
      hub.bus.emit(task.roomId, {
        type: 'agent_event',
        roomId: task.roomId,
        taskId,
        agent: task.agent,
        event,
      });
      if (telemetrySnapshot) {
        hub.bus.emit(task.roomId, {
          type: 'agent_event',
          roomId: task.roomId,
          taskId,
          agent: task.agent,
          event: { type: 'telemetry_updated', telemetry: telemetrySnapshot },
        });
      }
    };
    if (event.type !== 'completed') publishEvent();
    if (closedReasoningContent?.trim()) {
      translations.scheduleReasoningTranslation(closedReasoningContent);
    }
    if (event.type === 'plan_exited' && event.plan.trim()) {
      const planTranslationPromise = translations.schedulePlanTranslation(event.toolCallId, event.plan);
      translations.scheduleAutoTitle({ plan: event.plan, waitFor: planTranslationPromise });
    }

    if (event.type === 'session_bound') {
      updateTaskStatus({ externalSessionId: event.externalSessionId });
    } else if (event.type === 'usage_updated') {
      updateTaskStatus({
        usage: event.usage,
        ...(telemetrySnapshot ? { telemetry: telemetrySnapshot } : {}),
      });
    } else if (event.type === 'status') {
      updateTaskStatus({ status: event.status });
    } else if (event.type === 'artifact_created') {
      handle.pendingOutputArtifactIds.push(event.artifact.id);
      handle.allOutputArtifactIds.push(event.artifact.id);
    } else if (event.type === 'completed') {
      state.askedQuestions = Boolean(handle.draft.questions?.questions.length);
      const now = eventNow;
      refreshLazyAdapterModel();
      const finalTelemetry = telemetryTracker.finalize(now);
      const postArtifactIds = [...handle.pendingOutputArtifactIds];
      const allArtifactIds = [...handle.allOutputArtifactIds];

      let effectiveEventFinalText = event.finalText;
      if (handle.hasFlushedCheckpoint) {
        if (handle.draft.content.trim().length > 0) {
          // Pre-steer text was already flushed; draft holds post-steer text deltas cleanly.
          effectiveEventFinalText = '';
        } else if (handle.flushedRawParts.length > 0) {
          let remainder = event.finalText;
          let matchedAll = true;
          for (const part of handle.flushedRawParts) {
            if (!part) continue;
            const candidate = remainder.startsWith(part) ? remainder : remainder.trimStart();
            if (candidate.startsWith(part)) {
              remainder = candidate.slice(part.length);
            } else {
              matchedAll = false;
              break;
            }
          }
          if (matchedAll) {
            effectiveEventFinalText = remainder.trimStart();
          }
        }
      }

      const finalText = resolveCompletedText(
        handle.draft,
        effectiveEventFinalText,
        handle.hasFlushedCheckpoint ? undefined : handle.lastMessage,
      );
      const { reasoning, reasoningDurationMs } = handle.draft;
      const toolCalls = handle.draft.toolCalls
        .filter((call) => call.status !== 'running')
        .map((call): NonNullable<ChatMessage['toolCalls']>[number] => {
          const slim = slimPersistedToolCall(call);
          return {
            toolCallId: slim.toolCallId,
            toolName: slim.toolName,
            status: slim.status === 'error' ? 'error' : 'completed',
            ...(slim.inputSummary ? { inputSummary: slim.inputSummary } : {}),
            ...(slim.inputDetail ? { inputDetail: slim.inputDetail } : {}),
            ...(slim.outputSummary !== undefined ? { outputSummary: slim.outputSummary } : {}),
            ...(slim.subagent ? { subagent: slim.subagent } : {}),
          };
        });
      const segments = finalizeDraftSegments(handle.draft, finalText, now);
      const hasPostSteerContent =
        finalText.trim().length > 0
        || reasoning.trim().length > 0
        || toolCalls.length > 0
        || Boolean(handle.draft.questions?.questions.length)
        || postArtifactIds.length > 0
        || Boolean(segments && segments.length > 0);

      const hasPlanSegment = Boolean(
        segments?.some((seg) => seg.type === 'plan_exit' || seg.type === 'plan_enter'),
      );
      const { reasoningTranslated } = handle.draft;
      const skipMessage = handle.hasFlushedCheckpoint && !hasPostSteerContent;
      const { assistantMsg, completed } = hub.repos.transaction(() => {
        const assistantMsg = skipMessage ? undefined : hub.repos.messages.create({
          roomId: task.roomId,
          senderType: task.agent,
          senderName: senderDisplayName,
          content:
            finalText
            || (handle.hasFlushedCheckpoint || handle.draft.questions || hasPlanSegment ? '' : '(completed with empty response)'),
          reasoning: reasoning || undefined,
          ...(reasoningTranslated ? { reasoningTranslated } : {}),
          reasoningDurationMs: reasoning.length ? reasoningDurationMs : undefined,
          toolCalls: toolCalls.length ? toolCalls : undefined,
          segments,
          questions: handle.draft.questions,
          taskId,
          artifactIds: postArtifactIds,
        });
        if (assistantMsg) hub.repos.rooms.touch(task.roomId);
        const completed = hub.repos.tasks.update(taskId, {
          status: 'completed',
          summary: skipMessage ? '' : finalText.slice(0, 200),
          outputArtifactIds: allArtifactIds,
          telemetry: finalTelemetry,
          finishedAt: now,
        });
        if (!completed) throw new Error(`Task not found: ${taskId}`);
        return { assistantMsg, completed };
      });
      state.settled = true;
      state.completedNormally = true;
      handle.pendingOutputArtifactIds.length = 0;
      publishEvent();
      if (!assistantMsg) {
        hub.bus.emit(task.roomId, { type: 'task_updated', task: completed });
        if (!signal.aborted && !translations.isTitleTriggered() && handle.createdMessageIds.length > 0) {
          translations.scheduleAutoTitle({ allowWithoutPlan: true });
        }
        return;
      }
      taskMessageIds.push(assistantMsg.id);
      hub.bus.emit(task.roomId, { type: 'message_created', message: assistantMsg });
      translations.scheduleMissingReasoningTranslations(assistantMsg);
      if (
        !signal.aborted
        && !translations.isTitleTriggered()
        && (
          finalText.trim().length > 0
          || Boolean(assistantMsg.questions?.questions.length)
          || postArtifactIds.length > 0
        )
      ) {
        translations.scheduleAutoTitle({ allowWithoutPlan: true });
      }
      hub.bus.emit(task.roomId, { type: 'task_updated', task: completed });
      if (
        !signal.aborted
        && !handle.draft.questions?.questions.length
        && pluginAgent?.allowAutoHandoff !== false
      ) {
        const directive = parseHandoffDirective(finalText);
        if (directive) {
          if (directive.targetAgent === task.agent) {
            state.blockedFeedback = `Handoff skipped (${task.agent} -> @${directive.targetAgent}): an agent cannot hand off to itself.`;
          } else if (handoffDepth >= maxHandoffs) {
            state.blockedFeedback = `Handoff stopped (${task.agent} -> @${directive.targetAgent}): reached maxHandoffs limit (${maxHandoffs}).`;
          } else if (!room?.participants.includes(directive.targetAgent)) {
            state.blockedFeedback = `Handoff failed (${task.agent} -> @${directive.targetAgent}): agent "${directive.targetAgent}" is not enabled in this room.`;
          } else if (!hub.adapters.has(directive.targetAgent)) {
            state.blockedFeedback = `Handoff failed (${task.agent} -> @${directive.targetAgent}): adapter "${directive.targetAgent}" is unavailable.`;
          } else if (directive.targetAgent !== 'personal' && !normalizedWorkspace) {
            state.blockedFeedback = `Handoff failed (${task.agent} -> @${directive.targetAgent}): bind a local workspace folder first.`;
          } else {
            state.pendingHandoff = {
              sourceTaskId: taskId,
              sourceMessageId: assistantMsg.id,
              sourceAgent: task.agent,
              targetAgent: directive.targetAgent,
              instruction: directive.prompt,
              contextMessageIds: [assistantMsg.id],
              artifactIds: [...allArtifactIds],
              depth: handoffDepth + 1,
            };
          }
        }
      }
    } else if (event.type === 'failed') {
      const partialMsg = persistPartialDraft('failed');
      state.settled = true;
      const failNow = eventNow;
      refreshLazyAdapterModel();
      const finalTelemetry = telemetryTracker.finalize(failNow);
      const errArtifactIds = handle.pendingOutputArtifactIds.splice(0);
      const allArtifactIds = [...handle.allOutputArtifactIds];
      const errMsg = hub.repos.messages.create({
        roomId: task.roomId,
        senderType: 'system',
        senderName: 'system',
        content: `Task failed (${task.agent}): ${event.error}`,
        taskId,
        artifactIds: errArtifactIds,
      });
      hub.bus.emit(task.roomId, { type: 'message_created', message: errMsg });
      updateTaskStatus({
        status: 'failed',
        error: event.error,
        ...(partialMsg?.content ? { summary: partialMsg.content.slice(0, 200) } : {}),
        outputArtifactIds: allArtifactIds,
        telemetry: finalTelemetry,
        finishedAt: failNow,
      });
    }
  };

  const requestApproval = async (req: CreateApprovalParams): Promise<boolean> => {
    const handle = getHandle()!;
    const runCtx = getRunCtx();
    if (signal.aborted || state.settled) return false;
    const activeRoom = hub.repos.rooms.getById(task.roomId);
    const approvalMode = activeRoom?.approvalMode ?? (activeRoom?.autoApprove ? 'auto' : 'manual');
    if (approvalMode === 'auto') {
      hub.approvals.autoApprove(req);
      return !signal.aborted && !state.settled;
    }

    let requestToGate = req;
    if (approvalMode === 'ai_guard' && hub.safetyGuard) {
      runCtx?.emit({
        type: 'status',
        status: 'running',
        detail: `AI 风控评估中 · ${req.toolName}`.slice(0, 120),
      });
      const verdict = await hub.safetyGuard.inspectApproval({
        request: req,
        userIntent: task.prompt,
        workspacePath: task.workspacePath || activeRoom?.workspacePath || undefined,
        recentUserMessages: getRecentUserTurns(hub, task.roomId),
        signal,
      });
      if (signal.aborted || state.settled) return false;

      const payloadWithGuard = { ...req.payload, _safetyGuard: verdict };
      let effectiveVerdict = verdict;
      if (
        verdict.action === 'ask_user'
        && !verdict.degraded
        && verdict.topRisk !== 'truncated_code'
        && hub.utilityAi
      ) {
        const utilityStatus = hub.utilityAi.getStatus();
        if (utilityStatus.configured && utilityStatus.safetyGuardAskUserReview) {
          runCtx?.emit({
            type: 'status',
            status: 'running',
            detail: `辅助 AI 复审中 · ${req.toolName}`.slice(0, 120),
          });
          const target = extractSafetyTarget(req);
          const draftContext = extractDraftSafetyContext(handle.draft);
          const review = await hub.utilityAi.reviewSafetyApproval({
            agent: req.agent,
            toolName: req.toolName,
            description: req.description,
            code: target.code,
            language: target.language,
            isShellCommand: target.isShellCommand,
            cwd: target.cwd,
            targetPath: target.targetPath,
            workspacePath: task.workspacePath || activeRoom?.workspacePath || undefined,
            roomTitle: activeRoom?.title,
            userIntent: task.prompt,
            messages: hub.repos.messages.listByRoom(task.roomId, 16),
            currentPlan: draftContext.currentPlan,
            recentAgentContext: draftContext.recentAgentContext,
            recentToolCalls: draftContext.recentToolCalls,
            primaryVerdict: verdict,
            signal,
          });
          if (signal.aborted || state.settled) return false;
          if (review) {
            effectiveVerdict = {
              ...verdict,
              action: review.decision,
              utilityReview: review,
              ...(review.decision === 'allow'
                ? { reason: `辅助 AI 复审放行：${review.reason}` }
                : {}),
            };
          }
        }
      }

      requestToGate = {
        ...req,
        payload: { ...payloadWithGuard, _safetyGuard: effectiveVerdict },
      };

      if (effectiveVerdict.action === 'allow') {
        hub.approvals.autoApprove(requestToGate);
        if (!handle.pendingApprovals) {
          runCtx?.emit({ type: 'status', status: 'running', detail: undefined });
        }
        return !signal.aborted && !state.settled;
      }

      if (effectiveVerdict.action === 'block') {
        hub.approvals.autoDeny(requestToGate);
        if (!handle.pendingApprovals) {
          runCtx?.emit({ type: 'status', status: 'running', detail: undefined });
        }
        const desc = req.description ? ` (${req.description.slice(0, 120)})` : '';
        const blockMsg = hub.repos.messages.create({
          roomId: task.roomId,
          senderType: 'system',
          senderName: 'AI 安全风控',
          content: `已拦截高危工具调用 ${req.toolName}${desc}：${effectiveVerdict.reason}`,
          taskId,
          artifactIds: [],
        });
        hub.bus.emit(task.roomId, { type: 'message_created', message: blockMsg });
        return false;
      }

      const latestRoom = hub.repos.rooms.getById(task.roomId);
      if (latestRoom?.approvalMode === 'auto') {
        hub.approvals.autoApprove(requestToGate);
        if (!handle.pendingApprovals) {
          runCtx?.emit({ type: 'status', status: 'running', detail: undefined });
        }
        return !signal.aborted && !state.settled;
      }
    }

    handle.pendingApprovals++;
    const detail = (requestToGate.description
      ? `等待审批 ${requestToGate.toolName} · ${requestToGate.description}`
      : `等待审批 ${requestToGate.toolName}`
    ).slice(0, 120);
    telemetryTracker.onApprovalStart(Date.now());
    runCtx?.emit({ type: 'status', status: 'waiting_approval', detail });
    try {
      const approved = await hub.approvals.request(requestToGate);
      return approved && !signal.aborted && !state.settled;
    } finally {
      telemetryTracker.onApprovalEnd(Date.now());
      handle.pendingApprovals--;
      if (!handle.pendingApprovals && !signal.aborted && !state.settled) {
        runCtx?.emit({ type: 'status', status: 'running', detail: undefined });
      }
    }
  };

  return { persistPartialDraft, emit, requestApproval };
}
