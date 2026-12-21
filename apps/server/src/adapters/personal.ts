import {
  addTokenUsage,
  DEFAULT_PERSONAL_MAX_STEPS,
  normalizeAiSdkUsage,
  tokenUsageEquals,
  truncateToolOutput,
  type AgentHealth,
  type CustomAgent,
  type Persona,
  type ProviderSettings,
  type Skill,
  type TokenUsage,
} from '@l2y/shared';
import {
  hasToolCall,
  jsonSchema,
  streamText,
  tool,
  type LanguageModel,
  type ModelMessage,
  type TextStreamPart,
  type ToolSet,
} from 'ai';
import { resolveProviderSettings } from '../core/provider-settings.js';
import {
  formatRelevantMemoryBlock,
  routeCapsules,
  type CapsuleRouteResult,
  type RouteCapsulesParams,
} from '../core/capsule-router.js';
import type { ProfileMemoryService } from '../core/profile-memory.js';
import type {
  ArtifactRepo,
  CustomAgentRepo,
  McpServerRepo,
  MemoryRepo,
  PluginRepo,
  SettingsRepo,
  SkillRepo,
} from '../db/repos.js';
import { extractLeadingSlashSlug, resolvePersonalCapabilities } from '../core/personal-capabilities.js';
import {
  assertPluginMcpAuthorized,
  McpManager,
  normalizeMcpInputSchema,
  type McpRuntimeSummary,
  type ResolvedMcpTool,
} from '../mcp/manager.js';
import type { SiwcAuthManager } from '../siwc/index.js';
import { createProviderLanguageModel, ensureSiwcAccessToken } from '../core/provider-model.js';
import { createUtilityLanguageModel, resolveUtilityAiConfig } from '../core/utility-ai.js';
import { runPluginAgentLoop } from '../plugins/agent-runner.js';
import { extractSlashSkillInvocation } from '../skills/loader.js';
import { executeToolWithApproval, TOOL_REGISTRY, type ToolExecContext } from '../tools/registry.js';
import {
  DEFAULT_MAX_STREAM_RETRIES,
  DEFAULT_MAX_TOTAL_STREAM_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
} from './personal-stream-retry.js';
import { AgentSteerController, runAgentLoop } from '../core/agent-loop.js';
import { captureChanges } from './process.js';
import {
  buildPersonalInstructions,
  buildPersonalInstructionSections,
  buildPersonalModelMessages,
  buildPersonalUserMessage,
  BTW_SYSTEM_INSTRUCTION,
  formatHistorySenderLabel,
} from './prompt-builder.js';
import {
  buildCacheBreakdown,
  CONTEXT_CATEGORY_LABELS,
  estimateTokens,
  estimateToolSchemaTokens,
  reconcileBreakdownToTotal,
  resolveModelContextWindow,
  type PersonalRuntimeContextSnapshot,
} from '../core/context-analysis.js';
import type { ContextBreakdownItem } from '@l2y/shared';
import type {
  AdapterRunContext,
  AdapterSideQuestionContext,
  AdapterSteerInput,
  AdapterSteerResult,
  AgentAdapter,
} from './types.js';

const MAX_SUBAGENT_STEPS_DEFAULT = 15;
const MCP_ARTIFACT_THRESHOLD_BYTES = 16 * 1024;
const CODEX_SUBSCRIPTION_TOOLS = new Set(['web_search', 'web_fetch', 'generate_image']);

interface PersonalAgentOptions {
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

function agentLoopAbortError(agent?: CustomAgent): Error {
  return agent?.source === 'plugin'
    ? new Error(`Plugin agent @${agent.slug} aborted or timed out`)
    : new Error(`${agent ? `Custom agent @${agent.slug}` : 'Personal agent'} stream aborted unexpectedly`);
}

function resolveEffectivePersona(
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

function resolveModel(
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

interface BuildToolsParams {
  ctx: AdapterRunContext;
  effectivePersona: Persona | undefined;
  memories: MemoryRepo | undefined;
  profileMemory?: ProfileMemoryService;
  plugins?: PluginRepo;
  siwc?: SiwcAuthManager;
  artifactsRepo?: ArtifactRepo;
  availableSkills: readonly Skill[];
  availableCustomAgents: readonly CustomAgent[];
  mcpTools: readonly ResolvedMcpTool[];
  mcpManager: McpManager | undefined;
  isSubAgent: boolean;
  onMutation: () => void;
  delegateAgent?: ToolExecContext['delegateAgent'];
}

function buildPersonalTools(params: BuildToolsParams): ToolSet | undefined {
  const {
    ctx,
    effectivePersona,
    memories,
    profileMemory,
    plugins,
    siwc,
    artifactsRepo,
    availableSkills,
    availableCustomAgents,
    mcpTools,
    mcpManager,
    isSubAgent,
    onMutation,
    delegateAgent,
  } = params;
  const tools: ToolSet = {};
  const { task, signal } = ctx;
  const hasWorkspace = Boolean(task.workspacePath?.trim());
  const codexReady = Boolean(siwc?.isCodexReadySync('siwc:active'));
  const archiveAvailable = Boolean(!isSubAgent && profileMemory?.isArchiveAvailable());
  const profileEnabled = Boolean(!isSubAgent && profileMemory?.isEnabled());

  for (const definition of TOOL_REGISTRY.values()) {
    if (effectivePersona && !effectivePersona.enabledTools.includes(definition.name)) continue;
    if (CODEX_SUBSCRIPTION_TOOLS.has(definition.name) && !codexReady) continue;
    if (definition.scope === 'workspace' && !hasWorkspace) continue;
    if (definition.name === 'search_personal_archive') {
      if (!archiveAvailable) continue;
    } else if (definition.name === 'propose_profile_memory') {
      if (!profileEnabled) continue;
    } else if (definition.category === 'memory' && !memories) {
      continue;
    }
    if (definition.name === 'use_skill' && availableSkills.length === 0) continue;
    if (definition.name === 'delegate_agent' && (isSubAgent || availableCustomAgents.length === 0 || !delegateAgent)) {
      continue;
    }
    if (isSubAgent && definition.name === 'ask_question') continue;

    tools[definition.name] = tool({
      description: definition.description,
      inputSchema: definition.inputSchema,
      execute: async (input: unknown, execOptions?: { toolCallId?: string }) => {
        signal.throwIfAborted();
        return executeToolWithApproval(definition, input, {
          workspacePath: task.workspacePath,
          roomId: task.roomId,
          taskId: task.id,
          toolCallId: execOptions?.toolCallId,
          signal,
          memories,
          profileMemory: isSubAgent ? undefined : profileMemory,
          siwc,
          availableSkills,
          delegateAgent,
          saveArtifact: ctx.artifacts.save
            ? (artParams) => {
                const artifact = ctx.artifacts.save!({
                  roomId: task.roomId,
                  taskId: task.id,
                  producer: task.agent,
                  ...artParams,
                });
                ctx.emit({ type: 'artifact_created', artifact });
                return artifact;
              }
            : undefined,
          saveBinaryArtifact: ctx.artifacts.saveBuffer
            ? (binParams) => {
                const artifact = ctx.artifacts.saveBuffer!({
                  roomId: task.roomId,
                  taskId: task.id,
                  producer: task.agent,
                  ...binParams,
                });
                ctx.emit({ type: 'artifact_created', artifact });
                return artifact;
              }
            : undefined,
          resolveRoomImageArtifact: (artifactId) => {
            const fromInputs = ctx.inputArtifacts.find((item) => item.id === artifactId);
            const candidate = fromInputs ?? artifactsRepo?.getById(artifactId);
            if (!candidate || candidate.roomId !== task.roomId) return undefined;
            const data = ctx.artifacts.readBuffer?.(candidate);
            if (!data) return undefined;
            return {
              artifact: candidate,
              data,
              mimeType: candidate.mimeType || 'image/png',
            };
          },
          emitQuestion: (prompt) => {
            ctx.emit({ type: 'questions_asked', prompt });
          },
          onOutput: execOptions?.toolCallId
            ? (chunk) => {
                ctx.emit({
                  type: 'tool_output',
                  toolCallId: execOptions.toolCallId!,
                  toolName: definition.name,
                  output: chunk,
                  mode: 'append',
                });
              }
            : undefined,
          requestApproval: async (toolName, description, payload) => {
            const approved = await ctx.requestApproval({
              roomId: task.roomId,
              taskId: task.id,
              agent: task.agent,
              toolName,
              description,
              payload,
            });
            signal.throwIfAborted();
            if (approved) onMutation();
            return approved;
          },
        });
      },
    });
  }

  if (mcpManager && mcpTools.length > 0) {
    for (const resolved of mcpTools) {
      const schemaObj = normalizeMcpInputSchema(resolved.tool.inputSchema);
      const description = resolved.tool.description?.trim()
        ? `[MCP:${resolved.server.slug}] ${resolved.tool.description.trim()}`
        : `MCP tool "${resolved.tool.name}" from server "${resolved.server.name}"`;

      tools[resolved.exposedName] = tool({
        description,
        inputSchema: jsonSchema<Record<string, unknown>>(schemaObj),
        execute: async (input: Record<string, unknown>) => {
          signal.throwIfAborted();
          const args = input && typeof input === 'object' && !Array.isArray(input) ? input : {};

          if (mcpManager.shouldRequireApproval(resolved.server, resolved.tool)) {
            assertPluginMcpAuthorized(resolved.server, plugins, task.workspacePath);
            const approved = await ctx.requestApproval({
              roomId: task.roomId,
              taskId: task.id,
              agent: task.agent,
              toolName: resolved.exposedName,
              description: `MCP(${resolved.server.name}) · ${resolved.tool.name}`,
              payload: {
                server: resolved.server.slug,
                tool: resolved.tool.name,
                arguments: args,
              },
            });
            signal.throwIfAborted();
            if (!approved) {
              throw new Error(`Tool "${resolved.exposedName}" was denied by user.`);
            }
          }

          const res = await mcpManager.callTool(resolved, args, {
            workspacePath: task.workspacePath,
            signal,
            plugins,
          });
          if (res.isError) {
            throw new Error(res.text);
          }

          if (ctx.artifacts.save && Buffer.byteLength(res.text, 'utf8') > MCP_ARTIFACT_THRESHOLD_BYTES) {
            const artifact = ctx.artifacts.save({
              roomId: task.roomId,
              taskId: task.id,
              producer: task.agent,
              type: 'command_log',
              title: `${resolved.exposedName} output`,
              summary: `${resolved.server.name}/${resolved.tool.name} (${res.text.length} chars)`,
              content: res.text,
            });
            ctx.emit({ type: 'artifact_created', artifact });
            return `${res.text.slice(0, 8000)}\n... [full output saved to artifact ${artifact.id}: ${artifact.filePath}]`;
          }

          return res.text;
        },
      });
    }
  }

  return Object.keys(tools).length > 0 ? tools : undefined;
}

function estimateModelMessagesTokens(messages: readonly ModelMessage[]): number {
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

export class PersonalAgentAdapter implements AgentAdapter {
  readonly kind = 'personal' as const;
  private readonly ownMcpManager = new McpManager();
  private readonly activeSteerings = new Map<
    string,
    { controller: AgentSteerController; artifacts: AdapterRunContext['artifacts'] }
  >();

  constructor(private readonly options: PersonalAgentOptions = {}) {}

  private getRetryLimits() {
    const maxStreamRetries = Math.max(
      0,
      this.options.maxStreamRetries ?? DEFAULT_MAX_STREAM_RETRIES,
    );
    const maxTotalStreamRetries = Math.max(
      maxStreamRetries,
      this.options.maxTotalStreamRetries ?? DEFAULT_MAX_TOTAL_STREAM_RETRIES,
    );
    const retryBaseDelayMs = Math.max(
      0,
      this.options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
    );
    return { maxStreamRetries, maxTotalStreamRetries, retryBaseDelayMs };
  }

  private getMcpManager(): McpManager {
    return this.options.mcpManager ?? this.ownMcpManager;
  }

  async healthCheck(): Promise<AgentHealth> {
    const { openaiApiKey, anthropicApiKey, googleApiKey } = resolveProviderSettings(this.options.settings);
    const configuredProviders = [
      this.options.siwc?.isProfileReadySync('siwc:active') && 'chatgpt-oauth',
      openaiApiKey && 'openai/openai-compatible',
      anthropicApiKey && 'anthropic',
      googleApiKey && 'google',
    ].filter(Boolean);

    if (configuredProviders.length === 0) {
      return {
        kind: this.kind,
        ok: false,
        detail: 'Add a provider key or sign in with ChatGPT in Settings → API & Models.',
      };
    }

    return {
      kind: this.kind,
      ok: true,
      version: 'vercel-ai-sdk',
      detail: `Configured: ${configuredProviders.join(', ')}`,
    };
  }

  private async resolveModelForPersona(
    persona: Persona | undefined,
    signal: AbortSignal,
    customAgent?: CustomAgent,
  ): Promise<LanguageModel> {
    if (
      customAgent?.source === 'plugin'
      && customAgent.modelProfile === 'utility'
      && !this.options.resolveModel
    ) {
      if (!this.options.settings) {
        throw new Error('Utility AI model profile is not configured.');
      }
      const config = resolveUtilityAiConfig(this.options.settings, this.options.siwc);
      if (config.provider === 'chatgpt-oauth') {
        await ensureSiwcAccessToken(
          this.options.siwc,
          signal,
          '当前服务端未启用 ChatGPT 订阅授权',
        );
      }
      return createUtilityLanguageModel(config, this.options.siwc);
    }
    if (persona?.provider === 'chatgpt-oauth' && !this.options.resolveModel) {
      await ensureSiwcAccessToken(
        this.options.siwc,
        signal,
        'Sign in with ChatGPT is not available in this server configuration.',
      );
    }
    return this.options.resolveModel
      ? this.options.resolveModel(persona, resolveProviderSettings(this.options.settings))
      : resolveModel(persona, resolveProviderSettings(this.options.settings), this.options.siwc);
  }

  private async runCustomSubAgent(params: {
    parentCtx: AdapterRunContext;
    parentToolCtx: ToolExecContext;
    availableAgents: readonly CustomAgent[];
    input: { agent: string; task: string; context?: string };
    onMutation: () => void;
    onAbort: (error: Error) => void;
    onUsage?: (usage: TokenUsage) => void;
  }): Promise<string> {
    const { parentCtx, parentToolCtx, availableAgents, input, onMutation } = params;
    const { signal } = parentCtx;
    const needle = input.agent.trim().toLowerCase().replace(/^@+/, '');

    // Re-resolve live capabilities so a plugin deactivated mid-parent-turn cannot be delegated to.
    const freshAgents =
      this.options.customAgents || this.options.plugins
        ? resolvePersonalCapabilities({
            workspacePath: parentCtx.task.workspacePath,
            persona: parentCtx.persona,
            repos: {
              skills: this.options.skills,
              plugins: this.options.plugins,
              customAgents: this.options.customAgents,
              mcpServers: this.options.mcpServers,
            },
            dataDir: this.options.dataDir,
          }).customAgents
        : availableAgents;

    const target = freshAgents.find(
      (a) =>
        a.slug.toLowerCase() === needle
        || a.id.toLowerCase() === needle
        || a.name.toLowerCase() === needle,
    );
    if (!target) {
      const list = freshAgents.map((a) => `@${a.slug} (${a.name})`).join(', ');
      throw new Error(`Custom agent "${input.agent}" was not found or is disabled. Available custom agents: ${list}`);
    }

    parentToolCtx.onOutput?.(`▶ 启动子智能体 ${target.name} (@${target.slug})...\n`);

    const subPersona = resolveEffectivePersona(parentCtx.persona, target);
    const model = await this.resolveModelForPersona(subPersona, signal, target);
    const memories = this.options.memories?.listForContext(parentCtx.task.workspacePath, 12) ?? [];

    const subCapabilities = resolvePersonalCapabilities({
      workspacePath: parentCtx.task.workspacePath,
      persona: subPersona,
      customAgent: target,
      repos: {
        skills: this.options.skills,
        plugins: this.options.plugins,
        mcpServers: this.options.mcpServers,
      },
      dataDir: this.options.dataDir,
    });
    const subSkills = subCapabilities.skills;

    const mcpManager = this.getMcpManager();
    const { tools: mcpTools, summaries: mcpSummaries } = await mcpManager.collectTools(
      subCapabilities.mcpServers,
      {
        workspacePath: parentCtx.task.workspacePath,
        signal,
      },
    );

    const subCtx: AdapterRunContext = {
      ...parentCtx,
      customAgent: target,
      persona: subPersona,
    };

    const instructions = buildPersonalInstructions(subCtx, memories, new Date(), {
      skills: subSkills,
      mcpSummaries,
    });

    const subPrompt = input.context?.trim()
      ? `${input.task.trim()}\n\n[Delegated Context]\n${input.context.trim()}`
      : input.task.trim();

    const subTools = buildPersonalTools({
      ctx: parentCtx,
      effectivePersona: subPersona,
      memories: this.options.memories,
      plugins: this.options.plugins,
      siwc: this.options.siwc,
      artifactsRepo: this.options.artifactsRepo,
      availableSkills: subSkills,
      availableCustomAgents: [],
      mcpTools,
      mcpManager,
      isSubAgent: true,
      onMutation,
    });

    const isSiwc = subPersona?.provider === 'chatgpt-oauth';
    const sdkReasoning =
      subPersona?.reasoningEffort === 'ultra' ? 'max' : subPersona?.reasoningEffort;
    const maxSteps = subPersona?.maxSteps ?? MAX_SUBAGENT_STEPS_DEFAULT;
    const retryLimits = this.getRetryLimits();

    const runLoop = target.source === 'plugin' ? runPluginAgentLoop : runAgentLoop;
    const loopResult = await runLoop({
      model,
      instructions: instructions || undefined,
      messages: [{ role: 'user', content: subPrompt }],
      tools: subTools,
      signal,
      maxSteps,
      retry: retryLimits,
      streamText: this.options.streamText,
      ...(target.source === 'plugin' && this.options.pluginAgentTimeoutMs !== undefined
        ? { timeoutMs: this.options.pluginAgentTimeoutMs }
        : {}),
      generation: {
        ...(sdkReasoning ? { reasoning: sdkReasoning } : {}),
        ...(subPersona?.temperature !== undefined && !isSiwc
          ? { temperature: subPersona.temperature }
          : {}),
        ...(isSiwc
          ? {
              providerOptions: {
                openai: {
                  store: false,
                  systemMessageMode: 'developer' as const,
                },
              },
            }
          : {}),
      },
      onEvent: (event) => {
        switch (event.type) {
          case 'text_delta':
            parentToolCtx.onOutput?.(event.delta);
            break;
          case 'tool_start':
            parentToolCtx.onOutput?.(`\n[${target.slug} -> ${event.toolName}]\n`);
            break;
          case 'tool_end':
            if (event.isError) {
              parentToolCtx.onOutput?.(`\n[${target.slug} ! ${event.toolName}: ${event.outputText}]\n`);
            }
            break;
          case 'step_usage':
          case 'attempt_usage': {
            const subUsage = normalizeAiSdkUsage(event.rawUsage, { includeContextUsed: false });
            if (subUsage) params.onUsage?.(subUsage);
            break;
          }
          case 'retry':
            console.warn(
              `[l2y-server] Personal subagent stream interrupted (task=${parentCtx.task.id}, agent=${target.slug}), retrying ${event.attempt}/${event.maxAttempts}:`,
              event.error instanceof Error ? event.error.message : String(event.error),
            );
            if (!event.continuing) {
              parentToolCtx.onOutput?.(
                `\n[${target.slug} · 连接中断，正在自动重试 (${event.attempt}/${event.maxAttempts})...]\n`,
              );
            }
            break;
        }
      },
    });

    if (loopResult.aborted && !signal.aborted) {
      const error = agentLoopAbortError(target);
      params.onAbort(error);
      throw error;
    }
    return `[Custom Agent: ${target.name} (@${target.slug})]\n${loopResult.text.trim() || '(completed with empty output)'}`;
  }

  async run(ctx: AdapterRunContext): Promise<void> {
    const { signal, emit, persona, customAgent } = ctx;
    if (signal.aborted) return;

    const effectivePersona = resolveEffectivePersona(persona, customAgent);
    const model = await this.resolveModelForPersona(effectivePersona, signal, customAgent);

    const contextMemories = this.options.memories?.listForContext(ctx.task.workspacePath, 20) ?? [];
    const capabilities = resolvePersonalCapabilities({
      workspacePath: ctx.task.workspacePath,
      persona: effectivePersona,
      customAgent,
      repos: {
        skills: this.options.skills,
        plugins: this.options.plugins,
        customAgents: this.options.customAgents,
        mcpServers: this.options.mcpServers,
      },
      dataDir: this.options.dataDir,
    });
    const availableSkills = capabilities.skills;

    const slashActivation = extractSlashSkillInvocation(ctx.task.prompt, availableSkills);
    if (!slashActivation) {
      const leadingSlug = extractLeadingSlashSlug(ctx.task.prompt);
      const conflict = leadingSlug
        ? capabilities.conflicts.find((item) => item.slug.toLowerCase() === leadingSlug)
        : undefined;
      if (conflict) {
        throw new Error(
          `插件命令 "/${leadingSlug}" 因与本地技能冲突已暂停（${conflict.conflictingLabel}），请在「设置 → 插件」中解决冲突后再试。`,
        );
      }
    }
    const activatedSkills = slashActivation ? [slashActivation.skill] : [];

    const availableCustomAgents = capabilities.customAgents;

    const mcpManager = this.getMcpManager();
    const { tools: mcpTools, summaries: mcpSummaries } = await mcpManager.collectTools(
      capabilities.mcpServers,
      {
        workspacePath: ctx.task.workspacePath,
        signal,
      },
    );

    const profileCore = !customAgent && this.options.profileMemory
      ? this.options.profileMemory.getCoreProfile()
      : '';

    const instructionSections = buildPersonalInstructionSections(ctx, contextMemories, new Date(), {
      profileCore,
      skills: availableSkills,
      activatedSkills,
      customAgents: availableCustomAgents,
      mcpSummaries,
    });
    const instructions = [
      instructionSections.basePrompt,
      instructionSections.profileCore,
      instructionSections.runtimeContext,
      instructionSections.memories,
      instructionSections.skillsCatalog,
      instructionSections.activatedSkills,
      instructionSections.customAgents,
      instructionSections.mcpSummaries,
    ]
      .filter(Boolean)
      .join('\n\n');

    const effectiveCtx: AdapterRunContext = slashActivation
      ? {
          ...ctx,
          task: {
            ...ctx.task,
            prompt: slashActivation.remainingPrompt || `请按照已激活技能 /${slashActivation.skill.slug} (${slashActivation.skill.name}) 的规范执行任务。`,
          },
        }
      : ctx;

    let routedCapsuleIds: string[] = [];
    let routedMethod: CapsuleRouteResult['method'] = 'none';
    let relevantMemoryBlock = '';
    if (!customAgent && this.options.profileMemory) {
      const capsules = this.options.profileMemory.getCapsules();
      if (capsules.length > 0) {
        const recentContext = ctx.history
          .filter(
            (m) =>
              m.senderType !== 'system'
              && m.id !== ctx.triggerMessageId
              && m.content.trim().length > 0,
          )
          .slice(-2)
          .map((m) => `${m.senderType}: ${m.content.trim().slice(0, 240)}`);

        try {
          const routerFn = this.options.capsuleRouter ?? routeCapsules;
          const routed = await routerFn({
            prompt: effectiveCtx.task.prompt,
            recentContext,
            capsules,
            settings: this.options.settings,
            siwc: this.options.siwc,
            signal,
          });
          routedCapsuleIds = routed.capsules.map((c) => c.id);
          routedMethod = routed.method;
          relevantMemoryBlock = formatRelevantMemoryBlock(routed.capsules);
        } catch (err) {
          if (signal.aborted) throw err;
        }
      }
    }

    const maxSteps = effectivePersona?.maxSteps ?? DEFAULT_PERSONAL_MAX_STEPS;
    const { maxStreamRetries, maxTotalStreamRetries, retryBaseDelayMs } = this.getRetryLimits();
    let mutated = false;
    let mainStepsUsage: TokenUsage | undefined;
    let subAgentsUsage: TokenUsage | undefined;
    let lastEmittedUsage: TokenUsage | undefined;
    const emitCombinedUsage = () => {
      const combined =
        mainStepsUsage && subAgentsUsage
          ? addTokenUsage(mainStepsUsage, subAgentsUsage)
          : (mainStepsUsage ?? subAgentsUsage);
      if (!combined) return;
      const normalized: TokenUsage = {
        ...combined,
        ...(mainStepsUsage?.contextUsed !== undefined
          ? { contextUsed: mainStepsUsage.contextUsed }
          : {}),
      };
      if (mainStepsUsage?.contextUsed === undefined) {
        delete normalized.contextUsed;
      }
      if (tokenUsageEquals(normalized, lastEmittedUsage)) return;
      lastEmittedUsage = normalized;
      emit({ type: 'usage_updated', usage: normalized });
    };
    const isSiwc = effectivePersona?.provider === 'chatgpt-oauth';
    const promptCacheKey = customAgent ? undefined : ctx.task.roomId;
    const openAiCacheOptions = isSiwc
      ? {
          store: false,
          systemMessageMode: 'developer' as const,
          ...(promptCacheKey ? { promptCacheKey } : {}),
        }
      : effectivePersona?.provider === 'openai' && promptCacheKey
        ? { promptCacheKey }
        : undefined;
    const sdkReasoning =
      effectivePersona?.reasoningEffort === 'ultra' ? 'max' : effectivePersona?.reasoningEffort;

    // The SDK turns rejected tool calls into tool-error parts. Preserve an aborted delegation for the Hub.
    let delegatedAbort: Error | undefined;
    let askedQuestion = false;
    const tools = buildPersonalTools({
      ctx: {
        ...ctx,
        emit: (event) => {
          if (event.type === 'questions_asked') {
            askedQuestion = true;
          }
          emit(event);
        },
      },
      effectivePersona,
      memories: this.options.memories,
      profileMemory: customAgent ? undefined : this.options.profileMemory,
      plugins: this.options.plugins,
      siwc: this.options.siwc,
      artifactsRepo: this.options.artifactsRepo,
      availableSkills,
      availableCustomAgents,
      mcpTools,
      mcpManager,
      isSubAgent: Boolean(customAgent),
      onMutation: () => {
        mutated = true;
      },
      delegateAgent: availableCustomAgents.length > 0
        ? (input, toolCtx) =>
            this.runCustomSubAgent({
              parentCtx: ctx,
              parentToolCtx: toolCtx,
              availableAgents: availableCustomAgents,
              input,
              onAbort: (error) => {
                delegatedAbort ??= error;
              },
              onMutation: () => {
                mutated = true;
              },
              onUsage: (subDelta) => {
                subAgentsUsage = subAgentsUsage
                  ? addTokenUsage(subAgentsUsage, subDelta)
                  : subDelta;
                emitCombinedUsage();
              },
            })
        : undefined,
    });

    const steerController = new AgentSteerController(signal);
    this.activeSteerings.set(ctx.task.id, {
      controller: steerController,
      artifacts: ctx.artifacts,
    });

    const l0MemoryTokens = estimateTokens(instructionSections.profileCore);
    const l1MemoryTokens = estimateTokens(relevantMemoryBlock);

    const staticContextItems: ContextBreakdownItem[] = [];
    if (!customAgent && this.options.onContextSnapshot) {
      const sysPromptTokens =
        estimateTokens(instructionSections.basePrompt)
        + estimateTokens(instructionSections.runtimeContext);
      let sysToolsTokens = 0;
      let sysToolsCount = 0;
      let delegateToolTokens = 0;
      for (const definition of TOOL_REGISTRY.values()) {
        if (!tools || !(definition.name in tools)) continue;
        if (definition.name === 'delegate_agent') {
          delegateToolTokens += estimateToolSchemaTokens(
            definition.name,
            definition.description,
            definition.inputSchema,
          );
          continue;
        }
        sysToolsTokens += estimateToolSchemaTokens(
          definition.name,
          definition.description,
          definition.inputSchema,
        );
        sysToolsCount++;
      }

      const skillsTokens =
        estimateTokens(instructionSections.skillsCatalog)
        + estimateTokens(instructionSections.activatedSkills);
      const subagentsTokens =
        estimateTokens(instructionSections.customAgents) + delegateToolTokens;
      const memoriesTokens =
        estimateTokens(instructionSections.memories) + l0MemoryTokens + l1MemoryTokens;
      const memoryDetailParts: string[] = [];
      if (l0MemoryTokens > 0) memoryDetailParts.push('L0 画像');
      if (routedCapsuleIds.length > 0) {
        const methodTag =
          routedMethod === 'utility_ai'
            ? 'AI路由'
            : routedMethod === 'local_rules'
              ? '规则路由'
              : '';
        const suffix = methodTag ? `/${methodTag}` : '';
        memoryDetailParts.push(
          `L1 ${routedCapsuleIds.length} 胶囊${suffix} (${routedCapsuleIds.join(', ')})`,
        );
      }
      if (contextMemories.length > 0 || memoryDetailParts.length === 0) {
        memoryDetailParts.push(`${contextMemories.length} 条记忆`);
      }

      let mcpTokens = estimateTokens(instructionSections.mcpSummaries);
      for (const resolved of mcpTools) {
        const schemaObj = normalizeMcpInputSchema(resolved.tool.inputSchema);
        const desc = resolved.tool.description?.trim()
          ? `[MCP:${resolved.server.slug}] ${resolved.tool.description.trim()}`
          : `MCP tool "${resolved.tool.name}" from server "${resolved.server.name}"`;
        mcpTokens += estimateToolSchemaTokens(resolved.exposedName, desc, schemaObj);
      }

      staticContextItems.push(
        {
          key: 'system_prompt',
          label: CONTEXT_CATEGORY_LABELS.system_prompt,
          tokens: sysPromptTokens,
          estimated: true,
        },
        ...(sysToolsTokens > 0
          ? [{
              key: 'system_tools' as const,
              label: CONTEXT_CATEGORY_LABELS.system_tools,
              tokens: sysToolsTokens,
              estimated: true,
              detail: `${sysToolsCount} 个工具`,
            }]
          : []),
        ...(skillsTokens > 0
          ? [{
              key: 'skills' as const,
              label: CONTEXT_CATEGORY_LABELS.skills,
              tokens: skillsTokens,
              estimated: true,
              detail: `${availableSkills.length} 个技能`,
            }]
          : []),
        ...(subagentsTokens > 0
          ? [{
              key: 'subagents' as const,
              label: CONTEXT_CATEGORY_LABELS.subagents,
              tokens: subagentsTokens,
              estimated: true,
              detail: `${availableCustomAgents.length} 个子智能体`,
            }]
          : []),
        ...(memoriesTokens > 0
          ? [{
              key: 'memories' as const,
              label: CONTEXT_CATEGORY_LABELS.memories,
              tokens: memoriesTokens,
              estimated: true,
              detail: memoryDetailParts.join(' · '),
            }]
          : []),
        ...(mcpTokens > 0
          ? [{
              key: 'mcp_tools' as const,
              label: CONTEXT_CATEGORY_LABELS.mcp_tools,
              tokens: mcpTokens,
              estimated: true,
              detail: `${mcpTools.length} 个 MCP 工具`,
            }]
          : []),
      );
    }

    const recordRuntimeSnapshot = (
      stepUsage: TokenUsage | undefined,
      messages: readonly ModelMessage[],
    ) => {
      if (customAgent || !this.options.onContextSnapshot || !stepUsage?.contextUsed) return;
      const msgTokens =
        Math.max(0, estimateModelMessagesTokens(messages) - l1MemoryTokens)
        + (stepUsage.outputTokens || 0);
      const rawItems: ContextBreakdownItem[] = [
        {
          key: 'messages',
          label: CONTEXT_CATEGORY_LABELS.messages,
          tokens: msgTokens,
          estimated: true,
        },
        ...staticContextItems,
      ];
      const categories = reconcileBreakdownToTotal(rawItems, stepUsage.contextUsed);
      const cache = buildCacheBreakdown(
        stepUsage.inputTokens,
        stepUsage.cachedInputTokens,
        stepUsage.cacheWriteTokens,
      );
      this.options.onContextSnapshot(ctx.task.roomId, {
        taskId: ctx.task.id,
        model: effectivePersona?.model,
        provider: effectivePersona?.provider,
        usedTokens: stepUsage.contextUsed,
        contextWindow: resolveModelContextWindow(effectivePersona?.provider, effectivePersona?.model),
        categories,
        ...(cache ? { cache } : {}),
        messageCount: ctx.history.filter((m) => m.senderType !== 'system').length + 1,
        updatedAt: Date.now(),
      });
    };

    const initialMessages = buildPersonalModelMessages(effectiveCtx, {
      ...(relevantMemoryBlock ? { relevantMemoryBlock } : {}),
    });
    const retryLimits = this.getRetryLimits();
    const extraStopConditions = customAgent ? undefined : [hasToolCall('ask_question')];
    if (availableCustomAgents.length > 0) extraStopConditions?.push(() => Boolean(delegatedAbort));
    let loopResult: Awaited<ReturnType<typeof runAgentLoop>>;

    try {
      const runLoop = customAgent?.source === 'plugin' ? runPluginAgentLoop : runAgentLoop;
      loopResult = await runLoop({
        model,
        instructions: instructions || undefined,
        messages: initialMessages,
        tools,
        signal,
        maxSteps,
        retry: retryLimits,
        steering: steerController,
        extraStopConditions,
        canRetry: () => !askedQuestion && !delegatedAbort,
        streamText: this.options.streamText,
        ...(customAgent?.source === 'plugin' && this.options.pluginAgentTimeoutMs !== undefined
          ? { timeoutMs: this.options.pluginAgentTimeoutMs }
          : {}),
        generation: {
          ...(sdkReasoning ? { reasoning: sdkReasoning } : {}),
          ...(effectivePersona?.temperature !== undefined && !isSiwc
            ? { temperature: effectivePersona.temperature }
            : {}),
          ...(openAiCacheOptions
            ? {
                providerOptions: {
                  openai: openAiCacheOptions,
                },
              }
            : {}),
        },
        onEvent: (event) => {
          switch (event.type) {
            case 'request_start':
              ctx.telemetry?.markRequestStart();
              break;
            case 'text_delta':
              emit({
                type: 'text_delta',
                delta: event.delta,
                ...(event.newSegment ? { newSegment: true } : {}),
              });
              break;
            case 'reasoning_delta':
              emit({ type: 'reasoning_delta', delta: event.delta });
              break;
            case 'tool_start':
              if (event.toolName === 'ask_question') {
                askedQuestion = true;
              }
              emit({
                type: 'tool_start',
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                input: event.input,
              });
              break;
            case 'tool_end':
              emit({
                type: 'tool_end',
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                isError: event.isError,
                outputSummary: truncateToolOutput(event.outputText),
              });
              break;
            case 'step_usage': {
              const stepUsage = normalizeAiSdkUsage(event.rawUsage, { includeContextUsed: true });
              if (stepUsage) {
                mainStepsUsage = mainStepsUsage
                  ? addTokenUsage(mainStepsUsage, stepUsage)
                  : stepUsage;
                recordRuntimeSnapshot(stepUsage, event.inputMessagesSnapshot);
                emitCombinedUsage();
              }
              break;
            }
            case 'attempt_usage': {
              const total = normalizeAiSdkUsage(event.rawUsage, { includeContextUsed: true });
              if (total) {
                mainStepsUsage = mainStepsUsage
                  ? addTokenUsage(mainStepsUsage, total)
                  : total;
                if (total.contextUsed === undefined && mainStepsUsage.contextUsed === undefined) {
                  delete mainStepsUsage.contextUsed;
                }
                recordRuntimeSnapshot(total, event.inputMessagesSnapshot);
                emitCombinedUsage();
              }
              break;
            }
            case 'retry':
              console.warn(
                `[l2y-server] Personal stream interrupted (task=${ctx.task.id}), retrying ${event.attempt}/${event.maxAttempts}:`,
                event.error instanceof Error ? event.error.message : String(event.error),
              );
              emit({
                type: 'status',
                status: 'running',
                detail: event.continuing
                  ? `连接中断，正在自动重试续接 (${event.attempt}/${event.maxAttempts})...`
                  : `连接中断，正在自动重试 (${event.attempt}/${event.maxAttempts})...`,
              });
              break;
          }
        },
      });
    } finally {
      steerController.finish();
      this.activeSteerings.delete(ctx.task.id);
      if (mutated && ctx.task.workspacePath) await captureChanges(ctx);
    }
    if (signal.aborted) return;
    if (delegatedAbort) throw delegatedAbort;
    if (loopResult.aborted) throw agentLoopAbortError(customAgent);
    emit({ type: 'completed', finalText: loopResult.text });
  }

  async steer(taskId: string, input: AdapterSteerInput): Promise<AdapterSteerResult> {
    const session = this.activeSteerings.get(taskId);
    if (!session) {
      return { steered: false, reason: 'No active Personal task to steer.' };
    }
    const userMessage = buildPersonalUserMessage(
      input.prompt,
      input.inputArtifacts,
      session.artifacts,
    );
    return session.controller.steer(userMessage);
  }

  async askSideQuestion(ctx: AdapterSideQuestionContext): Promise<string> {
    const { signal, persona } = ctx;
    if (signal.aborted) {
      throw new Error('Side question cancelled');
    }
    const model = await this.resolveModelForPersona(persona, signal);
    const instructions = [
      persona?.systemPrompt?.trim(),
      `[Runtime Context]\nWorkspace: ${ctx.workspacePath || 'None'}`,
      BTW_SYSTEM_INSTRUCTION,
    ]
      .filter(Boolean)
      .join('\n\n');

    const messages: ModelMessage[] = [];
    const recent = ctx.history.filter((m) => m.senderType !== 'system').slice(-30);
    for (const msg of recent) {
      const body = msg.content.trim();
      if (!body) continue;
      if (msg.senderType === 'personal') {
        messages.push({ role: 'assistant', content: body });
      } else {
        messages.push({
          role: 'user',
          content: `[Room history | ${formatHistorySenderLabel(msg)}]\n${body}`,
        });
      }
    }

    const draftExcerpt = ctx.liveDraftText?.trim();
    if (draftExcerpt) {
      messages.push({
        role: 'user',
        content: `[Main task currently in progress (excerpt)]\n${draftExcerpt.slice(-4000)}`,
      });
    }
    if (ctx.priorTurns?.length) {
      for (const prior of ctx.priorTurns.slice(-10)) {
        const q = prior.question.trim();
        const a = prior.answer.trim();
        if (!q) continue;
        messages.push({ role: 'user', content: q });
        if (a) {
          messages.push({ role: 'assistant', content: a });
        }
      }
    }
    messages.push({ role: 'user', content: ctx.question.trim() });

    const isSiwc = persona?.provider === 'chatgpt-oauth';
    const sdkReasoning = persona?.reasoningEffort === 'ultra' ? 'max' : persona?.reasoningEffort;
    const openAiOptions = isSiwc ? { store: false, systemMessageMode: 'developer' as const } : undefined;

    const result = (this.options.streamText ?? streamText)({
      model,
      instructions,
      messages,
      abortSignal: signal,
      maxRetries: 0,
      onError: () => {},
      ...(sdkReasoning ? { reasoning: sdkReasoning } : {}),
      ...(persona?.temperature !== undefined && !isSiwc ? { temperature: persona.temperature } : {}),
      ...(openAiOptions ? { providerOptions: { openai: openAiOptions } } : {}),
    });

    let answer = '';
    for await (const part of result.fullStream) {
      if (signal.aborted || part.type === 'abort') {
        throw new Error('Side question cancelled');
      }
      if (part.type === 'reasoning-delta' && part.text) {
        ctx.onReasoningDelta?.(part.text);
      } else if (part.type === 'text-delta' && part.text) {
        answer += part.text;
        ctx.onDelta(part.text);
      } else if (part.type === 'error') {
        throw part.error;
      }
    }
    return answer.trim();
  }

  async cancel(_taskId: string): Promise<void> {
    // RoomHub aborts the shared stream and tool signal before calling cancel.
  }
}
