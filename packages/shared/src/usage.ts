import type { TokenUsage } from './types.js';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function toNonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.round(value);
}

function toPositiveInt(value: unknown): number | undefined {
  const num = toNonNegInt(value);
  return num !== undefined && num > 0 ? num : undefined;
}

function sumOptionalField(a?: number, b?: number): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  return (a ?? 0) + (b ?? 0);
}

/**
 * Sums two TokenUsage snapshots while preserving undefined for optional breakdowns
 * that neither snapshot reported, and keeping the latest context window readings.
 */
export function addTokenUsage(a?: TokenUsage, b?: TokenUsage): TokenUsage {
  const cachedInputTokens = sumOptionalField(a?.cachedInputTokens, b?.cachedInputTokens);
  const cacheWriteTokens = sumOptionalField(a?.cacheWriteTokens, b?.cacheWriteTokens);
  const reasoningTokens = sumOptionalField(a?.reasoningTokens, b?.reasoningTokens);
  const contextUsed = b?.contextUsed ?? a?.contextUsed;
  const contextSize = b?.contextSize ?? a?.contextSize;

  return {
    inputTokens: (a?.inputTokens ?? 0) + (b?.inputTokens ?? 0),
    outputTokens: (a?.outputTokens ?? 0) + (b?.outputTokens ?? 0),
    totalTokens: (a?.totalTokens ?? 0) + (b?.totalTokens ?? 0),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(contextUsed !== undefined ? { contextUsed } : {}),
    ...(contextSize !== undefined ? { contextSize } : {}),
  };
}

/** Shallow equality check for TokenUsage objects to avoid emitting duplicate events. */
export function tokenUsageEquals(a?: TokenUsage, b?: TokenUsage): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.inputTokens === b.inputTokens
    && a.outputTokens === b.outputTokens
    && a.totalTokens === b.totalTokens
    && a.cachedInputTokens === b.cachedInputTokens
    && a.cacheWriteTokens === b.cacheWriteTokens
    && a.reasoningTokens === b.reasoningTokens
    && a.contextUsed === b.contextUsed
    && a.contextSize === b.contextSize
  );
}

/**
 * Normalizes Antigravity (`agy acp`) turnUsage payloads.
 * Agy reports `inputTokens` as uncached input only (`total = input + cachedRead + cachedWrite + output`).
 */
export function normalizeAgyTurnUsage(
  raw: unknown,
  meta?: { used?: unknown; size?: unknown },
): TokenUsage | undefined {
  const r = asRecord(raw);
  if (!r) return undefined;

  const noCache = toNonNegInt(r.inputTokens) ?? 0;
  const cachedRead = toNonNegInt(r.cachedReadTokens);
  const cachedWrite = toNonNegInt(r.cachedWriteTokens);
  const thought = toNonNegInt(r.thoughtTokens);
  const outputTokens = toNonNegInt(r.outputTokens) ?? 0;
  const inputTokens = noCache + (cachedRead ?? 0) + (cachedWrite ?? 0);
  const rawTotal = toNonNegInt(r.totalTokens);
  const totalTokens = rawTotal ?? (inputTokens + outputTokens);

  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) {
    return undefined;
  }

  const contextUsed = toPositiveInt(meta?.used);
  const contextSize = toPositiveInt(meta?.size);

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedRead !== undefined ? { cachedInputTokens: cachedRead } : {}),
    ...(cachedWrite !== undefined ? { cacheWriteTokens: cachedWrite } : {}),
    ...(thought !== undefined ? { reasoningTokens: thought } : {}),
    ...(contextUsed !== undefined ? { contextUsed } : {}),
    ...(contextSize !== undefined ? { contextSize } : {}),
  };
}

/**
 * Normalizes Codex CLI `turn.completed` usage payloads.
 * Codex `input_tokens` already includes cached tokens, and `output_tokens` includes reasoning tokens.
 */
export function normalizeCodexUsage(raw: unknown): TokenUsage | undefined {
  const r = asRecord(raw);
  if (!r) return undefined;

  const rawInput = toNonNegInt(r.input_tokens) ?? 0;
  const cached = toNonNegInt(r.cached_input_tokens);
  const cacheWrite = toNonNegInt(r.cache_write_input_tokens);
  const outputTokens = toNonNegInt(r.output_tokens) ?? 0;
  const reasoning = toNonNegInt(r.reasoning_output_tokens);
  const inputTokens = Math.max(rawInput, (cached ?? 0) + (cacheWrite ?? 0));
  const rawTotal = toNonNegInt(r.total_tokens);
  const totalTokens = rawTotal ?? (inputTokens + outputTokens);

  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) {
    return undefined;
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  };
}

/**
 * Normalizes Vercel AI SDK v7 `LanguageModelUsage` payloads.
 */
export function normalizeAiSdkUsage(
  raw: unknown,
  options?: { includeContextUsed?: boolean },
): TokenUsage | undefined {
  const r = asRecord(raw);
  if (!r) return undefined;

  const inputDetails = asRecord(r.inputTokenDetails);
  const outputDetails = asRecord(r.outputTokenDetails);

  const noCache = toNonNegInt(inputDetails?.noCacheTokens);
  const cacheRead = toNonNegInt(inputDetails?.cacheReadTokens);
  const cacheWrite = toNonNegInt(inputDetails?.cacheWriteTokens);
  const rawInput = toNonNegInt(r.inputTokens);
  const inputTokens = rawInput !== undefined
    ? Math.max(rawInput, (noCache ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0))
    : (noCache ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);

  const textOut = toNonNegInt(outputDetails?.textTokens);
  const reasoning = toNonNegInt(outputDetails?.reasoningTokens);
  const rawOutput = toNonNegInt(r.outputTokens);
  const outputTokens = rawOutput !== undefined
    ? Math.max(rawOutput, (textOut ?? 0) + (reasoning ?? 0))
    : (textOut ?? 0) + (reasoning ?? 0);

  const rawTotal = toNonNegInt(r.totalTokens);
  const totalTokens = rawTotal ?? (inputTokens + outputTokens);

  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) {
    return undefined;
  }

  const contextUsed = options?.includeContextUsed ? toPositiveInt(inputTokens + outputTokens) : undefined;

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheRead !== undefined ? { cachedInputTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(contextUsed !== undefined ? { contextUsed } : {}),
  };
}

/**
 * Replays ordered ACP JSON-RPC frames for a single task to reconstruct normalized TokenUsage.
 */
export function extractAgyUsageFromAcpRecords(
  records: ReadonlyArray<{ method?: string | null; sessionUpdate?: string | null; payload: unknown }>,
): TokenUsage | undefined {
  let settledUsage: TokenUsage | undefined;
  let inFlightTurnUsage: TokenUsage | undefined;
  let latestContextUsed: number | undefined;
  let latestContextSize: number | undefined;

  for (const rec of records) {
    const payload = asRecord(rec.payload);
    if (!payload) continue;
    const method = rec.method ?? (typeof payload.method === 'string' ? payload.method : undefined);
    const params = asRecord(payload.params);
    const update = asRecord(params?.update);
    const sessionUpdate =
      rec.sessionUpdate ?? (typeof update?.sessionUpdate === 'string' ? update.sessionUpdate : undefined);

    if (sessionUpdate === 'usage_update' && update) {
      const used = toPositiveInt(update.used);
      const size = toPositiveInt(update.size);
      if (used !== undefined) latestContextUsed = used;
      if (size !== undefined) latestContextSize = size;

      const antigravity = asRecord(asRecord(update._meta)?.antigravity);
      const parsed = normalizeAgyTurnUsage(antigravity?.turnUsage, {
        used: update.used,
        size: update.size,
      });
      if (parsed) {
        if (inFlightTurnUsage && parsed.totalTokens < inFlightTurnUsage.totalTokens) {
          settledUsage = addTokenUsage(settledUsage, inFlightTurnUsage);
        }
        inFlightTurnUsage = parsed;
      }
      continue;
    }

    if (!method) {
      const result = asRecord(payload.result);
      if (result?.usage) {
        const parsed = normalizeAgyTurnUsage(result.usage, {
          used: latestContextUsed,
          size: latestContextSize,
        });
        if (parsed) {
          settledUsage = addTokenUsage(settledUsage, parsed);
          inFlightTurnUsage = undefined;
        }
      }
    }
  }

  let combined: TokenUsage | undefined;
  if (settledUsage && inFlightTurnUsage) {
    combined = addTokenUsage(settledUsage, inFlightTurnUsage);
  } else {
    combined = settledUsage ?? inFlightTurnUsage;
  }
  if (!combined) return undefined;

  return {
    ...combined,
    ...(latestContextUsed !== undefined ? { contextUsed: latestContextUsed } : {}),
    ...(latestContextSize !== undefined ? { contextSize: latestContextSize } : {}),
  };
}

export interface StepCacheSnapshot {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens?: number;
  contextUsed?: number;
  contextSize?: number;
}

/**
 * Extracts the latest step's single-call input/cache breakdown from ordered ACP `usage_update` frames.
 * Antigravity `turnUsage` counters are cumulative within a turn, so consecutive frames in the same turn
 * are differenced and reset whenever `totalTokens` decreases for a subsequent steered turn.
 */
export function extractAgyLatestStepCacheFromAcpRecords(
  records: ReadonlyArray<{ sessionUpdate?: string | null; payload: unknown }>,
): StepCacheSnapshot | undefined {
  let prevTotal: number | undefined;
  let prevNoCache = 0;
  let prevCachedRead = 0;
  let prevCachedWrite = 0;
  let latest: StepCacheSnapshot | undefined;

  for (const rec of records) {
    const payload = asRecord(rec.payload);
    if (!payload) continue;
    const params = asRecord(payload.params);
    const update = asRecord(params?.update);
    const sessionUpdate =
      rec.sessionUpdate ?? (typeof update?.sessionUpdate === 'string' ? update.sessionUpdate : undefined);

    if (sessionUpdate !== 'usage_update' || !update) continue;

    const antigravity = asRecord(asRecord(update._meta)?.antigravity);
    const turnUsage = asRecord(antigravity?.turnUsage);
    if (!turnUsage) continue;

    const currNoCache = toNonNegInt(turnUsage.inputTokens) ?? 0;
    const currCachedRead = toNonNegInt(turnUsage.cachedReadTokens);
    const currCachedWrite = toNonNegInt(turnUsage.cachedWriteTokens);
    if (currCachedRead === undefined && currCachedWrite === undefined) continue;

    const safeRead = currCachedRead ?? 0;
    const safeWrite = currCachedWrite ?? 0;
    const currOutput = toNonNegInt(turnUsage.outputTokens) ?? 0;
    const currTotal =
      toNonNegInt(turnUsage.totalTokens) ?? (currNoCache + safeRead + safeWrite + currOutput);

    if (prevTotal !== undefined && currTotal < prevTotal) {
      prevNoCache = 0;
      prevCachedRead = 0;
      prevCachedWrite = 0;
    }

    const stepNoCache = Math.max(0, currNoCache - prevNoCache);
    const stepCachedRead = Math.max(0, safeRead - prevCachedRead);
    const stepCachedWrite = Math.max(0, safeWrite - prevCachedWrite);
    const stepInput = stepNoCache + stepCachedRead + stepCachedWrite;

    prevTotal = currTotal;
    prevNoCache = currNoCache;
    prevCachedRead = safeRead;
    prevCachedWrite = safeWrite;

    if (stepInput > 0) {
      const contextUsed = toPositiveInt(update.used);
      const contextSize = toPositiveInt(update.size);
      latest = {
        inputTokens: stepInput,
        cachedInputTokens: stepCachedRead,
        ...(currCachedWrite !== undefined ? { cacheWriteTokens: stepCachedWrite } : {}),
        ...(contextUsed !== undefined ? { contextUsed } : {}),
        ...(contextSize !== undefined ? { contextSize } : {}),
      };
    }
  }

  return latest;
}
