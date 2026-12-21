import {
  addTokenUsage,
  normalizeAgyTurnUsage,
  parseSubagentToolCallId,
  tokenUsageEquals,
  truncateToolOutput,
  type AgentSlashCommand,
  type SubagentOrigin,
  type TokenUsage,
} from '@l2y/shared';
import { firstString, object, type JsonObject } from '../process.js';
import type { AdapterRunContext } from '../types.js';
import {
  extractAskQuestions,
  extractExitPlan,
  extractPlanSteps,
  extractToolOutput,
  optionId,
  parseAcpAvailableCommands,
  type AcpOptions,
} from './constants-and-parsers.js';
import type { RpcId } from './rpc-transport.js';

export interface AcpSessionState {
  ctx: Pick<AdapterRunContext, 'task' | 'emit' | 'requestApproval' | 'signal' | 'telemetry'>;
  options: AcpOptions;
  readonly permissions: Set<RpcId>;
  readonly tools: Map<string, string>;
  readonly emittedQuestions: Set<string>;
  readonly emittedPlanExits: Map<string, string>;
  readonly finishedTools: Set<string>;
  backgroundMode?: boolean;
  sessionId: string;
  lastTextMessageId: string;
  reply: string;
  mode: string;
  settledUsage?: TokenUsage;
  inFlightTurnUsage?: TokenUsage;
  latestContextUsed?: number;
  latestContextSize?: number;
  lastEmittedUsage?: TokenUsage;
  availableCommands: AgentSlashCommand[];
  commandsReceived: boolean;
  commandsResolve?: () => void;
  deniedPermissionTools: string[];
  receivedTextAfterDeny: boolean;
  send: (message: JsonObject) => void;
}

export function emitAcpUsage(state: AcpSessionState): void {
  const base =
    state.settledUsage && state.inFlightTurnUsage
      ? addTokenUsage(state.settledUsage, state.inFlightTurnUsage)
      : (state.settledUsage ?? state.inFlightTurnUsage);
  if (!base) return;
  const usage: TokenUsage = {
    ...base,
    ...(state.latestContextUsed !== undefined ? { contextUsed: state.latestContextUsed } : {}),
    ...(state.latestContextSize !== undefined ? { contextSize: state.latestContextSize } : {}),
  };
  if (tokenUsageEquals(usage, state.lastEmittedUsage)) return;
  state.lastEmittedUsage = usage;
  state.ctx.emit({ type: 'usage_updated', usage });
}

export function settleAcpPromptUsage(state: AcpSessionState, result: JsonObject): void {
  const parsed = normalizeAgyTurnUsage(result.usage, {
    used: state.latestContextUsed,
    size: state.latestContextSize,
  });
  if (!parsed) return;
  state.settledUsage = state.settledUsage ? addTokenUsage(state.settledUsage, parsed) : parsed;
  state.inFlightTurnUsage = undefined;
  emitAcpUsage(state);
}

function handleExitPlanMode(
  state: AcpSessionState,
  update: JsonObject,
  toolCallId: string,
  toolName: string,
  rawName: string,
): boolean {
  if (
    toolName !== 'exit_plan_mode' &&
    rawName !== 'exit_plan_mode' &&
    !(toolCallId && state.emittedPlanExits.has(toolCallId))
  ) {
    return false;
  }
  const id = toolCallId || `plan_exit_${state.emittedPlanExits.size + 1}`;
  const plan = extractExitPlan(update);
  const prev = state.emittedPlanExits.get(id);
  if (prev === undefined || (plan && plan !== prev)) {
    state.emittedPlanExits.set(id, plan);
    state.ctx.emit({ type: 'plan_exited', toolCallId: id, plan });
  }
  return true;
}

function resolveCallSubagent(state: AcpSessionState, toolCallId: string): SubagentOrigin | undefined {
  const parsed = parseSubagentToolCallId(toolCallId);
  if (!parsed) return undefined;
  state.options.onSubagentActivity?.(state.sessionId, parsed.subagentConversationId);
  return (
    state.options.resolveSubagent?.(state.sessionId, parsed.subagentConversationId)
    ?? { conversationId: parsed.subagentConversationId }
  );
}

export function handleAcpSessionUpdate(state: AcpSessionState, update: JsonObject): void {
  const toolCallId = firstString(update.toolCallId);
  const toolName = firstString(update.name, state.tools.get(toolCallId), update.title, update.kind, 'tool');
  if (state.backgroundMode) {
    if (update.sessionUpdate === 'available_commands_update') {
      state.availableCommands = parseAcpAvailableCommands(update.availableCommands);
      state.commandsReceived = true;
      state.commandsResolve?.();
      state.options.onAvailableCommands?.(state.availableCommands);
    } else if (update.sessionUpdate === 'current_mode_update') {
      state.mode = firstString(update.currentModeId, state.mode);
    } else if (
      (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
      && toolCallId
    ) {
      resolveCallSubagent(state, toolCallId);
    }
    return;
  }
  switch (update.sessionUpdate) {
    case 'available_commands_update': {
      state.availableCommands = parseAcpAvailableCommands(update.availableCommands);
      state.commandsReceived = true;
      state.commandsResolve?.();
      state.options.onAvailableCommands?.(state.availableCommands);
      break;
    }
    case 'current_mode_update':
      state.mode = firstString(update.currentModeId, state.mode);
      break;
    case 'usage_update': {
      if (typeof update.used === 'number' && Number.isFinite(update.used) && update.used > 0) {
        state.latestContextUsed = Math.round(update.used);
      }
      if (typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0) {
        state.latestContextSize = Math.round(update.size);
      }
      const turnUsage = object(object(update._meta).antigravity).turnUsage;
      const parsed = normalizeAgyTurnUsage(turnUsage, {
        used: update.used,
        size: update.size,
      });
      if (parsed) {
        if (state.inFlightTurnUsage && parsed.totalTokens < state.inFlightTurnUsage.totalTokens) {
          state.settledUsage = state.settledUsage
            ? addTokenUsage(state.settledUsage, state.inFlightTurnUsage)
            : state.inFlightTurnUsage;
        }
        state.inFlightTurnUsage = parsed;
        emitAcpUsage(state);
      }
      break;
    }
    case 'agent_thought_chunk': {
      const { text } = object(update.content);
      if (typeof text === 'string' && text) {
        state.ctx.emit({ type: 'reasoning_delta', delta: text });
      }
      break;
    }
    case 'agent_message_chunk': {
      const { text } = object(update.content);
      if (typeof text === 'string' && text) {
        if (state.deniedPermissionTools.length > 0) {
          state.receivedTextAfterDeny = true;
        }
        const messageId = firstString(update.messageId);
        const newSegment = Boolean(
          messageId && state.lastTextMessageId && messageId !== state.lastTextMessageId,
        );
        if (messageId) {
          state.lastTextMessageId = messageId;
        }
        state.reply += text;
        state.ctx.emit({
          type: 'text_delta',
          delta: text,
          ...(newSegment ? { newSegment: true } : {}),
        });
      }
      break;
    }
    case 'tool_call': {
      const rawName = firstString(update.name);
      if (toolName === 'ask_question' || rawName === 'ask_question') {
        const prompt = extractAskQuestions(update, toolCallId);
        if (prompt && !state.emittedQuestions.has(prompt.toolCallId)) {
          state.emittedQuestions.add(prompt.toolCallId);
          state.ctx.emit({ type: 'questions_asked', prompt });
        }
        break;
      }
      if (toolName === 'update_steps' || rawName === 'update_steps') {
        const steps = extractPlanSteps(update);
        if (steps) state.ctx.emit({ type: 'steps_updated', steps });
        break;
      }
      if (toolName === 'update_focus' || rawName === 'update_focus') {
        const focus = firstString(object(update.rawInput ?? update.args).focus);
        if (focus) state.ctx.emit({ type: 'status', status: 'running', detail: focus });
        break;
      }
      if (handleExitPlanMode(state, update, toolCallId, toolName, rawName)) break;
      if (toolCallId && state.finishedTools.has(toolCallId)) break;
      const subagent = resolveCallSubagent(state, toolCallId);
      const status = firstString(update.status);
      const isTerminal = ['completed', 'failed', 'finished'].includes(status);
      if (toolCallId && !isTerminal) {
        state.tools.set(toolCallId, toolName);
      }
      state.ctx.emit({
        type: 'tool_start',
        toolCallId,
        toolName,
        input: update.rawInput ?? update.args ?? {},
        ...(subagent ? { subagent } : {}),
      });
      if (isTerminal) {
        if (toolCallId) {
          state.tools.delete(toolCallId);
          state.finishedTools.add(toolCallId);
        }
        const extracted = extractToolOutput(update);
        state.ctx.emit({
          type: 'tool_end',
          toolCallId,
          toolName,
          isError: status === 'failed',
          outputSummary: truncateToolOutput(extracted || firstString(update.title, status)),
          ...(subagent ? { subagent } : {}),
        });
      } else {
        const liveOutput = extractToolOutput(update);
        if (liveOutput) {
          state.ctx.emit({
            type: 'tool_output',
            toolCallId,
            toolName,
            output: truncateToolOutput(liveOutput),
            mode: 'replace',
            ...(subagent ? { subagent } : {}),
          });
        }
      }
      break;
    }
    case 'tool_call_update': {
      const rawName = firstString(update.name);
      if (toolName === 'ask_question' || rawName === 'ask_question') {
        const prompt = extractAskQuestions(update, toolCallId);
        if (prompt && !state.emittedQuestions.has(prompt.toolCallId)) {
          state.emittedQuestions.add(prompt.toolCallId);
          state.ctx.emit({ type: 'questions_asked', prompt });
        }
        break;
      }
      if (toolName === 'update_steps' || rawName === 'update_steps') {
        const steps = extractPlanSteps(update);
        if (steps) state.ctx.emit({ type: 'steps_updated', steps });
        break;
      }
      if (toolName === 'update_focus' || rawName === 'update_focus') {
        const focus = firstString(object(update.rawInput ?? update.args).focus);
        if (focus) state.ctx.emit({ type: 'status', status: 'running', detail: focus });
        break;
      }
      if (handleExitPlanMode(state, update, toolCallId, toolName, rawName)) break;
      if (toolCallId && state.finishedTools.has(toolCallId)) break;
      const subagent = resolveCallSubagent(state, toolCallId);
      const status = firstString(update.status);
      if (!['completed', 'failed', 'finished'].includes(status)) {
        const liveOutput = extractToolOutput(update);
        if (liveOutput) {
          state.ctx.emit({
            type: 'tool_output',
            toolCallId,
            toolName,
            output: truncateToolOutput(liveOutput),
            mode: 'replace',
            ...(subagent ? { subagent } : {}),
          });
        }
        return;
      }
      if (toolCallId) {
        state.tools.delete(toolCallId);
        state.finishedTools.add(toolCallId);
      }
      const extracted = extractToolOutput(update);
      state.ctx.emit({
        type: 'tool_end',
        toolCallId,
        toolName,
        isError: status === 'failed',
        outputSummary: truncateToolOutput(extracted || firstString(update.title, status)),
        ...(subagent ? { subagent } : {}),
      });
    }
  }
}

export function replyAcpPermission(state: AcpSessionState, id: RpcId, selected?: string): void {
  if (!state.permissions.delete(id)) return;
  const outcome = selected ? { outcome: 'selected', optionId: selected } : { outcome: 'cancelled' };
  state.send({ id, result: { outcome } });
}

export async function handleAcpPermissionRequest(
  state: AcpSessionState,
  id: RpcId,
  params: JsonObject,
): Promise<void> {
  const { task, signal } = state.ctx;
  const tool = object(params.toolCall);
  const args = object(tool.args ?? tool.rawInput);
  const location = Array.isArray(tool.locations) ? object(tool.locations[0]).path : undefined;
  const options = Array.isArray(params.options) ? params.options.map(object) : [];
  const toolName = firstString(tool.name, tool.kind, tool.title, 'tool');
  const toolCallId = firstString(tool.toolCallId);
  const subagent = toolCallId ? resolveCallSubagent(state, toolCallId) : undefined;
  state.permissions.add(id);
  let selected = '';
  try {
    if (!signal.aborted && state.sessionId && (!params.sessionId || params.sessionId === state.sessionId)) {
      const approved = await state.ctx.requestApproval({
        roomId: task.roomId, taskId: task.id, agent: 'agy', toolName,
        description: firstString(args.CommandLine, args.command, args.cmd, args.Path, args.path,
          args.TargetFile, args.file_path, location, tool.title, toolName),
        payload: {
          toolCall: tool,
          options,
          mode: state.mode,
          ...(subagent ? { _subagent: subagent } : {}),
        },
      });
      if (!signal.aborted) {
        selected = optionId(options, approved);
        if (!approved) {
          state.deniedPermissionTools.push(toolName);
          state.receivedTextAfterDeny = false;
        }
      }
    }
  } catch {
    // A failed approval must still release the peer's pending RPC.
  }
  replyAcpPermission(state, id, selected);
}
