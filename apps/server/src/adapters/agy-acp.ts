import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AgentHealth,
  AgyCapabilities,
  AgyTierInfo,
  AgyUsageSnapshot,
  ApprovalRequest,
  Room,
  TeamworkSessionKeepAlive,
  TokenUsage,
  UpdateAgyConfigInput,
} from '@l2y/shared';
import { isDefaultRoomTitle, type AcpMessageRepo, type RoomRepo, type SettingsRepo } from '../db/repos.js';
import {
  AcpClient,
  ensureAgyBtwCommand,
  mergeAcpConfigOptions,
  type AcpOptions,
  type AcpProbeResult,
  probeAcpModels,
} from './acp-client.js';
import { withAcpSetupRetry } from './acp-client/retry.js';
import type { AcpSessionPool } from './acp-session-pool.js';
import { AgyUsageService } from './agy-usage.js';
import {
  buildAgentPrompt,
  buildNativeSideQuestionPrompt,
  buildSideQuestionPrompt,
  stripLeadingAgentMention,
} from './prompt-builder.js';
import { captureChanges } from './process.js';
import type {
  AdapterRunContext,
  AdapterSideQuestionContext,
  AdapterSteerInput,
  AdapterSteerResult,
  AgentAdapter,
} from './types.js';

const execFileAsync = promisify(execFile);

// Native AGY commands that must be sent bare (without context wrappers) to trigger ACP's fast native handler.
const AGY_BARE_SLASH_COMMANDS = new Set(['usage', 'compact']);

export function isAgyCompactPrompt(rawPrompt: string): boolean {
  const normalized = stripLeadingAgentMention(rawPrompt, 'agy');
  return /^\/compact(?:\s|$)/i.test(normalized);
}

function formatAgyCompactReply(sessionId?: string, usage?: TokenUsage): string {
  const beforeTokens = usage && usage.inputTokens > 0 ? usage.inputTokens : undefined;
  const summaryTokens =
    usage && usage.outputTokens > 0
      ? Math.max(1, usage.outputTokens - Math.min(usage.reasoningTokens ?? 0, usage.outputTokens - 1))
      : undefined;

  if (beforeTokens && summaryTokens) {
    const beforeLabel = beforeTokens.toLocaleString('en-US');
    const summaryLabel = summaryTokens.toLocaleString('en-US');
    return sessionId
      ? `已完成 Antigravity 会话上下文压缩（压缩前输入 ${beforeLabel} tokens → 摘要约 ${summaryLabel} tokens，会话 \`${sessionId}\`）。`
      : `已完成 Antigravity 会话上下文压缩（压缩前输入 ${beforeLabel} tokens → 摘要约 ${summaryLabel} tokens）。`;
  }
  if (sessionId) {
    return `已完成 Antigravity 会话上下文压缩（会话 \`${sessionId}\`）。`;
  }
  return '已完成 Antigravity 会话上下文压缩。';
}

export interface AgyAcpAdapterOptions extends AcpOptions {
  settings?: SettingsRepo;
  acpMessages?: Pick<AcpMessageRepo, 'append'>;
  usageService?: AgyUsageService;
  sessionPool?: AcpSessionPool;
  onSessionBound?: (roomId: string, sessionId: string) => void;
  onSessionTitleUpdated?: (roomId: string, title: string, context?: { taskPrompt?: string }) => void;
  onBackgroundApproval?: (
    req: Omit<ApprovalRequest, 'id' | 'status' | 'createdAt' | 'resolvedAt'>,
  ) => Promise<boolean>;
}

function normalizeTitleForCompare(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function applyAgySessionTitleUpdate(params: {
  rooms: Pick<RoomRepo, 'getById' | 'getTitleSource' | 'update'>;
  roomId: string;
  rawTitle: string;
  taskPrompt?: string;
  onRoomUpdated?: (room: Room) => void;
}): Room | undefined {
  const title = params.rawTitle.replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!title || isDefaultRoomTitle(title)) return undefined;

  const room = params.rooms.getById(params.roomId);
  if (!room) return undefined;
  const source = params.rooms.getTitleSource(params.roomId);
  if (source !== 'default' && source !== 'first_message') return undefined;

  const normalizedIncoming = normalizeTitleForCompare(title);
  const normalizedExisting = normalizeTitleForCompare(room.title);
  const strippedPrompt = params.taskPrompt
    ? normalizeTitleForCompare(stripLeadingAgentMention(params.taskPrompt, 'agy'))
    : '';
  const isPromptEcho =
    Boolean(strippedPrompt)
    && (normalizedIncoming === strippedPrompt || strippedPrompt.startsWith(normalizedIncoming));

  if (normalizedIncoming === normalizedExisting) {
    return undefined;
  }

  const nextSource = isPromptEcho ? 'first_message' : 'ai';
  if (source === 'first_message' && nextSource === 'first_message') {
    return undefined;
  }

  const updated = params.rooms.update(params.roomId, { title }, { titleSource: nextSource });
  if (updated) {
    params.onRoomUpdated?.(updated);
  }
  return updated;
}

interface ActiveTurn {
  client?: AcpClient;
  controller: AbortController;
  artifacts: AdapterRunContext['artifacts'];
}

interface CachedProbe extends AcpProbeResult {
  recovered?: { selected: string; value: string };
}

export class AgyAcpAdapter implements AgentAdapter {
  readonly kind = 'agy' as const;
  private readonly clients = new Map<string, ActiveTurn>();
  private readonly cachedProbes = new Map<string, CachedProbe>();
  private readonly inFlightProbes = new Map<string, Promise<AcpProbeResult>>();
  private readonly usageService: AgyUsageService;
  private lastProbeCwd?: string;
  private lastKnownTier?: AgyTierInfo;

  constructor(private readonly options: AgyAcpAdapterOptions = {}) {
    this.usageService = options.usageService ?? new AgyUsageService();
  }

  async healthCheck(): Promise<AgentHealth> {
    try {
      const { stdout: versionOut } = await execFileAsync('agy', ['--version'], { timeout: 5000 });
      await execFileAsync('agy', ['acp', '--help'], { timeout: 5000 });
      const version = versionOut.trim() || 'unknown';
      return {
        kind: this.kind,
        ok: true,
        version,
        detail: 'agy CLI & `agy acp` stdio server ready',
      };
    } catch (error) {
      return {
        kind: this.kind,
        ok: false,
        detail: error instanceof Error ? error.message : 'agy acp unavailable',
      };
    }
  }

  private resolveProbeCwd(cwd?: string): string {
    const trimmed = cwd?.trim();
    if (trimmed) {
      const resolved = path.resolve(trimmed);
      if (fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
        return resolved;
      }
    }
    return process.cwd();
  }

  private readSelectedConfig() {
    const selectedModel = this.options.settings?.get('agyModel') || this.options.model || undefined;
    const selectedThoughtLevel =
      this.options.settings?.get('agyThoughtLevel') || this.options.thoughtLevel || undefined;
    return { selectedModel, selectedThoughtLevel };
  }

  private getCachedProbe(cwd?: string): CachedProbe | undefined {
    if (cwd?.trim()) {
      return this.cachedProbes.get(this.resolveProbeCwd(cwd));
    }
    return this.lastProbeCwd ? this.cachedProbes.get(this.lastProbeCwd) : undefined;
  }

  getCachedCapabilities(cwd?: string): AgyCapabilities | undefined {
    const { selectedModel, selectedThoughtLevel } = this.readSelectedConfig();
    const cached = this.getCachedProbe(cwd);
    if (!cached) return undefined;
    const tier = cached.tier ?? this.lastKnownTier;
    return {
      available: true,
      defaultModel: cached.defaultModel,
      defaultThoughtLevel: cached.defaultThoughtLevel,
      selectedModel,
      selectedThoughtLevel,
      ...(tier ? { tier } : {}),
      models: cached.models,
      commands: ensureAgyBtwCommand(cached.commands),
    };
  }

  resolveActiveModel(workspacePath?: string): { model?: string; provider?: string } | undefined {
    const { selectedModel } = this.readSelectedConfig();
    const cached = this.getCachedProbe(workspacePath);
    const value = this.resolveModelId(selectedModel, cached) || cached?.defaultModel;
    if (!value) return undefined;
    const friendly = cached?.models.find((m) => m.value === value)?.name || value;
    return { model: friendly, provider: 'google' };
  }

  private resolveModelId(selected: string | undefined, cached?: CachedProbe): string | undefined {
    return cached?.recovered && cached.recovered.selected === selected ? cached.recovered.value : selected;
  }

  private retryConfig(cwd: string, selected: string | undefined, signal: AbortSignal) {
    const cached = this.cachedProbes.get(cwd);
    return {
      signal,
      model: this.resolveModelId(selected, cached),
      previousModels: cached?.models ?? [],
      refresh: () => this.probe(cwd, true, signal),
      onModelRecovered: (models: AcpProbeResult['models'], value: string) => {
        // Only reuse a verified ID for the exact catalog that supplied it.
        const current = this.cachedProbes.get(cwd);
        if (selected && selected !== value && current?.models === models) {
          current.recovered = { selected, value };
        }
      },
    };
  }

  private probe(targetCwd: string, refresh = false, signal?: AbortSignal): Promise<AcpProbeResult> {
    if (!refresh) {
      const cached = this.cachedProbes.get(targetCwd);
      if (cached) return Promise.resolve(cached);
      const pending = this.inFlightProbes.get(targetCwd);
      if (pending) return pending;
    } else {
      this.cachedProbes.delete(targetCwd);
    }

    const pending = probeAcpModels(targetCwd, this.options, signal).then((result) => {
      if (result.tier) {
        this.lastKnownTier = result.tier;
      }
      const tier = result.tier ?? this.lastKnownTier;
      const normalized = {
        ...result,
        ...(tier ? { tier } : {}),
        commands: ensureAgyBtwCommand(result.commands),
      };
      // A slow probe must never overwrite a newer forced refresh.
      if (this.inFlightProbes.get(targetCwd) === pending && !signal?.aborted) {
        this.cachedProbes.set(targetCwd, normalized);
        this.lastProbeCwd = targetCwd;
      }
      return normalized;
    }).finally(() => {
      if (this.inFlightProbes.get(targetCwd) === pending) this.inFlightProbes.delete(targetCwd);
    });
    this.inFlightProbes.set(targetCwd, pending);
    return pending;
  }

  async getCapabilities(options: { cwd?: string; refresh?: boolean } = {}): Promise<AgyCapabilities> {
    const { selectedModel, selectedThoughtLevel } = this.readSelectedConfig();
    const targetCwd = this.resolveProbeCwd(options.cwd);

    try {
      const probe = await this.probe(targetCwd, options.refresh);
      const tier = probe.tier ?? this.lastKnownTier;

      return {
        available: true,
        defaultModel: probe.defaultModel,
        defaultThoughtLevel: probe.defaultThoughtLevel,
        selectedModel,
        selectedThoughtLevel,
        ...(tier ? { tier } : {}),
        models: probe.models,
        commands: ensureAgyBtwCommand(probe.commands),
      };
    } catch (error) {
      return {
        available: false,
        selectedModel,
        selectedThoughtLevel,
        models: [],
        commands: ensureAgyBtwCommand([]),
        error: error instanceof Error ? error.message : 'Failed to query ACP models',
      };
    }
  }

  async updateConfig(input: UpdateAgyConfigInput, cwd?: string): Promise<AgyCapabilities> {
    const updates: Record<string, string | undefined> = {};
    if (input.model !== undefined) updates.agyModel = input.model;
    if (input.thoughtLevel !== undefined) updates.agyThoughtLevel = input.thoughtLevel;

    const cachedProbe = this.getCachedProbe(cwd);
    if (input.model !== undefined && input.thoughtLevel === undefined && cachedProbe) {
      const nextModel = cachedProbe.models.find((m) => m.value === input.model);
      const currentThought = this.options.settings?.get('agyThoughtLevel');
      if (
        nextModel &&
        currentThought &&
        !nextModel.thoughtLevels.some((t) => t.value === currentThought)
      ) {
        updates.agyThoughtLevel = '';
      }
    }

    if (Object.keys(updates).length > 0) {
      this.options.settings?.setMany(updates);
    }

    return this.getCapabilities({ cwd });
  }

  getUsage(options: { refresh?: boolean } = {}): Promise<AgyUsageSnapshot> {
    return this.usageService.read(options);
  }

  getRoomSessionStatus(roomId: string): TeamworkSessionKeepAlive {
    return this.options.sessionPool?.getRoomStatus(roomId) ?? { state: 'none', aliveSubagentCount: 0 };
  }

  async closeRoomSession(roomId: string): Promise<void> {
    await this.options.sessionPool?.closeRoom(roomId);
  }

  async closeAll(): Promise<void> {
    await this.options.sessionPool?.closeAll();
  }

  private buildAgyPrompt(
    rawPrompt: string,
    inputArtifacts: AdapterRunContext['inputArtifacts'],
    artifacts: AdapterRunContext['artifacts'],
    options?: Parameters<typeof buildAgentPrompt>[3],
  ): string {
    const normalizedPrompt = stripLeadingAgentMention(rawPrompt, 'agy');
    const bareMatch = /^\/([a-z0-9][a-z0-9_.:-]*)(?:\s+([\s\S]*))?$/i.exec(normalizedPrompt);
    if (
      bareMatch
      && AGY_BARE_SLASH_COMMANDS.has(bareMatch[1].toLowerCase())
      && inputArtifacts.length === 0
    ) {
      return normalizedPrompt;
    }
    return buildAgentPrompt(normalizedPrompt, inputArtifacts, artifacts, {
      ...options,
      preserveLeadingSlash: true,
    });
  }

  async run(ctx: AdapterRunContext): Promise<void> {
    const { task } = ctx;
    const controller = new AbortController();
    const signal = AbortSignal.any([ctx.signal, controller.signal]);
    if (signal.aborted) return;

    const isCompact = isAgyCompactPrompt(task.prompt) && ctx.inputArtifacts.length === 0;
    if (isCompact && !task.externalSessionId) {
      const noSessionReply = '当前会话还没有已绑定的 Antigravity 会话，暂无需压缩上下文。';
      ctx.emit({ type: 'text_delta', delta: noSessionReply });
      ctx.emit({ type: 'completed', finalText: noSessionReply });
      return;
    }

    const targetCwd = this.resolveProbeCwd(task.workspacePath);
    const prompt = this.buildAgyPrompt(task.prompt, ctx.inputArtifacts, ctx.artifacts, {
      currentAgent: task.agent,
      roomHistory: ctx.history,
      historyOverflowRefs: ctx.historyOverflowRefs,
      collaboration: ctx.collaboration,
      handoff: ctx.handoff,
    });

    let latestCompactUsage: TokenUsage | undefined;
    let firstCompactContextUsed: number | undefined;
    let sawPostCompactStep = false;
    let boundSessionId = task.externalSessionId;
    let sessionBound = false;
    const runCtx: AdapterRunContext = {
      ...ctx,
      signal,
      emit: (event) => {
        if (event.type === 'session_bound') {
          if (sessionBound && boundSessionId === event.externalSessionId) return;
          sessionBound = true;
          boundSessionId = event.externalSessionId;
          this.options.onSessionBound?.(task.roomId, event.externalSessionId);
          ctx.emit(event);
          return;
        }
        if (isCompact && event.type === 'usage_updated') {
          const used = event.usage.contextUsed;
          if (!sawPostCompactStep) {
            if (firstCompactContextUsed === undefined && used !== undefined && used > 0) {
              firstCompactContextUsed = used;
            } else if (
              firstCompactContextUsed !== undefined
              && used !== undefined
              && used > 0
              && used < firstCompactContextUsed * 0.7
            ) {
              sawPostCompactStep = true;
            }
          }
          if (!sawPostCompactStep) {
            latestCompactUsage = event.usage;
            // Compaction telemetry reports pre-compaction input + summary output as `used`,
            // not the post-compaction window occupancy. Strip `contextUsed` so the meter
            // does not falsely lock at 100%.
            const { contextUsed: _discarded, ...strippedUsage } = event.usage;
            ctx.emit({ ...event, usage: strippedUsage });
            return;
          }
        }
        ctx.emit(event);
      },
    };

    const { selectedModel, selectedThoughtLevel } = this.readSelectedConfig();
    const clientOptions: AcpOptions = {
      ...this.options,
      getConfig: undefined,
      thoughtLevel: selectedThoughtLevel,
      onAvailableCommands: (commands) => {
        const normalized = ensureAgyBtwCommand(commands);
        const existing = this.cachedProbes.get(targetCwd);
        if (existing) {
          this.cachedProbes.set(targetCwd, { ...existing, commands: normalized });
        }
        this.options.onAvailableCommands?.(normalized);
      },
      onConfigOptions: (configOptions) => {
        const existing = this.cachedProbes.get(targetCwd);
        if (existing) {
          this.cachedProbes.set(targetCwd, mergeAcpConfigOptions(existing, configOptions));
        }
        this.options.onConfigOptions?.(configOptions);
      },
      onSessionInfo: (info) => {
        this.options.onSessionTitleUpdated?.(task.roomId, info.title, { taskPrompt: task.prompt });
        this.options.onSessionInfo?.(info);
      },
      onTier: (tier) => {
        this.lastKnownTier = tier;
        const existing = this.cachedProbes.get(targetCwd);
        if (existing) {
          this.cachedProbes.set(targetCwd, { ...existing, tier });
        }
        this.options.onTier?.(tier);
      },
      onRawMessage: (message, meta) => {
        this.options.acpMessages?.append({
          roomId: ctx.task.roomId,
          taskId: ctx.task.id,
          externalSessionId: meta.sessionId || boundSessionId,
          direction: 'in',
          method: meta.method,
          sessionUpdate: meta.sessionUpdate,
          payload: message,
        });
        this.options.onRawMessage?.(message, meta);
      },
    };

    const pool = this.options.sessionPool;
    const entry: ActiveTurn = { controller, artifacts: ctx.artifacts };
    this.clients.set(task.id, entry);
    let finalText: string | undefined;
    try {
      finalText = await withAcpSetupRetry({
        ...this.retryConfig(targetCwd, selectedModel, signal),
        report: (detail) => {
          if (!signal.aborted) ctx.emit({ type: 'status', status: 'running', detail });
          ctx.reportRetry?.(detail);
        },
        createClient: (model) => {
          const options = { ...clientOptions, model };
          const currentCtx = { ...runCtx, task: { ...task, externalSessionId: boundSessionId } };
          const reused = pool?.acquire(task.roomId, targetCwd, boundSessionId);
          if (reused) reused.rebindTurn(currentCtx, options);
          const client = reused ?? new AcpClient(currentCtx, options);
          entry.client = client;
          if (!reused) pool?.register(task.roomId, targetCwd, client, task.id);
          return client;
        },
        run: (client) => client.run(prompt, {
          requireExistingSession: isCompact || sessionBound,
          keepAlive: Boolean(pool),
        }),
        discard: (client) => {
          entry.client = undefined;
          pool?.remove(task.roomId, targetCwd, client);
        },
      });
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      this.clients.delete(task.id);
      const { client } = entry;
      if (pool && client) {
        if (!signal.aborted && !client.isClosed()) {
          const lastSessionId = client.getSessionId() || boundSessionId || task.externalSessionId;
          await pool.releaseAfterTurn(
            task.roomId,
            targetCwd,
            client,
            task.id,
            (bgSignal) => ({
              task: {
                ...task,
                externalSessionId: lastSessionId,
                status: 'running',
              },
              emit: () => {},
              requestApproval: async (req) => {
                if (bgSignal.aborted) return false;
                if (!this.options.onBackgroundApproval) return false;
                return this.options.onBackgroundApproval(req);
              },
              signal: bgSignal,
            }),
            {
              ...clientOptions,
              onRawMessage: (message, meta) => {
                this.options.acpMessages?.append({
                  roomId: task.roomId,
                  taskId: task.id,
                  externalSessionId: meta.sessionId || lastSessionId,
                  direction: 'in',
                  method: meta.method,
                  sessionUpdate: meta.sessionUpdate,
                  payload: message,
                });
                pool.touch(task.roomId);
                this.options.onRawMessage?.(message, meta);
              },
            },
          );
        } else {
          pool.remove(task.roomId, targetCwd, client);
        }
      }
      if (!signal.aborted) {
        this.usageService.invalidateCache();
      }
      await captureChanges(ctx);
    }
    if (!signal.aborted && finalText !== undefined) {
      if (isCompact && finalText.trim().length === 0) {
        const compactReply = formatAgyCompactReply(boundSessionId, latestCompactUsage);
        ctx.emit({ type: 'text_delta', delta: compactReply });
        ctx.emit({ type: 'completed', finalText: compactReply });
      } else {
        ctx.emit({ type: 'completed', finalText });
      }
    }
  }

  async steer(taskId: string, input: AdapterSteerInput): Promise<AdapterSteerResult> {
    const entry = this.clients.get(taskId);
    if (!entry?.client) {
      return { steered: false, reason: 'No active ACP task to steer.' };
    }
    const promptText = this.buildAgyPrompt(input.prompt, input.inputArtifacts, entry.artifacts);
    return entry.client.steer(promptText);
  }

  async askSideQuestion(ctx: AdapterSideQuestionContext): Promise<string> {
    if (ctx.signal.aborted) {
      throw new Error('ACP side question cancelled');
    }
    const targetCwd = this.resolveProbeCwd(ctx.workspacePath);
    let streamedAnswer = '';
    let hadToolSinceLastText = false;
    const activeTools = new Map<string, string>();

    const formatSideToolLabel = (toolName: string, input: unknown): string => {
      const obj = input && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};
      const rawTarget = [obj.Path, obj.path, obj.TargetFile, obj.file_path, obj.query, obj.pattern]
        .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
      if (rawTarget) {
        const shortTarget = rawTarget.trim().split(/[\\/]/).pop() || rawTarget.trim();
        return `${toolName}: ${shortTarget.slice(0, 40)}`;
      }
      return toolName;
    };

    const { selectedModel, selectedThoughtLevel } = this.readSelectedConfig();
    const createClient = (model?: string) => new AcpClient(
      {
        task: {
          id: `btw-${crypto.randomUUID()}`,
          roomId: ctx.roomId,
          agent: 'agy',
          workspacePath: targetCwd,
          prompt: ctx.question,
          inputArtifactIds: [],
          status: 'running',
          round: 0,
          outputArtifactIds: [],
          startedAt: Date.now(),
        },
        emit: (event) => {
          if (event.type === 'reasoning_delta') {
            ctx.onReasoningDelta?.(event.delta);
          } else if (event.type === 'tool_start') {
            const label = formatSideToolLabel(event.toolName, event.input);
            activeTools.set(event.toolCallId || event.toolName, label);
            if (streamedAnswer.trim().length > 0) {
              hadToolSinceLastText = true;
            }
            ctx.onToolActivity?.(label);
          } else if (event.type === 'tool_end') {
            activeTools.delete(event.toolCallId || event.toolName);
            const remaining = [...activeTools.values()].at(-1);
            ctx.onToolActivity?.(remaining);
          } else if (event.type === 'text_delta') {
            let chunk = event.delta;
            if ((event.newSegment || hadToolSinceLastText) && streamedAnswer.trim().length > 0) {
              if (!streamedAnswer.endsWith('\n\n') && !chunk.startsWith('\n')) {
                chunk = streamedAnswer.endsWith('\n') ? `\n${chunk}` : `\n\n${chunk}`;
              }
            }
            hadToolSinceLastText = false;
            streamedAnswer += chunk;
            ctx.onDelta(chunk);
          }
        },
        // Side questions must never mutate workspace or prompt for tool approvals.
        requestApproval: async () => false,
        signal: ctx.signal,
      },
      {
        ...this.options,
        getConfig: undefined,
        model,
        thoughtLevel: selectedThoughtLevel,
      },
    );
    try {
      const rawReply = await withAcpSetupRetry({
        ...this.retryConfig(targetCwd, selectedModel, ctx.signal),
        report: (detail) => ctx.onToolActivity?.(detail),
        createClient,
        run: (client) => client.runSideQuestion({
          cwd: targetCwd,
          externalSessionId: ctx.externalSessionId,
          nativePrompt: buildNativeSideQuestionPrompt(
            ctx.question,
            ctx.liveDraftText,
            ctx.priorTurns,
          ),
          fallbackPrompt: buildSideQuestionPrompt(
            ctx.question,
            ctx.history,
            ctx.liveDraftText,
            ctx.priorTurns,
          ),
        }),
      });
      return streamedAnswer || rawReply;
    } finally {
      ctx.onToolActivity?.(undefined);
    }
  }

  async cancel(taskId: string): Promise<void> {
    const entry = this.clients.get(taskId);
    entry?.controller.abort();
    await entry?.client?.cancel();
  }
}
