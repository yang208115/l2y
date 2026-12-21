import type {
  CustomAgent,
  Persona,
  ProviderSettings,
} from '@l2y/shared';
import type {
  LanguageModel,
  ModelMessage,
  streamText,
  TextStreamPart,
  ToolSet,
} from 'ai';
import type { CapsuleRouteResult, RouteCapsulesParams } from '../../core/capsule-router.js';
import type { PersonalRuntimeContextSnapshot } from '../../core/context-analysis.js';
import { estimateTokens } from '../../core/context-analysis.js';
import type { ProfileMemoryService } from '../../core/profile-memory.js';
import { createProviderLanguageModel, ensureSiwcAccessToken } from '../../core/provider-model.js';
import { resolveProviderSettings } from '../../core/provider-settings.js';
import { createUtilityLanguageModel, resolveUtilityAiConfig } from '../../core/utility-ai.js';
import type {
  ArtifactRepo,
  CustomAgentRepo,
  McpServerRepo,
  MemoryRepo,
  PluginRepo,
  SettingsRepo,
  SkillRepo,
} from '../../db/repos.js';
import type { McpManager } from '../../mcp/manager.js';
import type { SiwcAuthManager } from '../../siwc/index.js';
import {
  DEFAULT_MAX_STREAM_RETRIES,
  DEFAULT_MAX_TOTAL_STREAM_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
} from '../personal-stream-retry.js';

export const MAX_SUBAGENT_STEPS_DEFAULT = 15;
export const MCP_ARTIFACT_THRESHOLD_BYTES = 16 * 1024;
export const CODEX_SUBSCRIPTION_TOOLS = new Set(['web_search', 'web_fetch', 'generate_image']);

export interface PersonalAgentOptions {
  settings?: SettingsRepo;
  memories?: MemoryRepo;
  profileMemory?: ProfileMemoryService;
  capsuleRouter?: (params: RouteCapsulesParams) => Promise<CapsuleRouteResult>;
  skills?: SkillRepo;
  plugins?: PluginRepo;
  mcpServers?: McpServerRepo;
  mcpManager?: McpManager;
  customAgents?: CustomAgentRepo;
  artifactsRepo?: ArtifactRepo;
  dataDir?: string;
  siwc?: SiwcAuthManager;
  onContextSnapshot?: (roomId: string, snapshot: PersonalRuntimeContextSnapshot) => void;
  maxStreamRetries?: number;
  maxTotalStreamRetries?: number;
  retryBaseDelayMs?: number;
  pluginAgentTimeoutMs?: number;
  resolveModel?: (persona: Persona | undefined, settings: ProviderSettings) => LanguageModel;
  streamText?: (options: Parameters<typeof streamText<ToolSet>>[0]) => {
    fullStream: AsyncIterable<TextStreamPart<ToolSet>>;
  };
}

export function getPersonalRetryLimits(options: PersonalAgentOptions) {
  const maxStreamRetries = Math.max(
    0,
    options.maxStreamRetries ?? DEFAULT_MAX_STREAM_RETRIES,
  );
  const maxTotalStreamRetries = Math.max(
    maxStreamRetries,
    options.maxTotalStreamRetries ?? DEFAULT_MAX_TOTAL_STREAM_RETRIES,
  );
  const retryBaseDelayMs = Math.max(
    0,
    options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
  );
  return { maxStreamRetries, maxTotalStreamRetries, retryBaseDelayMs };
}

export function agentLoopAbortError(agent?: CustomAgent): Error {
  return agent?.source === 'plugin'
    ? new Error(`Plugin agent @${agent.slug} aborted or timed out`)
    : new Error(`${agent ? `Custom agent @${agent.slug}` : 'Personal agent'} stream aborted unexpectedly`);
}

export function resolveEffectivePersona(
  basePersona: Persona | undefined,
  customAgent: CustomAgent | undefined,
): Persona | undefined {
  if (!customAgent) return basePersona;
  // Plugin agents always inherit host persona provider/model/baseUrl (never custom endpoints).
  const isPlugin = customAgent.source === 'plugin';
  const provider = isPlugin ? basePersona?.provider : (customAgent.provider ?? basePersona?.provider);
  const model = isPlugin ? basePersona?.model : (customAgent.model ?? basePersona?.model);
  if (!provider || !model) return undefined;
  return {
    id: `custom:${customAgent.id}`,
    name: customAgent.name,
    avatar: customAgent.avatar ?? basePersona?.avatar,
    systemPrompt: customAgent.systemPrompt,
    provider,
    model,
    baseUrl: isPlugin
      ? basePersona?.baseUrl
      : (customAgent.provider ? customAgent.baseUrl : (customAgent.baseUrl ?? basePersona?.baseUrl)),
    reasoningEffort: isPlugin ? basePersona?.reasoningEffort : (customAgent.reasoningEffort ?? basePersona?.reasoningEffort),
    temperature: isPlugin ? basePersona?.temperature : (customAgent.temperature ?? basePersona?.temperature),
    maxSteps: isPlugin
      ? Math.min(Math.max(1, customAgent.maxSteps ?? MAX_SUBAGENT_STEPS_DEFAULT), 20)
      : (customAgent.maxSteps ?? basePersona?.maxSteps ?? MAX_SUBAGENT_STEPS_DEFAULT),
    enabledTools: customAgent.enabledTools,
    enabledSkills: customAgent.enabledSkills,
    enabledMcpServerIds: customAgent.enabledMcpServerIds,
    createdAt: customAgent.createdAt,
    updatedAt: customAgent.updatedAt,
  };
}

export function resolveModel(
  persona: Persona | undefined,
  settings: ProviderSettings,
  siwc?: SiwcAuthManager,
): LanguageModel {
  if (!persona) throw new Error('Please select a personal agent persona for this room.');
  const { provider, model } = persona;
  if (provider === 'chatgpt-oauth') {
    return createProviderLanguageModel({
      provider,
      model,
      siwc,
      siwcMissingMessage: 'Sign in with ChatGPT is not available in this server configuration.',
    });
  }
  const keyName = provider === 'anthropic' ? 'ANTHROPIC_API_KEY'
    : provider === 'google' ? 'GOOGLE_GENERATIVE_AI_API_KEY' : 'OPENAI_API_KEY';
  const apiKey = provider === 'anthropic' ? settings.anthropicApiKey
    : provider === 'google' ? settings.googleApiKey : settings.openaiApiKey;
  if (!apiKey) throw new Error(`Missing ${keyName} for ${provider}. Set it in Settings → API & Models or in .env.`);

  const baseURL = persona.baseUrl?.trim() || undefined;
  // Older installs copied OPENAI_BASE_URL into the built-in persona when seeding.
  const inherited = persona.id === 'default-personal' && baseURL === process.env.OPENAI_BASE_URL?.trim();
  const openAIBaseURL = (!inherited && baseURL) || settings.openaiBaseUrl || undefined;
  return createProviderLanguageModel({
    provider,
    model,
    apiKey,
    baseUrl: provider === 'openai' || provider === 'openai-compatible' ? openAIBaseURL : baseURL,
    openAiCompatibleName: 'openai-compatible',
    siwc,
  });
}

export async function resolveModelForPersona(
  options: PersonalAgentOptions,
  persona: Persona | undefined,
  signal: AbortSignal,
  customAgent?: CustomAgent,
): Promise<LanguageModel> {
  if (
    customAgent?.source === 'plugin'
    && customAgent.modelProfile === 'utility'
    && !options.resolveModel
  ) {
    if (!options.settings) {
      throw new Error('Utility AI model profile is not configured.');
    }
    const config = resolveUtilityAiConfig(options.settings, options.siwc);
    if (config.provider === 'chatgpt-oauth') {
      await ensureSiwcAccessToken(
        options.siwc,
        signal,
        '当前服务端未启用 ChatGPT 订阅授权',
      );
    }
    return createUtilityLanguageModel(config, options.siwc);
  }
  if (persona?.provider === 'chatgpt-oauth' && !options.resolveModel) {
    await ensureSiwcAccessToken(
      options.siwc,
      signal,
      'Sign in with ChatGPT is not available in this server configuration.',
    );
  }
  return options.resolveModel
    ? options.resolveModel(persona, resolveProviderSettings(options.settings))
    : resolveModel(persona, resolveProviderSettings(options.settings), options.siwc);
}

export function estimateModelMessagesTokens(messages: readonly ModelMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += 8;
    if (typeof msg.content === 'string') {
      total += estimateTokens(msg.content);
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (!part || typeof part !== 'object') continue;
      const p = part as Record<string, unknown>;
      if (p.type === 'text' || p.type === 'reasoning') {
        if (typeof p.text === 'string') total += estimateTokens(p.text);
      } else if (p.type === 'image') {
        total += 512;
      } else if (p.type === 'file') {
        total += 1024;
      } else {
        try {
          total += estimateTokens(JSON.stringify(p));
        } catch {
          total += 64;
        }
      }
    }
  }
  return total;
}
