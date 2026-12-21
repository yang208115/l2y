import crypto from 'node:crypto';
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
  type ModelMessage,
  type TextStreamPart,
  type ToolSet,
  type UserModelMessage,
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
  SettingsRepo,
  SkillRepo,
} from '../db/repos.js';
import { McpManager, normalizeMcpInputSchema, type McpRuntimeSummary, type ResolvedMcpTool } from '../mcp/manager.js';
import { createSiwcFetch, type SiwcAuthManager } from '../siwc/index.js';
import { extractSlashSkillInvocation, resolveAvailableSkills } from '../skills/loader.js';
import { executeToolWithApproval, TOOL_REGISTRY, type ToolExecContext } from '../tools/registry.js';
import {
  buildContinuationPrompt,
  computeStreamRetryDelayMs,
  createContinuationOverlapDeduper,
  DEFAULT_MAX_STREAM_RETRIES,
  DEFAULT_MAX_TOTAL_STREAM_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
  isRetryableStreamError,
  sleepWithSignal,
} from './personal-stream-retry.js';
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
  profileMemory?: ProfileMemoryService;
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

interface SteerEntry {
  id: string;
  userMessage: UserModelMessage;
  delivered: boolean;
  settled: boolean;
  resolveDelivery: (status: 'delivered' | 'not_delivered') => void;
  deliveryPromise: Promise<'delivered' | 'not_delivered'>;
}

/**
 * Coordinates mid-turn steering across stream retry attempts for a single task.
 * AI SDK steering instances cannot be reused across calls, so each attempt binds
 * a fresh instance while preserving pending steer deliveries across retries.
 */
class TaskSteerSession {
  private currentSteering: ReturnType<typeof experimental_createSteering> | undefined;
  private readonly entries: SteerEntry[] = [];
  private finished = false;

  constructor(readonly ctx: AdapterRunContext) {}

  attachAttemptSteering(steering: ReturnType<typeof experimental_createSteering>): void {
    this.currentSteering = steering;
    for (const entry of this.entries) {
      if (entry.delivered || entry.settled) continue;
      const outcomePromise = steering.steer(entry.userMessage, { id: entry.id });
      void outcomePromise.then((outcome) => {
        if (outcome.type === 'delivered' && !entry.settled) {
          entry.delivered = true;
          entry.settled = true;
          entry.resolveDelivery('delivered');
        }
      });
    }
  }

  detachAttemptSteering(): void {
    this.currentSteering = undefined;
  }

  consumeDeliveredUncommitted(committedSteerIds: Set<string>): UserModelMessage[] {
    const messages: UserModelMessage[] = [];
    for (const entry of this.entries) {
      if (entry.delivered && !committedSteerIds.has(entry.id)) {
        committedSteerIds.add(entry.id);
        messages.push(entry.userMessage);
      }
    }
    return messages;
  }

  async steer(userMessage: UserModelMessage): Promise<AdapterSteerResult> {
    if (this.finished || this.ctx.signal.aborted) {
      return { steered: false, reason: 'No active Personal task to steer.' };
    }

    let resolveDelivery!: (status: 'delivered' | 'not_delivered') => void;
    const deliveryPromise = new Promise<'delivered' | 'not_delivered'>((resolve) => {
      resolveDelivery = resolve;
    });
    const entry: SteerEntry = {
      id: crypto.randomUUID(),
      userMessage,
      delivered: false,
      settled: false,
      resolveDelivery,
      deliveryPromise,
    };

    if (this.currentSteering) {
      const outcomePromise = this.currentSteering.steer(userMessage, { id: entry.id });
      const immediate = await Promise.race([
        outcomePromise,
        Promise.resolve('pending' as const),
      ]);
      if (immediate !== 'pending' && immediate.type === 'not-delivered') {
        if (immediate.reason !== 'error') {
          entry.settled = true;
          entry.resolveDelivery('not_delivered');
          return {
            steered: false,
            reason: `Steering not delivered (${immediate.reason}).`,
          };
        }
      } else {
        void outcomePromise.then((outcome) => {
          if (outcome.type === 'delivered' && !entry.settled) {
            entry.delivered = true;
            entry.settled = true;
            entry.resolveDelivery('delivered');
          }
        });
      }
    }

    if (this.finished || this.ctx.signal.aborted) {
      if (!entry.settled) {
        entry.settled = true;
        entry.resolveDelivery('not_delivered');
      }
      return { steered: false, reason: 'No active Personal task to steer.' };
    }

    this.entries.push(entry);
    return {
      steered: true,
      delivery: entry.deliveryPromise,
    };
  }

  finish(): void {
    this.finished = true;
    this.currentSteering = undefined;
    for (const entry of this.entries) {
      if (!entry.settled) {
        entry.settled = true;
        entry.resolveDelivery('not_delivered');
      }
    }
  }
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
  private readonly activeSteerings = new Map<string, TaskSteerSession>();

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
    const { maxStreamRetries, maxTotalStreamRetries, retryBaseDelayMs } = this.getRetryLimits();

    let subText = '';
    let committedMessages: ModelMessage[] = [{ role: 'user', content: subPrompt }];
    let completedSteps = 0;
    let interruptedStepText = '';
    let stepRetries = 0;
    let totalRetries = 0;

    while (!signal.aborted) {
      const isContinuing = interruptedStepText.length > 0;
      const attemptBaseMessages: ModelMessage[] = isContinuing
        ? [
            ...committedMessages,
            { role: 'assistant', content: interruptedStepText },
            { role: 'user', content: buildContinuationPrompt(interruptedStepText) },
          ]
        : [...committedMessages];
      const attemptCommittedMessages: ModelMessage[] = [...attemptBaseMessages];
      let deduper = isContinuing
        ? createContinuationOverlapDeduper(interruptedStepText)
        : undefined;
      let stepStartedToolCall = false;
      let sawSubAttemptFinishStep = false;
      const remainingSteps = Math.max(1, maxSteps - completedSteps);

      const emitSubText = (delta: string) => {
        subText += delta;
        interruptedStepText += delta;
        parentToolCtx.onOutput?.(delta);
      };
      const flushSubDeduper = () => {
        if (!deduper) return;
        const flushed = deduper.flush();
        if (flushed) emitSubText(flushed);
      };

      const result = (this.options.streamText ?? streamText)({
        model,
        instructions: instructions || undefined,
        messages: attemptBaseMessages,
        tools: subTools,
        stopWhen: stepCountIs(remainingSteps),
        abortSignal: signal,
        maxRetries: 0,
        onError: () => {},
        onStepEnd: (stepResult) => {
          if (stepResult.finishReason === 'error') return;
          if (stepResult.response.messages.length > 0) {
            attemptCommittedMessages.push(...stepResult.response.messages);
          }
          committedMessages = [...attemptCommittedMessages];
          completedSteps++;
          stepRetries = 0;
        },
        ...(sdkReasoning ? { reasoning: sdkReasoning } : {}),
        ...(subPersona?.temperature !== undefined && !isSiwc ? { temperature: subPersona.temperature } : {}),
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
      });

      try {
        for await (const part of result.fullStream) {
          if (signal.aborted || part.type === 'abort') break;
          switch (part.type) {
            case 'text-delta': {
              if (deduper) {
                const out = deduper.push(part.text);
                if (out) emitSubText(out);
              } else {
                emitSubText(part.text);
              }
              break;
            }
            case 'tool-call':
              flushSubDeduper();
              stepStartedToolCall = true;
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
              flushSubDeduper();
              interruptedStepText = '';
              deduper = undefined;
              stepStartedToolCall = false;
              stepRetries = 0;
              const stepUsage = normalizeAiSdkUsage(part.usage, { includeContextUsed: false });
              if (stepUsage) {
                sawSubAttemptFinishStep = true;
                params.onUsage?.(stepUsage);
              }
              break;
            }
            case 'finish': {
              flushSubDeduper();
              if (!sawSubAttemptFinishStep) {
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
        flushSubDeduper();
        break;
      } catch (error) {
        if (signal.aborted) break;
        const canRetry =
          !stepStartedToolCall
          && stepRetries < maxStreamRetries
          && totalRetries < maxTotalStreamRetries
          && isRetryableStreamError(error);
        if (!canRetry) throw error;

        stepRetries++;
        totalRetries++;
        console.warn(
          `[l2y-server] Personal subagent stream interrupted (task=${parentCtx.task.id}, agent=${target.slug}), retrying ${stepRetries}/${maxStreamRetries}:`,
          error instanceof Error ? error.message : String(error),
        );
        if (interruptedStepText.length === 0) {
          parentToolCtx.onOutput?.(
            `\n[${target.slug} · 连接中断，正在自动重试 (${stepRetries}/${maxStreamRetries})...]\n`,
          );
        }
        await sleepWithSignal(
          computeStreamRetryDelayMs(error, stepRetries, retryBaseDelayMs),
          signal,
        );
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
    let finalText = '';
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

    const steerSession = new TaskSteerSession(ctx);
    this.activeSteerings.set(ctx.task.id, steerSession);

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

    let committedMessages: ModelMessage[] = buildPersonalModelMessages(effectiveCtx, {
      ...(relevantMemoryBlock ? { relevantMemoryBlock } : {}),
    });
    let completedSteps = 0;
    let interruptedStepText = '';
    let stepRetries = 0;
    let totalRetries = 0;
    const committedSteerIds = new Set<string>();
    const textSegmentState: { lastKind: 'text' | 'other'; pendingNew: boolean } = {
      lastKind: 'other',
      pendingNew: false,
    };

    try {
      while (!signal.aborted) {
        const isContinuing = interruptedStepText.length > 0;
        const attemptBaseMessages: ModelMessage[] = isContinuing
          ? [
              ...committedMessages,
              { role: 'assistant', content: interruptedStepText },
              { role: 'user', content: buildContinuationPrompt(interruptedStepText) },
            ]
          : [...committedMessages];
        const attemptCommittedMessages: ModelMessage[] = [...attemptBaseMessages];

        const attemptSteering = experimental_createSteering();
        steerSession.attachAttemptSteering(attemptSteering);

        let isContinuationStep = isContinuing;
        let deduper = isContinuationStep
          ? createContinuationOverlapDeduper(interruptedStepText)
          : undefined;
        let stepStartedToolCall = false;
        let sawAttemptFinishStep = false;
        let currentStepSteeringMessages: ModelMessage[] = [];
        const seenAttemptSteerIds = new Set<string>();
        const remainingSteps = Math.max(1, maxSteps - completedSteps);

        const emitTextDelta = (delta: string) => {
          const newSegment = textSegmentState.pendingNew;
          textSegmentState.pendingNew = false;
          textSegmentState.lastKind = 'text';
          finalText += delta;
          interruptedStepText += delta;
          emit({
            type: 'text_delta',
            delta,
            ...(newSegment ? { newSegment: true } : {}),
          });
        };

        const flushDeduper = () => {
          if (!deduper) return;
          const flushed = deduper.flush();
          if (flushed) emitTextDelta(flushed);
        };

        ctx.telemetry?.markRequestStart();
        const result = (this.options.streamText ?? streamText)({
          model,
          instructions: instructions || undefined,
          messages: attemptBaseMessages,
          tools,
          stopWhen: customAgent
            ? stepCountIs(remainingSteps)
            : [stepCountIs(remainingSteps), hasToolCall('ask_question')],
          abortSignal: signal,
          maxRetries: 0,
          onError: () => {},
          experimental_steering: attemptSteering,
          onStepEnd: (stepResult) => {
            if (stepResult.finishReason === 'error') return;
            if (stepResult.experimental_steeringMessages?.length) {
              attemptCommittedMessages.push(...stepResult.experimental_steeringMessages);
            }
            if (stepResult.response.messages.length > 0) {
              attemptCommittedMessages.push(...stepResult.response.messages);
            }
            for (const steerId of seenAttemptSteerIds) {
              committedSteerIds.add(steerId);
            }
            seenAttemptSteerIds.clear();
            committedMessages = [...attemptCommittedMessages];
            completedSteps++;
            stepRetries = 0;
          },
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
        });

        try {
          for await (const part of result.fullStream) {
            if (signal.aborted || part.type === 'abort') return;
            switch (part.type) {
              case 'start-step':
                ctx.telemetry?.markRequestStart();
                break;
              case 'steering-message':
                flushDeduper();
                currentStepSteeringMessages.push(part.message);
                seenAttemptSteerIds.add(part.id);
                isContinuationStep = false;
                deduper = undefined;
                interruptedStepText = '';
                textSegmentState.lastKind = 'other';
                textSegmentState.pendingNew = false;
                if (finalText.length > 0 && !finalText.endsWith('\n')) {
                  finalText += '\n\n';
                  emit({ type: 'text_delta', delta: '\n\n' });
                }
                break;
              case 'reasoning-delta':
                // Suppress continuation reasoning chunks so mid-sentence retries do not split the active text segment.
                if (!isContinuationStep) {
                  textSegmentState.lastKind = 'other';
                  textSegmentState.pendingNew = false;
                  emit({ type: 'reasoning_delta', delta: part.text });
                }
                break;
              case 'text-delta':
                if (deduper) {
                  const out = deduper.push(part.text);
                  if (out) emitTextDelta(out);
                } else {
                  emitTextDelta(part.text);
                }
                break;
              case 'tool-call':
                flushDeduper();
                stepStartedToolCall = true;
                textSegmentState.lastKind = 'other';
                textSegmentState.pendingNew = false;
                if (part.toolName === 'ask_question') {
                  askedQuestion = true;
                }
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
                flushDeduper();
                if (textSegmentState.lastKind === 'text') {
                  textSegmentState.pendingNew = true;
                }
                interruptedStepText = '';
                isContinuationStep = false;
                deduper = undefined;
                stepStartedToolCall = false;
                currentStepSteeringMessages = [];
                stepRetries = 0;
                const stepUsage = normalizeAiSdkUsage(part.usage, { includeContextUsed: true });
                if (stepUsage) {
                  sawAttemptFinishStep = true;
                  mainStepsUsage = mainStepsUsage ? addTokenUsage(mainStepsUsage, stepUsage) : stepUsage;
                  recordRuntimeSnapshot(stepUsage, attemptCommittedMessages);
                  emitCombinedUsage();
                }
                break;
              }
              case 'finish': {
                flushDeduper();
                if (!sawAttemptFinishStep) {
                  const total = normalizeAiSdkUsage(part.totalUsage, { includeContextUsed: true });
                  if (total) {
                    mainStepsUsage = mainStepsUsage
                      ? addTokenUsage(mainStepsUsage, total)
                      : total;
                    if (total.contextUsed === undefined && mainStepsUsage.contextUsed === undefined) {
                      delete mainStepsUsage.contextUsed;
                    }
                    recordRuntimeSnapshot(total, attemptCommittedMessages);
                    emitCombinedUsage();
                  }
                }
                break;
              }
              case 'error':
                throw part.error;
            }
          }
          flushDeduper();
          steerSession.detachAttemptSteering();
          break;
        } catch (error) {
          steerSession.detachAttemptSteering();
          if (signal.aborted) return;

          if (currentStepSteeringMessages.length > 0) {
            committedMessages = [...attemptCommittedMessages, ...currentStepSteeringMessages];
            for (const steerId of seenAttemptSteerIds) {
              committedSteerIds.add(steerId);
            }
            seenAttemptSteerIds.clear();
            currentStepSteeringMessages = [];
          }

          const canRetry =
            !stepStartedToolCall
            && !askedQuestion
            && stepRetries < maxStreamRetries
            && totalRetries < maxTotalStreamRetries
            && isRetryableStreamError(error);
          if (!canRetry) throw error;

          // Flush microtasks so any synchronously delivered steer outcome settles before building retry messages.
          await Promise.resolve();
          const extraDelivered = steerSession.consumeDeliveredUncommitted(committedSteerIds);
          if (extraDelivered.length > 0) {
            committedMessages = [...committedMessages, ...extraDelivered];
            isContinuationStep = false;
            deduper = undefined;
            interruptedStepText = '';
          }

          stepRetries++;
          totalRetries++;
          console.warn(
            `[l2y-server] Personal stream interrupted (task=${ctx.task.id}), retrying ${stepRetries}/${maxStreamRetries}:`,
            error instanceof Error ? error.message : String(error),
          );
          emit({
            type: 'status',
            status: 'running',
            detail: interruptedStepText.length > 0
              ? `连接中断，正在自动重试续接 (${stepRetries}/${maxStreamRetries})...`
              : `连接中断，正在自动重试 (${stepRetries}/${maxStreamRetries})...`,
          });

          await sleepWithSignal(
            computeStreamRetryDelayMs(error, stepRetries, retryBaseDelayMs),
            signal,
          );
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      steerSession.finish();
      this.activeSteerings.delete(ctx.task.id);
      if (mutated && ctx.task.workspacePath) await captureChanges(ctx);
    }
    if (!signal.aborted) emit({ type: 'completed', finalText });
  }

  async steer(taskId: string, input: AdapterSteerInput): Promise<AdapterSteerResult> {
    const session = this.activeSteerings.get(taskId);
    if (!session) {
      return { steered: false, reason: 'No active Personal task to steer.' };
    }
    const userMessage = buildPersonalUserMessage(
      input.prompt,
      input.inputArtifacts,
      session.ctx.artifacts,
    );
    return session.steer(userMessage);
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
