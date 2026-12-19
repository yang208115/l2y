import type { AgentEvent, ChatMessage, MessageSegment, StreamingDraft, StreamingToolCall, Task } from './types.js';

const LARGE_INPUT_BODY_KEYS = new Set(['content', 'oldText', 'newText', 'Target', 'Replacement', 'diff']);
const IGNORED_SHELL_INPUT_KEYS = new Set(['WaitMsBeforeAsync', 'NotificationTimeoutSeconds', 'IsDaemon']);
const SHELL_TOOL_NAMES = new Set(['run_command', 'command_execution', 'shell', 'bash', 'exec_command']);
const COMMAND_TOOL_REGEX = /(?:^|_)(?:run_command|command_execution|bash|shell|exec_command)(?:_|$)/i;

export function isShellToolName(toolName: string): boolean {
  return SHELL_TOOL_NAMES.has(toolName) || COMMAND_TOOL_REGEX.test(toolName);
}

export const MAX_TOOL_OUTPUT_CHARS = 4000;
export const MAX_TOOL_INPUT_DETAIL_CHARS = 32_000;

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function reasoningTranslationKey(content: string): string {
  return `reasoning:${fnv1aHex(content)}:${content.length}`;
}

export function planTranslationKey(toolCallId: string): string {
  return `plan:${toolCallId}`;
}

export function titleTranslationKey(roomId: string): string {
  return `title:${roomId}`;
}

/** Normalize line endings and keep the tail of a tool output within maxChars. */
export function truncateToolOutput(text: string, maxChars = MAX_TOOL_OUTPUT_CHARS): string {
  const normalized = text.replace(/\r+\n/g, '\n').replace(/\r+$/g, '');
  if (normalized.length <= maxChars) return normalized;
  const omitted = normalized.length - maxChars;
  return `... (前 ${omitted} 字符已省略)\n${normalized.slice(-maxChars)}`;
}

/** Summarize Codex `file_change` / `fileChange` entry lists concisely without exposing full diffs. */
export function summarizeFileChanges(changes: readonly unknown[]): string | undefined {
  if (changes.length === 0) return undefined;
  const entries: string[] = [];
  for (const raw of changes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const item = raw as Record<string, unknown>;
    if (typeof item.path !== 'string' || !item.path.trim()) return undefined;
    let kind = '';
    if (typeof item.kind === 'string') {
      kind = item.kind.trim();
    } else if (item.kind && typeof item.kind === 'object' && !Array.isArray(item.kind)) {
      const k = (item.kind as Record<string, unknown>).type;
      if (typeof k === 'string') kind = k.trim();
    }
    entries.push(kind ? `${kind} ${item.path.trim()}` : item.path.trim());
  }
  const head = entries.slice(0, 3).join(', ');
  const combined = entries.length > 3 ? `${head} (+${entries.length - 3})` : head;
  return combined.length > 240 ? `${combined.slice(0, 239)}…` : combined;
}

function sanitizeDetailEntry(value: unknown, isShellTool: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDetailEntry(item, false));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const record = value as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const [key, itemVal] of Object.entries(record)) {
    if (itemVal === undefined || itemVal === null || itemVal === '') continue;
    if (isShellTool && IGNORED_SHELL_INPUT_KEYS.has(key)) continue;
    if (LARGE_INPUT_BODY_KEYS.has(key) && typeof itemVal === 'string' && itemVal.length > 2000) {
      cleaned[key] = `<${itemVal.length} chars>`;
    } else if (key === 'changes' && Array.isArray(itemVal)) {
      cleaned[key] = itemVal.map((entry) => sanitizeDetailEntry(entry, false));
    } else {
      cleaned[key] = itemVal;
    }
  }
  return cleaned;
}

/** Summarize tool arguments concisely for timeline/trace display without duplicating large file bodies. */
export function summarizeToolInput(input: unknown, toolName?: string): string | undefined {
  if (input === null || input === undefined) return undefined;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    return trimmed ? trimmed.slice(0, 200) : undefined;
  }
  if (Array.isArray(input)) {
    const fileSummary = summarizeFileChanges(input);
    if (fileSummary) return fileSummary;
    if (input.length === 0) return undefined;
    if (input.every((item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')) {
      const joined = input.map((item) => String(item).replace(/\s+/g, ' ').trim()).filter(Boolean).join(', ');
      if (!joined) return undefined;
      return joined.length > 240 ? `${joined.slice(0, 239)}…` : joined;
    }
    try {
      const serialized = JSON.stringify(input);
      if (serialized) {
        return serialized.length > 240 ? `${serialized.slice(0, 239)}…` : serialized;
      }
    } catch {
      /* Fall back to item count summary. */
    }
    return `[${input.length} items]`;
  }
  if (typeof input !== 'object') {
    return String(input).slice(0, 200);
  }

  const record = input as Record<string, unknown>;
  const rawCommand = record.CommandLine ?? record.command ?? record.cmd;
  const normalizedCommand =
    typeof rawCommand === 'string'
      ? rawCommand
      : Array.isArray(rawCommand) && rawCommand.length > 0 && rawCommand.every((part) => typeof part === 'string')
        ? rawCommand.join(' ')
        : undefined;
  if (typeof normalizedCommand === 'string' && normalizedCommand.trim()) {
    const compactCmd = normalizedCommand.replace(/\s+/g, ' ').trim();
    const rawSummary = typeof record.toolSummary === 'string' ? record.toolSummary.replace(/\s+/g, ' ').trim() : '';
    const combined = rawSummary ? `${rawSummary} · ${compactCmd}` : compactCmd;
    return combined.length > 240 ? `${combined.slice(0, 239)}…` : combined;
  }

  if (Array.isArray(record.changes)) {
    const fileSummary = summarizeFileChanges(record.changes);
    if (fileSummary) return fileSummary;
  }

  const isShellTool = Boolean(toolName && isShellToolName(toolName));
  const parts: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || value === null || value === '') continue;
    if (isShellTool && IGNORED_SHELL_INPUT_KEYS.has(key)) continue;
    if (LARGE_INPUT_BODY_KEYS.has(key) && typeof value === 'string') {
      parts.push(`${key}=<${value.length} chars>`);
    } else if (typeof value === 'string') {
      const compact = value.replace(/\s+/g, ' ').trim();
      if (!compact) continue;
      parts.push(`${key}=${JSON.stringify(compact.length > 80 ? `${compact.slice(0, 80)}…` : compact)}`);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      parts.push(`${key}=${String(value)}`);
    } else if (Array.isArray(value)) {
      parts.push(`${key}=[${value.length} items]`);
    } else {
      parts.push(`${key}={…}`);
    }
  }

  if (parts.length === 0) return undefined;
  const joined = parts.join(', ');
  return joined.length > 240 ? `${joined.slice(0, 239)}…` : joined;
}

function capInputDetail(text: string, maxChars = MAX_TOOL_INPUT_DETAIL_CHARS): string {
  const normalized = text.replace(/\r+\n/g, '\n').replace(/\r+$/g, '').trim();
  if (normalized.length <= maxChars) return normalized;
  const omitted = normalized.length - maxChars;
  return `${normalized.slice(0, maxChars)}\n... (后 ${omitted} 字符已省略)`;
}

/** Extract the full, untruncated command or tool arguments for dedicated detail modal inspection. */
export function extractToolInputDetail(input: unknown, toolName?: string): string | undefined {
  if (input === null || input === undefined) return undefined;
  if (typeof input === 'string') {
    const detail = capInputDetail(input);
    return detail || undefined;
  }
  if (Array.isArray(input)) {
    if (input.length === 0) return undefined;
    try {
      const cleaned = sanitizeDetailEntry(input, false);
      const serialized = JSON.stringify(cleaned, null, 2);
      const detail = capInputDetail(serialized);
      return detail || undefined;
    } catch {
      return undefined;
    }
  }
  if (typeof input !== 'object') {
    const detail = capInputDetail(String(input));
    return detail || undefined;
  }

  const record = input as Record<string, unknown>;
  const rawCommand = record.CommandLine ?? record.command ?? record.cmd;
  if (typeof rawCommand === 'string' && rawCommand.trim()) {
    const detail = capInputDetail(rawCommand);
    return detail || undefined;
  }
  if (
    Array.isArray(rawCommand) &&
    rawCommand.length > 0 &&
    rawCommand.every((part) => typeof part === 'string')
  ) {
    const detail = capInputDetail(rawCommand.join(' '));
    return detail || undefined;
  }

  const isShellTool = Boolean(toolName && isShellToolName(toolName));
  const cleaned = sanitizeDetailEntry(record, isShellTool) as Record<string, unknown>;
  if (Object.keys(cleaned).length === 0) return undefined;
  try {
    const serialized = JSON.stringify(cleaned, null, 2);
    const detail = capInputDetail(serialized);
    return detail || undefined;
  } catch {
    return undefined;
  }
}

export function startDraft({ id, startedAt, agent, status }: Task): StreamingDraft {
  return {
    taskId: id,
    startedAt,
    agent,
    status,
    content: '',
    reasoning: '',
    reasoningDurationMs: 0,
    toolCalls: [],
    segments: [],
  };
}

function closeActiveReasoning(draft: StreamingDraft, now: number): StreamingDraft {
  const segments = draft.segments ? [...draft.segments] : [];
  let updatedSegments = false;
  const last = segments.at(-1);
  if (last?.type === 'reasoning' && last.startedAt !== undefined) {
    segments[segments.length - 1] = {
      type: 'reasoning',
      content: last.content,
      ...(last.translatedContent ? { translatedContent: last.translatedContent } : {}),
      durationMs: last.durationMs + Math.max(0, now - last.startedAt),
    };
    updatedSegments = true;
  }

  if (draft.reasoningStart === undefined && !updatedSegments) {
    return draft;
  }

  return {
    ...draft,
    ...(draft.reasoningStart !== undefined
      ? {
          reasoningDurationMs: draft.reasoningDurationMs + Math.max(0, now - draft.reasoningStart),
          reasoningStart: undefined,
        }
      : {}),
    ...(updatedSegments ? { segments } : {}),
  };
}

function joinBlocks(existing: string, incoming: string): string {
  if (!existing) return incoming;
  if (!incoming) return existing;
  if (existing.endsWith('\n') || incoming.startsWith('\n')) {
    return existing + incoming;
  }
  return `${existing}\n\n${incoming}`;
}

// The server and the live timeline must agree about which intervals count as reasoning.
export function advanceDraft(prev: StreamingDraft, event: AgentEvent, now: number): StreamingDraft {
  if (event.type === 'reasoning_delta') {
    const segments = prev.segments ? [...prev.segments] : [];
    const last = segments.at(-1);
    if (last?.type === 'reasoning' && last.startedAt !== undefined) {
      segments[segments.length - 1] = {
        ...last,
        content: last.content + event.delta,
      };
    } else {
      segments.push({
        type: 'reasoning',
        content: event.delta,
        durationMs: 0,
        startedAt: now,
      });
    }

    const reasoning = prev.reasoningStart === undefined
      ? joinBlocks(prev.reasoning, event.delta)
      : prev.reasoning + event.delta;

    return {
      ...prev,
      reasoningStart: prev.reasoningStart ?? now,
      reasoning,
      segments,
      ...(prev.status !== 'waiting_approval' ? { status: 'running', statusDetail: undefined } : {}),
    };
  }

  if (event.type === 'telemetry_updated') {
    return {
      ...prev,
      telemetry: event.telemetry,
    };
  }

  const draft = closeActiveReasoning(prev, now);
  switch (event.type) {
    case 'status':
      return { ...draft, status: event.status, statusDetail: event.detail };
    case 'text_delta': {
      const segments = draft.segments ? [...draft.segments] : [];
      const last = segments.at(-1);
      let content: string;
      if (last?.type === 'text' && !event.newSegment) {
        segments[segments.length - 1] = {
          type: 'text',
          content: last.content + event.delta,
        };
        content = draft.content + event.delta;
      } else {
        segments.push({ type: 'text', content: event.delta });
        content = joinBlocks(draft.content, event.delta);
      }
      const waitingApproval = draft.status === 'waiting_approval';
      return {
        ...draft,
        content,
        segments,
        status: waitingApproval ? 'waiting_approval' : 'running',
        ...(waitingApproval ? {} : { statusDetail: undefined }),
      };
    }
    case 'tool_start':
    case 'tool_output':
    case 'tool_end': {
      const { toolCallId, toolName } = event;
      const toolCalls = [...draft.toolCalls];
      const index = toolCalls.findIndex((call) => call.toolCallId === toolCallId);
      if (index >= 0 && event.type === 'tool_start') return draft;

      const segments = draft.segments ? [...draft.segments] : [];
      if (event.type === 'tool_start') {
        const inputSummary = summarizeToolInput(event.input, toolName);
        const rawInputDetail = extractToolInputDetail(event.input, toolName);
        const inputDetail = rawInputDetail && rawInputDetail !== inputSummary ? rawInputDetail : undefined;
        const entry: StreamingToolCall = {
          toolCallId,
          toolName,
          status: 'running',
          startedAt: now,
          ...(inputSummary ? { inputSummary } : {}),
          ...(inputDetail ? { inputDetail } : {}),
        };
        toolCalls[index < 0 ? toolCalls.length : index] = entry;

        const lastSeg = segments.at(-1);
        if (lastSeg?.type === 'tools') {
          segments[segments.length - 1] = {
            type: 'tools',
            calls: [...lastSeg.calls, entry],
          };
        } else {
          segments.push({ type: 'tools', calls: [entry] });
        }
      } else if (event.type === 'tool_output') {
        const existing = index >= 0 ? toolCalls[index] : undefined;
        const rawOutput = event.mode === 'append'
          ? `${existing?.outputSummary ?? ''}${event.output}`
          : event.output;
        const outputSummary = truncateToolOutput(rawOutput, MAX_TOOL_OUTPUT_CHARS);
        const nextEntry: StreamingToolCall = existing
          ? { ...existing, outputSummary }
          : {
              toolCallId,
              toolName,
              status: 'running',
              startedAt: now,
              outputSummary,
            };
        toolCalls[index < 0 ? toolCalls.length : index] = nextEntry;

        let updatedSegment = false;
        for (let i = segments.length - 1; i >= 0; i--) {
          const seg = segments[i];
          if (seg.type !== 'tools') continue;
          const callIdx = seg.calls.findIndex((call) => call.toolCallId === toolCallId);
          if (callIdx >= 0) {
            const nextCalls = [...seg.calls];
            const prevCall = nextCalls[callIdx];
            const prevSegOutput = prevCall.outputSummary ?? existing?.outputSummary ?? '';
            const segOutput = event.mode === 'append'
              ? truncateToolOutput(`${prevSegOutput}${event.output}`, MAX_TOOL_OUTPUT_CHARS)
              : outputSummary;
            nextCalls[callIdx] = {
              ...prevCall,
              outputSummary: segOutput,
            };
            segments[i] = { type: 'tools', calls: nextCalls };
            updatedSegment = true;
            break;
          }
        }
        if (!updatedSegment) {
          const lastSeg = segments.at(-1);
          if (lastSeg?.type === 'tools') {
            segments[segments.length - 1] = {
              type: 'tools',
              calls: [...lastSeg.calls, nextEntry],
            };
          } else {
            segments.push({ type: 'tools', calls: [nextEntry] });
          }
        }
      } else {
        const existing = index >= 0 ? toolCalls[index] : undefined;
        const outputSummary = event.outputSummary
          ? truncateToolOutput(event.outputSummary)
          : (existing?.outputSummary ?? '');
        const finishedEntry: StreamingToolCall = {
          toolCallId,
          toolName,
          status: event.isError ? 'error' : 'completed',
          ...(existing?.startedAt !== undefined ? { startedAt: existing.startedAt } : {}),
          finishedAt: now,
          ...(existing?.inputSummary ? { inputSummary: existing.inputSummary } : {}),
          ...(existing?.inputDetail ? { inputDetail: existing.inputDetail } : {}),
          outputSummary,
        };
        toolCalls[index < 0 ? toolCalls.length : index] = finishedEntry;

        let updatedSegment = false;
        for (let i = segments.length - 1; i >= 0; i--) {
          const seg = segments[i];
          if (seg.type !== 'tools') continue;
          const callIdx = seg.calls.findIndex((call) => call.toolCallId === toolCallId);
          if (callIdx >= 0) {
            const nextCalls = [...seg.calls];
            const prevCall = nextCalls[callIdx];
            nextCalls[callIdx] = {
              ...finishedEntry,
              ...(prevCall.startedAt !== undefined ? { startedAt: prevCall.startedAt } : {}),
              ...(prevCall.inputSummary ? { inputSummary: prevCall.inputSummary } : {}),
              ...(prevCall.inputDetail ? { inputDetail: prevCall.inputDetail } : {}),
            };
            segments[i] = { type: 'tools', calls: nextCalls };
            updatedSegment = true;
            break;
          }
        }
        if (!updatedSegment) {
          const lastSeg = segments.at(-1);
          if (lastSeg?.type === 'tools') {
            segments[segments.length - 1] = {
              type: 'tools',
              calls: [...lastSeg.calls, finishedEntry],
            };
          } else {
            segments.push({ type: 'tools', calls: [finishedEntry] });
          }
        }
      }
      return {
        ...draft,
        toolCalls,
        segments,
        ...(draft.status !== 'waiting_approval' ? { status: 'running', statusDetail: undefined } : {}),
      };
    }
    case 'steps_updated':
      return { ...draft, steps: event.steps };
    case 'questions_asked':
      return { ...draft, questions: event.prompt };
    case 'plan_exited': {
      const segments = draft.segments ? [...draft.segments] : [];
      const existingIdx = segments.findIndex(
        (seg) => seg.type === 'plan_exit' && seg.toolCallId === event.toolCallId,
      );
      if (existingIdx >= 0) {
        const existing = segments[existingIdx];
        if (existing.type === 'plan_exit' && event.plan && event.plan !== existing.plan) {
          segments[existingIdx] = {
            type: 'plan_exit',
            toolCallId: event.toolCallId,
            plan: event.plan,
          };
        }
      } else {
        segments.push({
          type: 'plan_exit',
          toolCallId: event.toolCallId,
          plan: event.plan,
        });
      }
      return {
        ...draft,
        segments,
        ...(draft.status !== 'waiting_approval' ? { status: 'running', statusDetail: undefined } : {}),
      };
    }
    default:
      return draft;
  }
}

export function resolveCompletedText(
  draft: StreamingDraft,
  eventFinalText: string,
  fallbackLastMessage?: string,
): string {
  const textSegments = (draft.segments ?? []).filter(
    (seg): seg is Extract<MessageSegment, { type: 'text' }> =>
      seg.type === 'text' && seg.content.trim().length > 0,
  );
  if (textSegments.length >= 2) {
    const rawConcat = textSegments.map((seg) => seg.content).join('');
    if (!eventFinalText || eventFinalText === rawConcat || eventFinalText === draft.content) {
      return textSegments.map((seg) => seg.content.trim()).filter(Boolean).join('\n\n');
    }
  }
  return eventFinalText || draft.content || fallbackLastMessage || '';
}

export function finalizeDraftSegments(
  draft: StreamingDraft,
  finalText: string,
  now: number,
): MessageSegment[] | undefined {
  const closed = closeActiveReasoning(draft, now);
  const cleaned: MessageSegment[] = [];

  for (const seg of closed.segments ?? []) {
    if (seg.type === 'reasoning') {
      if (!seg.content) continue;
      cleaned.push({
        type: 'reasoning',
        content: seg.content,
        ...(seg.translatedContent ? { translatedContent: seg.translatedContent } : {}),
        durationMs: seg.durationMs,
      });
    } else if (seg.type === 'tools') {
      const completedCalls = seg.calls.filter((call) => call.status !== 'running');
      if (completedCalls.length === 0) continue;
      cleaned.push({ type: 'tools', calls: completedCalls });
    } else if (seg.type === 'plan_exit') {
      cleaned.push({
        type: 'plan_exit',
        toolCallId: seg.toolCallId,
        plan: seg.plan,
        ...(seg.translatedPlan ? { translatedPlan: seg.translatedPlan } : {}),
      });
    } else if (seg.type === 'text') {
      if (!seg.content) continue;
      cleaned.push({ type: 'text', content: seg.content });
    }
  }

  const hasTrace = cleaned.some(
    (seg) => seg.type === 'reasoning' || seg.type === 'tools' || seg.type === 'plan_exit',
  );
  const hasText = cleaned.some((seg) => seg.type === 'text');
  if (hasTrace && !hasText && finalText.trim().length > 0) {
    cleaned.push({ type: 'text', content: finalText });
  }

  return cleaned.length > 0 ? cleaned : undefined;
}

export interface IndexedMessageSegment {
  segment: MessageSegment;
  index: number;
}

export interface ExecutionProcessSummary {
  reportCount: number;
  toolCallCount: number;
  reasoningCount: number;
  reasoningDurationMs: number;
  planCount: number;
  hasToolError: boolean;
}

export interface PartitionedTurnSegments {
  processSegments: IndexedMessageSegment[];
  visibleSegments: IndexedMessageSegment[];
  processSummary?: ExecutionProcessSummary;
  finalText?: string;
}

/**
 * Partition a completed assistant turn's segments into collapsible execution-period
 * process (intermediate progress reports, reasoning, tools, plans) and the final reply.
 */
export function partitionTurnSegments(
  segments: readonly MessageSegment[],
  options?: {
    collapseProcess?: boolean;
    cleanText?: (text: string) => string;
  },
): PartitionedTurnSegments {
  const indexed: IndexedMessageSegment[] = segments.map((segment, index) => ({ segment, index }));
  if (!options?.collapseProcess || indexed.length === 0) {
    return { processSegments: [], visibleSegments: indexed };
  }

  const getCleanText = (content: string) =>
    (options?.cleanText ? options.cleanText(content) : content).trim();

  let lastTextIdx = -1;
  for (let i = indexed.length - 1; i >= 0; i--) {
    const seg = indexed[i].segment;
    if (seg.type === 'text' && getCleanText(seg.content).length > 0) {
      lastTextIdx = i;
      break;
    }
  }
  if (lastTextIdx <= 0) {
    return { processSegments: [], visibleSegments: indexed };
  }

  const trailing = indexed.slice(lastTextIdx + 1);
  const continuedAfterLastText = trailing.some(({ segment }) => {
    if (segment.type === 'plan_exit') return true;
    if (segment.type === 'reasoning') return segment.content.trim().length > 0;
    if (segment.type === 'tools') {
      return segment.calls.some((call) => call.toolName !== 'exit_plan_mode');
    }
    return false;
  });
  if (continuedAfterLastText) {
    return { processSegments: [], visibleSegments: indexed };
  }

  const candidateProcess = indexed.slice(0, lastTextIdx);
  let reportCount = 0;
  let toolCallCount = 0;
  let reasoningCount = 0;
  let reasoningDurationMs = 0;
  let planCount = 0;
  let hasToolError = false;
  let meaningfulBlockCount = 0;

  for (const { segment } of candidateProcess) {
    if (segment.type === 'text') {
      if (getCleanText(segment.content).length > 0) {
        reportCount++;
        meaningfulBlockCount++;
      }
    } else if (segment.type === 'tools') {
      const visibleCalls = segment.calls.filter((call) => call.toolName !== 'exit_plan_mode');
      if (visibleCalls.length > 0) {
        toolCallCount += visibleCalls.length;
        meaningfulBlockCount++;
        if (visibleCalls.some((call) => call.status === 'error')) {
          hasToolError = true;
        }
      }
    } else if (segment.type === 'reasoning') {
      if (segment.content.trim().length > 0) {
        reasoningCount++;
        reasoningDurationMs += segment.durationMs;
        meaningfulBlockCount++;
      }
    } else if (segment.type === 'plan_exit') {
      planCount++;
      meaningfulBlockCount++;
    }
  }

  const shouldCollapse =
    reportCount >= 1 || (meaningfulBlockCount >= 3 && (toolCallCount > 0 || planCount > 0));
  if (!shouldCollapse) {
    return { processSegments: [], visibleSegments: indexed };
  }

  const finalSegment = indexed[lastTextIdx].segment;
  const finalText = finalSegment.type === 'text' ? getCleanText(finalSegment.content) : undefined;

  return {
    processSegments: candidateProcess,
    visibleSegments: indexed.slice(lastTextIdx),
    processSummary: {
      reportCount,
      toolCallCount,
      reasoningCount,
      reasoningDurationMs,
      planCount,
      hasToolError,
    },
    finalText,
  };
}

export interface SteerSplitFlushed {
  content: string;
  rawContent: string;
  reasoning?: string;
  reasoningTranslated?: string;
  reasoningDurationMs?: number;
  toolCalls: NonNullable<ChatMessage['toolCalls']>;
  segments?: MessageSegment[];
  questions?: StreamingDraft['questions'];
}

/**
 * Split an active StreamingDraft at a mid-turn steering checkpoint:
 * - Returns `flushed: null` when no completed pre-steer content/reasoning/tools exist.
 * - Otherwise extracts completed pre-steer content into `flushed` and returns a clean `nextDraft`
 *   retaining only still-running tool calls (and steps) for the post-steer continuation.
 */
export function splitDraftAtSteer(
  draft: StreamingDraft,
  now: number,
): { flushed: SteerSplitFlushed | null; nextDraft: StreamingDraft } {
  const closed = closeActiveReasoning(draft, now);
  const flushedText = resolveCompletedText(closed, '');

  const completedCalls: NonNullable<ChatMessage['toolCalls']> = [];
  const runningCalls: StreamingToolCall[] = [];
  for (const call of closed.toolCalls) {
    if (call.status === 'running') {
      runningCalls.push(call);
    } else {
      completedCalls.push({
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        status: call.status,
        ...(call.inputSummary ? { inputSummary: call.inputSummary } : {}),
        ...(call.inputDetail ? { inputDetail: call.inputDetail } : {}),
        ...(call.outputSummary ? { outputSummary: call.outputSummary } : {}),
      });
    }
  }

  const flushedSegments = finalizeDraftSegments(closed, flushedText, now);
  const hasPreSteerContent =
    flushedText.trim().length > 0
    || closed.reasoning.trim().length > 0
    || completedCalls.length > 0
    || Boolean(closed.questions)
    || Boolean(flushedSegments && flushedSegments.length > 0);

  if (!hasPreSteerContent) {
    return { flushed: null, nextDraft: draft };
  }

  const flushed: SteerSplitFlushed = {
    content: flushedText,
    rawContent: closed.content,
    ...(closed.reasoning ? { reasoning: closed.reasoning } : {}),
    ...(closed.reasoningTranslated ? { reasoningTranslated: closed.reasoningTranslated } : {}),
    ...(closed.reasoningDurationMs > 0 ? { reasoningDurationMs: closed.reasoningDurationMs } : {}),
    toolCalls: completedCalls,
    ...(flushedSegments ? { segments: flushedSegments } : {}),
    ...(closed.questions ? { questions: closed.questions } : {}),
  };

  const nextDraft: StreamingDraft = {
    taskId: closed.taskId,
    startedAt: closed.startedAt,
    agent: closed.agent,
    ...(closed.status ? { status: closed.status } : {}),
    content: '',
    reasoning: '',
    reasoningDurationMs: 0,
    toolCalls: runningCalls,
    segments: runningCalls.length > 0 ? [{ type: 'tools', calls: runningCalls }] : [],
    ...(closed.steps ? { steps: closed.steps } : {}),
    ...(closed.statusDetail ? { statusDetail: closed.statusDetail } : {}),
  };

  return { flushed, nextDraft };
}

export interface FinalizedPartialDraft {
  content: string;
  reasoning?: string;
  reasoningTranslated?: string;
  reasoningDurationMs?: number;
  toolCalls?: NonNullable<ChatMessage['toolCalls']>;
  segments?: MessageSegment[];
  questions?: StreamingDraft['questions'];
}

/**
 * Finalize an in-progress StreamingDraft when a task fails or is cancelled:
 * closes active reasoning, marks any still-running tool calls as errored,
 * and returns null if no output was produced.
 */
export function finalizePartialDraft(
  draft: StreamingDraft,
  now: number,
  options?: {
    fallbackLastMessage?: string;
    interruptedToolNote?: string;
  },
): FinalizedPartialDraft | null {
  const closed = closeActiveReasoning(draft, now);
  const settleCall = (call: StreamingToolCall): StreamingToolCall => {
    if (call.status !== 'running') return call;
    const outputSummary = call.outputSummary?.trim()
      ? call.outputSummary
      : (options?.interruptedToolNote ?? call.outputSummary);
    return {
      ...call,
      status: 'error',
      finishedAt: call.finishedAt ?? now,
      ...(outputSummary !== undefined ? { outputSummary } : {}),
    };
  };

  const settledDraft: StreamingDraft = {
    ...closed,
    toolCalls: closed.toolCalls.map(settleCall),
    ...(closed.segments
      ? {
          segments: closed.segments.map((seg) =>
            seg.type === 'tools' ? { ...seg, calls: seg.calls.map(settleCall) } : seg,
          ),
        }
      : {}),
  };

  const content = resolveCompletedText(settledDraft, '', options?.fallbackLastMessage);
  const segments = finalizeDraftSegments(settledDraft, content, now);
  const toolCalls = settledDraft.toolCalls
    .filter((call) => call.status !== 'running')
    .map((call): NonNullable<ChatMessage['toolCalls']>[number] => ({
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      status: call.status === 'error' ? 'error' : 'completed',
      ...(call.inputSummary ? { inputSummary: call.inputSummary } : {}),
      ...(call.inputDetail ? { inputDetail: call.inputDetail } : {}),
      ...(call.outputSummary !== undefined ? { outputSummary: call.outputSummary } : {}),
    }));

  const hasOutput =
    content.trim().length > 0
    || settledDraft.reasoning.trim().length > 0
    || toolCalls.length > 0
    || Boolean(settledDraft.questions?.questions.length)
    || Boolean(segments && segments.length > 0);

  if (!hasOutput) return null;

  return {
    content,
    ...(settledDraft.reasoning ? { reasoning: settledDraft.reasoning } : {}),
    ...(settledDraft.reasoningTranslated
      ? { reasoningTranslated: settledDraft.reasoningTranslated }
      : {}),
    ...(settledDraft.reasoning.length
      ? { reasoningDurationMs: settledDraft.reasoningDurationMs }
      : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(segments ? { segments } : {}),
    ...(settledDraft.questions ? { questions: settledDraft.questions } : {}),
  };
}

const CODEX_BROWSER_COMPLETE_PREFIX = '::browser-complete{';
const CODEX_BROWSER_COMPLETE_LINE = /^[ \t]*::browser-complete\{[^\r\n]*\}[ \t]*$/;
const FENCE_LINE = /^[ \t]*(`{3,}|~{3,})/;

/** Return true when a partial line could still turn into a standalone Codex directive. */
export function couldBeCodexDirectivePrefix(line: string): boolean {
  const trimmedStart = line.replace(/^[ \t]+/, '');
  if (!trimmedStart.startsWith(':')) return false;
  if (CODEX_BROWSER_COMPLETE_PREFIX.startsWith(trimmedStart)) return true;
  return trimmedStart.startsWith(CODEX_BROWSER_COMPLETE_PREFIX) && !trimmedStart.includes('\n');
}

/** Strip Codex Desktop-only `::browser-complete{...}` lines outside fenced code blocks. */
export function stripCodexDirectives(text: string): string {
  if (!text.includes(CODEX_BROWSER_COMPLETE_PREFIX)) return text;

  const lines = text.split('\n');
  const kept: string[] = [];
  let activeFence: { char: string; len: number } | null = null;
  let dropped = false;

  for (const line of lines) {
    const cleanLine = line.endsWith('\r') ? line.slice(0, -1) : line;
    const fenceMatch = FENCE_LINE.exec(cleanLine);

    if (activeFence) {
      kept.push(line);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        if (
          marker[0] === activeFence.char
          && marker.length >= activeFence.len
          && cleanLine.trim() === marker
        ) {
          activeFence = null;
        }
      }
      continue;
    }

    if (fenceMatch) {
      const marker = fenceMatch[1];
      activeFence = { char: marker[0], len: marker.length };
      kept.push(line);
      continue;
    }

    if (CODEX_BROWSER_COMPLETE_LINE.test(cleanLine)) {
      dropped = true;
      continue;
    }

    kept.push(line);
  }

  if (!dropped) return text;

  return kept
    .join('\n')
    .replace(/(?:\r?\n){3,}/g, '\n\n')
    .replace(/^(?:[ \t]*\r?\n)+/, '')
    .replace(/(?:\r?\n[ \t]*)+$/, '');
}
