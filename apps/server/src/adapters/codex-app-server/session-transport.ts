import {
  addTokenUsage,
  couldBeCodexDirectivePrefix,
  stripCodexDirectives,
  type TokenUsage,
} from '@l2y/shared';
import type { CodexAppServerSpawner } from '../codex-commands.js';
import type { CodexSandboxMode } from '../codex.js';
import { firstString, object, type JsonObject } from '../process.js';
import type { AdapterRunContext } from '../types.js';
import {
  extractCodexAsyncQuestions,
  extractCodexBlockingQuestions,
  formatAppServerToolEnd,
  formatAppServerToolStart,
  normalizeAppServerTokenUsage,
  toCodexAppServerSandboxPolicy,
  type BlockingQuestionMapping,
} from './protocol-mappers.js';

export interface CodexAppServerSessionOptions {
  ctx: AdapterRunContext;
  prompt: string;
  model?: string;
  reasoningEffort?: string;
  sandboxMode: CodexSandboxMode;
  env: NodeJS.ProcessEnv;
  spawnAppServer?: CodexAppServerSpawner;
}

export interface CodexSessionRuntimeState {
  readonly options: CodexAppServerSessionOptions;
  nextRpcId: number;
  threadId: string;
  activeTurnId: string;
  settled: boolean;
  text: string;
  failure: string;
  lastSummaryKey: string;
  readonly summarySeenForItem: Set<string>;
  readonly partial: Map<string, string>;
  readonly emitted: Map<string, string>;
  readonly startedTools: Map<string, string>;
  turnUsage?: TokenUsage;
  lastTotalUsageKey: string;
  pendingUserInput?: {
    rpcId: string | number;
    mapping: BlockingQuestionMapping[];
  };
  readonly pendingRpcs: Map<
    number,
    { resolve: (result: JsonObject) => void; reject: (err: Error) => void }
  >;
  send: (msg: JsonObject) => void;
  finishSuccess: () => void;
  finishError: (err: Error) => void;
  appendAgentText: (itemId: string, delta: string) => void;
}

export function handleAppServerServerRequest(
  state: CodexSessionRuntimeState,
  rpcId: string | number,
  method: string,
  params: JsonObject,
): void {
  const { ctx } = state.options;
  if (method === 'item/tool/requestUserInput') {
    const parsed = extractCodexBlockingQuestions(
      params,
      firstString(params.itemId, String(rpcId)),
    );
    if (!parsed) {
      state.send({ id: rpcId, result: { answers: {} } });
      return;
    }
    state.pendingUserInput = { rpcId, mapping: parsed.mapping };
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
        if (state.settled) return;
        const decision = isLegacy
          ? approved
            ? 'approved'
            : { denied: { rejection: 'Not approved by l2y' } }
          : approved
            ? 'accept'
            : 'decline';
        state.send({ id: rpcId, result: { decision } });
      })
      .catch(() => {
        if (state.settled) return;
        state.send({
          id: rpcId,
          result: {
            decision: isLegacy ? { denied: { rejection: 'Approval cancelled' } } : 'decline',
          },
        });
      });
    return;
  }

  state.send({
    id: rpcId,
    error: { code: -32601, message: `Unsupported server request: ${method}` },
  });
}

function handleAppServerNotification(
  state: CodexSessionRuntimeState,
  method: string,
  params: JsonObject,
): void {
  const { ctx } = state.options;
  switch (method) {
    case 'turn/started': {
      const turnId = firstString(object(params.turn).id, params.turnId);
      if (turnId) state.activeTurnId = turnId;
      ctx.telemetry?.markRequestStart();
      break;
    }
    case 'item/agentMessage/delta': {
      ctx.telemetry?.markModelActivity();
      const itemId = firstString(params.itemId);
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (!delta) break;
      const nextRaw = (state.partial.get(itemId) ?? '') + delta;
      state.partial.set(itemId, nextRaw);
      const lastLine = nextRaw.slice(nextRaw.lastIndexOf('\n') + 1);
      if (couldBeCodexDirectivePrefix(lastLine)) break;
      const sanitized = stripCodexDirectives(nextRaw);
      const already = state.emitted.get(itemId) ?? '';
      if (sanitized.length > already.length && sanitized.startsWith(already)) {
        const chunk = sanitized.slice(already.length);
        state.emitted.set(itemId, sanitized);
        state.appendAgentText(itemId, chunk);
      }
      break;
    }
    case 'item/reasoning/summaryTextDelta': {
      ctx.telemetry?.markModelActivity();
      const itemId = firstString(params.itemId);
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (!delta) break;
      if (itemId) state.summarySeenForItem.add(itemId);
      const summaryKey = `${itemId}:${String(params.summaryIndex ?? 0)}`;
      const prefix = state.lastSummaryKey && state.lastSummaryKey !== summaryKey ? '\n\n' : '';
      state.lastSummaryKey = summaryKey;
      ctx.emit({ type: 'reasoning_delta', delta: `${prefix}${delta}` });
      break;
    }
    case 'item/reasoning/textDelta': {
      ctx.telemetry?.markModelActivity();
      const itemId = firstString(params.itemId);
      if (itemId && state.summarySeenForItem.has(itemId)) break;
      const delta = typeof params.delta === 'string' ? params.delta : '';
      if (delta) ctx.emit({ type: 'reasoning_delta', delta });
      break;
    }
    case 'item/started': {
      const item = object(params.item);
      const itemId = firstString(item.id, params.itemId);
      const started = formatAppServerToolStart(item);
      if (started && itemId) {
        state.startedTools.set(itemId, started.toolName);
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
          state.startedTools.get(itemId)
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
        const already = state.emitted.get(itemId) ?? state.emitted.get('') ?? '';
        state.partial.delete(itemId);
        state.partial.delete('');
        state.emitted.delete(itemId);
        state.emitted.delete('');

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
        state.appendAgentText(itemId, remaining);
        break;
      }

      if (itemType === 'plan') {
        const planText = stripCodexDirectives(firstString(item.text)).trim();
        if (planText && !state.text.includes(planText)) {
          state.appendAgentText(itemId, planText);
        }
        break;
      }

      const ended = formatAppServerToolEnd(item);
      if (ended && itemId) {
        if (!state.startedTools.has(itemId)) {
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
          state.startedTools.delete(itemId);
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
      if (!state.activeTurnId) break;
      const turnId = firstString(params.turnId);
      if (turnId && turnId !== state.activeTurnId) break;
      const tokenUsage = object(params.tokenUsage);
      const totalKey = JSON.stringify(tokenUsage.total ?? {});
      if (totalKey !== '{}' && totalKey === state.lastTotalUsageKey) break;
      if (totalKey !== '{}') state.lastTotalUsageKey = totalKey;

      const stepUsage = normalizeAppServerTokenUsage(
        tokenUsage.last,
        tokenUsage.modelContextWindow,
      );
      if (stepUsage) {
        state.turnUsage = state.turnUsage ? addTokenUsage(state.turnUsage, stepUsage) : stepUsage;
        ctx.emit({ type: 'usage_updated', usage: state.turnUsage });
      }
      break;
    }
    case 'error': {
      if (params.willRetry === false) {
        state.failure = firstString(object(params.error).message, params.message, 'Codex turn failed');
      }
      break;
    }
    case 'turn/completed': {
      const turn = object(params.turn);
      const turnId = firstString(turn.id, params.turnId);
      if (turnId && state.activeTurnId && turnId !== state.activeTurnId) break;
      const status = firstString(turn.status);
      if (status === 'failed') {
        const msgText = firstString(object(turn.error).message, state.failure, 'Codex turn failed');
        state.finishError(new Error(msgText));
      } else {
        state.finishSuccess();
      }
      break;
    }
  }
}

export function handleAppServerMessage(state: CodexSessionRuntimeState, msg: JsonObject): void {
  const { ctx, prompt, model, reasoningEffort, sandboxMode } = state.options;
  const hasMethod = typeof msg.method === 'string';
  const hasId = msg.id !== undefined && msg.id !== null;

  // 1. JSON-RPC responses to our outgoing requests
  if (!hasMethod && hasId) {
    const rpcId = Number(msg.id);
    const pending = Number.isInteger(rpcId) ? state.pendingRpcs.get(rpcId) : undefined;
    if (pending) {
      state.pendingRpcs.delete(rpcId);
      if (msg.error) {
        pending.reject(new Error(firstString(object(msg.error).message, 'codex app-server request failed')));
      } else {
        pending.resolve(object(msg.result));
      }
      return;
    }

    if (msg.id === 1) {
      if (msg.error) {
        state.finishError(new Error(firstString(object(msg.error).message, 'codex app-server initialize failed')));
        return;
      }
      state.send({ method: 'initialized', params: {} });
      const resumeId = ctx.task.externalSessionId;
      if (resumeId) {
        state.send({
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
        state.send({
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
        state.finishError(
          new Error(firstString(object(msg.error).message, 'codex thread initialization failed')),
        );
        return;
      }
      const result = object(msg.result);
      const thread = object(result.thread);
      const boundId = firstString(thread.id, thread.sessionId, ctx.task.externalSessionId);
      if (boundId) {
        state.threadId = boundId;
        ctx.emit({ type: 'session_bound', externalSessionId: boundId });
      }
      const resolvedModel = firstString(result.model, model);
      const resolvedProvider = firstString(result.modelProvider, 'openai');
      if (resolvedModel || resolvedProvider) {
        ctx.telemetry?.setModel(resolvedModel || undefined, resolvedProvider || undefined);
      }
      ctx.telemetry?.markRequestStart();
      state.nextRpcId = 4;
      state.send({
        id: 3,
        method: 'turn/start',
        params: {
          threadId: state.threadId,
          input: [{ type: 'text', text: prompt }],
          cwd: ctx.task.workspacePath,
          ...(model ? { model } : {}),
          ...(reasoningEffort ? { effort: reasoningEffort } : {}),
          approvalPolicy: 'never',
          sandboxPolicy: toCodexAppServerSandboxPolicy(sandboxMode, ctx.task.workspacePath),
        },
      });
      return;
    }

    if (msg.id === 3) {
      if (msg.error) {
        state.finishError(new Error(firstString(object(msg.error).message, 'codex turn/start failed')));
        return;
      }
      const turn = object(object(msg.result).turn);
      const turnId = firstString(turn.id);
      if (turnId) {
        state.activeTurnId = turnId;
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
    if (params.threadId && state.threadId && params.threadId !== state.threadId) {
      state.send({ id: rpcId, error: { code: -32000, message: 'Mismatched threadId' } });
      return;
    }
    handleAppServerServerRequest(state, rpcId, method, params);
    return;
  }

  // 3. Notifications
  if (params.threadId && state.threadId && params.threadId !== state.threadId) {
    return;
  }

  handleAppServerNotification(state, method, params);
}
