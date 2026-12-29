const CJK_CHAR_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
export const MS_PER_SECOND = 1000;
const MIN_STREAM_SPEED_MS = 500;
const MIN_STREAM_SPEED_TOKENS = 20;
export const MIN_WHOLE_SPEED_MS = 250;

/** Accumulated character-class counts for lossless streaming token estimation across small chunks. */
export interface StreamCharCounts {
  ascii: number;
  cjk: number;
  other: number;
}

/** Creates an empty character-class accumulator. */
export function createEmptyCharCounts(): StreamCharCounts {
  return { ascii: 0, cjk: 0, other: 0 };
}

/** Adds raw character counts from a text or reasoning delta without per-chunk ceiling bias. */
export function accumulateStreamCharCounts(counts: StreamCharCounts, delta: string): StreamCharCounts {
  if (!delta) return counts;
  let ascii = counts.ascii;
  let cjk = counts.cjk;
  let other = counts.other;
  for (const ch of delta) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x7f) {
      ascii++;
    } else if (CJK_CHAR_RE.test(ch)) {
      cjk++;
    } else {
      other++;
    }
  }
  return { ascii, cjk, other };
}

/** Estimates output token count from accumulated stream character counts. */
export function estimateTokensFromCharCounts(counts: StreamCharCounts): number {
  if (counts.ascii === 0 && counts.cjk === 0 && counts.other === 0) return 0;
  return Math.ceil(counts.ascii / 3.8 + counts.cjk * 0.65 + counts.other);
}

/** Normalized model identifier and optional thinking effort extracted from display labels. */
export interface ModelIdentity {
  id: string;
  effort: string;
}

/**
 * Normalizes a model display label into a canonical identity so reasoning effort variants
 * share the same outlier-filtering bucket while Orchestrator planner/execution models stay distinct.
 */
export function normalizeModelIdentity(label = ''): ModelIdentity {
  const raw = String(label || '').trim();
  if (!raw) return { id: '', effort: '' };
  const effort = raw.match(
    /\((low|medium|high|xhigh|extra(?:\s+high)?|max|minimal|thinking)\)|[-_\s](low|medium|high|xhigh|extra(?:\s+high)?|max|minimal)$/i,
  );
  const depth = (effort?.[1] || effort?.[2] || '')
    .toLowerCase()
    .replace(/^extra(?:\s+high)?$/, 'xhigh');
  const orch = raw.match(/^orchestrator(?:\s*\(([^)]+)\)|\s+(.+))?$/i);
  if (orch) {
    const tail = (orch[1] || orch[2] || '')
      .replace(/\([^)]*\)/g, '')
      .replace(/\s+(low|medium|high|xhigh|extra(?:\s+high)?|max|minimal|thinking)$/i, '')
      .trim()
      .toLowerCase();
    if (/claude/i.test(tail)) {
      const norm = tail
        .replace(/\s+/g, '-')
        .replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2');
      return { id: `orchestrator-${norm}`, effort: depth };
    }
    const g4 = tail.match(/(?:gemini[\s-]*(?:4[\s-]*)?)?(neon|carbon|argon|helium|hydrogen)$/);
    const variant = g4 ? g4[1] : tail.replace(/\s+/g, '-');
    const id = !variant || variant === 'carbon'
      ? 'gemini-pro-orchestrator'
      : `gemini-pro-orchestrator-${variant}`;
    return { id, effort: depth };
  }
  let id = raw
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-(low|medium|high|xhigh|extra-high|extra|max|minimal)$/, '');
  id = id
    .replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2')
    .replace(/^gemini-(neon|carbon|argon|hydrogen)(?=$|-)/, 'gemini-4-$1')
    .replace(/^gemini-4-helium(?=$|-)/, 'gemini-helium');
  return { id, effort: depth };
}

/**
 * Detects buffered tail flush responses where many output tokens arrive in a tiny tail window
 * compared to total request duration, which would otherwise produce artificial tok/s spikes.
 */
export function isBufferedTailFlush(
  outputTokens: number,
  streamingMs?: number,
  durationMs?: number,
): boolean {
  if (
    durationMs === undefined
    || !Number.isFinite(durationMs)
    || durationMs <= 0
    || streamingMs === undefined
    || !Number.isFinite(streamingMs)
    || streamingMs < 0
    || !Number.isFinite(outputTokens)
    || outputTokens <= 0
  ) {
    return false;
  }
  const ratio = streamingMs / durationMs;
  // Classic short-tail flush (matches agy-powertools): <1.5s tail, <6% of request time, >=500 tokens.
  if (streamingMs < 1500 && ratio < 0.06 && outputTokens >= 500) {
    return true;
  }
  if (streamingMs > 0 && outputTokens >= 200) {
    const rawTps = (outputTokens * MS_PER_SECOND) / streamingMs;
    // Short/medium buffered bursts where TTFT dominates total request duration.
    if (ratio < 0.25 && rawTps >= 450) {
      return true;
    }
    // Pre-TTFT buffered thinking / buffered tool-call flushes (e.g. 20s TTFT + 11s flush -> 722 tok/s, whole 264 tok/s).
    // Genuine high-speed sustained streams have low TTFT (ratio >= 0.55) and are preserved.
    if (ratio < 0.55 && rawTps >= 500) {
      return true;
    }
  }
  return false;
}

/** Input fields for resolving per-request decode speed and mode. */
export interface ResolveRequestSpeedInput {
  outputTokens?: number;
  ttftMs?: number;
  streamingMs?: number;
  durationMs?: number;
}

/** Resolved per-request duration and pure-decode vs whole-request speeds. */
export interface ResolvedRequestSpeed {
  durationMs?: number;
  tpsDurationMs?: number;
  tps?: number;
  wholeTps?: number;
  tpsMode?: 'stream' | 'whole';
  isStreamed: boolean;
  bufferedTail: boolean;
}

/**
 * Resolves per-request throughput using genuine streaming time when >= 500ms and >= 20 tokens
 * (and not a buffered tail flush), otherwise falling back to total model request duration.
 */
export function resolveRequestSpeed(input: ResolveRequestSpeedInput = {}): ResolvedRequestSpeed {
  const outTok =
    input.outputTokens !== undefined && Number.isFinite(input.outputTokens) && input.outputTokens > 0
      ? input.outputTokens
      : 0;
  const rawDuration =
    input.durationMs !== undefined && Number.isFinite(input.durationMs) && input.durationMs > 0
      ? input.durationMs
      : undefined;
  const rawTtft =
    input.ttftMs !== undefined && Number.isFinite(input.ttftMs) && input.ttftMs >= 0
      ? input.ttftMs
      : undefined;
  const rawStreaming =
    input.streamingMs !== undefined && Number.isFinite(input.streamingMs) && input.streamingMs >= 0
      ? input.streamingMs
      : undefined;

  const resolvedDurationMs =
    rawDuration
    ?? (rawTtft !== undefined && rawStreaming !== undefined && rawTtft + rawStreaming > 0
      ? rawTtft + rawStreaming
      : undefined);

  const bufferedTail = isBufferedTailFlush(outTok, rawStreaming, resolvedDurationMs);
  const isStreamed = Boolean(
    rawStreaming !== undefined
    && rawStreaming >= MIN_STREAM_SPEED_MS
    && outTok >= MIN_STREAM_SPEED_TOKENS
    && !bufferedTail,
  );
  const tpsDurationMs = isStreamed ? rawStreaming : resolvedDurationMs;
  const canMeasureTps =
    isStreamed || (tpsDurationMs !== undefined && tpsDurationMs >= MIN_WHOLE_SPEED_MS);
  const canMeasureWhole =
    resolvedDurationMs !== undefined && resolvedDurationMs >= MIN_WHOLE_SPEED_MS;
  const tps =
    outTok > 0 && canMeasureTps && tpsDurationMs !== undefined && tpsDurationMs > 0
      ? Number(((outTok * MS_PER_SECOND) / tpsDurationMs).toFixed(1))
      : undefined;
  const wholeTps =
    outTok > 0 && canMeasureWhole && resolvedDurationMs !== undefined && resolvedDurationMs > 0
      ? Number(((outTok * MS_PER_SECOND) / resolvedDurationMs).toFixed(1))
      : undefined;
  const tpsMode = tps === undefined ? undefined : (isStreamed ? 'stream' : 'whole');

  return {
    ...(resolvedDurationMs !== undefined ? { durationMs: resolvedDurationMs } : {}),
    ...(tpsDurationMs !== undefined ? { tpsDurationMs } : {}),
    ...(tps !== undefined ? { tps } : {}),
    ...(wholeTps !== undefined ? { wholeTps } : {}),
    ...(tpsMode !== undefined ? { tpsMode } : {}),
    isStreamed,
    bufferedTail,
  };
}

/**
 * Legacy helper preserving backwards compatibility for simple callers:
 * resolves decode duration via `resolveRequestSpeed`.
 */
export function computeStepDecodeMs(
  modelTimeMs: number,
  firstTokenMs?: number,
  observedDecodeMs?: number,
): number {
  const safeModelMs = Number.isFinite(modelTimeMs) && modelTimeMs > 0 ? Math.round(modelTimeMs) : 0;
  if (safeModelMs === 0) return 0;
  const streamingMs =
    observedDecodeMs !== undefined && Number.isFinite(observedDecodeMs) && observedDecodeMs > 0
      ? Math.round(observedDecodeMs)
      : firstTokenMs !== undefined && Number.isFinite(firstTokenMs) && firstTokenMs >= 0 && safeModelMs > firstTokenMs
        ? Math.round(safeModelMs - firstTokenMs)
        : undefined;
  const resolved = resolveRequestSpeed({
    outputTokens: 100,
    ttftMs: firstTokenMs,
    streamingMs,
    durationMs: safeModelMs,
  });
  return Math.round(resolved.tpsDurationMs ?? safeModelMs);
}

/** Computes output decode speed in tokens/sec rounded to 1 decimal place. */
export function computeSpeedTokPerSec(outputTokens: number, decodeTimeMs: number): number | undefined {
  if (!Number.isFinite(outputTokens) || outputTokens <= 0) return undefined;
  if (!Number.isFinite(decodeTimeMs) || decodeTimeMs < 50) return undefined;
  return Number(((outputTokens * MS_PER_SECOND) / decodeTimeMs).toFixed(1));
}

/** Unified per-request telemetry sample shared across task telemetry and Antigravity local DBs. */
export interface PerformanceRequestSample {
  timestampMs?: number;
  turnKey?: string;
  model?: string;
  provider?: string;
  role?: string;
  isAuxiliary?: boolean;
  /** Uncached input tokens ONLY (excludes cachedInputTokens and cacheWriteTokens). */
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  thinkingTokens?: number;
  ttftMs?: number;
  streamingMs?: number;
  durationMs?: number;
  tpsDurationMs?: number;
  tps?: number;
  wholeTps?: number;
  tpsMode?: 'stream' | 'whole';
}

export interface SummarizeRequestSpeedOptions {
  minStreamMs?: number;
  minOutputTokens?: number;
  iqrFactor?: number;
  minSamplesForFence?: number;
}

export interface SummarizeRequestSpeedResult {
  output: number;
  duration: number;
  avgTps?: number;
  peakTps?: number;
  upperFence?: number;
}

export function isAuxiliarySample(sample: PerformanceRequestSample): boolean {
  return Boolean(
    sample.isAuxiliary
    || sample.role === 'compaction'
    || sample.role === 'checkpoint',
  );
}

export function resolveSampleDuration(sample: PerformanceRequestSample): number | undefined {
  if (sample.durationMs !== undefined && Number.isFinite(sample.durationMs) && sample.durationMs > 0) {
    return sample.durationMs;
  }
  if (
    sample.ttftMs !== undefined
    && sample.streamingMs !== undefined
    && Number.isFinite(sample.ttftMs)
    && Number.isFinite(sample.streamingMs)
    && sample.ttftMs + sample.streamingMs > 0
  ) {
    return sample.ttftMs + sample.streamingMs;
  }
  return undefined;
}

interface SpeedCandidate {
  output: number;
  duration: number;
  streamingMs: number;
  tps: number;
  wholeTps?: number;
}

/**
 * Aggregates weighted average and IQR-filtered peak throughput across homogeneous request samples.
 * Prefers sustained streams (>= 3000ms and >= 100 tokens), falls back to shorter streams or
 * whole-request durations, and applies an upper IQR fence when >= 5 samples exist.
 */
export function summarizeRequestSpeed(
  rows: readonly PerformanceRequestSample[],
  options: SummarizeRequestSpeedOptions = {},
): SummarizeRequestSpeedResult {
  const minStreamMs = options.minStreamMs ?? 3000;
  const minOutputTokens = options.minOutputTokens ?? 100;
  const iqrFactor = options.iqrFactor ?? 1.5;
  const minSamplesForFence = options.minSamplesForFence ?? 5;

  const stream: SpeedCandidate[] = [];
  const whole: SpeedCandidate[] = [];

  for (const r of rows) {
    if (!r || isAuxiliarySample(r)) continue;
    const outTok = Number(r.outputTokens);
    if (!(outTok > 0) || !Number.isFinite(outTok)) continue;
    const fullDuration = resolveSampleDuration(r);
    const streamMode =
      r.tpsMode === 'stream'
      || (r.tpsMode === undefined && r.streamingMs !== undefined && r.streamingMs > 0 && r.tpsDurationMs === r.streamingMs);
    const bufferedTail = streamMode && isBufferedTailFlush(outTok, r.streamingMs, fullDuration);
    const isStream = streamMode && !bufferedTail;
    const duration = bufferedTail
      ? fullDuration
      : r.tpsDurationMs !== undefined && r.tpsDurationMs > 0
        ? r.tpsDurationMs
        : isStream && r.streamingMs !== undefined && r.streamingMs > 0
          ? r.streamingMs
          : fullDuration;
    if (duration === undefined || !(duration > 0) || !Number.isFinite(duration)) continue;
    if (duration < (isStream ? 50 : MIN_WHOLE_SPEED_MS)) continue;
    const tps = (outTok * MS_PER_SECOND) / duration;
    const wholeTps = fullDuration && fullDuration > 0 ? (outTok * MS_PER_SECOND) / fullDuration : undefined;
    (isStream ? stream : whole).push({
      output: outTok,
      duration,
      streamingMs: r.streamingMs ?? 0,
      tps,
      wholeTps,
    });
  }

  const sustained = stream.filter((r) => r.streamingMs >= minStreamMs && r.output >= minOutputTokens);
  const rawPool = sustained.length ? sustained : stream.length ? stream : whole;

  let selected = rawPool;
  let upperFence: number | undefined;
  if (rawPool.length >= minSamplesForFence) {
    const sorted = rawPool.map((r) => r.tps).sort((a, b) => a - b);
    const quantile = (p: number) => {
      const pos = (sorted.length - 1) * p;
      const lo = Math.floor(pos);
      const hi = Math.ceil(pos);
      return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
    };
    const q1 = quantile(0.25);
    const q3 = quantile(0.75);
    const fence = Math.max(q3 + iqrFactor * (q3 - q1), q3 * 1.25);
    upperFence = fence;
    const accepted = rawPool.filter(
      (r) => r.tps <= fence || (r.wholeTps !== undefined && r.wholeTps >= r.tps * 0.5),
    );
    if (accepted.length) selected = accepted;
  }

  let output = 0;
  let duration = 0;
  let peak = 0;
  for (const sample of selected) {
    output += sample.output;
    duration += sample.duration;
    if (sample.tps > peak) peak = sample.tps;
  }

  return {
    output,
    duration,
    ...(duration > 0 ? { avgTps: Number(((output * MS_PER_SECOND) / duration).toFixed(1)) } : {}),
    ...(duration > 0 ? { peakTps: Number(peak.toFixed(1)) } : {}),
    ...(upperFence !== undefined ? { upperFence } : {}),
  };
}

export interface SummarizeTtftResult {
  avgTtftMs?: number;
  p50TtftMs?: number;
  p90TtftMs?: number;
  lastTtftMs?: number;
  genuineTtftCount: number;
  bufferedTtftCount: number;
}

/**
 * Summarizes TTFT values across genuine vs buffered-tail requests into avg, P50, P90, and latest.
 */
export function summarizeTtftValues(
  genuineValues: readonly number[] = [],
  bufferedValues: readonly number[] = [],
  lastValue?: number,
): SummarizeTtftResult {
  const pool = genuineValues.length ? genuineValues : bufferedValues;
  if (pool.length === 0) {
    return { genuineTtftCount: genuineValues.length, bufferedTtftCount: bufferedValues.length };
  }
  const sorted = [...pool].sort((a, b) => a - b);
  const percentile = (p: number) => {
    const pos = (sorted.length - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo));
  };
  const sum = pool.reduce((acc, v) => acc + v, 0);
  const resolvedLast = lastValue !== undefined && Number.isFinite(lastValue) ? lastValue : pool[pool.length - 1];
  return {
    avgTtftMs: Math.round(sum / pool.length),
    p50TtftMs: percentile(0.5),
    p90TtftMs: percentile(0.9),
    lastTtftMs: Math.round(resolvedLast),
    genuineTtftCount: genuineValues.length,
    bufferedTtftCount: bufferedValues.length,
  };
}
