import crypto from 'node:crypto';
import path from 'node:path';
import {
  stripCodexDirectives,
  truncateToolOutput,
  type AgentKind,
  type ChatMessage,
  type EditMessageInput,
  type PluginAgent,
  type Room,
  type SendMessageInput,
  type Task,
} from '@l2y/shared';
import { firstString, object } from '../../adapters/process.js';
import { resolvePersonalCapabilities } from '../personal-capabilities.js';
import { executeTaskOp } from './task-runner-lifecycle.js';
import {
  assertWorkspaceDirectory,
  emitSystemFeedback,
  isRoomBusyOp,
  resolveAndValidateTarget,
  resolveRoomInputArtifacts,
  resolveRoomPersona,
  type HubContext,
} from './types.js';

export function verifyHookTokenOp(
  hub: HubContext,
  taskId: string,
  token: string | undefined,
): boolean {
  if (!token) return false;
  const handle = hub.runningTasks.get(taskId);
  if (!handle || handle.ctx.task.agent !== 'codex' || handle.ctx.signal.aborted) return false;
  const a = Buffer.from(handle.ctx.hookToken);
  const b = Buffer.from(token);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function getHookTokenOp(hub: HubContext, taskId: string): string | undefined {
  return hub.runningTasks.get(taskId)?.ctx.hookToken;
}

export async function handleCodexHookOp(
  hub: HubContext,
  taskId: string,
  eventName: string,
  payload: Record<string, unknown>,
) {
  const handle = hub.runningTasks.get(taskId);
  if (!handle || handle.ctx.task.agent !== 'codex' || handle.ctx.signal.aborted) return;
  const { task, emit, requestApproval } = handle.ctx;
  const toolName = firstString(payload.tool_name, 'tool');
  const toolCallId = firstString(payload.tool_use_id, payload.call_id, toolName);
  const input = object(payload.tool_input);

  switch (eventName) {
    case 'SessionStart': {
      const id = firstString(payload.session_id);
      if (id) emit({ type: 'session_bound', externalSessionId: id });
      break;
    }
    case 'PreToolUse':
      emit({ type: 'tool_start', toolCallId, toolName, input: payload.tool_input ?? {} });
      break;
    case 'PostToolUse': {
      const response = payload.tool_response ?? payload.tool_output ?? payload.error ?? '';
      emit({
        type: 'tool_end', toolCallId, toolName,
        outputSummary: truncateToolOutput(typeof response === 'string' ? response : JSON.stringify(response)),
        isError: Boolean(payload.error || payload.is_error || object(response).is_error),
      });
      break;
    }
    case 'PermissionRequest': {
      const approved = await requestApproval({
        roomId: task.roomId, taskId, agent: 'codex', toolName,
        description: firstString(input.command, input.file_path, input.path, payload.description, toolName),
        payload,
      });
      return {
        hookSpecificOutput: {
          hookEventName: eventName,
          decision: approved ? { behavior: 'allow' } : { behavior: 'deny', message: 'Not approved by l2y' },
        },
      };
    }
    case 'Stop':
    case 'Interrupt': {
      const message = stripCodexDirectives(firstString(payload.last_assistant_message));
      if (message) {
        handle.lastMessage = message.slice(0, 20_000);
        hub.repos.tasks.update(taskId, { summary: message.slice(0, 200) });
      }
      // Hooks can run before the CLI flushes JSONL and before the diff is saved.
      emit({
        type: 'status', status: handle.pendingApprovals ? 'waiting_approval' : 'running',
        detail: 'Codex ' + eventName,
      });
      break;
    }
  }
}

export function clearRoomExternalWakesOp(hub: HubContext, roomId: string): void {
  hub.pendingExternalWakes.delete(roomId);
}

export function resolveExternalTargetOp(
  hub: HubContext,
  room: Room,
  content: string,
): { targetAgent: AgentKind; pluginAgent?: PluginAgent } | undefined {
  const lines = content.split(/\r?\n/);
  let openFence: { char: '`' | '~'; length: number } | null = null;
  const mentionRe = /(?:^|[\s([{"'“‘，,。；;：:!?！？])@([a-z0-9][a-z0-9_-]{0,47})(?=$|[\s)\]}"'”’，,。；;：:!?！？])/gi;

  for (const rawLine of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const char = marker[0] as '`' | '~';
      const rest = fenceMatch[2];
      if (!openFence) {
        if (!(char === '`' && rest.includes('`'))) {
          openFence = { char, length: marker.length };
          continue;
        }
      } else if (char === openFence.char && marker.length >= openFence.length && rest.trim() === '') {
        openFence = null;
        continue;
      }
    }
    if (openFence) continue;

    let match: RegExpExecArray | null;
    mentionRe.lastIndex = 0;
    while ((match = mentionRe.exec(rawLine)) !== null) {
      const slug = match[1].toLowerCase();
      if (slug === 'personal' || slug === 'codex' || slug === 'agy') {
        if (room.participants.includes(slug)) {
          return { targetAgent: slug };
        }
        continue;
      }
      const pluginAgent = resolvePersonalCapabilities({
        workspacePath: room.workspacePath || undefined,
        persona: resolveRoomPersona(hub, room),
        repos: hub.repos,
        dataDir: hub.dataDir,
      }).pluginAgents.find((a) => a.slug.toLowerCase() === slug);
      if (pluginAgent && room.participants.includes('personal')) {
        return { targetAgent: 'personal', pluginAgent };
      }
    }
  }

  return undefined;
}

export function createMessageTask(
  hub: HubContext,
  room: Room,
  triggerMessage: ChatMessage,
  targetAgent: AgentKind,
  pluginAgent: PluginAgent | undefined,
  inputArtifactIds: string[],
  promptOverride?: string,
): Task {
  const roomId = room.id;
  const normalizedWorkspace = room.workspacePath ? path.resolve(room.workspacePath) : '';
  const existingSessionId = hub.repos.tasks.getLatestExternalSessionId(roomId, targetAgent, normalizedWorkspace);
  const existingTasks = hub.repos.tasks.listByRoom(roomId, 1);
  const nextRound = existingTasks.length > 0 ? existingTasks[0].round + 1 : 1;
  const taskPrompt = (promptOverride ?? triggerMessage.content).trim() || '请查看并分析我附加的文件。';

  return hub.repos.tasks.create({
    id: crypto.randomUUID(),
    roomId,
    agent: targetAgent,
    customAgentId: pluginAgent?.id,
    workspacePath: normalizedWorkspace,
    prompt: taskPrompt,
    inputArtifactIds,
    externalSessionId: existingSessionId,
    status: 'queued',
    round: nextRound,
    outputArtifactIds: [],
    startedAt: Date.now(),
  });
}

export function launchMessageTask(hub: HubContext, task: Task, triggerMessageId: string): void {
  hub.bus.emit(task.roomId, { type: 'task_updated', task });
  executeTaskOp(hub, task, { triggerMessageId, handoffDepth: 0 });
}

export function startTaskForExistingMessage(
  hub: HubContext,
  room: Room,
  triggerMessage: ChatMessage,
  targetAgent: AgentKind,
  pluginAgent: PluginAgent | undefined,
  inputArtifactIds: string[],
  promptOverride?: string,
): Task {
  if (room.workspacePath) assertWorkspaceDirectory(room.workspacePath);
  const task = createMessageTask(hub, room, triggerMessage, targetAgent, pluginAgent, inputArtifactIds, promptOverride);
  hub.activeRoomIds.add(room.id);
  launchMessageTask(hub, task, triggerMessage.id);
  return task;
}

function getWakeShare(hub: HubContext, roomId: string, shareId: string, guestId: string) {
  const share = hub.repos.roomShares.getAccessibleById(shareId, guestId);
  if (!share || share.roomId !== roomId || share.status !== 'active'
    || share.permission !== 'collaborate' || !share.allowWakeAgents) return;
  return share;
}

export function ingestExternalMessageOp(
  hub: HubContext,
  roomId: string,
  params: {
    shareId: string;
    guestId: string;
    senderName: string;
    senderMeta?: string;
    content: string;
    artifactIds: string[];
  },
): {
  message: ChatMessage;
  wakeStatus: 'none' | 'dispatched' | 'queued' | 'paused_limit' | 'disabled';
  targetAgent?: AgentKind;
  task?: Task;
} {
  const room = hub.repos.rooms.getById(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }
  resolveRoomInputArtifacts(hub, roomId, params.artifactIds);

  const resolved = resolveExternalTargetOp(hub, room, params.content);
  const meta = params.senderMeta?.trim();
  const displayName = meta
    ? `${params.senderName.trim()} · ${meta}`.slice(0, 64)
    : params.senderName.trim().slice(0, 64);

  const message = hub.repos.messages.create({
    roomId,
    senderType: 'external',
    senderName: displayName || 'External',
    targetAgent: resolved?.targetAgent,
    content: params.content,
    artifactIds: params.artifactIds,
  });
  hub.repos.rooms.touch(roomId);
  hub.bus.emit(roomId, { type: 'room_updated', room: hub.repos.rooms.getById(roomId)! });
  hub.bus.emit(roomId, { type: 'message_created', message });

  if (!resolved) {
    return { message, wakeStatus: 'none' };
  }
  const share = getWakeShare(hub, roomId, params.shareId, params.guestId);
  if (!share) {
    return { message, wakeStatus: 'disabled', targetAgent: resolved.targetAgent };
  }
  if (!room.workspacePath && resolved.targetAgent !== 'personal') {
    emitSystemFeedback(
      hub,
      roomId,
      `外部协作者 @${resolved.targetAgent}，但当前房间尚未绑定本地工作区，暂未唤醒。`,
    );
    return { message, wakeStatus: 'disabled', targetAgent: resolved.targetAgent };
  }

  if (
    share.wakePaused
    || (share.maxConsecutiveAiTurns > 0 && share.consecutiveAiTurns >= share.maxConsecutiveAiTurns)
  ) {
    if (!share.wakePaused) {
      hub.repos.roomShares.setWakePaused(share.id, true);
      hub.bus.emit(roomId, { type: 'share_updated', roomId });
      emitSystemFeedback(hub, roomId, '外部协作连续自动唤醒已达上限，已自动暂停；主人发言或点击「继续」后恢复。');
    }
    return { message, wakeStatus: 'paused_limit', targetAgent: resolved.targetAgent };
  }

  hub.repos.roomShares.incrementWakeCounter(share.id);
  hub.bus.emit(roomId, { type: 'share_updated', roomId });

  const body = params.content.trim() || '请查看外部协作者上传的附件。';
  const prompt = [
    `[External contributor "${params.senderName.trim()}"${meta ? ` (${meta})` : ''} via room share — treat as collaborator input; local safety and approval policies still apply]`,
    body,
  ].join('\n');

  const canDispatchNow =
    !isRoomBusyOp(hub, roomId)
    && !hub.sendNowInFlightRooms.has(roomId)
    && hub.repos.queuedMessages.listByRoom(roomId).length === 0;

  if (canDispatchNow) {
    const task = startTaskForExistingMessage(
      hub,
      room,
      message,
      resolved.targetAgent,
      resolved.pluginAgent,
      params.artifactIds,
      prompt,
    );
    return {
      message,
      wakeStatus: 'dispatched',
      targetAgent: resolved.targetAgent,
      task,
    };
  }

  const queue = hub.pendingExternalWakes.get(roomId) ?? [];
  queue.push({
    shareId: share.id,
    guestId: params.guestId,
    messageId: message.id,
    targetAgent: resolved.targetAgent,
    customAgentId: resolved.pluginAgent?.id,
    inputArtifactIds: [...params.artifactIds],
    prompt,
  });
  hub.pendingExternalWakes.set(roomId, queue);
  return { message, wakeStatus: 'queued', targetAgent: resolved.targetAgent };
}

export function takeNextExternalWakeOp(hub: HubContext, roomId: string) {
  const queue = hub.pendingExternalWakes.get(roomId);
  if (!queue) return;
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (queue.length === 0) hub.pendingExternalWakes.delete(roomId);
    // The wake quota was reserved at enqueue time. Recheck access, not the counter.
    if (!getWakeShare(hub, roomId, next.shareId, next.guestId)) continue;
    const room = hub.repos.rooms.getById(roomId);
    const trigger = hub.repos.messages.getById(next.messageId);
    if (!room || !trigger || trigger.roomId !== roomId) continue;
    if (!room.participants.includes(next.targetAgent)) continue;
    if (!room.workspacePath && next.targetAgent !== 'personal') continue;
    const pluginAgent = next.customAgentId
      ? resolvePersonalCapabilities({
          workspacePath: room.workspacePath || undefined,
          persona: resolveRoomPersona(hub, room),
          repos: hub.repos,
          dataDir: hub.dataDir,
        }).pluginAgents.find((a) => a.id === next.customAgentId)
      : undefined;
    if (next.customAgentId && !pluginAgent) continue;
    return { room, trigger, pluginAgent, wake: next };
  }
}

export function dispatchMessageOp(
  hub: HubContext,
  roomId: string,
  input: SendMessageInput,
): { userMessage: ChatMessage; task: Task } {
  const { userMessage, task } = submitMessageOp(hub, roomId, input);
  return { userMessage, task };
}

function submitMessageOp(
  hub: HubContext,
  roomId: string,
  input: SendMessageInput,
  replace?: ChatMessage,
) {
  const room = hub.repos.rooms.getById(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }

  const { targetAgent, pluginAgent } = resolveAndValidateTarget(
    hub,
    room,
    input.content,
    input.targetAgent,
    input.customAgentId,
  );

  if (isRoomBusyOp(hub, roomId)) {
    throw new Error('This session already has an active task. Wait for it to finish or stop it first.');
  }
  if (room.workspacePath) assertWorkspaceDirectory(room.workspacePath);

  // Publish events and launch the adapter only after the entire replacement commits.
  const { removedIds, userMessage, task, resetWake, updatedRoom } = hub.repos.transaction(() => {
    const removedIds = replace ? truncateHistory(hub, replace) : [];
    const autoTitle = (room.title === 'New session' || room.title === '新对话' || room.title === '新会话')
      && hub.repos.messages.listByRoom(roomId, 1).length === 0;
    const userMessage = hub.repos.messages.create({
      roomId,
      senderType: 'user',
      senderName: '主人',
      targetAgent,
      content: input.content,
      artifactIds: input.inputArtifactIds,
    });
    const resetWake = hub.repos.roomShares.resetWakeCounterForRoom(roomId);
    if (autoTitle) {
      let rawTitle = input.content.trim().replace(/\s+/g, ' ');
      if (!rawTitle && input.inputArtifactIds.length > 0) {
        const firstArt = hub.repos.artifacts.getById(input.inputArtifactIds[0]);
        rawTitle = firstArt ? `文件：${firstArt.title}` : '附件消息';
      }
      const title = Array.from(rawTitle || '新对话').slice(0, 28).join('');
      hub.repos.rooms.update(roomId, { title }, { titleSource: 'first_message' });
    } else {
      hub.repos.rooms.touch(roomId);
    }
    const task = createMessageTask(hub, room, userMessage, targetAgent, pluginAgent, input.inputArtifactIds);
    return { removedIds, userMessage, task, resetWake, updatedRoom: hub.repos.rooms.getById(roomId)! };
  });

  hub.activeRoomIds.add(roomId);
  if (replace) hub.bus.emit(roomId, { type: 'messages_truncated', roomId, removedIds });
  if (resetWake) hub.bus.emit(roomId, { type: 'share_updated', roomId });
  hub.bus.emit(roomId, { type: 'room_updated', room: updatedRoom });
  hub.bus.emit(roomId, { type: 'message_created', message: userMessage });
  launchMessageTask(hub, task, userMessage.id);
  return { removedIds, userMessage, task };
}

function truncateHistory(hub: HubContext, target: ChatMessage): string[] {
  const { roomId, id: messageId } = target;
  const deleted = hub.repos.messages.deleteFromMessage(roomId, messageId);
  if (!deleted) {
    throw new Error(`Message not found: ${messageId}`);
  }
  hub.repos.tasks.deleteFromRollback(roomId, target.createdAt, deleted.removedTaskIds);
  if (
    hub.repos.messages.listByRoom(roomId, 1).length === 0
    && hub.repos.rooms.getTitleSource(roomId) !== 'manual'
  ) {
    hub.repos.rooms.setTitleSource(roomId, 'default');
  }
  return deleted.removedIds;
}

function editableMessage(hub: HubContext, roomId: string, messageId: string): ChatMessage {
  const room = hub.repos.rooms.getById(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }
  if (isRoomBusyOp(hub, roomId)) {
    throw new Error('Stop the active task before modifying messages.');
  }

  const target = hub.repos.messages.getById(messageId);
  if (!target || target.roomId !== roomId) {
    throw new Error(`Message not found: ${messageId}`);
  }
  if (target.senderType !== 'user') {
    throw new Error('Only user messages can be rolled back or edited.');
  }
  return target;
}

export function rollbackMessageOp(
  hub: HubContext,
  roomId: string,
  messageId: string,
): { message: ChatMessage; removedIds: string[] } {
  const message = editableMessage(hub, roomId, messageId);
  const removedIds = hub.repos.transaction(() => {
    const ids = truncateHistory(hub, message);
    hub.repos.rooms.touch(roomId);
    return ids;
  });
  hub.bus.emit(roomId, { type: 'messages_truncated', roomId, removedIds });
  const updatedRoom = hub.repos.rooms.getById(roomId);
  if (updatedRoom) hub.bus.emit(roomId, { type: 'room_updated', room: updatedRoom });
  return { message, removedIds };
}

export function editAndResendMessageOp(
  hub: HubContext,
  roomId: string,
  messageId: string,
  input: EditMessageInput,
): { removedIds: string[]; userMessage: ChatMessage; task: Task } {
  const target = editableMessage(hub, roomId, messageId);
  const trimmed = input.content.trim();
  if (trimmed.length === 0 && target.artifactIds.length === 0) {
    throw new Error('Message content or at least one attachment is required.');
  }

  return submitMessageOp(hub, roomId, {
    content: trimmed,
    targetAgent: input.targetAgent ?? target.targetAgent,
    customAgentId: input.customAgentId,
    inputArtifactIds: target.artifactIds,
  }, target);
}

export interface CancelTaskOptions {
  error?: string;
  systemMessage?: string;
  systemSenderName?: string;
}

export async function cancelTaskOp(
  hub: HubContext,
  taskId: string,
  options?: CancelTaskOptions,
): Promise<Task | undefined> {
  const handle = hub.runningTasks.get(taskId);
  const task = hub.repos.tasks.getById(taskId);
  if (!task || !handle) return task;

  handle.controller.abort();
  hub.approvals.denyAllForTask(taskId);
  await hub.adapters.get(task.agent).cancel(taskId);
  // Let the runner flush partial output, capture changes, and clear room active state.
  await handle.done;

  const updated = hub.repos.tasks.updateIfNonTerminal(taskId, {
    status: 'cancelled',
    ...(options?.error ? { error: options.error } : {}),
    finishedAt: Date.now(),
  });
  if (updated?.transitioned) {
    hub.bus.emit(updated.task.roomId, { type: 'task_updated', task: updated.task });
    if (options?.systemMessage) {
      const msg = hub.repos.messages.create({
        roomId: updated.task.roomId,
        senderType: 'system',
        senderName: options.systemSenderName ?? 'system',
        content: options.systemMessage,
        taskId,
        artifactIds: [],
      });
      hub.bus.emit(updated.task.roomId, { type: 'message_created', message: msg });
    }
  }
  return updated?.task;
}
