import { truncateToolOutput, type AgentEvent } from '@l2y/shared';
import { firstString, object, type JsonObject } from './process.js';

const tools = new Set([
  'command_execution', 'mcp_tool_call', 'tool_call', 'function_call',
  'file_change', 'web_search', 'collab_tool_call',
]);

export class CodexStream {
  text = '';
  failure = '';
  private sessionId = '';
  private lastMessageId = '';
  private readonly partial = new Map<string, string>();

  constructor(private readonly emit: (event: AgentEvent) => void) {}

  accept(event: JsonObject): void {
    const id = firstString(event.thread_id, event.session_id);
    if (id && id !== this.sessionId) {
      this.sessionId = id;
      this.emit({ type: 'session_bound', externalSessionId: id });
    }

    const type = firstString(event.type);
    if (type === 'turn.failed' || type === 'error') {
      this.failure = firstString(event.message, object(event.error).message, event.error, 'Codex turn failed');
      return;
    }
    if (type === 'turn.completed') {
      // A transient connection error may have been retried successfully.
      this.failure = '';
      return;
    }

    const item = object(event.item);
    const kind = firstString(item.type);
    const itemId = firstString(item.id, event.item_id);
    const message = kind === 'agent_message' || kind === 'assistant_message';
    if (['agent_message_delta', 'assistant_message_delta', 'response.output_text.delta',
      'agent_message.delta', 'assistant_message.delta'].includes(type) ||
      (message && (type === 'item.updated' || type === 'item.delta'))) {
      const delta = typeof event.delta === 'string' ? event.delta : item.delta ?? object(event.delta).text;
      if (typeof delta === 'string') {
        this.partial.set(itemId, (this.partial.get(itemId) ?? '') + delta);
        this.append(itemId, delta);
      }
      return;
    }
    if ((message && type === 'item.completed') || type === 'agent_message' || type === 'assistant_message') {
      const text = firstString(item.text, event.text, event.message);
      const previous = this.partial.get(itemId) ?? this.partial.get('') ?? '';
      this.partial.delete(itemId);
      this.partial.delete('');
      this.append(itemId, text.startsWith(previous) ? text.slice(previous.length) : text);
      return;
    }

    if (!tools.has(kind)) return;
    const toolCallId = firstString(item.call_id, itemId);
    const toolName = firstString(item.tool, item.name, kind);
    if (type === 'item.started') {
      this.emit({
        type: 'tool_start', toolCallId, toolName,
        input: item.arguments ?? item.input ?? item.command ?? item.changes ?? item.query ?? {},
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
      this.emit({
        type: 'tool_end', toolCallId, toolName, isError,
        outputSummary: truncateToolOutput(firstString(object(item.error).message, item.error, item.aggregated_output,
          item.output, item.status, isError ? 'failed' : 'completed')),
      });
    }
  }

  private append(itemId: string, delta: string): void {
    if (!delta) return;
    if (itemId && this.lastMessageId && itemId !== this.lastMessageId) delta = '\n\n' + delta;
    if (itemId) this.lastMessageId = itemId;
    this.text += delta;
    this.emit({ type: 'text_delta', delta });
  }
}
