import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentHandoff,
  AgentKind,
  Artifact,
  BtwState,
  ChatMessage,
  Persona,
  PluginAgent,
  QueuedMessage,
  Room,
  StreamingDraft,
  Task,
} from '@l2y/shared';
import type { AdapterRegistry, AdapterRunContext } from '../../adapters/types.js';
import type { Repositories } from '../../db/repos.js';
import { extractSlashSkillInvocation } from '../../skills/loader.js';
import type { AgyQuotaGuard } from '../agy-quota-guard.js';
import type { ApprovalGate } from '../approvals.js';
import type { ArtifactStore } from '../artifacts.js';
import type { Continuations, SteerReceipts } from '../collab/continuations.js';
import type { HandoffBrakeDecision } from '../collab/handoff-guard.js';
import type { RoomEventBus } from '../events.js';
import { resolvePersonalCapabilities } from '../personal-capabilities.js';
import { resolveMaxHandoffs } from '../provider-settings.js';
import type { SafetyGuardService } from '../safety-engine.js';
import type { UtilityAiService } from '../utility-ai.js';

export type SendQueuedNowResult =
  | { mode: 'steered'; userMessage: ChatMessage; task: Task }
  | { mode: 'dispatched'; userMessage: ChatMessage; task: Task }
  | { mode: 'interrupted_and_dispatched'; userMessage: ChatMessage; task: Task };

export interface RunningTaskHandle {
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

export interface PendingExternalWake {
  shareId: string;
  guestId: string;
  messageId: string;
  targetAgent: AgentKind;
  customAgentId?: string;
  inputArtifactIds: string[];
  prompt: string;
}

export interface BtwThreadEntry {
  state: BtwState;
  controller?: AbortController;
}

export interface HubContext {
  readonly repos: Repositories;
  readonly bus: RoomEventBus;
  readonly approvals: ApprovalGate;
  readonly artifacts: ArtifactStore;
  readonly adapters: AdapterRegistry;
  readonly callbackUrl: string;
  readonly maxHandoffsOverride?: number;
  readonly utilityAi?: UtilityAiService;
  readonly safetyGuard?: SafetyGuardService;
  readonly dataDir?: string;
  readonly agyQuotaGuard?: AgyQuotaGuard;
  readonly continuations: Continuations;
  readonly runningTasks: Map<string, RunningTaskHandle>;
  readonly roomBtwThreads: Map<string, Map<string, BtwThreadEntry>>;
  readonly activeRoomIds: Set<string>;
  readonly dispatchedHandoffs: Set<string>;
  readonly suppressAutoDrainRooms: Set<string>;
  readonly sendNowInFlightRooms: Set<string>;
  readonly autoTitleInFlightRooms: Set<string>;
  readonly pendingExternalWakes: Map<string, PendingExternalWake[]>;
  advanceRoom: (
    roomId: string,
    handoff?: AgentHandoff,
    uncertain?: boolean,
    brake?: HandoffBrakeDecision,
  ) => void;
}

export function assertWorkspaceDirectory(workspacePath: string): void {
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

export function isHousekeepingSlashPrompt(prompt: string): boolean {
  const stripped = prompt
    .trim()
    .replace(/^@(?:codex|agy|personal)(?:\s+|[：:]\s*|[,，]\s*)/i, '')
    .trim();
  return /^\/(?:status|diff|compact|clear|help|model|models|cost|usage|context)(?:\s|$)/i.test(stripped);
}

export function extractDraftSafetyContext(draft: StreamingDraft): {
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

export function resolveRoomPersona(ctx: HubContext, room: Room): Persona | undefined {
  const defaultPersonaId = ctx.repos.settings.get('defaultPersonaId') ?? 'default-personal';
  return (
    ctx.repos.personas.getById(room.defaultPersonaId)
    ?? ctx.repos.personas.getById(defaultPersonaId)
    ?? ctx.repos.personas.list()[0]
  );
}

export function resolvePluginSkillRefsForPrompt(
  ctx: HubContext,
  room: Room,
  content: string,
  pluginAgent: PluginAgent | undefined,
): string[] {
  const persona = resolveRoomPersona(ctx, room);
  const capabilities = resolvePersonalCapabilities({
    workspacePath: room.workspacePath || undefined,
    persona,
    pluginAgent,
    repos: ctx.repos,
    dataDir: ctx.dataDir,
  });
  const match = extractSlashSkillInvocation(content, capabilities.skills);
  if (match && match.skill.source === 'plugin') {
    return [match.skill.id];
  }
  return [];
}

export function getMaxHandoffs(ctx: HubContext): number {
  return ctx.maxHandoffsOverride ?? resolveMaxHandoffs(ctx.repos.settings);
}

export function getRecentUserTurns(ctx: HubContext, roomId: string): string[] {
  return ctx.repos.messages
    .listByRoom(roomId)
    .filter((msg) => msg.senderType === 'user' && msg.content.trim())
    .slice(-4)
    .map((msg) => msg.content.trim().slice(0, 240));
}

export function getActiveTaskId(ctx: HubContext, roomId: string): string | undefined {
  for (const [taskId, handle] of ctx.runningTasks.entries()) {
    if (handle.ctx.task.roomId === roomId) return taskId;
  }
  return undefined;
}

export function getDraftOp(ctx: HubContext, roomId: string): StreamingDraft | undefined {
  for (const handle of ctx.runningTasks.values()) {
    if (handle.ctx.task.roomId === roomId) return handle.draft;
  }
  return undefined;
}

export function isRoomBusyOp(ctx: HubContext, roomId: string): boolean {
  return ctx.activeRoomIds.has(roomId) || getDraftOp(ctx, roomId) !== undefined;
}

export function emitQueueUpdated(ctx: HubContext, roomId: string): QueuedMessage[] {
  const queuedMessages = ctx.repos.queuedMessages.listByRoom(roomId);
  ctx.bus.emit(roomId, {
    type: 'queue_updated',
    roomId,
    queuedMessages,
  });
  return queuedMessages;
}

export function emitSystemFeedback(
  ctx: HubContext,
  roomId: string,
  content: string,
  taskId?: string,
): void {
  const message = ctx.repos.messages.create({
    roomId,
    senderType: 'system',
    senderName: 'system',
    content,
    taskId,
    artifactIds: [],
  });
  ctx.bus.emit(roomId, { type: 'message_created', message });
}

export function resolveRoomInputArtifacts(
  ctx: HubContext,
  roomId: string,
  artifactIds: string[],
): Artifact[] {
  if (artifactIds.length === 0) return [];
  const byId = new Map(ctx.repos.artifacts.listByIds(artifactIds).map((a) => [a.id, a]));
  return artifactIds.flatMap((id) => {
    const artifact = byId.get(id);
    return artifact?.roomId === roomId ? [artifact] : [];
  });
}

export function resolveTargetAgentOp(content: string, explicitTarget?: AgentKind): AgentKind {
  if (explicitTarget) return explicitTarget;
  const trimmed = content.trim();
  if (/^@codex\b/i.test(trimmed)) return 'codex';
  if (/^@agy\b/i.test(trimmed)) return 'agy';
  return 'personal';
}

export function resolvePluginAgentTargetOp(
  ctx: HubContext,
  content: string,
  explicitTarget?: AgentKind,
  explicitCustomAgentId?: string,
  room?: Room,
): PluginAgent | undefined {
  const capabilities = resolvePersonalCapabilities({
    workspacePath: room?.workspacePath || undefined,
    persona: room ? resolveRoomPersona(ctx, room) : undefined,
    repos: ctx.repos,
    dataDir: ctx.dataDir,
  });

  if (explicitCustomAgentId) {
    const found = capabilities.pluginAgents.find((a) => a.id === explicitCustomAgentId);
    if (!found) {
      throw new Error(
        `Plugin agent not found, disabled, or not authorized for this workspace/persona: ${explicitCustomAgentId}`,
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
  const found = capabilities.pluginAgents.find((a) => a.slug.toLowerCase() === slug);
  if (found) return found;
  const conflict = capabilities.conflicts.find(
    (c) => c.kind === 'agent' && c.slug.toLowerCase() === slug,
  );
  if (conflict) {
    throw new Error(
      `插件智能体 "@${slug}" 因与内置或插件智能体冲突已暂停（${conflict.conflictingLabel}），请在「设置 → 插件」中解决冲突。`,
    );
  }
  return undefined;
}

export function resolveAndValidateTarget(
  ctx: HubContext,
  room: Room,
  content: string,
  targetAgent?: AgentKind,
  customAgentId?: string,
): { targetAgent: AgentKind; pluginAgent?: PluginAgent } {
  const pluginAgent = resolvePluginAgentTargetOp(ctx, content, targetAgent, customAgentId, room);
  const resolved = pluginAgent ? 'personal' : resolveTargetAgentOp(content, targetAgent);
  if (!room.workspacePath && resolved !== 'personal') {
    throw new Error(`Bind a local project workspace folder before using @${resolved}.`);
  }
  if (!room.participants.includes(resolved)) {
    throw new Error(`Agent "${resolved}" is not enabled in room "${room.title}"`);
  }
  return { targetAgent: resolved, pluginAgent };
}
