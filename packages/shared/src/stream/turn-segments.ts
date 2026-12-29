import type { ChatMessage, MessageSegment, StreamingDraft, StreamingToolCall } from '../types.js';
import {
  closeActiveReasoning,
  finalizeDraftSegments,
  resolveCompletedText,
} from './draft-reducer.js';
import { slimPersistedToolCall } from './tool-summary.js';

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
    if (segment.type === 'plan_enter' || segment.type === 'plan_exit') return true;
    if (segment.type === 'reasoning') return segment.content.trim().length > 0;
    if (segment.type === 'tools') {
      return segment.calls.some(
        (call) => call.toolName !== 'exit_plan_mode' && call.toolName !== 'enter_plan_mode',
      );
    }
    return false;
  });
  if (continuedAfterLastText) {
    return { processSegments: [], visibleSegments: indexed };
  }

  const lastTextSeg = indexed[lastTextIdx].segment;
  let visibleStartIdx = lastTextIdx;
  let visibleTextLen = getCleanText(lastTextSeg.type === 'text' ? lastTextSeg.content : '').length;

  for (let i = lastTextIdx - 1; i >= 0; i--) {
    const seg = indexed[i].segment;
    if (seg.type !== 'text') break;
    const cleaned = getCleanText(seg.content);
    if (!cleaned) continue;
    const isShortTail = visibleTextLen < 400;
    const isSubstantialPreceding =
      cleaned.length >= 120
      && (cleaned.length >= visibleTextLen * 2 || cleaned.length >= 400);
    if (isShortTail && isSubstantialPreceding) {
      visibleStartIdx = i;
      visibleTextLen += cleaned.length;
    } else {
      break;
    }
  }

  if (visibleStartIdx <= 0) {
    return { processSegments: [], visibleSegments: indexed };
  }

  const candidateProcess = indexed.slice(0, visibleStartIdx);
  const visibleSegments = indexed.slice(visibleStartIdx);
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
      const visibleCalls = segment.calls.filter(
        (call) => call.toolName !== 'exit_plan_mode' && call.toolName !== 'enter_plan_mode',
      );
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
    } else if (segment.type === 'plan_enter') {
      meaningfulBlockCount++;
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

  const finalTextParts = visibleSegments
    .filter(({ segment }) => segment.type === 'text')
    .map(({ segment }) => (segment.type === 'text' ? getCleanText(segment.content) : ''))
    .filter((text) => text.length > 0);
  const finalText = finalTextParts.length > 0 ? finalTextParts.join('\n\n') : undefined;

  return {
    processSegments: candidateProcess,
    visibleSegments,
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
      const slim = slimPersistedToolCall(call);
      completedCalls.push({
        toolCallId: slim.toolCallId,
        toolName: slim.toolName,
        status: slim.status === 'error' ? 'error' : 'completed',
        ...(slim.inputSummary ? { inputSummary: slim.inputSummary } : {}),
        ...(slim.inputDetail ? { inputDetail: slim.inputDetail } : {}),
        ...(slim.outputSummary ? { outputSummary: slim.outputSummary } : {}),
        ...(slim.subagent ? { subagent: slim.subagent } : {}),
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
    .map((call): NonNullable<ChatMessage['toolCalls']>[number] => {
      const slim = slimPersistedToolCall(call);
      return {
        toolCallId: slim.toolCallId,
        toolName: slim.toolName,
        status: slim.status === 'error' ? 'error' : 'completed',
        ...(slim.inputSummary ? { inputSummary: slim.inputSummary } : {}),
        ...(slim.inputDetail ? { inputDetail: slim.inputDetail } : {}),
        ...(slim.outputSummary !== undefined ? { outputSummary: slim.outputSummary } : {}),
        ...(slim.subagent ? { subagent: slim.subagent } : {}),
      };
    });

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
