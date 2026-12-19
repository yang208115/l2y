import { spawn } from 'node:child_process';
import {
  addTokenUsage,
  couldBeCodexDirectivePrefix,
  stripCodexDirectives,
  summarizeFileChanges,
  truncateToolOutput,
  type AskQuestionItem,
  type AskQuestionPrompt,
  type TokenUsage,
} from '@l2y/shared';
import type { CodexAppServerSpawner } from './codex-commands.js';
import type { CodexSandboxMode } from './codex.js';
import { firstString, object, readJsonLines, stderrTail, terminate, type JsonObject } from './process.js';
import type { AdapterRunContext, AdapterSteerInput, AdapterSteerResult } from './types.js';

const APP_SERVER_STEER_TIMEOUT_MS = 10_000;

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

function normalizeAppServerTokenUsage(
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

function formatAppServerToolStart(item: JsonObject): { toolName: string; input: unknown } | null {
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

function formatAppServerToolEnd(item: JsonObject): {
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

export interface CodexAppServerSessionOptions {
  ctx: AdapterRunContext;
  prompt: string;
  model?: string;
  sandboxMode: CodexSandboxMode;
  env: NodeJS.ProcessEnv;
  spawnAppServer?: CodexAppServerSpawner;
}

/**
 * Runs a single Codex turn over `codex app-server` (JSON-RPC 2.0 stdio), enabling
 * structured `request_user_input_async` / `item/tool/requestUserInput` handling and live `turn/steer`.
 */
export class CodexAppServerSession {
  private readonly child;
  private readonly diagnostics: () => string;
  private nextRpcId = 1;
  private threadId = '';
  private activeTurnId = '';
  private settled = false;
  private text = '';
  private failure = '';
  private lastMessageId = '';
  private lastSummaryKey = '';
  private readonly summarySeenForItem = new Set<string>();
  private readonly partial = new Map<string, string>();
  private readonly emitted = new Map<string, string>();
  private readonly startedTools = new Map<string, string>();
  private turnUsage?: TokenUsage;
  private lastTotalUsageKey = '';
  private pendingUserInput?: {
    rpcId: string | number;
    mapping: BlockingQuestionMapping[];
  };
  private readonly pendingRpcs = new Map<
    number,
    { resolve: (result: JsonObject) => void; reject: (err: Error) => void }
  >();
  private resolveRun?: (text: string) => void;
  private rejectRun?: (err: Error) => void;
  private stopping?: Promise<void>;

  constructor(private readonly options: CodexAppServerSessionOptions) {
    const spawner = options.spawnAppServer ?? spawn;
    this.child = spawner('codex', ['app-server'], {
      cwd: options.ctx.task.workspacePath,
      stdio: 'pipe',
      env: options.env,
    });
    this.diagnostics = stderrTail(this.child.stderr);
  }

  private send(msg: JsonObject): void {
    if (this.child.stdin.writable) {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    }
  }

  private sendRequest(method: string, params: JsonObject): number {
    const id = this.nextRpcId++;
    this.send({ id, method, params });
    return id;
  }

  private finishSuccess(): void {
    if (this.settled) return;
    this.settled = true;
    this.rejectAllPendingRpcs(new Error('Codex session finished'));
    this.resolveRun?.(this.text);
  }

  private finishError(err: Error): void {
    if (this.settled) return;
    this.settled = true;
    this.rejectAllPendingRpcs(err);
    this.rejectRun?.(err);
  }

  private rejectAllPendingRpcs(err: Error): void {
    for (const pending of this.pendingRpcs.values()) {
      pending.reject(err);
    }
    this.pendingRpcs.clear();
  }

  private appendAgentText(itemId: string, delta: string): void {
    if (!delta) return;
    const newSegment = Boolean(itemId && this.lastMessageId && itemId !== this.lastMessageId);
    if (newSegment) delta = `\n\n${delta}`;
    if (itemId) this.lastMessageId = itemId;
    this.text += delta;
    this.options.ctx.emit({
      type: 'text_delta',
      delta,
      ...(newSegment ? { newSegment: true } : {}),
    });
  }

  private handleMessage(msg: JsonObject): void {
    const { ctx, prompt, model, sandboxMode } = this.options;
    const hasMethod = typeof msg.method === 'string';
    const hasId = msg.id !== undefined && msg.id !== null;

    // 1. JSON-RPC responses to our outgoing requests
    if (!hasMethod && hasId) {
      const rpcId = Number(msg.id);
      const pending = Number.isInteger(rpcId) ? this.pendingRpcs.get(rpcId) : undefined;
      if (pending) {
        this.pendingRpcs.delete(rpcId);
        if (msg.error) {
          pending.reject(new Error(firstString(object(msg.error).message, 'codex app-server request failed')));
        } else {
          pending.resolve(object(msg.result));
        }
        return;
      }

      if (msg.id === 1) {
        if (msg.error) {
          this.finishError(new Error(firstString(object(msg.error).message, 'codex app-server initialize failed')));
          return;
        }
        this.send({ method: 'initialized', params: {} });
        const resumeId = ctx.task.externalSessionId;
        if (resumeId) {
          this.send({
            id: 2,
            method: 'thread/resume',
            params: {
              threadId: resumeId,
              cwd: ctx.task.workspacePath,
              ...(model ? { model } : {}),
              sandbox: sandboxMode,
              approvalPolicy: 'never',
            },
          });
        } else {
          this.send({
            id: 2,
            method: 'thread/start',
            params: {
              cwd: ctx.task.workspacePath,
              ...(model ? { model } : {}),
              sandbox: sandboxMode,
              approvalPolicy: 'never',
            },
          });
        }
        return;
      }

      if (msg.id === 2) {
        if (msg.error) {
          this.finishError(
            new Error(firstString(object(msg.error).message, 'codex thread initialization failed')),
          );
          return;
        }
        const result = object(msg.result);
        const thread = object(result.thread);
        const boundId = firstString(thread.id, thread.sessionId, ctx.task.externalSessionId);
        if (boundId) {
          this.threadId = boundId;
          ctx.emit({ type: 'session_bound', externalSessionId: boundId });
        }
        const resolvedModel = firstString(result.model, model);
        const resolvedProvider = firstString(result.modelProvider, 'openai');
        if (resolvedModel || resolvedProvider) {
          ctx.telemetry?.setModel(resolvedModel || undefined, resolvedProvider || undefined);
        }
        ctx.telemetry?.markRequestStart();
        this.nextRpcId = 4;
        this.send({
          id: 3,
          method: 'turn/start',
          params: {
            threadId: this.threadId,
            input: [{ type: 'text', text: prompt }],
            cwd: ctx.task.workspacePath,
            ...(model ? { model } : {}),
            approvalPolicy: 'never',
            sandboxPolicy: toCodexAppServerSandboxPolicy(sandboxMode, ctx.task.workspacePath),
          },
        });
        return;
      }

      if (msg.id === 3) {
        if (msg.error) {
          this.finishError(new Error(firstString(object(msg.error).message, 'codex turn/start failed')));
          return;
        }
        const turn = object(object(msg.result).turn);
        const turnId = firstString(turn.id);
        if (turnId) {
          this.activeTurnId = turnId;
        }
        return;
      }

      return;
    }

    if (!hasMethod) return;
    const method = msg.method as string;
    const params = object(msg.params);

    // 2. Server requests requiring a JSON-RPC response from l2y
    if (hasId) {
      const rpcId = msg.id as string | number;
      if (params.threadId && this.threadId && params.threadId !== this.threadId) {
        this.send({ id: rpcId, error: { code: -32000, message: 'Mismatched threadId' } });
        return;
      }
      this.handleServerRequest(rpcId, method, params);
      return;
    }

    // 3. Notifications
    if (params.threadId && this.threadId && params.threadId !== this.threadId) {
      return;
    }

    switch (method) {
      case 'turn/started': {
        const turnId = firstString(object(params.turn).id, params.turnId);
        if (turnId) this.activeTurnId = turnId;
        ctx.telemetry?.markRequestStart();
        break;
      }
      case 'item/agentMessage/delta': {
        ctx.telemetry?.markModelActivity();
        const itemId = firstString(params.itemId);
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (!delta) break;
        const nextRaw = (this.partial.get(itemId) ?? '') + delta;
        this.partial.set(itemId, nextRaw);
        const lastLine = nextRaw.slice(nextRaw.lastIndexOf('\n') + 1);
        if (couldBeCodexDirectivePrefix(lastLine)) break;
        const sanitized = stripCodexDirectives(nextRaw);
        const already = this.emitted.get(itemId) ?? '';
        if (sanitized.length > already.length && sanitized.startsWith(already)) {
          const chunk = sanitized.slice(already.length);
          this.emitted.set(itemId, sanitized);
          this.appendAgentText(itemId, chunk);
        }
        break;
      }
      case 'item/reasoning/summaryTextDelta': {
        ctx.telemetry?.markModelActivity();
        const itemId = firstString(params.itemId);
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (!delta) break;
        if (itemId) this.summarySeenForItem.add(itemId);
        const summaryKey = `${itemId}:${String(params.summaryIndex ?? 0)}`;
        const prefix = this.lastSummaryKey && this.lastSummaryKey !== summaryKey ? '\n\n' : '';
        this.lastSummaryKey = summaryKey;
        ctx.emit({ type: 'reasoning_delta', delta: `${prefix}${delta}` });
        break;
      }
      case 'item/reasoning/textDelta': {
        ctx.telemetry?.markModelActivity();
        const itemId = firstString(params.itemId);
        if (itemId && this.summarySeenForItem.has(itemId)) break;
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (delta) ctx.emit({ type: 'reasoning_delta', delta });
        break;
      }
      case 'item/started': {
        const item = object(params.item);
        const itemId = firstString(item.id, params.itemId);
        const started = formatAppServerToolStart(item);
        if (started && itemId) {
          this.startedTools.set(itemId, started.toolName);
          ctx.emit({
            type: 'tool_start',
            toolCallId: itemId,
            toolName: started.toolName,
            input: started.input,
          });
        }
        break;
      }
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta': {
        const itemId = firstString(params.itemId);
        const delta = typeof params.delta === 'string' ? params.delta : '';
        if (itemId && delta) {
          const toolName =
            this.startedTools.get(itemId)
            ?? (method === 'item/fileChange/outputDelta' ? 'file_change' : 'command_execution');
          ctx.emit({
            type: 'tool_output',
            toolCallId: itemId,
            toolName,
            output: delta,
            mode: 'append',
          });
        }
        break;
      }
      case 'item/completed': {
        const item = object(params.item);
        const itemType = firstString(item.type);
        const itemId = firstString(item.id, params.itemId);

        if (itemType === 'agentMessage') {
          const asyncPrompt = extractCodexAsyncQuestions(item, itemId);
          const already = this.emitted.get(itemId) ?? this.emitted.get('') ?? '';
          this.partial.delete(itemId);
          this.partial.delete('');
          this.emitted.delete(itemId);
          this.emitted.delete('');

          if (asyncPrompt) {
            ctx.emit({ type: 'questions_asked', prompt: asyncPrompt });
            ctx.emit({ type: 'status', status: 'running', detail: '等待回答 Codex 提问' });
            break;
          }

          const rawText = firstString(item.text);
          const sanitized = stripCodexDirectives(rawText);
          if (!sanitized) break;
          let remaining: string;
          if (!already) {
            remaining = sanitized;
          } else if (sanitized.startsWith(already)) {
            remaining = sanitized.slice(already.length);
          } else if (already.startsWith(sanitized)) {
            remaining = '';
          } else {
            remaining = sanitized;
          }
          this.appendAgentText(itemId, remaining);
          break;
        }

        if (itemType === 'plan') {
          const planText = stripCodexDirectives(firstString(item.text)).trim();
          if (planText && !this.text.includes(planText)) {
            this.appendAgentText(itemId, planText);
          }
          break;
        }

        const ended = formatAppServerToolEnd(item);
        if (ended && itemId) {
          if (!this.startedTools.has(itemId)) {
            const started = formatAppServerToolStart(item);
            if (started) {
              ctx.emit({
                type: 'tool_start',
                toolCallId: itemId,
                toolName: started.toolName,
                input: started.input,
              });
            }
          } else {
            this.startedTools.delete(itemId);
          }
          ctx.emit({
            type: 'tool_end',
            toolCallId: itemId,
            toolName: ended.toolName,
            isError: ended.isError,
            outputSummary: ended.outputSummary,
          });
        }
        break;
      }
      case 'thread/tokenUsage/updated': {
        if (!this.activeTurnId) break;
        const turnId = firstString(params.turnId);
        if (turnId && turnId !== this.activeTurnId) break;
        const tokenUsage = object(params.tokenUsage);
        const totalKey = JSON.stringify(tokenUsage.total ?? {});
        if (totalKey !== '{}' && totalKey === this.lastTotalUsageKey) break;
        if (totalKey !== '{}') this.lastTotalUsageKey = totalKey;

        const stepUsage = normalizeAppServerTokenUsage(
          tokenUsage.last,
          tokenUsage.modelContextWindow,
        );
        if (stepUsage) {
          this.turnUsage = this.turnUsage ? addTokenUsage(this.turnUsage, stepUsage) : stepUsage;
          ctx.emit({ type: 'usage_updated', usage: this.turnUsage });
        }
        break;
      }
      case 'error': {
        if (params.willRetry === false) {
          this.failure = firstString(object(params.error).message, params.message, 'Codex turn failed');
        }
        break;
      }
      case 'turn/completed': {
        const turn = object(params.turn);
        const turnId = firstString(turn.id, params.turnId);
        if (turnId && this.activeTurnId && turnId !== this.activeTurnId) break;
        const status = firstString(turn.status);
        if (status === 'failed') {
          const msgText = firstString(object(turn.error).message, this.failure, 'Codex turn failed');
          this.finishError(new Error(msgText));
        } else {
          this.finishSuccess();
        }
        break;
      }
    }
  }

  private handleServerRequest(rpcId: string | number, method: string, params: JsonObject): void {
    const { ctx } = this.options;
    if (method === 'item/tool/requestUserInput') {
      const parsed = extractCodexBlockingQuestions(
        params,
        firstString(params.itemId, String(rpcId)),
      );
      if (!parsed) {
        this.send({ id: rpcId, result: { answers: {} } });
        return;
      }
      this.pendingUserInput = { rpcId, mapping: parsed.mapping };
      ctx.emit({ type: 'questions_asked', prompt: parsed.prompt });
      ctx.emit({ type: 'status', status: 'running', detail: '等待回答 Codex 提问' });
      return;
    }

    if (
      method === 'item/commandExecution/requestApproval'
      || method === 'item/fileChange/requestApproval'
      || method === 'execCommandApproval'
      || method === 'applyPatchApproval'
    ) {
      const isLegacy = method === 'execCommandApproval' || method === 'applyPatchApproval';
      const toolName =
        method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval'
          ? 'file_change'
          : 'command_execution';
      const description = firstString(
        params.command,
        params.reason,
        params.grantRoot,
        toolName,
      );
      void ctx
        .requestApproval({
          roomId: ctx.task.roomId,
          taskId: ctx.task.id,
          agent: 'codex',
          toolName,
          description,
          payload: params,
        })
        .then((approved) => {
          if (this.settled) return;
          const decision = isLegacy
            ? approved
              ? 'approved'
              : { denied: { rejection: 'Not approved by l2y' } }
            : approved
              ? 'accept'
              : 'decline';
          this.send({ id: rpcId, result: { decision } });
        })
        .catch(() => {
          if (this.settled) return;
          this.send({
            id: rpcId,
            result: {
              decision: isLegacy ? { denied: { rejection: 'Approval cancelled' } } : 'decline',
            },
          });
        });
      return;
    }

    this.send({
      id: rpcId,
      error: { code: -32601, message: `Unsupported server request: ${method}` },
    });
  }

  async run(): Promise<string> {
    const { signal } = this.options.ctx;
    const cancelHandler = () => {
      void this.cancel();
    };
    signal.addEventListener('abort', cancelHandler, { once: true });

    try {
      return await new Promise<string>((resolve, reject) => {
        this.resolveRun = resolve;
        this.rejectRun = reject;

        this.child.once('error', (err) => this.finishError(err));
        this.child.stdin.on('error', (err) => {
          if (!this.settled && !this.stopping) this.finishError(err);
        });
        this.child.stderr.on('error', (err) => {
          if (!this.settled && !this.stopping) this.finishError(err);
        });
        this.child.once('close', (code, sig) => {
          if (!this.settled) {
            if (signal.aborted || this.stopping) {
              this.finishSuccess();
              return;
            }
            const detail = this.diagnostics();
            this.finishError(
              new Error(
                `codex app-server exited (${sig ?? code})${this.failure ? `: ${this.failure}` : detail ? `: ${detail}` : ''}`,
              ),
            );
          }
        });

        readJsonLines(
          this.child.stdout,
          (msg) => this.handleMessage(msg),
          (err) => this.finishError(err),
        );

        this.send({
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: { name: 'l2y', version: '0.1.0' },
            capabilities: { experimentalApi: true },
          },
        });
      });
    } finally {
      signal.removeEventListener('abort', cancelHandler);
      await (this.stopping ?? terminate(this.child)).catch(() => {});
    }
  }

  async steer(input: AdapterSteerInput): Promise<AdapterSteerResult> {
    if (this.settled || this.stopping || this.options.ctx.signal.aborted) {
      return { steered: false, reason: 'Codex 当前任务已结束' };
    }

    const parts: string[] = [];
    if (input.prompt.trim()) parts.push(input.prompt.trim());
    if (input.inputArtifacts.length > 0) {
      const files = input.inputArtifacts.map((a) => `${a.title} (${a.filePath})`).join('、');
      parts.push(`[附加文件] ${files}`);
    }
    const steerText = parts.join('\n\n') || '请继续。';

    if (this.pendingUserInput) {
      const pending = this.pendingUserInput;
      this.pendingUserInput = undefined;
      const answers = mapAnswerTextToCodexUserInput(steerText, pending.mapping);
      this.send({
        id: pending.rpcId,
        result: { answers },
      });
      this.options.ctx.emit({
        type: 'status',
        status: 'running',
        detail: '已提交回答，Codex 继续执行中',
      });
      return { steered: true };
    }

    if (!this.threadId || !this.activeTurnId) {
      return { steered: false, reason: 'Codex 当前回合尚未就绪，请稍候重试' };
    }

    const rpcId = this.sendRequest('turn/steer', {
      threadId: this.threadId,
      expectedTurnId: this.activeTurnId,
      input: [{ type: 'text', text: steerText }],
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingRpcs.delete(rpcId);
          reject(new Error('Codex steer 请求超时'));
        }, APP_SERVER_STEER_TIMEOUT_MS);

        this.pendingRpcs.set(rpcId, {
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
      });
      return { steered: true };
    } catch (err) {
      return {
        steered: false,
        reason: err instanceof Error ? err.message : 'Codex 中途引导失败',
      };
    }
  }

  async cancel(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      if (this.pendingUserInput) {
        const pending = this.pendingUserInput;
        this.pendingUserInput = undefined;
        this.send({
          id: pending.rpcId,
          error: { code: -32000, message: 'Cancelled by user' },
        });
      }
      if (this.threadId && this.activeTurnId && !this.settled) {
        this.sendRequest('turn/interrupt', {
          threadId: this.threadId,
          turnId: this.activeTurnId,
        });
      }
      await terminate(this.child);
      this.finishSuccess();
    })();
    return this.stopping;
  }
}
