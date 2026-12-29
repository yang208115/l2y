import type {
  AgentKind,
  SessionPerformanceStats,
  Task,
  TaskStepTelemetry,
  TaskTelemetry,
  TokenUsage,
} from '../types.js';
import { estimateCacheSavingsUsd, estimateSampleCostUsd } from './pricing.js';
import {
  MIN_WHOLE_SPEED_MS,
  MS_PER_SECOND,
  type PerformanceRequestSample,
  isAuxiliarySample,
  isBufferedTailFlush,
  normalizeModelIdentity,
  resolveRequestSpeed,
  resolveSampleDuration,
  summarizeRequestSpeed,
  summarizeTtftValues,
} from './speed.js';

export interface ExtractedTaskSamplesResult {
  samples: PerformanceRequestSample[];
  turnCount: number;
  stepCount: number;
  measuredTaskCount: number;
  modelTimeMs: number;
  toolTimeMs: number;
  legacyInputTokens: number;
  legacyCachedInputTokens: number;
  legacyCacheWriteTokens: number;
  hasLegacyCache: boolean;
  latestModel?: string;
}

/**
 * Extracts normalized `PerformanceRequestSample` rows and timing totals from room `Task` rows.
 */
export function extractTaskPerformanceSamples(
  tasks: ReadonlyArray<Pick<Task, 'id' | 'usage' | 'telemetry' | 'startedAt'> & { agent?: AgentKind }>,
): ExtractedTaskSamplesResult {
  const ordered = [...tasks].sort((a, b) => a.startedAt - b.startedAt);
  const samples: PerformanceRequestSample[] = [];
  let stepCount = 0;
  let measuredTaskCount = 0;
  let modelTimeMs = 0;
  let toolTimeMs = 0;
  let legacyInputTokens = 0;
  let legacyCachedInputTokens = 0;
  let legacyCacheWriteTokens = 0;
  let hasLegacyCache = false;
  let latestModel: string | undefined;

  for (const task of ordered) {
    const telemetry = task.telemetry;
    if (!telemetry) {
      if (task.usage) {
        legacyInputTokens += Math.max(0, task.usage.inputTokens);
        if (task.usage.cachedInputTokens !== undefined) {
          hasLegacyCache = true;
          legacyCachedInputTokens += Math.max(0, task.usage.cachedInputTokens);
        }
        if (task.usage.cacheWriteTokens !== undefined) {
          legacyCacheWriteTokens += Math.max(0, task.usage.cacheWriteTokens);
        }
      }
      continue;
    }

    measuredTaskCount += 1;
    stepCount += telemetry.stepCount;
    modelTimeMs += telemetry.modelTimeMs;
    toolTimeMs += telemetry.toolTimeMs;
    if (telemetry.model) {
      latestModel = telemetry.model;
    }

    const isWholeTurnCodex = task.agent === 'codex';

    if (telemetry.steps && telemetry.steps.length > 0) {
      const stepsMissingCache = telemetry.steps.every((s) => s.cachedInputTokens === undefined);
      const taskCached = Math.max(0, task.usage?.cachedInputTokens ?? 0);
      const taskCacheWrite = Math.max(0, task.usage?.cacheWriteTokens ?? 0);
      const totalStepIn = telemetry.steps.reduce((acc, s) => acc + Math.max(0, s.inputTokens), 0);
      let allocatedCached = 0;
      let allocatedWrite = 0;

      for (let i = 0; i < telemetry.steps.length; i++) {
        const step = telemetry.steps[i];
        const isLast = i === telemetry.steps.length - 1;
        const stepInput = Math.max(0, step.inputTokens);
        let stepCached = step.cachedInputTokens !== undefined ? Math.max(0, step.cachedInputTokens) : 0;
        let stepCacheWrite = step.cacheWriteTokens !== undefined ? Math.max(0, step.cacheWriteTokens) : 0;

        if (stepsMissingCache && totalStepIn > 0 && taskCached > 0) {
          stepCached = isLast
            ? Math.max(0, taskCached - allocatedCached)
            : Math.min(stepInput, Math.round((taskCached * stepInput) / totalStepIn));
          allocatedCached += stepCached;
        }
        if (step.cacheWriteTokens === undefined && totalStepIn > 0 && taskCacheWrite > 0) {
          stepCacheWrite = isLast
            ? Math.max(0, taskCacheWrite - allocatedWrite)
            : Math.min(Math.max(0, stepInput - stepCached), Math.round((taskCacheWrite * stepInput) / totalStepIn));
          allocatedWrite += stepCacheWrite;
        }

        const uncachedInputTokens = Math.max(0, stepInput - stepCached - stepCacheWrite);
        const stepTtftMs = isWholeTurnCodex ? undefined : step.firstTokenMs;
        const streamingMs = isWholeTurnCodex
          ? undefined
          : step.streamingMs !== undefined
            ? step.streamingMs
            : step.tpsMode === 'whole'
              ? undefined
              : step.decodeTimeMs > 0
                ? step.decodeTimeMs
                : undefined;
        const resolved = resolveRequestSpeed({
          outputTokens: step.outputTokens,
          ttftMs: stepTtftMs,
          streamingMs,
          durationMs: step.modelTimeMs,
        });
        const sanitizedStepTps = isWholeTurnCodex
          ? resolved.wholeTps
          : resolved.tps === undefined
            ? undefined
            : resolved.bufferedTail
              ? resolved.tps
              : (step.speedTokPerSec ?? resolved.tps);
        const sanitizedWholeTps =
          resolved.wholeTps === undefined
            ? undefined
            : (resolved.wholeTps ?? step.wholeSpeedTokPerSec);
        const sanitizedTpsDurationMs = isWholeTurnCodex
          ? (resolved.wholeTps !== undefined ? (resolved.durationMs ?? step.modelTimeMs) : undefined)
          : (sanitizedStepTps !== undefined
              ? resolved.bufferedTail
                ? (resolved.tpsDurationMs ?? resolved.durationMs ?? step.modelTimeMs)
                : (resolved.tpsDurationMs ?? (step.decodeTimeMs > 0 ? step.decodeTimeMs : undefined))
              : undefined);
        samples.push({
          timestampMs: step.startedAt,
          turnKey: task.id,
          model: step.model ?? telemetry.model,
          provider: telemetry.provider,
          role: step.role,
          isAuxiliary: step.isAuxiliary,
          uncachedInputTokens,
          cacheReadTokens: stepCached,
          cacheWriteTokens: stepCacheWrite,
          outputTokens: Math.max(0, step.outputTokens),
          thinkingTokens: step.reasoningTokens,
          ...(stepTtftMs !== undefined ? { ttftMs: stepTtftMs } : {}),
          ...(streamingMs !== undefined ? { streamingMs } : {}),
          durationMs: resolved.durationMs ?? step.modelTimeMs,
          ...(sanitizedTpsDurationMs !== undefined ? { tpsDurationMs: sanitizedTpsDurationMs } : {}),
          ...(sanitizedStepTps !== undefined ? { tps: sanitizedStepTps } : {}),
          ...(sanitizedWholeTps !== undefined ? { wholeTps: sanitizedWholeTps } : {}),
          tpsMode: isWholeTurnCodex
            ? (resolved.wholeTps !== undefined ? 'whole' : undefined)
            : sanitizedStepTps !== undefined
              ? resolved.bufferedTail
                ? resolved.tpsMode
                : (step.tpsMode ?? resolved.tpsMode)
              : undefined,
        });
      }
    } else if (task.usage) {
      const cached = Math.max(0, task.usage.cachedInputTokens ?? 0);
      const cacheWrite = Math.max(0, task.usage.cacheWriteTokens ?? 0);
      const uncached = Math.max(0, task.usage.inputTokens - cached - cacheWrite);
      const fallbackTtftMs = isWholeTurnCodex ? undefined : telemetry.firstTokenMs;
      const streamingMs = isWholeTurnCodex
        ? undefined
        : telemetry.decodeTimeMs > 0
          ? telemetry.decodeTimeMs
          : undefined;
      const resolved = resolveRequestSpeed({
        outputTokens: task.usage.outputTokens,
        ttftMs: fallbackTtftMs,
        streamingMs,
        durationMs: telemetry.modelTimeMs,
      });
      const sanitizedTaskTps = isWholeTurnCodex
        ? resolved.wholeTps
        : resolved.tps === undefined
          ? undefined
          : (telemetry.latestSpeedTokPerSec ?? resolved.tps);
      const sanitizedTaskTpsDurationMs = isWholeTurnCodex
        ? (resolved.wholeTps !== undefined ? (resolved.durationMs ?? telemetry.modelTimeMs) : undefined)
        : (sanitizedTaskTps !== undefined ? resolved.tpsDurationMs : undefined);
      samples.push({
        timestampMs: task.startedAt,
        turnKey: task.id,
        model: telemetry.model,
        provider: telemetry.provider,
        uncachedInputTokens: uncached,
        cacheReadTokens: cached,
        cacheWriteTokens: cacheWrite,
        outputTokens: Math.max(0, task.usage.outputTokens),
        thinkingTokens: task.usage.reasoningTokens,
        ...(fallbackTtftMs !== undefined ? { ttftMs: fallbackTtftMs } : {}),
        ...(streamingMs !== undefined ? { streamingMs } : {}),
        durationMs: resolved.durationMs ?? telemetry.modelTimeMs,
        ...(sanitizedTaskTpsDurationMs !== undefined ? { tpsDurationMs: sanitizedTaskTpsDurationMs } : {}),
        ...(sanitizedTaskTps !== undefined ? { tps: sanitizedTaskTps } : {}),
        wholeTps: resolved.wholeTps,
        tpsMode: isWholeTurnCodex
          ? (resolved.wholeTps !== undefined ? 'whole' : undefined)
          : (sanitizedTaskTps !== undefined ? resolved.tpsMode : undefined),
      });
    }
  }

  return {
    samples,
    turnCount: ordered.length,
    stepCount,
    measuredTaskCount,
    modelTimeMs,
    toolTimeMs,
    legacyInputTokens,
    legacyCachedInputTokens,
    legacyCacheWriteTokens,
    hasLegacyCache,
    ...(latestModel ? { latestModel } : {}),
  };
}

export interface SummarizePerformanceInput {
  samples: readonly PerformanceRequestSample[];
  turnCount: number;
  stepCount: number;
  measuredTaskCount: number;
  modelTimeMs: number;
  toolTimeMs: number;
  legacyInputTokens?: number;
  legacyCachedInputTokens?: number;
  legacyCacheWriteTokens?: number;
  hasLegacyCache?: boolean;
  latestModel?: string;
  telemetrySource?: SessionPerformanceStats['telemetrySource'];
}

/**
 * Summarizes speed (with sustained stream preference + IQR outlier filtering per model group),
 * TTFT distribution (genuine vs buffered tail -> avg, P50, P90, latest), cache hit & savings,
 * and equivalent API cost from normalized `PerformanceRequestSample` rows.
 */
export function summarizePerformanceFromSamples(
  input: SummarizePerformanceInput,
): SessionPerformanceStats {
  const { samples, turnCount, stepCount, measuredTaskCount, modelTimeMs, toolTimeMs } = input;
  const groupsByModel = new Map<string, PerformanceRequestSample[]>();

  let latestSpeedTokPerSec: number | undefined;
  let totalUncachedInput = Math.max(0, input.legacyInputTokens ?? 0)
    - Math.max(0, input.legacyCachedInputTokens ?? 0)
    - Math.max(0, input.legacyCacheWriteTokens ?? 0);
  if (totalUncachedInput < 0) totalUncachedInput = 0;
  let totalCachedInput = Math.max(0, input.legacyCachedInputTokens ?? 0);
  let totalCacheWrite = Math.max(0, input.legacyCacheWriteTokens ?? 0);
  let hasCacheTelemetry = Boolean(input.hasLegacyCache);

  const genuineTtfts: number[] = [];
  const bufferedTtfts: number[] = [];
  let latestGenuineTtft: { ts: number; val: number } | undefined;
  let latestBufferedTtft: { ts: number; val: number } | undefined;

  let apiEquivalentUsd = 0;
  const pricedTurnKeys = new Set<string>();
  let pricedCountFallback = 0;
  let latestModel = input.latestModel;
  let fallbackDecodeDuration = 0;

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (s.model) {
      latestModel = s.model;
    }

    totalUncachedInput += Math.max(0, s.uncachedInputTokens);
    totalCachedInput += Math.max(0, s.cacheReadTokens);
    totalCacheWrite += Math.max(0, s.cacheWriteTokens);
    if (s.cacheReadTokens > 0 || s.uncachedInputTokens > 0 || s.cacheWriteTokens > 0) {
      hasCacheTelemetry = true;
    }

    const sampleCost = estimateSampleCostUsd(s);
    if (sampleCost !== undefined) {
      apiEquivalentUsd += sampleCost;
      if (s.turnKey) {
        pricedTurnKeys.add(s.turnKey);
      } else {
        pricedCountFallback += 1;
      }
    }

    if (isAuxiliarySample(s)) continue;

    const modelId = normalizeModelIdentity(s.model).id || '__unknown__';
    let list = groupsByModel.get(modelId);
    if (!list) {
      list = [];
      groupsByModel.set(modelId, list);
    }
    list.push(s);

    const effDuration = s.tpsDurationMs ?? s.streamingMs ?? resolveSampleDuration(s);
    if (effDuration !== undefined && effDuration > 0) {
      fallbackDecodeDuration += effDuration;
    }

    if (s.ttftMs !== undefined && Number.isFinite(s.ttftMs) && s.ttftMs >= 0) {
      const fullDur = resolveSampleDuration(s);
      const buffered = isBufferedTailFlush(s.outputTokens, s.streamingMs, fullDur);
      const ts = s.timestampMs ?? i;
      if (buffered) {
        bufferedTtfts.push(s.ttftMs);
        if (!latestBufferedTtft || ts >= latestBufferedTtft.ts) {
          latestBufferedTtft = { ts, val: s.ttftMs };
        }
      } else {
        genuineTtfts.push(s.ttftMs);
        if (!latestGenuineTtft || ts >= latestGenuineTtft.ts) {
          latestGenuineTtft = { ts, val: s.ttftMs };
        }
      }
    }
  }

  let sampledOutput = 0;
  let sampledDuration = 0;
  let peakRequestSpeedTokPerSec: number | undefined;
  const groupFences = new Map<string, number>();
  const groupPeaks = new Map<string, number>();
  for (const [modelId, group] of groupsByModel.entries()) {
    const summary = summarizeRequestSpeed(group);
    sampledOutput += summary.output;
    sampledDuration += summary.duration;
    if (summary.upperFence !== undefined) {
      groupFences.set(modelId, summary.upperFence);
    }
    if (summary.peakTps !== undefined) {
      groupPeaks.set(modelId, summary.peakTps);
    }
    if (
      summary.peakTps !== undefined
      && (peakRequestSpeedTokPerSec === undefined || summary.peakTps > peakRequestSpeedTokPerSec)
    ) {
      peakRequestSpeedTokPerSec = summary.peakTps;
    }
  }

  for (const s of samples) {
    if (isAuxiliarySample(s) || s.outputTokens <= 0) continue;
    const fullDuration = resolveSampleDuration(s);
    const resolved = resolveRequestSpeed({
      outputTokens: s.outputTokens,
      ttftMs: s.ttftMs,
      streamingMs: s.streamingMs,
      durationMs: fullDuration,
    });
    const isStreamSample =
      !resolved.bufferedTail
      && (s.tpsMode === 'stream' || (s.tpsMode === undefined && resolved.tpsMode === 'stream'));
    const candidate = resolved.bufferedTail ? resolved.wholeTps : (s.tps ?? resolved.tps);
    const whole = resolved.wholeTps ?? s.wholeTps;
    const modelId = normalizeModelIdentity(s.model).id || '__unknown__';
    const fence = groupFences.get(modelId);
    const groupPeak = groupPeaks.get(modelId);
    const isNonSustainedStream =
      isStreamSample && ((s.streamingMs ?? 0) < 3000 || s.outputTokens < 100);
    if (candidate !== undefined && candidate > 0) {
      const uncorroborated = !(whole !== undefined && whole >= candidate * 0.5);
      const exceedsFence =
        isStreamSample && fence !== undefined && candidate > fence && uncorroborated;
      const exceedsSustainedPeak =
        isNonSustainedStream && groupPeak !== undefined && candidate > groupPeak && uncorroborated;
      if (exceedsFence || exceedsSustainedPeak) {
        if (whole !== undefined && whole > 0) {
          latestSpeedTokPerSec = whole;
        }
      } else {
        latestSpeedTokPerSec = candidate;
      }
    }
  }

  const averageSpeedTokPerSec =
    sampledDuration > 0
      ? Number(((sampledOutput * MS_PER_SECOND) / sampledDuration).toFixed(1))
      : undefined;

  const ttftSummary = summarizeTtftValues(
    genuineTtfts,
    bufferedTtfts,
    (latestGenuineTtft ?? latestBufferedTtft)?.val,
  );

  const totalInputForCache = totalUncachedInput + totalCachedInput + totalCacheWrite;
  const cacheHitPercent =
    hasCacheTelemetry && totalInputForCache > 0
      ? Math.min(100, Number(((totalCachedInput / totalInputForCache) * 100).toFixed(1)))
      : undefined;

  const cacheSavingsUsd = estimateCacheSavingsUsd(samples);
  const pricedTaskCount = pricedTurnKeys.size + pricedCountFallback;
  const decodeTimeMs = Math.round(sampledDuration > 0 ? sampledDuration : fallbackDecodeDuration);

  return {
    turnCount,
    stepCount,
    measuredTaskCount,
    ...(averageSpeedTokPerSec !== undefined ? { averageSpeedTokPerSec } : {}),
    ...(peakRequestSpeedTokPerSec !== undefined ? { peakRequestSpeedTokPerSec } : {}),
    ...(latestSpeedTokPerSec !== undefined ? { latestSpeedTokPerSec } : {}),
    ...(cacheHitPercent !== undefined ? { cacheHitPercent } : {}),
    modelTimeMs: Math.round(modelTimeMs),
    decodeTimeMs,
    toolTimeMs: Math.round(toolTimeMs),
    ...(ttftSummary.lastTtftMs !== undefined ? { latestFirstTokenMs: ttftSummary.lastTtftMs } : {}),
    ...(ttftSummary.avgTtftMs !== undefined ? { averageFirstTokenMs: ttftSummary.avgTtftMs } : {}),
    ...(ttftSummary.p50TtftMs !== undefined ? { p50FirstTokenMs: ttftSummary.p50TtftMs } : {}),
    ...(ttftSummary.p90TtftMs !== undefined ? { p90FirstTokenMs: ttftSummary.p90TtftMs } : {}),
    ...(pricedTaskCount > 0 ? { apiEquivalentUsd } : {}),
    ...(cacheSavingsUsd > 0 ? { cacheSavingsUsd } : {}),
    pricedTaskCount,
    ...(latestModel ? { latestModel } : {}),
    ...(input.telemetrySource ? { telemetrySource: input.telemetrySource } : {}),
  };
}

/**
 * Aggregates speed, timing, TTFT distribution, cache hit & savings, and equivalent API cost
 * across chronological persisted tasks.
 */
export function aggregatePerformanceStats(
  tasks: ReadonlyArray<Pick<Task, 'id' | 'usage' | 'telemetry' | 'startedAt'> & { agent?: AgentKind }>,
): SessionPerformanceStats {
  const extracted = extractTaskPerformanceSamples(tasks);
  return summarizePerformanceFromSamples({
    ...extracted,
    telemetrySource: 'task_telemetry',
  });
}

export interface SanitizeTaskTelemetryOptions {
  agent?: AgentKind;
  usage?: TokenUsage;
  resolvedModel?: string;
}

/**
 * Sanitizes persisted `TaskTelemetry` on read, enforcing Codex whole-turn semantics and
 * stripping bogus sub-threshold jitter speeds (e.g. 1-200ms inter-event gaps from unclosed
 * single-frame ACP tool calls or concurrent background usage flushes).
 */
export function sanitizeTaskTelemetry(
  telemetry: TaskTelemetry,
  options: SanitizeTaskTelemetryOptions = {},
): TaskTelemetry {
  const { agent, usage, resolvedModel } = options;

  if (agent === 'codex') {
    const { firstTokenMs: _droppedFt, ...restTel } = telemetry;
    const normalizedSteps = telemetry.steps?.map((st): TaskStepTelemetry => {
      const {
        firstTokenMs: _stFt,
        firstTokenAt: _stAt,
        streamingMs: _stSm,
        speedTokPerSec: _stSpd,
        wholeSpeedTokPerSec: _stWhole,
        tpsMode: _stMode,
        ...restSt
      } = st;
      const stSpeed = resolveRequestSpeed({
        outputTokens: st.outputTokens,
        durationMs: st.modelTimeMs,
      });
      return {
        ...restSt,
        decodeTimeMs: st.modelTimeMs,
        ...(stSpeed.wholeTps !== undefined
          ? {
              speedTokPerSec: stSpeed.wholeTps,
              wholeSpeedTokPerSec: stSpeed.wholeTps,
              tpsMode: 'whole' as const,
            }
          : {}),
      };
    });

    const stepSpeeds = (normalizedSteps ?? [])
      .map((st) => st.speedTokPerSec)
      .filter((v): v is number => v !== undefined && Number.isFinite(v) && v > 0);
    const totalOut =
      usage?.outputTokens
      ?? normalizedSteps?.reduce((sum, st) => sum + st.outputTokens, 0)
      ?? 0;
    const wholeResolved = resolveRequestSpeed({
      outputTokens: totalOut,
      durationMs: telemetry.modelTimeMs,
    });
    const latestWhole = stepSpeeds.at(-1) ?? wholeResolved.wholeTps;
    const peakWhole = stepSpeeds.length > 0 ? Math.max(...stepSpeeds) : wholeResolved.wholeTps;
    const {
      peakSpeedTokPerSec: _oldPeak,
      latestSpeedTokPerSec: _oldLatest,
      ...baseTel
    } = restTel;

    return {
      ...baseTel,
      ...(resolvedModel && !baseTel.model ? { model: resolvedModel } : {}),
      decodeTimeMs: telemetry.modelTimeMs,
      ...(peakWhole !== undefined ? { peakSpeedTokPerSec: peakWhole } : {}),
      ...(latestWhole !== undefined ? { latestSpeedTokPerSec: latestWhole } : {}),
      ...(normalizedSteps ? { steps: normalizedSteps } : {}),
    };
  }

  if (telemetry.steps && telemetry.steps.length > 0) {
    const normalizedSteps = telemetry.steps.map((st): TaskStepTelemetry => {
      const streamingMs =
        st.streamingMs !== undefined
          ? st.streamingMs
          : st.tpsMode === 'whole'
            ? undefined
            : st.decodeTimeMs > 0
              ? st.decodeTimeMs
              : undefined;
      const resolved = resolveRequestSpeed({
        outputTokens: st.outputTokens,
        ttftMs: st.firstTokenMs,
        streamingMs,
        durationMs: st.modelTimeMs,
      });
      if (st.isAuxiliary || resolved.tps === undefined) {
        const {
          speedTokPerSec: _dropSpd,
          wholeSpeedTokPerSec: _dropWhole,
          tpsMode: _dropMode,
          ...restSt
        } = st;
        return restSt;
      }
      return {
        ...st,
        ...(resolved.bufferedTail && resolved.tpsDurationMs !== undefined
          ? { decodeTimeMs: Math.round(resolved.tpsDurationMs) }
          : {}),
        speedTokPerSec: resolved.bufferedTail ? resolved.tps : (st.speedTokPerSec ?? resolved.tps),
        ...(resolved.wholeTps !== undefined || st.wholeSpeedTokPerSec !== undefined
          ? { wholeSpeedTokPerSec: resolved.wholeTps ?? st.wholeSpeedTokPerSec }
          : {}),
        ...(resolved.bufferedTail
          ? (resolved.tpsMode ? { tpsMode: resolved.tpsMode } : {})
          : (st.tpsMode ?? resolved.tpsMode ? { tpsMode: st.tpsMode ?? resolved.tpsMode } : {})),
      };
    });

    const stepSpeeds = normalizedSteps
      .filter((st) => !st.isAuxiliary)
      .map((st) => st.speedTokPerSec)
      .filter((v): v is number => v !== undefined && Number.isFinite(v) && v > 0);
    const latestSpeed = stepSpeeds.at(-1);
    const peakSpeed = stepSpeeds.length > 0 ? Math.max(...stepSpeeds) : undefined;
    const {
      peakSpeedTokPerSec: _oldPeak,
      latestSpeedTokPerSec: _oldLatest,
      ...restTel
    } = telemetry;

    return {
      ...restTel,
      ...(resolvedModel && !restTel.model ? { model: resolvedModel } : {}),
      ...(peakSpeed !== undefined ? { peakSpeedTokPerSec: peakSpeed } : {}),
      ...(latestSpeed !== undefined ? { latestSpeedTokPerSec: latestSpeed } : {}),
      steps: normalizedSteps,
    };
  }

  const hasValidSummaryWindow =
    telemetry.modelTimeMs >= MIN_WHOLE_SPEED_MS || telemetry.decodeTimeMs >= MIN_WHOLE_SPEED_MS;
  if (!hasValidSummaryWindow) {
    const {
      peakSpeedTokPerSec: _oldPeak,
      latestSpeedTokPerSec: _oldLatest,
      ...restTel
    } = telemetry;
    return {
      ...restTel,
      ...(resolvedModel && !restTel.model ? { model: resolvedModel } : {}),
    };
  }

  return resolvedModel && !telemetry.model
    ? { ...telemetry, model: resolvedModel }
    : telemetry;
}
