import type {
  AgentEvent,
  AgentKind,
  SessionPerformanceStats,
  Task,
  TaskStepTelemetry,
  TaskTelemetry,
  TokenUsage,
} from './types.js';

const CJK_CHAR_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const MS_PER_SECOND = 1000;
const MIN_STREAM_SPEED_MS = 500;
const MIN_STREAM_SPEED_TOKENS = 20;
const MIN_WHOLE_SPEED_MS = 250;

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
  return Boolean(
    durationMs !== undefined
    && Number.isFinite(durationMs)
    && durationMs > 0
    && streamingMs !== undefined
    && Number.isFinite(streamingMs)
    && streamingMs >= 0
    && streamingMs < 1500
    && (streamingMs / durationMs) < 0.06
    && outputTokens >= 500,
  );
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
}

function isAuxiliarySample(sample: PerformanceRequestSample): boolean {
  return Boolean(
    sample.isAuxiliary
    || sample.role === 'compaction'
    || sample.role === 'checkpoint',
  );
}

function resolveSampleDuration(sample: PerformanceRequestSample): number | undefined {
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

/** Per-1M-token USD pricing entry. */
export interface ModelPricing {
  input: number;
  cachedRead: number;
  cacheWrite: number;
  output: number;
}

export interface PricingLookupOptions {
  role?: string;
  timestampMs?: number;
}

interface PricingRule {
  test: (normalizedModel: string) => boolean;
  resolve: (day: string) => ModelPricing;
}

const PROMO_CUTOFF_DAY = '2026-12-01';
const GEMINI_3_FLASH_PROMO_CUTOFF_DAY = '2027-01-01';

function fixedPricing(pricing: ModelPricing): (day: string) => ModelPricing {
  return () => pricing;
}

const PRICING_RULES: readonly PricingRule[] = [
  // Antigravity Gemini (Neon / Carbon / Argon / Helium / Hydrogen) & Partner Claude 5.5 official rates (output includes thinking)
  {
    test: (m) => /^gemini-(?:4-)?neon(?:$|-)/.test(m),
    resolve: fixedPricing({ input: 3.0, cachedRead: 0.15, cacheWrite: 3.0, output: 15.0 }),
  },
  {
    test: (m) => /^gemini-(?:4-)?(?:carbon|argon)(?:$|-)/.test(m),
    resolve: (day) =>
      day < PROMO_CUTOFF_DAY
        ? { input: 2.0, cachedRead: 0.1, cacheWrite: 2.0, output: 10.0 }
        : { input: 4.0, cachedRead: 0.2, cacheWrite: 4.0, output: 20.0 },
  },
  {
    test: (m) =>
      /^gemini-(?:4-)?(?:helium|hydrogen)(?:$|-)/.test(m) || m === 'gemini-flash-worker-agy',
    resolve: fixedPricing({ input: 1.5, cachedRead: 0.075, cacheWrite: 1.5, output: 7.5 }),
  },
  {
    test: (m) => /claude[-.\s]opus[-.\s]5[-.\s]5/.test(m),
    resolve: fixedPricing({ input: 4.0, cachedRead: 0.2, cacheWrite: 5.0, output: 20.0 }),
  },
  {
    test: (m) => /claude[-.\s]sonnet[-.\s]5[-.\s]5/.test(m),
    resolve: fixedPricing({ input: 2.0, cachedRead: 0.1, cacheWrite: 2.5, output: 10.0 }),
  },
  // OpenAI GPT-5.4 family
  {
    test: (m) => m.includes('gpt-5.4-nano'),
    resolve: fixedPricing({ input: 0.2, cachedRead: 0.02, cacheWrite: 0.2, output: 1.25 }),
  },
  {
    test: (m) => m.includes('gpt-5.4-mini'),
    resolve: fixedPricing({ input: 0.75, cachedRead: 0.075, cacheWrite: 0.75, output: 4.5 }),
  },
  {
    test: (m) => m.includes('gpt-5.4'),
    resolve: fixedPricing({ input: 2.5, cachedRead: 0.25, cacheWrite: 2.5, output: 15.0 }),
  },
  // OpenAI GPT-5.1 / 5.2 / 5.3 & Codex variants
  {
    test: (m) =>
      m.includes('gpt-5.3-codex')
      || m.includes('gpt-5.2-codex')
      || m.includes('gpt-5.2')
      || m.includes('gpt-5.1-codex')
      || m.includes('gpt-5.1'),
    resolve: fixedPricing({ input: 1.75, cachedRead: 0.175, cacheWrite: 1.75, output: 14.0 }),
  },
  // OpenAI GPT-5 family
  {
    test: (m) => m.includes('gpt-5-nano'),
    resolve: fixedPricing({ input: 0.05, cachedRead: 0.005, cacheWrite: 0.05, output: 0.4 }),
  },
  {
    test: (m) => m.includes('gpt-5-mini'),
    resolve: fixedPricing({ input: 0.25, cachedRead: 0.025, cacheWrite: 0.25, output: 2.0 }),
  },
  {
    test: (m) => m.includes('gpt-5'),
    resolve: fixedPricing({ input: 1.25, cachedRead: 0.125, cacheWrite: 1.25, output: 10.0 }),
  },
  // OpenAI GPT-4.1 family
  {
    test: (m) => m.includes('gpt-4.1-nano'),
    resolve: fixedPricing({ input: 0.1, cachedRead: 0.025, cacheWrite: 0.1, output: 0.4 }),
  },
  {
    test: (m) => m.includes('gpt-4.1-mini'),
    resolve: fixedPricing({ input: 0.4, cachedRead: 0.1, cacheWrite: 0.4, output: 1.6 }),
  },
  {
    test: (m) => m.includes('gpt-4.1'),
    resolve: fixedPricing({ input: 2.0, cachedRead: 0.5, cacheWrite: 2.0, output: 8.0 }),
  },
  // OpenAI GPT-4o family
  {
    test: (m) => m.includes('gpt-4o-mini'),
    resolve: fixedPricing({ input: 0.15, cachedRead: 0.075, cacheWrite: 0.15, output: 0.6 }),
  },
  {
    test: (m) => m.includes('gpt-4o'),
    resolve: fixedPricing({ input: 2.5, cachedRead: 1.25, cacheWrite: 2.5, output: 10.0 }),
  },
  // OpenAI o-series reasoning models
  {
    test: (m) => /(?:^|[/:_-])o[34]-mini(?:$|[/:_-])/.test(m),
    resolve: fixedPricing({ input: 1.1, cachedRead: 0.275, cacheWrite: 1.1, output: 4.4 }),
  },
  {
    test: (m) => /(?:^|[/:_-])o3(?:$|[/:_-])/.test(m),
    resolve: fixedPricing({ input: 2.0, cachedRead: 0.5, cacheWrite: 2.0, output: 8.0 }),
  },
  {
    test: (m) => /(?:^|[/:_-])o1(?:$|[/:_-])/.test(m),
    resolve: fixedPricing({ input: 15.0, cachedRead: 7.5, cacheWrite: 15.0, output: 60.0 }),
  },
  // Anthropic Claude 4 / 3.x family
  {
    test: (m) => /claude[-.\s]opus[-.\s]4[-.\s][56]/.test(m),
    resolve: fixedPricing({ input: 5.0, cachedRead: 0.5, cacheWrite: 6.25, output: 25.0 }),
  },
  {
    test: (m) => /claude[-.\s]opus[-.\s]4/.test(m),
    resolve: fixedPricing({ input: 15.0, cachedRead: 1.5, cacheWrite: 18.75, output: 75.0 }),
  },
  {
    test: (m) =>
      /claude[-.\s](?:sonnet[-.\s]4|3[-.\s]?7[-.\s]sonnet|3[-.\s]?5[-.\s]sonnet)/.test(m),
    resolve: fixedPricing({ input: 3.0, cachedRead: 0.3, cacheWrite: 3.75, output: 15.0 }),
  },
  {
    test: (m) => /claude[-.\s]haiku[-.\s]4[-.\s]5/.test(m),
    resolve: fixedPricing({ input: 1.0, cachedRead: 0.1, cacheWrite: 1.25, output: 5.0 }),
  },
  {
    test: (m) => /claude[-.\s]3[-.\s]?5[-.\s]haiku/.test(m),
    resolve: fixedPricing({ input: 0.8, cachedRead: 0.08, cacheWrite: 1.0, output: 4.0 }),
  },
  // Google Gemini 1.5 / 2.x / 3.x family
  {
    test: (m) => /^gemini-3\.[678]-flash(?=$|-)/.test(m) && !m.includes('flash-lite') && !m.includes('tts'),
    resolve: (day) =>
      day < GEMINI_3_FLASH_PROMO_CUTOFF_DAY
        ? { input: 0.75, cachedRead: 0.075, cacheWrite: 0.75, output: 3.75 }
        : { input: 1.5, cachedRead: 0.15, cacheWrite: 1.5, output: 7.5 },
  },
  {
    test: (m) => m.includes('gemini-2.5-flash-lite') || m.includes('gemini-2.0-flash-lite'),
    resolve: fixedPricing({ input: 0.1, cachedRead: 0.025, cacheWrite: 0.1, output: 0.4 }),
  },
  {
    test: (m) =>
      m.includes('gemini-2.5-flash')
      || m.includes('gemini-3-flash')
      || /(?:^|[-_\s])flash(?:$|[-_\s])/.test(m),
    resolve: fixedPricing({ input: 0.3, cachedRead: 0.075, cacheWrite: 0.3, output: 2.5 }),
  },
  {
    test: (m) =>
      m.includes('gemini-2.5-pro')
      || m.includes('gemini-3-pro')
      || m.includes('gemini-3.1-pro'),
    resolve: fixedPricing({ input: 1.25, cachedRead: 0.3125, cacheWrite: 1.25, output: 10.0 }),
  },
  {
    test: (m) => m.includes('gemini-2.0-flash'),
    resolve: fixedPricing({ input: 0.1, cachedRead: 0.025, cacheWrite: 0.1, output: 0.4 }),
  },
  {
    test: (m) => m.includes('gemini-1.5-pro'),
    resolve: fixedPricing({ input: 1.25, cachedRead: 0.3125, cacheWrite: 1.25, output: 5.0 }),
  },
  {
    test: (m) => m.includes('gemini-1.5-flash'),
    resolve: fixedPricing({ input: 0.075, cachedRead: 0.01875, cacheWrite: 0.075, output: 0.3 }),
  },
  // DeepSeek
  {
    test: (m) => m.includes('deepseek-reasoner') || m.includes('deepseek-r1'),
    resolve: fixedPricing({ input: 0.55, cachedRead: 0.14, cacheWrite: 0.55, output: 2.19 }),
  },
  {
    test: (m) => m.includes('deepseek-chat') || m.includes('deepseek-v3'),
    resolve: fixedPricing({ input: 0.27, cachedRead: 0.07, cacheWrite: 0.27, output: 1.1 }),
  },
  // Qwen
  {
    test: (m) => m.includes('qwen-max') || m.includes('qwen3-max'),
    resolve: fixedPricing({ input: 1.6, cachedRead: 0.4, cacheWrite: 1.6, output: 6.4 }),
  },
  {
    test: (m) => m.includes('qwen-plus') || m.includes('qwen3-coder'),
    resolve: fixedPricing({ input: 0.4, cachedRead: 0.1, cacheWrite: 0.4, output: 1.2 }),
  },
  {
    test: (m) => m.includes('qwen-turbo'),
    resolve: fixedPricing({ input: 0.05, cachedRead: 0.0125, cacheWrite: 0.05, output: 0.2 }),
  },
];

function normalizeModelForPricing(model?: string, role?: string): string {
  const raw = (model ?? '').trim();
  if (!raw) return '';
  if (/orchestrator/i.test(raw)) {
    if (role === 'execution' && /^(?:orchestrator\b|gemini-pro-orchestrator\b)/i.test(raw)) {
      return 'gemini-4-hydrogen';
    }
    const claude = raw.match(/claude[\s-]*(opus|sonnet|haiku)[\s-]*(\d+)[.-](\d+)/i);
    if (claude) return `claude-${claude[1].toLowerCase()}-${claude[2]}-${claude[3]}`;
    const gFlash = raw.match(/gemini[\s-]*(\d+(?:\.\d+)?)[\s-]*flash/i);
    if (gFlash) return `gemini-${gFlash[1]}-flash`;
    if (/helium/i.test(raw)) return 'gemini-helium';
    if (/hydrogen/i.test(raw)) return 'gemini-4-hydrogen';
    if (/neon/i.test(raw)) return 'gemini-4-neon';
    if (/argon/i.test(raw)) return 'gemini-4-argon';
    if (/carbon/i.test(raw)) return 'gemini-4-carbon';
    return role === 'execution' ? 'gemini-4-hydrogen' : 'gemini-4-carbon';
  }
  return raw
    .toLowerCase()
    .replace(/^(?:openai|anthropic|google|deepseek|qwen|dashscope|openrouter)\//, '')
    .replace(/\([^)]*\)/g, '')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/, '$1-$2');
}

/**
 * Looks up built-in API token pricing for a model identifier (respecting Orchestrator
 * planner/execution roles and scheduled promo-to-standard transitions).
 * Returns `undefined` for unknown models so UI displays `—` instead of fabricating prices.
 */
export function resolveModelPricing(
  model?: string,
  _provider?: string,
  options?: PricingLookupOptions,
): ModelPricing | undefined {
  const normalized = normalizeModelForPricing(model, options?.role);
  if (!normalized) return undefined;
  const ts = options?.timestampMs !== undefined && Number.isFinite(options.timestampMs)
    ? options.timestampMs
    : Date.now();
  const day = new Date(ts).toISOString().slice(0, 10);
  for (const rule of PRICING_RULES) {
    if (rule.test(normalized)) {
      return rule.resolve(day);
    }
  }
  return undefined;
}

/**
 * Estimates equivalent API cost in USD for a unified `PerformanceRequestSample` where
 * `uncachedInputTokens`, `cacheReadTokens`, and `cacheWriteTokens` are already disjoint.
 */
export function estimateSampleCostUsd(sample: PerformanceRequestSample): number | undefined {
  const pricing = resolveModelPricing(sample.model, sample.provider, {
    role: sample.role,
    timestampMs: sample.timestampMs,
  });
  if (!pricing) return undefined;
  const uncached = Math.max(0, sample.uncachedInputTokens);
  const cached = Math.max(0, sample.cacheReadTokens);
  const cacheWrite = Math.max(0, sample.cacheWriteTokens);
  const output = Math.max(0, sample.outputTokens);
  const cost =
    (uncached * pricing.input
      + cached * pricing.cachedRead
      + cacheWrite * pricing.cacheWrite
      + output * pricing.output)
    / 1_000_000;
  return Number.isFinite(cost) ? Math.max(0, cost) : undefined;
}

/**
 * Estimates USD savings from prompt-cache reads relative to full uncached input rates.
 */
export function estimateCacheSavingsUsd(samples: readonly PerformanceRequestSample[]): number {
  let savings = 0;
  for (const sample of samples) {
    const cacheRead = Math.max(0, sample.cacheReadTokens);
    if (cacheRead <= 0) continue;
    const pricing = resolveModelPricing(sample.model, sample.provider, {
      role: sample.role,
      timestampMs: sample.timestampMs,
    });
    if (!pricing) continue;
    const delta = Math.max(0, pricing.input - pricing.cachedRead);
    if (delta > 0) {
      savings += (cacheRead * delta) / 1_000_000;
    }
  }
  return Number.isFinite(savings) && savings > 0 ? savings : 0;
}

/**
 * Estimates equivalent API cost in USD for an `l2y` `TokenUsage` record (where `inputTokens`
 * is total input including `cachedInputTokens` and `cacheWriteTokens`).
 */
export function estimateApiEquivalentUsd(
  usage?: TokenUsage,
  model?: string,
  provider?: string,
  options?: PricingLookupOptions,
): number | undefined {
  if (!usage) return undefined;
  const cachedRead = Math.max(0, usage.cachedInputTokens ?? 0);
  const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0);
  const uncachedInput = Math.max(0, usage.inputTokens - cachedRead - cacheWrite);
  return estimateSampleCostUsd({
    timestampMs: options?.timestampMs,
    model,
    provider,
    role: options?.role,
    uncachedInputTokens: uncachedInput,
    cacheReadTokens: cachedRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: Math.max(0, usage.outputTokens),
  });
}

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
            : (step.speedTokPerSec ?? resolved.tps);
        const sanitizedWholeTps =
          resolved.wholeTps === undefined
            ? undefined
            : (resolved.wholeTps ?? step.wholeSpeedTokPerSec);
        const sanitizedTpsDurationMs = isWholeTurnCodex
          ? (resolved.wholeTps !== undefined ? (resolved.durationMs ?? step.modelTimeMs) : undefined)
          : (sanitizedStepTps !== undefined
              ? (resolved.tpsDurationMs ?? (step.decodeTimeMs > 0 ? step.decodeTimeMs : undefined))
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
            : (sanitizedStepTps !== undefined ? (step.tpsMode ?? resolved.tpsMode) : undefined),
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

    const speed =
      s.tps !== undefined
        ? s.tps
        : resolveRequestSpeed({
            outputTokens: s.outputTokens,
            ttftMs: s.ttftMs,
            streamingMs: s.streamingMs,
            durationMs: resolveSampleDuration(s),
          }).tps;
    if (s.outputTokens > 0 && speed !== undefined && speed > 0) {
      latestSpeedTokPerSec = speed;
    }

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
  for (const group of groupsByModel.values()) {
    const summary = summarizeRequestSpeed(group);
    sampledOutput += summary.output;
    sampledDuration += summary.duration;
    if (
      summary.peakTps !== undefined
      && (peakRequestSpeedTokPerSec === undefined || summary.peakTps > peakRequestSpeedTokPerSec)
    ) {
      peakRequestSpeedTokPerSec = summary.peakTps;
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
        speedTokPerSec: st.speedTokPerSec ?? resolved.tps,
        ...(resolved.wholeTps !== undefined || st.wholeSpeedTokPerSec !== undefined
          ? { wholeSpeedTokPerSec: resolved.wholeTps ?? st.wholeSpeedTokPerSec }
          : {}),
        ...(st.tpsMode ?? resolved.tpsMode ? { tpsMode: st.tpsMode ?? resolved.tpsMode } : {}),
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

  // `codex exec --json` emits whole completed messages rather than token deltas;
  // avoid flashing artificial burst estimates mid-turn.
  if (state.agent !== 'codex') {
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
