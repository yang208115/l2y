import path from 'node:path';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  ProviderKindSchema,
  type ChatMessage,
  type ProviderKind,
  type ProviderModelOption,
  type UpdateUtilityAiSettingsInput,
  type UtilityAiKeySource,
  type UtilityAiModelsRequest,
  type UtilityAiSettingsStatus,
  type UtilityAiTestRequest,
  type UtilityAiTestResult,
} from '@l2y/shared';
import {
  streamText,
  type LanguageModel,
  type TextStreamPart,
  type ToolSet,
} from 'ai';
import type { SettingsRepo } from '../db/repos.js';
import { createSiwcFetch, listSiwcModels, type SiwcAuthManager, type SiwcModelsService } from '../siwc/index.js';
import { resolveProviderSettings } from './provider-settings.js';

export const DEFAULT_UTILITY_AI_PROVIDER: ProviderKind = 'openai-compatible';
export const DEFAULT_UTILITY_AI_TARGET_LANGUAGE = '简体中文';
export const UTILITY_PLAN_SHARED_INSTRUCTIONS =
  'You are a fast, precise software engineering utility assistant. Follow the task instructions at the end of the user message strictly, and output ONLY the requested result with no preamble, no explanation, and no extra commentary.';

type StreamTextCallOptions = Parameters<typeof streamText<ToolSet>>[0];
type StreamReasoningOption = StreamTextCallOptions['reasoning'];
type StreamProviderOptions = NonNullable<StreamTextCallOptions['providerOptions']>;

export interface UtilityNoThinkingOptions {
  reasoning?: StreamReasoningOption;
  providerOptions?: StreamProviderOptions;
}

export function buildUtilityNoThinkingOptions(
  config: Pick<ResolvedUtilityAiConfig, 'provider' | 'model' | 'baseUrl'>,
): UtilityNoThinkingOptions {
  switch (config.provider) {
    case 'google':
    case 'anthropic':
    case 'openai':
    case 'chatgpt-oauth':
      return { reasoning: 'none' };
    case 'openai-compatible': {
      const baseUrl = config.baseUrl?.trim() ?? '';
      const model = config.model.trim();
      if (/volces\.com|ark\.cn-|bigmodel\.cn/i.test(baseUrl) || /^(?:doubao|glm)/i.test(model)) {
        return {
          providerOptions: {
            'utility-openai-compatible': { thinking: { type: 'disabled' } },
          },
        };
      }
      if (/^https?:\/\/api\.openai\.com(?:\/|$)/i.test(baseUrl)) {
        return /^(?:o\d|gpt-5|gpt-6)/i.test(model) ? { reasoning: 'none' } : {};
      }
      return {
        providerOptions: {
          'utility-openai-compatible': { enable_thinking: false },
        },
      };
    }
  }
}

export function isUnsupportedThinkingParamError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { statusCode?: unknown; responseBody?: unknown; message?: unknown };
  const statusCode = typeof record.statusCode === 'number' ? record.statusCode : undefined;
  const message = err instanceof Error ? err.message : String(err);
  const body = typeof record.responseBody === 'string' ? record.responseBody : '';
  const combined = `${message}\n${body}`;

  const looksLikeBadRequest = statusCode === 400 || /\b400\b/.test(combined);
  const mentionsThinkingField =
    /enable_thinking|thinking|reasoning_effort|extra_forbidden|unrecognized|unknown field|additional properties|unsupported parameter|invalid parameter/i.test(
      combined,
    );

  if (statusCode === 400 && mentionsThinkingField) return true;
  if (looksLikeBadRequest && mentionsThinkingField) return true;
  return /extra_forbidden|unknown field.*(?:enable_thinking|thinking|reasoning_effort)|unsupported parameter.*(?:enable_thinking|thinking|reasoning_effort)/i.test(
    combined,
  );
}

export function formatPlanPrefix(plan: string): string {
  return `[Agy Execution Plan]\n${plan.trim()}`;
}

const UTILITY_KEYS = {
  provider: 'utilityAiProvider',
  model: 'utilityAiModel',
  baseUrl: 'utilityAiBaseUrl',
  apiKey: 'utilityAiApiKey',
  targetLanguage: 'utilityAiTargetLanguage',
  translateReasoning: 'utilityAiTranslateReasoning',
  translatePlan: 'utilityAiTranslatePlan',
  autoTitleOnPlan: 'utilityAiAutoTitleOnPlan',
} as const;

const PRESET_MODELS: Record<Exclude<ProviderKind, 'chatgpt-oauth'>, ReadonlyArray<string>> = {
  openai: ['gpt-5-mini', 'gpt-4.1-mini', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4o'],
  'openai-compatible': ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-5-mini', 'deepseek-chat', 'qwen-plus'],
  anthropic: ['claude-3-5-haiku-latest', 'claude-sonnet-4-5', 'claude-3-7-sonnet-latest'],
  google: ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-pro'],
};

function presetModelsFor(provider: Exclude<ProviderKind, 'chatgpt-oauth'>): ProviderModelOption[] {
  return PRESET_MODELS[provider].map((id) => ({ id, name: id, provider }));
}

function maskKeyHint(key?: string): string {
  if (!key) return '';
  return key.length > 8 ? `••••${key.slice(-4)}` : '••••';
}

export function validateUtilityHttpUrl(raw?: string): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid base URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL must use http:// or https://');
  }
  return trimmed.replace(/\/+$/, '');
}

export interface ResolvedUtilityAiConfig {
  provider: ProviderKind;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  hasDedicatedApiKey: boolean;
  apiKeySource: UtilityAiKeySource;
  configured: boolean;
  targetLanguage: string;
  translateReasoning: boolean;
  translatePlan: boolean;
  autoTitleOnPlan: boolean;
}

export function resolveUtilityAiConfig(
  settings: SettingsRepo,
  siwc?: SiwcAuthManager,
  override?: {
    provider?: ProviderKind;
    model?: string;
    baseUrl?: string;
    apiKey?: string;
  },
): ResolvedUtilityAiConfig {
  const saved = settings.getAll();
  const globalSaved = resolveProviderSettings(settings);

  const parsedProvider = ProviderKindSchema.safeParse(override?.provider ?? saved[UTILITY_KEYS.provider]);
  const provider: ProviderKind = parsedProvider.success
    ? parsedProvider.data
    : DEFAULT_UTILITY_AI_PROVIDER;

  const model = (override?.model !== undefined ? override.model : saved[UTILITY_KEYS.model] ?? '').trim();
  const targetLanguage = saved[UTILITY_KEYS.targetLanguage]?.trim() || DEFAULT_UTILITY_AI_TARGET_LANGUAGE;
  const translateReasoning = saved[UTILITY_KEYS.translateReasoning] === '1';
  const translatePlan = saved[UTILITY_KEYS.translatePlan] === '1';
  const autoTitleOnPlan = saved[UTILITY_KEYS.autoTitleOnPlan] === '1';

  const dedicatedSavedKey = saved[UTILITY_KEYS.apiKey]?.trim() || '';
  const hasDedicatedApiKey = Boolean(dedicatedSavedKey);

  const rawOverrideBase = override?.baseUrl?.trim();
  const rawSavedBase = saved[UTILITY_KEYS.baseUrl]?.trim();
  const baseUrl =
    rawOverrideBase ||
    rawSavedBase ||
    (provider === 'openai' || provider === 'openai-compatible'
      ? globalSaved.openaiBaseUrl
      : undefined) ||
    undefined;

  let apiKey: string | undefined;
  let apiKeySource: UtilityAiKeySource = 'none';

  if (provider === 'chatgpt-oauth') {
    const ready = Boolean(siwc?.isProfileReadySync('siwc:active'));
    apiKeySource = ready ? 'oauth' : 'none';
  } else {
    const overrideKey = override?.apiKey?.trim();
    const globalLocalKey =
      provider === 'anthropic'
        ? saved.anthropicApiKey?.trim()
        : provider === 'google'
          ? saved.googleApiKey?.trim()
          : saved.openaiApiKey?.trim();
    const envKey =
      provider === 'anthropic'
        ? process.env.ANTHROPIC_API_KEY?.trim()
        : provider === 'google'
          ? process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim()
          : process.env.OPENAI_API_KEY?.trim();

    if (overrideKey) {
      apiKey = overrideKey;
      apiKeySource = 'dedicated';
    } else if (dedicatedSavedKey) {
      apiKey = dedicatedSavedKey;
      apiKeySource = 'dedicated';
    } else if (globalLocalKey) {
      apiKey = globalLocalKey;
      apiKeySource = 'global';
    } else if (envKey) {
      apiKey = envKey;
      apiKeySource = 'env';
    }
  }

  return {
    provider,
    model,
    baseUrl,
    apiKey,
    hasDedicatedApiKey,
    apiKeySource,
    configured: Boolean(model) && apiKeySource !== 'none',
    targetLanguage,
    translateReasoning,
    translatePlan,
    autoTitleOnPlan,
  };
}

export function utilityAiStatus(
  settings: SettingsRepo,
  siwc?: SiwcAuthManager,
): UtilityAiSettingsStatus {
  const resolved = resolveUtilityAiConfig(settings, siwc);
  const savedBaseUrl = settings.get(UTILITY_KEYS.baseUrl)?.trim() ?? '';
  return {
    provider: resolved.provider,
    model: resolved.model,
    baseUrl: savedBaseUrl,
    hasDedicatedApiKey: resolved.hasDedicatedApiKey,
    apiKeyHint: maskKeyHint(resolved.apiKey),
    apiKeySource: resolved.apiKeySource,
    configured: resolved.configured,
    targetLanguage: resolved.targetLanguage,
    translateReasoning: resolved.translateReasoning,
    translatePlan: resolved.translatePlan,
    autoTitleOnPlan: resolved.autoTitleOnPlan,
  };
}

export function updateUtilityAiSettings(
  settings: SettingsRepo,
  input: UpdateUtilityAiSettingsInput,
  siwc?: SiwcAuthManager,
): UtilityAiSettingsStatus {
  const entries: Record<string, string | undefined> = {};

  if (input.provider !== undefined) {
    entries[UTILITY_KEYS.provider] = input.provider;
  }
  if (input.model !== undefined) {
    entries[UTILITY_KEYS.model] = input.model;
  }
  if (input.baseUrl !== undefined) {
    const validated = validateUtilityHttpUrl(input.baseUrl);
    entries[UTILITY_KEYS.baseUrl] = validated ?? '';
  }
  if (input.apiKey !== undefined) {
    entries[UTILITY_KEYS.apiKey] = input.apiKey;
  }
  if (input.targetLanguage !== undefined) {
    entries[UTILITY_KEYS.targetLanguage] = input.targetLanguage;
  }
  if (input.translateReasoning !== undefined) {
    entries[UTILITY_KEYS.translateReasoning] = input.translateReasoning ? '1' : '0';
  }
  if (input.translatePlan !== undefined) {
    entries[UTILITY_KEYS.translatePlan] = input.translatePlan ? '1' : '0';
  }
  if (input.autoTitleOnPlan !== undefined) {
    entries[UTILITY_KEYS.autoTitleOnPlan] = input.autoTitleOnPlan ? '1' : '0';
  }

  settings.setMany(entries);
  return utilityAiStatus(settings, siwc);
}

/**
 * Determine whether automatic translation can be skipped because the text is already written
 * predominantly in the target language or contains only code/paths/symbols.
 */
export function shouldSkipAutoTranslation(text: string, targetLanguage: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 4) return true;

  const prose = trimmed
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/g, ' ');

  const cjkCount = (prose.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinWords = (prose.match(/[A-Za-z]{2,}/g) ?? []).length;

  if (cjkCount + latinWords < 2) {
    return true;
  }

  if (/中文|chinese|\bzh\b|简体|繁體|繁体|汉语|漢語/i.test(targetLanguage)) {
    const ratio = cjkCount / (cjkCount + latinWords);
    return cjkCount >= 4 && ratio >= 0.55;
  }

  if (/english|\ben\b|英文|英语/i.test(targetLanguage)) {
    return latinWords >= 4 && cjkCount === 0 && !/[\u3040-\u30ff\uac00-\ud7af]/.test(prose);
  }

  return false;
}

export function sanitizeGeneratedTitle(raw: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? '';
  if (!firstLine) return '';

  let cleaned = firstLine.replace(/^#+\s*/, '').trim();

  // Strip prefixes, wrapping quotes/brackets, and trailing punctuation iteratively.
  for (let i = 0; i < 3; i++) {
    const prev = cleaned;
    cleaned = cleaned
      .replace(/^(?:会话标题|对话标题|标题|Title)\s*[:：]\s*/i, '')
      .replace(/^["'“”‘’`「『《]+/, '')
      .replace(/[。.!！?？:：;；,，]+$/g, '')
      .replace(/["'“”‘’`」』》]+$/, '')
      .replace(/[。.!！?？:：;；,，]+$/g, '')
      .trim();
    if (cleaned === prev) break;
  }

  cleaned = cleaned.replace(/\s+/g, ' ').trim();

  if (!cleaned) return '';
  return Array.from(cleaned).slice(0, 40).join('').trim();
}

function excerptBlock(text: string, maxChars: number): string {
  const compact = text.trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars)}…`;
}

export function buildTitleContextPrompt(params: {
  workspacePath?: string;
  messages: ChatMessage[];
  currentPrompt?: string;
  plan?: string;
  targetLanguage: string;
}): string {
  const sections: string[] = [];

  const plan = params.plan?.trim();
  if (plan) {
    // Share the leading prefix with translatePlan so provider Prompt Cache hits on plan tokens.
    const leadingChunk = splitLongPlanChunks(plan)[0] ?? plan;
    sections.push(formatPlanPrefix(leadingChunk));
  }

  const contextLines: string[] = [];
  contextLines.push(`目标标题语言：${params.targetLanguage}`);

  if (params.workspacePath?.trim()) {
    contextLines.push(
      `工作区目录：${path.basename(params.workspacePath.trim()) || params.workspacePath.trim()}`,
    );
  }

  const nonSystem = params.messages.filter((m) => m.senderType !== 'system');
  const historyLines: string[] = [];
  const selected: ChatMessage[] = [];
  if (nonSystem.length > 0) {
    const firstUserIdx = nonSystem.findIndex((m) => m.senderType === 'user');
    const recent = nonSystem.slice(-10);
    const seenIds = new Set<string>();
    if (firstUserIdx >= 0 && !recent.some((m) => m.id === nonSystem[firstUserIdx].id)) {
      selected.push(nonSystem[firstUserIdx]);
      seenIds.add(nonSystem[firstUserIdx].id);
    }
    for (const msg of recent) {
      if (!seenIds.has(msg.id)) {
        selected.push(msg);
        seenIds.add(msg.id);
      }
    }
  }

  let budget = 4000;
  for (const msg of selected) {
    const body = msg.content.trim();
    if (!body) continue;
    const roleLabel =
      msg.senderType === 'user' ? '用户' : msg.senderName || msg.senderType;
    const line = `[${roleLabel}]: ${excerptBlock(body, 600)}`;
    if (budget - line.length < 0 && historyLines.length > 0) break;
    historyLines.push(line);
    budget -= line.length;
  }

  if (historyLines.length > 0) {
    contextLines.push(`对话上下文：\n${historyLines.join('\n')}`);
  }

  const prompt = params.currentPrompt?.trim();
  const lastUserMsg = [...nonSystem].reverse().find((m) => m.senderType === 'user');
  if (prompt && prompt !== lastUserMsg?.content.trim()) {
    contextLines.push(`当前任务指令：\n${excerptBlock(prompt, 800)}`);
  }

  sections.push(`[Session Context]\n${contextLines.join('\n\n')}`);
  sections.push(
    `[Task]\n` +
      `Generate a concise single-line session title in ${params.targetLanguage} summarizing the core task/goal from the context${plan ? ' and execution plan' : ''} above.\n` +
      `Rules:\n` +
      `- Keep it short and descriptive (around 6 to 20 Chinese characters, or 3 to 7 English words, max 30 characters).\n` +
      `- Output ONLY the single-line title text: no quotes, no Markdown, no prefixes like "标题：" or "Plan:", and no trailing punctuation.`,
  );

  return sections.join('\n\n');
}

export function splitLongPlanChunks(plan: string, maxChunkChars = 18_000): string[] {
  if (plan.length <= maxChunkChars) return [plan];

  const sections = plan.split(/\n(?=##\s)/);
  const chunks: string[] = [];
  let current = '';

  const pushPart = (part: string) => {
    if (!current) {
      current = part;
      return;
    }
    if (current.length + part.length + 1 <= maxChunkChars) {
      current += `\n${part}`;
    } else {
      chunks.push(current);
      current = part;
    }
  };

  for (const section of sections) {
    if (section.length <= maxChunkChars) {
      pushPart(section);
      continue;
    }
    // Split an oversized section along paragraph boundaries.
    const paragraphs = section.split(/\n\n+/);
    for (const para of paragraphs) {
      if (para.length <= maxChunkChars) {
        if (!current) {
          current = para;
        } else if (current.length + para.length + 2 <= maxChunkChars) {
          current += `\n\n${para}`;
        } else {
          chunks.push(current);
          current = para;
        }
      } else {
        if (current) {
          chunks.push(current);
          current = '';
        }
        for (let i = 0; i < para.length; i += maxChunkChars) {
          chunks.push(para.slice(i, i + maxChunkChars));
        }
      }
    }
  }

  if (current) chunks.push(current);
  return chunks;
}

function createAbortSignalWithTimeout(timeoutMs: number, callerSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Utility AI request timed out after ${Math.round(timeoutMs / 1000)}s`));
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

class AsyncSemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

export interface UtilityAiServiceOptions {
  settings: SettingsRepo;
  siwc?: SiwcAuthManager;
  siwcModels?: SiwcModelsService;
  resolveModel?: (config: ResolvedUtilityAiConfig) => LanguageModel;
  streamText?: (options: Parameters<typeof streamText<ToolSet>>[0]) => {
    fullStream: AsyncIterable<TextStreamPart<ToolSet>>;
  };
  fetch?: typeof globalThis.fetch;
  maxConcurrency?: number;
}

export class UtilityAiService {
  private readonly semaphore: AsyncSemaphore;
  private readonly unsupportedNoThinkingTargets = new Set<string>();

  constructor(private readonly options: UtilityAiServiceOptions) {
    this.semaphore = new AsyncSemaphore(Math.max(1, options.maxConcurrency ?? 2));
  }

  getStatus(): UtilityAiSettingsStatus {
    return utilityAiStatus(this.options.settings, this.options.siwc);
  }

  updateSettings(input: UpdateUtilityAiSettingsInput): UtilityAiSettingsStatus {
    return updateUtilityAiSettings(this.options.settings, input, this.options.siwc);
  }

  private resolveLanguageModelSync(config: ResolvedUtilityAiConfig): LanguageModel {
    if (this.options.resolveModel) {
      return this.options.resolveModel(config);
    }

    const { provider, model, apiKey, baseUrl } = config;
    if (!model) {
      throw new Error('请先配置辅助 AI 模型名称');
    }

    if (provider === 'chatgpt-oauth') {
      if (!this.options.siwc) {
        throw new Error('当前服务端未启用 ChatGPT 订阅授权');
      }
      return createOpenAI({
        apiKey: 'siwc-oauth',
        baseURL: this.options.siwc.getResponsesBaseUrl('siwc:active'),
        fetch: createSiwcFetch(this.options.siwc, 'siwc:active'),
      }).responses(model);
    }

    if (!apiKey) {
      throw new Error(`辅助 AI 缺少 ${provider} 所需 API Key`);
    }

    const validatedBase = validateUtilityHttpUrl(baseUrl);
    switch (provider) {
      case 'anthropic':
        return createAnthropic({ apiKey, baseURL: validatedBase })(model);
      case 'google':
        return createGoogle({ apiKey, baseURL: validatedBase })(model);
      case 'openai':
        return createOpenAI({ apiKey, baseURL: validatedBase })(model);
      case 'openai-compatible':
        return createOpenAICompatible({
          name: 'utility-openai-compatible',
          apiKey,
          baseURL: validatedBase ?? 'https://api.openai.com/v1',
        })(model);
    }
  }

  private async runModelText(params: {
    config: ResolvedUtilityAiConfig;
    instructions: string;
    prompt: string;
    timeoutMs: number;
    signal?: AbortSignal;
    maxOutputTokens?: number;
  }): Promise<string> {
    const { config, instructions, prompt, timeoutMs, signal, maxOutputTokens } = params;
    const { signal: effectiveSignal, cleanup } = createAbortSignalWithTimeout(timeoutMs, signal);

    try {
      if (config.provider === 'chatgpt-oauth' && !this.options.resolveModel) {
        if (!this.options.siwc) {
          throw new Error('当前服务端未启用 ChatGPT 订阅授权');
        }
        await this.options.siwc.getAccessToken('siwc:active', effectiveSignal);
      }

      const model = this.resolveLanguageModelSync(config);
      const isSiwc = config.provider === 'chatgpt-oauth';
      const streamFn = this.options.streamText ?? streamText;
      const targetKey = `${config.provider}|${config.baseUrl ?? ''}|${config.model}`;
      const noThinking = this.unsupportedNoThinkingTargets.has(targetKey)
        ? {}
        : buildUtilityNoThinkingOptions(config);
      const hasNoThinkingOptions = Boolean(noThinking.reasoning || noThinking.providerOptions);

      const attemptRun = async (useNoThinking: boolean): Promise<string> => {
        const effectiveNoThinking = useNoThinking ? noThinking : {};
        const mergedProviderOptions: StreamProviderOptions | undefined =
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
          instructions,
          messages: [{ role: 'user', content: prompt }],
          abortSignal: effectiveSignal,
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
          ...(effectiveNoThinking.reasoning ? { reasoning: effectiveNoThinking.reasoning } : {}),
          ...(mergedProviderOptions ? { providerOptions: mergedProviderOptions } : {}),
          ...(isSiwc
            ? { maxRetries: 0 }
            : { temperature: 0.2 }),
        });

        let text = '';
        for await (const part of result.fullStream) {
          if (effectiveSignal.aborted || part.type === 'abort') {
            throw effectiveSignal.reason instanceof Error
              ? effectiveSignal.reason
              : new Error('Aborted');
          }
          if (part.type === 'text-delta') {
            text += part.text;
          } else if (part.type === 'error') {
            throw part.error instanceof Error ? part.error : new Error(String(part.error));
          }
        }
        return text.trim();
      };

      try {
        return await attemptRun(true);
      } catch (err) {
        if (
          hasNoThinkingOptions &&
          config.provider === 'openai-compatible' &&
          !effectiveSignal.aborted &&
          isUnsupportedThinkingParamError(err)
        ) {
          this.unsupportedNoThinkingTargets.add(targetKey);
          return await attemptRun(false);
        }
        throw err;
      }
    } finally {
      cleanup();
    }
  }

  async fetchModels(override?: UtilityAiModelsRequest): Promise<{
    source: 'live' | 'preset';
    models: ProviderModelOption[];
    warning?: string;
  }> {
    const resolved = resolveUtilityAiConfig(this.options.settings, this.options.siwc, {
      provider: override?.provider,
      baseUrl: override?.baseUrl,
      apiKey: override?.apiKey,
    });
    const fetcher = this.options.fetch ?? globalThis.fetch;

    if (resolved.provider === 'chatgpt-oauth') {
      if (!this.options.siwc || !this.options.siwc.isProfileReadySync('siwc:active')) {
        return {
          source: 'live',
          models: [],
          warning: '尚未完成 ChatGPT 订阅登录，请先在「接口与模型」中登录。',
        };
      }
      try {
        const siwcModels = this.options.siwcModels
          ? await this.options.siwcModels.read()
          : await listSiwcModels(this.options.siwc, { reference: 'siwc:active' });
        return {
          source: 'live',
          models: siwcModels.map((m) => ({
            id: m.slug,
            name: m.displayName,
            provider: 'chatgpt-oauth' as const,
          })),
        };
      } catch (err) {
        return {
          source: 'live',
          models: [],
          warning: err instanceof Error ? err.message : '获取 ChatGPT 模型失败',
        };
      }
    }

    const customBase = validateUtilityHttpUrl(resolved.baseUrl);
    const provider = resolved.provider;

    if (!resolved.apiKey) {
      return {
        source: 'preset',
        models: presetModelsFor(provider),
        warning: '未检测到可用 API Key，已显示推荐模型列表',
      };
    }

    try {
      if (provider === 'openai' || provider === 'openai-compatible') {
        const base = customBase || 'https://api.openai.com/v1';
        const res = await fetcher(`${base}/models`, {
          headers: { Authorization: `Bearer ${resolved.apiKey}` },
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { data?: Array<{ id?: unknown }> };
        if (Array.isArray(data.data)) {
          const seen = new Set<string>();
          const items: ProviderModelOption[] = [];
          for (const entry of data.data) {
            if (typeof entry?.id === 'string' && entry.id.trim() && !seen.has(entry.id.trim())) {
              const id = entry.id.trim();
              seen.add(id);
              items.push({ id, name: id, provider });
            }
            if (items.length >= 200) break;
          }
          if (items.length > 0) return { source: 'live', models: items };
        }
      } else if (provider === 'anthropic') {
        const base = customBase || 'https://api.anthropic.com';
        const endpoint = base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
        const res = await fetcher(endpoint, {
          headers: {
            'x-api-key': resolved.apiKey,
            'anthropic-version': '2023-06-01',
          },
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as { data?: Array<{ id?: unknown; display_name?: unknown }> };
        if (Array.isArray(data.data)) {
          const items: ProviderModelOption[] = [];
          for (const entry of data.data) {
            if (typeof entry?.id === 'string' && entry.id.trim()) {
              const id = entry.id.trim();
              const name =
                typeof entry.display_name === 'string' && entry.display_name.trim()
                  ? entry.display_name.trim()
                  : id;
              items.push({ id, name, provider });
            }
            if (items.length >= 200) break;
          }
          if (items.length > 0) return { source: 'live', models: items };
        }
      } else if (provider === 'google') {
        const base = customBase || 'https://generativelanguage.googleapis.com/v1beta';
        const endpoint =
          base.endsWith('/v1beta') || base.endsWith('/v1') ? `${base}/models` : `${base}/v1beta/models`;
        const res = await fetcher(endpoint, {
          headers: { 'x-goog-api-key': resolved.apiKey },
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as {
          models?: Array<{
            name?: unknown;
            displayName?: unknown;
            supportedGenerationMethods?: unknown;
          }>;
        };
        if (Array.isArray(data.models)) {
          const items: ProviderModelOption[] = [];
          for (const entry of data.models) {
            const rawName = typeof entry?.name === 'string' ? entry.name.trim() : '';
            if (!rawName) continue;
            const methods = Array.isArray(entry.supportedGenerationMethods)
              ? entry.supportedGenerationMethods
              : [];
            if (methods.length > 0 && !methods.includes('generateContent')) continue;
            const id = rawName.startsWith('models/') ? rawName.slice('models/'.length) : rawName;
            const name =
              typeof entry.displayName === 'string' && entry.displayName.trim()
                ? entry.displayName.trim()
                : id;
            items.push({ id, name, provider });
            if (items.length >= 200) break;
          }
          if (items.length > 0) return { source: 'live', models: items };
        }
      }

      return {
        source: 'preset',
        models: presetModelsFor(provider),
        warning: '接口已响应但未返回模型列表，已回退至推荐列表',
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : '拉取模型失败';
      return {
        source: 'preset',
        models: presetModelsFor(provider),
        warning: `已回退至推荐列表（实时拉取失败：${reason}）`,
      };
    }
  }

  async testConnection(override?: UtilityAiTestRequest): Promise<UtilityAiTestResult> {
    const startedAt = Date.now();
    try {
      const resolved = resolveUtilityAiConfig(this.options.settings, this.options.siwc, {
        provider: override?.provider,
        model: override?.model,
        baseUrl: override?.baseUrl,
        apiKey: override?.apiKey,
      });
      if (!resolved.model) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error: '请先填写或选择模型名称',
        };
      }
      if (resolved.apiKeySource === 'none') {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          error:
            resolved.provider === 'chatgpt-oauth'
              ? '尚未完成 ChatGPT 订阅授权登录'
              : '未检测到可用 API Key（请填写独立密钥或配置全局密钥）',
        };
      }
      const reply = await this.runModelText({
        config: resolved,
        instructions: 'Reply concisely.',
        prompt: 'Reply with OK',
        timeoutMs: 15_000,
        maxOutputTokens: 32,
      });
      return {
        ok: true,
        latencyMs: Date.now() - startedAt,
        reply: reply || 'OK',
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async translateReasoning(
    text: string,
    options?: { signal?: AbortSignal; force?: boolean; targetLanguage?: string },
  ): Promise<string | null> {
    const config = resolveUtilityAiConfig(this.options.settings, this.options.siwc);
    if (!config.configured) return null;

    const trimmed = text.trim();
    if (!trimmed) return null;

    const targetLanguage = options?.targetLanguage?.trim() || config.targetLanguage;
    if (!options?.force && shouldSkipAutoTranslation(trimmed, targetLanguage)) {
      return null;
    }

    const bounded = trimmed.length > 24_000 ? `${trimmed.slice(0, 24_000)}\n...` : trimmed;
    const instructions =
      `You are a precise technical translator. Translate the AI's internal reasoning below into ${targetLanguage}.\n` +
      `Rules:\n` +
      `- Preserve paragraph breaks, step ordering, and original reasoning tone.\n` +
      `- Keep code identifiers, file paths, symbol names, CLI commands, and inline code intact.\n` +
      `- Output ONLY the translated text with no preamble, explanation, or wrapping quotes.`;

    return this.semaphore.run(async () => {
      const translated = await this.runModelText({
        config,
        instructions,
        prompt: bounded,
        timeoutMs: 60_000,
        signal: options?.signal,
      });
      return translated || null;
    });
  }

  async translatePlan(
    plan: string,
    options?: { signal?: AbortSignal; force?: boolean; targetLanguage?: string },
  ): Promise<string | null> {
    const config = resolveUtilityAiConfig(this.options.settings, this.options.siwc);
    if (!config.configured) return null;

    const trimmed = plan.trim();
    if (!trimmed) return null;

    const targetLanguage = options?.targetLanguage?.trim() || config.targetLanguage;
    if (!options?.force && shouldSkipAutoTranslation(trimmed, targetLanguage)) {
      return null;
    }

    const chunks = splitLongPlanChunks(trimmed);
    return this.semaphore.run(async () => {
      const translatedChunks: string[] = [];
      for (const chunk of chunks) {
        if (options?.signal?.aborted) return null;
        const prompt =
          `${formatPlanPrefix(chunk)}\n\n` +
          `[Task]\n` +
          `Translate the Markdown execution plan above into ${targetLanguage}.\n` +
          `Rules:\n` +
          `- Preserve ALL Markdown formatting (headings, bullets, numbered lists, tables, links, blockquotes, and fenced code blocks).\n` +
          `- Do NOT translate file paths, symbol/function/type names, CLI commands, environment variables, or fenced code blocks.\n` +
          `- Output ONLY the translated Markdown with no preamble or extra commentary.`;
        const part = await this.runModelText({
          config,
          instructions: UTILITY_PLAN_SHARED_INSTRUCTIONS,
          prompt,
          timeoutMs: 90_000,
          signal: options?.signal,
        });
        translatedChunks.push(part || chunk);
      }
      const joined = translatedChunks.join('\n\n').trim();
      return joined || null;
    });
  }

  async generateSessionTitle(params: {
    workspacePath?: string;
    messages: ChatMessage[];
    currentPrompt?: string;
    plan?: string;
    signal?: AbortSignal;
    targetLanguage?: string;
  }): Promise<string | null> {
    const config = resolveUtilityAiConfig(this.options.settings, this.options.siwc);
    if (!config.configured) return null;

    const targetLanguage = params.targetLanguage?.trim() || config.targetLanguage;
    const contextPrompt = buildTitleContextPrompt({
      workspacePath: params.workspacePath,
      messages: params.messages,
      currentPrompt: params.currentPrompt,
      plan: params.plan,
      targetLanguage,
    });

    return this.semaphore.run(async () => {
      const raw = await this.runModelText({
        config,
        instructions: UTILITY_PLAN_SHARED_INSTRUCTIONS,
        prompt: contextPrompt,
        timeoutMs: 25_000,
        signal: params.signal,
        maxOutputTokens: 256,
      });
      const sanitized = sanitizeGeneratedTitle(raw);
      return sanitized || null;
    });
  }
}
