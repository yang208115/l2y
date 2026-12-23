const LARGE_INPUT_BODY_KEYS = new Set(['content', 'oldText', 'newText', 'Target', 'Replacement', 'diff']);
const IGNORED_SHELL_INPUT_KEYS = new Set(['WaitMsBeforeAsync', 'NotificationTimeoutSeconds', 'IsDaemon']);
const SHELL_TOOL_NAMES = new Set(['run_command', 'command_execution', 'shell', 'bash', 'exec_command']);
const COMMAND_TOOL_REGEX = /(?:^|_)(?:run_command|command_execution|bash|shell|exec_command)(?:_|$)/i;

export function isShellToolName(toolName: string): boolean {
  return SHELL_TOOL_NAMES.has(toolName) || COMMAND_TOOL_REGEX.test(toolName);
}

export const MAX_TOOL_OUTPUT_CHARS = 4000;
export const MAX_TOOL_INPUT_DETAIL_CHARS = 32_000;
export const MAX_PERSISTED_SUBAGENT_OUTPUT_CHARS = 400;
export const MAX_PERSISTED_SUBAGENT_CALLS = 120;

export const SUBAGENT_TOOL_CALL_ID_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;

export function parseSubagentToolCallId(
  toolCallId: string,
): { subagentConversationId: string; rawCallId: string } | null {
  const match = SUBAGENT_TOOL_CALL_ID_RE.exec(toolCallId);
  if (!match) return null;
  return { subagentConversationId: match[1], rawCallId: match[2] };
}

export function isSubagentToolCall(call: {
  toolCallId: string;
  subagent?: unknown;
}): boolean {
  return Boolean(call.subagent) || parseSubagentToolCallId(call.toolCallId) !== null;
}

export function slimPersistedToolCall<
  T extends {
    toolCallId: string;
    subagent?: unknown;
    inputDetail?: string;
    outputSummary?: string;
  },
>(call: T): T {
  if (!isSubagentToolCall(call)) return call;
  const { inputDetail: _omitted, ...rest } = call;
  const next = rest as T;
  if (typeof next.outputSummary === 'string' && next.outputSummary.length > MAX_PERSISTED_SUBAGENT_OUTPUT_CHARS) {
    return {
      ...next,
      outputSummary: truncateToolOutput(next.outputSummary, MAX_PERSISTED_SUBAGENT_OUTPUT_CHARS),
    };
  }
  return next;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function reasoningTranslationKey(content: string): string {
  return `reasoning:${fnv1aHex(content)}:${content.length}`;
}

export function planTranslationKey(toolCallId: string): string {
  return `plan:${toolCallId}`;
}

export function titleTranslationKey(roomId: string): string {
  return `title:${roomId}`;
}

/** Normalize line endings and keep the tail of a tool output within maxChars. */
export function truncateToolOutput(text: string, maxChars = MAX_TOOL_OUTPUT_CHARS): string {
  const normalized = text.replace(/\r+\n/g, '\n').replace(/\r+$/g, '');
  if (normalized.length <= maxChars) return normalized;
  const omitted = normalized.length - maxChars;
  return `... (前 ${omitted} 字符已省略)\n${normalized.slice(-maxChars)}`;
}

/** Summarize Codex `file_change` / `fileChange` entry lists concisely without exposing full diffs. */
export function summarizeFileChanges(changes: readonly unknown[]): string | undefined {
  if (changes.length === 0) return undefined;
  const entries: string[] = [];
  for (const raw of changes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const item = raw as Record<string, unknown>;
    if (typeof item.path !== 'string' || !item.path.trim()) return undefined;
    let kind = '';
    if (typeof item.kind === 'string') {
      kind = item.kind.trim();
    } else if (item.kind && typeof item.kind === 'object' && !Array.isArray(item.kind)) {
      const k = (item.kind as Record<string, unknown>).type;
      if (typeof k === 'string') kind = k.trim();
    }
    entries.push(kind ? `${kind} ${item.path.trim()}` : item.path.trim());
  }
  const head = entries.slice(0, 3).join(', ');
  const combined = entries.length > 3 ? `${head} (+${entries.length - 3})` : head;
  return combined.length > 240 ? `${combined.slice(0, 239)}…` : combined;
}

function sanitizeDetailEntry(value: unknown, isShellTool: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDetailEntry(item, false));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const record = value as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const [key, itemVal] of Object.entries(record)) {
    if (itemVal === undefined || itemVal === null || itemVal === '') continue;
    if (isShellTool && IGNORED_SHELL_INPUT_KEYS.has(key)) continue;
    if (LARGE_INPUT_BODY_KEYS.has(key) && typeof itemVal === 'string' && itemVal.length > 2000) {
      cleaned[key] = `<${itemVal.length} chars>`;
    } else if (key === 'changes' && Array.isArray(itemVal)) {
      cleaned[key] = itemVal.map((entry) => sanitizeDetailEntry(entry, false));
    } else {
      cleaned[key] = itemVal;
    }
  }
  return cleaned;
}

/** Summarize tool arguments concisely for timeline/trace display without duplicating large file bodies. */
export function summarizeToolInput(input: unknown, toolName?: string): string | undefined {
  if (input === null || input === undefined) return undefined;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    return trimmed ? trimmed.slice(0, 200) : undefined;
  }
  if (Array.isArray(input)) {
    const fileSummary = summarizeFileChanges(input);
    if (fileSummary) return fileSummary;
    if (input.length === 0) return undefined;
    if (input.every((item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')) {
      const joined = input.map((item) => String(item).replace(/\s+/g, ' ').trim()).filter(Boolean).join(', ');
      if (!joined) return undefined;
      return joined.length > 240 ? `${joined.slice(0, 239)}…` : joined;
    }
    try {
      const serialized = JSON.stringify(input);
      if (serialized) {
        return serialized.length > 240 ? `${serialized.slice(0, 239)}…` : serialized;
      }
    } catch {
      /* Fall back to item count summary. */
    }
    return `[${input.length} items]`;
  }
  if (typeof input !== 'object') {
    return String(input).slice(0, 200);
  }

  const record = input as Record<string, unknown>;
  if (toolName === 'delegate_agent') {
    const agent = typeof record.agent === 'string' ? record.agent.trim() : '';
    const role = typeof record.role === 'string' ? record.role.trim() : '';
    const task = typeof record.task === 'string' ? record.task.replace(/\s+/g, ' ').trim() : '';
    const tools = Array.isArray(record.tools) ? record.tools : undefined;
    const prefix = agent
      ? `@${agent.replace(/^@+/, '')}`
      : role
        ? `[${role}]`
        : '[临时子智能体]';
    const toolsSuffix = tools ? ` (${tools.length} 工具)` : '';
    const combined = task ? `${prefix} ${task}${toolsSuffix}` : `${prefix}${toolsSuffix}`;
    return combined.length > 240 ? `${combined.slice(0, 239)}…` : combined;
  }

  const rawCommand = record.CommandLine ?? record.command ?? record.cmd;
  const normalizedCommand =
    typeof rawCommand === 'string'
      ? rawCommand
      : Array.isArray(rawCommand) && rawCommand.length > 0 && rawCommand.every((part) => typeof part === 'string')
        ? rawCommand.join(' ')
        : undefined;
  if (typeof normalizedCommand === 'string' && normalizedCommand.trim()) {
    const compactCmd = normalizedCommand.replace(/\s+/g, ' ').trim();
    const rawSummary = typeof record.toolSummary === 'string' ? record.toolSummary.replace(/\s+/g, ' ').trim() : '';
    const combined = rawSummary ? `${rawSummary} · ${compactCmd}` : compactCmd;
    return combined.length > 240 ? `${combined.slice(0, 239)}…` : combined;
  }

  if (Array.isArray(record.changes)) {
    const fileSummary = summarizeFileChanges(record.changes);
    if (fileSummary) return fileSummary;
  }

  const isShellTool = Boolean(toolName && isShellToolName(toolName));
  const parts: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || value === null || value === '') continue;
    if (isShellTool && IGNORED_SHELL_INPUT_KEYS.has(key)) continue;
    if (LARGE_INPUT_BODY_KEYS.has(key) && typeof value === 'string') {
      parts.push(`${key}=<${value.length} chars>`);
    } else if (typeof value === 'string') {
      const compact = value.replace(/\s+/g, ' ').trim();
      if (!compact) continue;
      parts.push(`${key}=${JSON.stringify(compact.length > 80 ? `${compact.slice(0, 80)}…` : compact)}`);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      parts.push(`${key}=${String(value)}`);
    } else if (Array.isArray(value)) {
      parts.push(`${key}=[${value.length} items]`);
    } else {
      parts.push(`${key}={…}`);
    }
  }

  if (parts.length === 0) return undefined;
  const joined = parts.join(', ');
  return joined.length > 240 ? `${joined.slice(0, 239)}…` : joined;
}

function capInputDetail(text: string, maxChars = MAX_TOOL_INPUT_DETAIL_CHARS): string {
  const normalized = text.replace(/\r+\n/g, '\n').replace(/\r+$/g, '').trim();
  if (normalized.length <= maxChars) return normalized;
  const omitted = normalized.length - maxChars;
  return `${normalized.slice(0, maxChars)}\n... (后 ${omitted} 字符已省略)`;
}

/** Extract the full, untruncated command or tool arguments for dedicated detail modal inspection. */
export function extractToolInputDetail(input: unknown, toolName?: string): string | undefined {
  if (input === null || input === undefined) return undefined;
  if (typeof input === 'string') {
    const detail = capInputDetail(input);
    return detail || undefined;
  }
  if (Array.isArray(input)) {
    if (input.length === 0) return undefined;
    try {
      const cleaned = sanitizeDetailEntry(input, false);
      const serialized = JSON.stringify(cleaned, null, 2);
      const detail = capInputDetail(serialized);
      return detail || undefined;
    } catch {
      return undefined;
    }
  }
  if (typeof input !== 'object') {
    const detail = capInputDetail(String(input));
    return detail || undefined;
  }

  const record = input as Record<string, unknown>;
  const rawCommand = record.CommandLine ?? record.command ?? record.cmd;
  if (typeof rawCommand === 'string' && rawCommand.trim()) {
    const detail = capInputDetail(rawCommand);
    return detail || undefined;
  }
  if (
    Array.isArray(rawCommand) &&
    rawCommand.length > 0 &&
    rawCommand.every((part) => typeof part === 'string')
  ) {
    const detail = capInputDetail(rawCommand.join(' '));
    return detail || undefined;
  }

  const isShellTool = Boolean(toolName && isShellToolName(toolName));
  const cleaned = sanitizeDetailEntry(record, isShellTool) as Record<string, unknown>;
  if (Object.keys(cleaned).length === 0) return undefined;
  try {
    const serialized = JSON.stringify(cleaned, null, 2);
    const detail = capInputDetail(serialized);
    return detail || undefined;
  } catch {
    return undefined;
  }
}
