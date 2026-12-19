import {
  addTokenUsage,
  couldBeCodexDirectivePrefix,
  normalizeCodexUsage,
  stripCodexDirectives,
  summarizeFileChanges,
  truncateToolOutput,
  type AgentEvent,
  type TokenUsage,
} from '@l2y/shared';
import { extractCodexAsyncQuestions } from './codex-app-server.js';
import { firstString, object, type JsonObject } from './process.js';
import type { AdapterTelemetryHooks } from './types.js';

const tools = new Set([
  'command_execution', 'mcp_tool_call', 'tool_call', 'function_call',
  'file_change', 'web_search', 'collab_tool_call',
]);

export class CodexStream {
  text = '';
  failure = '';
  private usage?: TokenUsage;
  private sessionId = '';
  private lastMessageId = '';
  private readonly partial = new Map<string, string>();
  private readonly emitted = new Map<string, string>();

  constructor(
    private readonly emit: (event: AgentEvent) => void,
    private readonly telemetry?: AdapterTelemetryHooks,
  ) {}

  accept(event: JsonObject): void {
    const id = firstString(event.thread_id, event.session_id);
    if (id && id !== this.sessionId) {
      this.sessionId = id;
      this.emit({ type: 'session_bound', externalSessionId: id });
    }

    const type = firstString(event.type);
    if (type === 'thread.started' || type === 'turn.started') {
      this.telemetry?.markRequestStart();
      return;
    }
    if (type === 'turn.failed' || type === 'error') {
      this.failure = firstString(event.message, object(event.error).message, event.error, 'Codex turn failed');
      return;
    }
    if (type === 'turn.completed') {
      // A transient connection error may have been retried successfully.
      this.failure = '';
      const turnUsage = normalizeCodexUsage(event.usage);
      if (turnUsage) {
        this.usage = this.usage ? addTokenUsage(this.usage, turnUsage) : turnUsage;
        this.emit({ type: 'usage_updated', usage: this.usage });
      }
      return;
    }

    const item = object(event.item);
    const kind = firstString(item.type);
    if (type === 'reasoning.delta' || type === 'response.reasoning_summary_text.delta') {
      this.telemetry?.markModelActivity();
      return;
    }
    const itemId = firstString(item.id, event.item_id);
    const message = kind === 'agent_message' || kind === 'assistant_message';
    if (['agent_message_delta', 'assistant_message_delta', 'response.output_text.delta',
      'agent_message.delta', 'assistant_message.delta'].includes(type) ||
      (message && (type === 'item.updated' || type === 'item.delta'))) {
      const delta = typeof event.delta === 'string' ? event.delta : item.delta ?? object(event.delta).text;
      if (typeof delta === 'string') {
        const nextRaw = (this.partial.get(itemId) ?? '') + delta;
        this.partial.set(itemId, nextRaw);
        const lastLine = nextRaw.slice(nextRaw.lastIndexOf('\n') + 1);
        if (couldBeCodexDirectivePrefix(lastLine)) return;
        const sanitized = stripCodexDirectives(nextRaw);
        const already = this.emitted.get(itemId) ?? '';
        if (sanitized.length > already.length && sanitized.startsWith(already)) {
          const chunk = sanitized.slice(already.length);
          this.emitted.set(itemId, sanitized);
          this.append(itemId, chunk);
        }
      }
      return;
    }
    if ((message && type === 'item.completed') || type === 'agent_message' || type === 'assistant_message') {
      const asyncPrompt = extractCodexAsyncQuestions(item, itemId);
      if (asyncPrompt) {
        this.partial.delete(itemId);
        this.partial.delete('');
        this.emitted.delete(itemId);
        this.emitted.delete('');
        this.emit({ type: 'questions_asked', prompt: asyncPrompt });
        return;
      }
      const rawText = firstString(item.text, event.text, event.message);
      const sanitized = stripCodexDirectives(rawText);
      const already = this.emitted.get(itemId) ?? this.emitted.get('') ?? '';
      this.partial.delete(itemId);
      this.partial.delete('');
      this.emitted.delete(itemId);
      this.emitted.delete('');
      if (!sanitized) return;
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
      this.append(itemId, remaining);
      return;
    }

    if (!tools.has(kind)) return;
    const toolCallId = firstString(item.call_id, itemId);
    const toolName = firstString(item.tool, item.name, kind);
    if (type === 'item.started') {
      const input = kind === 'file_change' && item.changes !== undefined
        ? { changes: item.changes }
        : (item.arguments ?? item.input ?? item.command ?? item.changes ?? item.query ?? {});
      this.emit({
        type: 'tool_start', toolCallId, toolName,
        input,
      });
    } else if (type === 'item.updated' || type === 'item.delta') {
      const fullOutput = firstString(item.aggregated_output, item.output);
      if (fullOutput) {
        this.emit({
          type: 'tool_output',
          toolCallId,
          toolName,
          output: truncateToolOutput(fullOutput),
          mode: 'replace',
        });
      } else {
        const delta = typeof event.delta === 'string'
          ? event.delta
          : typeof item.delta === 'string'
            ? item.delta
            : firstString(object(event.delta).text);
        if (delta) {
          this.emit({
            type: 'tool_output',
            toolCallId,
            toolName,
            output: delta,
            mode: 'append',
          });
        }
      }
    } else if (type === 'item.completed' || type === 'item.failed') {
      const isError = type === 'item.failed' || item.status === 'failed' || Boolean(item.error) ||
        (typeof item.exit_code === 'number' && item.exit_code !== 0);
      const changesSummary = !isError && kind === 'file_change' && Array.isArray(item.changes)
        ? summarizeFileChanges(item.changes)
        : undefined;
      this.emit({
        type: 'tool_end', toolCallId, toolName, isError,
        outputSummary: truncateToolOutput(changesSummary || firstString(object(item.error).message, item.error, item.aggregated_output,
          item.output, item.status, isError ? 'failed' : 'completed')),
      });
    }
  }

  private append(itemId: string, delta: string): void {
    if (!delta) return;
    const newSegment = Boolean(itemId && this.lastMessageId && itemId !== this.lastMessageId);
    if (newSegment) delta = '\n\n' + delta;
    if (itemId) this.lastMessageId = itemId;
    this.text += delta;
    this.emit({
      type: 'text_delta',
      delta,
      ...(newSegment ? { newSegment: true } : {}),
    });
  }
}
