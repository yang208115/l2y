import type { AgentEvent, MessageSegment, StreamingDraft, StreamingToolCall, Task } from './types.js';

const LARGE_INPUT_BODY_KEYS = new Set(['content', 'oldText', 'newText', 'Target', 'Replacement']);
const IGNORED_SHELL_INPUT_KEYS = new Set(['WaitMsBeforeAsync', 'NotificationTimeoutSeconds', 'IsDaemon']);
const SHELL_TOOL_NAMES = new Set(['run_command', 'command_execution', 'shell']);

export const MAX_TOOL_OUTPUT_CHARS = 4000;

/** Normalize line endings and keep the tail of a tool output within maxChars. */
export function truncateToolOutput(text: string, maxChars = MAX_TOOL_OUTPUT_CHARS): string {
  const normalized = text.replace(/\r+\n/g, '\n').replace(/\r+$/g, '');
  if (normalized.length <= maxChars) return normalized;
  const omitted = normalized.length - maxChars;
  return `... (前 ${omitted} 字符已省略)\n${normalized.slice(-maxChars)}`;
}

/** Summarize tool arguments concisely for timeline/trace display without duplicating large file bodies. */
export function summarizeToolInput(input: unknown, toolName?: string): string | undefined {
  if (input === null || input === undefined) return undefined;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    return trimmed ? trimmed.slice(0, 200) : undefined;
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return String(input).slice(0, 200);
  }

  const record = input as Record<string, unknown>;
  const rawCommand = record.CommandLine ?? record.command ?? record.cmd;
  if (typeof rawCommand === 'string' && rawCommand.trim()) {
    const compactCmd = rawCommand.replace(/\s+/g, ' ').trim();
    const rawSummary = typeof record.toolSummary === 'string' ? record.toolSummary.replace(/\s+/g, ' ').trim() : '';
    const combined = rawSummary ? `${rawSummary} · ${compactCmd}` : compactCmd;
    return combined.length > 240 ? `${combined.slice(0, 239)}…` : combined;
  }

  const isShellTool = Boolean(toolName && SHELL_TOOL_NAMES.has(toolName));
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

  const draft = closeActiveReasoning(prev, now);
  switch (event.type) {
    case 'status':
      return { ...draft, status: event.status, statusDetail: event.detail };
    case 'text_delta': {
      const segments = draft.segments ? [...draft.segments] : [];
      const last = segments.at(-1);
      let content: string;
      if (last?.type === 'text') {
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
        const entry: StreamingToolCall = {
          toolCallId,
          toolName,
          status: 'running',
          startedAt: now,
          ...(inputSummary ? { inputSummary } : {}),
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
        durationMs: seg.durationMs,
      });
    } else if (seg.type === 'tools') {
      const completedCalls = seg.calls.filter((call) => call.status !== 'running');
      if (completedCalls.length === 0) continue;
      cleaned.push({ type: 'tools', calls: completedCalls });
    } else if (seg.type === 'text') {
      if (!seg.content) continue;
      cleaned.push({ type: 'text', content: seg.content });
    }
  }

  const hasTrace = cleaned.some((seg) => seg.type === 'reasoning' || seg.type === 'tools');
  const hasText = cleaned.some((seg) => seg.type === 'text');
  if (hasTrace && !hasText && finalText.trim().length > 0) {
    cleaned.push({ type: 'text', content: finalText });
  }

  return cleaned.length > 0 ? cleaned : undefined;
}
