import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  advanceDraft,
  finalizeDraftSegments,
  finalizePartialDraft,
  planTranslationKey,
  reasoningTranslationKey,
  resolveCompletedText,
  splitDraftAtSteer,
  startDraft,
  stripCodexDirectives,
  titleTranslationKey,
  truncateToolOutput,
} from '@l2y/shared';
import type {
  AgentHandoff,
  AgentKind,
  ApprovalRequest,
  Artifact,
  AskBtwInput,
  BtwState,
  BtwTurn,
  CustomAgent,
  MessageSegment,
  Persona,
  QueuedMessage,
  Room,
  StreamingDraft,
  ChatMessage,
  EditMessageInput,
  SendMessageInput,
  Task,
  TranslateDraftInput,
  TranslateMessageInput,
  UpdateQueuedMessageInput,
} from '@l2y/shared';
import { extractSlashSkillInvocation } from '../skills/loader.js';
import { resolvePersonalCapabilities } from './personal-capabilities.js';
import { firstString, object } from '../adapters/process.js';
import {
  collectIncrementalRoomHistory,
  formatHistorySenderLabel,
  MAX_HANDOFF_UPSTREAM_CHARS,
  MAX_HISTORY_MESSAGE_CHARS,
  parseHandoffDirective,
} from '../adapters/prompt-builder.js';
import type {
  AdapterRegistry,
  AdapterRunContext,
  HandoffContentReference,
  ResolvedHandoffContext,
} from '../adapters/types.js';
import { hydrateLegacyPlanExitMessages, type Repositories } from '../db/repos.js';
import type { ApprovalGate } from './approvals.js';
import type { ArtifactStore } from './artifacts.js';
import { Continuations, SteerReceipts } from './collab/continuations.js';
import {
  buildHandoffEvidence,
  evaluateHandoffBrake,
  type HandoffBrakeDecision,
} from './collab/handoff-guard.js';
import type { RoomEventBus } from './events.js';
import { resolveMaxHandoffs } from './provider-settings.js';
import { extractSafetyTarget, type SafetyGuardService } from './safety-engine.js';
import { TaskTelemetryTracker } from './task-telemetry.js';
import { shouldSkipAutoTranslation, type UtilityAiService } from './utility-ai.js';

export type SendQueuedNowResult =
  | { mode: 'steered'; userMessage: ChatMessage; task: Task }
  | { mode: 'dispatched'; userMessage: ChatMessage; task: Task }
  | { mode: 'interrupted_and_dispatched'; userMessage: ChatMessage; task: Task };

function assertWorkspaceDirectory(workspacePath: string): void {
  const trimmed = workspacePath.trim();
  if (!trimmed) {
    throw new Error('Workspace path cannot be empty.');
  }
  const resolved = path.resolve(trimmed);
  let canonical: string;
  try {
    canonical = fs.realpathSync(resolved);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Workspace path does not exist or cannot be resolved: ${resolved} (${detail})`);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(canonical);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Workspace path cannot be inspected: ${resolved} (${detail})`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${resolved}`);
  }
}

const MAX_TASK_ERROR_CHARS = 1000;

/** Format an Error with its HTTP statusCode and nested cause chain without exposing headers or secrets. */
export function formatTaskError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);

  const base = error.message.trim() || error.name || 'Unknown error';
  const rawStatus = (error as Error & { statusCode?: unknown }).statusCode;
  const statusCode = typeof rawStatus === 'number' ? rawStatus : undefined;

  const causeParts: string[] = [];
  const seen = new Set<unknown>([error]);
  let current: unknown = error.cause;
  let depth = 0;

  while (current !== undefined && current !== null && depth < 5) {
    if (seen.has(current)) break;
    seen.add(current);
    depth++;

    let code = '';
    let msg = '';
    let nextCause: unknown;

    if (current instanceof Error) {
      const rawCode = (current as { code?: unknown }).code;
      code = typeof rawCode === 'string' || typeof rawCode === 'number' ? String(rawCode).trim() : '';
      msg = current.message.trim();
      nextCause = current.cause;
    } else if (typeof current === 'object' && !Array.isArray(current)) {
      const rec = current as Record<string, unknown>;
      code =
        typeof rec.code === 'string' || typeof rec.code === 'number'
          ? String(rec.code).trim()
          : '';
      msg = typeof rec.message === 'string' ? rec.message.trim() : '';
      nextCause = rec.cause;
    } else {
      msg = String(current).trim();
    }

    const fragment =
      code && msg ? (msg.includes(code) ? msg : `${code}: ${msg}`) : msg || code;
    if (
      fragment
      && !base.includes(fragment)
      && !causeParts.some((existing) => existing === fragment || existing.includes(fragment))
    ) {
      causeParts.push(fragment);
    }

    current = nextCause;
  }

  let formatted = base;
  const includeStatus = typeof statusCode === 'number' && !base.includes(String(statusCode));
  if (causeParts.length > 0) {
    const statusPrefix = includeStatus ? `HTTP ${statusCode}: ` : '';
    formatted = `${base} (${statusPrefix}${causeParts.join('; ')})`;
  } else if (includeStatus && statusCode >= 400) {
    formatted = `${base} (HTTP ${statusCode})`;
  }

  return formatted.length > MAX_TASK_ERROR_CHARS
    ? `${formatted.slice(0, MAX_TASK_ERROR_CHARS - 1)}…`
    : formatted;
}

interface RunningTaskHandle {
  ctx: AdapterRunContext;
  draft: StreamingDraft;
  senderDisplayName: string;
  controller: AbortController;
  done: Promise<void>;
  lastMessage?: string;
  pendingApprovals: number;
  receipts: SteerReceipts;
  closing?: boolean;
  pendingOutputArtifactIds: string[];
  allOutputArtifactIds: string[];
  hasFlushedCheckpoint: boolean;
  flushedRawParts: string[];
  createdMessageIds: string[];
}

function isHousekeepingSlashPrompt(prompt: string): boolean {
  const stripped = prompt
    .trim()
    .replace(/^@(?:codex|agy|personal)(?:\s+|[：:]\s*|[,，]\s*)/i, '')
    .trim();
  return /^\/(?:status|diff|compact|clear|help|model|models|cost|usage|context)(?:\s|$)/i.test(stripped);
}

function extractDraftSafetyContext(draft: StreamingDraft): {
  currentPlan?: string;
  recentToolCalls: string[];
  recentAgentContext?: string;
} {
  let currentPlan: string | undefined;
  let lastText: string | undefined;
  let lastReasoning: string | undefined;

  const segments = draft.segments ?? [];
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    if (!currentPlan && seg.type === 'plan_exit' && seg.plan.trim()) {
      currentPlan = seg.plan.trim();
    } else if (!lastText && seg.type === 'text' && seg.content.trim()) {
      lastText = seg.content.trim();
    } else if (!lastReasoning && seg.type === 'reasoning' && seg.content.trim()) {
      lastReasoning = seg.content.trim();
    }
    if (currentPlan && lastText && lastReasoning) break;
  }

  const recentToolCalls = draft.toolCalls.slice(-6).map((tc) => {
    const summary = tc.inputSummary ? `: ${tc.inputSummary.slice(0, 120)}` : '';
    return `[${tc.status}] ${tc.toolName}${summary}`;
  });

  const contextParts: string[] = [];
  if (draft.steps?.length) {
    const stepText = draft.steps
      .map((s) => `- [${s.status}] ${s.title}`)
      .join('\n')
      .slice(0, 400);
    contextParts.push(`当前步骤：\n${stepText}`);
  }

  const textBody = lastText ?? (draft.content.trim() || undefined);
  const reasoningBody = lastReasoning ?? (draft.reasoning.trim() || undefined);
  const tailPieces: string[] = [];
  if (reasoningBody) tailPieces.push(`思考：${reasoningBody.slice(-300)}`);
  if (textBody) tailPieces.push(`输出：${textBody.slice(-350)}`);
  if (tailPieces.length > 0) {
    contextParts.push(tailPieces.join('\n'));
  }

  return {
    ...(currentPlan ? { currentPlan } : {}),
    recentToolCalls,
    ...(contextParts.length > 0 ? { recentAgentContext: contextParts.join('\n\n') } : {}),
  };
}

interface PendingExternalWake {
  shareId: string;
  guestId: string;
  messageId: string;
  targetAgent: AgentKind;
  customAgentId?: string;
  inputArtifactIds: string[];
  prompt: string;
}

export class RoomHub {
  private readonly runningTasks = new Map<string, RunningTaskHandle>();
  private readonly roomBtwThreads = new Map<
    string,
    Map<string, { state: BtwState; controller?: AbortController }>
  >();
  private readonly activeRoomIds = new Set<string>();
  private readonly dispatchedHandoffs = new Set<string>();
  private readonly suppressAutoDrainRooms = new Set<string>();
  private readonly sendNowInFlightRooms = new Set<string>();
  private readonly autoTitleInFlightRooms = new Set<string>();
  private readonly pendingExternalWakes = new Map<string, PendingExternalWake[]>();

  constructor(
    private readonly repos: Repositories,
    private readonly bus: RoomEventBus,
    private readonly approvals: ApprovalGate,
    private readonly artifacts: ArtifactStore,
    private readonly adapters: AdapterRegistry,
    private readonly callbackUrl = 'http://127.0.0.1:4321/internal/hooks/codex',
    private readonly maxHandoffsOverride?: number,
    private readonly utilityAi?: UtilityAiService,
    private readonly safetyGuard?: SafetyGuardService,
    private readonly dataDir?: string,
  ) {
    this.continuations = new Continuations(repos);
  }

  private resolveRoomPersona(room: Room): Persona | undefined {
    const defaultPersonaId = this.repos.settings.get('defaultPersonaId') ?? 'default-personal';
    return (
      this.repos.personas.getById(room.defaultPersonaId)
      ?? this.repos.personas.getById(defaultPersonaId)
      ?? this.repos.personas.list()[0]
    );
  }

  private resolvePluginSkillRefsForPrompt(
    room: Room,
    content: string,
    customAgent: CustomAgent | undefined,
  ): string[] {
    const persona = this.resolveRoomPersona(room);
    const capabilities = resolvePersonalCapabilities({
      workspacePath: room.workspacePath || undefined,
      persona,
      customAgent,
      repos: this.repos,
      dataDir: this.dataDir,
    });
    const match = extractSlashSkillInvocation(content, capabilities.skills);
    if (match && match.skill.source === 'plugin') {
      return [match.skill.id];
    }
    return [];
  }

  private readonly continuations: Continuations;

  private getMaxHandoffs(): number {
    return this.maxHandoffsOverride ?? resolveMaxHandoffs(this.repos.settings);
  }

  private getRecentUserTurns(roomId: string): string[] {
    return this.repos.messages
      .listByRoom(roomId)
      .filter((msg) => msg.senderType === 'user' && msg.content.trim())
      .slice(-4)
      .map((msg) => msg.content.trim().slice(0, 240));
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
    room?: Room,
  ): CustomAgent | undefined {
    const capabilities = resolvePersonalCapabilities({
      workspacePath: room?.workspacePath || undefined,
      persona: room ? this.resolveRoomPersona(room) : undefined,
      repos: this.repos,
      dataDir: this.dataDir,
    });

    if (explicitCustomAgentId) {
      const found = capabilities.customAgents.find((a) => a.id === explicitCustomAgentId);
      if (!found) {
        throw new Error(
          `Custom agent not found, disabled, or not authorized for this workspace/persona: ${explicitCustomAgentId}`,
        );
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
    const found = capabilities.customAgents.find((a) => a.slug.toLowerCase() === slug);
    if (found) return found;
    const conflict = capabilities.conflicts.find(
      (c) => c.kind === 'agent' && c.slug.toLowerCase() === slug,
    );
    if (conflict) {
      throw new Error(
        `插件智能体 "@${slug}" 因与本地智能体冲突已暂停（${conflict.conflictingLabel}），请在「设置 → 插件」中解决冲突。`,
      );
    }
    return undefined;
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
        const message = stripCodexDirectives(firstString(payload.last_assistant_message));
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

  listBtwThreads(roomId: string): BtwState[] {
    const threads = this.roomBtwThreads.get(roomId);
    if (!threads) return [];
    return [...threads.values()].map((entry) => entry.state);
  }

  getBtwState(roomId: string, threadId?: string): BtwState | null {
    const threads = this.roomBtwThreads.get(roomId);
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

  private emitBtwUpdated(roomId: string, threadId?: string): void {
    const btwThreads = this.listBtwThreads(roomId);
    const btw =
      (threadId ? btwThreads.find((t) => t.id === threadId) : undefined)
      ?? btwThreads.at(-1)
      ?? null;
    this.bus.emit(roomId, {
      type: 'btw_updated',
      roomId,
      btw,
      btwThreads,
      ...(threadId ? { threadId } : {}),
    });
  }

  private static summarizeBtwTitle(raw: string): string {
    const collapsed = raw
      .replace(/^@(?:personal|codex|agy)\s+/i, '')
      .replace(/^\/btw\s+/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!collapsed) return 'Side Question';
    return collapsed.length > 36 ? `${collapsed.slice(0, 36)}…` : collapsed;
  }

  private static summarizeBtwAnchorExcerpt(raw: string): string {
    const collapsed = raw
      .replace(/^@[a-z0-9_-]+\s+/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!collapsed) return '';
    return collapsed.length > 32 ? `${collapsed.slice(0, 32)}…` : collapsed;
  }

  private static formatLiveTaskSnapshot(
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

  cancelBtw(roomId: string, threadId?: string): BtwState | null {
    const threads = this.roomBtwThreads.get(roomId);
    if (!threads || threads.size === 0) return null;
    let entry: { state: BtwState; controller?: AbortController } | undefined;
    if (threadId) {
      entry = threads.get(threadId);
    } else {
      const all = [...threads.values()];
      entry = [...all].reverse().find((item) => item.state.status === 'running') ?? all.at(-1);
    }
    if (!entry) return null;
    if (entry.state.status === 'running') {
      entry.controller?.abort();
      entry.controller = undefined;
      const now = Date.now();
      const turns = entry.state.turns.map((turn, idx, arr) =>
        idx === arr.length - 1 && turn.status === 'running'
          ? { ...turn, status: 'cancelled' as const, activeToolLabel: undefined, finishedAt: now }
          : turn,
      );
      entry.state = {
        ...entry.state,
        status: 'cancelled',
        activeToolLabel: undefined,
        finishedAt: now,
        turns,
      };
      this.emitBtwUpdated(roomId, entry.state.id);
    }
    return entry.state;
  }

  dismissBtw(roomId: string, threadId?: string): void {
    const threads = this.roomBtwThreads.get(roomId);
    if (threads) {
      if (threadId) {
        const entry = threads.get(threadId);
        if (entry) {
          entry.controller?.abort();
          threads.delete(threadId);
        }
        if (threads.size === 0) {
          this.roomBtwThreads.delete(roomId);
        }
        this.emitBtwUpdated(roomId, threadId);
        return;
      }
      for (const entry of threads.values()) {
        entry.controller?.abort();
      }
      this.roomBtwThreads.delete(roomId);
    }
    this.bus.emit(roomId, {
      type: 'btw_updated',
      roomId,
      btw: null,
      btwThreads: [],
    });
  }

  promoteBtw(roomId: string, threadId: string): Room {
    const room = this.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }
    const threads = this.roomBtwThreads.get(roomId);
    const entry = threads?.get(threadId);
    if (!entry) {
      throw new Error(`Side question not found: ${threadId}`);
    }
    if (entry.state.status === 'running') {
      throw new Error('Cannot promote while side question is running.');
    }

    const defaultPersonaId = this.repos.settings.get('defaultPersonaId') ?? 'default-personal';
    let initializingRoomId: string | undefined;
    let newRoom: Room;
    try {
      newRoom = this.repos.rooms.create(
        {
          title: entry.state.title || 'Side Question',
          workspacePath: room.workspacePath,
          defaultPersonaId: room.defaultPersonaId,
          participants: room.participants,
          approvalMode: room.approvalMode,
        },
        defaultPersonaId,
        room.approvalMode,
        (id) => {
          initializingRoomId = id;
          this.copyBtwHistory(room, id, entry.state);
        },
      );
    } catch (error) {
      // SQLite rolls back the room and messages, but not the copied files.
      if (initializingRoomId) this.artifacts.discardNewRoomFiles(initializingRoomId);
      throw error;
    }
    this.dismissBtw(roomId, threadId);
    return newRoom;
  }

  private copyBtwHistory(room: Room, newRoomId: string, state: BtwState): void {
    const roomId = room.id;
    const persona = this.resolveRoomPersona(room);
    const allRoomMessages = this.repos.messages.listByRoom(roomId, 500);
    let cutoffIdx = -1;
    if (state.anchorMessageId) {
      const anchorIdx = allRoomMessages.findIndex((m) => m.id === state.anchorMessageId);
      if (anchorIdx >= 0) {
        cutoffIdx = anchorIdx;
        // Include completed replies belonging to the anchored turn that existed before the side question started
        for (let i = anchorIdx + 1; i < allRoomMessages.length; i++) {
          const m = allRoomMessages[i];
          if (m.senderType === 'user' || m.senderType === 'external') break;
          if (m.createdAt <= state.startedAt) {
            cutoffIdx = i;
          }
        }
      }
    }
    if (cutoffIdx < 0) {
      for (let i = 0; i < allRoomMessages.length; i++) {
        if (allRoomMessages[i].createdAt <= state.startedAt) {
          cutoffIdx = i;
        }
      }
    }

    const contextMessages = cutoffIdx >= 0 ? allRoomMessages.slice(0, cutoffIdx + 1) : [];
    const copiedIds = this.artifacts.copyForNewRoom(
      roomId,
      newRoomId,
      contextMessages.flatMap((msg) => msg.artifactIds),
    );
    for (const msg of contextMessages) {
      this.repos.messages.create({
        roomId: newRoomId,
        senderType: msg.senderType,
        senderName: msg.senderName,
        targetAgent: msg.targetAgent,
        content: msg.content,
        reasoning: msg.reasoning,
        ...(msg.reasoningTranslated ? { reasoningTranslated: msg.reasoningTranslated } : {}),
        reasoningDurationMs: msg.reasoningDurationMs,
        toolCalls: msg.toolCalls,
        segments: msg.segments,
        questions: msg.questions,
        artifactIds: msg.artifactIds.map((id) => copiedIds.get(id)!),
        createdAt: msg.createdAt,
      });
    }

    for (const turn of state.turns) {
      this.repos.messages.create({
        roomId: newRoomId,
        senderType: 'user',
        senderName: '主人',
        targetAgent: turn.agent,
        content: turn.question,
        artifactIds: [],
        createdAt: turn.startedAt,
      });
      const answerBody = turn.answer.trim() || (turn.error ? `回答失败：${turn.error}` : '');
      if (answerBody || turn.reasoning?.trim()) {
        const senderName =
          turn.agent === 'personal' ? (persona?.name || 'Personal Agent') : turn.agent;
        const segments: MessageSegment[] = [];
        if (turn.reasoning?.trim()) {
          segments.push({
            type: 'reasoning',
            content: turn.reasoning,
            durationMs: turn.reasoningDurationMs ?? 0,
          });
        }
        if (answerBody) {
          segments.push({ type: 'text', content: answerBody });
        }
        this.repos.messages.create({
          roomId: newRoomId,
          senderType: turn.agent,
          senderName,
          content: answerBody,
          reasoning: turn.reasoning,
          reasoningDurationMs: turn.reasoningDurationMs,
          ...(segments.length > 0 ? { segments } : {}),
          artifactIds: [],
          createdAt: turn.finishedAt ?? Date.now(),
        });
      }
    }
  }

  askBtw(roomId: string, input: AskBtwInput): BtwState {
    const room = this.repos.rooms.getById(roomId);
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

    const adapter = this.adapters.get(targetAgent);
    if (typeof adapter.askSideQuestion !== 'function') {
      throw new Error(`Agent "${targetAgent}" does not support /btw side questions.`);
    }

    let roomThreads = this.roomBtwThreads.get(roomId);
    if (!roomThreads) {
      roomThreads = new Map();
      this.roomBtwThreads.set(roomId, roomThreads);
    }

    const activeTaskId = this.getActiveTaskId(roomId);
    const activeHandle = activeTaskId ? this.runningTasks.get(activeTaskId) : undefined;
    const history = this.repos.messages.listByRoom(roomId, 40);

    let anchorUserMsg: ChatMessage | undefined;
    if (activeHandle?.ctx.triggerMessageId) {
      anchorUserMsg =
        history.find((m) => m.id === activeHandle.ctx.triggerMessageId)
        ?? this.repos.messages.getById(activeHandle.ctx.triggerMessageId);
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
      ? RoomHub.summarizeBtwAnchorExcerpt(anchorUserMsg.content)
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
    let entry: { state: BtwState; controller?: AbortController };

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
      entry = existingEntry;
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
        title: RoomHub.summarizeBtwTitle(question),
        agent: targetAgent,
        question,
        answer: '',
        status: 'running',
        ...anchorMeta,
        turns: [turn],
        startedAt: now,
      };
      entry = { state, controller };
      roomThreads.set(threadId, entry);
    }

    this.emitBtwUpdated(roomId, state.id);

    const activeBoundSession =
      activeHandle && activeHandle.ctx.task.agent === targetAgent
        ? (this.repos.tasks.getById(activeHandle.ctx.task.id)?.externalSessionId
            ?? activeHandle.ctx.task.externalSessionId)
        : undefined;
    const externalSessionId =
      activeBoundSession
      ?? this.repos.tasks.getLatestExternalSessionId(roomId, targetAgent, normalizedWorkspace);

    const liveDraftText = RoomHub.formatLiveTaskSnapshot(activeHandle, history);

    const defaultPersonaId = this.repos.settings.get('defaultPersonaId') ?? 'default-personal';
    const persona =
      this.repos.personas.getById(room.defaultPersonaId)
      ?? this.repos.personas.getById(defaultPersonaId)
      ?? this.repos.personas.list()[0];

    let reasoningStartedAt: number | undefined;
    let textStarted = false;

    const updateTurn = (
      current: { state: BtwState; controller?: AbortController },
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
          const current = this.roomBtwThreads.get(roomId)?.get(state.id);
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
          this.emitBtwUpdated(roomId, state.id);
        },
        onToolActivity: (label) => {
          const current = this.roomBtwThreads.get(roomId)?.get(state.id);
          if (!current || controller.signal.aborted) return;
          const activeTurn = current.state.turns.find((t) => t.id === turnId);
          if (!activeTurn || activeTurn.status !== 'running') return;
          if (activeTurn.activeToolLabel === label) return;
          updateTurn(current, { activeToolLabel: label });
          this.emitBtwUpdated(roomId, state.id);
        },
        onDelta: (delta) => {
          const current = this.roomBtwThreads.get(roomId)?.get(state.id);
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
          this.emitBtwUpdated(roomId, state.id);
        },
      })
      .then((finalText) => {
        const current = this.roomBtwThreads.get(roomId)?.get(state.id);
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
            this.emitBtwUpdated(roomId, state.id);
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
        this.emitBtwUpdated(roomId, state.id);
      })
      .catch((error) => {
        const current = this.roomBtwThreads.get(roomId)?.get(state.id);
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
            this.emitBtwUpdated(roomId, state.id);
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
        this.emitBtwUpdated(roomId, state.id);
      });

    return state;
  }

  private getActiveTaskId(roomId: string): string | undefined {
    for (const [taskId, handle] of this.runningTasks.entries()) {
      if (handle.ctx.task.roomId === roomId) return taskId;
    }
    return undefined;
  }

  private emitQueueUpdated(roomId: string): QueuedMessage[] {
    const queuedMessages = this.repos.queuedMessages.listByRoom(roomId);
    this.bus.emit(roomId, {
      type: 'queue_updated',
      roomId,
      queuedMessages,
    });
    return queuedMessages;
  }

  private resolveAndValidateTarget(
    room: Room,
    content: string,
    targetAgent?: AgentKind,
    customAgentId?: string,
  ): { targetAgent: AgentKind; customAgent?: CustomAgent } {
    const customAgent = this.resolveCustomAgentTarget(content, targetAgent, customAgentId, room);
    const resolved = customAgent ? 'personal' : this.resolveTargetAgent(content, targetAgent);
    if (!room.workspacePath && resolved !== 'personal') {
      throw new Error(`Bind a local project workspace folder before using @${resolved}.`);
    }
    if (!room.participants.includes(resolved)) {
      throw new Error(`Agent "${resolved}" is not enabled in room "${room.title}"`);
    }
    return { targetAgent: resolved, customAgent };
  }

  hasActiveTasks(): boolean {
    return (
      this.activeRoomIds.size > 0
      || this.runningTasks.size > 0
      || [...this.roomBtwThreads.values()].some((threads) =>
        [...threads.values()].some(({ state }) => state.status === 'running'),
      )
    );
  }

  isRoomBusy(roomId: string): boolean {
    return (
      this.activeRoomIds.has(roomId)
      || this.getDraft(roomId) !== undefined
    );
  }

  approveAllForRoom(roomId: string): ApprovalRequest[] {
    return this.approvals.approveAllForRoom(roomId);
  }

  listQueuedMessages(roomId: string): QueuedMessage[] {
    const room = this.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }
    return this.repos.queuedMessages.listByRoom(roomId);
  }

  enqueueMessage(
    roomId: string,
    input: SendMessageInput,
  ):
    | { queued: true; queuedMessage: QueuedMessage }
    | { queued: false; userMessage: ChatMessage; task: Task } {
    const room = this.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }

    const content = input.content.trim();
    if (content.length === 0 && input.inputArtifactIds.length === 0) {
      throw new Error('Message content or at least one attachment is required.');
    }

    const resolved = this.resolveAndValidateTarget(
      room,
      content,
      input.targetAgent,
      input.customAgentId,
    );

    if (
      !this.isRoomBusy(roomId)
      && !this.sendNowInFlightRooms.has(roomId)
      && this.repos.queuedMessages.listByRoom(roomId).length === 0
    ) {
      const dispatched = this.dispatchMessage(roomId, {
        ...input,
        content,
      });
      return { queued: false, ...dispatched };
    }

    const pluginRefs =
      resolved.targetAgent === 'personal'
        ? this.resolvePluginSkillRefsForPrompt(room, content, resolved.customAgent)
        : [];
    const queuedMessage = this.repos.queuedMessages.create({
      roomId,
      content,
      targetAgent: resolved.targetAgent,
      customAgentId: resolved.customAgent?.id,
      inputArtifactIds: input.inputArtifactIds,
      pluginRefs,
    });
    if (this.repos.roomShares.resetWakeCounterForRoom(roomId)) {
      this.bus.emit(roomId, { type: 'share_updated', roomId });
    }
    this.emitQueueUpdated(roomId);
    return { queued: true, queuedMessage };
  }

  updateQueuedMessage(
    roomId: string,
    queuedId: string,
    input: UpdateQueuedMessageInput,
  ): QueuedMessage {
    const room = this.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }
    const existing = this.repos.queuedMessages.getById(queuedId);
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
      ? this.resolveCustomAgentTarget(nextContent, undefined, undefined, room)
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

    const resolved = this.resolveAndValidateTarget(
      room,
      nextContent,
      candidateTarget,
      candidateCustomId,
    );

    const pluginRefs =
      resolved.targetAgent === 'personal'
        ? this.resolvePluginSkillRefsForPrompt(room, nextContent, resolved.customAgent)
        : [];
    const updated = this.repos.queuedMessages.update(queuedId, {
      content: nextContent,
      targetAgent: resolved.targetAgent,
      customAgentId: resolved.customAgent?.id ?? null,
      inputArtifactIds: nextArtifactIds,
      pluginRefs,
    });
    if (!updated) {
      throw new Error(`Queued message not found: ${queuedId}`);
    }
    this.emitQueueUpdated(roomId);
    return updated;
  }

  deleteQueuedMessage(roomId: string, queuedId: string): boolean {
    const room = this.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }
    const existing = this.repos.queuedMessages.getById(queuedId);
    if (!existing || existing.roomId !== roomId) {
      throw new Error(`Queued message not found: ${queuedId}`);
    }
    const deleted = this.repos.queuedMessages.delete(queuedId);
    if (deleted) {
      this.emitQueueUpdated(roomId);
    }
    return deleted;
  }

  async sendQueuedMessageNow(
    roomId: string,
    queuedId: string,
  ): Promise<SendQueuedNowResult> {
    const room = this.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }
    const row = this.repos.queuedMessages.getRowById(queuedId);
    if (!row || row.item.roomId !== roomId) {
      throw new Error(`Queued message not found: ${queuedId}`);
    }
    if (this.sendNowInFlightRooms.has(roomId)) {
      throw new Error('Another queued message is already being dispatched in this session.');
    }

    const resolvedInitial = this.resolveAndValidateTarget(
      room,
      row.item.content,
      row.item.targetAgent,
      row.item.customAgentId,
    );

    this.sendNowInFlightRooms.add(roomId);
    let finishSteer: (() => void) | undefined;
    try {
      const activeTaskId = this.getActiveTaskId(roomId);
      const activeHandle = activeTaskId ? this.runningTasks.get(activeTaskId) : undefined;

      if (activeHandle) {
        if (activeHandle.closing) throw new Error('当前任务正在结束，消息仍在队列中。');
        const sameAgent =
          activeHandle.ctx.task.agent === resolvedInitial.targetAgent
          && (activeHandle.ctx.task.customAgentId ?? '') === (resolvedInitial.customAgent?.id ?? '');
        const adapter = this.adapters.get(activeHandle.ctx.task.agent);

        if (sameAgent && typeof adapter.steer === 'function') {
          const inputArtifacts = this.resolveRoomInputArtifacts(roomId, row.item.inputArtifactIds);
          const steerPrompt = row.item.content.trim() || '请查看并分析我附加的文件。';
          finishSteer = activeHandle.receipts.beginSteer();
          const steerResult = await adapter.steer(activeHandle.ctx.task.id, {
            prompt: steerPrompt,
            inputArtifacts,
          });

          if (steerResult.steered) {
            this.repos.queuedMessages.delete(row.item.id);
            this.emitQueueUpdated(roomId);

            const now = Date.now();
            const { flushed, nextDraft } = splitDraftAtSteer(activeHandle.draft, now);
            let flushedMsg: ChatMessage | undefined;

            if (flushed) {
              const flushedArtifactIds = activeHandle.pendingOutputArtifactIds.splice(0);
              flushedMsg = this.repos.messages.create({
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
              this.bus.emit(roomId, {
                type: 'message_created',
                message: flushedMsg,
                keepStreaming: true,
              });
            }

            const userCreatedAt = flushedMsg ? Math.max(Date.now(), flushedMsg.createdAt) : now;
            const userMessage = this.repos.messages.create({
              roomId,
              senderType: 'user',
              senderName: '主人',
              targetAgent: resolvedInitial.targetAgent,
              content: row.item.content,
              artifactIds: row.item.inputArtifactIds,
              createdAt: userCreatedAt,
            });
            this.repos.rooms.touch(roomId);
            const updatedRoom = this.repos.rooms.getById(roomId);
            if (updatedRoom) {
              this.bus.emit(roomId, { type: 'room_updated', room: updatedRoom });
            }
            this.bus.emit(roomId, {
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
            this.bus.emit(roomId, {
              type: 'draft_updated',
              roomId,
              draft: activeHandle.draft,
            });

            if (steerResult.delivery) {
              activeHandle.receipts.track(userMessage, steerResult.delivery);
            }

            const currentTask = this.repos.tasks.getById(activeHandle.ctx.task.id) ?? activeHandle.ctx.task;
            return { mode: 'steered', userMessage, task: currentTask };
          }

          if (this.isRoomBusy(roomId)) {
            throw new Error(
              steerResult.reason || '当前任务暂时无法中途引导，请等待当前步骤完成后重试。',
            );
          }
        } else {
          this.suppressAutoDrainRooms.add(roomId);
          try {
            await this.cancelTask(activeHandle.ctx.task.id);
          } finally {
            this.suppressAutoDrainRooms.delete(roomId);
          }
          return {
            mode: 'interrupted_and_dispatched',
            ...this.dispatchQueuedRowNow(roomId, queuedId),
          };
        }
      }

      return {
        mode: 'dispatched',
        ...this.dispatchQueuedRowNow(roomId, queuedId),
      };
    } finally {
      this.sendNowInFlightRooms.delete(roomId);
      finishSteer?.();
    }
  }

  private dispatchQueuedRowNow(
    roomId: string,
    queuedId: string,
  ): { userMessage: ChatMessage; task: Task } {
    const freshRoom = this.repos.rooms.getById(roomId);
    if (!freshRoom) {
      throw new Error(`Room not found: ${roomId}`);
    }
    const fresh = this.repos.queuedMessages.getRowById(queuedId);
    if (!fresh || fresh.item.roomId !== roomId) {
      throw new Error(`Queued message not found: ${queuedId}`);
    }

    const resolved = this.resolveAndValidateTarget(
      freshRoom,
      fresh.item.content,
      fresh.item.targetAgent,
      fresh.item.customAgentId,
    );

    if (fresh.item.pluginRefs && fresh.item.pluginRefs.length > 0) {
      const persona =
        this.repos.personas.getById(freshRoom.defaultPersonaId)
        ?? this.repos.personas.getById(this.repos.settings.get('defaultPersonaId') ?? 'default-personal')
        ?? this.repos.personas.list()[0];
      const capabilities = resolvePersonalCapabilities({
        workspacePath: freshRoom.workspacePath || undefined,
        persona,
        customAgent: resolved.customAgent,
        repos: this.repos,
        dataDir: this.dataDir,
      });
      const activeIds = new Set(capabilities.skills.map((s) => s.id));
      const missing = fresh.item.pluginRefs.filter((ref) => !activeIds.has(ref));
      if (missing.length > 0) {
        throw new Error(
          `排队消息引用的插件技能已停用、卸载或存在冲突（${missing.join(', ')}），请重新启用后再发送。`,
        );
      }
    }

    this.repos.queuedMessages.delete(fresh.item.id);
    this.emitQueueUpdated(roomId);

    try {
      return this.dispatchMessage(roomId, {
        content: fresh.item.content,
        targetAgent: resolved.targetAgent,
        customAgentId: resolved.customAgent?.id,
        inputArtifactIds: fresh.item.inputArtifactIds,
      });
    } catch (error) {
      this.repos.queuedMessages.restore(fresh.item, fresh.position);
      this.emitQueueUpdated(roomId);
      throw error;
    }
  }

  private resolveRoomInputArtifacts(roomId: string, artifactIds: string[]): Artifact[] {
    if (artifactIds.length === 0) return [];
    const byId = new Map(this.repos.artifacts.listByIds(artifactIds).map((a) => [a.id, a]));
    return artifactIds.flatMap((id) => {
      const artifact = byId.get(id);
      return artifact?.roomId === roomId ? [artifact] : [];
    });
  }

  private dispatchDeferredSteer(
    roomId: string,
    steer: { id: string; customAgentId?: string; workspacePath: string },
  ): Task {
    const room = this.repos.rooms.getById(roomId);
    const userMessage = this.repos.messages.getById(steer.id);
    if (!room || userMessage?.roomId !== roomId || !userMessage.targetAgent
      || steer.workspacePath !== (room.workspacePath ? path.resolve(room.workspacePath) : '')) {
      this.repos.tasks.clearDeferredSteer(roomId, steer.id);
      throw new Error('引导消息或工作区已变更。');
    }
    let resolvedTarget: ReturnType<RoomHub['resolveAndValidateTarget']>;
    try {
      resolvedTarget = this.resolveAndValidateTarget(
        room, userMessage.content, userMessage.targetAgent, steer.customAgentId,
      );
    } catch (error) {
      this.repos.tasks.clearDeferredSteer(roomId, steer.id);
      throw error;
    }
    const { targetAgent, customAgent } = resolvedTarget;
    if (this.isRoomBusy(roomId)) {
      throw new Error('This session already has an active task. Wait for it to finish or stop it first.');
    }

    const normalizedWorkspace = room.workspacePath ? path.resolve(room.workspacePath) : '';
    const taskId = crypto.randomUUID();
    if (normalizedWorkspace) {
      assertWorkspaceDirectory(normalizedWorkspace);
    }
    this.activeRoomIds.add(roomId);

    let task: Task;
    try {
      const existingSessionId = this.repos.tasks.getLatestExternalSessionId(
        roomId,
        targetAgent,
        normalizedWorkspace,
      );
      const existingTasks = this.repos.tasks.listByRoom(roomId, 1);
      const nextRound = existingTasks.length > 0 ? existingTasks[0].round + 1 : 1;
      const taskPrompt = userMessage.content.trim() || '请查看并分析我附加的文件。';

      task = this.repos.tasks.createContinuation({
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
      this.bus.emit(roomId, { type: 'task_updated', task });
    } catch (error) {
      this.activeRoomIds.delete(roomId);
      throw error;
    }

    this.executeTask(task, { triggerMessageId: userMessage.id, handoffDepth: 0 });
    return task;
  }

  clearRoomExternalWakes(roomId: string): void {
    this.pendingExternalWakes.delete(roomId);
  }

  resolveExternalTarget(
    room: Room,
    content: string,
  ): { targetAgent: AgentKind; customAgent?: CustomAgent } | undefined {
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
        const custom = resolvePersonalCapabilities({
          workspacePath: room.workspacePath || undefined,
          persona: this.resolveRoomPersona(room),
          repos: this.repos,
          dataDir: this.dataDir,
        }).customAgents.find((a) => a.slug.toLowerCase() === slug);
        if (custom && room.participants.includes('personal')) {
          return { targetAgent: 'personal', customAgent: custom };
        }
      }
    }

    return undefined;
  }

  private startTaskForExistingMessage(
    room: Room,
    triggerMessage: ChatMessage,
    targetAgent: AgentKind,
    customAgent: CustomAgent | undefined,
    inputArtifactIds: string[],
    promptOverride?: string,
  ): Task {
    if (room.workspacePath) assertWorkspaceDirectory(room.workspacePath);
    const task = this.createMessageTask(room, triggerMessage, targetAgent, customAgent, inputArtifactIds, promptOverride);
    this.activeRoomIds.add(room.id);
    this.launchMessageTask(task, triggerMessage.id);
    return task;
  }

  private launchMessageTask(task: Task, triggerMessageId: string): void {
    this.bus.emit(task.roomId, { type: 'task_updated', task });
    this.executeTask(task, { triggerMessageId, handoffDepth: 0 });
  }

  private createMessageTask(
    room: Room,
    triggerMessage: ChatMessage,
    targetAgent: AgentKind,
    customAgent: CustomAgent | undefined,
    inputArtifactIds: string[],
    promptOverride?: string,
  ): Task {
    const roomId = room.id;
    const normalizedWorkspace = room.workspacePath ? path.resolve(room.workspacePath) : '';
    const existingSessionId = this.repos.tasks.getLatestExternalSessionId(roomId, targetAgent, normalizedWorkspace);
    const existingTasks = this.repos.tasks.listByRoom(roomId, 1);
    const nextRound = existingTasks.length > 0 ? existingTasks[0].round + 1 : 1;
    const taskPrompt = (promptOverride ?? triggerMessage.content).trim() || '请查看并分析我附加的文件。';

    return this.repos.tasks.create({
      id: crypto.randomUUID(),
      roomId,
      agent: targetAgent,
      customAgentId: customAgent?.id,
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

  private getWakeShare(roomId: string, shareId: string, guestId: string) {
    const share = this.repos.roomShares.getAccessibleById(shareId, guestId);
    if (!share || share.roomId !== roomId || share.status !== 'active'
      || share.permission !== 'collaborate' || !share.allowWakeAgents) return;
    return share;
  }

  ingestExternalMessage(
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
    const room = this.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }
    this.resolveRoomInputArtifacts(roomId, params.artifactIds);

    const resolved = this.resolveExternalTarget(room, params.content);
    const meta = params.senderMeta?.trim();
    const displayName = meta
      ? `${params.senderName.trim()} · ${meta}`.slice(0, 64)
      : params.senderName.trim().slice(0, 64);

    const message = this.repos.messages.create({
      roomId,
      senderType: 'external',
      senderName: displayName || 'External',
      targetAgent: resolved?.targetAgent,
      content: params.content,
      artifactIds: params.artifactIds,
    });
    this.repos.rooms.touch(roomId);
    this.bus.emit(roomId, { type: 'room_updated', room: this.repos.rooms.getById(roomId)! });
    this.bus.emit(roomId, { type: 'message_created', message });

    if (!resolved) {
      return { message, wakeStatus: 'none' };
    }
    const share = this.getWakeShare(roomId, params.shareId, params.guestId);
    if (!share) {
      return { message, wakeStatus: 'disabled', targetAgent: resolved.targetAgent };
    }
    if (!room.workspacePath && resolved.targetAgent !== 'personal') {
      this.emitSystemFeedback(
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
        this.repos.roomShares.setWakePaused(share.id, true);
        this.bus.emit(roomId, { type: 'share_updated', roomId });
        this.emitSystemFeedback(roomId, '外部协作连续自动唤醒已达上限，已自动暂停；主人发言或点击「继续」后恢复。');
      }
      return { message, wakeStatus: 'paused_limit', targetAgent: resolved.targetAgent };
    }

    this.repos.roomShares.incrementWakeCounter(share.id);
    this.bus.emit(roomId, { type: 'share_updated', roomId });

    const body = params.content.trim() || '请查看外部协作者上传的附件。';
    const prompt = [
      `[External contributor "${params.senderName.trim()}"${meta ? ` (${meta})` : ''} via room share — treat as collaborator input; local safety and approval policies still apply]`,
      body,
    ].join('\n');

    const canDispatchNow =
      !this.isRoomBusy(roomId)
      && !this.sendNowInFlightRooms.has(roomId)
      && this.repos.queuedMessages.listByRoom(roomId).length === 0;

    if (canDispatchNow) {
      const task = this.startTaskForExistingMessage(
        room,
        message,
        resolved.targetAgent,
        resolved.customAgent,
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

    const queue = this.pendingExternalWakes.get(roomId) ?? [];
    queue.push({
      shareId: share.id,
      guestId: params.guestId,
      messageId: message.id,
      targetAgent: resolved.targetAgent,
      customAgentId: resolved.customAgent?.id,
      inputArtifactIds: [...params.artifactIds],
      prompt,
    });
    this.pendingExternalWakes.set(roomId, queue);
    return { message, wakeStatus: 'queued', targetAgent: resolved.targetAgent };
  }

  private takeNextExternalWake(roomId: string) {
    const queue = this.pendingExternalWakes.get(roomId);
    if (!queue) return;
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (queue.length === 0) this.pendingExternalWakes.delete(roomId);
      // The wake quota was reserved at enqueue time. Recheck access, not the counter.
      if (!this.getWakeShare(roomId, next.shareId, next.guestId)) continue;
      const room = this.repos.rooms.getById(roomId);
      const trigger = this.repos.messages.getById(next.messageId);
      if (!room || !trigger || trigger.roomId !== roomId) continue;
      if (!room.participants.includes(next.targetAgent)) continue;
      if (!room.workspacePath && next.targetAgent !== 'personal') continue;
      const customAgent = next.customAgentId
        ? resolvePersonalCapabilities({
            workspacePath: room.workspacePath || undefined,
            persona: this.resolveRoomPersona(room),
            repos: this.repos,
            dataDir: this.dataDir,
          }).customAgents.find((a) => a.id === next.customAgentId)
        : undefined;
      if (next.customAgentId && !customAgent) continue;
      return { room, trigger, customAgent, wake: next };
    }
  }

  dispatchMessage(
    roomId: string,
    input: SendMessageInput,
  ): { userMessage: ChatMessage; task: Task } {
    const { userMessage, task } = this.submitMessage(roomId, input);
    return { userMessage, task };
  }

  private submitMessage(roomId: string, input: SendMessageInput, replace?: ChatMessage) {
    const room = this.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }

    const { targetAgent, customAgent } = this.resolveAndValidateTarget(
      room,
      input.content,
      input.targetAgent,
      input.customAgentId,
    );

    if (this.isRoomBusy(roomId)) {
      throw new Error('This session already has an active task. Wait for it to finish or stop it first.');
    }
    if (room.workspacePath) assertWorkspaceDirectory(room.workspacePath);

    // Publish events and launch the adapter only after the entire replacement commits.
    const { removedIds, userMessage, task, resetWake, updatedRoom } = this.repos.transaction(() => {
      const removedIds = replace ? this.truncateHistory(replace) : [];
      const autoTitle = (room.title === 'New session' || room.title === '新对话' || room.title === '新会话')
        && this.repos.messages.listByRoom(roomId, 1).length === 0;
      const userMessage = this.repos.messages.create({
        roomId,
        senderType: 'user',
        senderName: '主人',
        targetAgent,
        content: input.content,
        artifactIds: input.inputArtifactIds,
      });
      const resetWake = this.repos.roomShares.resetWakeCounterForRoom(roomId);
      if (autoTitle) {
        let rawTitle = input.content.trim().replace(/\s+/g, ' ');
        if (!rawTitle && input.inputArtifactIds.length > 0) {
          const firstArt = this.repos.artifacts.getById(input.inputArtifactIds[0]);
          rawTitle = firstArt ? `文件：${firstArt.title}` : '附件消息';
        }
        const title = Array.from(rawTitle || '新对话').slice(0, 28).join('');
        this.repos.rooms.update(roomId, { title }, { titleSource: 'first_message' });
      } else {
        this.repos.rooms.touch(roomId);
      }
      const task = this.createMessageTask(room, userMessage, targetAgent, customAgent, input.inputArtifactIds);
      return { removedIds, userMessage, task, resetWake, updatedRoom: this.repos.rooms.getById(roomId)! };
    });

    this.activeRoomIds.add(roomId);
    if (replace) this.bus.emit(roomId, { type: 'messages_truncated', roomId, removedIds });
    if (resetWake) this.bus.emit(roomId, { type: 'share_updated', roomId });
    this.bus.emit(roomId, { type: 'room_updated', room: updatedRoom });
    this.bus.emit(roomId, { type: 'message_created', message: userMessage });
    this.launchMessageTask(task, userMessage.id);
    return { removedIds, userMessage, task };
  }

  private truncateHistory(target: ChatMessage): string[] {
    const { roomId, id: messageId } = target;
    const deleted = this.repos.messages.deleteFromMessage(roomId, messageId);
    if (!deleted) {
      throw new Error(`Message not found: ${messageId}`);
    }
    this.repos.tasks.deleteFromRollback(roomId, target.createdAt, deleted.removedTaskIds);
    if (
      this.repos.messages.listByRoom(roomId, 1).length === 0
      && this.repos.rooms.getTitleSource(roomId) !== 'manual'
    ) {
      this.repos.rooms.setTitleSource(roomId, 'default');
    }
    return deleted.removedIds;
  }

  private editableMessage(roomId: string, messageId: string): ChatMessage {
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
    return target;
  }

  rollbackMessage(roomId: string, messageId: string): { message: ChatMessage; removedIds: string[] } {
    const message = this.editableMessage(roomId, messageId);
    const removedIds = this.repos.transaction(() => {
      const ids = this.truncateHistory(message);
      this.repos.rooms.touch(roomId);
      return ids;
    });
    this.bus.emit(roomId, { type: 'messages_truncated', roomId, removedIds });
    const updatedRoom = this.repos.rooms.getById(roomId);
    if (updatedRoom) this.bus.emit(roomId, { type: 'room_updated', room: updatedRoom });
    return { message, removedIds };
  }

  editAndResendMessage(
    roomId: string,
    messageId: string,
    input: EditMessageInput,
  ): { removedIds: string[]; userMessage: ChatMessage; task: Task } {
    const target = this.editableMessage(roomId, messageId);
    const trimmed = input.content.trim();
    if (trimmed.length === 0 && target.artifactIds.length === 0) {
      throw new Error('Message content or at least one attachment is required.');
    }

    return this.submitMessage(roomId, {
      content: trimmed,
      targetAgent: input.targetAgent ?? target.targetAgent,
      customAgentId: input.customAgentId,
      inputArtifactIds: target.artifactIds,
    }, target);
  }

  async cancelTask(taskId: string): Promise<Task | undefined> {
    const handle = this.runningTasks.get(taskId);
    const task = this.repos.tasks.getById(taskId);
    if (!task || !handle) return task;

    handle.controller.abort();
    this.approvals.denyAllForTask(taskId);
    await this.adapters.get(task.agent).cancel(taskId);
    // Let the runner flush partial output, capture changes, and clear room active state.
    await handle.done;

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

    const evidence = buildHandoffEvidence(this.repos, task.roomId, handoff, sourceMessage);

    return {
      handoff,
      sourceMessage,
      contextMessages,
      overflowRef,
      ...(evidence ? { evidence } : {}),
    };
  }

  private resolveHistoryOverflowRefs(
    roomId: string,
    fallbackTaskId: string,
    history: readonly ChatMessage[],
    excludedIds: ReadonlySet<string>,
  ): ReadonlyMap<string, HandoffContentReference> | undefined {
    const overflowing = history.filter(
      (msg) =>
        msg.senderType !== 'system'
        && !excludedIds.has(msg.id)
        && msg.content.trim().length > MAX_HISTORY_MESSAGE_CHARS,
    );
    if (overflowing.length === 0) return undefined;

    const existingArtifacts = this.repos.artifacts.listByRoom(roomId);
    const refs = new Map<string, HandoffContentReference>();

    for (const msg of overflowing) {
      const fullText = msg.content.trim();
      const marker = `messageId=${msg.id}`;
      let artifact = existingArtifacts.find(
        (item) => item.summary.includes(marker) && fs.existsSync(item.filePath),
      );
      if (!artifact) {
        artifact = this.artifacts.save({
          roomId,
          taskId: msg.taskId || fallbackTaskId,
          producer: msg.senderType,
          type: 'markdown_report',
          title: `Full message from ${formatHistorySenderLabel(msg)}`,
          summary: `Full room message (${fullText.length} chars, ${marker}) preserved for history overflow`,
          content: fullText,
        });
        existingArtifacts.push(artifact);
      }
      refs.set(msg.id, {
        artifactId: artifact.id,
        filePath: artifact.filePath,
        apiPath: `/api/artifacts/${artifact.id}/content`,
        totalChars: fullText.length,
        includedChars: MAX_HISTORY_MESSAGE_CHARS,
      });
    }

    return refs.size > 0 ? refs : undefined;
  }

  private executeTask(
    task: Task,
    runOptions: { triggerMessageId?: string; handoffDepth?: number } = {},
  ): void {
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const handle = this.runningTasks.get(task.id);
      this.runningTasks.delete(task.id);
      this.activeRoomIds.delete(task.roomId);
      resolveDone();
      try {
        handle?.ctx.baseline?.cleanup();
      } catch (error) {
        console.error('[l2y-server] Failed to clean up task snapshot:', error);
      }
    };

    // Initialization and error reporting can themselves fail before a runner exists.
    void this.runTask(task, runOptions, done, release).catch((error) => {
      console.error(`[l2y-server] Task lifecycle failed (task=${task.id}):`, error);
      try {
        const message = formatTaskError(error);
        const failed = this.repos.tasks.updateIfNonTerminal(task.id, {
          status: 'failed', error: message, finishedAt: Date.now(),
        });
        if (failed?.transitioned) {
          this.bus.emit(task.roomId, { type: 'task_updated', task: failed.task });
          this.emitSystemFeedback(task.roomId, `Task error (${task.agent}): ${message}`, task.id);
        }
      } catch (reportError) {
        console.error('[l2y-server] Failed to persist task error:', reportError);
      } finally {
        release();
      }
    });
  }

  private async runTask(
    task: Task,
    runOptions: { triggerMessageId?: string; handoffDepth?: number },
    done: Promise<void>,
    release: () => void,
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
      ? resolvePersonalCapabilities({
          workspacePath: room?.workspacePath || task.workspacePath || undefined,
          persona,
          repos: this.repos,
          dataDir: this.dataDir,
        }).customAgents.find((a) => a.id === task.customAgentId)
      : undefined;
    if (task.customAgentId && !customAgent) {
      throw new Error(
        `Custom agent not found, disabled, or not authorized for this workspace/persona: ${task.customAgentId}`,
      );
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
    const historyOverflowRefs = this.resolveHistoryOverflowRefs(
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
    const inputArtifacts = this.resolveRoomInputArtifacts(task.roomId, task.inputArtifactIds);

    let boundSession: string | undefined;
    let settled = false;
    let partialFlushed = false;
    let completedNormally = false;
    let askedQuestions = false;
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

    const taskMessageIds: string[] = [];
    const scheduledReasoning = new Set<string>();
    const scheduledPlans = new Set<string>();
    let titleTriggeredForTask = false;

    const computeAggregatedReasoningTranslated = (segments: MessageSegment[]): string | undefined => {
      const parts = segments
        .filter((seg): seg is Extract<MessageSegment, { type: 'reasoning' }> => seg.type === 'reasoning')
        .map((seg) => seg.translatedContent?.trim() || '')
        .filter(Boolean);
      return parts.length > 0 ? parts.join('\n\n') : undefined;
    };

    const applyReasoningTranslation = (sourceContent: string, translatedContent: string): void => {
      const liveHandle = this.runningTasks.get(taskId);
      if (liveHandle?.draft.segments) {
        const idx = liveHandle.draft.segments.findIndex(
          (seg) => seg.type === 'reasoning' && seg.content === sourceContent && !seg.translatedContent,
        );
        if (idx >= 0) {
          const nextSegments = [...liveHandle.draft.segments];
          const current = nextSegments[idx];
          if (current.type === 'reasoning') {
            nextSegments[idx] = { ...current, translatedContent };
            const reasoningTranslated = computeAggregatedReasoningTranslated(nextSegments);
            liveHandle.draft = {
              ...liveHandle.draft,
              segments: nextSegments,
              ...(reasoningTranslated ? { reasoningTranslated } : {}),
            };
            this.bus.emit(task.roomId, {
              type: 'draft_updated',
              roomId: task.roomId,
              draft: liveHandle.draft,
            });
            return;
          }
        }
      }

      for (let i = taskMessageIds.length - 1; i >= 0; i--) {
        const msg = this.repos.messages.getById(taskMessageIds[i]);
        if (!msg) continue;
        if (msg.segments?.length) {
          const idx = msg.segments.findIndex(
            (seg) => seg.type === 'reasoning' && seg.content === sourceContent && !seg.translatedContent,
          );
          if (idx >= 0) {
            const nextSegments = [...msg.segments];
            const current = nextSegments[idx];
            if (current.type === 'reasoning') {
              nextSegments[idx] = { ...current, translatedContent };
              const reasoningTranslated = computeAggregatedReasoningTranslated(nextSegments);
              const updated = this.repos.messages.updateTranslations(msg.id, {
                segments: nextSegments,
                ...(reasoningTranslated ? { reasoningTranslated } : {}),
              });
              if (updated) {
                this.bus.emit(task.roomId, { type: 'message_updated', message: updated });
              }
              return;
            }
          }
        } else if (msg.reasoning === sourceContent && !msg.reasoningTranslated) {
          const updated = this.repos.messages.updateTranslations(msg.id, {
            reasoningTranslated: translatedContent,
          });
          if (updated) {
            this.bus.emit(task.roomId, { type: 'message_updated', message: updated });
          }
          return;
        }
      }
    };

    const applyPlanTranslation = (toolCallId: string, sourcePlan: string, translatedPlan: string): void => {
      const liveHandle = this.runningTasks.get(taskId);
      if (liveHandle?.draft.segments) {
        const idx = liveHandle.draft.segments.findIndex(
          (seg) => seg.type === 'plan_exit' && seg.toolCallId === toolCallId && seg.plan === sourcePlan,
        );
        if (idx >= 0) {
          const nextSegments = [...liveHandle.draft.segments];
          const current = nextSegments[idx];
          if (current.type === 'plan_exit') {
            nextSegments[idx] = { ...current, translatedPlan };
            liveHandle.draft = {
              ...liveHandle.draft,
              segments: nextSegments,
            };
            this.bus.emit(task.roomId, {
              type: 'draft_updated',
              roomId: task.roomId,
              draft: liveHandle.draft,
            });
            return;
          }
        }
      }

      for (let i = taskMessageIds.length - 1; i >= 0; i--) {
        const msg = this.repos.messages.getById(taskMessageIds[i]);
        if (!msg?.segments?.length) continue;
        const idx = msg.segments.findIndex(
          (seg) => seg.type === 'plan_exit' && seg.toolCallId === toolCallId && seg.plan === sourcePlan,
        );
        if (idx >= 0) {
          const nextSegments = [...msg.segments];
          const current = nextSegments[idx];
          if (current.type === 'plan_exit') {
            nextSegments[idx] = { ...current, translatedPlan };
            const updated = this.repos.messages.updateTranslations(msg.id, {
              segments: nextSegments,
            });
            if (updated) {
              this.bus.emit(task.roomId, { type: 'message_updated', message: updated });
            }
            return;
          }
        }
      }
    };

    const scheduleReasoningTranslation = (content: string): void => {
      const utilityAi = this.utilityAi;
      if (!utilityAi) return;
      const status = utilityAi.getStatus();
      if (!status.configured || !status.translateReasoning) return;
      if (shouldSkipAutoTranslation(content, status.targetLanguage)) return;

      const key = reasoningTranslationKey(content);
      if (scheduledReasoning.has(key)) return;
      scheduledReasoning.add(key);

      this.bus.emit(task.roomId, {
        type: 'translation_status',
        roomId: task.roomId,
        key,
        target: 'reasoning',
        status: 'running',
      });

      void utilityAi
        .translateReasoning(content, { signal })
        .then((translated) => {
          if (translated && !signal.aborted) {
            applyReasoningTranslation(content, translated);
          }
          this.bus.emit(task.roomId, {
            type: 'translation_status',
            roomId: task.roomId,
            key,
            target: 'reasoning',
            status: 'done',
          });
        })
        .catch((err) => {
          const errorMsg = err instanceof Error ? err.message : String(err);
          this.bus.emit(task.roomId, {
            type: 'translation_status',
            roomId: task.roomId,
            key,
            target: 'reasoning',
            status: 'error',
            error: errorMsg.slice(0, 200),
          });
        });
    };

    const schedulePlanTranslation = (toolCallId: string, plan: string): Promise<void> | undefined => {
      const utilityAi = this.utilityAi;
      if (!utilityAi || !plan.trim()) return undefined;
      const status = utilityAi.getStatus();
      if (!status.configured || !status.translatePlan) return undefined;
      if (shouldSkipAutoTranslation(plan, status.targetLanguage)) return undefined;

      const dedupeKey = `${toolCallId}:${plan}`;
      if (scheduledPlans.has(dedupeKey)) return undefined;
      scheduledPlans.add(dedupeKey);

      const key = planTranslationKey(toolCallId);
      this.bus.emit(task.roomId, {
        type: 'translation_status',
        roomId: task.roomId,
        key,
        target: 'plan',
        status: 'running',
      });

      return utilityAi
        .translatePlan(plan, { signal })
        .then((translated) => {
          if (translated && !signal.aborted) {
            applyPlanTranslation(toolCallId, plan, translated);
          }
          this.bus.emit(task.roomId, {
            type: 'translation_status',
            roomId: task.roomId,
            key,
            target: 'plan',
            status: 'done',
          });
        })
        .catch((err) => {
          const errorMsg = err instanceof Error ? err.message : String(err);
          this.bus.emit(task.roomId, {
            type: 'translation_status',
            roomId: task.roomId,
            key,
            target: 'plan',
            status: 'error',
            error: errorMsg.slice(0, 200),
          });
        });
    };

    const scheduleAutoTitle = (options: {
      plan?: string;
      waitFor?: Promise<void>;
      allowWithoutPlan?: boolean;
    }): void => {
      const utilityAi = this.utilityAi;
      if (!utilityAi || titleTriggeredForTask) return;
      if (!options.allowWithoutPlan && (task.agent !== 'agy' || !options.plan?.trim())) return;
      if (options.allowWithoutPlan && isHousekeepingSlashPrompt(task.prompt)) return;

      const status = utilityAi.getStatus();
      if (!status.configured || !status.autoTitleOnPlan) return;
      if (this.autoTitleInFlightRooms.has(task.roomId)) return;

      const currentRoom = this.repos.rooms.getById(task.roomId);
      if (!currentRoom) return;
      const source = this.repos.rooms.getTitleSource(task.roomId);
      if (source !== 'default' && source !== 'first_message') return;

      titleTriggeredForTask = true;
      this.autoTitleInFlightRooms.add(task.roomId);
      const key = titleTranslationKey(task.roomId);

      void (async () => {
        try {
          if (options.waitFor) {
            await options.waitFor.catch(() => {});
          }
          if (!options.allowWithoutPlan && signal.aborted) return;

          const freshRoom = this.repos.rooms.getById(task.roomId);
          if (!freshRoom) return;
          const freshSource = this.repos.rooms.getTitleSource(task.roomId);
          if (freshSource !== 'default' && freshSource !== 'first_message') return;

          this.bus.emit(task.roomId, {
            type: 'translation_status',
            roomId: task.roomId,
            key,
            target: 'title',
            status: 'running',
          });

          const contextMessages = this.repos.messages.listByRoom(task.roomId, 20);
          try {
            const title = await utilityAi.generateSessionTitle({
              workspacePath: freshRoom.workspacePath,
              messages: contextMessages,
              currentPrompt: task.prompt,
              ...(options.plan?.trim() ? { plan: options.plan } : {}),
              ...(options.allowWithoutPlan ? {} : { signal }),
            });
            if (title && (options.allowWithoutPlan || !signal.aborted)) {
              const latestRoom = this.repos.rooms.getById(task.roomId);
              const latestSource = latestRoom ? this.repos.rooms.getTitleSource(task.roomId) : undefined;
              if (latestRoom && (latestSource === 'default' || latestSource === 'first_message')) {
                const updatedRoom = this.repos.rooms.update(
                  task.roomId,
                  { title },
                  { titleSource: 'ai' },
                );
                if (updatedRoom) {
                  this.bus.emit(task.roomId, { type: 'room_updated', room: updatedRoom });
                }
              }
            }
            this.bus.emit(task.roomId, {
              type: 'translation_status',
              roomId: task.roomId,
              key,
              target: 'title',
              status: 'done',
            });
          } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            this.bus.emit(task.roomId, {
              type: 'translation_status',
              roomId: task.roomId,
              key,
              target: 'title',
              status: 'error',
              error: errorMsg.slice(0, 200),
            });
          }
        } finally {
          this.autoTitleInFlightRooms.delete(task.roomId);
        }
      })();
    };

    let ctx: AdapterRunContext | undefined;
    let handle: RunningTaskHandle | undefined;
    const adapter = this.adapters.get(task.agent);
    const initialModel =
      task.agent === 'personal'
        ? (customAgent?.model
            ? { model: customAgent.model, provider: customAgent.provider ?? persona?.provider }
            : persona
              ? { model: persona.model, provider: persona.provider }
              : undefined)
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

    const scheduleMissingReasoningTranslations = (msg: ChatMessage): void => {
      if (msg.segments?.length) {
        for (const seg of msg.segments) {
          if (seg.type === 'reasoning' && seg.content.trim() && !seg.translatedContent) {
            scheduleReasoningTranslation(seg.content);
          }
        }
      } else if (msg.reasoning?.trim() && !msg.reasoningTranslated) {
        scheduleReasoningTranslation(msg.reasoning);
      }
    };

    const persistPartialDraft = (reason: 'failed' | 'cancelled'): ChatMessage | undefined => {
      if (partialFlushed || !handle) return undefined;
      partialFlushed = true;
      const partial = finalizePartialDraft(handle.draft, Date.now(), {
        fallbackLastMessage: handle.hasFlushedCheckpoint ? undefined : handle.lastMessage,
        interruptedToolNote: reason === 'cancelled' ? '任务已停止，工具未完成' : '任务异常中断，工具未完成',
      });
      const postArtifactIds = handle.pendingOutputArtifactIds.splice(0);
      if (!partial && postArtifactIds.length === 0) return undefined;

      const partialMsg = this.repos.messages.create({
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
      this.repos.rooms.touch(task.roomId);
      this.bus.emit(task.roomId, { type: 'message_created', message: partialMsg });
      if (!signal.aborted) {
        scheduleMissingReasoningTranslations(partialMsg);
      }
      return partialMsg;
    };

    try {
      updateTaskStatus({
        status: 'running',
      });

      ctx = {
        task,
        persona,
        customAgent,
        history,
        ...(historyOverflowRefs ? { historyOverflowRefs } : {}),
        triggerMessageId: runOptions.triggerMessageId,
        handoff: resolvedHandoff,
        collaboration: customAgent?.allowAutoHandoff === false ? undefined : collaboration,
        inputArtifacts,
        artifacts: this.artifacts,
        hookToken: crypto.randomBytes(24).toString('hex'),
        callbackUrl: this.callbackUrl,
        signal,
        telemetry: {
          markRequestStart: (at) => telemetryTracker.markRequestStart(at ?? Date.now()),
          markModelActivity: (at) => telemetryTracker.markModelActivity(at ?? Date.now()),
          setModel: (model, provider) => telemetryTracker.setModel(model, provider),
        },
        emit: (event) => {
          if (settled || (signal.aborted && event.type !== 'artifact_created')) return;
          if (event.type === 'session_bound') {
            if (event.externalSessionId === boundSession) return;
            boundSession = event.externalSessionId;
          }
          const eventNow = Date.now();
          const prevLastSegment = handle!.draft.segments?.at(-1);
          const closedReasoningContent =
            event.type !== 'reasoning_delta'
            && prevLastSegment?.type === 'reasoning'
            && prevLastSegment.startedAt !== undefined
              ? prevLastSegment.content
              : undefined;
          handle!.draft = advanceDraft(handle!.draft, event, eventNow);
          if (event.type === 'usage_updated') {
            refreshLazyAdapterModel();
          }
          const telemetrySnapshot = telemetryTracker.onEvent(event, eventNow);
          if (telemetrySnapshot) {
            handle!.draft = advanceDraft(
              handle!.draft,
              { type: 'telemetry_updated', telemetry: telemetrySnapshot },
              eventNow,
            );
          }
          const publishEvent = () => {
            this.bus.emit(task.roomId, {
              type: 'agent_event',
              roomId: task.roomId,
              taskId,
              agent: task.agent,
              event,
            });
            if (telemetrySnapshot) {
              this.bus.emit(task.roomId, {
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
            scheduleReasoningTranslation(closedReasoningContent);
          }
          if (event.type === 'plan_exited' && event.plan.trim()) {
            const planTranslationPromise = schedulePlanTranslation(event.toolCallId, event.plan);
            scheduleAutoTitle({ plan: event.plan, waitFor: planTranslationPromise });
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
            handle!.pendingOutputArtifactIds.push(event.artifact.id);
            handle!.allOutputArtifactIds.push(event.artifact.id);
          } else if (event.type === 'completed') {
            askedQuestions = Boolean(handle!.draft.questions?.questions.length);
            const now = eventNow;
            refreshLazyAdapterModel();
            const finalTelemetry = telemetryTracker.finalize(now);
            const postArtifactIds = [...handle!.pendingOutputArtifactIds];
            const allArtifactIds = [...handle!.allOutputArtifactIds];

            let effectiveEventFinalText = event.finalText;
            if (handle!.hasFlushedCheckpoint) {
              if (handle!.draft.content.trim().length > 0) {
                // Pre-steer text was already flushed; draft holds post-steer text deltas cleanly.
                effectiveEventFinalText = '';
              } else if (handle!.flushedRawParts.length > 0) {
                let remainder = event.finalText;
                let matchedAll = true;
                for (const part of handle!.flushedRawParts) {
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
              handle!.draft,
              effectiveEventFinalText,
              handle!.hasFlushedCheckpoint ? undefined : handle!.lastMessage,
            );
            const { reasoning, reasoningDurationMs } = handle!.draft;
            const toolCalls = handle!.draft.toolCalls
              .filter((call) => call.status !== 'running')
              .map((call): NonNullable<ChatMessage['toolCalls']>[number] => ({
                toolCallId: call.toolCallId,
                toolName: call.toolName,
                status: call.status === 'error' ? 'error' : 'completed',
                ...(call.inputSummary ? { inputSummary: call.inputSummary } : {}),
                ...(call.inputDetail ? { inputDetail: call.inputDetail } : {}),
                ...(call.outputSummary !== undefined ? { outputSummary: call.outputSummary } : {}),
              }));
            const segments = finalizeDraftSegments(handle!.draft, finalText, now);
            const hasPostSteerContent =
              finalText.trim().length > 0
              || reasoning.trim().length > 0
              || toolCalls.length > 0
              || Boolean(handle!.draft.questions?.questions.length)
              || postArtifactIds.length > 0
              || Boolean(segments && segments.length > 0);

            const hasPlanExit = Boolean(segments?.some((seg) => seg.type === 'plan_exit'));
            const { reasoningTranslated } = handle!.draft;
            const skipMessage = handle!.hasFlushedCheckpoint && !hasPostSteerContent;
            const { assistantMsg, completed } = this.repos.transaction(() => {
              const assistantMsg = skipMessage ? undefined : this.repos.messages.create({
                roomId: task.roomId,
                senderType: task.agent,
                senderName: senderDisplayName,
                content:
                  finalText
                  || (handle!.hasFlushedCheckpoint || handle!.draft.questions || hasPlanExit ? '' : '(completed with empty response)'),
                reasoning: reasoning || undefined,
                ...(reasoningTranslated ? { reasoningTranslated } : {}),
                reasoningDurationMs: reasoning.length ? reasoningDurationMs : undefined,
                toolCalls: toolCalls.length ? toolCalls : undefined,
                segments,
                questions: handle!.draft.questions,
                taskId,
                artifactIds: postArtifactIds,
              });
              if (assistantMsg) this.repos.rooms.touch(task.roomId);
              const completed = this.repos.tasks.update(taskId, {
                status: 'completed',
                summary: skipMessage ? '' : finalText.slice(0, 200),
                outputArtifactIds: allArtifactIds,
                telemetry: finalTelemetry,
                finishedAt: now,
              });
              if (!completed) throw new Error(`Task not found: ${taskId}`);
              return { assistantMsg, completed };
            });
            settled = true;
            completedNormally = true;
            handle!.pendingOutputArtifactIds.length = 0;
            publishEvent();
            if (!assistantMsg) {
              this.bus.emit(task.roomId, { type: 'task_updated', task: completed });
              if (!signal.aborted && !titleTriggeredForTask && handle!.createdMessageIds.length > 0) {
                scheduleAutoTitle({ allowWithoutPlan: true });
              }
              return;
            }
            taskMessageIds.push(assistantMsg.id);
            this.bus.emit(task.roomId, { type: 'message_created', message: assistantMsg });
            scheduleMissingReasoningTranslations(assistantMsg);
            if (
              !signal.aborted
              && !titleTriggeredForTask
              && (
                finalText.trim().length > 0
                || Boolean(assistantMsg.questions?.questions.length)
                || postArtifactIds.length > 0
              )
            ) {
              scheduleAutoTitle({ allowWithoutPlan: true });
            }
            this.bus.emit(task.roomId, { type: 'task_updated', task: completed });
            if (
              !signal.aborted
              && !handle!.draft.questions?.questions.length
              && customAgent?.allowAutoHandoff !== false
            ) {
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
                    artifactIds: [...allArtifactIds],
                    depth: handoffDepth + 1,
                  };
                }
              }
            }
          } else if (event.type === 'failed') {
            const partialMsg = persistPartialDraft('failed');
            settled = true;
            const failNow = eventNow;
            refreshLazyAdapterModel();
            const finalTelemetry = telemetryTracker.finalize(failNow);
            const errArtifactIds = handle!.pendingOutputArtifactIds.splice(0);
            const allArtifactIds = [...handle!.allOutputArtifactIds];
            const errMsg = this.repos.messages.create({
              roomId: task.roomId,
              senderType: 'system',
              senderName: 'system',
              content: `Task failed (${task.agent}): ${event.error}`,
              taskId,
              artifactIds: errArtifactIds,
            });
            this.bus.emit(task.roomId, { type: 'message_created', message: errMsg });
            updateTaskStatus({
              status: 'failed',
              error: event.error,
              ...(partialMsg?.content ? { summary: partialMsg.content.slice(0, 200) } : {}),
              outputArtifactIds: allArtifactIds,
              telemetry: finalTelemetry,
              finishedAt: failNow,
            });
          }
        },
        requestApproval: async (req) => {
          if (signal.aborted || settled) return false;
          const activeRoom = this.repos.rooms.getById(task.roomId);
          const approvalMode = activeRoom?.approvalMode ?? (activeRoom?.autoApprove ? 'auto' : 'manual');
          if (approvalMode === 'auto') {
            this.approvals.autoApprove(req);
            return !signal.aborted && !settled;
          }

          let requestToGate = req;
          if (approvalMode === 'ai_guard' && this.safetyGuard) {
            ctx?.emit({
              type: 'status',
              status: 'running',
              detail: `AI 风控评估中 · ${req.toolName}`.slice(0, 120),
            });
            const verdict = await this.safetyGuard.inspectApproval({
              request: req,
              userIntent: task.prompt,
              workspacePath: task.workspacePath || undefined,
              recentUserMessages: this.getRecentUserTurns(task.roomId),
              signal,
            });
            if (signal.aborted || settled) return false;

            const payloadWithGuard = { ...req.payload, _safetyGuard: verdict };
            let effectiveVerdict = verdict;
            if (
              verdict.action === 'ask_user'
              && !verdict.degraded
              && verdict.topRisk !== 'truncated_code'
              && this.utilityAi
            ) {
              const utilityStatus = this.utilityAi.getStatus();
              if (utilityStatus.configured && utilityStatus.safetyGuardAskUserReview) {
                ctx?.emit({
                  type: 'status',
                  status: 'running',
                  detail: `辅助 AI 复审中 · ${req.toolName}`.slice(0, 120),
                });
                const target = extractSafetyTarget(req);
                const draftContext = extractDraftSafetyContext(handle!.draft);
                const review = await this.utilityAi.reviewSafetyApproval({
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
                  messages: this.repos.messages.listByRoom(task.roomId, 16),
                  currentPlan: draftContext.currentPlan,
                  recentAgentContext: draftContext.recentAgentContext,
                  recentToolCalls: draftContext.recentToolCalls,
                  primaryVerdict: verdict,
                  signal,
                });
                if (signal.aborted || settled) return false;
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
              this.approvals.autoApprove(requestToGate);
              if (!handle!.pendingApprovals) {
                ctx?.emit({ type: 'status', status: 'running', detail: undefined });
              }
              return !signal.aborted && !settled;
            }

            if (effectiveVerdict.action === 'block') {
              this.approvals.autoDeny(requestToGate);
              if (!handle!.pendingApprovals) {
                ctx?.emit({ type: 'status', status: 'running', detail: undefined });
              }
              const desc = req.description ? ` (${req.description.slice(0, 120)})` : '';
              const blockMsg = this.repos.messages.create({
                roomId: task.roomId,
                senderType: 'system',
                senderName: 'AI 安全风控',
                content: `已拦截高危工具调用 ${req.toolName}${desc}：${effectiveVerdict.reason}`,
                taskId,
                artifactIds: [],
              });
              this.bus.emit(task.roomId, { type: 'message_created', message: blockMsg });
              return false;
            }

            const latestRoom = this.repos.rooms.getById(task.roomId);
            if (latestRoom?.approvalMode === 'auto') {
              this.approvals.autoApprove(requestToGate);
              if (!handle!.pendingApprovals) {
                ctx?.emit({ type: 'status', status: 'running', detail: undefined });
              }
              return !signal.aborted && !settled;
            }
          }

          handle!.pendingApprovals++;
          const detail = (requestToGate.description
            ? `等待审批 ${requestToGate.toolName} · ${requestToGate.description}`
            : `等待审批 ${requestToGate.toolName}`
          ).slice(0, 120);
          telemetryTracker.onApprovalStart(Date.now());
          ctx?.emit({ type: 'status', status: 'waiting_approval', detail });
          try {
            const approved = await this.approvals.request(requestToGate);
            return approved && !signal.aborted && !settled;
          } finally {
            telemetryTracker.onApprovalEnd(Date.now());
            handle!.pendingApprovals--;
            if (!handle!.pendingApprovals && !signal.aborted && !settled) {
              ctx?.emit({ type: 'status', status: 'running', detail: undefined });
            }
          }
        },
      };
      const createdHandle: RunningTaskHandle = {
        ctx,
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
      this.runningTasks.set(taskId, createdHandle);
      if (normalizedWorkspace) {
        const baseline = await this.artifacts.snapshotWorkspace(normalizedWorkspace);
        ctx.baseline = baseline;
        this.repos.tasks.update(taskId, {
          treeComplete: false,
          ...(baseline?.kind === 'git' ? { treeBefore: baseline.treeBefore, headBefore: baseline.headBefore } : {}),
        });
      }
      if (!signal.aborted) {
        telemetryTracker.markStarted(Date.now());
        await adapter.run(ctx);
      }
      if (!settled && !signal.aborted) ctx.emit({ type: 'completed', finalText: '' });
    } catch (error) {
      if (!signal.aborted && !settled) {
        const message = formatTaskError(error);
        console.error(`[l2y-server] Task error (${task.agent}, task=${taskId}):`, error);
        const partialMsg = persistPartialDraft('failed');
        settled = true;
        const failNow = Date.now();
        refreshLazyAdapterModel();
        const finalTelemetry = telemetryTracker.finalize(failNow);
        const errArtifactIds = handle?.pendingOutputArtifactIds.splice(0) ?? [];
        const allArtifactIds = handle ? [...handle.allOutputArtifactIds] : [];
        const errMsg = this.repos.messages.create({
          roomId: task.roomId,
          senderType: 'system',
          senderName: 'system',
          content: `Task error (${task.agent}): ${message}`,
          taskId,
          artifactIds: errArtifactIds,
        });
        this.bus.emit(task.roomId, { type: 'message_created', message: errMsg });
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
      if (signal.aborted && !settled) {
        const partialMsg = persistPartialDraft('cancelled');
        refreshLazyAdapterModel();
        const finalTelemetry = telemetryTracker.finalize(Date.now());
        this.repos.tasks.update(taskId, {
          telemetry: finalTelemetry,
          ...(partialMsg?.content ? { summary: partialMsg.content.slice(0, 200) } : {}),
          ...(handle?.allOutputArtifactIds.length
            ? { outputArtifactIds: [...handle.allOutputArtifactIds] }
            : {}),
        });
      }
      settled = true;
      this.approvals.denyAllForTask(taskId);
      if (handle) handle.closing = true;
      let uncertain = false;
      try {
        if (handle && completedNormally && !signal.aborted) {
          uncertain = await handle.receipts.finish(task, this.repos, signal);
        }
        const baseline = ctx?.baseline;
        if (pendingHandoff && !signal.aborted && completedNormally && !askedQuestions && baseline) {
          const existingArts = pendingHandoff.artifactIds.length > 0
            ? this.repos.artifacts.listByIds(pendingHandoff.artifactIds)
            : [];
          const hasDiffArtifact = existingArts.some(
            (a) => a.roomId === task.roomId && (a.type === 'git_diff' || a.type === 'file_snapshot'),
          );
          if (
            !hasDiffArtifact
            && ((baseline.kind === 'git' && baseline.finalSnapshot === undefined) || baseline.kind === 'non_git')
          ) {
            const fallbackDiff = await this.artifacts.captureGitDiff(
              task.roomId,
              taskId,
              task.agent,
              normalizedWorkspace,
              baseline,
            );
            if (fallbackDiff) {
              pendingHandoff.artifactIds = Array.from(
                new Set([...pendingHandoff.artifactIds, fallbackDiff.id]),
              );
              const existingOut = this.repos.tasks.getById(taskId)?.outputArtifactIds ?? [];
              updateTaskStatus({
                outputArtifactIds: Array.from(new Set([...existingOut, fallbackDiff.id])),
              });
            }
          }
        }
        if (baseline?.kind === 'git') {
          const snapshot = await this.artifacts.finishGitSnapshot(baseline);
          if (snapshot) {
            if (signal.aborted) this.repos.tasks.update(taskId, snapshot);
            else updateTaskStatus(snapshot);
          }
        }
      } catch (error) {
        uncertain = true;
        console.error('[l2y-server] Task finalization failed:', error);
      } finally {
        release();
      }
      if (blockedFeedback && !signal.aborted) {
        this.emitSystemFeedback(task.roomId, blockedFeedback, taskId);
      }
      if (!signal.aborted && completedNormally && !askedQuestions && !this.suppressAutoDrainRooms.has(task.roomId)) {
        const brake = pendingHandoff
          ? evaluateHandoffBrake(this.repos, taskId, pendingHandoff)
          : undefined;
        this.advanceRoom(task.roomId, pendingHandoff, uncertain, brake);
      }
    }
  }

  private advanceRoom(
    roomId: string,
    handoff?: AgentHandoff,
    uncertain = false,
    brake?: HandoffBrakeDecision,
  ): void {
    const next = this.continuations.next(roomId, handoff, uncertain, brake?.reason);
    if (handoff && next?.kind !== 'handoff') {
      this.bus.emit(roomId, {
        type: 'handoffs_updated',
        roomId,
        paused: this.repos.tasks.pausedHandoffs(roomId),
      });
    }
    if (uncertain) {
      this.emitSystemFeedback(roomId, '无法确认任务收尾或引导投递结果，请检查消息后再继续。');
    }
    if (this.isRoomBusy(roomId) || this.sendNowInFlightRooms.has(roomId)) return;
    try {
      if (next?.kind === 'queue') {
        this.dispatchQueuedRowNow(roomId, next.id);
      } else if (next?.kind === 'steer') {
        this.dispatchDeferredSteer(roomId, next);
      } else {
        const external = this.takeNextExternalWake(roomId);
        if (!external) {
          if (next?.kind === 'handoff') this.dispatchHandoffTask(roomId, next.handoff);
          else if (brake && !uncertain) this.emitSystemFeedback(roomId, brake.message, handoff?.sourceTaskId);
          return;
        }
        if (handoff && next?.kind === 'handoff') {
          this.repos.tasks.pauseHandoff(roomId, handoff, 'queue');
          this.bus.emit(roomId, {
            type: 'handoffs_updated',
            roomId,
            paused: this.repos.tasks.pausedHandoffs(roomId),
          });
        }
        const { room, trigger, customAgent, wake } = external;
        this.startTaskForExistingMessage(
          room, trigger, wake.targetAgent, customAgent, wake.inputArtifactIds, wake.prompt,
        );
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const label = next?.kind === 'queue'
        ? '排队消息未能自动发送'
        : next?.kind === 'steer'
          ? '引导消息未能自动续接发送'
          : '外部协作唤醒未能自动执行';
      this.emitSystemFeedback(roomId, `${label}：${reason}`);
    }
  }

  resumeHandoff(roomId: string, sourceTaskId: string): Task | undefined {
    if (this.isRoomBusy(roomId) || this.sendNowInFlightRooms.has(roomId)) return;
    const handoff = this.continuations.resumable(roomId, sourceTaskId, this.getMaxHandoffs());
    if (handoff) return this.dispatchHandoffTask(roomId, handoff, true);
  }

  dispatchHandoffTask(roomId: string, handoff: AgentHandoff, resume = false): Task | undefined {
    const dedupeKey = `${handoff.sourceTaskId}:${handoff.sourceMessageId}`;
    if (
      this.dispatchedHandoffs.has(dedupeKey)
      || this.repos.tasks.findByHandoffSource(handoff.sourceTaskId, handoff.sourceMessageId)
    ) {
      return undefined;
    }

    const nextTaskId = crypto.randomUUID();
    let roomMarkedActive = false;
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
        assertWorkspaceDirectory(normalizedWorkspace);
      }
      this.activeRoomIds.add(roomId);
      roomMarkedActive = true;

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
        ? this.repos.tasks.createContinuation(draft, { pausedTaskId: handoff.sourceTaskId })
        : this.repos.tasks.create(draft);

      this.dispatchedHandoffs.add(dedupeKey);
      if (resume) {
        this.bus.emit(roomId, {
          type: 'handoffs_updated',
          roomId,
          paused: this.repos.tasks.pausedHandoffs(roomId),
        });
      }
      this.bus.emit(roomId, { type: 'task_updated', task: nextTask });
      this.executeTask(nextTask, { handoffDepth: scopedHandoff.depth });
      return nextTask;
    } catch (error) {
      if (roomMarkedActive) this.activeRoomIds.delete(roomId);
      const reason = error instanceof Error ? error.message : String(error);
      this.emitSystemFeedback(
        roomId,
        `Handoff failed (${handoff.sourceAgent} -> @${handoff.targetAgent}): ${reason}`,
        handoff.sourceTaskId,
      );
      return undefined;
    }
  }

  async translateMessage(
    roomId: string,
    messageId: string,
    input: TranslateMessageInput,
  ): Promise<ChatMessage> {
    if (!this.utilityAi?.getStatus().configured) {
      throw new Error('请先在「设置 → 辅助 AI」中配置可用模型与密钥');
    }
    const room = this.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }
    const rawMsg = this.repos.messages.getById(messageId);
    if (!rawMsg || rawMsg.roomId !== roomId) {
      throw new Error(`Message not found: ${messageId}`);
    }

    const hydrated = hydrateLegacyPlanExitMessages(
      [rawMsg],
      () => this.repos.acpMessages.findExitPlansByRoom(roomId),
    )[0];

    if (input.target === 'reasoning') {
      const segments = hydrated.segments ? [...hydrated.segments] : undefined;
      if (segments?.length) {
        const targetIndex =
          input.segmentIndex !== undefined
            ? input.segmentIndex
            : segments.findIndex((seg) => seg.type === 'reasoning');
        const targetSeg = targetIndex >= 0 ? segments[targetIndex] : undefined;
        if (!targetSeg || targetSeg.type !== 'reasoning' || !targetSeg.content.trim()) {
          throw new Error('Reasoning content not found in message');
        }
        const key = reasoningTranslationKey(targetSeg.content);
        this.bus.emit(roomId, {
          type: 'translation_status',
          roomId,
          key,
          target: 'reasoning',
          status: 'running',
        });
        try {
          const translated = await this.utilityAi.translateReasoning(targetSeg.content, {
            force: input.force,
          });
          if (!translated) {
            this.bus.emit(roomId, {
              type: 'translation_status',
              roomId,
              key,
              target: 'reasoning',
              status: 'done',
            });
            return hydrated;
          }
          segments[targetIndex] = { ...targetSeg, translatedContent: translated };
          const reasoningTranslated = segments
            .filter((seg): seg is Extract<MessageSegment, { type: 'reasoning' }> => seg.type === 'reasoning')
            .map((seg) => seg.translatedContent?.trim() || '')
            .filter(Boolean)
            .join('\n\n');
          const updated = this.repos.messages.updateTranslations(messageId, {
            segments,
            ...(reasoningTranslated ? { reasoningTranslated } : {}),
          })!;
          this.bus.emit(roomId, { type: 'message_updated', message: updated });
          this.bus.emit(roomId, {
            type: 'translation_status',
            roomId,
            key,
            target: 'reasoning',
            status: 'done',
          });
          return updated;
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          this.bus.emit(roomId, {
            type: 'translation_status',
            roomId,
            key,
            target: 'reasoning',
            status: 'error',
            error: errorMsg.slice(0, 200),
          });
          throw err;
        }
      }

      if (!hydrated.reasoning?.trim()) {
        throw new Error('Reasoning content not found in message');
      }
      const key = reasoningTranslationKey(hydrated.reasoning);
      this.bus.emit(roomId, {
        type: 'translation_status',
        roomId,
        key,
        target: 'reasoning',
        status: 'running',
      });
      try {
        const translated = await this.utilityAi.translateReasoning(hydrated.reasoning, {
          force: input.force,
        });
        if (!translated) {
          this.bus.emit(roomId, {
            type: 'translation_status',
            roomId,
            key,
            target: 'reasoning',
            status: 'done',
          });
          return hydrated;
        }
        const updated = this.repos.messages.updateTranslations(messageId, {
          reasoningTranslated: translated,
        })!;
        this.bus.emit(roomId, { type: 'message_updated', message: updated });
        this.bus.emit(roomId, {
          type: 'translation_status',
          roomId,
          key,
          target: 'reasoning',
          status: 'done',
        });
        return updated;
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        this.bus.emit(roomId, {
          type: 'translation_status',
          roomId,
          key,
          target: 'reasoning',
          status: 'error',
          error: errorMsg.slice(0, 200),
        });
        throw err;
      }
    }

    const segments = hydrated.segments ? [...hydrated.segments] : [];
    let targetIndex = -1;
    if (input.toolCallId) {
      targetIndex = segments.findIndex(
        (seg) => seg.type === 'plan_exit' && seg.toolCallId === input.toolCallId,
      );
    } else if (input.segmentIndex !== undefined) {
      targetIndex = input.segmentIndex;
    } else {
      targetIndex = segments.findIndex((seg) => seg.type === 'plan_exit');
    }

    const targetSeg = targetIndex >= 0 ? segments[targetIndex] : undefined;
    if (!targetSeg || targetSeg.type !== 'plan_exit' || !targetSeg.plan.trim()) {
      throw new Error('Plan content not found in message');
    }

    const key = planTranslationKey(targetSeg.toolCallId);
    this.bus.emit(roomId, {
      type: 'translation_status',
      roomId,
      key,
      target: 'plan',
      status: 'running',
    });
    try {
      const translated = await this.utilityAi.translatePlan(targetSeg.plan, {
        force: input.force,
      });
      if (!translated) {
        this.bus.emit(roomId, {
          type: 'translation_status',
          roomId,
          key,
          target: 'plan',
          status: 'done',
        });
        return hydrated;
      }
      segments[targetIndex] = { ...targetSeg, translatedPlan: translated };
      const updated = this.repos.messages.updateTranslations(messageId, { segments })!;
      this.bus.emit(roomId, { type: 'message_updated', message: updated });
      this.bus.emit(roomId, {
        type: 'translation_status',
        roomId,
        key,
        target: 'plan',
        status: 'done',
      });
      return updated;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.bus.emit(roomId, {
        type: 'translation_status',
        roomId,
        key,
        target: 'plan',
        status: 'error',
        error: errorMsg.slice(0, 200),
      });
      throw err;
    }
  }

  async translateDraft(
    roomId: string,
    input: TranslateDraftInput,
  ): Promise<{ draft?: StreamingDraft; message?: ChatMessage }> {
    if (!this.utilityAi?.getStatus().configured) {
      throw new Error('请先在「设置 → 辅助 AI」中配置可用模型与密钥');
    }
    const room = this.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }

    const activeTaskId = this.getActiveTaskId(roomId);
    const activeHandle = activeTaskId ? this.runningTasks.get(activeTaskId) : undefined;
    const planSeg = activeHandle?.draft.segments?.find(
      (seg): seg is Extract<MessageSegment, { type: 'plan_exit' }> =>
        seg.type === 'plan_exit' && seg.toolCallId === input.toolCallId,
    );

    if (!planSeg) {
      // Fallback if the task finished right before the user clicked translate.
      const recent = this.repos.messages.listByRoom(roomId, 30);
      for (let i = recent.length - 1; i >= 0; i--) {
        const msg = recent[i];
        if (msg.segments?.some((seg) => seg.type === 'plan_exit' && seg.toolCallId === input.toolCallId)) {
          const updated = await this.translateMessage(roomId, msg.id, {
            target: 'plan',
            toolCallId: input.toolCallId,
            force: input.force,
          });
          return { message: updated };
        }
      }
      throw new Error('Plan content not found in active draft');
    }

    if (!planSeg.plan.trim()) {
      throw new Error('Plan content is empty');
    }

    const key = planTranslationKey(input.toolCallId);
    this.bus.emit(roomId, {
      type: 'translation_status',
      roomId,
      key,
      target: 'plan',
      status: 'running',
    });

    try {
      const translated = await this.utilityAi.translatePlan(planSeg.plan, {
        force: input.force,
      });
      if (!translated) {
        this.bus.emit(roomId, {
          type: 'translation_status',
          roomId,
          key,
          target: 'plan',
          status: 'done',
        });
        return { draft: this.getDraft(roomId) };
      }

      const currentHandle = activeTaskId ? this.runningTasks.get(activeTaskId) : undefined;
      if (currentHandle?.draft.segments) {
        const idx = currentHandle.draft.segments.findIndex(
          (seg) => seg.type === 'plan_exit' && seg.toolCallId === input.toolCallId && seg.plan === planSeg.plan,
        );
        if (idx >= 0) {
          const nextSegments = [...currentHandle.draft.segments];
          const current = nextSegments[idx];
          if (current.type === 'plan_exit') {
            nextSegments[idx] = { ...current, translatedPlan: translated };
            currentHandle.draft = {
              ...currentHandle.draft,
              segments: nextSegments,
            };
            this.bus.emit(roomId, {
              type: 'draft_updated',
              roomId,
              draft: currentHandle.draft,
            });
            this.bus.emit(roomId, {
              type: 'translation_status',
              roomId,
              key,
              target: 'plan',
              status: 'done',
            });
            return { draft: currentHandle.draft };
          }
        }
      }

      // If the task finished while translating, persist to the saved message.
      const recent = this.repos.messages.listByRoom(roomId, 20);
      for (let i = recent.length - 1; i >= 0; i--) {
        const msg = recent[i];
        if (!msg.segments?.length) continue;
        const idx = msg.segments.findIndex(
          (seg) => seg.type === 'plan_exit' && seg.toolCallId === input.toolCallId && seg.plan === planSeg.plan,
        );
        if (idx >= 0) {
          const nextSegments = [...msg.segments];
          const current = nextSegments[idx];
          if (current.type === 'plan_exit') {
            nextSegments[idx] = { ...current, translatedPlan: translated };
            const updated = this.repos.messages.updateTranslations(msg.id, {
              segments: nextSegments,
            });
            if (updated) {
              this.bus.emit(roomId, { type: 'message_updated', message: updated });
              this.bus.emit(roomId, {
                type: 'translation_status',
                roomId,
                key,
                target: 'plan',
                status: 'done',
              });
              return { message: updated };
            }
          }
        }
      }

      this.bus.emit(roomId, {
        type: 'translation_status',
        roomId,
        key,
        target: 'plan',
        status: 'done',
      });
      return {};
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.bus.emit(roomId, {
        type: 'translation_status',
        roomId,
        key,
        target: 'plan',
        status: 'error',
        error: errorMsg.slice(0, 200),
      });
      throw err;
    }
  }

  async generateRoomTitle(roomId: string): Promise<Room> {
    if (!this.utilityAi?.getStatus().configured) {
      throw new Error('请先在「设置 → 辅助 AI」中配置可用模型与密钥');
    }
    const room = this.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }

    const rawMessages = this.repos.messages.listByRoom(roomId, 30);
    const messages = hydrateLegacyPlanExitMessages(
      rawMessages,
      () => this.repos.acpMessages.findExitPlansByRoom(roomId),
    );
    const nonSystem = messages.filter((m) => m.senderType !== 'system');
    const activeTaskId = this.getActiveTaskId(roomId);
    const activeHandle = activeTaskId ? this.runningTasks.get(activeTaskId) : undefined;

    let latestPlan: string | undefined;
    if (activeHandle?.draft.segments) {
      for (let i = activeHandle.draft.segments.length - 1; i >= 0; i--) {
        const seg = activeHandle.draft.segments[i];
        if (seg.type === 'plan_exit' && seg.plan.trim()) {
          latestPlan = seg.plan;
          break;
        }
      }
    }
    if (!latestPlan) {
      for (let i = messages.length - 1; i >= 0 && !latestPlan; i--) {
        const segs = messages[i].segments ?? [];
        for (let j = segs.length - 1; j >= 0; j--) {
          const seg = segs[j];
          if (seg.type === 'plan_exit' && seg.plan.trim()) {
            latestPlan = seg.plan;
            break;
          }
        }
      }
    }

    if (nonSystem.length === 0 && !latestPlan) {
      throw new Error('当前会话暂无足够上下文用于生成标题');
    }

    const key = titleTranslationKey(roomId);
    this.bus.emit(roomId, {
      type: 'translation_status',
      roomId,
      key,
      target: 'title',
      status: 'running',
    });

    try {
      const title = await this.utilityAi.generateSessionTitle({
        workspacePath: room.workspacePath,
        messages: nonSystem,
        currentPrompt: activeHandle?.ctx.task.prompt,
        plan: latestPlan,
      });
      if (!title) {
        throw new Error('辅助 AI 未能生成有效标题');
      }
      const updated = this.repos.rooms.update(roomId, { title }, { titleSource: 'ai' });
      if (!updated) {
        throw new Error(`Room not found: ${roomId}`);
      }
      this.bus.emit(roomId, { type: 'room_updated', room: updated });
      this.bus.emit(roomId, {
        type: 'translation_status',
        roomId,
        key,
        target: 'title',
        status: 'done',
      });
      return updated;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.bus.emit(roomId, {
        type: 'translation_status',
        roomId,
        key,
        target: 'title',
        status: 'error',
        error: errorMsg.slice(0, 200),
      });
      throw err;
    }
  }
}
