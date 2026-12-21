import {
  summarizeFileChanges,
  truncateToolOutput,
  type AskQuestionItem,
  type AskQuestionPrompt,
  type TokenUsage,
} from '@l2y/shared';
import type { CodexSandboxMode } from '../codex.js';
import { firstString, object, type JsonObject } from '../process.js';

export interface BlockingQuestionOptionMapping {
  display: string;
  label: string;
}

export interface BlockingQuestionMapping {
  id: string;
  question: string;
  options: BlockingQuestionOptionMapping[];
}

function toNonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}

function toPositiveInt(value: unknown): number | undefined {
  const n = toNonNegInt(value);
  return n !== undefined && n > 0 ? n : undefined;
}

/** Converts l2y Codex sandbox mode to `codex app-server` `turn/start` `SandboxPolicy`. */
export function toCodexAppServerSandboxPolicy(
  sandboxMode: CodexSandboxMode,
  workspacePath: string,
): JsonObject {
  switch (sandboxMode) {
    case 'read-only':
      return { type: 'readOnly', networkAccess: false };
    case 'workspace-write':
      return { type: 'workspaceWrite', writableRoots: [workspacePath], networkAccess: false };
    case 'danger-full-access':
    default:
      return { type: 'dangerFullAccess' };
  }
}

/**
 * Extracts structured questions from a Codex `request_user_input_async`
 * `AgentMessage` item (`delivery: 'async'`, `questions: [{ title, options }]`).
 */
export function extractCodexAsyncQuestions(
  item: JsonObject,
  fallbackId: string,
): AskQuestionPrompt | null {
  const rawQuestions = item.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null;

  const questions: AskQuestionItem[] = [];
  for (const raw of rawQuestions) {
    const q = object(raw);
    const title = firstString(q.title, q.question).trim();
    if (!title) continue;
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options = rawOpts
      .filter((opt): opt is string => typeof opt === 'string' && opt.trim().length > 0)
      .map((opt) => opt.trim());
    questions.push({
      question: title,
      options,
      isMultiSelect: false,
    });
  }

  if (questions.length === 0) return null;
  return {
    toolCallId: fallbackId || 'codex_async_question',
    questions,
  };
}

/**
 * Extracts blocking questions from a `codex app-server` `item/tool/requestUserInput`
 * server request and retains option label mappings so submitted UI answers map back cleanly.
 */
export function extractCodexBlockingQuestions(
  params: JsonObject,
  fallbackId: string,
): { prompt: AskQuestionPrompt; mapping: BlockingQuestionMapping[] } | null {
  const rawQuestions = params.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null;

  const questions: AskQuestionItem[] = [];
  const mapping: BlockingQuestionMapping[] = [];

  for (let i = 0; i < rawQuestions.length; i++) {
    const q = object(rawQuestions[i]);
    const id = firstString(q.id, `q_${i + 1}`);
    const rawQuestion = firstString(q.question, q.header).trim();
    if (!rawQuestion) continue;
    const header = firstString(q.header).trim();
    const displayQuestion =
      header && header !== rawQuestion && !rawQuestion.startsWith(header)
        ? `${header}：${rawQuestion}`
        : rawQuestion;

    const rawOptions = Array.isArray(q.options) ? q.options : [];
    const displayOptions: string[] = [];
    const optionMappings: BlockingQuestionOptionMapping[] = [];
    for (const rawOpt of rawOptions) {
      const opt = object(rawOpt);
      const label = firstString(opt.label).trim();
      if (!label) continue;
      const description = firstString(opt.description).trim();
      const display =
        description && description !== label ? `${label} — ${description}` : label;
      displayOptions.push(display);
      optionMappings.push({ display, label });
    }

    questions.push({
      id,
      question: displayQuestion,
      options: displayOptions,
      isMultiSelect: false,
    });
    mapping.push({
      id,
      question: displayQuestion,
      options: optionMappings,
    });
  }

  if (questions.length === 0) return null;
  return {
    prompt: {
      toolCallId: fallbackId || 'codex_user_input',
      questions,
    },
    mapping,
  };
}

function resolveOptionLabel(
  candidate: string,
  options: readonly BlockingQuestionOptionMapping[],
): string {
  const trimmed = candidate.trim();
  const withoutRec = trimmed.replace(/^\(Recommended\)\s*/i, '').trim();
  for (const opt of options) {
    const optWithoutRec = opt.display.replace(/^\(Recommended\)\s*/i, '').trim();
    if (trimmed === opt.display || withoutRec === optWithoutRec || trimmed === opt.label) {
      return opt.label;
    }
  }
  return trimmed;
}

/**
 * Maps `QuestionCard` formatted answer text back into Codex `ToolRequestUserInputResponse.answers`.
 */
export function mapAnswerTextToCodexUserInput(
  answerText: string,
  mapping: readonly BlockingQuestionMapping[],
): Record<string, { answers: string[] }> {
  const trimmed = answerText.trim();
  const result: Record<string, { answers: string[] }> = {};
  if (mapping.length === 0) return result;

  if (mapping.length === 1) {
    const q = mapping[0];
    const stripped = trimmed.replace(/^关于「[^」]*」\s*[:：]\s*/, '').trim();
    const direct = resolveOptionLabel(stripped, q.options);
    if (q.options.some((opt) => opt.label === direct)) {
      result[q.id] = { answers: [direct] };
      return result;
    }
    if (stripped.includes('、') && q.options.length > 0) {
      const parts = stripped.split('、').map((p) => p.trim()).filter(Boolean);
      const resolvedParts = parts.map((p) => resolveOptionLabel(p, q.options));
      const allMatched = parts.length > 0 && resolvedParts.every((resolved) =>
        q.options.some((opt) => opt.label === resolved),
      );
      if (allMatched) {
        result[q.id] = { answers: resolvedParts };
        return result;
      }
    }
    result[q.id] = { answers: stripped ? [stripped] : trimmed ? [trimmed] : [] };
    return result;
  }

  const lines = trimmed.split(/\r?\n/);
  const blocks = new Map<number, string[]>();
  let activeIdx: number | null = null;
  for (const line of lines) {
    const headerMatch = /^(\d+)\.\s+(.+)$/.exec(line.trim());
    if (headerMatch) {
      const idx = Number(headerMatch[1]) - 1;
      if (idx >= 0 && idx < mapping.length) {
        activeIdx = idx;
        if (!blocks.has(idx)) blocks.set(idx, []);
        continue;
      }
    }
    if (activeIdx !== null) {
      const bulletMatch = /^\s*-\s+(.+)$/.exec(line);
      if (bulletMatch) {
        blocks.get(activeIdx)!.push(bulletMatch[1].trim());
      } else if (line.trim()) {
        blocks.get(activeIdx)!.push(line.trim());
      }
    }
  }

  for (let i = 0; i < mapping.length; i++) {
    const q = mapping[i];
    const collected = blocks.get(i)?.filter(Boolean) ?? [];
    if (collected.length > 0) {
      result[q.id] = {
        answers: collected.map((ans) => resolveOptionLabel(ans, q.options)),
      };
    } else {
      result[q.id] = { answers: trimmed ? [trimmed] : [] };
    }
  }
  return result;
}

export function normalizeAppServerTokenUsage(
  raw: unknown,
  modelContextWindow?: unknown,
): TokenUsage | undefined {
  const r = object(raw);
  if (Object.keys(r).length === 0) return undefined;
  const rawInput = toNonNegInt(r.inputTokens) ?? 0;
  const cached = toNonNegInt(r.cachedInputTokens);
  const cacheWrite = toNonNegInt(r.cacheWriteInputTokens);
  const outputTokens = toNonNegInt(r.outputTokens) ?? 0;
  const reasoning = toNonNegInt(r.reasoningOutputTokens);
  const inputTokens = Math.max(rawInput, (cached ?? 0) + (cacheWrite ?? 0));
  const rawTotal = toNonNegInt(r.totalTokens);
  const totalTokens = rawTotal ?? (inputTokens + outputTokens);

  if (inputTokens === 0 && outputTokens === 0 && totalTokens === 0) {
    return undefined;
  }

  const contextUsed = totalTokens > 0 ? totalTokens : undefined;
  const contextSize = toPositiveInt(modelContextWindow);

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
    ...(contextUsed !== undefined ? { contextUsed } : {}),
    ...(contextSize !== undefined ? { contextSize } : {}),
  };
}

export function formatAppServerToolStart(item: JsonObject): { toolName: string; input: unknown } | null {
  const type = firstString(item.type);
  switch (type) {
    case 'commandExecution':
      return {
        toolName: 'command_execution',
        input: item.command ?? '',
      };
    case 'fileChange':
      return {
        toolName: 'file_change',
        input: { changes: Array.isArray(item.changes) ? item.changes : [] },
      };
    case 'mcpToolCall':
      return {
        toolName: firstString(item.tool, item.server, 'mcp_tool_call'),
        input: item.arguments ?? {},
      };
    case 'dynamicToolCall':
      return {
        toolName: firstString(item.tool, 'dynamic_tool_call'),
        input: item.arguments ?? {},
      };
    case 'webSearch':
      return {
        toolName: 'web_search',
        input: item.query ? { query: item.query } : (item.action ?? {}),
      };
    case 'collabAgentToolCall':
      return {
        toolName: firstString(item.tool, 'collab_tool_call'),
        input: item.prompt
          ? { prompt: item.prompt, receiverThreadIds: item.receiverThreadIds }
          : (item.receiverThreadIds ?? {}),
      };
    default:
      return null;
  }
}

function extractMcpOrDynamicOutput(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  const obj = object(raw);
  const content = Array.isArray(obj.content)
    ? obj.content
    : Array.isArray(raw)
      ? raw
      : undefined;
  if (content) {
    const texts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        texts.push(part);
        continue;
      }
      const rec = object(part);
      const t = firstString(rec.text, rec.value);
      if (t) texts.push(t);
    }
    if (texts.length > 0) return texts.join('\n');
  }
  if (Object.keys(obj).length > 0) {
    try {
      return JSON.stringify(obj);
    } catch {
      return '';
    }
  }
  return '';
}

export function formatAppServerToolEnd(item: JsonObject): {
  toolName: string;
  isError: boolean;
  outputSummary: string;
} | null {
  const startInfo = formatAppServerToolStart(item);
  if (!startInfo) return null;

  const type = firstString(item.type);
  const status = firstString(item.status);
  const isError =
    status === 'failed'
    || status === 'declined'
    || Boolean(item.error)
    || item.success === false
    || (typeof item.exitCode === 'number' && item.exitCode !== 0);

  let rawOutput = '';
  if (type === 'fileChange') {
    const changesSummary = Array.isArray(item.changes) ? summarizeFileChanges(item.changes) : undefined;
    rawOutput = changesSummary || status || (isError ? 'failed' : 'completed');
  } else if (type === 'mcpToolCall') {
    rawOutput = firstString(
      object(item.error).message,
      item.error,
      extractMcpOrDynamicOutput(item.result),
      status,
      isError ? 'failed' : 'completed',
    );
  } else if (type === 'dynamicToolCall') {
    rawOutput = firstString(
      extractMcpOrDynamicOutput(item.contentItems),
      status,
      isError ? 'failed' : 'completed',
    );
  } else if (type === 'webSearch') {
    const results = Array.isArray(item.results) ? `${item.results.length} results` : '';
    rawOutput = firstString(results, status, isError ? 'failed' : 'completed');
  } else {
    rawOutput = firstString(
      object(item.error).message,
      item.error,
      item.aggregatedOutput,
      item.output,
      status,
      isError ? 'failed' : 'completed',
    );
  }

  return {
    toolName: startInfo.toolName,
    isError,
    outputSummary: truncateToolOutput(rawOutput),
  };
}
