import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  aggregatePerformanceStats,
  estimateApiEquivalentUsd,
  extractAgyLatestStepCacheFromAcpRecords,
  extractTaskPerformanceSamples,
  resolveRequestSpeed,
  summarizePerformanceFromSamples,
  type AgentContextAnalysis,
  type AgentKind,
  type AgentTokenStats,
  type ChatMessage,
  type ContextBreakdownItem,
  type ContextCacheBreakdown,
  type ContextCategoryKey,
  type CustomAgent,
  type McpServer,
  type PerformanceRequestSample,
  type Persona,
  type ProviderKind,
  type RoomContextAnalysis,
  type RoomSessionStats,
  type Task,
} from '@l2y/shared';
import { z } from 'zod';
import { DEFAULT_ACP_PROGRESS_PROMPT } from '../adapters/acp-client.js';
import { isAgyCompactPrompt, type AgyAcpAdapter } from '../adapters/agy-acp.js';
import {
  buildPersonalInstructionSections,
  MAX_HISTORY_MESSAGE_CHARS,
  MAX_PERSONAL_HISTORY_MESSAGES,
  MAX_PERSONAL_HISTORY_TOTAL_CHARS,
} from '../adapters/prompt-builder.js';
import type { Repositories } from '../db/repos.js';
import { McpManager, normalizeMcpInputSchema, type McpRuntimeSummary, type ResolvedMcpTool } from '../mcp/manager.js';
import type { SiwcAuthManager } from '../siwc/index.js';
import { parseSkillMarkdown, resolveAvailableSkills } from '../skills/loader.js';
import { TOOL_REGISTRY } from '../tools/registry.js';
import { readAgyConversationTelemetry, type AgyConversationTelemetry } from './agy-session-telemetry.js';
import type { ProfileMemoryService } from './profile-memory.js';

const MAX_JSONL_BYTES = 24 * 1024 * 1024;
const MAX_LOCAL_MD_BYTES = 512 * 1024;
const ENV_SCAN_TTL_MS = 30_000;
const CODEX_SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
const AGY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CJK_CHAR_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const CODEX_SUBSCRIPTION_TOOLS = new Set(['web_search', 'web_fetch', 'generate_image']);
export const AGY_AUTO_COMPACT_CONTEXT_WINDOW = 500_000;

const CATEGORY_ORDER: readonly ContextCategoryKey[] = [
  'messages',
  'system_prompt',
  'system_tools',
  'skills',
  'subagents',
  'plugins',
  'memories',
  'rules',
  'mcp_tools',
  'other',
];

export const CONTEXT_CATEGORY_LABELS: Record<ContextCategoryKey, string> = {
  messages: 'Messages',
  system_prompt: 'System prompt',
  system_tools: 'System tools',
  skills: 'Skills',
  subagents: 'Subagents',
  plugins: 'Plugins',
  memories: 'Memories',
  rules: 'Rules',
  mcp_tools: 'MCP Tools',
  other: 'Other',
};

export interface PersonalRuntimeContextSnapshot {
  taskId: string;
  model?: string;
  provider?: ProviderKind;
  usedTokens: number;
  contextWindow?: number;
  categories: ContextBreakdownItem[];
  cache?: ContextCacheBreakdown;
  messageCount: number;
  updatedAt: number;
}

export interface ContextAnalysisServiceOptions {
  repos: Repositories;
  mcpManager?: McpManager;
  dataDir?: string;
  profileMemory?: ProfileMemoryService;
  siwc?: SiwcAuthManager;
  agyAdapter?: Pick<AgyAcpAdapter, 'getCachedCapabilities'>;
  userHomeDir?: string;
  codexSessionsDir?: string;
  agyHomeDir?: string;
}

interface AgyEnvironmentEstimate {
  skillsTokens: number;
  skillsCount: number;
  rulesTokens: number;
  rulesCount: number;
  mcpTokens: number;
  mcpToolCount: number;
  pluginsTokens: number;
  pluginsCount: number;
}

/**
 * Estimates token count using separate densities for ASCII, CJK, and other multibyte characters.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let ascii = 0;
  let cjk = 0;
  let other = 0;

  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x7f) {
      ascii++;
    } else if (CJK_CHAR_RE.test(ch)) {
      cjk++;
    } else {
      other++;
    }
  }

  return Math.ceil(ascii / 3.8 + cjk * 0.65 + other);
}

/**
 * Estimates token cost of a tool declaration sent to the model.
 */
export function estimateToolSchemaTokens(
  name: string,
  description: string,
  schema: unknown,
): number {
  let parametersJson = '';
  if (schema && typeof schema === 'object') {
    const asAny = schema as { _zod?: unknown; safeParse?: unknown };
    if (asAny._zod !== undefined || typeof asAny.safeParse === 'function') {
      try {
        parametersJson = JSON.stringify(z.toJSONSchema(schema as z.ZodTypeAny, { unrepresentable: 'any' }));
      } catch {
        parametersJson = '';
      }
    } else {
      try {
        parametersJson = JSON.stringify(schema);
      } catch {
        parametersJson = '';
      }
    }
  }
  const combined = `{"name":${JSON.stringify(name)},"description":${JSON.stringify(description)},"parameters":${parametersJson || '{}'}}`;
  return estimateTokens(combined);
}

/**
 * Maps known model IDs and providers to their context window token capacity.
 */
export function resolveModelContextWindow(provider?: ProviderKind, model?: string): number | undefined {
  const m = model?.trim().toLowerCase() ?? '';
  if (m) {
    if (m.includes('gemini-1.5-pro')) return 2_097_152;
    if (m.includes('gemini-')) return 1_048_576;
    if (m.includes('gpt-6')) return m.includes('1m') ? 1_000_000 : 353_400;
    if (m.includes('gpt-5.4')) return 1_050_000;
    if (m.includes('gpt-5')) return 400_000;
    if (m.includes('gpt-4.1')) return 1_047_576;
    if (m.includes('gpt-4o')) return 128_000;
    if (/(?:^|[/:_-])o[134](?:$|[/:_-])/.test(m)) return 200_000;
    if (m.includes('claude-')) return m.includes('1m') ? 1_000_000 : 200_000;
    if (m.includes('deepseek-')) return 128_000;
    if (m.includes('qwen-long')) return 1_000_000;
    if (m.includes('qwen')) return 131_072;
  }

  switch (provider) {
    case 'google':
      return 1_048_576;
    case 'anthropic':
      return 200_000;
    case 'chatgpt-oauth':
      return 353_400;
    case 'openai':
      return 200_000;
    case 'openai-compatible':
      return 128_000;
    default:
      return undefined;
  }
}

/**
 * Caps Antigravity's effective context window at its 500k auto-compaction threshold
 * while preserving smaller model windows (e.g. 200k models).
 */
export function resolveAgyEffectiveContextWindow(reportedOrModelWindow?: number): number {
  if (reportedOrModelWindow && Number.isFinite(reportedOrModelWindow) && reportedOrModelWindow > 0) {
    return Math.min(Math.round(reportedOrModelWindow), AGY_AUTO_COMPACT_CONTEXT_WINDOW);
  }
  return AGY_AUTO_COMPACT_CONTEXT_WINDOW;
}

/**
 * Reconciles category token estimates so their sum matches `targetUsed` exactly when provided.
 */
export function reconcileBreakdownToTotal(
  items: readonly ContextBreakdownItem[],
  targetUsed?: number,
): ContextBreakdownItem[] {
  const merged = new Map<ContextCategoryKey, ContextBreakdownItem>();
  for (const item of items) {
    const tokens = Number.isFinite(item.tokens) && item.tokens > 0 ? Math.round(item.tokens) : 0;
    if (tokens === 0 && item.key !== 'messages' && item.key !== 'system_prompt') continue;
    const prev = merged.get(item.key);
    if (prev) {
      merged.set(item.key, {
        ...prev,
        tokens: prev.tokens + tokens,
        estimated: prev.estimated || item.estimated,
        detail: prev.detail ?? item.detail,
      });
    } else {
      merged.set(item.key, { ...item, tokens });
    }
  }

  const ordered = CATEGORY_ORDER
    .map((key) => merged.get(key))
    .filter((item): item is ContextBreakdownItem => item !== undefined);

  if (targetUsed === undefined || !Number.isFinite(targetUsed) || targetUsed <= 0) {
    return ordered.filter((item) => item.tokens > 0);
  }

  const target = Math.round(targetUsed);
  const nonZero = ordered.filter((item) => item.tokens > 0);
  if (nonZero.length === 0) {
    return [
      {
        key: 'other',
        label: CONTEXT_CATEGORY_LABELS.other,
        tokens: target,
        estimated: true,
      },
    ];
  }

  const sum = nonZero.reduce((acc, item) => acc + item.tokens, 0);
  if (sum === target) {
    return nonZero;
  }

  if (sum < target) {
    const diff = target - sum;
    const existingOther = merged.get('other');
    if (existingOther && existingOther.tokens > 0) {
      return nonZero.map((item) =>
        item.key === 'other'
          ? { ...item, tokens: item.tokens + diff, estimated: true }
          : item,
      );
    }
    return [
      ...nonZero,
      {
        key: 'other',
        label: CONTEXT_CATEGORY_LABELS.other,
        tokens: diff,
        estimated: true,
      },
    ];
  }

  // sum > target: scale proportionally and distribute integer rounding delta to largest items.
  const scaled = nonZero.map((item) => ({
    ...item,
    tokens: Math.floor((item.tokens * target) / sum),
  }));
  let remainder = target - scaled.reduce((acc, item) => acc + item.tokens, 0);
  if (remainder > 0) {
    const indices = scaled
      .map((item, idx) => ({ idx, orig: nonZero[idx].tokens }))
      .sort((a, b) => b.orig - a.orig);
    let cursor = 0;
    while (remainder > 0 && indices.length > 0) {
      scaled[indices[cursor % indices.length].idx].tokens += 1;
      remainder--;
      cursor++;
    }
  }
  return scaled.filter((item) => item.tokens > 0);
}

/**
 * Computes cached vs uncached input split percentages summing to 100.0%.
 */
export function buildCacheBreakdown(
  inputTokens?: number,
  cachedInputTokens?: number,
  cacheWriteTokens?: number,
): ContextCacheBreakdown | undefined {
  if (!inputTokens || !Number.isFinite(inputTokens) || inputTokens <= 0 || cachedInputTokens === undefined) {
    return undefined;
  }
  const totalInput = Math.round(inputTokens);
  const cached = Math.min(Math.max(0, Math.round(cachedInputTokens)), totalInput);
  const newInput = Math.max(0, totalInput - cached);
  const cachedPercent = Number(((cached / totalInput) * 100).toFixed(1));
  const newInputPercent = Number(Math.max(0, 100 - cachedPercent).toFixed(1));

  return {
    cachedTokens: cached,
    newInputTokens: newInput,
    ...(cacheWriteTokens !== undefined && Number.isFinite(cacheWriteTokens) && cacheWriteTokens >= 0
      ? { cacheWriteTokens: Math.round(cacheWriteTokens) }
      : {}),
    cachedPercent,
    newInputPercent,
  };
}

function isInsideDir(baseRealPath: string, candidateRealPath: string): boolean {
  const rel = path.relative(baseRealPath, candidateRealPath);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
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

function estimateBudgetedRoomMessagesTokens(messages: readonly ChatMessage[]): number {
  const visible = messages.filter(
    (msg) =>
      msg.senderType !== 'system'
      && (msg.content.trim().length > 0 || msg.artifactIds.length > 0),
  );
  const selectedNewestFirst: ChatMessage[] = [];
  let totalChars = 0;

  for (let i = visible.length - 1; i >= 0; i--) {
    if (selectedNewestFirst.length >= MAX_PERSONAL_HISTORY_MESSAGES) break;
    const msg = visible[i];
    const body = msg.content.trim() || `[Attachments: ${msg.artifactIds.length} file(s)]`;
    const clipped = body.length > MAX_HISTORY_MESSAGE_CHARS ? body.slice(0, MAX_HISTORY_MESSAGE_CHARS) : body;
    const weight = clipped.length + 64;
    if (selectedNewestFirst.length > 0 && totalChars + weight > MAX_PERSONAL_HISTORY_TOTAL_CHARS) {
      break;
    }
    selectedNewestFirst.push(msg);
    totalChars += weight;
  }

  let tokens = 0;
  for (const msg of selectedNewestFirst) {
    const body = msg.content.trim() || `[Attachments: ${msg.artifactIds.length} file(s)]`;
    const clipped = body.length > MAX_HISTORY_MESSAGE_CHARS ? body.slice(0, MAX_HISTORY_MESSAGE_CHARS) : body;
    if (msg.senderType === 'personal') {
      tokens += estimateTokens(clipped) + 8;
    } else {
      tokens += estimateTokens(`[Room history | ${msg.senderName || msg.senderType}]\n${clipped}`) + 8;
    }
    if (msg.reasoning?.trim()) {
      tokens += Math.min(400, Math.round(estimateTokens(msg.reasoning) * 0.2));
    }
  }
  return tokens;
}

function makeEmptyAgentAnalysis(agent: AgentKind, model?: string, note?: string): AgentContextAnalysis {
  return {
    agent,
    ...(model ? { model } : {}),
    hasData: false,
    isEstimate: false,
    source: 'none',
    usedTokens: 0,
    categories: [],
    ...(note ? { note } : {}),
  };
}

function finalizeUsageMetrics(
  usedTokens: number,
  contextWindow?: number,
): { freeTokens?: number; usedPercent?: number } {
  if (!contextWindow || contextWindow <= 0) {
    return {};
  }
  const freeTokens = Math.max(0, contextWindow - usedTokens);
  const usedPercent = Number(Math.min(100, Math.max(0, (usedTokens / contextWindow) * 100)).toFixed(1));
  return { freeTokens, usedPercent };
}

function countNonSystemMessages(messages: readonly ChatMessage[]): number {
  let count = 0;
  for (const msg of messages) {
    if (msg.senderType !== 'system') count++;
  }
  return count;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stringifyTextField(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

export class ContextAnalysisService {
  private readonly personalSnapshots = new Map<string, PersonalRuntimeContextSnapshot>();
  private readonly codexPathCache = new Map<string, string>();
  private readonly agyEnvCache = new Map<string, { at: number; value: AgyEnvironmentEstimate }>();

  constructor(private readonly options: ContextAnalysisServiceOptions) {}

  recordPersonalSnapshot(roomId: string, snapshot: PersonalRuntimeContextSnapshot): void {
    this.personalSnapshots.set(roomId, snapshot);
  }

  clearRoomSnapshot(roomId: string): void {
    this.personalSnapshots.delete(roomId);
  }

  private resolveHomeDir(): string {
    return this.options.userHomeDir || os.homedir();
  }

  private resolveCodexSessionsDir(): string {
    return this.options.codexSessionsDir || path.join(this.resolveHomeDir(), '.codex', 'sessions');
  }

  private resolveAgyHomeDir(): string {
    return this.options.agyHomeDir || path.join(this.resolveHomeDir(), '.gemini');
  }

  private resolvePersona(personaId?: string): Persona | undefined {
    const { personas, settings } = this.options.repos;
    const defaultId = settings.get('defaultPersonaId') ?? 'default-personal';
    return (
      (personaId ? personas.getById(personaId) : undefined)
      ?? personas.getById(defaultId)
      ?? personas.list()[0]
    );
  }

  private estimatePersonalStatic(params: {
    workspacePath: string;
    persona?: Persona;
    roomMessages: readonly ChatMessage[];
  }): {
    categories: ContextBreakdownItem[];
    usedTokens: number;
    contextWindow?: number;
    model?: string;
  } {
    const { workspacePath, persona, roomMessages } = params;
    const { repos, mcpManager, dataDir, siwc, profileMemory } = this.options;
    const hasWorkspace = Boolean(workspacePath.trim());
    const codexReady = Boolean(siwc?.isCodexReadySync('siwc:active'));
    const archiveAvailable = Boolean(profileMemory?.isArchiveAvailable());
    const profileEnabled = Boolean(profileMemory?.isEnabled());
    const profileCore = profileMemory?.getCoreProfile() ?? '';
    const contextMemories = repos.memories.listForContext(workspacePath, 20);
    const availableSkills = resolveAvailableSkills({
      repo: repos.skills,
      dataDir,
      workspacePath: workspacePath || undefined,
      allowlist: persona?.enabledSkills,
      enabledOnly: true,
    });
    const allEnabledAgents = repos.customAgents.list({ enabledOnly: true });
    const availableCustomAgents = filterCustomAgentsByAllowlist(
      allEnabledAgents,
      persona?.enabledAgentIds,
    );
    const allEnabledMcp = repos.mcpServers.list({ enabledOnly: true });
    const allowedMcp = filterServersByAllowlist(allEnabledMcp, persona?.enabledMcpServerIds);
    const cachedMcp = mcpManager
      ? mcpManager.getCachedTools(allowedMcp, workspacePath || undefined)
      : { tools: [] as ResolvedMcpTool[], summaries: [] as McpRuntimeSummary[] };

    const sections = buildPersonalInstructionSections(
      { task: { workspacePath }, persona },
      contextMemories,
      new Date(),
      {
        profileCore,
        skills: availableSkills,
        customAgents: availableCustomAgents,
        mcpSummaries: cachedMcp.summaries,
      },
    );

    const systemPromptTokens =
      estimateTokens(sections.basePrompt) + estimateTokens(sections.runtimeContext);

    let systemToolsTokens = 0;
    let systemToolsCount = 0;
    let delegateToolTokens = 0;
    for (const def of TOOL_REGISTRY.values()) {
      if (persona && !persona.enabledTools.includes(def.name)) continue;
      if (CODEX_SUBSCRIPTION_TOOLS.has(def.name) && !codexReady) continue;
      if (def.scope === 'workspace' && !hasWorkspace) continue;
      if (def.name === 'search_personal_archive' && !archiveAvailable) continue;
      if (def.name === 'propose_profile_memory' && !profileEnabled) continue;
      if (def.name === 'use_skill' && availableSkills.length === 0) continue;
      if (def.name === 'delegate_agent') {
        if (availableCustomAgents.length > 0) {
          delegateToolTokens += estimateToolSchemaTokens(def.name, def.description, def.inputSchema);
        }
        continue;
      }
      systemToolsTokens += estimateToolSchemaTokens(def.name, def.description, def.inputSchema);
      systemToolsCount++;
    }

    const skillsTokens = estimateTokens(sections.skillsCatalog) + estimateTokens(sections.activatedSkills);
    const subagentsTokens = estimateTokens(sections.customAgents) + delegateToolTokens;
    const l0MemoryTokens = estimateTokens(sections.profileCore);
    const memoriesTokens = estimateTokens(sections.memories) + l0MemoryTokens;
    const memoryDetailParts: string[] = [];
    if (l0MemoryTokens > 0) memoryDetailParts.push('L0 画像');
    if (contextMemories.length > 0 || memoryDetailParts.length === 0) {
      memoryDetailParts.push(`${contextMemories.length} 条记忆`);
    }

    let mcpTokens = estimateTokens(sections.mcpSummaries);
    for (const resolved of cachedMcp.tools) {
      const schemaObj = normalizeMcpInputSchema(resolved.tool.inputSchema);
      const desc = resolved.tool.description?.trim()
        ? `[MCP:${resolved.server.slug}] ${resolved.tool.description.trim()}`
        : `MCP tool "${resolved.tool.name}" from server "${resolved.server.name}"`;
      mcpTokens += estimateToolSchemaTokens(resolved.exposedName, desc, schemaObj);
    }
    if (cachedMcp.tools.length === 0 && allowedMcp.length > 0) {
      // Unconnected MCP servers still represent potential tool definitions when activated.
      mcpTokens += allowedMcp.length * 40;
    }

    const messagesTokens = estimateBudgetedRoomMessagesTokens(roomMessages);

    const rawItems: ContextBreakdownItem[] = [
      {
        key: 'messages',
        label: CONTEXT_CATEGORY_LABELS.messages,
        tokens: messagesTokens,
        estimated: true,
        detail: `${countNonSystemMessages(roomMessages)} 条消息`,
      },
      {
        key: 'system_prompt',
        label: CONTEXT_CATEGORY_LABELS.system_prompt,
        tokens: systemPromptTokens,
        estimated: true,
      },
      {
        key: 'system_tools',
        label: CONTEXT_CATEGORY_LABELS.system_tools,
        tokens: systemToolsTokens,
        estimated: true,
        detail: `${systemToolsCount} 个工具`,
      },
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
            detail: cachedMcp.tools.length > 0
              ? `${cachedMcp.tools.length} 个 MCP 工具`
              : `${allowedMcp.length} 个已启用 MCP 服务`,
          }]
        : []),
    ];

    const categories = rawItems.filter((item) => item.tokens > 0);
    const usedTokens = categories.reduce((sum, item) => sum + item.tokens, 0);
    const contextWindow = resolveModelContextWindow(persona?.provider, persona?.model);

    return {
      categories,
      usedTokens,
      contextWindow,
      model: persona?.model,
    };
  }

  previewDraftContext(options: { workspacePath?: string; personaId?: string }): AgentContextAnalysis {
    const workspacePath = options.workspacePath?.trim() ?? '';
    const persona = this.resolvePersona(options.personaId);
    const estimated = this.estimatePersonalStatic({
      workspacePath,
      persona,
      roomMessages: [],
    });
    const metrics = finalizeUsageMetrics(estimated.usedTokens, estimated.contextWindow);
    return {
      agent: 'personal',
      ...(estimated.model ? { model: estimated.model } : {}),
      hasData: estimated.usedTokens > 0,
      isEstimate: true,
      source: 'estimated',
      usedTokens: estimated.usedTokens,
      ...(estimated.contextWindow ? { contextWindow: estimated.contextWindow } : {}),
      ...metrics,
      categories: estimated.categories,
      note: '发送前基线估算',
    };
  }

  private analyzePersonal(
    roomId: string,
    workspacePath: string,
    persona: Persona | undefined,
    roomMessages: readonly ChatMessage[],
    latestTask: Task | undefined,
  ): AgentContextAnalysis {
    const snapshot = this.personalSnapshots.get(roomId);
    const taskActive =
      latestTask?.status === 'running'
      || latestTask?.status === 'queued'
      || latestTask?.status === 'waiting_approval';

    const hasNewerOtherMessage =
      latestTask !== undefined
      && roomMessages.some(
        (m) =>
          m.senderType !== 'system'
          && m.senderType !== 'personal'
          && m.createdAt > (latestTask.finishedAt ?? latestTask.startedAt),
      );

    if (
      snapshot
      && (!latestTask || snapshot.taskId === latestTask.id)
      && (taskActive || !hasNewerOtherMessage)
    ) {
      const windowSize = snapshot.contextWindow
        ?? resolveModelContextWindow(snapshot.provider ?? persona?.provider, snapshot.model ?? persona?.model);
      const metrics = finalizeUsageMetrics(snapshot.usedTokens, windowSize);
      return {
        agent: 'personal',
        ...(snapshot.model ?? persona?.model ? { model: snapshot.model ?? persona?.model } : {}),
        hasData: snapshot.usedTokens > 0,
        isEstimate: false,
        source: 'live_runtime',
        usedTokens: snapshot.usedTokens,
        ...(windowSize ? { contextWindow: windowSize } : {}),
        ...metrics,
        categories: snapshot.categories,
        ...(snapshot.cache ? { cache: snapshot.cache } : {}),
        updatedAt: snapshot.updatedAt,
        note: '运行时上下文快照，分类按当前消息与提示词结构估算',
      };
    }

    const estimated = this.estimatePersonalStatic({
      workspacePath,
      persona,
      roomMessages,
    });

    const recordedContextUsed = latestTask?.usage?.contextUsed;
    if (recordedContextUsed && recordedContextUsed > 0) {
      const reconciled = reconcileBreakdownToTotal(estimated.categories, recordedContextUsed);
      const metrics = finalizeUsageMetrics(recordedContextUsed, estimated.contextWindow);
      const singleTurnCache =
        latestTask.usage?.cachedInputTokens !== undefined
        && latestTask.usage.inputTokens > 0
        && latestTask.usage.inputTokens <= recordedContextUsed
          ? buildCacheBreakdown(
              latestTask.usage.inputTokens,
              latestTask.usage.cachedInputTokens,
              latestTask.usage.cacheWriteTokens,
            )
          : undefined;
      return {
        agent: 'personal',
        ...(estimated.model ? { model: estimated.model } : {}),
        hasData: true,
        isEstimate: false,
        source: 'estimated',
        usedTokens: recordedContextUsed,
        ...(estimated.contextWindow ? { contextWindow: estimated.contextWindow } : {}),
        ...metrics,
        categories: reconciled,
        ...(singleTurnCache ? { cache: singleTurnCache } : {}),
        updatedAt: latestTask.finishedAt ?? latestTask.startedAt,
        note: '总量来自最近一轮实测，分类占用按当前上下文结构估算',
      };
    }

    const metrics = finalizeUsageMetrics(estimated.usedTokens, estimated.contextWindow);
    return {
      agent: 'personal',
      ...(estimated.model ? { model: estimated.model } : {}),
      hasData: estimated.usedTokens > 0,
      isEstimate: true,
      source: 'estimated',
      usedTokens: estimated.usedTokens,
      ...(estimated.contextWindow ? { contextWindow: estimated.contextWindow } : {}),
      ...metrics,
      categories: estimated.categories,
      note: '发送前基线估算',
    };
  }

  private findCodexSessionFile(sessionId: string): string | null {
    if (!CODEX_SESSION_ID_RE.test(sessionId)) return null;
    const cached = this.codexPathCache.get(sessionId);
    if (cached) {
      if (fs.existsSync(cached)) return cached;
      this.codexPathCache.delete(sessionId);
    }

    const rootDir = this.resolveCodexSessionsDir();
    let rootReal: string;
    try {
      rootReal = fs.realpathSync(rootDir);
    } catch {
      return null;
    }

    const targetSuffix = `-${sessionId}.jsonl`;
    const stack: string[] = [rootReal];
    let visited = 0;

    while (stack.length > 0 && visited < 400) {
      const current = stack.pop()!;
      visited++;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => b.name.localeCompare(a.name));
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile() && entry.name.endsWith(targetSuffix)) {
          try {
            const real = fs.realpathSync(full);
            if (isInsideDir(rootReal, real)) {
              this.codexPathCache.set(sessionId, real);
              return real;
            }
          } catch {
            // Skip unreadable entry
          }
        }
      }
    }

    return null;
  }

  private analyzeCodexFromRollout(
    filePath: string,
    latestTask: Task | undefined,
  ): AgentContextAnalysis | null {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_JSONL_BYTES) {
      return null;
    }

    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      return null;
    }

    let model: string | undefined;
    let contextWindow: number | undefined;
    let usedTokens: number | undefined;
    let cache: ContextCacheBreakdown | undefined;

    let systemPromptTokens = 0;
    let systemToolsTokens = 0;
    let mcpToolsTokens = 0;
    let rulesTokens = 0;
    let skillsTokens = 0;
    let messagesTokens = 0;

    let systemToolCount = 0;
    let mcpToolCount = 0;

    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(obj)) continue;

      if (obj.type === 'session_meta' && isRecord(obj.payload)) {
        const baseInst = obj.payload.base_instructions;
        const baseText = stringifyTextField(baseInst);
        if (baseText) {
          systemPromptTokens += estimateTokens(baseText);
        }
      } else if (obj.type === 'turn_context' && isRecord(obj.payload)) {
        if (typeof obj.payload.model === 'string' && obj.payload.model.trim()) {
          model = obj.payload.model.trim();
        }
        const cw = obj.payload.model_context_window;
        if (typeof cw === 'number' && Number.isFinite(cw) && cw > 0) {
          contextWindow = Math.round(cw);
        }
      } else if (obj.type === 'response_item' && isRecord(obj.payload)) {
        const pt = obj.payload.type;
        if (pt === 'additional_tools') {
          const tools = Array.isArray(obj.payload.tools) ? obj.payload.tools : [];
          for (const toolItem of tools) {
            if (!isRecord(toolItem)) continue;
            const name = typeof toolItem.name === 'string' ? toolItem.name : '';
            const tokens = estimateTokens(JSON.stringify(toolItem));
            if (name.startsWith('mcp__')) {
              mcpToolsTokens += tokens;
              mcpToolCount++;
            } else {
              systemToolsTokens += tokens;
              systemToolCount++;
            }
          }
        } else if (pt === 'message') {
          const role = typeof obj.payload.role === 'string' ? obj.payload.role : '';
          const bodyText = stringifyTextField(obj.payload.content);
          const tok = estimateTokens(bodyText);
          if (role === 'developer' || role === 'system') {
            if (/(?:AGENTS\.md|CLAUDE\.md|# instructions|<INSTRUCTIONS>|project-doc)/i.test(bodyText)) {
              rulesTokens += tok;
            } else if (/(?:<skills>|Available skills|SKILL\.md|### Skills)/i.test(bodyText)) {
              skillsTokens += tok;
            } else {
              systemPromptTokens += tok;
            }
          } else {
            messagesTokens += tok;
          }
        } else if (
          pt === 'function_call'
          || pt === 'function_call_output'
          || pt === 'custom_tool_call'
          || pt === 'custom_tool_call_output'
          || pt === 'reasoning'
        ) {
          messagesTokens += estimateTokens(JSON.stringify(obj.payload));
        }
      } else if (obj.type === 'event_msg' && isRecord(obj.payload) && obj.payload.type === 'token_count') {
        const info = isRecord(obj.payload.info) ? obj.payload.info : undefined;
        if (!info) continue;
        if (typeof info.model_context_window === 'number' && Number.isFinite(info.model_context_window) && info.model_context_window > 0) {
          contextWindow = Math.round(info.model_context_window);
        }
        const lastUsage = isRecord(info.last_token_usage) ? info.last_token_usage : undefined;
        if (lastUsage) {
          const input = typeof lastUsage.input_tokens === 'number' ? Math.round(lastUsage.input_tokens) : 0;
          const output = typeof lastUsage.output_tokens === 'number' ? Math.round(lastUsage.output_tokens) : 0;
          const total = typeof lastUsage.total_tokens === 'number'
            ? Math.round(lastUsage.total_tokens)
            : input + output;
          if (total > 0) {
            usedTokens = total;
          }
          const cached = typeof lastUsage.cached_input_tokens === 'number'
            ? Math.round(lastUsage.cached_input_tokens)
            : undefined;
          const cacheWrite = typeof lastUsage.cache_write_input_tokens === 'number'
            ? Math.round(lastUsage.cache_write_input_tokens)
            : undefined;
          cache = buildCacheBreakdown(input, cached, cacheWrite);
        }
      }
    }

    const rawCategories: ContextBreakdownItem[] = [
      { key: 'messages', label: CONTEXT_CATEGORY_LABELS.messages, tokens: messagesTokens, estimated: true },
      { key: 'system_prompt', label: CONTEXT_CATEGORY_LABELS.system_prompt, tokens: systemPromptTokens, estimated: true },
      ...(systemToolsTokens > 0
        ? [{
            key: 'system_tools' as const,
            label: CONTEXT_CATEGORY_LABELS.system_tools,
            tokens: systemToolsTokens,
            estimated: true,
            detail: `${systemToolCount} 个工具`,
          }]
        : []),
      ...(skillsTokens > 0
        ? [{ key: 'skills' as const, label: CONTEXT_CATEGORY_LABELS.skills, tokens: skillsTokens, estimated: true }]
        : []),
      ...(rulesTokens > 0
        ? [{ key: 'rules' as const, label: CONTEXT_CATEGORY_LABELS.rules, tokens: rulesTokens, estimated: true }]
        : []),
      ...(mcpToolsTokens > 0
        ? [{
            key: 'mcp_tools' as const,
            label: CONTEXT_CATEGORY_LABELS.mcp_tools,
            tokens: mcpToolsTokens,
            estimated: true,
            detail: `${mcpToolCount} 个 MCP 工具`,
          }]
        : []),
    ];

    const effectiveWindow = contextWindow ?? resolveModelContextWindow('chatgpt-oauth', model);
    const effectiveUsed = usedTokens ?? rawCategories.reduce((sum, item) => sum + item.tokens, 0);
    if (effectiveUsed <= 0) return null;

    const categories = reconcileBreakdownToTotal(rawCategories, effectiveUsed);
    const metrics = finalizeUsageMetrics(effectiveUsed, effectiveWindow);

    return {
      agent: 'codex',
      ...(model ? { model } : {}),
      hasData: true,
      isEstimate: usedTokens === undefined,
      source: 'codex_session',
      usedTokens: effectiveUsed,
      ...(effectiveWindow ? { contextWindow: effectiveWindow } : {}),
      ...metrics,
      categories,
      ...(cache ? { cache } : {}),
      updatedAt: latestTask?.finishedAt ?? latestTask?.startedAt ?? Math.round(stat.mtimeMs),
      note: '来自 Codex 会话记录实测，分类占用按会话事件权重分配',
    };
  }

  private analyzeCodex(
    roomTasks: readonly Task[],
    roomMessages: readonly ChatMessage[],
    activeSessionId?: string,
  ): AgentContextAnalysis {
    const codexTasks = roomTasks.filter((t) => t.agent === 'codex');
    const latestTask = codexTasks[0];
    const sid = activeSessionId || latestTask?.externalSessionId;

    if (sid) {
      const filePath = this.findCodexSessionFile(sid);
      if (filePath) {
        const parsed = this.analyzeCodexFromRollout(filePath, latestTask);
        if (parsed) return parsed;
      }
    }

    if (!latestTask) {
      return makeEmptyAgentAnalysis('codex', 'Codex CLI', '当前会话尚未调用 @codex');
    }

    const fallbackUsed = latestTask.usage?.contextUsed
      ?? (latestTask.usage ? latestTask.usage.inputTokens + latestTask.usage.outputTokens : 0);
    if (fallbackUsed <= 0) {
      return makeEmptyAgentAnalysis('codex', 'Codex CLI', '等待 Codex 返回上下文用量统计');
    }

    const contextWindow = latestTask.usage?.contextSize ?? resolveModelContextWindow('chatgpt-oauth', 'gpt-6');
    const msgTokens = estimateBudgetedRoomMessagesTokens(roomMessages);
    const categories = reconcileBreakdownToTotal(
      [
        { key: 'messages', label: CONTEXT_CATEGORY_LABELS.messages, tokens: msgTokens || Math.round(fallbackUsed * 0.7), estimated: true },
        { key: 'system_prompt', label: CONTEXT_CATEGORY_LABELS.system_prompt, tokens: Math.round(fallbackUsed * 0.15), estimated: true },
        { key: 'system_tools', label: CONTEXT_CATEGORY_LABELS.system_tools, tokens: Math.round(fallbackUsed * 0.15), estimated: true },
      ],
      fallbackUsed,
    );
    const cache = buildCacheBreakdown(
      latestTask.usage?.inputTokens,
      latestTask.usage?.cachedInputTokens,
      latestTask.usage?.cacheWriteTokens,
    );
    const metrics = finalizeUsageMetrics(fallbackUsed, contextWindow);

    return {
      agent: 'codex',
      model: 'Codex CLI',
      hasData: true,
      isEstimate: true,
      source: 'estimated',
      usedTokens: fallbackUsed,
      ...(contextWindow ? { contextWindow } : {}),
      ...metrics,
      categories,
      ...(cache ? { cache } : {}),
      updatedAt: latestTask.finishedAt ?? latestTask.startedAt,
      note: '基于 Codex 任务用量估算，未找到本地 rollout 会话文件',
    };
  }

  private readMarkdownTokensIfExists(filePath: string, rootDir?: string): number {
    try {
      const real = fs.realpathSync(filePath);
      if (rootDir) {
        const realRoot = fs.realpathSync(rootDir);
        if (!isInsideDir(realRoot, real)) return 0;
      }
      const stat = fs.statSync(real);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_LOCAL_MD_BYTES) return 0;
      return estimateTokens(fs.readFileSync(real, 'utf8'));
    } catch {
      return 0;
    }
  }

  private scanAgySkillCatalogRoot(rootDir: string): { tokens: number; count: number } {
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(rootDir);
    } catch {
      return { tokens: 0, count: 0 };
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(realRoot, { withFileTypes: true });
    } catch {
      return { tokens: 0, count: 0 };
    }

    let tokens = 0;
    let count = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.')) continue;
      const skillMd = path.join(realRoot, entry.name, 'SKILL.md');
      try {
        const realMd = fs.realpathSync(skillMd);
        if (!isInsideDir(realRoot, realMd)) continue;
        const stat = fs.statSync(realMd);
        if (!stat.isFile() || stat.size === 0 || stat.size > MAX_LOCAL_MD_BYTES) continue;
        const raw = fs.readFileSync(realMd, 'utf8');
        const parsed = parseSkillMarkdown(raw, entry.name);
        const catalogLine = `- ${parsed.slug} (${realMd}): ${parsed.description}`;
        tokens += estimateTokens(catalogLine);
        count++;
      } catch {
        // Ignore broken skill entry
      }
      if (count >= 120) break;
    }
    return { tokens, count };
  }

  private getAgyEnvironmentEstimate(workspacePath: string): AgyEnvironmentEstimate {
    const cacheKey = workspacePath || '__no_ws__';
    const cached = this.agyEnvCache.get(cacheKey);
    if (cached && Date.now() - cached.at < ENV_SCAN_TTL_MS) {
      return cached.value;
    }

    const home = this.resolveHomeDir();
    const agyHome = this.resolveAgyHomeDir();

    // 1. Skills catalog
    const skillRoots = [
      ...(workspacePath ? [path.join(workspacePath, '.agents', 'skills')] : []),
      path.join(home, '.agents', 'skills'),
      path.join(agyHome, 'antigravity-cli', 'builtin', 'skills'),
    ];
    const pluginsDir = path.join(agyHome, 'config', 'plugins');
    let pluginsTokens = 0;
    let pluginsCount = 0;
    let rulesTokens = 0;
    let rulesCount = 0;

    try {
      if (fs.existsSync(pluginsDir)) {
        for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          const pDir = path.join(pluginsDir, entry.name);
          const pluginSkillsDir = path.join(pDir, 'skills');
          if (fs.existsSync(pluginSkillsDir)) {
            skillRoots.push(pluginSkillsDir);
          }
          const pluginRulesDir = path.join(pDir, 'rules');
          try {
            if (fs.existsSync(pluginRulesDir)) {
              for (const rEntry of fs.readdirSync(pluginRulesDir, { withFileTypes: true })) {
                if (rEntry.isFile() && rEntry.name.endsWith('.md')) {
                  const t = this.readMarkdownTokensIfExists(path.join(pluginRulesDir, rEntry.name), pluginRulesDir);
                  if (t > 0) {
                    rulesTokens += t;
                    rulesCount++;
                  }
                }
              }
            }
          } catch {
            // Ignore unreadable plugin rules
          }

          const pluginManifest = path.join(pDir, '.claude-plugin', 'plugin.json');
          const altManifest = path.join(pDir, 'plugin.json');
          const manifestPath = fs.existsSync(pluginManifest) ? pluginManifest : altManifest;
          if (fs.existsSync(manifestPath)) {
            try {
              const txt = fs.readFileSync(manifestPath, 'utf8');
              pluginsTokens += Math.max(40, estimateTokens(txt));
              pluginsCount++;
            } catch {
              pluginsTokens += 60;
              pluginsCount++;
            }
          } else {
            pluginsTokens += 60;
            pluginsCount++;
          }
        }
      }
    } catch {
      // Ignore plugins dir scan failure
    }

    let skillsTokens = 0;
    let skillsCount = 0;
    for (const root of skillRoots) {
      const res = this.scanAgySkillCatalogRoot(root);
      skillsTokens += res.tokens;
      skillsCount += res.count;
    }

    // 2. Rules files
    const ruleFiles = [
      path.join(agyHome, 'GEMINI.md'),
      ...(workspacePath
        ? [
            path.join(workspacePath, 'AGENTS.md'),
            path.join(workspacePath, 'CLAUDE.md'),
            path.join(workspacePath, '.gemini', 'GEMINI.md'),
          ]
        : []),
    ];
    for (const file of ruleFiles) {
      const t = this.readMarkdownTokensIfExists(file);
      if (t > 0) {
        rulesTokens += t;
        rulesCount++;
      }
    }

    // 3. MCP tool schemas stored in ~/.gemini/antigravity-cli/mcp
    const mcpRoot = path.join(agyHome, 'antigravity-cli', 'mcp');
    let mcpTokens = 0;
    let mcpToolCount = 0;
    try {
      if (fs.existsSync(mcpRoot)) {
        const realMcpRoot = fs.realpathSync(mcpRoot);
        for (const serverEntry of fs.readdirSync(realMcpRoot, { withFileTypes: true })) {
          if (!serverEntry.isDirectory()) continue;
          const serverDir = path.join(realMcpRoot, serverEntry.name);
          for (const fileEntry of fs.readdirSync(serverDir, { withFileTypes: true })) {
            if (!fileEntry.isFile() || !fileEntry.name.endsWith('.json')) continue;
            const full = path.join(serverDir, fileEntry.name);
            try {
              const realFile = fs.realpathSync(full);
              if (!isInsideDir(realMcpRoot, realFile)) continue;
              const stat = fs.statSync(realFile);
              if (!stat.isFile() || stat.size > MAX_LOCAL_MD_BYTES) continue;
              mcpTokens += estimateTokens(fs.readFileSync(realFile, 'utf8'));
              mcpToolCount++;
            } catch {
              // Ignore unreadable MCP tool schema
            }
          }
        }
      }
    } catch {
      // Ignore MCP dir scan failure
    }

    const value: AgyEnvironmentEstimate = {
      skillsTokens,
      skillsCount,
      rulesTokens,
      rulesCount,
      mcpTokens,
      mcpToolCount,
      pluginsTokens,
      pluginsCount,
    };
    this.agyEnvCache.set(cacheKey, { at: Date.now(), value });
    return value;
  }

  private readAgyTranscriptStats(
    externalSessionId?: string,
  ): { messagesTokens: number; model?: string; lastEntryIsCheckpoint: boolean } | null {
    if (!externalSessionId || !AGY_UUID_RE.test(externalSessionId)) return null;
    const brainRoot = path.join(this.resolveAgyHomeDir(), 'antigravity-cli', 'brain');
    const transcriptPath = path.join(brainRoot, externalSessionId, '.system_generated', 'logs', 'transcript.jsonl');
    try {
      const realBrain = fs.realpathSync(brainRoot);
      const realTranscript = fs.realpathSync(transcriptPath);
      if (!isInsideDir(realBrain, realTranscript)) return null;
      const stat = fs.statSync(realTranscript);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_JSONL_BYTES) return null;

      const raw = fs.readFileSync(realTranscript, 'utf8');
      let messagesTokens = 0;
      let model: string | undefined;
      let lastEntryIsCheckpoint = false;

      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        let obj: unknown;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(obj)) continue;
        if (typeof obj.model === 'string' && obj.model.trim()) {
          model = obj.model.trim();
        }
        const entryType = typeof obj.type === 'string' ? obj.type : '';
        if (entryType === 'CHECKPOINT') {
          // Antigravity truncates pre-compaction turns into a single CHECKPOINT summary.
          messagesTokens =
            typeof obj.output_tokens === 'number' && Number.isFinite(obj.output_tokens) && obj.output_tokens > 0
              ? Math.round(obj.output_tokens)
              : typeof obj.content === 'string' && obj.content
                ? estimateTokens(obj.content)
                : 0;
          lastEntryIsCheckpoint = true;
          continue;
        }
        if (
          entryType !== 'SYSTEM_MESSAGE'
          && (
            entryType === 'USER_INPUT'
            || entryType === 'PLANNER_RESPONSE'
            || entryType === 'GENERIC'
            || typeof obj.content === 'string'
            || typeof obj.thinking === 'string'
            || obj.tool_calls !== undefined
          )
        ) {
          lastEntryIsCheckpoint = false;
        }
        if (typeof obj.content === 'string' && obj.content) {
          messagesTokens += estimateTokens(obj.content);
        }
        if (typeof obj.thinking === 'string' && obj.thinking) {
          messagesTokens += estimateTokens(obj.thinking);
        }
        if (obj.tool_calls !== undefined) {
          messagesTokens += estimateTokens(stringifyTextField(obj.tool_calls));
        }
      }

      return { messagesTokens, model, lastEntryIsCheckpoint };
    } catch {
      return null;
    }
  }

  private analyzeAgy(
    roomTasks: readonly Task[],
    roomMessages: readonly ChatMessage[],
    workspacePath: string,
    activeSessionId?: string,
  ): AgentContextAnalysis {
    const agyTasks = roomTasks.filter((t) => t.agent === 'agy');
    const latestTask = agyTasks[0];
    const caps = this.options.agyAdapter?.getCachedCapabilities();
    const configuredModel =
      this.options.repos.settings.get('agyModel')
      || caps?.selectedModel
      || caps?.defaultModel;

    if (!latestTask) {
      return makeEmptyAgentAnalysis('agy', configuredModel, '当前会话尚未调用 @agy');
    }

    const isCompactTask = (t: Task) => isAgyCompactPrompt(t.prompt) && t.inputArtifactIds.length === 0;
    const latestIsCompact = isCompactTask(latestTask);
    const sid = activeSessionId || latestTask.externalSessionId;
    const transcript = this.readAgyTranscriptStats(sid);

    const latestDidCompact =
      latestIsCompact
      && latestTask.status === 'completed'
      && Boolean(
        latestTask.usage?.outputTokens
        || latestTask.usage?.totalTokens
        || transcript?.lastEntryIsCheckpoint,
      );

    const envEstimate = this.getAgyEnvironmentEstimate(workspacePath);
    const sysPromptAppendTokens = estimateTokens(DEFAULT_ACP_PROGRESS_PROMPT);
    const baseAgySystemPrompt = 2400 + sysPromptAppendTokens;
    const baseAgySystemTools = 5500;
    const subagentsTokens = 1600;

    const buildAgyRawCategories = (messagesTokens: number): ContextBreakdownItem[] => [
      {
        key: 'messages',
        label: CONTEXT_CATEGORY_LABELS.messages,
        tokens: messagesTokens,
        estimated: true,
      },
      {
        key: 'system_prompt',
        label: CONTEXT_CATEGORY_LABELS.system_prompt,
        tokens: baseAgySystemPrompt,
        estimated: true,
      },
      {
        key: 'system_tools',
        label: CONTEXT_CATEGORY_LABELS.system_tools,
        tokens: baseAgySystemTools,
        estimated: true,
      },
      ...(envEstimate.skillsTokens > 0
        ? [{
            key: 'skills' as const,
            label: CONTEXT_CATEGORY_LABELS.skills,
            tokens: envEstimate.skillsTokens,
            estimated: true,
            detail: `${envEstimate.skillsCount} 个技能`,
          }]
        : []),
      {
        key: 'subagents',
        label: CONTEXT_CATEGORY_LABELS.subagents,
        tokens: subagentsTokens,
        estimated: true,
      },
      ...(envEstimate.pluginsTokens > 0
        ? [{
            key: 'plugins' as const,
            label: CONTEXT_CATEGORY_LABELS.plugins,
            tokens: envEstimate.pluginsTokens,
            estimated: true,
            detail: `${envEstimate.pluginsCount} 个插件`,
          }]
        : []),
      ...(envEstimate.rulesTokens > 0
        ? [{
            key: 'rules' as const,
            label: CONTEXT_CATEGORY_LABELS.rules,
            tokens: envEstimate.rulesTokens,
            estimated: true,
            detail: `${envEstimate.rulesCount} 份规则`,
          }]
        : []),
      ...(envEstimate.mcpTokens > 0
        ? [{
            key: 'mcp_tools' as const,
            label: CONTEXT_CATEGORY_LABELS.mcp_tools,
            tokens: envEstimate.mcpTokens,
            estimated: true,
            detail: `${envEstimate.mcpToolCount} 个 MCP 工具`,
          }]
        : []),
    ];

    const resolveModelLabel = (modelName?: string) =>
      caps?.models.find((m) => m.value === modelName)?.name || modelName;

    if (latestDidCompact) {
      const acpUsageRecords = this.options.repos.acpMessages.listUsageUpdatesByTask(latestTask.id);
      const stepCache = extractAgyLatestStepCacheFromAcpRecords(acpUsageRecords);
      const modelName = transcript?.model || configuredModel;
      const resolvedModelLabel = resolveModelLabel(modelName);

      const usageOutput = latestTask.usage?.outputTokens;
      const usageReasoning = latestTask.usage?.reasoningTokens ?? 0;
      const summaryFromUsage =
        usageOutput && usageOutput > 0
          ? Math.max(1, usageOutput - Math.min(usageReasoning, usageOutput - 1))
          : undefined;
      const postCompactMessagesTokens =
        summaryFromUsage
        ?? (transcript?.lastEntryIsCheckpoint && transcript.messagesTokens > 0
          ? transcript.messagesTokens
          : 2000);

      const rawCategories = buildAgyRawCategories(postCompactMessagesTokens);
      const estimatedUsedTokens = rawCategories.reduce((sum, item) => sum + item.tokens, 0);
      const categories = reconcileBreakdownToTotal(rawCategories, estimatedUsedTokens);

      const reportedContextWindow =
        latestTask.usage?.contextSize
        ?? stepCache?.contextSize
        ?? agyTasks.find((t) => t.usage?.contextSize)?.usage?.contextSize;
      const rawWindow = reportedContextWindow ?? resolveModelContextWindow('google', modelName);
      const effectiveWindow = resolveAgyEffectiveContextWindow(rawWindow);
      const isAutoCompactCapped = rawWindow !== undefined && rawWindow > AGY_AUTO_COMPACT_CONTEXT_WINDOW;
      const metrics = finalizeUsageMetrics(estimatedUsedTokens, effectiveWindow);

      return {
        agent: 'agy',
        ...(resolvedModelLabel ? { model: resolvedModelLabel } : {}),
        hasData: true,
        isEstimate: true,
        source: 'estimated',
        usedTokens: estimatedUsedTokens,
        contextWindow: effectiveWindow,
        ...metrics,
        categories,
        updatedAt: latestTask.finishedAt ?? latestTask.startedAt,
        note: isAutoCompactCapped
          ? '上下文已压缩，当前为压缩后估算占用（500k 自动压缩上限），下一轮对话后将更新为 ACP 实测'
          : '上下文已压缩，当前为压缩后估算占用，下一轮对话后将更新为 ACP 实测',
      };
    }

    const telemetryTask = latestIsCompact ? agyTasks.find((t) => !isCompactTask(t)) : latestTask;
    if (!telemetryTask) {
      return makeEmptyAgentAnalysis('agy', configuredModel, '当前会话尚未调用 @agy');
    }

    const telemetrySid = activeSessionId || telemetryTask.externalSessionId;
    const telemetryTranscript =
      telemetrySid === sid ? transcript : this.readAgyTranscriptStats(telemetrySid);
    const acpUsageRecords = this.options.repos.acpMessages.listUsageUpdatesByTask(telemetryTask.id);
    const stepCache = extractAgyLatestStepCacheFromAcpRecords(acpUsageRecords);

    const usedTokens = telemetryTask.usage?.contextUsed ?? stepCache?.contextUsed ?? 0;
    const reportedContextWindow = telemetryTask.usage?.contextSize ?? stepCache?.contextSize;

    if (usedTokens <= 0) {
      return makeEmptyAgentAnalysis('agy', configuredModel, '等待 Antigravity 返回上下文窗口数据');
    }

    const modelName = telemetryTranscript?.model || configuredModel;
    const resolvedModelLabel = resolveModelLabel(modelName);

    const messagesTokens =
      telemetryTranscript && telemetryTranscript.messagesTokens > 0
        ? telemetryTranscript.messagesTokens
        : Math.max(estimateBudgetedRoomMessagesTokens(roomMessages), Math.round(usedTokens * 0.25));

    const rawCategories = buildAgyRawCategories(messagesTokens);
    const categories = reconcileBreakdownToTotal(rawCategories, usedTokens);
    const cache = stepCache
      ? buildCacheBreakdown(
          stepCache.inputTokens,
          stepCache.cachedInputTokens,
          stepCache.cacheWriteTokens,
        )
      : buildCacheBreakdown(
          telemetryTask.usage?.inputTokens,
          telemetryTask.usage?.cachedInputTokens,
          telemetryTask.usage?.cacheWriteTokens,
        );
    const rawWindow = reportedContextWindow ?? resolveModelContextWindow('google', modelName);
    const effectiveWindow = resolveAgyEffectiveContextWindow(rawWindow);
    const isAutoCompactCapped = rawWindow !== undefined && rawWindow > AGY_AUTO_COMPACT_CONTEXT_WINDOW;
    const metrics = finalizeUsageMetrics(usedTokens, effectiveWindow);

    return {
      agent: 'agy',
      ...(resolvedModelLabel ? { model: resolvedModelLabel } : {}),
      hasData: true,
      isEstimate: false,
      source: 'acp_telemetry',
      usedTokens,
      contextWindow: effectiveWindow,
      ...metrics,
      categories,
      ...(cache ? { cache } : {}),
      updatedAt: telemetryTask.finishedAt ?? telemetryTask.startedAt,
      note: isAutoCompactCapped
        ? '总量与缓存来自 ACP 实测（500k 自动压缩上限），分类占用按本地记录与环境配置估算'
        : '总量与缓存来自 ACP 实测，分类占用按本地记录与环境配置估算',
    };
  }

  private readCodexRolloutTelemetry(
    sessionId: string,
  ): { model?: string; stepCount: number } | null {
    const filePath = this.findCodexSessionFile(sessionId);
    if (!filePath) return null;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_JSONL_BYTES) {
        return null;
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      let model: string | undefined;
      let stepCount = 0;
      let prevTotalSignature = '';

      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        let obj: unknown;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(obj)) continue;

        if (obj.type === 'turn_context' && isRecord(obj.payload)) {
          if (typeof obj.payload.model === 'string' && obj.payload.model.trim()) {
            model = obj.payload.model.trim();
          }
        } else if (obj.type === 'event_msg' && isRecord(obj.payload) && obj.payload.type === 'token_count') {
          const info = isRecord(obj.payload.info) ? obj.payload.info : undefined;
          if (!info) continue;
          const totalUsage = isRecord(info.total_token_usage) ? info.total_token_usage : undefined;
          const lastUsage = isRecord(info.last_token_usage) ? info.last_token_usage : undefined;
          if (!lastUsage) continue;

          const lastIn = typeof lastUsage.input_tokens === 'number' ? Math.round(lastUsage.input_tokens) : 0;
          const lastOut = typeof lastUsage.output_tokens === 'number' ? Math.round(lastUsage.output_tokens) : 0;
          if (lastIn <= 0 && lastOut <= 0) continue;

          if (totalUsage) {
            const sig = [
              totalUsage.input_tokens ?? 0,
              totalUsage.cached_input_tokens ?? 0,
              totalUsage.output_tokens ?? 0,
              totalUsage.total_tokens ?? 0,
            ].join(':');
            if (sig === prevTotalSignature) continue;
            prevTotalSignature = sig;
          }
          stepCount += 1;
        }
      }

      if (!model && stepCount === 0) return null;
      return { model, stepCount };
    } catch {
      return null;
    }
  }

  /**
   * Computes room token & performance statistics, enriching `@agy` from Antigravity's
   * local SQLite DB (`conversations/<sid>.db`) and `@codex` from rollout logs when present,
   * while falling back cleanly to persisted `tasks.telemetry_json`.
   */
  getEnrichedRoomStats(roomId: string): RoomSessionStats {
    const room = this.options.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }

    const base = this.options.repos.tasks.getRoomSessionStats(room.id, room.workspacePath);
    const allTasks = this.options.repos.tasks.listAllByRoom(room.id);
    const agyHome = this.resolveAgyHomeDir();

    const byAgentTasks: Record<AgentKind, Task[]> = {
      personal: [],
      codex: [],
      agy: [],
    };
    for (const task of allTasks) {
      byAgentTasks[task.agent].push(task);
    }

    // 1. @personal (native TaskTelemetryTracker)
    const basePersonal = base.byAgent.find((entry) => entry.agent === 'personal')!;
    const personalExtracted = extractTaskPerformanceSamples(byAgentTasks.personal);
    const personalPerf = aggregatePerformanceStats(byAgentTasks.personal);
    const enrichedPersonal: AgentTokenStats = {
      ...basePersonal,
      performance: personalPerf,
    };

    // 2. @codex (task telemetry + rollout model/step enrichment)
    const baseCodex = base.byAgent.find((entry) => entry.agent === 'codex')!;
    const codexRolloutBySid = new Map<string, { model?: string; stepCount: number }>();
    let latestCodexRolloutModel: string | undefined;
    for (const task of byAgentTasks.codex) {
      const sid = task.externalSessionId?.trim();
      if (!sid || codexRolloutBySid.has(sid)) continue;
      const rollout = this.readCodexRolloutTelemetry(sid);
      if (rollout) {
        codexRolloutBySid.set(sid, rollout);
        if (rollout.model) latestCodexRolloutModel = rollout.model;
      }
    }

    const codexTasksForExtract: Task[] = [];
    const extraCodexSamples: PerformanceRequestSample[] = [];
    for (const task of byAgentTasks.codex) {
      const sid = task.externalSessionId?.trim();
      const rolloutModel = sid ? codexRolloutBySid.get(sid)?.model : undefined;
      const fallbackModel = rolloutModel || latestCodexRolloutModel;
      if (task.telemetry) {
        codexTasksForExtract.push(
          fallbackModel && !task.telemetry.model
            ? { ...task, telemetry: { ...task.telemetry, model: fallbackModel } }
            : task,
        );
      } else if (task.usage && fallbackModel) {
        const cached = Math.max(0, task.usage.cachedInputTokens ?? 0);
        const cacheWrite = Math.max(0, task.usage.cacheWriteTokens ?? 0);
        const uncached = Math.max(0, task.usage.inputTokens - cached - cacheWrite);
        extraCodexSamples.push({
          timestampMs: task.startedAt,
          turnKey: task.id,
          model: fallbackModel,
          provider: 'openai',
          uncachedInputTokens: uncached,
          cacheReadTokens: cached,
          cacheWriteTokens: cacheWrite,
          outputTokens: Math.max(0, task.usage.outputTokens),
          thinkingTokens: task.usage.reasoningTokens,
        });
      } else {
        codexTasksForExtract.push(task);
      }
    }

    const codexExtracted = extractTaskPerformanceSamples(codexTasksForExtract);
    const codexSamples = [...codexExtracted.samples, ...extraCodexSamples].sort(
      (a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0),
    );
    const codexTurnCount = byAgentTasks.codex.length;
    let totalCodexRolloutSteps = 0;
    for (const rollout of codexRolloutBySid.values()) {
      totalCodexRolloutSteps += rollout.stepCount;
    }
    const codexStepCount = Math.max(codexExtracted.stepCount, totalCodexRolloutSteps);
    const codexPerf = summarizePerformanceFromSamples({
      ...codexExtracted,
      samples: codexSamples,
      turnCount: codexTurnCount,
      stepCount: codexStepCount,
      latestModel: codexExtracted.latestModel ?? latestCodexRolloutModel,
      telemetrySource: totalCodexRolloutSteps > 0 ? 'codex_rollout' : 'task_telemetry',
    });
    const enrichedCodex: AgentTokenStats = {
      ...baseCodex,
      performance: codexPerf,
    };

    // 3. @agy (ground-truth Antigravity local SQLite DB + task telemetry fallback)
    const baseAgy = base.byAgent.find((entry) => entry.agent === 'agy')!;
    const agyDbBySid = new Map<string, AgyConversationTelemetry>();
    const agySidsInOrder: string[] = [];
    for (const task of byAgentTasks.agy) {
      const sid = task.externalSessionId?.trim();
      if (!sid || !AGY_UUID_RE.test(sid) || agyDbBySid.has(sid)) continue;
      const parsed = readAgyConversationTelemetry(agyHome, sid);
      if (parsed && (parsed.samples.length > 0 || parsed.stepCount > 0)) {
        agyDbBySid.set(sid, parsed);
        agySidsInOrder.push(sid);
      }
    }

    let agySamples: PerformanceRequestSample[];
    let agyTurnCount: number;
    let agyStepCount: number;
    let agyMeasuredTaskCount: number;
    let agyModelTimeMs: number;
    let agyToolTimeMs: number;
    let agyLegacyIn = 0;
    let agyLegacyCached = 0;
    let agyLegacyWrite = 0;
    let agyHasLegacyCache = false;
    let agyLatestModel: string | undefined;
    let enrichedAgy: AgentTokenStats;

    if (agyDbBySid.size > 0) {
      const uncoveredTasks = byAgentTasks.agy.filter((t) => {
        const sid = t.externalSessionId?.trim();
        return !sid || !agyDbBySid.has(sid);
      });
      const uncoveredExtracted = extractTaskPerformanceSamples(uncoveredTasks);

      let coveredTurns = 0;
      let coveredSteps = 0;
      let coveredModelMs = 0;
      let coveredToolMs = 0;
      let coveredInput = 0;
      let coveredCached = 0;
      let coveredOutput = 0;
      let coveredReasoning = 0;
      let coveredTotal = 0;
      let coveredRecordedTasks = 0;
      const coveredSamples: PerformanceRequestSample[] = [];

      for (const sid of agySidsInOrder) {
        const db = agyDbBySid.get(sid)!;
        const sidTasks = byAgentTasks.agy.filter((t) => t.externalSessionId?.trim() === sid);
        const sidTurns = db.turnCount > 0 ? db.turnCount : sidTasks.length;
        coveredTurns += sidTurns;
        coveredSteps += db.stepCount;
        coveredModelMs += db.modelTimeMs;
        coveredToolMs += db.toolTimeMs;
        if (db.latestModel) agyLatestModel = db.latestModel;
        coveredSamples.push(...db.samples);

        if (db.totalTokens > 0) {
          coveredInput += db.inputTokens;
          coveredCached += db.cachedInputTokens;
          coveredOutput += db.outputTokens;
          coveredReasoning += db.reasoningTokens;
          coveredTotal += db.totalTokens;
          coveredRecordedTasks += sidTurns;
        } else {
          for (const t of sidTasks) {
            if (!t.usage) continue;
            coveredRecordedTasks += 1;
            coveredInput += t.usage.inputTokens;
            coveredCached += t.usage.cachedInputTokens ?? 0;
            coveredOutput += t.usage.outputTokens;
            coveredReasoning += t.usage.reasoningTokens ?? 0;
            coveredTotal += t.usage.totalTokens;
          }
        }
      }

      let uncoveredInput = 0;
      let uncoveredCached = 0;
      let uncoveredWrite = 0;
      let uncoveredOutput = 0;
      let uncoveredReasoning = 0;
      let uncoveredTotal = 0;
      let uncoveredRecordedTasks = 0;
      for (const t of uncoveredTasks) {
        if (!t.usage) continue;
        uncoveredRecordedTasks += 1;
        uncoveredInput += t.usage.inputTokens;
        uncoveredCached += t.usage.cachedInputTokens ?? 0;
        uncoveredWrite += t.usage.cacheWriteTokens ?? 0;
        uncoveredOutput += t.usage.outputTokens;
        uncoveredReasoning += t.usage.reasoningTokens ?? 0;
        uncoveredTotal += t.usage.totalTokens;
      }

      agySamples = [...uncoveredExtracted.samples, ...coveredSamples].sort(
        (a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0),
      );
      agyTurnCount = coveredTurns + uncoveredTasks.length;
      agyStepCount = coveredSteps + uncoveredExtracted.stepCount;
      agyMeasuredTaskCount = coveredTurns + uncoveredExtracted.measuredTaskCount;
      agyModelTimeMs = coveredModelMs + uncoveredExtracted.modelTimeMs;
      agyToolTimeMs = coveredToolMs + uncoveredExtracted.toolTimeMs;
      agyLegacyIn = uncoveredExtracted.legacyInputTokens;
      agyLegacyCached = uncoveredExtracted.legacyCachedInputTokens;
      agyLegacyWrite = uncoveredExtracted.legacyCacheWriteTokens;
      agyHasLegacyCache = uncoveredExtracted.hasLegacyCache;
      agyLatestModel = agyLatestModel ?? uncoveredExtracted.latestModel;

      const agyPerf = summarizePerformanceFromSamples({
        samples: agySamples,
        turnCount: agyTurnCount,
        stepCount: agyStepCount,
        measuredTaskCount: agyMeasuredTaskCount,
        modelTimeMs: agyModelTimeMs,
        toolTimeMs: agyToolTimeMs,
        legacyInputTokens: agyLegacyIn,
        legacyCachedInputTokens: agyLegacyCached,
        legacyCacheWriteTokens: agyLegacyWrite,
        hasLegacyCache: agyHasLegacyCache,
        latestModel: agyLatestModel,
        telemetrySource: uncoveredTasks.length > 0 ? 'mixed' : 'agy_db',
      });

      enrichedAgy = {
        ...baseAgy,
        taskCount: agyTurnCount,
        recordedTaskCount: coveredRecordedTasks + uncoveredRecordedTasks,
        inputTokens: coveredInput + uncoveredInput,
        outputTokens: coveredOutput + uncoveredOutput,
        totalTokens: coveredTotal + uncoveredTotal,
        cachedInputTokens: coveredCached + uncoveredCached,
        cacheWriteTokens: uncoveredWrite,
        reasoningTokens: coveredReasoning + uncoveredReasoning,
        performance: agyPerf,
      };
    } else {
      const agyExtracted = extractTaskPerformanceSamples(byAgentTasks.agy);
      agySamples = agyExtracted.samples;
      agyTurnCount = agyExtracted.turnCount;
      agyStepCount = agyExtracted.stepCount;
      agyMeasuredTaskCount = agyExtracted.measuredTaskCount;
      agyModelTimeMs = agyExtracted.modelTimeMs;
      agyToolTimeMs = agyExtracted.toolTimeMs;
      agyLegacyIn = agyExtracted.legacyInputTokens;
      agyLegacyCached = agyExtracted.legacyCachedInputTokens;
      agyLegacyWrite = agyExtracted.legacyCacheWriteTokens;
      agyHasLegacyCache = agyExtracted.hasLegacyCache;
      agyLatestModel = agyExtracted.latestModel;
      enrichedAgy = {
        ...baseAgy,
        performance: aggregatePerformanceStats(byAgentTasks.agy),
      };
    }

    const enrichedByAgent: AgentTokenStats[] = [enrichedPersonal, enrichedCodex, enrichedAgy];

    const allSamples = [...personalExtracted.samples, ...codexSamples, ...agySamples].sort(
      (a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0),
    );
    const totalSources = new Set<string>();
    if (personalPerf.measuredTaskCount > 0 && personalPerf.telemetrySource) {
      totalSources.add(personalPerf.telemetrySource);
    }
    if ((codexPerf.measuredTaskCount > 0 || codexPerf.stepCount > 0) && codexPerf.telemetrySource) {
      totalSources.add(codexPerf.telemetrySource);
    }
    if (
      (enrichedAgy.performance?.measuredTaskCount ?? 0) > 0
      && enrichedAgy.performance?.telemetrySource
    ) {
      totalSources.add(enrichedAgy.performance.telemetrySource);
    }
    const combinedSource: 'agy_db' | 'codex_rollout' | 'task_telemetry' | 'mixed' =
      totalSources.size === 1
        ? (Array.from(totalSources)[0] as 'agy_db' | 'codex_rollout' | 'task_telemetry' | 'mixed')
        : totalSources.size > 1
          ? 'mixed'
          : 'task_telemetry';

    const latestSampleModel = [...allSamples].reverse().find((s) => s.model)?.model;
    const totalsPerformance = summarizePerformanceFromSamples({
      samples: allSamples,
      turnCount: personalExtracted.turnCount + codexTurnCount + agyTurnCount,
      stepCount: personalExtracted.stepCount + codexStepCount + agyStepCount,
      measuredTaskCount:
        personalExtracted.measuredTaskCount + codexExtracted.measuredTaskCount + agyMeasuredTaskCount,
      modelTimeMs: personalExtracted.modelTimeMs + codexExtracted.modelTimeMs + agyModelTimeMs,
      toolTimeMs: personalExtracted.toolTimeMs + codexExtracted.toolTimeMs + agyToolTimeMs,
      legacyInputTokens:
        personalExtracted.legacyInputTokens + codexExtracted.legacyInputTokens + agyLegacyIn,
      legacyCachedInputTokens:
        personalExtracted.legacyCachedInputTokens + codexExtracted.legacyCachedInputTokens + agyLegacyCached,
      legacyCacheWriteTokens:
        personalExtracted.legacyCacheWriteTokens + codexExtracted.legacyCacheWriteTokens + agyLegacyWrite,
      hasLegacyCache:
        personalExtracted.hasLegacyCache || codexExtracted.hasLegacyCache || agyHasLegacyCache,
      latestModel:
        latestSampleModel
        ?? agyLatestModel
        ?? codexExtracted.latestModel
        ?? latestCodexRolloutModel
        ?? personalExtracted.latestModel,
      telemetrySource: combinedSource,
    });

    const totals = {
      taskCount: enrichedByAgent.reduce((sum, entry) => sum + entry.taskCount, 0),
      recordedTaskCount: enrichedByAgent.reduce((sum, entry) => sum + entry.recordedTaskCount, 0),
      inputTokens: enrichedByAgent.reduce((sum, entry) => sum + entry.inputTokens, 0),
      outputTokens: enrichedByAgent.reduce((sum, entry) => sum + entry.outputTokens, 0),
      totalTokens: enrichedByAgent.reduce((sum, entry) => sum + entry.totalTokens, 0),
      cachedInputTokens: enrichedByAgent.reduce((sum, entry) => sum + entry.cachedInputTokens, 0),
      cacheWriteTokens: enrichedByAgent.reduce((sum, entry) => sum + entry.cacheWriteTokens, 0),
      reasoningTokens: enrichedByAgent.reduce((sum, entry) => sum + entry.reasoningTokens, 0),
      performance: totalsPerformance,
    };

    const recentTasks = base.recentTasks.map((item) => {
      const sid = item.externalSessionId?.trim();
      let resolvedModel = item.model;
      let provider: string | undefined;
      if (item.agent === 'agy' && sid) {
        resolvedModel = resolvedModel ?? agyDbBySid.get(sid)?.latestModel;
        provider = 'google';
      } else if (item.agent === 'codex') {
        resolvedModel =
          resolvedModel
          ?? (sid ? codexRolloutBySid.get(sid)?.model : undefined)
          ?? latestCodexRolloutModel;
        provider = 'openai';
      }

      let normalizedTelemetry = item.telemetry;
      if (item.agent === 'codex' && item.telemetry) {
        const { firstTokenMs: _droppedFt, ...restTel } = item.telemetry;
        const normalizedSteps = item.telemetry.steps?.map((st) => {
          const {
            firstTokenMs: _stFt,
            firstTokenAt: _stAt,
            streamingMs: _stSm,
            ...restSt
          } = st;
          const stSpeed = resolveRequestSpeed({
            outputTokens: st.outputTokens,
            durationMs: st.modelTimeMs,
          });
          return {
            ...restSt,
            decodeTimeMs: st.modelTimeMs,
            ...(stSpeed.wholeTps !== undefined
              ? {
                  speedTokPerSec: stSpeed.wholeTps,
                  wholeSpeedTokPerSec: stSpeed.wholeTps,
                  tpsMode: 'whole' as const,
                }
              : {}),
          };
        });

        const stepSpeeds = (normalizedSteps ?? [])
          .map((st) => st.speedTokPerSec)
          .filter((v): v is number => v !== undefined && Number.isFinite(v) && v > 0);
        const totalOut =
          item.usage?.outputTokens
          ?? normalizedSteps?.reduce((sum, st) => sum + st.outputTokens, 0)
          ?? 0;
        const wholeResolved = resolveRequestSpeed({
          outputTokens: totalOut,
          durationMs: item.telemetry.modelTimeMs,
        });
        const latestWhole = stepSpeeds.at(-1) ?? wholeResolved.wholeTps;
        const peakWhole = stepSpeeds.length > 0 ? Math.max(...stepSpeeds) : wholeResolved.wholeTps;

        normalizedTelemetry = {
          ...restTel,
          ...(resolvedModel && !restTel.model ? { model: resolvedModel } : {}),
          decodeTimeMs: item.telemetry.modelTimeMs,
          ...(peakWhole !== undefined ? { peakSpeedTokPerSec: peakWhole } : {}),
          ...(latestWhole !== undefined ? { latestSpeedTokPerSec: latestWhole } : {}),
          ...(normalizedSteps ? { steps: normalizedSteps } : {}),
        };
      }

      const estimatedCostUsd =
        item.estimatedCostUsd
        ?? (resolvedModel
          ? estimateApiEquivalentUsd(item.usage, resolvedModel, provider)
          : undefined);

      return {
        ...item,
        ...(normalizedTelemetry ? { telemetry: normalizedTelemetry } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
      };
    });

    return {
      ...base,
      totals,
      byAgent: enrichedByAgent,
      recentTasks,
    };
  }

  analyzeRoomContext(roomId: string): RoomContextAnalysis {
    const room = this.options.repos.rooms.getById(roomId);
    if (!room) {
      throw new Error(`Room not found: ${roomId}`);
    }

    const persona = this.resolvePersona(room.defaultPersonaId);
    const roomMessages = this.options.repos.messages.listByRoom(roomId, 200);
    const roomTasks = this.options.repos.tasks.listByRoom(roomId, 100);
    const stats = this.options.repos.tasks.getRoomSessionStats(roomId, room.workspacePath);
    const latestPersonalTask = roomTasks.find((t) => t.agent === 'personal');

    return {
      roomId,
      generatedAt: Date.now(),
      agents: {
        personal: this.analyzePersonal(
          roomId,
          room.workspacePath,
          persona,
          roomMessages,
          latestPersonalTask,
        ),
        codex: this.analyzeCodex(
          roomTasks,
          roomMessages,
          stats.externalSessions.codex?.sessionId,
        ),
        agy: this.analyzeAgy(
          roomTasks,
          roomMessages,
          room.workspacePath,
          stats.externalSessions.agy?.sessionId,
        ),
      },
    };
  }
}
