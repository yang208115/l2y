import path from 'node:path';
import {
  addTokenUsage,
  DEFAULT_PERSONAL_MAX_STEPS,
  normalizeAiSdkUsage,
  type Persona,
  type PluginSessionMessage,
  type PluginSessionSummary,
  type ProviderSettings,
  type Skill,
  type TokenUsage,
} from '@l2y/shared';
import {
  jsonSchema,
  tool,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
  type UserModelMessage,
} from 'ai';
import type { AgentLoopStreamTextFn } from '../core/agent-loop.js';
import {
  formatRelevantMemoryBlock,
  routeCapsules,
  type CapsuleRouteResult,
  type RouteCapsulesParams,
} from '../core/capsule-router.js';
import { resolvePersonalCapabilities } from '../core/personal-capabilities.js';
import type { ProfileMemoryService } from '../core/profile-memory.js';
import { createProviderLanguageModel, ensureSiwcAccessToken } from '../core/provider-model.js';
import { resolveProviderSettings } from '../core/provider-settings.js';
import type {
  McpServerRepo,
  MemoryRepo,
  PersonaRepo,
  PluginRepo,
  SettingsRepo,
  SkillRepo,
} from '../db/repos.js';
import {
  McpManager,
  normalizeMcpInputSchema,
} from '../mcp/manager.js';
import type { SiwcAuthManager } from '../siwc/index.js';
import { executeToolWithApproval, TOOL_REGISTRY } from '../tools/registry.js';
import { DEFAULT_PLUGIN_AGENT_TIMEOUT_MS, runPluginAgentLoop } from './agent-runner.js';
import type {
  PluginAgentApprovalPolicy,
  PluginAgentImageInput,
  PluginAgentRunOptions,
  PluginAgentRunResult,
} from './runtime-sdk.js';

const HEADLESS_FORBIDDEN_TOOLS = new Set(['ask_question', 'delegate_agent']);
const CODEX_SUBSCRIPTION_TOOLS = new Set(['web_search', 'web_fetch', 'generate_image']);
const DEFAULT_MAX_HISTORY_TURNS = 15;
const MAX_HISTORY_TURNS_CAP = 50;

export interface HeadlessAgentServiceOptions {
  personas: PersonaRepo;
  settings: SettingsRepo;
  memories?: MemoryRepo;
  profileMemory?: ProfileMemoryService;
  capsuleRouter?: (params: RouteCapsulesParams) => Promise<CapsuleRouteResult>;
  skills?: SkillRepo;
  plugins?: PluginRepo;
  mcpServers?: McpServerRepo;
  mcpManager?: McpManager;
  siwc?: SiwcAuthManager;
  dataDir?: string;
  resolveModel?: (persona: Persona, settings: ProviderSettings) => LanguageModel;
  streamText?: AgentLoopStreamTextFn;
}

function resolvePersonaModel(
  persona: Persona,
  settings: ProviderSettings,
  siwc?: SiwcAuthManager,
): LanguageModel {
  const { provider, model } = persona;
  if (provider === 'chatgpt-oauth') {
    return createProviderLanguageModel({
      provider,
      model,
      siwc,
      siwcMissingMessage: 'Sign in with ChatGPT is not available in this server configuration.',
    });
  }
  const keyName =
    provider === 'anthropic'
      ? 'ANTHROPIC_API_KEY'
      : provider === 'google'
        ? 'GOOGLE_GENERATIVE_AI_API_KEY'
        : 'OPENAI_API_KEY';
  const apiKey =
    provider === 'anthropic'
      ? settings.anthropicApiKey
      : provider === 'google'
        ? settings.googleApiKey
        : settings.openaiApiKey;
  if (!apiKey) {
    throw new Error(
      `Missing ${keyName} for ${provider}. Set it in Settings → API & Models or in .env.`,
    );
  }
  const baseURL = persona.baseUrl?.trim() || undefined;
  const inherited =
    persona.id === 'default-personal' && baseURL === process.env.OPENAI_BASE_URL?.trim();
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

function decodeImageBuffer(img: PluginAgentImageInput): { data: Buffer; mediaType: string } | undefined {
  const mimeType = img.mimeType.trim() || 'image/png';
  if (Buffer.isBuffer(img.data)) {
    return img.data.byteLength > 0 ? { data: img.data, mediaType: mimeType } : undefined;
  }
  if (img.data instanceof Uint8Array) {
    const buf = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    return buf.byteLength > 0 ? { data: buf, mediaType: mimeType } : undefined;
  }
  if (typeof img.data === 'string' && img.data.trim()) {
    const raw = img.data.trim();
    const dataUrlMatch = /^data:([^;]+);base64,(.+)$/s.exec(raw);
    if (dataUrlMatch) {
      return {
        data: Buffer.from(dataUrlMatch[2], 'base64'),
        mediaType: dataUrlMatch[1].trim() || mimeType,
      };
    }
    return {
      data: Buffer.from(raw, 'base64'),
      mediaType: mimeType,
    };
  }
  return undefined;
}

function buildUserMessage(
  prompt: string,
  senderName?: string,
  images?: readonly PluginAgentImageInput[],
): UserModelMessage {
  const textContent = senderName?.trim() ? `[${senderName.trim()}] ${prompt}` : prompt;
  if (!images || images.length === 0) {
    return { role: 'user', content: textContent };
  }
  const parts: Array<
    { type: 'text'; text: string } | { type: 'image'; image: Buffer; mediaType: string }
  > = [{ type: 'text', text: textContent }];
  for (const img of images) {
    const decoded = decodeImageBuffer(img);
    if (decoded) {
      parts.push({ type: 'image', image: decoded.data, mediaType: decoded.mediaType });
    }
  }
  if (parts.length === 1) {
    return { role: 'user', content: textContent };
  }
  return { role: 'user', content: parts };
}

function prependRelevantMemory(msg: UserModelMessage, relevantMemoryBlock: string): UserModelMessage {
  const prefix = relevantMemoryBlock.trim();
  if (!prefix) return msg;
  if (typeof msg.content === 'string') {
    return {
      role: 'user',
      content: msg.content ? `${prefix}\n\n${msg.content}` : prefix,
    };
  }
  const nextParts = msg.content.map((part) => ({ ...part }));
  const firstTextIdx = nextParts.findIndex((part) => part.type === 'text');
  if (firstTextIdx >= 0) {
    const existingText = nextParts[firstTextIdx] as { type: 'text'; text: string };
    nextParts[firstTextIdx] = {
      ...existingText,
      text: existingText.text ? `${prefix}\n\n${existingText.text}` : prefix,
    };
  } else {
    nextParts.unshift({ type: 'text', text: prefix });
  }
  return { role: 'user', content: nextParts };
}

function formatSkillsBlock(skills: readonly Skill[]): string {
  if (skills.length === 0) return '';
  const lines = skills.slice(0, 40).map(
    (s) => `- /${s.slug} (${s.name}): ${s.description || '无说明'}`,
  );
  return `可用技能（可用 use_skill 工具读取详情）：\n${lines.join('\n')}`;
}

function formatMemoriesBlock(memories: ReadonlyArray<{ category: string; key?: string; content: string }>): string {
  if (memories.length === 0) return '';
  const lines = memories.slice(0, 40).map((m) => {
    const label = m.key ? `[${m.category}:${m.key}]` : `[${m.category}]`;
    return `- ${label} ${m.content}`;
  });
  return `已知长期记忆：\n${lines.join('\n')}`;
}

function makeApprovalHandler(
  policy: PluginAgentApprovalPolicy | undefined,
): (toolName: string, description: string, payload: Record<string, unknown>) => Promise<boolean> {
  if (!policy || policy === 'deny') {
    return async () => false;
  }
  if (policy === 'allow_all') {
    return async () => true;
  }
  return async (toolName, description, payload) =>
    Boolean(await policy({ toolName, description, payload }));
}

export function extractSessionMessage(msg: ModelMessage): PluginSessionMessage {
  const role: PluginSessionMessage['role'] =
    msg.role === 'assistant' || msg.role === 'system' || msg.role === 'tool' ? msg.role : 'user';
  if (typeof msg.content === 'string') {
    return { role, text: msg.content, imageCount: 0 };
  }
  if (!Array.isArray(msg.content)) {
    return { role, text: '', imageCount: 0 };
  }
  const textParts: string[] = [];
  let imageCount = 0;
  for (const part of msg.content) {
    if (!part || typeof part !== 'object') continue;
    const typed = part as { type?: unknown; text?: unknown; toolName?: unknown };
    if (typed.type === 'text' && typeof typed.text === 'string') {
      textParts.push(typed.text);
    } else if (typed.type === 'image' || typed.type === 'file') {
      imageCount += 1;
    } else if (typed.type === 'tool-call' && typeof typed.toolName === 'string') {
      textParts.push(`[调用工具 ${typed.toolName}]`);
    } else if (typed.type === 'tool-result' && typeof typed.toolName === 'string') {
      textParts.push(`[工具结果 ${typed.toolName}]`);
    }
  }
  return { role, text: textParts.join('\n').trim(), imageCount };
}

/**
 * Executes the standalone `runAgentLoop` for executable in-process plugins without
 * creating Room or Task records. Maintains isolated per-(pluginId, sessionKey) history
 * and serializes concurrent turns within the same session.
 */
export class HeadlessAgentService {
  private readonly sessions = new Map<string, ModelMessage[]>();
  private readonly sessionUpdatedAt = new Map<string, number>();
  private readonly sessionLocks = new Map<string, { tail: Promise<void>; controller: AbortController }>();

  constructor(private readonly options: HeadlessAgentServiceOptions) {}

  private fullSessionKey(pluginId: string, sessionKey: string): string {
    return `${pluginId}::${sessionKey}`;
  }

  private resolvePersona(personaId?: string): Persona {
    const defaultId = this.options.settings.get('defaultPersonaId') ?? 'default-personal';
    const found =
      (personaId?.trim() ? this.options.personas.getById(personaId.trim()) : undefined)
      ?? this.options.personas.getById(defaultId)
      ?? this.options.personas.list()[0];
    if (!found) {
      throw new Error('No persona configured in l2y. Please create a persona first.');
    }
    return found;
  }

  clearSession(pluginId: string, sessionKey: string): void {
    this.clearHistory(this.fullSessionKey(pluginId, sessionKey.trim()));
  }

  private clearHistory(fullKey: string): void {
    const lock = this.sessionLocks.get(fullKey);
    this.sessionLocks.delete(fullKey);
    this.sessions.delete(fullKey);
    this.sessionUpdatedAt.delete(fullKey);
    lock?.controller.abort();
  }

  /**
   * Appends a passive message or notice into the session history without invoking the LLM
   * (e.g. non-triggered group chat messages or group notices for later `@` turns).
   */
  appendContext(
    pluginId: string,
    sessionKey: string,
    content: string,
    options?: { senderName?: string; maxHistoryTurns?: number },
  ): void {
    const trimmedKey = sessionKey.trim();
    const trimmedContent = content.trim();
    if (!trimmedKey || !trimmedContent) return;
    const fullKey = this.fullSessionKey(pluginId, trimmedKey);
    const maxTurns = Math.min(
      Math.max(1, options?.maxHistoryTurns ?? DEFAULT_MAX_HISTORY_TURNS),
      MAX_HISTORY_TURNS_CAP,
    );
    const maxMessages = maxTurns * 2;
    const existing = this.sessions.get(fullKey) ?? [];
    const msg: UserModelMessage = buildUserMessage(trimmedContent, options?.senderName);
    const next: ModelMessage[] = [...existing, msg];
    this.sessions.set(fullKey, next.length > maxMessages ? next.slice(-maxMessages) : next);
    this.sessionUpdatedAt.set(fullKey, Date.now());
  }

  clearPluginSessions(pluginId: string): void {
    const prefix = `${pluginId}::`;
    // A first turn can be pending before the session has any committed messages.
    for (const key of new Set([...this.sessions.keys(), ...this.sessionLocks.keys()])) {
      if (key.startsWith(prefix)) this.clearHistory(key);
    }
  }

  listSessions(pluginId: string): string[] {
    const prefix = `${pluginId}::`;
    const list: string[] = [];
    for (const key of this.sessions.keys()) {
      if (key.startsWith(prefix)) {
        list.push(key.slice(prefix.length));
      }
    }
    return list;
  }

  getSessionSummaries(pluginId: string): PluginSessionSummary[] {
    const prefix = `${pluginId}::`;
    const summaries: PluginSessionSummary[] = [];
    for (const [fullKey, messages] of this.sessions.entries()) {
      if (!fullKey.startsWith(prefix)) continue;
      const lastMsg = messages.length > 0 ? extractSessionMessage(messages[messages.length - 1]) : undefined;
      const lastText = lastMsg
        ? (lastMsg.text || (lastMsg.imageCount > 0 ? `[${lastMsg.imageCount} 张图片]` : '')).slice(0, 240)
        : '';
      summaries.push({
        sessionKey: fullKey.slice(prefix.length),
        messageCount: messages.length,
        lastText,
        updatedAt: this.sessionUpdatedAt.get(fullKey) ?? 0,
      });
    }
    return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getSessionMessages(pluginId: string, sessionKey: string): PluginSessionMessage[] {
    const messages = this.sessions.get(this.fullSessionKey(pluginId, sessionKey));
    if (!messages) return [];
    return messages.map(extractSessionMessage);
  }

  async run(pluginId: string, options: PluginAgentRunOptions): Promise<PluginAgentRunResult> {
    const sessionKey = options.sessionKey?.trim();
    if (!sessionKey) {
      return this.executeTurn(pluginId, undefined, options);
    }

    const fullKey = this.fullSessionKey(pluginId, sessionKey);
    const lock = this.sessionLocks.get(fullKey);
    const previous = lock?.tail ?? Promise.resolve();
    const controller = lock?.controller ?? new AbortController();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.sessionLocks.set(fullKey, { tail: chained, controller });

    await previous;
    try {
      const signal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;
      if (!controller.signal.aborted) {
        try {
          const result = await this.executeTurn(pluginId, fullKey, { ...options, signal });
          if (!controller.signal.aborted) return result;
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        }
      }
      return { text: '', completedSteps: 0, aborted: true, toolCalls: [] };
    } finally {
      release();
      if (this.sessionLocks.get(fullKey)?.tail === chained) {
        this.sessionLocks.delete(fullKey);
      }
    }
  }

  private async executeTurn(
    pluginId: string,
    fullSessionKey: string | undefined,
    options: PluginAgentRunOptions,
  ): Promise<PluginAgentRunResult> {
    const persona = this.resolvePersona(options.personaId);
    const providerSettings = resolveProviderSettings(this.options.settings);
    const workspacePath = options.workspacePath?.trim()
      ? path.resolve(options.workspacePath.trim())
      : '';
    const hasWorkspace = Boolean(workspacePath);

    if (persona.provider === 'chatgpt-oauth' && !this.options.resolveModel) {
      await ensureSiwcAccessToken(this.options.siwc);
    }

    const model = this.options.resolveModel
      ? this.options.resolveModel(persona, providerSettings)
      : resolvePersonaModel(persona, providerSettings, this.options.siwc);

    const includeSkills = options.includeSkills !== false;
    const includeMcp = options.includeMcp === true;
    const includeMemories = options.includeMemories !== false;
    const includeProfileMemory = options.includeProfileMemory ?? includeMemories;

    const capabilities = resolvePersonalCapabilities({
      workspacePath,
      persona,
      repos: {
        skills: includeSkills ? this.options.skills : undefined,
        mcpServers: includeMcp ? this.options.mcpServers : undefined,
        plugins: this.options.plugins,
      },
      dataDir: this.options.dataDir,
    });

    const availableSkills = includeSkills ? capabilities.skills : [];
    const memories =
      includeMemories && this.options.memories
        ? this.options.memories.listForContext(workspacePath, 40)
        : [];

    const requestApproval = makeApprovalHandler(options.approvalPolicy);
    const allowedFilter = options.allowedTools
      ? new Set(options.allowedTools.map((t) => t.trim()).filter(Boolean))
      : undefined;
    const codexReady = Boolean(this.options.siwc?.isCodexReadySync('siwc:active'));
    const archiveAvailable = Boolean(this.options.profileMemory?.isArchiveAvailable());
    const profileEnabled = Boolean(this.options.profileMemory?.isEnabled());
    const signal = options.signal ?? new AbortController().signal;

    const tools: ToolSet = {};
    for (const definition of TOOL_REGISTRY.values()) {
      if (HEADLESS_FORBIDDEN_TOOLS.has(definition.name)) continue;
      if (!persona.enabledTools.includes(definition.name)) continue;
      if (allowedFilter && !allowedFilter.has(definition.name)) continue;
      if (CODEX_SUBSCRIPTION_TOOLS.has(definition.name) && !codexReady) continue;
      if (definition.scope === 'workspace' && !hasWorkspace) continue;
      if (definition.name === 'search_personal_archive') {
        if (!archiveAvailable) continue;
      } else if (definition.name === 'propose_profile_memory') {
        if (!profileEnabled) continue;
      } else if (definition.category === 'memory' && !this.options.memories) {
        continue;
      }
      if (definition.name === 'use_skill' && availableSkills.length === 0) continue;

      tools[definition.name] = tool({
        description: definition.description,
        inputSchema: definition.inputSchema,
        execute: async (input: unknown, execOptions?: { toolCallId?: string }) => {
          signal.throwIfAborted();
          return executeToolWithApproval(definition, input, {
            workspacePath,
            toolCallId: execOptions?.toolCallId,
            signal,
            memories: this.options.memories,
            profileMemory: this.options.profileMemory,
            siwc: this.options.siwc,
            availableSkills,
            requestApproval,
          });
        },
      });
    }

    if (includeMcp && this.options.mcpManager && capabilities.mcpServers.length > 0) {
      const { tools: mcpResolved } = await this.options.mcpManager.collectTools(
        capabilities.mcpServers,
        { workspacePath: workspacePath || undefined, signal },
      );
      for (const entry of mcpResolved) {
        const schemaObj = normalizeMcpInputSchema(entry.tool.inputSchema);
        const description = entry.tool.description?.trim()
          ? `[MCP:${entry.server.slug}] ${entry.tool.description.trim()}`
          : `MCP tool "${entry.tool.name}" from server "${entry.server.name}"`;
        tools[entry.exposedName] = tool({
          description,
          inputSchema: jsonSchema(schemaObj),
          execute: async (input: unknown) => {
            signal.throwIfAborted();
            const needsApproval =
              entry.server.approvalMode === 'always'
              || (entry.server.approvalMode === 'write_only'
                && entry.tool.readOnlyHint !== true);
            if (needsApproval) {
              const ok = await requestApproval(
                entry.exposedName,
                `Plugin requested MCP tool ${entry.server.name}.${entry.tool.name}`,
                typeof input === 'object' && input !== null
                  ? (input as Record<string, unknown>)
                  : { input },
              );
              if (!ok) {
                throw new Error(`Tool "${entry.exposedName}" was denied by plugin approval policy.`);
              }
            }
            const res = await this.options.mcpManager!.callTool(
              entry,
              typeof input === 'object' && input !== null
                ? (input as Record<string, unknown>)
                : {},
              { workspacePath: workspacePath || undefined, signal },
            );
            return res.isError ? `ERROR: ${res.text}` : res.text;
          },
        });
      }
    }

    if (options.extraTools) {
      for (const [toolName, extraDef] of Object.entries(options.extraTools)) {
        if (HEADLESS_FORBIDDEN_TOOLS.has(toolName)) continue;
        const rawSchema = extraDef.inputSchema;
        const isZod =
          typeof rawSchema === 'object'
          && rawSchema !== null
          && 'safeParse' in rawSchema
          && typeof (rawSchema as { safeParse?: unknown }).safeParse === 'function';
        const resolvedSchema = isZod
          ? (rawSchema as Parameters<typeof tool>[0]['inputSchema'])
          : jsonSchema(rawSchema as Parameters<typeof jsonSchema>[0]);
        tools[toolName] = tool({
          description: extraDef.description,
          inputSchema: resolvedSchema,
          execute: async (input: unknown) => {
            signal.throwIfAborted();
            return extraDef.execute(input, { signal });
          },
        });
      }
    }

    const profileCore =
      includeProfileMemory && this.options.profileMemory
        ? this.options.profileMemory.getCoreProfile().trim()
        : '';

    const instructionParts: string[] = [];
    if (persona.systemPrompt.trim()) instructionParts.push(persona.systemPrompt.trim());
    if (profileCore) instructionParts.push(profileCore);
    if (memories.length > 0) instructionParts.push(formatMemoriesBlock(memories));
    if (availableSkills.length > 0) instructionParts.push(formatSkillsBlock(availableSkills));
    if (options.systemPromptAppend?.trim()) instructionParts.push(options.systemPromptAppend.trim());
    const instructions = instructionParts.join('\n\n') || undefined;

    const existingHistory = fullSessionKey ? (this.sessions.get(fullSessionKey) ?? []) : [];

    let routedCapsuleIds: string[] = [];
    let routedMethod: CapsuleRouteResult['method'] = 'none';
    let routedLatencyMs = 0;
    let relevantMemoryBlock = '';
    if (includeProfileMemory && this.options.profileMemory) {
      const capsules = this.options.profileMemory.getCapsules();
      if (capsules.length > 0) {
        const recentContext = existingHistory
          .map(extractSessionMessage)
          .filter((m) => m.role !== 'system' && m.text.trim().length > 0)
          .slice(-4)
          .map((m) => `${m.role}: ${m.text.trim().slice(0, 240)}`);
        if (options.senderName?.trim()) {
          recentContext.push(`[发言人] ${options.senderName.trim()}`);
        }
        try {
          const routerFn = this.options.capsuleRouter ?? routeCapsules;
          const routed = await routerFn({
            prompt: options.prompt,
            recentContext,
            capsules,
            settings: this.options.settings,
            siwc: this.options.siwc,
            signal,
          });
          routedCapsuleIds = routed.capsules.map((c) => c.id);
          routedMethod = routed.method;
          routedLatencyMs = routed.latencyMs;
          relevantMemoryBlock = formatRelevantMemoryBlock(routed.capsules);
        } catch (err) {
          if (signal.aborted) throw err;
        }
      }
    }

    const storedUserMessage = buildUserMessage(options.prompt, options.senderName, options.images);
    const outgoingUserMessage = relevantMemoryBlock
      ? prependRelevantMemory(storedUserMessage, relevantMemoryBlock)
      : storedUserMessage;
    const messages: ModelMessage[] = [...existingHistory, outgoingUserMessage];

    const toolCalls: Array<{ toolCallId: string; toolName: string; isError: boolean }> = [];
    let usage: TokenUsage | undefined;
    let sawStepUsage = false;

    const result = await runPluginAgentLoop({
      model,
      instructions,
      messages,
      tools: Object.keys(tools).length > 0 ? tools : undefined,
      signal,
      maxSteps: options.maxSteps ?? persona.maxSteps ?? DEFAULT_PERSONAL_MAX_STEPS,
      timeoutMs: options.timeoutMs ?? DEFAULT_PLUGIN_AGENT_TIMEOUT_MS,
      streamText: this.options.streamText,
      generation: {
        ...(persona.reasoningEffort
          ? { reasoning: persona.reasoningEffort === 'ultra' ? 'max' : persona.reasoningEffort }
          : {}),
        ...(persona.temperature !== undefined && persona.provider !== 'chatgpt-oauth'
          ? { temperature: persona.temperature }
          : {}),
      },
      onEvent: (event) => {
        if (event.type === 'tool_end') {
          toolCalls.push({
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            isError: event.isError,
          });
        } else if (event.type === 'step_usage') {
          const normalized = normalizeAiSdkUsage(event.rawUsage, { includeContextUsed: false });
          if (normalized) {
            sawStepUsage = true;
            usage = usage ? addTokenUsage(usage, normalized) : normalized;
          }
        } else if (event.type === 'attempt_usage' && !sawStepUsage) {
          const normalized = normalizeAiSdkUsage(event.rawUsage, { includeContextUsed: false });
          if (normalized) {
            usage = usage ? addTokenUsage(usage, normalized) : normalized;
          }
        }
        options.onEvent?.(event);
      },
    });

    if (fullSessionKey && !signal.aborted && !result.aborted) {
      const maxTurns = Math.min(
        Math.max(1, options.maxHistoryTurns ?? DEFAULT_MAX_HISTORY_TURNS),
        MAX_HISTORY_TURNS_CAP,
      );
      const nextHistory: ModelMessage[] = [
        ...(this.sessions.get(fullSessionKey) ?? []),
        storedUserMessage,
        { role: 'assistant', content: result.text || '' },
      ];
      const maxMessages = maxTurns * 2;
      this.sessions.set(
        fullSessionKey,
        nextHistory.length > maxMessages ? nextHistory.slice(-maxMessages) : nextHistory,
      );
      this.sessionUpdatedAt.set(fullSessionKey, Date.now());
    }

    const memoryRouting =
      profileCore || routedMethod !== 'none' || routedCapsuleIds.length > 0
        ? {
            profileCoreInjected: Boolean(profileCore),
            method: routedMethod,
            capsuleIds: routedCapsuleIds,
            latencyMs: routedLatencyMs,
          }
        : undefined;

    return {
      text: result.text,
      completedSteps: result.completedSteps,
      aborted: result.aborted,
      ...(usage ? { usage } : {}),
      toolCalls,
      ...(memoryRouting ? { memoryRouting } : {}),
    };
  }
}
