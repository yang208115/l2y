import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentContextAnalysis,
  ChatMessage,
  ContextBreakdownItem,
  ContextCacheBreakdown,
  Task,
} from '@l2y/shared';
import {
  buildCacheBreakdown,
  estimateBudgetedRoomMessagesTokens,
  estimateTokens,
  finalizeUsageMetrics,
  makeEmptyAgentAnalysis,
  reconcileBreakdownToTotal,
  resolveModelContextWindow,
} from './token-math.js';
import {
  CODEX_SESSION_ID_RE,
  CONTEXT_CATEGORY_LABELS,
  isInsideDir,
  isRecord,
  MAX_JSONL_BYTES,
  stringifyTextField,
} from './types.js';

export function findCodexSessionFile(
  codexSessionsDir: string,
  codexPathCache: Map<string, string>,
  sessionId: string,
): string | null {
  if (!CODEX_SESSION_ID_RE.test(sessionId)) return null;
  const cached = codexPathCache.get(sessionId);
  if (cached) {
    if (fs.existsSync(cached)) return cached;
    codexPathCache.delete(sessionId);
  }

  let rootReal: string;
  try {
    rootReal = fs.realpathSync(codexSessionsDir);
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
            codexPathCache.set(sessionId, real);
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

export function analyzeCodexFromRollout(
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

export function analyzeCodexContext(
  codexSessionsDir: string,
  codexPathCache: Map<string, string>,
  roomTasks: readonly Task[],
  roomMessages: readonly ChatMessage[],
  activeSessionId?: string,
): AgentContextAnalysis {
  const codexTasks = roomTasks.filter((t) => t.agent === 'codex');
  const latestTask = codexTasks[0];
  const sid = activeSessionId || latestTask?.externalSessionId;

  if (sid) {
    const filePath = findCodexSessionFile(codexSessionsDir, codexPathCache, sid);
    if (filePath) {
      const parsed = analyzeCodexFromRollout(filePath, latestTask);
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

export function readCodexRolloutTelemetry(
  codexSessionsDir: string,
  codexPathCache: Map<string, string>,
  sessionId: string,
): { model?: string; stepCount: number } | null {
  const filePath = findCodexSessionFile(codexSessionsDir, codexPathCache, sessionId);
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
