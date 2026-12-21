import crypto from 'node:crypto';
import path from 'node:path';
import type { AgentKind, AskBtwInput, BtwState, BtwTurn, ChatMessage } from '@l2y/shared';
import { emitBtwUpdated } from './btw-promote.js';
import {
  formatTaskError,
  getActiveTaskId,
  type BtwThreadEntry,
  type HubContext,
  type RunningTaskHandle,
} from './types.js';

export function listBtwThreadsOp(hub: HubContext, roomId: string): BtwState[] {
  const threads = hub.roomBtwThreads.get(roomId);
  if (!threads) return [];
  return [...threads.values()].map((entry) => entry.state);
}

export function getBtwStateOp(hub: HubContext, roomId: string, threadId?: string): BtwState | null {
  const threads = hub.roomBtwThreads.get(roomId);
  if (!threads || threads.size === 0) return null;
  if (threadId) {
    return threads.get(threadId)?.state ?? null;
  }
  let latest: BtwState | null = null;
  for (const entry of threads.values()) {
    latest = entry.state;
  }
  return latest;
}

function summarizeBtwTitle(raw: string): string {
  const collapsed = raw
    .replace(/^@(?:personal|codex|agy)\s+/i, '')
    .replace(/^\/btw\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return 'Side Question';
  return collapsed.length > 36 ? `${collapsed.slice(0, 36)}…` : collapsed;
}

function summarizeBtwAnchorExcerpt(raw: string): string {
  const collapsed = raw
    .replace(/^@[a-z0-9_-]+\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';
  return collapsed.length > 32 ? `${collapsed.slice(0, 32)}…` : collapsed;
}

function formatLiveTaskSnapshot(
  activeHandle: RunningTaskHandle | undefined,
  history: readonly ChatMessage[],
): string | undefined {
  const draft = activeHandle?.draft;
  if (!activeHandle || !draft) return undefined;

  const task = activeHandle.ctx.task;
  const flushedTaskMessages = history
    .filter((m) => m.taskId === task.id && m.content.trim().length > 0)
    .map((m) => m.content.trim());
  const steps = draft.steps ?? [];
  const toolCalls = draft.toolCalls ?? [];
  const content = draft.content.trim();
  const reasoning = draft.reasoning.trim();
  const statusDetail = draft.statusDetail?.trim();

  const hasStructuredExtras =
    flushedTaskMessages.length > 0
    || steps.length > 0
    || toolCalls.length > 0
    || Boolean(statusDetail)
    || Boolean(content && reasoning);

  if (!hasStructuredExtras) {
    return content || reasoning || undefined;
  }

  const elapsedSec = Math.max(1, Math.round((Date.now() - task.startedAt) / 1000));
  const sections: string[] = [
    `Active agent: @${task.agent} (status: ${draft.status}${statusDetail ? ` — ${statusDetail}` : ''}, elapsed: ${elapsedSec}s)`,
  ];

  if (steps.length > 0) {
    const doneCount = steps.filter((s) => s.status === 'done').length;
    const stepLines = steps.map((s) => `  - [${s.status}] ${s.title}`);
    sections.push(`Checklist progress (${doneCount}/${steps.length}):\n${stepLines.join('\n')}`);
  }

  if (toolCalls.length > 0) {
    const recentTools = toolCalls.slice(-8).map((tc) => {
      const summary = tc.outputSummary?.trim()
        ? ` -> ${tc.outputSummary.trim().slice(0, 180)}`
        : '';
      return `  - [${tc.status}] ${tc.toolName}${tc.inputSummary ? ` (${tc.inputSummary.slice(0, 100)})` : ''}${summary}`;
    });
    sections.push(`Recent tool activity (${toolCalls.length} total):\n${recentTools.join('\n')}`);
  }

  if (flushedTaskMessages.length > 0) {
    const recentCheckpoints = flushedTaskMessages.slice(-4).join('\n---\n').slice(-2800);
    sections.push(`Progress updates emitted so far in this active turn:\n${recentCheckpoints}`);
  }

  if (content) {
    sections.push(`Current streaming text:\n${content.slice(-1800)}`);
  }
  if (reasoning) {
    sections.push(`Current live reasoning:\n${reasoning.slice(-1800)}`);
  }

  return sections.join('\n\n');
}

export function askBtwOp(hub: HubContext, roomId: string, input: AskBtwInput): BtwState {
  const room = hub.repos.rooms.getById(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }
  const question = input.question.trim();
  if (!question) {
    throw new Error('Side question cannot be empty.');
  }

  const targetAgent: AgentKind = input.targetAgent ?? 'personal';
  const normalizedWorkspace = room.workspacePath ? path.resolve(room.workspacePath) : '';
  if (!normalizedWorkspace && targetAgent !== 'personal') {
    throw new Error(`Bind a local project workspace folder before using @${targetAgent}.`);
  }
  if (!room.participants.includes(targetAgent)) {
    throw new Error(`Agent "${targetAgent}" is not enabled in room "${room.title}"`);
  }

  const adapter = hub.adapters.get(targetAgent);
  if (typeof adapter.askSideQuestion !== 'function') {
    throw new Error(`Agent "${targetAgent}" does not support /btw side questions.`);
  }

  let roomThreads = hub.roomBtwThreads.get(roomId);
  if (!roomThreads) {
    roomThreads = new Map();
    hub.roomBtwThreads.set(roomId, roomThreads);
  }

  const activeTaskId = getActiveTaskId(hub, roomId);
  const activeHandle = activeTaskId ? hub.runningTasks.get(activeTaskId) : undefined;
  const history = hub.repos.messages.listByRoom(roomId, 40);

  let anchorUserMsg: ChatMessage | undefined;
  if (activeHandle?.ctx.triggerMessageId) {
    anchorUserMsg =
      history.find((m) => m.id === activeHandle.ctx.triggerMessageId)
      ?? hub.repos.messages.getById(activeHandle.ctx.triggerMessageId);
  }
  if (!anchorUserMsg) {
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].senderType === 'user') {
        anchorUserMsg = history[i];
        break;
      }
    }
  }
  const anchorExcerpt = anchorUserMsg
    ? summarizeBtwAnchorExcerpt(anchorUserMsg.content)
    : '';
  const anchorMeta =
    anchorUserMsg && anchorExcerpt
      ? {
          anchorMessageId: anchorUserMsg.id,
          anchorExcerpt,
          startedDuringTask: Boolean(activeHandle),
        }
      : {};

  const now = Date.now();
  const controller = new AbortController();
  const turnId = crypto.randomUUID();
  const existingEntry = input.threadId ? roomThreads.get(input.threadId) : undefined;

  let priorTurns: Array<{ agent: AgentKind; question: string; answer: string }> = [];
  let state: BtwState;

  if (existingEntry) {
    if (existingEntry.state.status === 'running') {
      existingEntry.controller?.abort();
    }
    const settledTurns = existingEntry.state.turns.map((t) =>
      t.status === 'running'
        ? { ...t, status: 'cancelled' as const, finishedAt: now }
        : t,
    );
    priorTurns = settledTurns
      .filter((t) => t.question.trim() && t.answer.trim())
      .map((t) => ({ agent: t.agent, question: t.question, answer: t.answer }));
    const turn: BtwTurn = {
      id: turnId,
      agent: targetAgent,
      question,
      answer: '',
      status: 'running',
      startedAt: now,
    };
    state = {
      ...existingEntry.state,
      agent: targetAgent,
      question,
      answer: '',
      reasoning: undefined,
      reasoningDurationMs: undefined,
      activeToolLabel: undefined,
      error: undefined,
      status: 'running',
      finishedAt: undefined,
      turns: [...settledTurns, turn],
    };
    existingEntry.state = state;
    existingEntry.controller = controller;
  } else {
    const threadId = input.threadId?.trim() || crypto.randomUUID();
    const turn: BtwTurn = {
      id: turnId,
      agent: targetAgent,
      question,
      answer: '',
      status: 'running',
      ...anchorMeta,
      startedAt: now,
    };
    state = {
      id: threadId,
      roomId,
      title: summarizeBtwTitle(question),
      agent: targetAgent,
      question,
      answer: '',
      status: 'running',
      ...anchorMeta,
      turns: [turn],
      startedAt: now,
    };
    const entry: BtwThreadEntry = { state, controller };
    roomThreads.set(threadId, entry);
  }

  emitBtwUpdated(hub, roomId, state.id);

  const activeBoundSession =
    activeHandle && activeHandle.ctx.task.agent === targetAgent
      ? (hub.repos.tasks.getById(activeHandle.ctx.task.id)?.externalSessionId
          ?? activeHandle.ctx.task.externalSessionId)
      : undefined;
  const externalSessionId =
    activeBoundSession
    ?? hub.repos.tasks.getLatestExternalSessionId(roomId, targetAgent, normalizedWorkspace);

  const liveDraftText = formatLiveTaskSnapshot(activeHandle, history);

  const defaultPersonaId = hub.repos.settings.get('defaultPersonaId') ?? 'default-personal';
  const persona =
    hub.repos.personas.getById(room.defaultPersonaId)
    ?? hub.repos.personas.getById(defaultPersonaId)
    ?? hub.repos.personas.list()[0];

  let reasoningStartedAt: number | undefined;
  let textStarted = false;

  const updateTurn = (
    current: BtwThreadEntry,
    patch: Partial<BtwTurn>,
  ): void => {
    const turns = current.state.turns.map((t) =>
      t.id === turnId ? { ...t, ...patch } : t,
    );
    const updatedTurn = turns.find((t) => t.id === turnId);
    current.state = {
      ...current.state,
      ...(updatedTurn
        ? {
            answer: updatedTurn.answer,
            reasoning: updatedTurn.reasoning,
            reasoningDurationMs: updatedTurn.reasoningDurationMs,
            activeToolLabel: updatedTurn.activeToolLabel,
            status: updatedTurn.status,
            error: updatedTurn.error,
            finishedAt: updatedTurn.finishedAt,
          }
        : {}),
      turns,
    };
  };

  void adapter
    .askSideQuestion({
      roomId,
      workspacePath: normalizedWorkspace,
      question,
      externalSessionId,
      persona,
      history,
      ...(priorTurns.length > 0 ? { priorTurns } : {}),
      liveDraftText,
      signal: controller.signal,
      onReasoningDelta: (delta) => {
        const current = hub.roomBtwThreads.get(roomId)?.get(state.id);
        if (!current || controller.signal.aborted) return;
        const activeTurn = current.state.turns.find((t) => t.id === turnId);
        if (!activeTurn || activeTurn.status !== 'running') return;
        const ts = Date.now();
        reasoningStartedAt ??= ts;
        const nextReasoning = (activeTurn.reasoning ?? '') + delta;
        const nextDuration = !textStarted
          ? Math.max(100, ts - reasoningStartedAt)
          : activeTurn.reasoningDurationMs;
        updateTurn(current, {
          reasoning: nextReasoning,
          ...(nextDuration !== undefined ? { reasoningDurationMs: nextDuration } : {}),
        });
        emitBtwUpdated(hub, roomId, state.id);
      },
      onToolActivity: (label) => {
        const current = hub.roomBtwThreads.get(roomId)?.get(state.id);
        if (!current || controller.signal.aborted) return;
        const activeTurn = current.state.turns.find((t) => t.id === turnId);
        if (!activeTurn || activeTurn.status !== 'running') return;
        if (activeTurn.activeToolLabel === label) return;
        updateTurn(current, { activeToolLabel: label });
        emitBtwUpdated(hub, roomId, state.id);
      },
      onDelta: (delta) => {
        const current = hub.roomBtwThreads.get(roomId)?.get(state.id);
        if (!current || controller.signal.aborted) return;
        const activeTurn = current.state.turns.find((t) => t.id === turnId);
        if (!activeTurn || activeTurn.status !== 'running') return;
        let frozenDuration = activeTurn.reasoningDurationMs;
        if (!textStarted) {
          textStarted = true;
          if (reasoningStartedAt !== undefined) {
            frozenDuration = Math.max(100, Date.now() - reasoningStartedAt);
          }
        }
        updateTurn(current, {
          answer: activeTurn.answer + delta,
          ...(frozenDuration !== undefined ? { reasoningDurationMs: frozenDuration } : {}),
        });
        emitBtwUpdated(hub, roomId, state.id);
      },
    })
    .then((finalText) => {
      const current = hub.roomBtwThreads.get(roomId)?.get(state.id);
      if (!current) return;
      const activeTurn = current.state.turns.find((t) => t.id === turnId);
      if (!activeTurn) return;
      if (current.controller === controller) {
        current.controller = undefined;
      }
      const finishedAt = Date.now();
      const finalDuration =
        !textStarted && reasoningStartedAt !== undefined
          ? Math.max(100, finishedAt - reasoningStartedAt)
          : activeTurn.reasoningDurationMs;
      if (controller.signal.aborted) {
        if (activeTurn.status === 'running') {
          updateTurn(current, {
            status: 'cancelled',
            activeToolLabel: undefined,
            finishedAt,
            ...(finalDuration !== undefined ? { reasoningDurationMs: finalDuration } : {}),
          });
          emitBtwUpdated(hub, roomId, state.id);
        }
        return;
      }
      updateTurn(current, {
        answer: finalText || activeTurn.answer,
        status: 'completed',
        activeToolLabel: undefined,
        finishedAt,
        ...(finalDuration !== undefined ? { reasoningDurationMs: finalDuration } : {}),
      });
      emitBtwUpdated(hub, roomId, state.id);
    })
    .catch((error) => {
      const current = hub.roomBtwThreads.get(roomId)?.get(state.id);
      if (!current) return;
      const activeTurn = current.state.turns.find((t) => t.id === turnId);
      if (!activeTurn) return;
      if (current.controller === controller) {
        current.controller = undefined;
      }
      const finishedAt = Date.now();
      const finalDuration =
        !textStarted && reasoningStartedAt !== undefined
          ? Math.max(100, finishedAt - reasoningStartedAt)
          : activeTurn.reasoningDurationMs;
      if (controller.signal.aborted) {
        if (activeTurn.status === 'running') {
          updateTurn(current, {
            status: 'cancelled',
            activeToolLabel: undefined,
            finishedAt,
            ...(finalDuration !== undefined ? { reasoningDurationMs: finalDuration } : {}),
          });
          emitBtwUpdated(hub, roomId, state.id);
        }
        return;
      }
      updateTurn(current, {
        status: 'failed',
        activeToolLabel: undefined,
        error: formatTaskError(error),
        finishedAt,
        ...(finalDuration !== undefined ? { reasoningDurationMs: finalDuration } : {}),
      });
      emitBtwUpdated(hub, roomId, state.id);
    });

  return state;
}
