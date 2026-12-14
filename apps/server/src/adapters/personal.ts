import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import {
  addTokenUsage,
  DEFAULT_PERSONAL_MAX_STEPS,
  normalizeAiSdkUsage,
  tokenUsageEquals,
  truncateToolOutput,
  type AgentHealth,
  type CustomAgent,
  type McpServer,
  type Persona,
  type ProviderSettings,
  type Skill,
  type TokenUsage,
} from '@l2y/shared';
import {
  experimental_createSteering,
  hasToolCall,
  jsonSchema,
  stepCountIs,
  streamText,
  tool,
  type LanguageModel,
  type TextStreamPart,
  type ToolSet,
} from 'ai';
import { resolveProviderSettings } from '../core/provider-settings.js';
import type {
  ArtifactRepo,
  CustomAgentRepo,
  McpServerRepo,
  MemoryRepo,
  SettingsRepo,
  SkillRepo,
} from '../db/repos.js';
import { McpManager, normalizeMcpInputSchema, type McpRuntimeSummary, type ResolvedMcpTool } from '../mcp/manager.js';
import { createSiwcFetch, type SiwcAuthManager } from '../siwc/index.js';
import { extractSlashSkillInvocation, resolveAvailableSkills } from '../skills/loader.js';
import { executeToolWithApproval, TOOL_REGISTRY, type ToolExecContext } from '../tools/registry.js';
import { captureChanges } from './process.js';
import { buildPersonalInstructions, buildPersonalModelMessages, buildPersonalUserMessage } from './prompt-builder.js';
import type { AdapterRunContext, AdapterSteerInput, AdapterSteerResult, AgentAdapter } from './types.js';

const MAX_SUBAGENT_STEPS_DEFAULT = 15;
const MCP_ARTIFACT_THRESHOLD_BYTES = 16 * 1024;
const CODEX_SUBSCRIPTION_TOOLS = new Set(['web_search', 'web_fetch', 'generate_image']);

interface PersonalAgentOptions {
  settings?: SettingsRepo;
  memories?: MemoryRepo;
  skills?: SkillRepo;
  mcpServers?: McpServerRepo;
  mcpManager?: McpManager;
  customAgents?: CustomAgentRepo;
  artifactsRepo?: ArtifactRepo;
  dataDir?: string;
  siwc?: SiwcAuthManager;
  resolveModel?: (persona: Persona | undefined, settings: ProviderSettings) => LanguageModel;
  streamText?: (options: Parameters<typeof streamText<ToolSet>>[0]) => {
    fullStream: AsyncIterable<TextStreamPart<ToolSet>>;
  };
}

function resolveEffectivePersona(
  basePersona: Persona | undefined,
  customAgent: CustomAgent | undefined,
): Persona | undefined {
  if (!customAgent) return basePersona;
  const provider = customAgent.provider ?? basePersona?.provider;
  const model = customAgent.model ?? basePersona?.model;
  if (!provider || !model) return undefined;
  return {
    id: `custom:${customAgent.id}`,
    name: customAgent.name,
    avatar: customAgent.avatar ?? basePersona?.avatar,
    systemPrompt: customAgent.systemPrompt,
    provider,
    model,
    baseUrl: customAgent.provider ? customAgent.baseUrl : (customAgent.baseUrl ?? basePersona?.baseUrl),
    reasoningEffort: customAgent.reasoningEffort ?? basePersona?.reasoningEffort,
    temperature: customAgent.temperature ?? basePersona?.temperature,
    maxSteps: customAgent.maxSteps ?? basePersona?.maxSteps ?? MAX_SUBAGENT_STEPS_DEFAULT,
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
    if (!siwc) {
      throw new Error('Sign in with ChatGPT is not available in this server configuration.');
    }
    return createOpenAI({
      apiKey: 'siwc-oauth',
      baseURL: siwc.getResponsesBaseUrl('siwc:active'),
      fetch: createSiwcFetch(siwc, 'siwc:active'),
    }).responses(model);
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
  switch (provider) {
    case 'anthropic': return createAnthropic({ apiKey, baseURL })(model);
    case 'google': return createGoogle({ apiKey, baseURL })(model);
    case 'openai': return createOpenAI({ apiKey, baseURL: openAIBaseURL })(model);
    case 'openai-compatible':
      return createOpenAICompatible({
        name: provider, apiKey, baseURL: openAIBaseURL ?? 'https://api.openai.com/v1',
      })(model);
  }
}

function filterServersByAllowlist(
  servers: readonly McpServer[],
  allowlist?: readonly string[],
): McpServer[] {
  if (allowlist === undefined) return [...servers];
  const allowed = new Set(allowlist.map((item) => item.trim().toLowerCase()).filter(Boolean));
  return servers.filter(
    (s) => allowed.has(s.id.toLowerCase()) || allowed.has(s.slug.toLowerCase()),
  );
}

function filterCustomAgentsByAllowlist(
  agents: readonly CustomAgent[],
  allowlist?: readonly string[],
): CustomAgent[] {
  if (allowlist === undefined) return [...agents];
  const allowed = new Set(allowlist.map((item) => item.trim().toLowerCase()).filter(Boolean));
  return agents.filter(
    (a) => allowed.has(a.id.toLowerCase()) || allowed.has(a.slug.toLowerCase()),
  );
}

interface BuildToolsParams {
  ctx: AdapterRunContext;
  effectivePersona: Persona | undefined;
  memories: MemoryRepo | undefined;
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

  for (const definition of TOOL_REGISTRY.values()) {
    if (effectivePersona && !effectivePersona.enabledTools.includes(definition.name)) continue;
    if (CODEX_SUBSCRIPTION_TOOLS.has(definition.name) && !codexReady) continue;
    if (definition.scope === 'workspace' && !hasWorkspace) continue;
    if (definition.category === 'memory' && !memories) continue;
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

export class PersonalAgentAdapter implements AgentAdapter {
  readonly kind = 'personal' as const;
  private readonly ownMcpManager = new McpManager();
  private readonly activeSteerings = new Map<
    string,
    { steering: ReturnType<typeof experimental_createSteering>; ctx: AdapterRunContext }
  >();

  constructor(private readonly options: PersonalAgentOptions = {}) {}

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
  ): Promise<LanguageModel> {
    if (persona?.provider === 'chatgpt-oauth' && !this.options.resolveModel) {
      if (!this.options.siwc) {
        throw new Error('Sign in with ChatGPT is not available in this server configuration.');
      }
      await this.options.siwc.getAccessToken('siwc:active', signal);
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
    onUsage?: (usage: TokenUsage) => void;
  }): Promise<string> {
    const { parentCtx, parentToolCtx, availableAgents, input, onMutation } = params;
    const { signal } = parentCtx;
    const needle = input.agent.trim().toLowerCase().replace(/^@+/, '');
    const target = availableAgents.find(
      (a) =>
        a.slug.toLowerCase() === needle
        || a.id.toLowerCase() === needle
        || a.name.toLowerCase() === needle,
    );
    if (!target) {
      const list = availableAgents.map((a) => `@${a.slug} (${a.name})`).join(', ');
      throw new Error(`Custom agent "${input.agent}" was not found. Available custom agents: ${list}`);
    }

    parentToolCtx.onOutput?.(`▶ 启动子智能体 ${target.name} (@${target.slug})...\n`);

    const subPersona = resolveEffectivePersona(parentCtx.persona, target);
    const model = await this.resolveModelForPersona(subPersona, signal);
    const memories = this.options.memories?.listForContext(parentCtx.task.workspacePath, 12) ?? [];

    const subSkills = resolveAvailableSkills({
      repo: this.options.skills,
      dataDir: this.options.dataDir,
      workspacePath: parentCtx.task.workspacePath,
      allowlist: target.enabledSkills,
      enabledOnly: true,
    });

    const mcpManager = this.getMcpManager();
    const allMcp = this.options.mcpServers?.list({ enabledOnly: true }) ?? [];
    const allowedMcp = filterServersByAllowlist(allMcp, target.enabledMcpServerIds);
    const { tools: mcpTools, summaries: mcpSummaries } = await mcpManager.collectTools(allowedMcp, {
      workspacePath: parentCtx.task.workspacePath,
      signal,
    });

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

    const result = (this.options.streamText ?? streamText)({
      model,
      instructions: instructions || undefined,
      messages: [{ role: 'user', content: subPrompt }],
      tools: subTools,
      stopWhen: stepCountIs(maxSteps),
      abortSignal: signal,
      ...(sdkReasoning ? { reasoning: sdkReasoning } : {}),
      ...(subPersona?.temperature !== undefined && !isSiwc ? { temperature: subPersona.temperature } : {}),
      ...(isSiwc
        ? {
            maxRetries: 0,
            providerOptions: {
              openai: {
                store: false,
                systemMessageMode: 'developer' as const,
              },
            },
          }
        : {}),
    });

    let subText = '';
    let sawSubFinishStep = false;
    for await (const part of result.fullStream) {
      if (signal.aborted || part.type === 'abort') break;
      switch (part.type) {
        case 'text-delta':
          subText += part.text;
          parentToolCtx.onOutput?.(part.text);
          break;
        case 'tool-call':
          parentToolCtx.onOutput?.(`\n[${target.slug} -> ${part.toolName}]\n`);
          break;
        case 'tool-result':
        case 'tool-error':
          if (part.type === 'tool-error') {
            const msg = part.error instanceof Error ? part.error.message : String(part.error);
            parentToolCtx.onOutput?.(`\n[${target.slug} ! ${part.toolName}: ${msg}]\n`);
          }
          break;
        case 'finish-step': {
          const stepUsage = normalizeAiSdkUsage(part.usage, { includeContextUsed: false });
          if (stepUsage) {
            sawSubFinishStep = true;
            params.onUsage?.(stepUsage);
          }
          break;
        }
        case 'finish': {
          if (!sawSubFinishStep) {
            const total = normalizeAiSdkUsage(part.totalUsage, { includeContextUsed: false });
            if (total) {
              params.onUsage?.(total);
            }
          }
          break;
        }
        case 'error':
          throw part.error;
      }
    }

    return `[Custom Agent: ${target.name} (@${target.slug})]\n${subText.trim() || '(completed with empty output)'}`;
  }

  async run(ctx: AdapterRunContext): Promise<void> {
    const { signal, emit, persona, customAgent } = ctx;
    if (signal.aborted) return;

    const effectivePersona = resolveEffectivePersona(persona, customAgent);
    const model = await this.resolveModelForPersona(effectivePersona, signal);

    const contextMemories = this.options.memories?.listForContext(ctx.task.workspacePath, 20) ?? [];
    const availableSkills = resolveAvailableSkills({
      repo: this.options.skills,
      dataDir: this.options.dataDir,
      workspacePath: ctx.task.workspacePath,
      allowlist: effectivePersona?.enabledSkills,
      enabledOnly: true,
    });

    const slashActivation = extractSlashSkillInvocation(ctx.task.prompt, availableSkills);
    const activatedSkills = slashActivation ? [slashActivation.skill] : [];

    const allEnabledAgents = !customAgent && this.options.customAgents
      ? this.options.customAgents.list({ enabledOnly: true })
      : [];
    const availableCustomAgents = filterCustomAgentsByAllowlist(
      allEnabledAgents,
      effectivePersona?.enabledAgentIds,
    );

    const mcpManager = this.getMcpManager();
    const allEnabledMcp = this.options.mcpServers?.list({ enabledOnly: true }) ?? [];
    const allowedMcp = filterServersByAllowlist(
      allEnabledMcp,
      effectivePersona?.enabledMcpServerIds,
    );
    const { tools: mcpTools, summaries: mcpSummaries } = await mcpManager.collectTools(allowedMcp, {
      workspacePath: ctx.task.workspacePath,
      signal,
    });

    const instructions = buildPersonalInstructions(ctx, contextMemories, new Date(), {
      skills: availableSkills,
      activatedSkills,
      customAgents: availableCustomAgents,
      mcpSummaries,
    });

    const effectiveCtx: AdapterRunContext = slashActivation
      ? {
          ...ctx,
          task: {
            ...ctx.task,
            prompt: slashActivation.remainingPrompt || `请按照已激活技能 /${slashActivation.skill.slug} (${slashActivation.skill.name}) 的规范执行任务。`,
          },
        }
      : ctx;

    const maxSteps = effectivePersona?.maxSteps ?? DEFAULT_PERSONAL_MAX_STEPS;
    let mutated = false;
    let finalText = '';
    let mainStepsUsage: TokenUsage | undefined;
    let subAgentsUsage: TokenUsage | undefined;
    let sawFinishStep = false;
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
    const sdkReasoning =
      effectivePersona?.reasoningEffort === 'ultra' ? 'max' : effectivePersona?.reasoningEffort;

    const tools = buildPersonalTools({
      ctx,
      effectivePersona,
      memories: this.options.memories,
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

    const steering = experimental_createSteering();
    this.activeSteerings.set(ctx.task.id, { steering, ctx });

    try {
      const result = (this.options.streamText ?? streamText)({
        model,
        instructions: instructions || undefined,
        messages: buildPersonalModelMessages(effectiveCtx),
        tools,
        stopWhen: customAgent
          ? stepCountIs(maxSteps)
          : [stepCountIs(maxSteps), hasToolCall('ask_question')],
        abortSignal: signal,
        experimental_steering: steering,
        ...(sdkReasoning ? { reasoning: sdkReasoning } : {}),
        ...(effectivePersona?.temperature !== undefined && !isSiwc
          ? { temperature: effectivePersona.temperature }
          : {}),
        ...(isSiwc
          ? {
              maxRetries: 0,
              providerOptions: {
                openai: {
                  store: false,
                  systemMessageMode: 'developer' as const,
                },
              },
            }
          : {}),
      });

      for await (const part of result.fullStream) {
        if (signal.aborted || part.type === 'abort') return;
        switch (part.type) {
          case 'steering-message':
            if (finalText.length > 0 && !finalText.endsWith('\n')) {
              finalText += '\n\n';
              emit({ type: 'text_delta', delta: '\n\n' });
            }
            break;
          case 'reasoning-delta':
            emit({ type: 'reasoning_delta', delta: part.text });
            break;
          case 'text-delta':
            finalText += part.text;
            emit({ type: 'text_delta', delta: part.text });
            break;
          case 'tool-call':
            emit({ type: 'tool_start', toolCallId: part.toolCallId, toolName: part.toolName, input: part.input });
            break;
          case 'tool-result':
          case 'tool-error': {
            if (part.type === 'tool-result' && part.preliminary) break;
            // SDK tool errors (including approval denials) go back to the model for the next step.
            const output = part.type === 'tool-error' ? part.error : part.output;
            emit({
              type: 'tool_end', toolCallId: part.toolCallId, toolName: part.toolName,
              isError: part.type === 'tool-error',
              outputSummary: truncateToolOutput(output instanceof Error ? output.message : String(output)),
            });
            break;
          }
          case 'finish-step': {
            const stepUsage = normalizeAiSdkUsage(part.usage, { includeContextUsed: true });
            if (stepUsage) {
              sawFinishStep = true;
              mainStepsUsage = mainStepsUsage ? addTokenUsage(mainStepsUsage, stepUsage) : stepUsage;
              emitCombinedUsage();
            }
            break;
          }
          case 'finish': {
            if (!sawFinishStep) {
              const total = normalizeAiSdkUsage(part.totalUsage, { includeContextUsed: true });
              if (total) {
                mainStepsUsage = total;
                emitCombinedUsage();
              }
            }
            break;
          }
          case 'error':
            throw part.error;
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      this.activeSteerings.delete(ctx.task.id);
      if (mutated && ctx.task.workspacePath) await captureChanges(ctx);
    }
    if (!signal.aborted) emit({ type: 'completed', finalText });
  }

  async steer(taskId: string, input: AdapterSteerInput): Promise<AdapterSteerResult> {
    const active = this.activeSteerings.get(taskId);
    if (!active || active.ctx.signal.aborted) {
      return { steered: false, reason: 'No active Personal task to steer.' };
    }
    const userMessage = buildPersonalUserMessage(
      input.prompt,
      input.inputArtifacts,
      active.ctx.artifacts,
    );
    const outcomePromise = active.steering.steer(userMessage);
    const immediate = await Promise.race([
      outcomePromise,
      Promise.resolve('pending' as const),
    ]);
    if (immediate !== 'pending' && immediate.type === 'not-delivered') {
      return {
        steered: false,
        reason: `Steering not delivered (${immediate.reason}).`,
      };
    }
    return {
      steered: true,
      delivery: outcomePromise.then((outcome) =>
        outcome.type === 'delivered' ? 'delivered' : 'not_delivered',
      ),
    };
  }

  async cancel(_taskId: string): Promise<void> {
    // RoomHub aborts the shared stream and tool signal before calling cancel.
  }
}
