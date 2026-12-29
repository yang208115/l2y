import fs from 'node:fs';
import path from 'node:path';
import {
  extractAgyLatestStepCacheFromAcpRecords,
  type AgentContextAnalysis,
  type ChatMessage,
  type ContextBreakdownItem,
  type Task,
} from '@l2y/shared';
import {
  DEFAULT_ACP_PROGRESS_PROMPT,
} from '../../adapters/acp-client.js';
import { isAgyCompactPrompt } from '../../adapters/agy-acp.js';
import { parseSkillMarkdown } from '../../skills/loader.js';
import {
  readAgyConversationTelemetry,
  type DecodedAgyContextCategory,
} from '../agy-session-telemetry.js';
import {
  buildCacheBreakdown,
  estimateBudgetedRoomMessagesTokens,
  estimateTokens,
  finalizeUsageMetrics,
  makeEmptyAgentAnalysis,
  reconcileBreakdownToTotal,
  resolveAgyEffectiveContextWindow,
  resolveModelContextWindow,
  scaleBreakdownProportionally,
} from './token-math.js';
import {
  AGY_AUTO_COMPACT_CONTEXT_WINDOW,
  AGY_UUID_RE,
  CONTEXT_CATEGORY_LABELS,
  ENV_SCAN_TTL_MS,
  isInsideDir,
  isRecord,
  MAX_JSONL_BYTES,
  MAX_LOCAL_MD_BYTES,
  stringifyTextField,
  type AgyEnvironmentEstimate,
  type ContextAnalysisServiceOptions,
} from './types.js';

export function readMarkdownTokensIfExists(filePath: string, rootDir?: string): number {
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

export function scanAgySkillCatalogRoot(rootDir: string): { tokens: number; count: number } {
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

export function getAgyEnvironmentEstimate(
  home: string,
  agyHome: string,
  agyEnvCache: Map<string, { at: number; value: AgyEnvironmentEstimate }>,
  workspacePath: string,
): AgyEnvironmentEstimate {
  const cacheKey = workspacePath || '__no_ws__';
  const cached = agyEnvCache.get(cacheKey);
  if (cached && Date.now() - cached.at < ENV_SCAN_TTL_MS) {
    return cached.value;
  }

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
                const t = readMarkdownTokensIfExists(path.join(pluginRulesDir, rEntry.name), pluginRulesDir);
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
    const res = scanAgySkillCatalogRoot(root);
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
    const t = readMarkdownTokensIfExists(file);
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
  agyEnvCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

export function readAgyTranscriptStats(
  agyHome: string,
  externalSessionId?: string,
): { messagesTokens: number; model?: string; lastEntryIsCheckpoint: boolean } | null {
  if (!externalSessionId || !AGY_UUID_RE.test(externalSessionId)) return null;
  const brainRoot = path.join(agyHome, 'antigravity-cli', 'brain');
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

function formatCompactWindowLabel(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  }
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(Math.round(tokens));
}

function mapAgyDbCategoryKey(group: DecodedAgyContextCategory): ContextBreakdownItem['key'] {
  const lower = group.label.trim().toLowerCase();
  switch (lower) {
    case 'chat messages':
    case 'messages':
      return 'messages';
    case 'system prompt':
      return 'system_prompt';
    case 'tools':
    case 'system tools':
      return 'system_tools';
    case 'skills':
      return 'skills';
    case 'subagents':
      return 'subagents';
    case 'plugins':
      return 'plugins';
    case 'memories':
      return 'memories';
    case 'rules':
      return 'rules';
    case 'mcp tools':
      return 'mcp_tools';
    case 'unspecified':
      if (
        group.children
        && group.children.length > 0
        && group.children.every((child) => child.label.trim().toLowerCase() === 'acp_system_prompt')
      ) {
        return 'system_prompt';
      }
      return 'other';
    default:
      return 'other';
  }
}

function mapAgyDbCategories(raw: readonly DecodedAgyContextCategory[]): ContextBreakdownItem[] {
  const items: ContextBreakdownItem[] = [];
  for (const group of raw) {
    if (!Number.isFinite(group.tokens) || group.tokens <= 0) continue;
    const lower = group.label.trim().toLowerCase();
    if (lower === 'system prompt' && group.children?.length) {
      const skillsChild = group.children.find((child) => child.label.trim().toLowerCase() === 'skills');
      if (skillsChild && skillsChild.tokens > 0) {
        const remaining = Math.max(0, group.tokens - skillsChild.tokens);
        if (remaining > 0) {
          items.push({
            key: 'system_prompt',
            label: CONTEXT_CATEGORY_LABELS.system_prompt,
            tokens: remaining,
            estimated: true,
          });
        }
        items.push({
          key: 'skills',
          label: CONTEXT_CATEGORY_LABELS.skills,
          tokens: skillsChild.tokens,
          estimated: true,
        });
        continue;
      }
    }
    const key = mapAgyDbCategoryKey(group);
    items.push({
      key,
      label: CONTEXT_CATEGORY_LABELS[key],
      tokens: group.tokens,
      estimated: true,
    });
  }
  return items;
}

export function analyzeAgyContext(
  options: ContextAnalysisServiceOptions,
  home: string,
  agyHome: string,
  agyEnvCache: Map<string, { at: number; value: AgyEnvironmentEstimate }>,
  roomTasks: readonly Task[],
  roomMessages: readonly ChatMessage[],
  workspacePath: string,
  activeSessionId?: string,
): AgentContextAnalysis {
  const agyTasks = roomTasks.filter((t) => t.agent === 'agy');
  const latestTask = agyTasks[0];
  const caps = options.agyAdapter?.getCachedCapabilities();
  const configuredModel =
    options.repos.settings.get('agyModel')
    || caps?.selectedModel
    || caps?.defaultModel;

  if (!latestTask) {
    return makeEmptyAgentAnalysis('agy', configuredModel, '当前会话尚未调用 @agy');
  }

  const isCompactTask = (t: Task) => isAgyCompactPrompt(t.prompt) && t.inputArtifactIds.length === 0;
  const latestIsCompact = isCompactTask(latestTask);
  const sid = activeSessionId || latestTask.externalSessionId;
  const transcript = readAgyTranscriptStats(agyHome, sid);
  const dbTelemetry = sid ? readAgyConversationTelemetry(agyHome, sid) : null;

  const latestAcpRecords = options.repos.acpMessages.listUsageUpdatesByTask(latestTask.id);
  const latestStepCache = extractAgyLatestStepCacheFromAcpRecords(latestAcpRecords);
  const hasPostCompactActivity = Boolean(
    (dbTelemetry?.latestContext && !dbTelemetry.latestContext.compactedPending)
    || ((latestTask.telemetry?.stepCount ?? 0) > 1
      && (latestTask.usage?.contextUsed !== undefined || latestStepCache?.contextUsed !== undefined))
    || (transcript !== null && !transcript.lastEntryIsCheckpoint),
  );

  const latestDidCompact =
    Boolean(dbTelemetry?.latestContext?.compactedPending)
    || (latestIsCompact
      && latestTask.status === 'completed'
      && !hasPostCompactActivity
      && Boolean(
        latestTask.usage?.outputTokens
        || latestTask.usage?.totalTokens
        || transcript?.lastEntryIsCheckpoint,
      ));

  const envEstimate = getAgyEnvironmentEstimate(home, agyHome, agyEnvCache, workspacePath);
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
    const dbCtx = dbTelemetry?.latestContext;
    const modelName =
      dbTelemetry?.latestModel || dbCtx?.modelName || transcript?.model || configuredModel;
    const resolvedModelLabel = resolveModelLabel(modelName);

    const usageOutput = latestIsCompact ? latestTask.usage?.outputTokens : undefined;
    const usageReasoning = latestIsCompact ? (latestTask.usage?.reasoningTokens ?? 0) : 0;
    const summaryFromUsage =
      usageOutput && usageOutput > 0
        ? Math.max(1, usageOutput - Math.min(usageReasoning, usageOutput - 1))
        : undefined;
    const postCompactMessagesTokens =
      summaryFromUsage
      ?? dbCtx?.postCompactSummaryTokens
      ?? (transcript?.lastEntryIsCheckpoint && transcript.messagesTokens > 0
        ? transcript.messagesTokens
        : 2000);

    const mappedDbCats = dbCtx?.categories.length ? mapAgyDbCategories(dbCtx.categories) : [];
    const rawCategories =
      mappedDbCats.length > 0
        ? [
            ...mappedDbCats.filter((item) => item.key !== 'messages'),
            {
              key: 'messages' as const,
              label: CONTEXT_CATEGORY_LABELS.messages,
              tokens: postCompactMessagesTokens,
              estimated: true,
            },
          ]
        : buildAgyRawCategories(postCompactMessagesTokens);
    const estimatedUsedTokens = rawCategories.reduce((sum, item) => sum + item.tokens, 0);
    const categories =
      mappedDbCats.length > 0
        ? scaleBreakdownProportionally(rawCategories, estimatedUsedTokens)
        : reconcileBreakdownToTotal(rawCategories, estimatedUsedTokens);

    const reportedContextWindow =
      latestTask.usage?.contextSize
      ?? latestStepCache?.contextSize
      ?? agyTasks.find((t) => t.usage?.contextSize)?.usage?.contextSize;
    const rawWindow = reportedContextWindow ?? resolveModelContextWindow('google', modelName);
    const dbMaxTokens = dbCtx?.maxTokens && dbCtx.maxTokens > 0 ? dbCtx.maxTokens : undefined;
    const effectiveWindow = dbMaxTokens ?? resolveAgyEffectiveContextWindow(rawWindow);
    const isAutoCompactCapped =
      !dbMaxTokens && rawWindow !== undefined && rawWindow > AGY_AUTO_COMPACT_CONTEXT_WINDOW;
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
      note: dbMaxTokens !== undefined
        ? `上下文已压缩，当前为压缩后估算占用（${formatCompactWindowLabel(effectiveWindow)} 有效窗口），下一轮对话后将更新为实测`
        : isAutoCompactCapped
          ? '上下文已压缩，当前为压缩后估算占用（500k 自动压缩上限），下一轮对话后将更新为 ACP 实测'
          : '上下文已压缩，当前为压缩后估算占用，下一轮对话后将更新为 ACP 实测',
    };
  }

  const candidateTask =
    latestIsCompact && !hasPostCompactActivity ? agyTasks.find((t) => !isCompactTask(t)) : latestTask;
  const candidateStepCache = candidateTask
    ? candidateTask.id === latestTask.id
      ? latestStepCache
      : extractAgyLatestStepCacheFromAcpRecords(
          options.repos.acpMessages.listUsageUpdatesByTask(candidateTask.id),
        )
    : undefined;
  const candidateUsedTokens =
    candidateTask?.usage?.contextUsed ?? candidateStepCache?.contextUsed ?? 0;

  let telemetryTask = candidateTask;
  let stepCache = candidateStepCache;
  let acpUsedTokens = candidateUsedTokens;
  let usedPrevTaskFallback = false;

  if (acpUsedTokens <= 0) {
    for (const prev of agyTasks) {
      if (candidateTask && prev.id === candidateTask.id) continue;
      if (isCompactTask(prev)) continue;
      if (sid && prev.externalSessionId && prev.externalSessionId !== sid) continue;
      const prevStepCache = extractAgyLatestStepCacheFromAcpRecords(
        options.repos.acpMessages.listUsageUpdatesByTask(prev.id),
      );
      const prevUsed = prev.usage?.contextUsed ?? prevStepCache?.contextUsed ?? 0;
      if (prevUsed > 0) {
        telemetryTask = prev;
        stepCache = prevStepCache;
        acpUsedTokens = prevUsed;
        usedPrevTaskFallback = true;
        break;
      }
    }
  }

  const telemetrySid = activeSessionId || telemetryTask?.externalSessionId || sid;
  const telemetryTranscript =
    telemetrySid === sid ? transcript : readAgyTranscriptStats(agyHome, telemetrySid);
  const telemetryDb =
    telemetrySid === sid
      ? dbTelemetry
      : telemetrySid
        ? readAgyConversationTelemetry(agyHome, telemetrySid)
        : null;
  const dbCtx = telemetryDb?.latestContext;
  const dbUsedTokens = dbCtx
    ? dbCtx.providerInputTokens !== undefined
      ? dbCtx.providerInputTokens + dbCtx.outputTokens
      : (dbCtx.estimatedUsedTokens ?? 0)
    : 0;

  const usedTokens = acpUsedTokens > 0 ? acpUsedTokens : dbUsedTokens;
  const reportedContextWindow =
    telemetryTask?.usage?.contextSize
    ?? stepCache?.contextSize
    ?? candidateTask?.usage?.contextSize
    ?? candidateStepCache?.contextSize;

  if (usedTokens <= 0) {
    return makeEmptyAgentAnalysis('agy', configuredModel, '等待 Antigravity 返回上下文窗口数据');
  }

  const modelName =
    telemetryDb?.latestModel || dbCtx?.modelName || telemetryTranscript?.model || configuredModel;
  const resolvedModelLabel = resolveModelLabel(modelName);

  const messagesTokens =
    telemetryTranscript && telemetryTranscript.messagesTokens > 0
      ? telemetryTranscript.messagesTokens
      : Math.max(estimateBudgetedRoomMessagesTokens(roomMessages), Math.round(usedTokens * 0.25));

  const mappedDbCats = dbCtx?.categories.length ? mapAgyDbCategories(dbCtx.categories) : [];
  const categories =
    mappedDbCats.length > 0
      ? scaleBreakdownProportionally(mappedDbCats, usedTokens)
      : reconcileBreakdownToTotal(buildAgyRawCategories(messagesTokens), usedTokens);

  const cache =
    !usedPrevTaskFallback && stepCache
      ? buildCacheBreakdown(
          stepCache.inputTokens,
          stepCache.cachedInputTokens,
          stepCache.cacheWriteTokens,
        )
      : dbCtx && dbCtx.providerInputTokens !== undefined && dbCtx.providerInputTokens > 0
        ? buildCacheBreakdown(dbCtx.providerInputTokens, dbCtx.cacheReadTokens, 0)
        : stepCache
          ? buildCacheBreakdown(
              stepCache.inputTokens,
              stepCache.cachedInputTokens,
              stepCache.cacheWriteTokens,
            )
          : buildCacheBreakdown(
              telemetryTask?.usage?.inputTokens,
              telemetryTask?.usage?.cachedInputTokens,
              telemetryTask?.usage?.cacheWriteTokens,
            );

  const dbMaxTokens = dbCtx?.maxTokens && dbCtx.maxTokens > 0 ? dbCtx.maxTokens : undefined;
  const rawWindow = reportedContextWindow ?? resolveModelContextWindow('google', modelName);
  const effectiveWindow = dbMaxTokens ?? resolveAgyEffectiveContextWindow(rawWindow);
  const isAutoCompactCapped =
    !dbMaxTokens && rawWindow !== undefined && rawWindow > AGY_AUTO_COMPACT_CONTEXT_WINDOW;
  const isOverEffectiveWindow = usedTokens > effectiveWindow;
  const isPendingNewTurn =
    (latestTask.status === 'running'
      || latestTask.status === 'queued'
      || latestTask.status === 'waiting_approval')
    && candidateUsedTokens <= 0;
  const metrics = finalizeUsageMetrics(usedTokens, effectiveWindow);

  const notePrefix = isPendingNewTurn
    ? '新轮次执行中，暂沿用上一轮实测；'
    : usedPrevTaskFallback
      ? '最近一轮未产生上下文数据，暂沿用上一轮实测；'
      : '';
  const noteSuffix = isOverEffectiveWindow ? '，即将触发自动压缩' : '';
  const noteBody =
    dbMaxTokens !== undefined
      ? rawWindow !== undefined && rawWindow > effectiveWindow
        ? `总量与分类来自 Antigravity 本地会话记录（有效窗口 ${formatCompactWindowLabel(effectiveWindow)}，模型原始上限 ${formatCompactWindowLabel(rawWindow)}）`
        : `总量与分类来自 Antigravity 本地会话记录（有效窗口 ${formatCompactWindowLabel(effectiveWindow)}）`
      : isAutoCompactCapped
        ? '总量与缓存来自 ACP 实测（500k 自动压缩上限），分类占用按本地记录与环境配置估算'
        : '总量与缓存来自 ACP 实测，分类占用按本地记录与环境配置估算';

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
    updatedAt:
      telemetryTask?.finishedAt
      ?? telemetryTask?.startedAt
      ?? latestTask.finishedAt
      ?? latestTask.startedAt,
    note: `${notePrefix}${noteBody}${noteSuffix}`,
  };
}
