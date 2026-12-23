import { createReadStream } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { TeamworkTranscriptResponse, TeamworkTranscriptStep, TeamworkTranscriptToolCall } from '@l2y/shared';
import { AGY_UUID_RE, asNonEmptyString, isInsideDir, safeRealDir, safeRealFileInside } from './io.js';
import { getTopology } from './topology.js';

const MAX_TRANSCRIPT_BYTES = 24 * 1024 * 1024;
const MAX_TRANSCRIPT_FIELD_CHARS = 4000;
const MAX_BACKTRACK = 24;

function capTranscriptText(text: string | undefined, full: boolean): string | undefined {
  if (!text) return undefined;
  if (full || text.length <= MAX_TRANSCRIPT_FIELD_CHARS) return text;
  return `${text.slice(0, MAX_TRANSCRIPT_FIELD_CHARS)}\n… (已截断，共 ${text.length} 字符)`;
}

function unwrapAgyArgValue(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith('{') && trimmed.endsWith('}'))
    || (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return raw;
    }
  }
  return raw;
}

function truncateInline(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 1)}…` : compact;
}

function formatToolCallArgsPreview(toolName: string, rawArgs: unknown): string | undefined {
  if (rawArgs === undefined || rawArgs === null) return undefined;
  const unwrappedTop = unwrapAgyArgValue(rawArgs);
  if (typeof unwrappedTop === 'string') {
    const trimmed = unwrappedTop.trim();
    return trimmed ? truncateInline(trimmed, 220) : undefined;
  }
  if (!unwrappedTop || typeof unwrappedTop !== 'object' || Array.isArray(unwrappedTop)) {
    try {
      return truncateInline(JSON.stringify(unwrappedTop), 220);
    } catch {
      return undefined;
    }
  }

  const record: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(unwrappedTop as Record<string, unknown>)) {
    record[k] = unwrapAgyArgValue(v);
  }

  const lowerName = toolName.toLowerCase();
  if (lowerName === 'run_command' || lowerName === 'bash' || lowerName === 'shell' || lowerName === 'exec_command') {
    const cmd = asNonEmptyString(record.CommandLine) ?? asNonEmptyString(record.command) ?? asNonEmptyString(record.cmd);
    const summary = asNonEmptyString(record.toolSummary);
    if (cmd) {
      return truncateInline(summary ? `${summary} · ${cmd}` : cmd, 200);
    }
  }

  const filePath =
    asNonEmptyString(record.Path)
    ?? asNonEmptyString(record.path)
    ?? asNonEmptyString(record.TargetFile)
    ?? asNonEmptyString(record.file_path);
  if (filePath) {
    const startLine = record.StartLine ?? record.start_line;
    const endLine = record.EndLine ?? record.end_line;
    const lineRange =
      startLine !== undefined || endLine !== undefined
        ? `:L${startLine ?? ''}-${endLine ?? ''}`
        : '';
    const edits = Array.isArray(record.Edits)
      ? record.Edits
      : Array.isArray(record.ReplacementChunks)
        ? record.ReplacementChunks
        : undefined;
    const editSuffix = edits && edits.length > 0 ? ` (${edits.length} 处编辑)` : '';
    return truncateInline(`${filePath}${lineRange}${editSuffix}`, 220);
  }

  if (lowerName === 'send_message') {
    const recipient = asNonEmptyString(record.Recipient) ?? asNonEmptyString(record.recipient) ?? '';
    const msg = asNonEmptyString(record.Message) ?? asNonEmptyString(record.message) ?? '';
    const firstLine = msg.split(/\r?\n/, 1)[0] ?? '';
    const label = [recipient ? `→ ${recipient.slice(0, 8)}` : '', firstLine].filter(Boolean).join(' · ');
    if (label) return truncateInline(label, 180);
  }

  if (lowerName === 'invoke_subagent') {
    const role = asNonEmptyString(record.Role) ?? asNonEmptyString(record.role);
    const typeName = asNonEmptyString(record.TypeName) ?? asNonEmptyString(record.typeName);
    if (role || typeName) {
      return truncateInline(role && typeName ? `${role} (${typeName})` : (role ?? typeName!), 180);
    }
  }

  const parts: string[] = [];
  for (const [key, val] of Object.entries(record)) {
    if (val === undefined || val === null || val === '') continue;
    if (typeof val === 'string') {
      parts.push(`${key}=${truncateInline(val, 80)}`);
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      parts.push(`${key}=${String(val)}`);
    } else if (Array.isArray(val)) {
      parts.push(`${key}=[${val.length}]`);
    } else {
      parts.push(`${key}={…}`);
    }
  }
  if (parts.length > 0) return truncateInline(parts.join(', '), 220);

  try {
    return truncateInline(JSON.stringify(record), 220);
  } catch {
    return undefined;
  }
}

function summarizeTranscriptToolCalls(raw: unknown): TeamworkTranscriptToolCall[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: TeamworkTranscriptToolCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = asNonEmptyString(obj.name);
    if (!name) continue;
    const argsPreview = formatToolCallArgsPreview(name, obj.args);
    out.push({ name, ...(argsPreview ? { argsPreview } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

async function* readRecords(logsDir: string, name: string): AsyncGenerator<Record<string, unknown>> {
  const file = await safeRealFileInside(logsDir, path.join(logsDir, name));
  if (!file?.size || file.size > MAX_TRANSCRIPT_BYTES) return;
  // Freeze the byte range even if AGY appends more steps during this request.
  const input = createReadStream(file.path, { end: file.size - 1 });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      try {
        const record: unknown = JSON.parse(line);
        if (record && typeof record === 'object' && !Array.isArray(record)) {
          yield record as Record<string, unknown>;
        }
      } catch {
        // Ignore malformed records and an unfinished trailing line.
      }
    }
  } catch {
    // Logs may disappear while the session is being cleaned up.
  } finally {
    input.on('error', () => {});
    lines.close();
    input.destroy();
  }
}

export async function readTeamworkAgentTranscript(
  agyHomeDir: string,
  rootSessionId: string | undefined,
  convId: string,
  options: { afterStep?: number; limit?: number; fullStepIndex?: number } = {},
): Promise<TeamworkTranscriptResponse | null> {
  if (!rootSessionId || !AGY_UUID_RE.test(rootSessionId) || !AGY_UUID_RE.test(convId)) return null;
  const topo = await getTopology(agyHomeDir, rootSessionId);
  if (!topo) return null;
  const { realBrainRoot } = topo;
  const node = topo.byId.get(convId.toLowerCase());
  if (!node) return null;

  const logsDir = await safeRealDir(path.join(realBrainRoot, node.conversationId, '.system_generated', 'logs'));
  const safeLogsDir = logsDir && isInsideDir(realBrainRoot, logsDir) ? logsDir : null;
  const { afterStep, fullStepIndex } = options;
  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 60)));
  let totalSteps = 0;
  let hasMore = false;
  const windowRecords: Array<{ rec: Record<string, unknown>; stepIndex: number }> = [];
  if (safeLogsDir) {
    for await (const rec of readRecords(safeLogsDir, 'transcript.jsonl')) {
      const stepIndex = typeof rec.step_index === 'number' ? rec.step_index : totalSteps;
      totalSteps++;
      if (afterStep !== undefined) {
        if (stepIndex <= afterStep) continue;
        if (windowRecords.length >= limit) {
          hasMore = true;
          continue; // Count remaining records without retaining them.
        }
      } else if (windowRecords.length === limit + MAX_BACKTRACK) {
        windowRecords.shift();
      }
      windowRecords.push({ rec, stepIndex });
    }
  }
  if (afterStep === undefined) {
    let start = Math.max(0, windowRecords.length - limit);
    while (start > 0 && asNonEmptyString(windowRecords[start].rec.type) === 'GENERIC') start--;
    windowRecords.splice(0, start);
    hasMore = totalSteps > windowRecords.length;
  }

  let fullLineRecord: Record<string, unknown> | undefined;
  if (safeLogsDir && fullStepIndex !== undefined && windowRecords.some(({ stepIndex }) => stepIndex === fullStepIndex)) {
    for await (const record of readRecords(safeLogsDir, 'transcript_full.jsonl')) {
      if (record.step_index === fullStepIndex) {
        fullLineRecord = record;
        break;
      }
    }
  }

  const steps: TeamworkTranscriptStep[] = windowRecords.map(({ rec, stepIndex }) => {
    const isFull = fullStepIndex !== undefined && stepIndex === fullStepIndex;
    const sourceRec = isFull && fullLineRecord ? fullLineRecord : rec;
    const toolCalls = summarizeTranscriptToolCalls(sourceRec.tool_calls);
    const thinking = capTranscriptText(
      typeof sourceRec.thinking === 'string' ? sourceRec.thinking : undefined,
      isFull,
    );
    const content = capTranscriptText(
      typeof sourceRec.content === 'string'
        ? sourceRec.content
        : typeof sourceRec.response === 'string'
          ? sourceRec.response
          : undefined,
      isFull,
    );
    const hasTruncatedFields =
      Array.isArray(rec.truncated_fields) && rec.truncated_fields.length > 0;

    return {
      stepIndex,
      type: asNonEmptyString(rec.type) ?? 'UNKNOWN',
      ...(asNonEmptyString(rec.source) ? { source: asNonEmptyString(rec.source) } : {}),
      ...(asNonEmptyString(rec.status) ? { status: asNonEmptyString(rec.status) } : {}),
      ...(asNonEmptyString(rec.created_at) ? { createdAt: asNonEmptyString(rec.created_at) } : {}),
      ...(asNonEmptyString(rec.model) ? { model: asNonEmptyString(rec.model) } : {}),
      ...(thinking ? { thinking } : {}),
      ...(content ? { content } : {}),
      ...(toolCalls ? { toolCalls } : {}),
      ...(typeof rec.input_tokens === 'number' && Number.isFinite(rec.input_tokens)
        ? { inputTokens: Math.max(0, Math.round(rec.input_tokens)) }
        : {}),
      ...(typeof rec.output_tokens === 'number' && Number.isFinite(rec.output_tokens)
        ? { outputTokens: Math.max(0, Math.round(rec.output_tokens)) }
        : {}),
      ...(typeof rec.cache_read_tokens === 'number' && Number.isFinite(rec.cache_read_tokens)
        ? { cacheReadTokens: Math.max(0, Math.round(rec.cache_read_tokens)) }
        : {}),
      ...(typeof rec.exit_code === 'number' && Number.isFinite(rec.exit_code)
        ? { exitCode: Math.round(rec.exit_code) }
        : {}),
      ...(hasTruncatedFields ? { hasTruncatedFields: true } : {}),
    };
  });

  return {
    conversationId: node.conversationId,
    role: node.role,
    ...(node.typeName ? { typeName: node.typeName } : {}),
    totalSteps,
    steps,
    hasMore,
  };
}
