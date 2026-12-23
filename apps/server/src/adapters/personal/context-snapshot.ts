import type {
  ContextBreakdownItem,
  Memory,
  Persona,
  PluginAgent,
  Skill,
  TokenUsage,
} from '@l2y/shared';
import type { ModelMessage, ToolSet } from 'ai';
import type { CapsuleRouteResult } from '../../core/capsule-router.js';
import {
  buildCacheBreakdown,
  CONTEXT_CATEGORY_LABELS,
  estimateTokens,
  estimateToolSchemaTokens,
  type PersonalRuntimeContextSnapshot,
  reconcileBreakdownToTotal,
  resolveModelContextWindow,
} from '../../core/context-analysis.js';
import { normalizeMcpInputSchema, type ResolvedMcpTool } from '../../mcp/manager.js';
import { TOOL_REGISTRY } from '../../tools/registry.js';
import type { AdapterRunContext } from '../types.js';
import { estimateModelMessagesTokens } from './model-and-persona.js';

export interface StaticContextInput {
  instructionSections: {
    basePrompt: string;
    profileCore: string;
    runtimeContext: string;
    memories: string;
    skillsCatalog: string;
    activatedSkills: string;
    subagents: string;
    mcpSummaries: string;
  };
  tools: ToolSet | undefined;
  availableSkills: readonly Skill[];
  availablePluginAgents: readonly PluginAgent[];
  contextMemories: readonly Memory[];
  mcpTools: readonly ResolvedMcpTool[];
  routedCapsuleIds: readonly string[];
  routedMethod: CapsuleRouteResult['method'];
  l0MemoryTokens: number;
  l1MemoryTokens: number;
}

export function buildStaticContextItems(input: StaticContextInput): ContextBreakdownItem[] {
  const {
    instructionSections,
    tools,
    availableSkills,
    availablePluginAgents,
    contextMemories,
    mcpTools,
    routedCapsuleIds,
    routedMethod,
    l0MemoryTokens,
    l1MemoryTokens,
  } = input;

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
    estimateTokens(instructionSections.subagents) + delegateToolTokens;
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

  return [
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
          detail: `${mcpTools.length} 个 MCP 工具`,
        }]
      : []),
  ];
}

export function createRuntimeSnapshotRecorder(params: {
  ctx: AdapterRunContext;
  pluginAgent: PluginAgent | undefined;
  effectivePersona: Persona | undefined;
  l1MemoryTokens: number;
  staticContextItems: readonly ContextBreakdownItem[];
  onContextSnapshot?: (roomId: string, snapshot: PersonalRuntimeContextSnapshot) => void;
}) {
  const { ctx, pluginAgent, effectivePersona, l1MemoryTokens, staticContextItems, onContextSnapshot } = params;
  return (stepUsage: TokenUsage | undefined, messages: readonly ModelMessage[]) => {
    if (pluginAgent || !onContextSnapshot || !stepUsage?.contextUsed) return;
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
    onContextSnapshot(ctx.task.roomId, {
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
}
