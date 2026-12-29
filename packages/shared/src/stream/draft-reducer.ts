import type { AgentEvent, MessageSegment, StreamingDraft, StreamingToolCall, Task } from '../types.js';
import {
  MAX_PERSISTED_SUBAGENT_CALLS,
  MAX_TOOL_OUTPUT_CHARS,
  extractToolInputDetail,
  isSubagentToolCall,
  slimPersistedToolCall,
  summarizeToolInput,
  truncateToolOutput,
} from './tool-summary.js';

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

export function closeActiveReasoning(draft: StreamingDraft, now: number): StreamingDraft {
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
        const existing = index >= 0 ? toolCalls[index] : undefined;
        const subagent = event.subagent ?? existing?.subagent;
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
          ...(subagent ? { subagent } : {}),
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
        const subagent = event.subagent ?? existing?.subagent;
        const rawOutput = event.mode === 'append'
          ? `${existing?.outputSummary ?? ''}${event.output}`
          : event.output;
        const outputSummary = truncateToolOutput(rawOutput, MAX_TOOL_OUTPUT_CHARS);
        const nextEntry: StreamingToolCall = existing
          ? { ...existing, outputSummary, ...(subagent ? { subagent } : {}) }
          : {
              toolCallId,
              toolName,
              status: 'running',
              startedAt: now,
              outputSummary,
              ...(subagent ? { subagent } : {}),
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
            const segSubagent = subagent ?? prevCall.subagent;
            nextCalls[callIdx] = {
              ...prevCall,
              outputSummary: segOutput,
              ...(segSubagent ? { subagent: segSubagent } : {}),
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
        const subagent = event.subagent ?? existing?.subagent;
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
          ...(subagent ? { subagent } : {}),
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
            const segSubagent = subagent ?? prevCall.subagent;
            nextCalls[callIdx] = {
              ...finishedEntry,
              ...(prevCall.startedAt !== undefined ? { startedAt: prevCall.startedAt } : {}),
              ...(prevCall.inputSummary ? { inputSummary: prevCall.inputSummary } : {}),
              ...(prevCall.inputDetail ? { inputDetail: prevCall.inputDetail } : {}),
              ...(segSubagent ? { subagent: segSubagent } : {}),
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
    case 'plan_entered': {
      const segments = draft.segments ? [...draft.segments] : [];
      const existingIdx = segments.findIndex(
        (seg) => seg.type === 'plan_enter' && seg.toolCallId === event.toolCallId,
      );
      if (existingIdx >= 0) {
        const existing = segments[existingIdx];
        if (existing.type === 'plan_enter' && event.reason && event.reason !== existing.reason) {
          segments[existingIdx] = {
            type: 'plan_enter',
            toolCallId: event.toolCallId,
            reason: event.reason,
          };
        }
      } else {
        segments.push({
          type: 'plan_enter',
          toolCallId: event.toolCallId,
          reason: event.reason,
        });
      }
      return {
        ...draft,
        segments,
        ...(draft.status !== 'waiting_approval' ? { status: 'running', statusDetail: undefined } : {}),
      };
    }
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
      const completedCalls = seg.calls
        .filter((call) => call.status !== 'running')
        .map(slimPersistedToolCall);
      if (completedCalls.length === 0) continue;
      let keptCalls = completedCalls;
      let subagentCount = 0;
      for (const call of completedCalls) {
        if (isSubagentToolCall(call)) subagentCount++;
      }
      if (subagentCount > MAX_PERSISTED_SUBAGENT_CALLS) {
        let toDrop = subagentCount - MAX_PERSISTED_SUBAGENT_CALLS;
        keptCalls = completedCalls.filter((call) => {
          if (toDrop > 0 && isSubagentToolCall(call)) {
            toDrop--;
            return false;
          }
          return true;
        });
      }
      cleaned.push({ type: 'tools', calls: keptCalls });
    } else if (seg.type === 'plan_enter') {
      cleaned.push({
        type: 'plan_enter',
        toolCallId: seg.toolCallId,
        reason: seg.reason,
      });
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
    (seg) =>
      seg.type === 'reasoning'
      || seg.type === 'tools'
      || seg.type === 'plan_enter'
      || seg.type === 'plan_exit',
  );
  const hasText = cleaned.some((seg) => seg.type === 'text');
  if (hasTrace && !hasText && finalText.trim().length > 0) {
    cleaned.push({ type: 'text', content: finalText });
  }

  return cleaned.length > 0 ? cleaned : undefined;
}
