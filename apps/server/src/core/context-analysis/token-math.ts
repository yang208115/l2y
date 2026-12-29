import type {
  AgentContextAnalysis,
  AgentKind,
  ChatMessage,
  ContextBreakdownItem,
  ContextCacheBreakdown,
  ContextCategoryKey,
  ProviderKind,
} from '@l2y/shared';
import { z } from 'zod';
import {
  MAX_HISTORY_MESSAGE_CHARS,
  MAX_PERSONAL_HISTORY_MESSAGES,
  MAX_PERSONAL_HISTORY_TOTAL_CHARS,
} from '../../adapters/prompt-builder.js';
import {
  AGY_AUTO_COMPACT_CONTEXT_WINDOW,
  CATEGORY_ORDER,
  CJK_CHAR_RE,
  CONTEXT_CATEGORY_LABELS,
} from './types.js';

/**
 * Estimates token count using separate densities for ASCII, CJK, and other multibyte characters.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let cjk = 0;
  let other = 0;

  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x7f) {
      ascii++;
    } else if (CJK_CHAR_RE.test(ch)) {
      cjk++;
    } else {
      other++;
    }
  }

  return Math.ceil(ascii / 3.8 + cjk * 0.65 + other);
}

/**
 * Estimates token cost of a tool declaration sent to the model.
 */
export function estimateToolSchemaTokens(
  name: string,
  description: string,
  schema: unknown,
): number {
  let parametersJson = '';
  if (schema && typeof schema === 'object') {
    const asAny = schema as { _zod?: unknown; safeParse?: unknown };
    if (asAny._zod !== undefined || typeof asAny.safeParse === 'function') {
      try {
        parametersJson = JSON.stringify(z.toJSONSchema(schema as z.ZodTypeAny, { unrepresentable: 'any' }));
      } catch {
        parametersJson = '';
      }
    } else {
      try {
        parametersJson = JSON.stringify(schema);
      } catch {
        parametersJson = '';
      }
    }
  }
  const combined = `{"name":${JSON.stringify(name)},"description":${JSON.stringify(description)},"parameters":${parametersJson || '{}'}}`;
  return estimateTokens(combined);
}

/**
 * Maps known model IDs and providers to their context window token capacity.
 */
export function resolveModelContextWindow(provider?: ProviderKind, model?: string): number | undefined {
  const m = model?.trim().toLowerCase() ?? '';
  if (m) {
    if (m.includes('gemini-1.5-pro')) return 2_097_152;
    if (m.includes('gemini-') || m.startsWith('gemini ')) return 1_048_576;
    if (m.includes('gpt-6')) return m.includes('1m') ? 1_000_000 : 353_400;
    if (m.includes('gpt-5.4')) return 1_050_000;
    if (m.includes('gpt-5')) return 400_000;
    if (m.includes('gpt-4.1')) return 1_047_576;
    if (m.includes('gpt-4o')) return 128_000;
    if (/(?:^|[/:_-])o[134](?:$|[/:_-])/.test(m)) return 200_000;
    if (m.includes('claude-')) return m.includes('1m') ? 1_000_000 : 200_000;
    if (m.includes('deepseek-')) return 128_000;
    if (m.includes('qwen-long')) return 1_000_000;
    if (m.includes('qwen')) return 131_072;
  }

  switch (provider) {
    case 'google':
      return 1_048_576;
    case 'anthropic':
      return 200_000;
    case 'chatgpt-oauth':
      return 353_400;
    case 'openai':
      return 200_000;
    case 'openai-compatible':
      return 128_000;
    default:
      return undefined;
  }
}

/**
 * Caps Antigravity's effective context window at its 500k auto-compaction threshold
 * while preserving smaller model windows (e.g. 200k models).
 */
export function resolveAgyEffectiveContextWindow(reportedOrModelWindow?: number): number {
  if (reportedOrModelWindow && Number.isFinite(reportedOrModelWindow) && reportedOrModelWindow > 0) {
    return Math.min(Math.round(reportedOrModelWindow), AGY_AUTO_COMPACT_CONTEXT_WINDOW);
  }
  return AGY_AUTO_COMPACT_CONTEXT_WINDOW;
}

/**
 * Reconciles category token estimates so their sum matches `targetUsed` exactly when provided.
 */
export function reconcileBreakdownToTotal(
  items: readonly ContextBreakdownItem[],
  targetUsed?: number,
): ContextBreakdownItem[] {
  const merged = new Map<ContextCategoryKey, ContextBreakdownItem>();
  for (const item of items) {
    const tokens = Number.isFinite(item.tokens) && item.tokens > 0 ? Math.round(item.tokens) : 0;
    if (tokens === 0 && item.key !== 'messages' && item.key !== 'system_prompt') continue;
    const prev = merged.get(item.key);
    if (prev) {
      merged.set(item.key, {
        ...prev,
        tokens: prev.tokens + tokens,
        estimated: prev.estimated || item.estimated,
        detail: prev.detail ?? item.detail,
      });
    } else {
      merged.set(item.key, { ...item, tokens });
    }
  }

  const ordered = CATEGORY_ORDER
    .map((key) => merged.get(key))
    .filter((item): item is ContextBreakdownItem => item !== undefined);

  if (targetUsed === undefined || !Number.isFinite(targetUsed) || targetUsed <= 0) {
    return ordered.filter((item) => item.tokens > 0);
  }

  const target = Math.round(targetUsed);
  const nonZero = ordered.filter((item) => item.tokens > 0);
  if (nonZero.length === 0) {
    return [
      {
        key: 'other',
        label: CONTEXT_CATEGORY_LABELS.other,
        tokens: target,
        estimated: true,
      },
    ];
  }

  const sum = nonZero.reduce((acc, item) => acc + item.tokens, 0);
  if (sum === target) {
    return nonZero;
  }

  if (sum < target) {
    const diff = target - sum;
    const existingOther = merged.get('other');
    if (existingOther && existingOther.tokens > 0) {
      return nonZero.map((item) =>
        item.key === 'other'
          ? { ...item, tokens: item.tokens + diff, estimated: true }
          : item,
      );
    }
    return [
      ...nonZero,
      {
        key: 'other',
        label: CONTEXT_CATEGORY_LABELS.other,
        tokens: diff,
        estimated: true,
      },
    ];
  }

  // sum > target: scale proportionally and distribute integer rounding delta to largest items.
  const scaled = nonZero.map((item) => ({
    ...item,
    tokens: Math.floor((item.tokens * target) / sum),
  }));
  let remainder = target - scaled.reduce((acc, item) => acc + item.tokens, 0);
  if (remainder > 0) {
    const indices = scaled
      .map((item, idx) => ({ idx, orig: nonZero[idx].tokens }))
      .sort((a, b) => b.orig - a.orig);
    let cursor = 0;
    while (remainder > 0 && indices.length > 0) {
      scaled[indices[cursor % indices.length].idx].tokens += 1;
      remainder--;
      cursor++;
    }
  }
  return scaled.filter((item) => item.tokens > 0);
}

/**
 * Proportionally apportions `targetUsed` across non-zero category items using largest-remainder
 * rounding without introducing a synthetic `other` bucket (used when provider categories already
 * partition the full prompt).
 */
export function scaleBreakdownProportionally(
  items: readonly ContextBreakdownItem[],
  targetUsed: number,
): ContextBreakdownItem[] {
  const merged = new Map<ContextCategoryKey, ContextBreakdownItem>();
  for (const item of items) {
    const tokens = Number.isFinite(item.tokens) && item.tokens > 0 ? Math.round(item.tokens) : 0;
    if (tokens === 0) continue;
    const prev = merged.get(item.key);
    if (prev) {
      merged.set(item.key, {
        ...prev,
        tokens: prev.tokens + tokens,
        estimated: prev.estimated || item.estimated,
        detail: prev.detail ?? item.detail,
      });
    } else {
      merged.set(item.key, { ...item, tokens });
    }
  }

  const ordered = CATEGORY_ORDER
    .map((key) => merged.get(key))
    .filter((item): item is ContextBreakdownItem => item !== undefined && item.tokens > 0);

  if (ordered.length === 0) return [];
  if (!Number.isFinite(targetUsed) || targetUsed <= 0) return ordered;

  const target = Math.round(targetUsed);
  const sum = ordered.reduce((acc, item) => acc + item.tokens, 0);
  if (sum === target) return ordered;

  const exactShares = ordered.map((item) => (item.tokens * target) / sum);
  const floored = exactShares.map((share) => Math.floor(share));
  let remainder = target - floored.reduce((acc, val) => acc + val, 0);

  const byRemainder = exactShares
    .map((share, idx) => ({
      idx,
      frac: share - floored[idx],
      orig: ordered[idx].tokens,
    }))
    .sort((a, b) => b.frac - a.frac || b.orig - a.orig);

  for (let i = 0; i < remainder && byRemainder.length > 0; i++) {
    floored[byRemainder[i % byRemainder.length].idx] += 1;
  }

  return ordered
    .map((item, idx) => ({ ...item, tokens: floored[idx] }))
    .filter((item) => item.tokens > 0);
}

/**
 * Computes cached vs uncached input split percentages summing to 100.0%.
 */
export function buildCacheBreakdown(
  inputTokens?: number,
  cachedInputTokens?: number,
  cacheWriteTokens?: number,
): ContextCacheBreakdown | undefined {
  if (!inputTokens || !Number.isFinite(inputTokens) || inputTokens <= 0 || cachedInputTokens === undefined) {
    return undefined;
  }
  const totalInput = Math.round(inputTokens);
  const cached = Math.min(Math.max(0, Math.round(cachedInputTokens)), totalInput);
  const newInput = Math.max(0, totalInput - cached);
  const cachedPercent = Number(((cached / totalInput) * 100).toFixed(1));
  const newInputPercent = Number(Math.max(0, 100 - cachedPercent).toFixed(1));

  return {
    cachedTokens: cached,
    newInputTokens: newInput,
    ...(cacheWriteTokens !== undefined && Number.isFinite(cacheWriteTokens) && cacheWriteTokens >= 0
      ? { cacheWriteTokens: Math.round(cacheWriteTokens) }
      : {}),
    cachedPercent,
    newInputPercent,
  };
}

export function estimateBudgetedRoomMessagesTokens(messages: readonly ChatMessage[]): number {
  const visible = messages.filter(
    (msg) =>
      msg.senderType !== 'system'
      && (msg.content.trim().length > 0 || msg.artifactIds.length > 0),
  );
  const selectedNewestFirst: ChatMessage[] = [];
  let totalChars = 0;

  for (let i = visible.length - 1; i >= 0; i--) {
    if (selectedNewestFirst.length >= MAX_PERSONAL_HISTORY_MESSAGES) break;
    const msg = visible[i];
    const body = msg.content.trim() || `[Attachments: ${msg.artifactIds.length} file(s)]`;
    const clipped = body.length > MAX_HISTORY_MESSAGE_CHARS ? body.slice(0, MAX_HISTORY_MESSAGE_CHARS) : body;
    const weight = clipped.length + 64;
    if (selectedNewestFirst.length > 0 && totalChars + weight > MAX_PERSONAL_HISTORY_TOTAL_CHARS) {
      break;
    }
    selectedNewestFirst.push(msg);
    totalChars += weight;
  }

  let tokens = 0;
  for (const msg of selectedNewestFirst) {
    const body = msg.content.trim() || `[Attachments: ${msg.artifactIds.length} file(s)]`;
    const clipped = body.length > MAX_HISTORY_MESSAGE_CHARS ? body.slice(0, MAX_HISTORY_MESSAGE_CHARS) : body;
    if (msg.senderType === 'personal') {
      tokens += estimateTokens(clipped) + 8;
    } else {
      tokens += estimateTokens(`[Room history | ${msg.senderName || msg.senderType}]\n${clipped}`) + 8;
    }
    if (msg.reasoning?.trim()) {
      tokens += Math.min(400, Math.round(estimateTokens(msg.reasoning) * 0.2));
    }
  }
  return tokens;
}

export function makeEmptyAgentAnalysis(agent: AgentKind, model?: string, note?: string): AgentContextAnalysis {
  return {
    agent,
    ...(model ? { model } : {}),
    hasData: false,
    isEstimate: false,
    source: 'none',
    usedTokens: 0,
    categories: [],
    ...(note ? { note } : {}),
  };
}

export function finalizeUsageMetrics(
  usedTokens: number,
  contextWindow?: number,
): { freeTokens?: number; usedPercent?: number } {
  if (!contextWindow || contextWindow <= 0) {
    return {};
  }
  const freeTokens = Math.max(0, contextWindow - usedTokens);
  const usedPercent = Number(Math.min(100, Math.max(0, (usedTokens / contextWindow) * 100)).toFixed(1));
  return { freeTokens, usedPercent };
}

export function countNonSystemMessages(messages: readonly ChatMessage[]): number {
  let count = 0;
  for (const msg of messages) {
    if (msg.senderType !== 'system') count++;
  }
  return count;
}
