import type { ProfileCapsule } from '@l2y/shared';
import {
  streamText,
  type LanguageModel,
  type TextStreamPart,
  type ToolSet,
} from 'ai';
import { z } from 'zod';
import type { SettingsRepo } from '../db/repos.js';
import type { SiwcAuthManager } from '../siwc/index.js';
import { ensureSiwcAccessToken } from './provider-model.js';
import {
  buildUtilityNoThinkingOptions,
  createUtilityLanguageModel,
  isUnsupportedThinkingParamError,
  resolveUtilityAiConfig,
  type ResolvedUtilityAiConfig,
} from './utility-ai.js';

export const DEFAULT_CAPSULE_ROUTER_TIMEOUT_MS = 2500;
export const MAX_ROUTED_CAPSULES = 3;
const LOCAL_ROUTE_MIN_SCORE = 4.0;

const CapsuleRouterResponseSchema = z.object({
  ids: z.array(z.string().trim().min(1)).max(20),
});

export interface CapsuleRouteResult {
  capsules: ProfileCapsule[];
  method: 'utility_ai' | 'local_rules' | 'none';
  latencyMs: number;
  fallbackReason?: string;
}

export interface RouteCapsulesParams {
  prompt: string;
  recentContext?: readonly string[];
  capsules: readonly ProfileCapsule[];
  settings?: SettingsRepo;
  siwc?: SiwcAuthManager;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxCapsules?: number;
  resolveModel?: (config: ResolvedUtilityAiConfig) => LanguageModel;
  streamText?: (options: Parameters<typeof streamText<ToolSet>>[0]) => {
    fullStream: AsyncIterable<TextStreamPart<ToolSet>>;
  };
}

export function formatRelevantMemoryBlock(capsules: readonly ProfileCapsule[]): string {
  if (capsules.length === 0) return '';
  const body = capsules
    .map((cap) => `[${cap.id}]\n${cap.content.trim()}`)
    .join('\n\n');
  return `<relevant_memory>\n${body}\n</relevant_memory>`;
}

const ASCII_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'into',
  'when',
  'only',
  'not',
  'use',
  'using',
  'etc',
  'api',
  'cli',
  'app',
  'dev',
  'code',
  'file',
  'data',
  'text',
  'json',
]);

const CJK_LEADIN_RE =
  /^(?:当用户|若用户|如果用户|用户|当涉及|涉及|讨论|询问|提问|提到|需要|进行|处理|编写|关于|使用|采用|开发|部署|排查|修改|优化|规划|偏好|习惯|常见|场景|关键词|锚点|包括|例如|比如|如|对|在|与|及|和|或|纯属|纯|仅|只|单纯|一般|通用|普通|任何|相关)+/;
const CJK_TRAIL_RE = /(?:场景|相关|问题|任务|需求|模式|偏好|规范|风格|工作流|时|等)$/;

const EXCLUSION_SPLIT_RE = /(?:[；;。,.，]|\s)*(?:排除|不触发|除外|避免)\s*[：:]|\bexclude\s*:/i;

interface ParsedTriggerAnchors {
  positiveAscii: string[];
  positiveCjk: string[];
  exclusionAscii: string[];
  exclusionCjk: string[];
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractAnchorsFromText(raw: string): { ascii: string[]; cjk: string[] } {
  const asciiSet = new Set<string>();
  const cjkSet = new Set<string>();

  const asciiMatches = raw.match(/[A-Za-z][A-Za-z0-9._+-]{1,}/g) ?? [];
  for (const token of asciiMatches) {
    const clean = token.replace(/^[._+-]+|[._+-]+$/g, '').toLowerCase();
    if (clean.length < 2 || ASCII_STOPWORDS.has(clean)) continue;
    asciiSet.add(clean);
  }

  const segments = raw
    .split(/[，,、；;：:。！？!?/（）()\[\]【】"'`\s|]+/)
    .map((seg) => seg.trim())
    .filter(Boolean);

  for (const seg of segments) {
    const stripped = seg
      .replace(/[A-Za-z0-9._+-]+/g, ' ')
      .split(/\s+/)
      .map((part) => part.replace(CJK_LEADIN_RE, '').replace(CJK_TRAIL_RE, '').trim())
      .filter((part) => /[\u4e00-\u9fff]{2,}/.test(part));

    for (const phrase of stripped) {
      if (phrase.length >= 2 && phrase.length <= 12) {
        cjkSet.add(phrase);
      }
      // Also split compound phrases along functional glue characters like 的/与/和/或/中/里/上/下.
      const subParts = phrase
        .split(/[的与和或及在中里上下]/u)
        .map((p) => p.trim())
        .filter((p) => /^[\u4e00-\u9fff]{2,10}$/.test(p));
      for (const sub of subParts) {
        cjkSet.add(sub);
      }
    }
  }

  return {
    ascii: Array.from(asciiSet),
    cjk: Array.from(cjkSet),
  };
}

function parseTriggerAnchors(trigger: string): ParsedTriggerAnchors {
  const splitIdx = trigger.search(EXCLUSION_SPLIT_RE);
  const positivePart = splitIdx >= 0 ? trigger.slice(0, splitIdx) : trigger;
  const exclusionPart = splitIdx >= 0 ? trigger.slice(splitIdx).replace(EXCLUSION_SPLIT_RE, '') : '';

  const pos = extractAnchorsFromText(positivePart);
  const exc = extractAnchorsFromText(exclusionPart);

  return {
    positiveAscii: pos.ascii,
    positiveCjk: pos.cjk,
    exclusionAscii: exc.ascii,
    exclusionCjk: exc.cjk,
  };
}

function containsAsciiAnchor(lowerText: string, anchor: string): boolean {
  const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(anchor)}(?![a-z0-9])`, 'i');
  return re.test(lowerText);
}

function countMatchedBigrams(text: string, phrase: string): number {
  const chars = Array.from(phrase).filter((ch) => /[\u4e00-\u9fff]/.test(ch));
  if (chars.length < 3) return 0;
  let hits = 0;
  const seen = new Set<string>();
  for (let i = 0; i < chars.length - 1; i++) {
    const bg = chars[i] + chars[i + 1];
    if (seen.has(bg)) continue;
    seen.add(bg);
    if (text.includes(bg)) hits++;
  }
  return hits;
}

function scoreAnchorsAgainstText(
  text: string,
  anchors: ParsedTriggerAnchors,
): { score: number; positiveHits: number; strongHits: number } {
  if (!text.trim()) return { score: 0, positiveHits: 0, strongHits: 0 };
  const lower = text.toLowerCase();
  let score = 0;
  let positiveHits = 0;
  let strongHits = 0;

  for (const term of anchors.positiveAscii) {
    if (containsAsciiAnchor(lower, term)) {
      const weight = term.length >= 4 ? 4.8 : term.length === 3 ? 4.0 : 3.2;
      score += weight;
      positiveHits++;
      if (term.length >= 3) strongHits++;
    }
  }

  const matchedCjk = new Set<string>();
  for (const phrase of anchors.positiveCjk) {
    if (text.includes(phrase)) {
      matchedCjk.add(phrase);
      const weight = phrase.length >= 4 ? 5.2 : phrase.length === 3 ? 4.2 : 3.0;
      score += weight;
      positiveHits++;
      if (phrase.length >= 3) strongHits++;
    } else if (phrase.length >= 4) {
      const bigramHits = countMatchedBigrams(text, phrase);
      if (bigramHits >= 2) {
        score += 1.6;
        positiveHits++;
      }
    }
  }

  // Avoid double-counting overlapping sub-phrases if a parent phrase already matched.
  if (matchedCjk.size > 1) {
    const list = Array.from(matchedCjk);
    for (const shorter of list) {
      if (list.some((longer) => longer !== shorter && longer.includes(shorter))) {
        score = Math.max(0, score - 1.5);
      }
    }
  }

  return { score, positiveHits, strongHits };
}

function countExclusionHits(prompt: string, anchors: ParsedTriggerAnchors): number {
  const lower = prompt.toLowerCase();
  let hits = 0;
  for (const term of anchors.exclusionAscii) {
    if (containsAsciiAnchor(lower, term)) hits++;
  }
  for (const phrase of anchors.exclusionCjk) {
    if (prompt.includes(phrase)) hits++;
  }
  return hits;
}

export function routeCapsulesLocally(params: {
  prompt: string;
  recentContext?: readonly string[];
  capsules: readonly ProfileCapsule[];
  maxCapsules?: number;
}): ProfileCapsule[] {
  const prompt = params.prompt.trim();
  const maxCapsules = Math.max(1, params.maxCapsules ?? MAX_ROUTED_CAPSULES);
  if (!prompt || params.capsules.length === 0) return [];

  const contextJoined = (params.recentContext ?? [])
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-2)
    .join('\n');

  const scored: Array<{
    capsule: ProfileCapsule;
    score: number;
    positiveHits: number;
  }> = [];

  for (const capsule of params.capsules) {
    const anchors = parseTriggerAnchors(capsule.trigger);
    const promptMatch = scoreAnchorsAgainstText(prompt, anchors);
    const contextMatch = contextJoined
      ? scoreAnchorsAgainstText(contextJoined, anchors)
      : { score: 0, positiveHits: 0, strongHits: 0 };

    const exclusionHits = countExclusionHits(prompt, anchors);
    if (exclusionHits > 0 && promptMatch.strongHits < 2) {
      continue;
    }

    let totalScore = promptMatch.score + contextMatch.score * 0.35;
    if (exclusionHits > 0) {
      totalScore -= exclusionHits * 6.0;
    }

    if (totalScore >= LOCAL_ROUTE_MIN_SCORE && promptMatch.positiveHits + contextMatch.positiveHits > 0) {
      scored.push({
        capsule,
        score: totalScore,
        positiveHits: promptMatch.positiveHits,
      });
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score
      || b.positiveHits - a.positiveHits
      || a.capsule.id.localeCompare(b.capsule.id),
  );

  return scored.slice(0, maxCapsules).map((item) => item.capsule);
}

function parseRouterJsonOutput(rawText: string): string[] | null {
  let cleaned = rawText.replace(/\r\n/g, '\n').trim();
  if (!cleaned) return null;

  cleaned = cleaned.replace(/^<(?:think|thinking)>[\s\S]*?<\/(?:think|thinking)>\s*/i, '').trim();
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  const tryParse = (candidate: string): string[] | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      const checked = CapsuleRouterResponseSchema.safeParse(parsed);
      if (!checked.success) return null;
      return checked.data.ids;
    } catch {
      return null;
    }
  };

  const direct = tryParse(cleaned);
  if (direct !== null) return direct;

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return tryParse(cleaned.slice(firstBrace, lastBrace + 1));
  }
  return null;
}

const ROUTER_SYSTEM_INSTRUCTIONS = [
  'You are an ultra-fast memory capsule pre-router.',
  'Given lightweight capsule indices ({id, category, trigger}) and the current user message, select 0 to 3 capsule IDs that are genuinely relevant to personalizing or grounding the response.',
  'Strict rules:',
  '- Obey the negative/exclusion boundaries inside each capsule trigger ("排除：..." / "Exclude:...").',
  '- For pure objective knowledge Q&A, generic algorithm/syntax questions, or stateless text formatting/translation/cleaning, you MUST return {"ids": []}.',
  '- Output ONLY strict valid JSON in the exact shape {"ids": ["..."]} with no preamble, no explanation, and no markdown prose.',
].join('\n');

function buildRouterUserPrompt(params: {
  prompt: string;
  recentContext?: readonly string[];
  capsules: readonly ProfileCapsule[];
}): string {
  const index = params.capsules.map((cap) => ({
    id: cap.id,
    category: cap.category,
    trigger: cap.trigger,
  }));

  const recentLines = (params.recentContext ?? [])
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-2)
    .map((line) => (line.length > 220 ? `${line.slice(0, 220)}…` : line));

  const parts = [
    '[Capsule Indices]',
    JSON.stringify(index),
  ];

  if (recentLines.length > 0) {
    parts.push('', '[Recent Context]', ...recentLines);
  }

  const clippedPrompt = params.prompt.trim().length > 1500
    ? `${params.prompt.trim().slice(0, 1500)}…`
    : params.prompt.trim();

  parts.push('', '[Current User Message]', clippedPrompt);
  return parts.join('\n');
}

function createRouterTimeoutSignal(
  timeoutMs: number,
  callerSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Capsule router timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason ?? new Error('Aborted'));
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

export async function routeCapsules(params: RouteCapsulesParams): Promise<CapsuleRouteResult> {
  const startedAt = Date.now();
  const maxCapsules = Math.max(1, Math.min(MAX_ROUTED_CAPSULES, params.maxCapsules ?? MAX_ROUTED_CAPSULES));
  const prompt = params.prompt.trim();

  if (!prompt || params.capsules.length === 0) {
    return { capsules: [], method: 'none', latencyMs: Date.now() - startedAt };
  }

  const capsuleById = new Map(params.capsules.map((c) => [c.id, c]));
  const config = params.settings
    ? resolveUtilityAiConfig(params.settings, params.siwc)
    : undefined;

  if (!config || !config.configured) {
    const localCapsules = routeCapsulesLocally({
      prompt,
      recentContext: params.recentContext,
      capsules: params.capsules,
      maxCapsules,
    });
    return {
      capsules: localCapsules,
      method: 'local_rules',
      latencyMs: Date.now() - startedAt,
    };
  }

  const timeoutMs = Math.max(50, params.timeoutMs ?? DEFAULT_CAPSULE_ROUTER_TIMEOUT_MS);
  const { signal: routeSignal, cleanup } = createRouterTimeoutSignal(timeoutMs, params.signal);

  try {
    if (config.provider === 'chatgpt-oauth' && !params.resolveModel) {
      await ensureSiwcAccessToken(
        params.siwc,
        routeSignal,
        'ChatGPT OAuth not configured',
      );
    }

    const model = params.resolveModel
      ? params.resolveModel(config)
      : createUtilityLanguageModel(config, params.siwc);

    const isSiwc = config.provider === 'chatgpt-oauth';
    const noThinking = buildUtilityNoThinkingOptions(config);
    const hasNoThinking = Boolean(noThinking.reasoning || noThinking.providerOptions);
    const streamFn = params.streamText ?? streamText;
    const userPrompt = buildRouterUserPrompt({
      prompt,
      recentContext: params.recentContext,
      capsules: params.capsules,
    });

    const attemptRoute = async (useNoThinking: boolean): Promise<string> => {
      const effectiveNoThinking = useNoThinking ? noThinking : {};
      const mergedProviderOptions =
        isSiwc || effectiveNoThinking.providerOptions
          ? {
              ...(effectiveNoThinking.providerOptions ?? {}),
              ...(isSiwc
                ? {
                    openai: {
                      store: false,
                      systemMessageMode: 'developer' as const,
                    },
                  }
                : {}),
            }
          : undefined;

      const result = streamFn({
        model,
        instructions: ROUTER_SYSTEM_INSTRUCTIONS,
        messages: [{ role: 'user', content: userPrompt }],
        abortSignal: routeSignal,
        maxOutputTokens: 128,
        ...(effectiveNoThinking.reasoning ? { reasoning: effectiveNoThinking.reasoning } : {}),
        ...(mergedProviderOptions ? { providerOptions: mergedProviderOptions } : {}),
        ...(isSiwc ? { maxRetries: 0 } : { temperature: 0 }),
      });

      let text = '';
      const iterator = result.fullStream[Symbol.asyncIterator]();
      const abortPromise = new Promise<never>((_, reject) => {
        const fail = () => {
          reject(
            routeSignal.reason instanceof Error
              ? routeSignal.reason
              : new Error('Aborted'),
          );
        };
        if (routeSignal.aborted) fail();
        else routeSignal.addEventListener('abort', fail, { once: true });
      });

      try {
        while (true) {
          const step = await Promise.race([iterator.next(), abortPromise]);
          if (step.done) break;
          const part = step.value;
          if (routeSignal.aborted || part.type === 'abort') {
            throw routeSignal.reason instanceof Error
              ? routeSignal.reason
              : new Error('Aborted');
          }
          if (part.type === 'text-delta') {
            text += part.text;
          } else if (part.type === 'error') {
            throw part.error instanceof Error ? part.error : new Error(String(part.error));
          }
        }
      } finally {
        void iterator.return?.().catch(() => {});
      }
      return text;
    };

    let rawText: string;
    try {
      rawText = await attemptRoute(true);
    } catch (err) {
      if (
        hasNoThinking
        && config.provider === 'openai-compatible'
        && !routeSignal.aborted
        && isUnsupportedThinkingParamError(err)
      ) {
        rawText = await attemptRoute(false);
      } else {
        throw err;
      }
    }

    const parsedIds = parseRouterJsonOutput(rawText);
    if (parsedIds === null) {
      const fallbackCapsules = routeCapsulesLocally({
        prompt,
        recentContext: params.recentContext,
        capsules: params.capsules,
        maxCapsules,
      });
      return {
        capsules: fallbackCapsules,
        method: 'local_rules',
        latencyMs: Date.now() - startedAt,
        fallbackReason: 'invalid_json',
      };
    }

    const seen = new Set<string>();
    const selected: ProfileCapsule[] = [];
    for (const id of parsedIds) {
      if (seen.has(id)) continue;
      const cap = capsuleById.get(id);
      if (!cap) continue;
      seen.add(id);
      selected.push(cap);
      if (selected.length >= maxCapsules) break;
    }

    return {
      capsules: selected,
      method: 'utility_ai',
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    if (params.signal?.aborted) {
      throw err;
    }
    const localCapsules = routeCapsulesLocally({
      prompt,
      recentContext: params.recentContext,
      capsules: params.capsules,
      maxCapsules,
    });
    return {
      capsules: localCapsules,
      method: 'local_rules',
      latencyMs: Date.now() - startedAt,
      fallbackReason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    cleanup();
  }
}
