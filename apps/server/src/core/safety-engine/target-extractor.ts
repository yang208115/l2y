import path from 'node:path';
import type { CreateApprovalParams } from '../approvals.js';
import { asObject } from './constants.js';

function firstNonEmptyString(...values: unknown[]): string {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) {
      return val;
    }
  }
  return '';
}

function inferLanguageFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.py':
      return 'python';
    case '.ts':
    case '.tsx':
    case '.mts':
    case '.cts':
      return 'typescript';
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.sh':
    case '.bash':
    case '.zsh':
      return 'bash';
    case '.sql':
      return 'sql';
    case '.json':
      return 'json';
    default:
      return 'text';
  }
}

function extractCompactToolArgs(payload: Record<string, unknown>): Record<string, unknown> {
  const toolCall = asObject(payload.toolCall);
  if (Object.keys(toolCall).length > 0) {
    const args = asObject(toolCall.args);
    if (Object.keys(args).length > 0) return args;
    const rawInput = asObject(toolCall.rawInput);
    if (Object.keys(rawInput).length > 0) return rawInput;
  }
  const toolInput = asObject(payload.tool_input);
  if (Object.keys(toolInput).length > 0) return toolInput;
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k === '_safetyGuard' || k === '_subagent' || k === 'options' || k === 'mode') continue;
    copy[k] = v;
  }
  return copy;
}

function formatEditsArray(rawEdits: unknown): string {
  if (!Array.isArray(rawEdits) || rawEdits.length === 0) return '';
  const parts: string[] = [];
  const multiple = rawEdits.length > 1;
  for (let idx = 0; idx < rawEdits.length; idx++) {
    const item = asObject(rawEdits[idx]);
    const replacementRaw =
      typeof item.Replacement === 'string'
        ? item.Replacement
        : typeof item.replacement === 'string'
          ? item.replacement
          : typeof item.new_string === 'string'
            ? item.new_string
            : undefined;
    const targetText = firstNonEmptyString(item.Target, item.target, item.old_string);
    const prefix = multiple ? `# Edit ${idx + 1}:\n` : '';
    if (replacementRaw && replacementRaw.trim()) {
      parts.push(`${prefix}${replacementRaw}`);
    } else if (replacementRaw === '' && targetText) {
      parts.push(`${prefix}# Delete:\n${targetText}`);
    }
  }
  return parts.join('\n---\n');
}

function readOptionalLineNumber(...values: unknown[]): number | undefined {
  for (const val of values) {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return undefined;
}

export function extractSafetyTarget(req: CreateApprovalParams): {
  code: string;
  language: string;
  isShellCommand: boolean;
  cwd?: string;
  targetPath?: string;
} {
  const toolLower = req.toolName.toLowerCase();
  const payload = asObject(req.payload);
  const toolCall = asObject(payload.toolCall);
  const toolCallArgs = asObject(toolCall.args ?? toolCall.rawInput);
  const toolInput = asObject(payload.tool_input);
  const cwd =
    firstNonEmptyString(payload.cwd, toolCallArgs.Cwd, toolCallArgs.cwd, toolInput.cwd) || undefined;

  const shellCmd = firstNonEmptyString(
    payload.command,
    payload.cmd,
    payload.CommandLine,
    toolCallArgs.CommandLine,
    toolCallArgs.command,
    toolCallArgs.cmd,
    toolInput.command,
    toolInput.cmd,
  );
  const isShellTool =
    toolLower === 'run_command'
    || toolLower === 'bash'
    || toolLower === 'shell'
    || toolLower === 'execute'
    || toolLower === 'command_execution';

  if (shellCmd && (isShellTool || !firstNonEmptyString(payload.diff, payload.content, toolInput.content))) {
    return {
      code: shellCmd,
      language: 'bash',
      isShellCommand: true,
      ...(cwd ? { cwd } : {}),
    };
  }

  const targetPath = firstNonEmptyString(
    payload.path,
    payload.filePath,
    payload.file_path,
    toolCallArgs.Path,
    toolCallArgs.path,
    toolCallArgs.TargetFile,
    toolCallArgs.file_path,
    toolInput.file_path,
    toolInput.path,
  );
  const diff = firstNonEmptyString(payload.diff);
  const editsText = formatEditsArray(toolCallArgs.Edits ?? payload.edits ?? toolInput.edits);
  const content = firstNonEmptyString(
    payload.content,
    payload.replacement,
    payload.ReplacementContent,
    toolInput.content,
    toolInput.new_string,
    toolCallArgs.CodeContent,
    toolCallArgs.ReplacementContent,
    toolCallArgs.Content,
    toolCallArgs.content,
    toolCallArgs.Replacement,
    toolCallArgs.replacement,
    toolCallArgs.new_string,
  );

  const isReadFileTool =
    toolLower === 'read_file' || toolLower === 'view_file' || toolLower === 'view_file_outline';
  if (isReadFileTool && targetPath && !diff && !content && !editsText) {
    const headerLines = [`# Tool: ${req.toolName}`, `# Target: ${targetPath}`];
    const startLine = readOptionalLineNumber(
      toolCallArgs.StartLine,
      toolCallArgs.start_line,
      toolCallArgs.startLine,
      payload.startLine,
    );
    const endLine = readOptionalLineNumber(
      toolCallArgs.EndLine,
      toolCallArgs.end_line,
      toolCallArgs.endLine,
      payload.endLine,
    );
    if (startLine !== undefined || endLine !== undefined) {
      headerLines.push(`# Lines: ${startLine ?? ''}-${endLine ?? ''}`);
    }
    return {
      code: headerLines.join('\n'),
      language: inferLanguageFromPath(targetPath),
      isShellCommand: false,
      ...(cwd ? { cwd } : {}),
      targetPath,
    };
  }

  const singleReplacementRaw =
    typeof toolCallArgs.Replacement === 'string'
      ? toolCallArgs.Replacement
      : typeof toolCallArgs.replacement === 'string'
        ? toolCallArgs.replacement
        : typeof toolCallArgs.new_string === 'string'
          ? toolCallArgs.new_string
          : typeof payload.replacement === 'string'
            ? payload.replacement
            : typeof toolInput.new_string === 'string'
              ? toolInput.new_string
              : undefined;
  const singleTargetText = firstNonEmptyString(
    toolCallArgs.Target,
    toolCallArgs.target,
    toolCallArgs.old_string,
    payload.target,
    toolInput.old_string,
  );
  const deletionBody =
    !diff && !editsText && !content && singleReplacementRaw === '' && singleTargetText
      ? `# Delete:\n${singleTargetText}`
      : '';

  if (diff || editsText || content || deletionBody || targetPath || toolLower.includes('write') || toolLower.includes('edit')) {
    const headerLines = [`# Tool: ${req.toolName}`];
    if (targetPath) headerLines.push(`# Target: ${targetPath}`);
    const body = diff || editsText || content || deletionBody || JSON.stringify(extractCompactToolArgs(payload));
    return {
      code: `${headerLines.join('\n')}\n${body}`,
      language: diff ? 'diff' : targetPath ? inferLanguageFromPath(targetPath) : 'text',
      isShellCommand: false,
      ...(cwd ? { cwd } : {}),
      ...(targetPath ? { targetPath } : {}),
    };
  }

  const compactArgs = extractCompactToolArgs(payload);
  const compactDesc = req.description?.trim();
  const genericPayload: Record<string, unknown> = {
    toolName: req.toolName,
    ...(compactDesc ? { description: compactDesc.slice(0, 200) } : {}),
    args: compactArgs,
  };
  return {
    code: JSON.stringify(genericPayload),
    language: 'json',
    isShellCommand: false,
    ...(cwd ? { cwd } : {}),
  };
}
