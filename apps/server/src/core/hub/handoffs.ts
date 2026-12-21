import crypto from 'node:crypto';
import path from 'node:path';
import type { AgentHandoff, Task } from '@l2y/shared';
import type { HandoffBrakeDecision } from '../collab/handoff-guard.js';
import { startTaskForExistingMessage, takeNextExternalWakeOp } from './messaging-and-hooks.js';
import { dispatchDeferredSteerOp, dispatchQueuedRowNowOp } from './queue-and-steer.js';
import { executeTaskOp } from './task-runner-lifecycle.js';
import {
  assertWorkspaceDirectory,
  emitSystemFeedback,
  getMaxHandoffs,
  isRoomBusyOp,
  type HubContext,
} from './types.js';

export function advanceRoomOp(
  hub: HubContext,
  roomId: string,
  handoff?: AgentHandoff,
  uncertain = false,
  brake?: HandoffBrakeDecision,
): void {
  const next = hub.continuations.next(roomId, handoff, uncertain, brake?.reason);
  if (handoff && next?.kind !== 'handoff') {
    hub.bus.emit(roomId, {
      type: 'handoffs_updated',
      roomId,
      paused: hub.repos.tasks.pausedHandoffs(roomId),
    });
  }
  if (uncertain) {
    emitSystemFeedback(hub, roomId, '无法确认任务收尾或引导投递结果，请检查消息后再继续。');
  }
  if (isRoomBusyOp(hub, roomId) || hub.sendNowInFlightRooms.has(roomId)) return;
  try {
    if (next?.kind === 'queue') {
      dispatchQueuedRowNowOp(hub, roomId, next.id);
    } else if (next?.kind === 'steer') {
      dispatchDeferredSteerOp(hub, roomId, next);
    } else {
      const external = takeNextExternalWakeOp(hub, roomId);
      if (!external) {
        if (next?.kind === 'handoff') dispatchHandoffTaskOp(hub, roomId, next.handoff);
        else if (brake && !uncertain) emitSystemFeedback(hub, roomId, brake.message, handoff?.sourceTaskId);
        return;
      }
      if (handoff && next?.kind === 'handoff') {
        hub.repos.tasks.pauseHandoff(roomId, handoff, 'queue');
        hub.bus.emit(roomId, {
          type: 'handoffs_updated',
          roomId,
          paused: hub.repos.tasks.pausedHandoffs(roomId),
        });
      }
      const { room, trigger, customAgent, wake } = external;
      startTaskForExistingMessage(
        hub, room, trigger, wake.targetAgent, customAgent, wake.inputArtifactIds, wake.prompt,
      );
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const label = next?.kind === 'queue'
      ? '排队消息未能自动发送'
      : next?.kind === 'steer'
        ? '引导消息未能自动续接发送'
        : '外部协作唤醒未能自动执行';
    emitSystemFeedback(hub, roomId, `${label}：${reason}`);
  }
}

export function resumeHandoffOp(
  hub: HubContext,
  roomId: string,
  sourceTaskId: string,
): Task | undefined {
  if (isRoomBusyOp(hub, roomId) || hub.sendNowInFlightRooms.has(roomId)) return;
  const handoff = hub.continuations.resumable(roomId, sourceTaskId, getMaxHandoffs(hub));
  if (handoff) return dispatchHandoffTaskOp(hub, roomId, handoff, true);
}

export function dispatchHandoffTaskOp(
  hub: HubContext,
  roomId: string,
  handoff: AgentHandoff,
  resume = false,
): Task | undefined {
  const dedupeKey = `${handoff.sourceTaskId}:${handoff.sourceMessageId}`;
  if (
    hub.dispatchedHandoffs.has(dedupeKey)
    || hub.repos.tasks.findByHandoffSource(handoff.sourceTaskId, handoff.sourceMessageId)
  ) {
    return undefined;
  }

  const nextTaskId = crypto.randomUUID();
  let roomMarkedActive = false;
  try {
    const room = hub.repos.rooms.getById(roomId);
    if (!room) return undefined;

    if (handoff.sourceAgent === handoff.targetAgent) {
      emitSystemFeedback(
        hub,
        roomId,
        `Handoff skipped (${handoff.sourceAgent} -> @${handoff.targetAgent}): an agent cannot hand off to itself.`,
        handoff.sourceTaskId,
      );
      return undefined;
    }

    if (!room.participants.includes(handoff.targetAgent)) {
      emitSystemFeedback(
        hub,
        roomId,
        `Handoff failed (${handoff.sourceAgent} -> @${handoff.targetAgent}): agent "${handoff.targetAgent}" is not enabled in this room.`,
        handoff.sourceTaskId,
      );
      return undefined;
    }

    if (!hub.adapters.has(handoff.targetAgent)) {
      emitSystemFeedback(
        hub,
        roomId,
        `Handoff failed (${handoff.sourceAgent} -> @${handoff.targetAgent}): adapter "${handoff.targetAgent}" is unavailable.`,
        handoff.sourceTaskId,
      );
      return undefined;
    }

    if (isRoomBusyOp(hub, roomId)) {
      emitSystemFeedback(
        hub,
        roomId,
        `Handoff failed (${handoff.sourceAgent} -> @${handoff.targetAgent}): room already has an active task.`,
        handoff.sourceTaskId,
      );
      return undefined;
    }

    const sourceMsg = hub.repos.messages.getById(handoff.sourceMessageId);
    if (sourceMsg && sourceMsg.roomId !== roomId) {
      emitSystemFeedback(
        hub,
        roomId,
        `Handoff rejected (${handoff.sourceAgent} -> @${handoff.targetAgent}): cross-room message reference is not allowed.`,
        handoff.sourceTaskId,
      );
      return undefined;
    }

    const scopedContextIds = handoff.contextMessageIds.filter((id) => {
      const msg = hub.repos.messages.getById(id);
      return msg ? msg.roomId === roomId : false;
    });
    if (scopedContextIds.length !== handoff.contextMessageIds.length) {
      emitSystemFeedback(
        hub,
        roomId,
        `Handoff rejected (${handoff.sourceAgent} -> @${handoff.targetAgent}): cross-room context message reference is not allowed.`,
        handoff.sourceTaskId,
      );
      return undefined;
    }

    const byArtifactId = new Map(hub.repos.artifacts.listByIds(handoff.artifactIds).map((a) => [a.id, a]));
    const scopedArtifactIds = handoff.artifactIds.filter((id) => byArtifactId.get(id)?.roomId === roomId);
    if (scopedArtifactIds.length !== handoff.artifactIds.length) {
      emitSystemFeedback(
        hub,
        roomId,
        `Handoff rejected (${handoff.sourceAgent} -> @${handoff.targetAgent}): cross-room artifact reference is not allowed.`,
        handoff.sourceTaskId,
      );
      return undefined;
    }

    const normalizedWorkspace = room.workspacePath ? path.resolve(room.workspacePath) : '';
    if (handoff.targetAgent !== 'personal' && !normalizedWorkspace) {
      emitSystemFeedback(
        hub,
        roomId,
        `Handoff failed (${handoff.sourceAgent} -> @${handoff.targetAgent}): bind a local workspace folder first.`,
        handoff.sourceTaskId,
      );
      return undefined;
    }

    if (normalizedWorkspace) {
      assertWorkspaceDirectory(normalizedWorkspace);
    }
    hub.activeRoomIds.add(roomId);
    roomMarkedActive = true;

    const existingSessionId = hub.repos.tasks.getLatestExternalSessionId(
      roomId,
      handoff.targetAgent,
      normalizedWorkspace,
    );
    const existingTasks = hub.repos.tasks.listByRoom(roomId, 1);
    const nextRound = existingTasks.length > 0 ? existingTasks[0].round + 1 : 1;

    const scopedHandoff: AgentHandoff = {
      ...handoff,
      contextMessageIds: scopedContextIds,
      artifactIds: scopedArtifactIds,
      ...(resume ? { resumedByUser: true } : {}),
    };

    const draft: Task = {
      id: nextTaskId,
      roomId,
      agent: handoff.targetAgent,
      workspacePath: normalizedWorkspace,
      prompt: `[Handoff from ${handoff.sourceAgent}]: ${handoff.instruction}`,
      inputArtifactIds: scopedArtifactIds,
      externalSessionId: existingSessionId,
      handoff: scopedHandoff,
      status: 'queued',
      round: nextRound,
      outputArtifactIds: [],
      startedAt: Date.now(),
    };
    const nextTask = resume
      ? hub.repos.tasks.createContinuation(draft, { pausedTaskId: handoff.sourceTaskId })
      : hub.repos.tasks.create(draft);

    hub.dispatchedHandoffs.add(dedupeKey);
    if (resume) {
      hub.bus.emit(roomId, {
        type: 'handoffs_updated',
        roomId,
        paused: hub.repos.tasks.pausedHandoffs(roomId),
      });
    }
    hub.bus.emit(roomId, { type: 'task_updated', task: nextTask });
    executeTaskOp(hub, nextTask, { handoffDepth: scopedHandoff.depth });
    return nextTask;
  } catch (error) {
    if (roomMarkedActive) hub.activeRoomIds.delete(roomId);
    const reason = error instanceof Error ? error.message : String(error);
    emitSystemFeedback(
      hub,
      roomId,
      `Handoff failed (${handoff.sourceAgent} -> @${handoff.targetAgent}): ${reason}`,
      handoff.sourceTaskId,
    );
    return undefined;
  }
}
