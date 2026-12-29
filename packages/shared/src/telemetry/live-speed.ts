import type { AgentEvent, AgentKind, TaskTelemetry } from '../types.js';
import {
  type StreamCharCounts,
  accumulateStreamCharCounts,
  computeSpeedTokPerSec,
  createEmptyCharCounts,
  estimateTokensFromCharCounts,
} from './speed.js';
import { sanitizeTaskTelemetry } from './task-summary.js';

/** Client-side live streaming speed tracker state for an in-flight task. */
export interface LiveStreamSpeedState {
  taskId: string;
  agent: AgentKind;
  stepStartedAt: number;
  lastTickAt: number;
  pendingApproval: boolean;
  runningToolIds: string[];
  /** Pauses decode accumulation across post-tool prefill gaps until the next delta arrives. */
  awaitingNextToken: boolean;
  activeStepChars: StreamCharCounts;
  activeFirstTokenAt?: number;
  activeDecodeMs: number;
  settledStepCount: number;
  settledLatestSpeed?: number;
}

/** Derived reading rendered by the live speed pill and popover row. */
export interface LiveSpeedReading {
  taskId: string;
  agent: AgentKind;
  speedTokPerSec?: number;
  isEstimate: boolean;
}

function accrueLiveDecodeMs(state: LiveStreamSpeedState, now: number): number {
  const safeNow = Math.max(state.lastTickAt, now);
  const elapsed = safeNow - state.lastTickAt;
  if (
    !state.pendingApproval
    && !state.awaitingNextToken
    && state.runningToolIds.length === 0
    && state.activeFirstTokenAt !== undefined
  ) {
    return state.activeDecodeMs + elapsed;
  }
  return state.activeDecodeMs;
}

/** Creates initial live stream speed state when a task starts or reconnects mid-stream. */
export function createLiveStreamSpeedState(
  taskId: string,
  agent: AgentKind,
  now: number,
  initialTelemetry?: TaskTelemetry,
  options?: {
    pendingApproval?: boolean;
    runningToolIds?: readonly string[];
  },
): LiveStreamSpeedState {
  const sanitizedInitial = initialTelemetry
    ? sanitizeTaskTelemetry(initialTelemetry, { agent })
    : undefined;
  return {
    taskId,
    agent,
    stepStartedAt: now,
    lastTickAt: now,
    pendingApproval: Boolean(options?.pendingApproval),
    runningToolIds: options?.runningToolIds ? [...options.runningToolIds] : [],
    awaitingNextToken: false,
    activeStepChars: createEmptyCharCounts(),
    activeDecodeMs: 0,
    settledStepCount: sanitizedInitial?.stepCount ?? 0,
    settledLatestSpeed: sanitizedInitial?.latestSpeedTokPerSec,
  };
}

/** Advances live stream speed state on incoming `AgentEvent` frames. */
export function advanceLiveStreamSpeedState(
  state: LiveStreamSpeedState,
  event: AgentEvent,
  now: number,
): LiveStreamSpeedState {
  const safeNow = Math.max(state.lastTickAt, now);
  const nextActiveDecodeMs = accrueLiveDecodeMs(state, safeNow);

  switch (event.type) {
    case 'reasoning_delta':
    case 'text_delta': {
      const canAdvanceToken = !state.pendingApproval && state.runningToolIds.length === 0;
      const activeFirstTokenAt =
        state.activeFirstTokenAt ?? (canAdvanceToken ? safeNow : undefined);
      return {
        ...state,
        lastTickAt: safeNow,
        activeDecodeMs: nextActiveDecodeMs,
        activeFirstTokenAt,
        awaitingNextToken: canAdvanceToken ? false : state.awaitingNextToken,
        activeStepChars: accumulateStreamCharCounts(state.activeStepChars, event.delta),
      };
    }
    case 'tool_start': {
      const runningToolIds = state.runningToolIds.includes(event.toolCallId)
        ? state.runningToolIds
        : [...state.runningToolIds, event.toolCallId];
      return {
        ...state,
        lastTickAt: safeNow,
        activeDecodeMs: nextActiveDecodeMs,
        runningToolIds,
        awaitingNextToken: true,
      };
    }
    case 'tool_end': {
      const runningToolIds = state.runningToolIds.filter((id) => id !== event.toolCallId);
      return {
        ...state,
        lastTickAt: safeNow,
        activeDecodeMs: nextActiveDecodeMs,
        runningToolIds,
        awaitingNextToken: true,
      };
    }
    case 'status': {
      return {
        ...state,
        lastTickAt: safeNow,
        activeDecodeMs: nextActiveDecodeMs,
        pendingApproval: event.status === 'waiting_approval',
      };
    }
    case 'telemetry_updated': {
      const settled = sanitizeTaskTelemetry(event.telemetry, { agent: state.agent });
      if (settled.stepCount > state.settledStepCount) {
        return {
          ...state,
          stepStartedAt: safeNow,
          lastTickAt: safeNow,
          awaitingNextToken: false,
          activeStepChars: createEmptyCharCounts(),
          activeFirstTokenAt: undefined,
          activeDecodeMs: 0,
          settledStepCount: settled.stepCount,
          settledLatestSpeed: settled.latestSpeedTokPerSec ?? state.settledLatestSpeed,
        };
      }
      return {
        ...state,
        lastTickAt: safeNow,
        activeDecodeMs: nextActiveDecodeMs,
        settledLatestSpeed: settled.latestSpeedTokPerSec ?? state.settledLatestSpeed,
      };
    }
    default:
      return {
        ...state,
        lastTickAt: safeNow,
        activeDecodeMs: nextActiveDecodeMs,
      };
  }
}

/** Computes the current live speed reading (real-time estimate while streaming, or settled value). */
export function computeLiveSpeedReading(
  state: LiveStreamSpeedState | null,
  now: number,
): LiveSpeedReading | null {
  if (!state) return null;

  // `codex exec --json` emits whole completed messages rather than token deltas, and
  // AGY ACP emits summarized thought bursts while omitting tool-call argument tokens;
  // avoid flashing artificial burst or decaying estimates mid-turn.
  if (state.agent !== 'codex' && state.agent !== 'agy') {
    const totalActiveDecodeMs = accrueLiveDecodeMs(state, now);
    const estTokens = estimateTokensFromCharCounts(state.activeStepChars);

    if (estTokens >= 8 && totalActiveDecodeMs >= 400) {
      const estimatedSpeed = computeSpeedTokPerSec(estTokens, totalActiveDecodeMs);
      if (estimatedSpeed !== undefined) {
        return {
          taskId: state.taskId,
          agent: state.agent,
          speedTokPerSec: estimatedSpeed,
          isEstimate: true,
        };
      }
    }
  }

  if (state.settledLatestSpeed !== undefined) {
    return {
      taskId: state.taskId,
      agent: state.agent,
      speedTokPerSec: state.settledLatestSpeed,
      isEstimate: false,
    };
  }

  return {
    taskId: state.taskId,
    agent: state.agent,
    isEstimate: false,
  };
}
