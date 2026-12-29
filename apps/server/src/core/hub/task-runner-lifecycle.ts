import crypto from 'node:crypto';
import { startDraft, type Task } from '@l2y/shared';
import { collectIncrementalRoomHistory } from '../../adapters/prompt-builder.js';
import type { AdapterRunContext } from '../../adapters/types.js';
import { SteerReceipts } from '../collab/continuations.js';
import { evaluateHandoffBrake } from '../collab/handoff-guard.js';
import { resolvePersonalCapabilities } from '../personal-capabilities.js';
import { TaskTelemetryTracker } from '../task-telemetry.js';
import { resolveHandoffContext, resolveHistoryOverflowRefs } from './handoff-context.js';
import { cancelTaskOp } from './messaging-and-hooks.js';
import { createTaskStreamHandlers, type TaskRunOutcomeState } from './task-runner-stream.js';
import { createTaskTranslationHelpers } from './task-runner-translations.js';
import {
  emitSystemFeedback,
  formatTaskError,
  getMaxHandoffs,
  resolveRoomInputArtifacts,
  type HubContext,
  type RunningTaskHandle,
} from './types.js';

function isAgyUsageOnlyPrompt(task: Task): boolean {
  if (task.agent !== 'agy' || task.inputArtifactIds.length > 0) return false;
  const normalized = task.prompt
    .trim()
    .replace(/^@agy(?:\s+|[：:]\s*|[,，]\s*)/i, '')
    .trim();
  return /^\/usage(?:\s|$)/i.test(normalized);
}

export function executeTaskOp(
  hub: HubContext,
  task: Task,
  runOptions: { triggerMessageId?: string; handoffDepth?: number } = {},
): void {
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const handle = hub.runningTasks.get(task.id);
    hub.runningTasks.delete(task.id);
    hub.activeRoomIds.delete(task.roomId);
    resolveDone();
    try {
      handle?.ctx.baseline?.cleanup();
    } catch (error) {
      console.error('[l2y-server] Failed to clean up task snapshot:', error);
    }
  };

  // Initialization and error reporting can themselves fail before a runner exists.
  void runTaskOp(hub, task, runOptions, done, release).catch((error) => {
    console.error(`[l2y-server] Task lifecycle failed (task=${task.id}):`, error);
    try {
      const message = formatTaskError(error);
      const failed = hub.repos.tasks.updateIfNonTerminal(task.id, {
        status: 'failed', error: message, finishedAt: Date.now(),
      });
      if (failed?.transitioned) {
        hub.bus.emit(task.roomId, { type: 'task_updated', task: failed.task });
        emitSystemFeedback(hub, task.roomId, `Task error (${task.agent}): ${message}`, task.id);
      }
    } catch (reportError) {
      console.error('[l2y-server] Failed to persist task error:', reportError);
    } finally {
      release();
    }
  });
}

async function runTaskOp(
  hub: HubContext,
  task: Task,
  runOptions: { triggerMessageId?: string; handoffDepth?: number },
  done: Promise<void>,
  release: () => void,
): Promise<void> {
  const { id: taskId, workspacePath: normalizedWorkspace } = task;
  const handoffDepth = runOptions.handoffDepth ?? task.handoff?.depth ?? 0;
  const maxHandoffs = getMaxHandoffs(hub);
  const controller = new AbortController();
  const { signal } = controller;
  const room = hub.repos.rooms.getById(task.roomId);
  const defaultPersonaId = hub.repos.settings.get('defaultPersonaId') ?? 'default-personal';
  const persona = room
    ? (hub.repos.personas.getById(room.defaultPersonaId)
      ?? hub.repos.personas.getById(defaultPersonaId)
      ?? hub.repos.personas.list()[0])
    : undefined;
  const pluginAgent = task.customAgentId
    ? resolvePersonalCapabilities({
        workspacePath: room?.workspacePath || task.workspacePath || undefined,
        persona,
        repos: hub.repos,
        dataDir: hub.dataDir,
      }).pluginAgents.find((a) => a.id === task.customAgentId)
    : undefined;
  if (task.customAgentId && !pluginAgent) {
    throw new Error(
      `Plugin agent not found, disabled, or not authorized for this workspace/persona: ${task.customAgentId}`,
    );
  }
  const resolvedHandoff = resolveHandoffContext(hub, task);
  const excludedHistoryIds = [
    ...(runOptions.triggerMessageId ? [runOptions.triggerMessageId] : []),
    ...(resolvedHandoff
      ? [resolvedHandoff.handoff.sourceMessageId, ...resolvedHandoff.handoff.contextMessageIds]
      : []),
  ];
  const history =
    task.agent === 'personal'
      ? hub.repos.messages.listByRoom(task.roomId, 80)
      : collectIncrementalRoomHistory(hub.repos.messages.listByRoom(task.roomId, 60), {
          agent: task.agent,
          hasExternalSession: Boolean(task.externalSessionId),
          excludeMessageIds: excludedHistoryIds,
        });
  const historyOverflowRefs = resolveHistoryOverflowRefs(
    hub,
    task.roomId,
    task.id,
    history,
    new Set(excludedHistoryIds),
  );
  const runnableParticipants = room
    ? room.participants.filter((agent) => agent === 'personal' || Boolean(normalizedWorkspace))
    : [];
  const collaboration = room
    ? {
        participants: runnableParticipants,
        remainingHops: Math.max(0, maxHandoffs - handoffDepth),
      }
    : undefined;
  const inputArtifacts = resolveRoomInputArtifacts(hub, task.roomId, task.inputArtifactIds);

  const outcomeState: TaskRunOutcomeState = {
    settled: false,
    partialFlushed: false,
    completedNormally: false,
    askedQuestions: false,
  };

  const updateTaskStatus = (patch: Partial<Task>): void => {
    const updated = hub.repos.tasks.update(taskId, patch);
    if (updated) {
      hub.bus.emit(task.roomId, { type: 'task_updated', task: updated });
    }
  };

  const senderDisplayName =
    task.agent === 'personal'
      ? (pluginAgent?.name || persona?.name || 'Personal Agent')
      : task.agent;

  const taskMessageIds: string[] = [];
  const translations = createTaskTranslationHelpers({
    hub,
    task,
    signal,
    taskMessageIds,
  });

  let runCtx: AdapterRunContext | undefined;
  let handle: RunningTaskHandle | undefined;
  let stopQuotaMonitor: (() => void) | undefined;
  let runtimeConfirmedModel: string | undefined;
  const adapter = hub.adapters.get(task.agent);
  const shouldGuardAgyQuota =
    task.agent === 'agy' && Boolean(hub.agyQuotaGuard) && !isAgyUsageOnlyPrompt(task);
  const getLiveAgyModel = () =>
    runtimeConfirmedModel
      ? { modelName: runtimeConfirmedModel }
      : {
          modelName: adapter.resolveActiveModel?.(normalizedWorkspace)?.model,
          modelValue: hub.repos.settings.get('agyModel') || undefined,
        };
  const initialModel =
    task.agent === 'personal'
      ? (persona ? { model: persona.model, provider: persona.provider } : undefined)
      : adapter.resolveActiveModel?.(normalizedWorkspace);
  const telemetryTracker = new TaskTelemetryTracker({
    model: initialModel?.model,
    provider: initialModel?.provider,
    timingMode: task.agent === 'codex' ? 'whole_turn' : 'stream',
  });
  const refreshLazyAdapterModel = () => {
    if (task.agent === 'personal') return;
    const resolved = adapter.resolveActiveModel?.(normalizedWorkspace);
    if (resolved?.model || resolved?.provider) {
      telemetryTracker.setModel(resolved.model, resolved.provider);
    }
  };

  const { persistPartialDraft, emit, requestApproval } = createTaskStreamHandlers({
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
    getHandle: () => handle,
    getRunCtx: () => runCtx,
    state: outcomeState,
  });

  try {
    updateTaskStatus({
      status: 'running',
    });

    runCtx = {
      task,
      persona,
      pluginAgent,
      history,
      ...(historyOverflowRefs ? { historyOverflowRefs } : {}),
      triggerMessageId: runOptions.triggerMessageId,
      handoff: resolvedHandoff,
      collaboration: pluginAgent?.allowAutoHandoff === false ? undefined : collaboration,
      inputArtifacts,
      artifacts: hub.artifacts,
      hookToken: crypto.randomBytes(24).toString('hex'),
      callbackUrl: hub.callbackUrl,
      signal,
      telemetry: {
        markRequestStart: (at) => telemetryTracker.markRequestStart(at ?? Date.now()),
        markModelActivity: (at) => telemetryTracker.markModelActivity(at ?? Date.now()),
        setModel: (model, provider) => {
          if (model) runtimeConfirmedModel = model;
          telemetryTracker.setModel(model, provider);
        },
      },
      emit,
      reportRetry: (detail) => emitSystemFeedback(hub, task.roomId, detail, task.id),
      requestApproval,
    };
    const createdHandle: RunningTaskHandle = {
      ctx: runCtx,
      senderDisplayName,
      controller,
      done,
      pendingApprovals: 0,
      receipts: new SteerReceipts(),
      pendingOutputArtifactIds: [],
      allOutputArtifactIds: [],
      hasFlushedCheckpoint: false,
      flushedRawParts: [],
      createdMessageIds: taskMessageIds,
      draft: startDraft(task),
    };
    handle = createdHandle;
    hub.runningTasks.set(taskId, createdHandle);
    if (shouldGuardAgyQuota && !signal.aborted) {
      const preflightTrip = await hub.agyQuotaGuard!.checkPreflight({
        ...getLiveAgyModel(),
        signal,
      });
      if (preflightTrip && !signal.aborted) {
        controller.abort();
        outcomeState.settled = true;
        const updated = hub.repos.tasks.updateIfNonTerminal(taskId, {
          status: 'cancelled',
          error: preflightTrip.reason,
          finishedAt: Date.now(),
        });
        if (updated?.transitioned) {
          hub.bus.emit(task.roomId, { type: 'task_updated', task: updated.task });
          const notice = hub.repos.messages.create({
            roomId: task.roomId,
            senderType: 'system',
            senderName: '额度熔断',
            content: preflightTrip.message,
            taskId,
            artifactIds: [],
          });
          hub.bus.emit(task.roomId, { type: 'message_created', message: notice });
        }
        return;
      }
    }
    if (normalizedWorkspace) {
      const baseline = await hub.artifacts.snapshotWorkspace(normalizedWorkspace);
      runCtx.baseline = baseline;
      hub.repos.tasks.update(taskId, {
        treeComplete: false,
        ...(baseline?.kind === 'git' ? { treeBefore: baseline.treeBefore, headBefore: baseline.headBefore } : {}),
      });
    }
    if (!signal.aborted) {
      if (shouldGuardAgyQuota) {
        stopQuotaMonitor = hub.agyQuotaGuard!.startTaskMonitor({
          getModel: getLiveAgyModel,
          signal,
          onTripped: (trip) => {
            if (signal.aborted || outcomeState.settled || handle?.closing) return;
            void cancelTaskOp(hub, taskId, {
              error: trip.reason,
              systemMessage: trip.message,
              systemSenderName: '额度熔断',
            }).catch((err) => {
              console.error(
                `[l2y-server] Failed to abort task on AGY quota breach (task=${taskId}):`,
                err,
              );
            });
          },
        });
      }
      telemetryTracker.markStarted(Date.now());
      await adapter.run(runCtx);
    }
    if (!outcomeState.settled && !signal.aborted) runCtx.emit({ type: 'completed', finalText: '' });
  } catch (error) {
    if (!signal.aborted && !outcomeState.settled) {
      const message = formatTaskError(error);
      console.error(`[l2y-server] Task error (${task.agent}, task=${taskId}):`, error);
      const partialMsg = persistPartialDraft('failed');
      outcomeState.settled = true;
      const failNow = Date.now();
      refreshLazyAdapterModel();
      const finalTelemetry = telemetryTracker.finalize(failNow);
      const errArtifactIds = handle?.pendingOutputArtifactIds.splice(0) ?? [];
      const allArtifactIds = handle ? [...handle.allOutputArtifactIds] : [];
      const errMsg = hub.repos.messages.create({
        roomId: task.roomId,
        senderType: 'system',
        senderName: 'system',
        content: `Task error (${task.agent}): ${message}`,
        taskId,
        artifactIds: errArtifactIds,
      });
      hub.bus.emit(task.roomId, { type: 'message_created', message: errMsg });
      updateTaskStatus({
        status: 'failed',
        error: message,
        ...(partialMsg?.content ? { summary: partialMsg.content.slice(0, 200) } : {}),
        outputArtifactIds: allArtifactIds,
        telemetry: finalTelemetry,
        finishedAt: failNow,
      });
    }
  } finally {
    stopQuotaMonitor?.();
    if (signal.aborted && !outcomeState.settled) {
      const partialMsg = persistPartialDraft('cancelled');
      refreshLazyAdapterModel();
      const finalTelemetry = telemetryTracker.finalize(Date.now());
      hub.repos.tasks.update(taskId, {
        telemetry: finalTelemetry,
        ...(partialMsg?.content ? { summary: partialMsg.content.slice(0, 200) } : {}),
        ...(handle?.allOutputArtifactIds.length
          ? { outputArtifactIds: [...handle.allOutputArtifactIds] }
          : {}),
      });
    }
    outcomeState.settled = true;
    hub.approvals.denyAllForTask(taskId);
    if (handle) handle.closing = true;
    let uncertain = false;
    try {
      if (handle && outcomeState.completedNormally && !signal.aborted) {
        uncertain = await handle.receipts.finish(task, hub.repos, signal);
      }
      const baseline = runCtx?.baseline;
      if (
        outcomeState.pendingHandoff
        && !signal.aborted
        && outcomeState.completedNormally
        && !outcomeState.askedQuestions
        && baseline
      ) {
        const existingArts = outcomeState.pendingHandoff.artifactIds.length > 0
          ? hub.repos.artifacts.listByIds(outcomeState.pendingHandoff.artifactIds)
          : [];
        const hasDiffArtifact = existingArts.some(
          (a) => a.roomId === task.roomId && (a.type === 'git_diff' || a.type === 'file_snapshot'),
        );
        if (
          !hasDiffArtifact
          && ((baseline.kind === 'git' && baseline.finalSnapshot === undefined) || baseline.kind === 'non_git')
        ) {
          const fallbackDiff = await hub.artifacts.captureGitDiff(
            task.roomId,
            taskId,
            task.agent,
            normalizedWorkspace,
            baseline,
          );
          if (fallbackDiff) {
            outcomeState.pendingHandoff.artifactIds = Array.from(
              new Set([...outcomeState.pendingHandoff.artifactIds, fallbackDiff.id]),
            );
            const existingOut = hub.repos.tasks.getById(taskId)?.outputArtifactIds ?? [];
            updateTaskStatus({
              outputArtifactIds: Array.from(new Set([...existingOut, fallbackDiff.id])),
            });
          }
        }
      }
      if (baseline?.kind === 'git') {
        const snapshot = await hub.artifacts.finishGitSnapshot(baseline);
        if (snapshot) {
          if (signal.aborted) hub.repos.tasks.update(taskId, snapshot);
          else updateTaskStatus(snapshot);
        }
      }
    } catch (error) {
      uncertain = true;
      console.error('[l2y-server] Task finalization failed:', error);
    } finally {
      release();
    }
    if (outcomeState.blockedFeedback && !signal.aborted) {
      emitSystemFeedback(hub, task.roomId, outcomeState.blockedFeedback, taskId);
    }
    if (
      !signal.aborted
      && outcomeState.completedNormally
      && !outcomeState.askedQuestions
      && !hub.suppressAutoDrainRooms.has(task.roomId)
    ) {
      const brake = outcomeState.pendingHandoff
        ? evaluateHandoffBrake(hub.repos, taskId, outcomeState.pendingHandoff)
        : undefined;
      hub.advanceRoom(task.roomId, outcomeState.pendingHandoff, uncertain, brake);
    }
  }
}
