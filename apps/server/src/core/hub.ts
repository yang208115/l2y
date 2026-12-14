import crypto from 'node:crypto';
import path from 'node:path';
import { advanceDraft, finalizeDraftSegments, resolveCompletedText, startDraft, truncateToolOutput } from '@l2y/shared';
import type {
  AgentHandoff,
  AgentKind,
  ApprovalRequest,
  CustomAgent,
  StreamingDraft,
  ChatMessage,
  EditMessageInput,
  SendMessageInput,
  Task,
} from '@l2y/shared';
import { firstString, object } from '../adapters/process.js';
import {
  collectIncrementalRoomHistory,
  MAX_HANDOFF_UPSTREAM_CHARS,
  parseHandoffDirective,
} from '../adapters/prompt-builder.js';
import type {
  AdapterRegistry,
  AdapterRunContext,
  ResolvedHandoffContext,
} from '../adapters/types.js';
import type { Repositories } from '../db/repos.js';
import type { ApprovalGate } from './approvals.js';
import type { ArtifactStore } from './artifacts.js';
import type { RoomEventBus } from './events.js';
import { resolveMaxHandoffs } from './provider-settings.js';
import { WorkspaceLockManager } from './workspace-lock.js';

interface RunningTaskHandle {
  ctx: AdapterRunContext;
  draft: StreamingDraft;
  controller: AbortController;
  run?: Promise<void>;
  lastMessage?: string;
  pendingApprovals: number;
}

export class RoomHub {
  private readonly runningTasks = new Map<string, RunningTaskHandle>();
  private readonly activeRoomIds = new Set<string>();
  private readonly workspaceLocks = new WorkspaceLockManager();
  private readonly dispatchedHandoffs = new Set<string>();

  constructor(
    private readonly repos: Repositories,
    private readonly bus: RoomEventBus,
    private readonly approvals: ApprovalGate,
    private readonly artifacts: ArtifactStore,
    private readonly adapters: AdapterRegistry,
    private readonly callbackUrl = 'http://127.0.0.1:4321/internal/hooks/codex',
    private readonly maxHandoffsOverride?: number,
  ) {}

  private getMaxHandoffs(): number {
    return this.maxHandoffsOverride ?? resolveMaxHandoffs(this.repos.settings);
  }

  resolveTargetAgent(content: string, explicitTarget?: AgentKind): AgentKind {
    if (explicitTarget) return explicitTarget;
    const trimmed = content.trim();
    if (/^@codex\b/i.test(trimmed)) return 'codex';
    if (/^@agy\b/i.test(trimmed)) return 'agy';
    return 'personal';
  }

  resolveCustomAgentTarget(
    content: string,
    explicitTarget?: AgentKind,
    explicitCustomAgentId?: string,
  ): CustomAgent | undefined {
    if (explicitCustomAgentId) {
      const found = this.repos.customAgents.getById(explicitCustomAgentId);
      if (!found || !found.enabled) {
        throw new Error(`Custom agent not found or disabled: ${explicitCustomAgentId}`);
      }
      return found;
    }
    if (explicitTarget && explicitTarget !== 'personal') {
      return undefined;
    }
    const match = /^@([a-z0-9][a-z0-9_-]{0,47})\b/i.exec(content.trim());
    if (!match) return undefined;
    const slug = match[1].toLowerCase();
    if (slug === 'personal' || slug === 'codex' || slug === 'agy') {
      return undefined;
    }
    const found = this.repos.customAgents.getBySlug(slug);
    return found?.enabled ? found : undefined;
  }

  verifyHookToken(taskId: string, token: string | undefined): boolean {
    if (!token) return false;
    const handle = this.runningTasks.get(taskId);
    if (!handle || handle.ctx.task.agent !== 'codex' || handle.ctx.signal.aborted) return false;
    const a = Buffer.from(handle.ctx.hookToken);
    const b = Buffer.from(token);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  getHookToken(taskId: string): string | undefined {
    return this.runningTasks.get(taskId)?.ctx.hookToken;
  }

  async handleCodexHook(taskId: string, eventName: string, payload: Record<string, unknown>) {
    const handle = this.runningTasks.get(taskId);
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
        const message = firstString(payload.last_assistant_message);
        if (message) {
          handle.lastMessage = message.slice(0, 20_000);
          this.repos.tasks.update(taskId, { summary: message.slice(0, 200) });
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

  getDraft(roomId: string): StreamingDraft | undefined {
    for (const handle of this.runningTasks.values()) {
      if (handle.ctx.task.roomId === roomId) return handle.draft;
    }
  }

  isRoomBusy(roomId: string): boolean {
    return this.activeRoomIds.has(roomId) || this.getDraft(roomId) !== undefined;
  }

  approveAllForRoom(roomId: string): ApprovalRequest[] {
    return this.approvals.approveAllForRoom(roomId);
  }

  dispatchMessage(
    roomId: string,
    input: SendMessageInput,
  ): { userMessage: ChatMessage; task: Task } {
    const room = this.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }

    const customAgent = this.resolveCustomAgentTarget(
      input.content,
      input.targetAgent,
      input.customAgentId,
    );
    const targetAgent = customAgent
      ? 'personal'
      : this.resolveTargetAgent(input.content, input.targetAgent);
    if (!room.workspacePath && targetAgent !== 'personal') {
      throw new Error(`Bind a local project workspace folder before using @${targetAgent}.`);
    }
    if (!room.participants.includes(targetAgent)) {
      throw new Error(`Agent "${targetAgent}" is not enabled in room "${room.title}"`);
    }

    if (this.isRoomBusy(roomId)) {
      throw new Error('This session already has an active task. Wait for it to finish or stop it first.');
    }
    const normalizedWorkspace = room.workspacePath ? path.resolve(room.workspacePath) : '';
    const taskId = crypto.randomUUID();
    if (normalizedWorkspace) {
      this.workspaceLocks.acquire(normalizedWorkspace, taskId);
    }
    this.activeRoomIds.add(roomId);

    let userMessage: ChatMessage;
    let task: Task;
    try {
      const autoTitle = (room.title === 'New session' || room.title === '新对话' || room.title === '新会话')
        && this.repos.messages.listByRoom(roomId, 1).length === 0;
      userMessage = this.repos.messages.create({
        roomId,
        senderType: 'user',
        senderName: '主人',
        targetAgent,
        content: input.content,
        artifactIds: input.inputArtifactIds,
      });
      if (autoTitle) {
        let rawTitle = input.content.trim().replace(/\s+/g, ' ');
        if (!rawTitle && input.inputArtifactIds.length > 0) {
          const firstArt = this.repos.artifacts.getById(input.inputArtifactIds[0]);
          rawTitle = firstArt ? `文件：${firstArt.title}` : '附件消息';
        }
        const title = Array.from(rawTitle || '新对话').slice(0, 28).join('');
        const updated = this.repos.rooms.update(roomId, { title });
        if (updated) this.bus.emit(roomId, { type: 'room_updated', room: updated });
      } else {
        this.repos.rooms.touch(roomId);
        this.bus.emit(roomId, { type: 'room_updated', room: this.repos.rooms.getById(roomId)! });
      }
      this.bus.emit(roomId, { type: 'message_created', message: userMessage });

      const existingSessionId = this.repos.tasks.getLatestExternalSessionId(roomId, targetAgent, normalizedWorkspace);
      const existingTasks = this.repos.tasks.listByRoom(roomId, 1);
      const nextRound = existingTasks.length > 0 ? existingTasks[0].round + 1 : 1;
      const taskPrompt = input.content.trim() || '请查看并分析我附加的文件。';

      task = this.repos.tasks.create({
        id: taskId,
        roomId,
        agent: targetAgent,
        customAgentId: customAgent?.id,
        workspacePath: normalizedWorkspace,
        prompt: taskPrompt,
        inputArtifactIds: input.inputArtifactIds,
        externalSessionId: existingSessionId,
        status: 'queued',
        round: nextRound,
        outputArtifactIds: [],
        startedAt: Date.now(),
      });

      this.bus.emit(roomId, { type: 'task_updated', task });
    } catch (error) {
      this.workspaceLocks.release(taskId);
      this.activeRoomIds.delete(roomId);
      throw error;
    }

    void this.executeTask(task, { triggerMessageId: userMessage.id, handoffDepth: 0 });

    return { userMessage, task };
  }

  rollbackMessage(roomId: string, messageId: string): { message: ChatMessage; removedIds: string[] } {
    const room = this.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }
    if (this.isRoomBusy(roomId)) {
      throw new Error('Stop the active task before modifying messages.');
    }

    const target = this.repos.messages.getById(messageId);
    if (!target || target.roomId !== roomId) {
      throw new Error(`Message not found: ${messageId}`);
    }
    if (target.senderType !== 'user') {
      throw new Error('Only user messages can be rolled back or edited.');
    }

    const deleted = this.repos.messages.deleteFromMessage(roomId, messageId);
    if (!deleted) {
      throw new Error(`Message not found: ${messageId}`);
    }
    this.repos.tasks.deleteFromRollback(roomId, target.createdAt, deleted.removedTaskIds);
    this.repos.rooms.touch(roomId);

    this.bus.emit(roomId, {
      type: 'messages_truncated',
      roomId,
      removedIds: deleted.removedIds,
    });
    const updatedRoom = this.repos.rooms.getById(roomId);
    if (updatedRoom) {
      this.bus.emit(roomId, { type: 'room_updated', room: updatedRoom });
    }

    return { message: deleted.target, removedIds: deleted.removedIds };
  }

  editAndResendMessage(
    roomId: string,
    messageId: string,
    input: EditMessageInput,
  ): { removedIds: string[]; userMessage: ChatMessage; task: Task } {
    const room = this.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }
    if (this.isRoomBusy(roomId)) {
      throw new Error('Stop the active task before modifying messages.');
    }

    const target = this.repos.messages.getById(messageId);
    if (!target || target.roomId !== roomId) {
      throw new Error(`Message not found: ${messageId}`);
    }
    if (target.senderType !== 'user') {
      throw new Error('Only user messages can be rolled back or edited.');
    }

    const trimmed = input.content.trim();
    if (trimmed.length === 0 && target.artifactIds.length === 0) {
      throw new Error('Message content or at least one attachment is required.');
    }

    const nextTargetAgent = input.targetAgent ?? target.targetAgent;
    const customAgent = this.resolveCustomAgentTarget(
      trimmed,
      nextTargetAgent,
      input.customAgentId,
    );
    const resolvedAgent = customAgent
      ? 'personal'
      : this.resolveTargetAgent(trimmed, nextTargetAgent);
    if (!room.workspacePath && resolvedAgent !== 'personal') {
      throw new Error(`Bind a local project workspace folder before using @${resolvedAgent}.`);
    }
    if (!room.participants.includes(resolvedAgent)) {
      throw new Error(`Agent "${resolvedAgent}" is not enabled in room "${room.title}"`);
    }

    const { removedIds } = this.rollbackMessage(roomId, messageId);
    const dispatched = this.dispatchMessage(roomId, {
      content: trimmed,
      targetAgent: customAgent ? 'personal' : nextTargetAgent,
      customAgentId: customAgent?.id,
      inputArtifactIds: target.artifactIds,
    });

    return { removedIds, ...dispatched };
  }

  async cancelTask(taskId: string): Promise<Task | undefined> {
    const handle = this.runningTasks.get(taskId);
    const task = this.repos.tasks.getById(taskId);
    if (!task || !handle) return task;

    handle.controller.abort();
    this.approvals.denyAllForTask(taskId);
    await this.adapters.get(task.agent).cancel(taskId);
    // Let the runner capture partial changes and release its workspace lock.
    await handle.run?.catch(() => {});

    const updated = this.repos.tasks.updateIfNonTerminal(taskId, {
      status: 'cancelled',
      finishedAt: Date.now(),
    });
    if (updated?.transitioned) {
      this.bus.emit(updated.task.roomId, { type: 'task_updated', task: updated.task });
    }
    return updated?.task;
  }

  private emitSystemFeedback(roomId: string, content: string, taskId?: string): void {
    const message = this.repos.messages.create({
      roomId,
      senderType: 'system',
      senderName: 'system',
      content,
      taskId,
      artifactIds: [],
    });
    this.bus.emit(roomId, { type: 'message_created', message });
  }

  private resolveHandoffContext(task: Task): ResolvedHandoffContext | undefined {
    const handoff = task.handoff;
    if (!handoff) return undefined;

    const rawSource = this.repos.messages.getById(handoff.sourceMessageId);
    const sourceMessage = rawSource && rawSource.roomId === task.roomId ? rawSource : undefined;

    const extraIds = handoff.contextMessageIds.filter((id) => id !== handoff.sourceMessageId);
    const contextMessages = this.repos.messages
      .listByIds(extraIds)
      .filter((msg) => msg.roomId === task.roomId && msg.senderType !== 'system');

    let overflowRef: ResolvedHandoffContext['overflowRef'];
    if (sourceMessage && sourceMessage.content.trim().length > MAX_HANDOFF_UPSTREAM_CHARS) {
      const fullText = sourceMessage.content.trim();
      const saved = this.artifacts.save({
        roomId: task.roomId,
        taskId: handoff.sourceTaskId,
        producer: handoff.sourceAgent,
        type: 'markdown_report',
        title: `Full handoff context from ${handoff.sourceAgent}`,
        summary: `Full upstream reply (${fullText.length} chars) preserved for handoff`,
        content: fullText,
      });
      overflowRef = {
        artifactId: saved.id,
        filePath: saved.filePath,
        apiPath: `/api/artifacts/${saved.id}/content`,
        totalChars: fullText.length,
        includedChars: MAX_HANDOFF_UPSTREAM_CHARS,
      };
    }

    return {
      handoff,
      sourceMessage,
      contextMessages,
      overflowRef,
    };
  }

  private async executeTask(
    task: Task,
    runOptions: { triggerMessageId?: string; handoffDepth?: number } = {},
  ): Promise<void> {
    const { id: taskId, workspacePath: normalizedWorkspace } = task;
    const handoffDepth = runOptions.handoffDepth ?? task.handoff?.depth ?? 0;
    const maxHandoffs = this.getMaxHandoffs();
    const controller = new AbortController();
    const { signal } = controller;
    const room = this.repos.rooms.getById(task.roomId);
    const defaultPersonaId = this.repos.settings.get('defaultPersonaId') ?? 'default-personal';
    const persona = room
      ? (this.repos.personas.getById(room.defaultPersonaId)
        ?? this.repos.personas.getById(defaultPersonaId)
        ?? this.repos.personas.list()[0])
      : undefined;
    const customAgent = task.customAgentId
      ? this.repos.customAgents.getById(task.customAgentId)
      : undefined;
    if (task.customAgentId && (!customAgent || !customAgent.enabled)) {
      throw new Error(`Custom agent not found or disabled: ${task.customAgentId}`);
    }
    const resolvedHandoff = this.resolveHandoffContext(task);
    const excludedHistoryIds = [
      ...(runOptions.triggerMessageId ? [runOptions.triggerMessageId] : []),
      ...(resolvedHandoff
        ? [resolvedHandoff.handoff.sourceMessageId, ...resolvedHandoff.handoff.contextMessageIds]
        : []),
    ];
    const history =
      task.agent === 'personal'
        ? this.repos.messages.listByRoom(task.roomId, 80)
        : collectIncrementalRoomHistory(this.repos.messages.listByRoom(task.roomId, 60), {
            agent: task.agent,
            hasExternalSession: Boolean(task.externalSessionId),
            excludeMessageIds: excludedHistoryIds,
          });
    const runnableParticipants = room
      ? room.participants.filter((agent) => agent === 'personal' || Boolean(normalizedWorkspace))
      : [];
    const collaboration = room
      ? {
          participants: runnableParticipants,
          remainingHops: Math.max(0, maxHandoffs - handoffDepth),
        }
      : undefined;
    const byId = new Map(this.repos.artifacts.listByIds(task.inputArtifactIds).map((a) => [a.id, a]));
    const inputArtifacts = task.inputArtifactIds.flatMap((id) => {
      const artifact = byId.get(id);
      return artifact?.roomId === task.roomId ? [artifact] : [];
    });

    const outputArtifactIds: string[] = [];
    let boundSession: string | undefined;
    let settled = false;
    let pendingHandoff: AgentHandoff | undefined;
    let blockedFeedback: string | undefined;

    const updateTaskStatus = (patch: Partial<Task>): void => {
      const updated = this.repos.tasks.update(taskId, patch);
      if (updated) {
        this.bus.emit(task.roomId, { type: 'task_updated', task: updated });
      }
    };

    const senderDisplayName =
      task.agent === 'personal'
        ? (customAgent?.name || persona?.name || 'Personal Agent')
        : task.agent;

    let ctx: AdapterRunContext | undefined;
    try {
      updateTaskStatus({ status: 'running' });

      const adapter = this.adapters.get(task.agent);
      ctx = {
        task,
        persona,
        customAgent,
        history,
        triggerMessageId: runOptions.triggerMessageId,
        handoff: resolvedHandoff,
        collaboration,
        inputArtifacts,
        artifacts: this.artifacts,
        hookToken: crypto.randomBytes(24).toString('hex'),
        callbackUrl: this.callbackUrl,
        signal,
        emit: (event) => {
          if (settled || (signal.aborted && event.type !== 'artifact_created')) return;
          if (event.type === 'session_bound') {
            if (event.externalSessionId === boundSession) return;
            boundSession = event.externalSessionId;
          }
          handle.draft = advanceDraft(handle.draft, event, Date.now());
          this.bus.emit(task.roomId, {
            type: 'agent_event',
            roomId: task.roomId,
            taskId,
            agent: task.agent,
            event,
          });

          if (event.type === 'session_bound') {
            updateTaskStatus({ externalSessionId: event.externalSessionId });
          } else if (event.type === 'status') {
            updateTaskStatus({ status: event.status });
          } else if (event.type === 'artifact_created') {
            outputArtifactIds.push(event.artifact.id);
          } else if (event.type === 'completed') {
            settled = true;
            const now = Date.now();
            const finalText = resolveCompletedText(handle.draft, event.finalText, handle.lastMessage);
            const { reasoning, reasoningDurationMs } = handle.draft;
            const toolCalls = handle.draft.toolCalls
              .filter((call) => call.status !== 'running')
              .map((call): NonNullable<ChatMessage['toolCalls']>[number] => ({
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                status: call.status === 'error' ? 'error' : 'completed',
                ...(call.inputSummary ? { inputSummary: call.inputSummary } : {}),
                ...(call.outputSummary !== undefined ? { outputSummary: call.outputSummary } : {}),
              }));
            const segments = finalizeDraftSegments(handle.draft, finalText, now);
            const assistantMsg = this.repos.messages.create({
              roomId: task.roomId,
              senderType: task.agent,
              senderName: senderDisplayName,
              content: finalText || (handle.draft.questions ? '' : '(completed with empty response)'),
              reasoning: reasoning || undefined,
              reasoningDurationMs: reasoning.length ? reasoningDurationMs : undefined,
              toolCalls: toolCalls.length ? toolCalls : undefined,
              segments,
              questions: handle.draft.questions,
              taskId,
              artifactIds: outputArtifactIds,
            });
            this.repos.rooms.touch(task.roomId);
            this.bus.emit(task.roomId, { type: 'message_created', message: assistantMsg });
            updateTaskStatus({
              status: 'completed',
              summary: finalText.slice(0, 200),
              outputArtifactIds,
              finishedAt: Date.now(),
            });
            if (!signal.aborted && !handle.draft.questions?.questions.length) {
              const directive = parseHandoffDirective(finalText);
              if (directive) {
                if (directive.targetAgent === task.agent) {
                  blockedFeedback = `Handoff skipped (${task.agent} -> @${directive.targetAgent}): an agent cannot hand off to itself.`;
                } else if (handoffDepth >= maxHandoffs) {
                  blockedFeedback = `Handoff stopped (${task.agent} -> @${directive.targetAgent}): reached maxHandoffs limit (${maxHandoffs}).`;
                } else if (!room?.participants.includes(directive.targetAgent)) {
                  blockedFeedback = `Handoff failed (${task.agent} -> @${directive.targetAgent}): agent "${directive.targetAgent}" is not enabled in this room.`;
                } else if (!this.adapters.has(directive.targetAgent)) {
                  blockedFeedback = `Handoff failed (${task.agent} -> @${directive.targetAgent}): adapter "${directive.targetAgent}" is unavailable.`;
                } else if (directive.targetAgent !== 'personal' && !normalizedWorkspace) {
                  blockedFeedback = `Handoff failed (${task.agent} -> @${directive.targetAgent}): bind a local workspace folder first.`;
                } else {
                  pendingHandoff = {
                    sourceTaskId: taskId,
                    sourceMessageId: assistantMsg.id,
                    sourceAgent: task.agent,
                    targetAgent: directive.targetAgent,
                    instruction: directive.prompt,
                    contextMessageIds: [assistantMsg.id],
                    artifactIds: [...outputArtifactIds],
                    depth: handoffDepth + 1,
                  };
                }
              }
            }
          } else if (event.type === 'failed') {
            settled = true;
            const errMsg = this.repos.messages.create({
              roomId: task.roomId,
              senderType: 'system',
              senderName: 'system',
              content: `Task failed (${task.agent}): ${event.error}`,
              taskId,
              artifactIds: outputArtifactIds,
            });
            this.bus.emit(task.roomId, { type: 'message_created', message: errMsg });
            updateTaskStatus({
              status: 'failed',
              error: event.error,
              outputArtifactIds,
              finishedAt: Date.now(),
            });
          }
        },
        requestApproval: async (req) => {
          if (signal.aborted || settled) return false;
          if (this.repos.rooms.getById(task.roomId)?.autoApprove) {
            this.approvals.autoApprove(req);
            return !signal.aborted && !settled;
          }
          handle.pendingApprovals++;
          const detail = (req.description
            ? `等待审批 ${req.toolName} · ${req.description}`
            : `等待审批 ${req.toolName}`
          ).slice(0, 120);
          ctx?.emit({ type: 'status', status: 'waiting_approval', detail });
          try {
            const approved = await this.approvals.request(req);
            return approved && !signal.aborted && !settled;
          } finally {
            handle.pendingApprovals--;
            if (!handle.pendingApprovals && !signal.aborted && !settled) {
              ctx?.emit({ type: 'status', status: 'running', detail: undefined });
            }
          }
        },
      };
      const handle: RunningTaskHandle = { ctx, controller, pendingApprovals: 0, draft: startDraft(task) };
      this.runningTasks.set(taskId, handle);
      const activeCtx = ctx;
      handle.run = (async () => {
        if (normalizedWorkspace) activeCtx.baseline = await this.artifacts.snapshotWorkspace(normalizedWorkspace);
        if (!signal.aborted) return adapter.run(activeCtx);
      })();
      await handle.run;
      if (!settled && !signal.aborted) ctx.emit({ type: 'completed', finalText: '' });
    } catch (error) {
      if (!signal.aborted) {
        const message = error instanceof Error ? error.message : String(error);
        const errMsg = this.repos.messages.create({
          roomId: task.roomId,
          senderType: 'system',
          senderName: 'system',
          content: `Task error (${task.agent}): ${message}`,
          taskId,
          artifactIds: outputArtifactIds,
        });
        this.bus.emit(task.roomId, { type: 'message_created', message: errMsg });
        updateTaskStatus({
          status: 'failed',
          error: message,
          outputArtifactIds,
          finishedAt: Date.now(),
        });
      }
    } finally {
      settled = true;
      this.approvals.denyAllForTask(taskId);
      ctx?.baseline?.cleanup();
      if (signal.aborted && outputArtifactIds.length) updateTaskStatus({ outputArtifactIds });
      this.workspaceLocks.release(taskId);
      this.runningTasks.delete(taskId);
      this.activeRoomIds.delete(task.roomId);
      if (blockedFeedback && !signal.aborted) {
        this.emitSystemFeedback(task.roomId, blockedFeedback, taskId);
      }
      if (pendingHandoff && !signal.aborted) {
        this.dispatchHandoffTask(task.roomId, pendingHandoff);
      }
    }
  }

  dispatchHandoffTask(roomId: string, handoff: AgentHandoff): Task | undefined {
    const dedupeKey = `${handoff.sourceTaskId}:${handoff.sourceMessageId}`;
    if (
      this.dispatchedHandoffs.has(dedupeKey)
      || this.repos.tasks.findByHandoffSource(handoff.sourceTaskId, handoff.sourceMessageId)
    ) {
      return undefined;
    }

    const nextTaskId = crypto.randomUUID();
    let lockAcquired = false;
    try {
      const room = this.repos.rooms.getById(roomId);
      if (!room) return undefined;

      if (handoff.sourceAgent === handoff.targetAgent) {
        this.emitSystemFeedback(
          roomId,
          `Handoff skipped (${handoff.sourceAgent} -> @${handoff.targetAgent}): an agent cannot hand off to itself.`,
          handoff.sourceTaskId,
        );
        return undefined;
      }

      if (!room.participants.includes(handoff.targetAgent)) {
        this.emitSystemFeedback(
          roomId,
          `Handoff failed (${handoff.sourceAgent} -> @${handoff.targetAgent}): agent "${handoff.targetAgent}" is not enabled in this room.`,
          handoff.sourceTaskId,
        );
        return undefined;
      }

      if (!this.adapters.has(handoff.targetAgent)) {
        this.emitSystemFeedback(
          roomId,
          `Handoff failed (${handoff.sourceAgent} -> @${handoff.targetAgent}): adapter "${handoff.targetAgent}" is unavailable.`,
          handoff.sourceTaskId,
        );
        return undefined;
      }

      if (this.isRoomBusy(roomId)) {
        this.emitSystemFeedback(
          roomId,
          `Handoff failed (${handoff.sourceAgent} -> @${handoff.targetAgent}): room already has an active task.`,
          handoff.sourceTaskId,
        );
        return undefined;
      }

      const sourceMsg = this.repos.messages.getById(handoff.sourceMessageId);
      if (sourceMsg && sourceMsg.roomId !== roomId) {
        this.emitSystemFeedback(
          roomId,
          `Handoff rejected (${handoff.sourceAgent} -> @${handoff.targetAgent}): cross-room message reference is not allowed.`,
          handoff.sourceTaskId,
        );
        return undefined;
      }

      const scopedContextIds = handoff.contextMessageIds.filter((id) => {
        const msg = this.repos.messages.getById(id);
        return msg ? msg.roomId === roomId : false;
      });
      if (scopedContextIds.length !== handoff.contextMessageIds.length) {
        this.emitSystemFeedback(
          roomId,
          `Handoff rejected (${handoff.sourceAgent} -> @${handoff.targetAgent}): cross-room context message reference is not allowed.`,
          handoff.sourceTaskId,
        );
        return undefined;
      }

      const byArtifactId = new Map(this.repos.artifacts.listByIds(handoff.artifactIds).map((a) => [a.id, a]));
      const scopedArtifactIds = handoff.artifactIds.filter((id) => byArtifactId.get(id)?.roomId === roomId);
      if (scopedArtifactIds.length !== handoff.artifactIds.length) {
        this.emitSystemFeedback(
          roomId,
          `Handoff rejected (${handoff.sourceAgent} -> @${handoff.targetAgent}): cross-room artifact reference is not allowed.`,
          handoff.sourceTaskId,
        );
        return undefined;
      }

      const normalizedWorkspace = room.workspacePath ? path.resolve(room.workspacePath) : '';
      if (handoff.targetAgent !== 'personal' && !normalizedWorkspace) {
        this.emitSystemFeedback(
          roomId,
          `Handoff failed (${handoff.sourceAgent} -> @${handoff.targetAgent}): bind a local workspace folder first.`,
          handoff.sourceTaskId,
        );
        return undefined;
      }

      if (normalizedWorkspace) {
        this.workspaceLocks.acquire(normalizedWorkspace, nextTaskId);
        lockAcquired = true;
      }
      this.activeRoomIds.add(roomId);

      const existingSessionId = this.repos.tasks.getLatestExternalSessionId(
        roomId,
        handoff.targetAgent,
        normalizedWorkspace,
      );
      const existingTasks = this.repos.tasks.listByRoom(roomId, 1);
      const nextRound = existingTasks.length > 0 ? existingTasks[0].round + 1 : 1;

      const scopedHandoff: AgentHandoff = {
        ...handoff,
        contextMessageIds: scopedContextIds,
        artifactIds: scopedArtifactIds,
      };

      const nextTask: Task = this.repos.tasks.create({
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
      });

      this.dispatchedHandoffs.add(dedupeKey);
      this.bus.emit(roomId, { type: 'task_updated', task: nextTask });
      void this.executeTask(nextTask, { handoffDepth: scopedHandoff.depth });
      return nextTask;
    } catch (error) {
      if (lockAcquired) this.workspaceLocks.release(nextTaskId);
      this.activeRoomIds.delete(roomId);
      const reason = error instanceof Error ? error.message : String(error);
      this.emitSystemFeedback(
        roomId,
        `Handoff failed (${handoff.sourceAgent} -> @${handoff.targetAgent}): ${reason}`,
        handoff.sourceTaskId,
      );
      return undefined;
    }
  }
}
