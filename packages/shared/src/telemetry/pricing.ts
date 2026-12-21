import type { TokenUsage } from '../types.js';
import type { PerformanceRequestSample } from './speed.js';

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
