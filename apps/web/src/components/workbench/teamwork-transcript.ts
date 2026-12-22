import type { TeamworkAgentNode, TeamworkTranscriptStep } from '@l2y/shared';

export interface ParsedSystemMessage {
  senderId?: string;
  timestamp?: string;
  body: string;
  isServerRestartNotice: boolean;
}

export interface PairedToolCallItem {
  name: string;
  argsPreview?: string;
  output?: string;
  outputSummary?: string;
  exitCode?: number;
  outputStepIndex?: number;
  outputTruncated?: boolean;
}

export type TranscriptTimelineItem =
  | {
      kind: 'system_message';
      stepIndex: number;
      createdAt?: string;
      label: string;
      senderLabel?: string;
      isInitialPrompt: boolean;
      isNotice: boolean;
      body: string;
      snippet: string;
      hasTruncatedFields?: boolean;
    }
  | {
      kind: 'user_input';
      stepIndex: number;
      createdAt?: string;
      body: string;
    }
  | {
      kind: 'agent_turn';
      stepIndex: number;
      createdAt?: string;
      model?: string;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      thinking?: string;
      content?: string;
      toolCalls: PairedToolCallItem[];
      hasTruncatedFields?: boolean;
    }
  | {
      kind: 'standalone_tool_output';
      stepIndex: number;
      createdAt?: string;
      summary: string;
      output: string;
      exitCode?: number;
      hasTruncatedFields?: boolean;
    };

const SYSTEM_WRAPPER_RE =
  /^(?:The following is a <SYSTEM_MESSAGE>[^\n]*\n+)?<SYSTEM_MESSAGE>\s*([\s\S]*?)(?:<\/SYSTEM_MESSAGE>\s*)?$/i;

const MESSAGE_HEADER_RE =
  /^\[Message\]\s+timestamp=([^\s]+)\s+sender=([^\s]+)(?:\s+priority=[^\s]+)?(?:\s+content=([\s\S]*))?$/i;

const TIMESTAMP_PREFIX_RE = /^(?:Created At|Completed At):\s*[^\n]*(?:\n|$)/i;

function firstLineSnippet(text: string, maxChars = 72): string {
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) ?? '';
  if (line.length <= maxChars) return line;
  return `${line.slice(0, maxChars - 1)}…`;
}

function unwrapJsonArgValue(raw: unknown): unknown {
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

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function truncateInline(text: string, maxChars: number): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 1)}…` : compact;
}

function stripWorkspacePrefix(text: string, workspacePath?: string): string {
  const rawBase = workspacePath?.trim();
  if (!rawBase) return text;
  const normalizedBase = rawBase.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalizedBase) return text;
  const withSlash = `${normalizedBase}/`;
  return text.split(withSlash).join('').split(normalizedBase).join('.');
}

export function formatToolArgsForDisplay(
  toolName: string,
  rawPreview: string | undefined,
  workspacePath?: string,
): string | undefined {
  if (!rawPreview) return undefined;
  let formatted = rawPreview.trim();
  if (!formatted) return undefined;

  if (formatted.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(formatted);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
          record[key] = unwrapJsonArgValue(val);
        }
        const lowerName = toolName.toLowerCase();
        if (
          lowerName === 'run_command'
          || lowerName === 'bash'
          || lowerName === 'shell'
          || lowerName === 'exec_command'
        ) {
          const cmd =
            asNonEmptyString(record.CommandLine)
            ?? asNonEmptyString(record.command)
            ?? asNonEmptyString(record.cmd);
          const summary = asNonEmptyString(record.toolSummary);
          if (cmd) {
            formatted = truncateInline(summary ? `${summary} · ${cmd}` : cmd, 200);
          }
        } else {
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
            formatted = truncateInline(`${filePath}${lineRange}${editSuffix}`, 220);
          } else if (lowerName === 'send_message') {
            const recipient =
              asNonEmptyString(record.Recipient) ?? asNonEmptyString(record.recipient) ?? '';
            const msg = asNonEmptyString(record.Message) ?? asNonEmptyString(record.message) ?? '';
            const firstLine = msg.split(/\r?\n/, 1)[0] ?? '';
            const label = [recipient ? `→ ${recipient.slice(0, 8)}` : '', firstLine]
              .filter(Boolean)
              .join(' · ');
            if (label) formatted = truncateInline(label, 180);
          } else if (lowerName === 'invoke_subagent') {
            const role = asNonEmptyString(record.Role) ?? asNonEmptyString(record.role);
            const typeName = asNonEmptyString(record.TypeName) ?? asNonEmptyString(record.typeName);
            if (role || typeName) {
              formatted = truncateInline(
                role && typeName ? `${role} (${typeName})` : (role ?? typeName!),
                180,
              );
            }
          } else {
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
            if (parts.length > 0) {
              formatted = truncateInline(parts.join(', '), 220);
            }
          }
        }
      }
    } catch {
      // Keep original rawPreview if it is not complete/valid JSON.
    }
  }

  return stripWorkspacePrefix(formatted, workspacePath);
}

export function parseSystemMessageStep(content: string): ParsedSystemMessage {
  const trimmed = content.trim();
  const wrapperMatch = SYSTEM_WRAPPER_RE.exec(trimmed);
  const inner = wrapperMatch ? wrapperMatch[1].trim() : trimmed;
  const msgMatch = MESSAGE_HEADER_RE.exec(inner);

  if (msgMatch) {
    const timestamp = msgMatch[1]?.trim() || undefined;
    const senderId = msgMatch[2]?.trim() || undefined;
    const body = (msgMatch[3] ?? '').trim();
    const isServerRestartNotice =
      senderId === 'system'
      && /stopped due to server restart/i.test(body);
    return {
      ...(senderId ? { senderId } : {}),
      ...(timestamp ? { timestamp } : {}),
      body,
      isServerRestartNotice,
    };
  }

  const isServerRestartNotice = /\[Notice\].*stopped due to server restart/i.test(inner);
  return {
    body: inner,
    isServerRestartNotice,
  };
}

export function stripGenericTimestamps(content: string): {
  body: string;
  summary: string;
} {
  let remaining = content;
  while (TIMESTAMP_PREFIX_RE.test(remaining)) {
    remaining = remaining.replace(TIMESTAMP_PREFIX_RE, '');
  }
  const body = remaining.trim();
  if (!body) {
    return { body: '', summary: '无输出' };
  }

  const firstLine = body.split(/\r?\n/, 1)[0]?.trim() ?? '';
  const exitMatch = /^Command exited with code (-?\d+)/i.exec(firstLine);
  if (exitMatch) {
    return { body, summary: `退出码 ${exitMatch[1]}` };
  }
  const linesMatch = /^Showing lines (\d+-\d+) of (\d+)/i.exec(firstLine);
  if (linesMatch) {
    return { body, summary: `第 ${linesMatch[1]} / ${linesMatch[2]} 行` };
  }
  if (/^(?:Applied|Made) \d+ (?:edit|replacement)/i.test(firstLine)) {
    return { body, summary: firstLine };
  }
  if (/^(?:Created file|Updated file|Deleted file|Message sent to )/i.test(firstLine)) {
    return { body, summary: firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine };
  }
  return {
    body,
    summary: body.length > 64 ? `${body.length.toLocaleString()} 字符输出` : firstLine,
  };
}

export function summarizeToolCallGroup(
  toolCalls: ReadonlyArray<{ name: string }>,
): string {
  if (toolCalls.length === 0) return '';
  const counts = new Map<string, number>();
  for (const call of toolCalls) {
    counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  }
  const entries = [...counts.entries()].map(([name, count]) =>
    count > 1 ? `${name} ×${count}` : name,
  );
  if (entries.length <= 3) return entries.join(', ');
  return `${entries.slice(0, 3).join(', ')} +${entries.length - 3}`;
}

export function groupTranscriptSteps(
  steps: readonly TeamworkTranscriptStep[],
  agents: readonly TeamworkAgentNode[] = [],
): TranscriptTimelineItem[] {
  const roleById = new Map<string, string>();
  for (const agent of agents) {
    roleById.set(agent.conversationId.toLowerCase(), agent.role);
  }

  const items: TranscriptTimelineItem[] = [];
  let i = 0;

  while (i < steps.length) {
    const step = steps[i];

    if (step.type === 'SYSTEM_MESSAGE') {
      const parsed = parseSystemMessageStep(step.content ?? '');
      const senderLabel = parsed.senderId
        ? (roleById.get(parsed.senderId.toLowerCase())
          ?? (parsed.senderId === 'system' ? '系统' : parsed.senderId.slice(0, 8)))
        : undefined;
      const isInitialPrompt = step.stepIndex === 0 && !parsed.isServerRestartNotice;
      const label = parsed.isServerRestartNotice
        ? '系统重启提示'
        : isInitialPrompt
          ? '初始任务指令'
          : senderLabel && parsed.senderId !== 'system'
            ? `收到来自 ${senderLabel} 的消息`
            : '系统通知';

      items.push({
        kind: 'system_message',
        stepIndex: step.stepIndex,
        createdAt: step.createdAt ?? parsed.timestamp,
        label,
        ...(senderLabel ? { senderLabel } : {}),
        isInitialPrompt,
        isNotice: parsed.isServerRestartNotice || parsed.senderId === 'system',
        body: parsed.body,
        snippet: firstLineSnippet(parsed.body),
        ...(step.hasTruncatedFields ? { hasTruncatedFields: true } : {}),
      });
      i += 1;
      continue;
    }

    if (step.type === 'USER_INPUT') {
      items.push({
        kind: 'user_input',
        stepIndex: step.stepIndex,
        createdAt: step.createdAt,
        body: (step.content ?? '').trim(),
      });
      i += 1;
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      const rawCalls = step.toolCalls ?? [];
      const pairedCalls: PairedToolCallItem[] = [];
      let cursor = i + 1;

      for (let c = 0; c < rawCalls.length; c++) {
        const call = rawCalls[c];
        const nextStep = steps[cursor];
        if (nextStep && nextStep.type === 'GENERIC') {
          const cleaned = stripGenericTimestamps(nextStep.content ?? '');
          pairedCalls.push({
            name: call.name,
            ...(call.argsPreview ? { argsPreview: call.argsPreview } : {}),
            output: cleaned.body,
            outputSummary: cleaned.summary,
            ...(nextStep.exitCode !== undefined ? { exitCode: nextStep.exitCode } : {}),
            outputStepIndex: nextStep.stepIndex,
            ...(nextStep.hasTruncatedFields ? { outputTruncated: true } : {}),
          });
          cursor += 1;
        } else {
          pairedCalls.push({
            name: call.name,
            ...(call.argsPreview ? { argsPreview: call.argsPreview } : {}),
          });
        }
      }

      items.push({
        kind: 'agent_turn',
        stepIndex: step.stepIndex,
        createdAt: step.createdAt,
        ...(step.model ? { model: step.model } : {}),
        ...(step.inputTokens !== undefined ? { inputTokens: step.inputTokens } : {}),
        ...(step.outputTokens !== undefined ? { outputTokens: step.outputTokens } : {}),
        ...(step.cacheReadTokens !== undefined ? { cacheReadTokens: step.cacheReadTokens } : {}),
        ...(step.thinking?.trim() ? { thinking: step.thinking.trim() } : {}),
        ...(step.content?.trim() ? { content: step.content.trim() } : {}),
        toolCalls: pairedCalls,
        ...(step.hasTruncatedFields ? { hasTruncatedFields: true } : {}),
      });
      i = cursor;
      continue;
    }

    if (step.type === 'GENERIC') {
      const cleaned = stripGenericTimestamps(step.content ?? '');
      items.push({
        kind: 'standalone_tool_output',
        stepIndex: step.stepIndex,
        createdAt: step.createdAt,
        summary: cleaned.summary,
        output: cleaned.body,
        ...(step.exitCode !== undefined ? { exitCode: step.exitCode } : {}),
        ...(step.hasTruncatedFields ? { hasTruncatedFields: true } : {}),
      });
      i += 1;
      continue;
    }

    // Fallback for any future/unknown step type.
    const cleaned = stripGenericTimestamps(step.content ?? '');
    items.push({
      kind: 'standalone_tool_output',
      stepIndex: step.stepIndex,
      createdAt: step.createdAt,
      summary: `${step.type}${cleaned.summary ? ` · ${cleaned.summary}` : ''}`,
      output: cleaned.body,
      ...(step.exitCode !== undefined ? { exitCode: step.exitCode } : {}),
      ...(step.hasTruncatedFields ? { hasTruncatedFields: true } : {}),
    });
    i += 1;
  }

  return items;
}
