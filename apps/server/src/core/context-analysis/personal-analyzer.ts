import type {
  AgentContextAnalysis,
  ChatMessage,
  ContextBreakdownItem,
  Persona,
  Task,
} from '@l2y/shared';
import { buildPersonalInstructionSections } from '../../adapters/prompt-builder.js';
import { normalizeMcpInputSchema, type McpRuntimeSummary, type ResolvedMcpTool } from '../../mcp/manager.js';
import { TOOL_REGISTRY } from '../../tools/registry.js';
import { resolvePersonalCapabilities } from '../personal-capabilities.js';
import {
  buildCacheBreakdown,
  countNonSystemMessages,
  estimateBudgetedRoomMessagesTokens,
  estimateTokens,
  estimateToolSchemaTokens,
  finalizeUsageMetrics,
  reconcileBreakdownToTotal,
  resolveModelContextWindow,
} from './token-math.js';
import {
  CODEX_SUBSCRIPTION_TOOLS,
  CONTEXT_CATEGORY_LABELS,
  type ContextAnalysisServiceOptions,
  type PersonalRuntimeContextSnapshot,
} from './types.js';

export function estimatePersonalStatic(
  options: ContextAnalysisServiceOptions,
  params: {
    workspacePath: string;
    persona?: Persona;
    roomMessages: readonly ChatMessage[];
  },
): {
  categories: ContextBreakdownItem[];
  usedTokens: number;
  contextWindow?: number;
  model?: string;
} {
  const { workspacePath, persona, roomMessages } = params;
  const { repos, mcpManager, dataDir, siwc, profileMemory } = options;
  const hasWorkspace = Boolean(workspacePath.trim());
  const codexReady = Boolean(siwc?.isCodexReadySync('siwc:active'));
  const archiveAvailable = Boolean(profileMemory?.isArchiveAvailable());
  const profileEnabled = Boolean(profileMemory?.isEnabled());
  const profileCore = profileMemory?.getCoreProfile() ?? '';
  const contextMemories = repos.memories.listForContext(workspacePath, 20);
  const capabilities = resolvePersonalCapabilities({
    workspacePath: workspacePath || undefined,
    persona,
    repos,
    dataDir,
  });
  const availableSkills = capabilities.skills;
  const availablePluginAgents = capabilities.pluginAgents;
  const subagentDelegationEnabled = !persona || persona.enabledTools.includes('delegate_agent');
  const allowedMcp = capabilities.mcpServers;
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
      pluginAgents: availablePluginAgents,
      subagentDelegationEnabled,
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
      delegateToolTokens += estimateToolSchemaTokens(def.name, def.description, def.inputSchema);
      continue;
    }
    systemToolsTokens += estimateToolSchemaTokens(def.name, def.description, def.inputSchema);
    systemToolsCount++;
  }

  const skillsTokens = estimateTokens(sections.skillsCatalog) + estimateTokens(sections.activatedSkills);
  const subagentsTokens = estimateTokens(sections.subagents) + delegateToolTokens;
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
          detail: availablePluginAgents.length > 0
            ? `临时子智能体 · ${availablePluginAgents.length} 个插件智能体`
            : '临时子智能体',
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

export function previewPersonalDraftContext(
  options: ContextAnalysisServiceOptions,
  workspacePath: string,
  persona: Persona | undefined,
): AgentContextAnalysis {
  const estimated = estimatePersonalStatic(options, {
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

export function analyzePersonalContext(
  options: ContextAnalysisServiceOptions,
  snapshot: PersonalRuntimeContextSnapshot | undefined,
  workspacePath: string,
  persona: Persona | undefined,
  roomMessages: readonly ChatMessage[],
  latestTask: Task | undefined,
): AgentContextAnalysis {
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

  const estimated = estimatePersonalStatic(options, {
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
