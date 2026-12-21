import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { ProviderKind } from '@l2y/shared';
import type { LanguageModel } from 'ai';
import { createSiwcFetch, type SiwcAuthManager } from '../siwc/index.js';

const DEFAULT_SIWC_MISSING_MESSAGE =
  'Sign in with ChatGPT is not available in this server configuration.';

export interface CreateProviderLanguageModelParams {
  provider: ProviderKind;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  openAiCompatibleName?: string;
  siwc?: SiwcAuthManager;
  siwcMissingMessage?: string;
}

/** Preflight SIWC OAuth access token before constructing/streaming a chatgpt-oauth model. */
export async function ensureSiwcAccessToken(
  siwc: SiwcAuthManager | undefined,
  signal?: AbortSignal,
  missingMessage = DEFAULT_SIWC_MISSING_MESSAGE,
): Promise<void> {
  if (!siwc) {
    throw new Error(missingMessage);
  }
  await siwc.getAccessToken('siwc:active', signal, { requireActive: true });
}

/** Construct a Vercel AI SDK LanguageModel from resolved provider credentials and endpoints. */
export function createProviderLanguageModel(
  params: CreateProviderLanguageModelParams,
): LanguageModel {
  const {
    provider,
    model,
    apiKey,
    baseUrl,
    openAiCompatibleName,
    siwc,
    siwcMissingMessage = DEFAULT_SIWC_MISSING_MESSAGE,
  } = params;

  if (provider === 'chatgpt-oauth') {
    if (!siwc) {
      throw new Error(siwcMissingMessage);
    }
    const session = siwc.getSession();
    return createOpenAI({
      apiKey: 'siwc-oauth',
      baseURL: siwc.getResponsesBaseUrl(session),
      fetch: createSiwcFetch(siwc, session),
    }).responses(model);
  }

  if (!apiKey) {
    throw new Error(`Missing API key for provider "${provider}".`);
  }

  switch (provider) {
    case 'anthropic':
      return createAnthropic({ apiKey, baseURL: baseUrl })(model);
    case 'google':
      return createGoogle({ apiKey, baseURL: baseUrl })(model);
    case 'openai':
      return createOpenAI({ apiKey, baseURL: baseUrl })(model);
    case 'openai-compatible':
      return createOpenAICompatible({
        name: openAiCompatibleName ?? 'openai-compatible',
        apiKey,
        baseURL: baseUrl ?? 'https://api.openai.com/v1',
      })(model);
  }
}
