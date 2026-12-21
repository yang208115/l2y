import crypto from 'node:crypto';
import path from 'node:path';
import {
  splitDraftAtSteer,
  type AgentKind,
  type ChatMessage,
  type QueuedMessage,
  type SendMessageInput,
  type Task,
  type UpdateQueuedMessageInput,
} from '@l2y/shared';
import { resolvePersonalCapabilities } from '../personal-capabilities.js';
import { cancelTaskOp, dispatchMessageOp } from './messaging-and-hooks.js';
import { executeTaskOp } from './task-runner-lifecycle.js';
import {
  assertWorkspaceDirectory,
  emitQueueUpdated,
  getActiveTaskId,
  isRoomBusyOp,
  resolveAndValidateTarget,
  resolveCustomAgentTargetOp,
  resolvePluginSkillRefsForPrompt,
  resolveRoomInputArtifacts,
  type HubContext,
  type SendQueuedNowResult,
} from './types.js';

export function listQueuedMessagesOp(hub: HubContext, roomId: string): QueuedMessage[] {
  const room = hub.repos.rooms.getById(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }
  return hub.repos.queuedMessages.listByRoom(roomId);
}

export function enqueueMessageOp(
  hub: HubContext,
  roomId: string,
  input: SendMessageInput,
):
  | { queued: true; queuedMessage: QueuedMessage }
  | { queued: false; userMessage: ChatMessage; task: Task } {
  const room = hub.repos.rooms.getById(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }

  const content = input.content.trim();
  if (content.length === 0 && input.inputArtifactIds.length === 0) {
    throw new Error('Message content or at least one attachment is required.');
  }

  const resolved = resolveAndValidateTarget(
    hub,
    room,
    content,
    input.targetAgent,
    input.customAgentId,
  );

  if (
    !isRoomBusyOp(hub, roomId)
    && !hub.sendNowInFlightRooms.has(roomId)
    && hub.repos.queuedMessages.listByRoom(roomId).length === 0
  ) {
    const dispatched = dispatchMessageOp(hub, roomId, {
      ...input,
      content,
    });
    return { queued: false, ...dispatched };
  }

  const pluginRefs =
    resolved.targetAgent === 'personal'
      ? resolvePluginSkillRefsForPrompt(hub, room, content, resolved.customAgent)
      : [];
  const queuedMessage = hub.repos.queuedMessages.create({
    roomId,
    content,
    targetAgent: resolved.targetAgent,
    customAgentId: resolved.customAgent?.id,
    inputArtifactIds: input.inputArtifactIds,
    pluginRefs,
  });
  if (hub.repos.roomShares.resetWakeCounterForRoom(roomId)) {
    hub.bus.emit(roomId, { type: 'share_updated', roomId });
  }
  emitQueueUpdated(hub, roomId);
  return { queued: true, queuedMessage };
}

export function updateQueuedMessageOp(
  hub: HubContext,
  roomId: string,
  queuedId: string,
  input: UpdateQueuedMessageInput,
): QueuedMessage {
  const room = hub.repos.rooms.getById(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }
  const existing = hub.repos.queuedMessages.getById(queuedId);
  if (!existing || existing.roomId !== roomId) {
    throw new Error(`Queued message not found: ${queuedId}`);
  }

  const nextContent = input.content !== undefined ? input.content.trim() : existing.content;
  const nextArtifactIds = input.inputArtifactIds ?? existing.inputArtifactIds;
  if (nextContent.length === 0 && nextArtifactIds.length === 0) {
    throw new Error('Message content or at least one attachment is required.');
  }

  const hadBuiltInPrefix = /^@(codex|agy|personal)\b/i.test(existing.content.trim());
  const nextBuiltInMatch = /^@(codex|agy|personal)\b/i.exec(nextContent);
  const nextBuiltInPrefix = nextBuiltInMatch
    ? (nextBuiltInMatch[1].toLowerCase() as AgentKind)
    : undefined;
  const nextCustomFromText = !nextBuiltInPrefix
    ? resolveCustomAgentTargetOp(hub, nextContent, undefined, undefined, room)
    : undefined;

  let candidateCustomId: string | undefined;
  if (input.customAgentId !== undefined) {
    candidateCustomId = input.customAgentId ?? undefined;
  } else if (nextCustomFromText) {
    candidateCustomId = nextCustomFromText.id;
  } else if (nextBuiltInPrefix) {
    candidateCustomId = undefined;
  } else if (
    existing.customAgentId
    && /^@[a-z0-9][a-z0-9_-]*\b/i.test(existing.content.trim())
  ) {
    candidateCustomId = undefined;
  } else {
    candidateCustomId = existing.customAgentId;
  }

  let candidateTarget: AgentKind | undefined;
  if (input.targetAgent !== undefined) {
    candidateTarget = input.targetAgent;
  } else if (nextBuiltInPrefix) {
    candidateTarget = nextBuiltInPrefix;
  } else if (candidateCustomId) {
    candidateTarget = 'personal';
  } else if (hadBuiltInPrefix) {
    candidateTarget = 'personal';
  } else {
    candidateTarget = existing.targetAgent;
  }

  const resolved = resolveAndValidateTarget(
    hub,
    room,
    nextContent,
    candidateTarget,
    candidateCustomId,
  );

  const pluginRefs =
    resolved.targetAgent === 'personal'
      ? resolvePluginSkillRefsForPrompt(hub, room, nextContent, resolved.customAgent)
      : [];
  const updated = hub.repos.queuedMessages.update(queuedId, {
    content: nextContent,
    targetAgent: resolved.targetAgent,
    customAgentId: resolved.customAgent?.id ?? null,
    inputArtifactIds: nextArtifactIds,
    pluginRefs,
  });
  if (!updated) {
    throw new Error(`Queued message not found: ${queuedId}`);
  }
  emitQueueUpdated(hub, roomId);
  return updated;
}

export function deleteQueuedMessageOp(
  hub: HubContext,
  roomId: string,
  queuedId: string,
): boolean {
  const room = hub.repos.rooms.getById(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }
  const existing = hub.repos.queuedMessages.getById(queuedId);
  if (!existing || existing.roomId !== roomId) {
    throw new Error(`Queued message not found: ${queuedId}`);
  }
  const deleted = hub.repos.queuedMessages.delete(queuedId);
  if (deleted) {
    emitQueueUpdated(hub, roomId);
  }
  return deleted;
}

export async function sendQueuedMessageNowOp(
  hub: HubContext,
  roomId: string,
  queuedId: string,
): Promise<SendQueuedNowResult> {
  const room = hub.repos.rooms.getById(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }
  const row = hub.repos.queuedMessages.getRowById(queuedId);
  if (!row || row.item.roomId !== roomId) {
    throw new Error(`Queued message not found: ${queuedId}`);
  }
  if (hub.sendNowInFlightRooms.has(roomId)) {
    throw new Error('Another queued message is already being dispatched in this session.');
  }

  const resolvedInitial = resolveAndValidateTarget(
    hub,
    room,
    row.item.content,
    row.item.targetAgent,
    row.item.customAgentId,
  );

  hub.sendNowInFlightRooms.add(roomId);
  let finishSteer: (() => void) | undefined;
  try {
    const activeTaskId = getActiveTaskId(hub, roomId);
    const activeHandle = activeTaskId ? hub.runningTasks.get(activeTaskId) : undefined;

    if (activeHandle) {
      if (activeHandle.closing) throw new Error('当前任务正在结束，消息仍在队列中。');
      const sameAgent =
        activeHandle.ctx.task.agent === resolvedInitial.targetAgent
        && (activeHandle.ctx.task.customAgentId ?? '') === (resolvedInitial.customAgent?.id ?? '');
      const adapter = hub.adapters.get(activeHandle.ctx.task.agent);

      if (sameAgent && typeof adapter.steer === 'function') {
        const inputArtifacts = resolveRoomInputArtifacts(hub, roomId, row.item.inputArtifactIds);
        const steerPrompt = row.item.content.trim() || '请查看并分析我附加的文件。';
        finishSteer = activeHandle.receipts.beginSteer();
        const steerResult = await adapter.steer(activeHandle.ctx.task.id, {
          prompt: steerPrompt,
          inputArtifacts,
        });

        if (steerResult.steered) {
          hub.repos.queuedMessages.delete(row.item.id);
          emitQueueUpdated(hub, roomId);

          const now = Date.now();
          const { flushed, nextDraft } = splitDraftAtSteer(activeHandle.draft, now);
          let flushedMsg: ChatMessage | undefined;

          if (flushed) {
            const flushedArtifactIds = activeHandle.pendingOutputArtifactIds.splice(0);
            flushedMsg = hub.repos.messages.create({
              roomId,
              senderType: activeHandle.ctx.task.agent,
              senderName: activeHandle.senderDisplayName,
              content: flushed.content,
              reasoning: flushed.reasoning,
              ...(flushed.reasoningTranslated ? { reasoningTranslated: flushed.reasoningTranslated } : {}),
              reasoningDurationMs: flushed.reasoningDurationMs,
              toolCalls: flushed.toolCalls.length ? flushed.toolCalls : undefined,
              segments: flushed.segments,
              questions: flushed.questions,
              taskId: activeHandle.ctx.task.id,
              artifactIds: flushedArtifactIds,
              createdAt: now,
            });
            activeHandle.createdMessageIds.push(flushedMsg.id);
            activeHandle.hasFlushedCheckpoint = true;
            if (flushed.rawContent) {
              activeHandle.flushedRawParts.push(flushed.rawContent);
            }
            hub.bus.emit(roomId, {
              type: 'message_created',
              message: flushedMsg,
              keepStreaming: true,
            });
          }

          const userCreatedAt = flushedMsg ? Math.max(Date.now(), flushedMsg.createdAt) : now;
          const userMessage = hub.repos.messages.create({
            roomId,
            senderType: 'user',
            senderName: '主人',
            targetAgent: resolvedInitial.targetAgent,
            content: row.item.content,
            artifactIds: row.item.inputArtifactIds,
            createdAt: userCreatedAt,
          });
          hub.repos.rooms.touch(roomId);
          const updatedRoom = hub.repos.rooms.getById(roomId);
          if (updatedRoom) {
            hub.bus.emit(roomId, { type: 'room_updated', room: updatedRoom });
          }
          hub.bus.emit(roomId, {
            type: 'message_created',
            message: userMessage,
            keepStreaming: true,
          });

          const statusDetail =
            !activeHandle.pendingApprovals && !activeHandle.ctx.signal.aborted
              ? '已引导当前任务（当前步骤后生效）'
              : nextDraft.statusDetail;
          activeHandle.draft = {
            ...nextDraft,
            ...(nextDraft.status !== 'waiting_approval' && !activeHandle.pendingApprovals
              ? { status: 'running' as const }
              : {}),
            statusDetail,
          };
          hub.bus.emit(roomId, {
            type: 'draft_updated',
            roomId,
            draft: activeHandle.draft,
          });

          if (steerResult.delivery) {
            activeHandle.receipts.track(userMessage, steerResult.delivery);
          }

          const currentTask = hub.repos.tasks.getById(activeHandle.ctx.task.id) ?? activeHandle.ctx.task;
          return { mode: 'steered', userMessage, task: currentTask };
        }

        if (isRoomBusyOp(hub, roomId)) {
          throw new Error(
            steerResult.reason || '当前任务暂时无法中途引导，请等待当前步骤完成后重试。',
          );
        }
      } else {
        hub.suppressAutoDrainRooms.add(roomId);
        try {
          await cancelTaskOp(hub, activeHandle.ctx.task.id);
        } finally {
          hub.suppressAutoDrainRooms.delete(roomId);
        }
        return {
          mode: 'interrupted_and_dispatched',
          ...dispatchQueuedRowNowOp(hub, roomId, queuedId),
        };
      }
    }

    return {
      mode: 'dispatched',
      ...dispatchQueuedRowNowOp(hub, roomId, queuedId),
    };
  } finally {
    hub.sendNowInFlightRooms.delete(roomId);
    finishSteer?.();
  }
}

export function dispatchQueuedRowNowOp(
  hub: HubContext,
  roomId: string,
  queuedId: string,
): { userMessage: ChatMessage; task: Task } {
  const freshRoom = hub.repos.rooms.getById(roomId);
  if (!freshRoom) {
    throw new Error(`Room not found: ${roomId}`);
  }
  const fresh = hub.repos.queuedMessages.getRowById(queuedId);
  if (!fresh || fresh.item.roomId !== roomId) {
    throw new Error(`Queued message not found: ${queuedId}`);
  }

  const resolved = resolveAndValidateTarget(
    hub,
    freshRoom,
    fresh.item.content,
    fresh.item.targetAgent,
    fresh.item.customAgentId,
  );

  if (fresh.item.pluginRefs && fresh.item.pluginRefs.length > 0) {
    const persona =
      hub.repos.personas.getById(freshRoom.defaultPersonaId)
      ?? hub.repos.personas.getById(hub.repos.settings.get('defaultPersonaId') ?? 'default-personal')
      ?? hub.repos.personas.list()[0];
    const capabilities = resolvePersonalCapabilities({
      workspacePath: freshRoom.workspacePath || undefined,
      persona,
      customAgent: resolved.customAgent,
      repos: hub.repos,
      dataDir: hub.dataDir,
    });
    const activeIds = new Set(capabilities.skills.map((s) => s.id));
    const missing = fresh.item.pluginRefs.filter((ref) => !activeIds.has(ref));
    if (missing.length > 0) {
      throw new Error(
        `排队消息引用的插件技能已停用、卸载或存在冲突（${missing.join(', ')}），请重新启用后再发送。`,
      );
    }
  }

  hub.repos.queuedMessages.delete(fresh.item.id);
  emitQueueUpdated(hub, roomId);

  try {
    return dispatchMessageOp(hub, roomId, {
      content: fresh.item.content,
      targetAgent: resolved.targetAgent,
      customAgentId: resolved.customAgent?.id,
      inputArtifactIds: fresh.item.inputArtifactIds,
    });
  } catch (error) {
    hub.repos.queuedMessages.restore(fresh.item, fresh.position);
    emitQueueUpdated(hub, roomId);
    throw error;
  }
}

export function dispatchDeferredSteerOp(
  hub: HubContext,
  roomId: string,
  steer: { id: string; customAgentId?: string; workspacePath: string },
): Task {
  const room = hub.repos.rooms.getById(roomId);
  const userMessage = hub.repos.messages.getById(steer.id);
  if (!room || userMessage?.roomId !== roomId || !userMessage.targetAgent
    || steer.workspacePath !== (room.workspacePath ? path.resolve(room.workspacePath) : '')) {
    hub.repos.tasks.clearDeferredSteer(roomId, steer.id);
    throw new Error('引导消息或工作区已变更。');
  }
  let resolvedTarget: ReturnType<typeof resolveAndValidateTarget>;
  try {
    resolvedTarget = resolveAndValidateTarget(
      hub, room, userMessage.content, userMessage.targetAgent, steer.customAgentId,
    );
  } catch (error) {
    hub.repos.tasks.clearDeferredSteer(roomId, steer.id);
    throw error;
  }
  const { targetAgent, customAgent } = resolvedTarget;
  if (isRoomBusyOp(hub, roomId)) {
    throw new Error('This session already has an active task. Wait for it to finish or stop it first.');
  }

  const normalizedWorkspace = room.workspacePath ? path.resolve(room.workspacePath) : '';
  const taskId = crypto.randomUUID();
  if (normalizedWorkspace) {
    assertWorkspaceDirectory(normalizedWorkspace);
  }
  hub.activeRoomIds.add(roomId);

  let task: Task;
  try {
    const existingSessionId = hub.repos.tasks.getLatestExternalSessionId(
      roomId,
      targetAgent,
      normalizedWorkspace,
    );
    const existingTasks = hub.repos.tasks.listByRoom(roomId, 1);
    const nextRound = existingTasks.length > 0 ? existingTasks[0].round + 1 : 1;
    const taskPrompt = userMessage.content.trim() || '请查看并分析我附加的文件。';

    task = hub.repos.tasks.createContinuation({
      id: taskId,
      roomId,
      agent: targetAgent,
      customAgentId: customAgent?.id,
      workspacePath: normalizedWorkspace,
      prompt: taskPrompt,
      inputArtifactIds: userMessage.artifactIds,
      externalSessionId: existingSessionId,
      status: 'queued',
      round: nextRound,
      outputArtifactIds: [],
      startedAt: Date.now(),
    }, { steerId: userMessage.id });
    hub.bus.emit(roomId, { type: 'task_updated', task });
  } catch (error) {
    hub.activeRoomIds.delete(roomId);
    throw error;
  }

  executeTaskOp(hub, task, { triggerMessageId: userMessage.id, handoffDepth: 0 });
  return task;
}
