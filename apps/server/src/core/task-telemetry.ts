import {
  resolveRequestSpeed,
  type AgentEvent,
  type TaskStepTelemetry,
  type TaskTelemetry,
  type TokenUsage,
} from '@l2y/shared';

export interface TaskTelemetryTrackerOptions {
  startedAt?: number;
  model?: string;
  provider?: string;
  maxSteps?: number;
  timingMode?: 'stream' | 'whole_turn';
}

const DEFAULT_MAX_STEPS = 200;

/**
 * Tracks per-step and per-task execution timings (model time, pure decode time,
 * tool time, approval wait time, TTFT) and pure decode token speeds for a running task.
 */
export class TaskTelemetryTracker {
  private readonly maxSteps: number;
  private readonly timingMode: 'stream' | 'whole_turn';
  private model?: string;
  private provider?: string;
  private lastTickAt?: number;
  private finalized = false;

  private pendingApprovals = 0;
  private readonly runningToolIds = new Set<string>();
  private readonly prevStepToolIds = new Set<string>();
  private inDecodePhase = false;
  private completedToolsAfterModelInStep = 0;
  private hadPostToolModelPhase = false;
  private stepOverlappedRunningTool = false;

  private toolTimeMs = 0;
  private approvalWaitMs = 0;

  private currentStepStartedAt?: number;
  private currentStepModelMs = 0;
  private currentStepDecodeMs = 0;
  private currentStepFirstTokenAt?: number;
  private currentStepFirstTokenMs?: number;

  private totalStepCount = 0;
  private totalModelTimeMs = 0;
  private totalDecodeTimeMs = 0;
  private taskFirstTokenMs?: number;
  private peakSpeedTokPerSec?: number;
  private latestSpeedTokPerSec?: number;
  private prevUsage?: TokenUsage;
  private steps: TaskStepTelemetry[] = [];

  constructor(options: TaskTelemetryTrackerOptions = {}) {
    this.model = options.model;
    this.provider = options.provider;
    this.maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    this.timingMode = options.timingMode ?? 'stream';
    if (options.startedAt !== undefined) {
      this.lastTickAt = options.startedAt;
      this.currentStepStartedAt = options.startedAt;
    }
  }

  /** Marks active adapter execution start (after pre-run workspace snapshots). */
  markStarted(now: number): void {
    if (this.finalized) return;
    if (this.lastTickAt === undefined) {
      this.lastTickAt = now;
      this.currentStepStartedAt = now;
    }
  }

  /**
   * Marks the actual moment an LLM request starts (excluding adapter/CLI spawn,
   * MCP server startup, and session handshake latency).
   */
  markRequestStart(rawNow: number): void {
    if (this.finalized) return;
    if (
      this.totalStepCount === 0
      && this.currentStepFirstTokenAt === undefined
      && this.toolTimeMs === 0
      && this.runningToolIds.size === 0
      && this.approvalWaitMs === 0
      && this.pendingApprovals === 0
    ) {
      this.lastTickAt = rawNow;
      this.currentStepStartedAt = rawNow;
      this.currentStepModelMs = 0;
      this.currentStepDecodeMs = 0;
      this.inDecodePhase = false;
      return;
    }

    const now = this.accrue(rawNow);
    this.inDecodePhase = false;
    if (
      this.currentStepFirstTokenAt === undefined
      && this.runningToolIds.size === 0
      && this.pendingApprovals === 0
    ) {
      this.currentStepModelMs = 0;
      this.currentStepDecodeMs = 0;
      this.currentStepStartedAt = now;
    }
  }

  /**
   * Marks model output or reasoning activity so TTFT stops accruing at reasoning start
   * rather than waiting for visible text tokens.
   */
  markModelActivity(rawNow: number): void {
    if (this.finalized) return;
    const now = this.accrue(rawNow);
    if (this.timingMode === 'whole_turn') {
      return;
    }
    if (this.pendingApprovals === 0 && this.runningToolIds.size === 0) {
      if (this.completedToolsAfterModelInStep > 0) {
        this.hadPostToolModelPhase = true;
      }
      if (this.currentStepFirstTokenAt === undefined) {
        this.currentStepFirstTokenAt = now;
        this.currentStepFirstTokenMs = Math.max(0, Math.round(this.currentStepModelMs));
        if (this.taskFirstTokenMs === undefined) {
          this.taskFirstTokenMs = this.currentStepFirstTokenMs;
        }
      }
      this.inDecodePhase = true;
    } else if (this.pendingApprovals === 0 && this.runningToolIds.size > 0) {
      this.stepOverlappedRunningTool = true;
    }
  }

  /** Updates model/provider metadata if resolved dynamically during execution. */
  setModel(model?: string, provider?: string): void {
    if (model) this.model = model;
    if (provider) this.provider = provider;
  }

  /** Pauses model and tool clocks while waiting on user approval. */
  onApprovalStart(now: number): void {
    if (this.finalized) return;
    this.accrue(now);
    this.pendingApprovals += 1;
  }

  /** Resumes active phase clock once user approval resolves. */
  onApprovalEnd(now: number): void {
    if (this.finalized) return;
    this.accrue(rawOrClamped(now, this.lastTickAt));
    this.pendingApprovals = Math.max(0, this.pendingApprovals - 1);
  }

  /**
   * Advances phase timers for an adapter event and returns an updated `TaskTelemetry`
   * snapshot whenever a model request settles via `usage_updated`.
   */
  onEvent(event: AgentEvent, rawNow: number): TaskTelemetry | undefined {
    if (this.finalized) return undefined;

    switch (event.type) {
      case 'reasoning_delta':
      case 'text_delta': {
        this.markModelActivity(rawNow);
        return undefined;
      }
      case 'tool_start': {
        this.accrue(rawNow);
        const isPrevStepPostUsageTool =
          this.totalStepCount > 0
          && this.currentStepFirstTokenAt === undefined
          && this.currentStepModelMs < 500
          && this.completedToolsAfterModelInStep === 0
          && !this.stepOverlappedRunningTool;
        if (isPrevStepPostUsageTool) {
          this.prevStepToolIds.add(event.toolCallId);
        }
        this.runningToolIds.add(event.toolCallId);
        this.inDecodePhase = false;
        return undefined;
      }
      case 'tool_end': {
        const now = this.accrue(rawNow);
        this.runningToolIds.delete(event.toolCallId);
        const wasPrevStepTool = this.prevStepToolIds.delete(event.toolCallId);
        // Pause decode accumulation until the next step's tokens arrive so post-tool prefill
        // latency never counts toward decode time if usage_updated settles later.
        this.inDecodePhase = false;
        if (wasPrevStepTool) {
          if (
            this.runningToolIds.size === 0
            && this.pendingApprovals === 0
            && this.currentStepFirstTokenAt === undefined
            && !this.stepOverlappedRunningTool
          ) {
            this.currentStepModelMs = 0;
            this.currentStepDecodeMs = 0;
            this.currentStepStartedAt = now;
          }
        } else {
          this.completedToolsAfterModelInStep += 1;
        }
        return undefined;
      }
      case 'usage_updated': {
        const now = this.accrue(rawNow);
        const deltaInput = Math.max(0, event.usage.inputTokens - (this.prevUsage?.inputTokens ?? 0));
        const deltaOutput = Math.max(0, event.usage.outputTokens - (this.prevUsage?.outputTokens ?? 0));
        const deltaCached =
          event.usage.cachedInputTokens !== undefined
            ? Math.max(0, event.usage.cachedInputTokens - (this.prevUsage?.cachedInputTokens ?? 0))
            : undefined;
        const deltaCacheWrite =
          event.usage.cacheWriteTokens !== undefined
            ? Math.max(0, event.usage.cacheWriteTokens - (this.prevUsage?.cacheWriteTokens ?? 0))
            : undefined;
        const deltaReasoning =
          event.usage.reasoningTokens !== undefined
            ? Math.max(0, event.usage.reasoningTokens - (this.prevUsage?.reasoningTokens ?? 0))
            : undefined;
        this.prevUsage = event.usage;

        if (deltaOutput <= 0 && deltaInput <= 0) {
          return undefined;
        }

        const stepModelMs = Math.max(0, Math.round(this.currentStepModelMs));
        const isConcurrentUnderTool =
          ((this.runningToolIds.size > 0 || this.pendingApprovals > 0)
            && this.currentStepFirstTokenAt === undefined)
          || this.stepOverlappedRunningTool;
        const useWholeTurn = this.timingMode === 'whole_turn' || this.hadPostToolModelPhase;
        const stepFirstTokenMs =
          this.timingMode === 'whole_turn' || isConcurrentUnderTool
            ? undefined
            : this.currentStepFirstTokenMs;
        const rawStreamingMs =
          !useWholeTurn && !isConcurrentUnderTool && this.currentStepDecodeMs > 0
            ? Math.round(this.currentStepDecodeMs)
            : undefined;
        const speed = isConcurrentUnderTool
          ? { isStreamed: false, bufferedTail: false }
          : resolveRequestSpeed({
              outputTokens: deltaOutput,
              ttftMs: stepFirstTokenMs,
              streamingMs: rawStreamingMs,
              durationMs: stepModelMs,
            });
        const stepDecodeMs = isConcurrentUnderTool
          ? 0
          : Math.max(0, Math.round(speed.tpsDurationMs ?? stepModelMs));

        this.totalStepCount += 1;
        this.totalModelTimeMs += stepModelMs;
        this.totalDecodeTimeMs += stepDecodeMs;

        if (speed.tps !== undefined) {
          this.latestSpeedTokPerSec = speed.tps;
          this.peakSpeedTokPerSec =
            this.peakSpeedTokPerSec === undefined
              ? speed.tps
              : Math.max(this.peakSpeedTokPerSec, speed.tps);
        }

        const stepEntry: TaskStepTelemetry = {
          stepIndex: this.totalStepCount,
          startedAt: this.currentStepStartedAt ?? now,
          ...(this.timingMode !== 'whole_turn'
          && !isConcurrentUnderTool
          && this.currentStepFirstTokenAt !== undefined
            ? { firstTokenAt: this.currentStepFirstTokenAt }
            : {}),
          finishedAt: now,
          modelTimeMs: stepModelMs,
          decodeTimeMs: stepDecodeMs,
          ...(stepFirstTokenMs !== undefined ? { firstTokenMs: stepFirstTokenMs } : {}),
          ...(rawStreamingMs !== undefined ? { streamingMs: rawStreamingMs } : {}),
          inputTokens: deltaInput,
          outputTokens: deltaOutput,
          ...(deltaCached !== undefined ? { cachedInputTokens: deltaCached } : {}),
          ...(deltaCacheWrite !== undefined ? { cacheWriteTokens: deltaCacheWrite } : {}),
          ...(deltaReasoning !== undefined ? { reasoningTokens: deltaReasoning } : {}),
          ...(speed.tps !== undefined ? { speedTokPerSec: speed.tps } : {}),
          ...(speed.wholeTps !== undefined ? { wholeSpeedTokPerSec: speed.wholeTps } : {}),
          ...(speed.tpsMode !== undefined ? { tpsMode: speed.tpsMode } : {}),
          ...(isConcurrentUnderTool ? { isAuxiliary: true } : {}),
          ...(this.model ? { model: this.model } : {}),
        };
        this.steps.push(stepEntry);
        if (this.steps.length > this.maxSteps) {
          this.steps = this.steps.slice(-this.maxSteps);
        }

        this.currentStepModelMs = 0;
        this.currentStepDecodeMs = 0;
        this.currentStepFirstTokenAt = undefined;
        this.currentStepFirstTokenMs = undefined;
        this.inDecodePhase = false;
        this.completedToolsAfterModelInStep = 0;
        this.hadPostToolModelPhase = false;
        this.prevStepToolIds.clear();
        this.stepOverlappedRunningTool = this.runningToolIds.size > 0;
        this.currentStepStartedAt = now;

        return this.snapshot(false);
      }
      default: {
        this.accrue(rawNow);
        return undefined;
      }
    }
  }

  /** Finalizes clocks on terminal task transition (`completed`, `failed`, or `cancelled`). */
  finalize(rawNow: number): TaskTelemetry {
    if (!this.finalized) {
      this.accrue(rawNow);
      this.finalized = true;
    }
    return this.snapshot(true);
  }

  private accrue(rawNow: number): number {
    const now = this.lastTickAt !== undefined ? Math.max(this.lastTickAt, rawNow) : rawNow;
    if (this.lastTickAt === undefined) {
      this.lastTickAt = now;
      if (this.currentStepStartedAt === undefined) {
        this.currentStepStartedAt = now;
      }
      return now;
    }

    const elapsed = now - this.lastTickAt;
    this.lastTickAt = now;
    if (elapsed <= 0) return now;

    if (this.pendingApprovals > 0) {
      this.approvalWaitMs += elapsed;
    } else if (this.runningToolIds.size > 0) {
      this.toolTimeMs += elapsed;
    } else {
      this.currentStepModelMs += elapsed;
      if (this.inDecodePhase) {
        this.currentStepDecodeMs += elapsed;
      }
    }

    return now;
  }

  private snapshot(includeUnsettled: boolean): TaskTelemetry {
    const unsettledModelMs =
      includeUnsettled && this.totalStepCount === 0 ? Math.round(this.currentStepModelMs) : 0;
    const unsettledDecodeMs =
      includeUnsettled && this.totalStepCount === 0 ? Math.round(this.currentStepDecodeMs) : 0;
    const approvalWaitMs = Math.round(this.approvalWaitMs);

    return {
      ...(this.model ? { model: this.model } : {}),
      ...(this.provider ? { provider: this.provider } : {}),
      stepCount: this.totalStepCount,
      modelTimeMs: this.totalModelTimeMs + unsettledModelMs,
      decodeTimeMs: this.totalDecodeTimeMs + unsettledDecodeMs,
      toolTimeMs: Math.round(this.toolTimeMs),
      ...(approvalWaitMs > 0 ? { approvalWaitMs } : {}),
      ...(this.taskFirstTokenMs !== undefined ? { firstTokenMs: this.taskFirstTokenMs } : {}),
      ...(this.peakSpeedTokPerSec !== undefined ? { peakSpeedTokPerSec: this.peakSpeedTokPerSec } : {}),
      ...(this.latestSpeedTokPerSec !== undefined ? { latestSpeedTokPerSec: this.latestSpeedTokPerSec } : {}),
      ...(this.steps.length > 0 ? { steps: [...this.steps] } : {}),
    };
  }
}

function rawOrClamped(now: number, lastTickAt?: number): number {
  return lastTickAt !== undefined ? Math.max(lastTickAt, now) : now;
}
