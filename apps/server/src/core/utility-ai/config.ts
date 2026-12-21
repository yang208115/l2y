import {
  ProviderKindSchema,
  type ProviderKind,
  type ProviderModelOption,
  type UpdateUtilityAiSettingsInput,
  type UtilityAiKeySource,
  type UtilityAiSettingsStatus,
} from '@l2y/shared';
import type { LanguageModel, streamText, ToolSet } from 'ai';
import type { SettingsRepo } from '../../db/repos.js';
import type { SiwcAuthManager } from '../../siwc/index.js';
import { createProviderLanguageModel } from '../provider-model.js';
import { resolveProviderSettings } from '../provider-settings.js';

export const DEFAULT_UTILITY_AI_PROVIDER: ProviderKind = 'openai-compatible';
export const DEFAULT_UTILITY_AI_TARGET_LANGUAGE = '简体中文';
export const UTILITY_PLAN_SHARED_INSTRUCTIONS =
  'You are a fast, precise software engineering utility assistant. Follow the task instructions at the end of the user message strictly, and output ONLY the requested result with no preamble, no explanation, and no extra commentary.';

const LITERAL_SECRET_RE =
  /(?:cfut_[A-Za-z0-9_-]{12,}|\bsk-[A-Za-z0-9_.-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|AIza[A-Za-z0-9_-]{20,}|(?<=Bearer\s)[A-Za-z0-9._-]{20,})/g;

export function redactSecrets(text: string): string {
  return text.replace(LITERAL_SECRET_RE, '<REDACTED_TOKEN>');
}

export type StreamTextCallOptions = Parameters<typeof streamText<ToolSet>>[0];
export type StreamReasoningOption = StreamTextCallOptions['reasoning'];
export type StreamProviderOptions = NonNullable<StreamTextCallOptions['providerOptions']>;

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

const UTILITY_KEYS = {
  provider: 'utilityAiProvider',
  model: 'utilityAiModel',
  baseUrl: 'utilityAiBaseUrl',
  apiKey: 'utilityAiApiKey',
  targetLanguage: 'utilityAiTargetLanguage',
  translateReasoning: 'utilityAiTranslateReasoning',
  translatePlan: 'utilityAiTranslatePlan',
  autoTitleOnPlan: 'utilityAiAutoTitleOnPlan',
  safetyGuardAskUserReview: 'utilityAiSafetyGuardAskUserReview',
} as const;

const PRESET_MODELS: Record<Exclude<ProviderKind, 'chatgpt-oauth'>, ReadonlyArray<string>> = {
  openai: ['gpt-5-mini', 'gpt-4.1-mini', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4o'],
  'openai-compatible': ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-5-mini', 'deepseek-chat', 'qwen-plus'],
  anthropic: ['claude-3-5-haiku-latest', 'claude-sonnet-4-5', 'claude-3-7-sonnet-latest'],
  google: ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-2.5-pro'],
};

export function presetModelsFor(
  provider: Exclude<ProviderKind, 'chatgpt-oauth'>,
): ProviderModelOption[] {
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
  safetyGuardAskUserReview: boolean;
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
  const safetyGuardAskUserReview = saved[UTILITY_KEYS.safetyGuardAskUserReview] !== '0';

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
    safetyGuardAskUserReview,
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
    safetyGuardAskUserReview: resolved.safetyGuardAskUserReview,
    safetyGuardReady: Boolean(resolved.apiKey || process.env.DASHSCOPE_API_KEY?.trim()),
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
  if (input.safetyGuardAskUserReview !== undefined) {
    entries[UTILITY_KEYS.safetyGuardAskUserReview] = input.safetyGuardAskUserReview ? '1' : '0';
  }

  settings.setMany(entries);
  return utilityAiStatus(settings, siwc);
}

export function createUtilityLanguageModel(
  config: ResolvedUtilityAiConfig,
  siwc?: SiwcAuthManager,
): LanguageModel {
  const { provider, model, apiKey, baseUrl } = config;
  if (!model) {
    throw new Error('请先配置辅助 AI 模型名称');
  }

  if (provider === 'chatgpt-oauth') {
    return createProviderLanguageModel({
      provider,
      model,
      siwc,
      siwcMissingMessage: '当前服务端未启用 ChatGPT 订阅授权',
    });
  }

  if (!apiKey) {
    throw new Error(`辅助 AI 缺少 ${provider} 所需 API Key`);
  }

  const validatedBase = validateUtilityHttpUrl(baseUrl);
  return createProviderLanguageModel({
    provider,
    model,
    apiKey,
    baseUrl: validatedBase,
    openAiCompatibleName: 'utility-openai-compatible',
    siwc,
    siwcMissingMessage: '当前服务端未启用 ChatGPT 订阅授权',
  });
}
