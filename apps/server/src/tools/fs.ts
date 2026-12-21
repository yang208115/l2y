import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { LocalToolDef, ToolExecContext } from './registry.js';

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.l2y', 'dist', '.next', '.venv']);
const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const MAX_READ_OUTPUT_BYTES = 48 * 1024;
const MAX_DIFF_SOURCE_BYTES = 1024 * 1024;

export function resolveInWorkspace(workspacePath: string, targetPath = '.'): string {
  if (!workspacePath?.trim()) {
    throw new Error('Workspace path is not bound.');
  }
  const root = path.resolve(workspacePath);
  const resolved = path.resolve(root, targetPath);
  const inside = (base: string, file: string) => {
    const relative = path.relative(base, file);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  if (!inside(root, resolved)) {
    throw new Error(`Path escapes workspace boundary: ${targetPath}`);
  }
  // A write may create several directories. Check the nearest existing ancestor
  // with lstat so dangling links cannot be mistaken for missing files.
  let existing = resolved;
  while (existing !== root && !fs.lstatSync(existing, { throwIfNoEntry: false })) {
    existing = path.dirname(existing);
  }
  const realRoot = fs.realpathSync(root);
  let realExisting: string;
  try {
    realExisting = fs.realpathSync(existing);
  } catch {
    throw new Error(`Path escapes workspace boundary: ${targetPath}`);
  }
  if (!inside(realRoot, realExisting)) {
    throw new Error(`Path escapes workspace boundary: ${targetPath}`);
  }
  return resolved;
}

function isLikelyBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, 8192);
  return sample.includes(0);
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.trim().replaceAll('\\', '/');
  let regex = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += '$';
  return new RegExp(regex, 'i');
}

export function buildUnifiedDiffPreview(
  relPath: string,
  before: string,
  after: string,
  maxLines = 120,
): string {
  const normalizedPath = relPath.replaceAll('\\', '/');
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix
    && suffix < b.length - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  if (aMid.length === 0 && bMid.length === 0) {
    return `--- a/${normalizedPath}\n+++ b/${normalizedPath}\n(no text differences)`;
  }

  type DiffOp = { kind: ' ' | '-' | '+'; line: string; oldLine: number; newLine: number };
  const ops: DiffOp[] = [];

  const ctxStart = Math.max(0, prefix - 3);
  for (let i = ctxStart; i < prefix; i++) {
    ops.push({ kind: ' ', line: a[i], oldLine: i + 1, newLine: i + 1 });
  }

  if (aMid.length * bMid.length <= 160_000) {
    const m = aMid.length;
    const n = bMid.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        ops.push({ kind: ' ', line: aMid[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({ kind: '-', line: aMid[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        i++;
      } else {
        ops.push({ kind: '+', line: bMid[j], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
        j++;
      }
    }
    while (i < m) {
      ops.push({ kind: '-', line: aMid[i], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
      i++;
    }
    while (j < n) {
      ops.push({ kind: '+', line: bMid[j], oldLine: prefix + i + 1, newLine: prefix + j + 1 });
      j++;
    }
  } else {
    for (let i = 0; i < aMid.length; i++) {
      ops.push({ kind: '-', line: aMid[i], oldLine: prefix + i + 1, newLine: prefix + 1 });
    }
    for (let j = 0; j < bMid.length; j++) {
      ops.push({ kind: '+', line: bMid[j], oldLine: prefix + aMid.length + 1, newLine: prefix + j + 1 });
    }
  }

  const ctxEnd = Math.min(suffix, 3);
  for (let k = 0; k < ctxEnd; k++) {
    const oldIdx = a.length - suffix + k;
    const newIdx = b.length - suffix + k;
    ops.push({ kind: ' ', line: a[oldIdx], oldLine: oldIdx + 1, newLine: newIdx + 1 });
  }

  const oldStart = ops.length > 0 ? ops[0].oldLine : 1;
  const newStart = ops.length > 0 ? ops[0].newLine : 1;
  const oldCount = ops.filter((op) => op.kind !== '+').length;
  const newCount = ops.filter((op) => op.kind !== '-').length;

  const lines: string[] = [
    `--- a/${normalizedPath}`,
    `+++ b/${normalizedPath}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
  ];

  let truncated = 0;
  for (const op of ops) {
    if (lines.length >= maxLines) {
      truncated++;
      continue;
    }
    lines.push(`${op.kind}${op.line}`);
  }
  if (truncated > 0) {
    lines.push(`... (${truncated} more diff lines omitted)`);
  }
  return lines.join('\n');
}

function buildCreateFileDiffPreview(relPath: string, content: string, maxLines = 80): string {
  const normalizedPath = relPath.replaceAll('\\', '/');
  const lines = content.split(/\r?\n/);
  const shown = lines.slice(0, maxLines);
  const header = [
    '--- /dev/null',
    `+++ b/${normalizedPath}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...shown.map((line) => `+${line}`),
  ];
  if (lines.length > maxLines) {
    header.push(`... (${lines.length - maxLines} more lines omitted)`);
  }
  const text = header.join('\n');
  return text.length > 4096 ? `${text.slice(0, 4096)}\n... (preview truncated)` : text;
}

export const readFileTool: LocalToolDef<
  z.ZodObject<{
    path: z.ZodString;
    startLine: z.ZodOptional<z.ZodNumber>;
    endLine: z.ZodOptional<z.ZodNumber>;
    maxLines: z.ZodOptional<z.ZodNumber>;
  }>
> = {
  name: 'read_file',
  label: '读取文件',
  description: 'Read a UTF-8 text file inside the bound room workspace with optional line range.',
  userDescription: '按行读取工作区内 UTF-8 文本文件，支持起止行号与行数限制。',
  scope: 'workspace',
  category: 'workspace_read',
  requiresApproval: false,
  inputSchema: z.object({
    path: z.string().min(1),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
    maxLines: z.number().int().positive().max(1000).optional(),
  }),
  async execute(input, ctx) {
    ctx.signal?.throwIfAborted();
    if (input.startLine !== undefined && input.endLine !== undefined && input.endLine < input.startLine) {
      throw new Error('endLine must be greater than or equal to startLine.');
    }
    const absPath = resolveInWorkspace(ctx.workspacePath, input.path);
    const stat = await fs.promises.stat(absPath);
    if (!stat.isFile()) throw new Error('Expected a regular file.');
    if (stat.size > MAX_READ_BYTES) {
      throw new Error(`File "${input.path}" is too large to read directly (${stat.size} bytes; limit ${MAX_READ_BYTES}).`);
    }
    const buf = await fs.promises.readFile(absPath);
    ctx.signal?.throwIfAborted();
    if (isLikelyBinary(buf)) {
      throw new Error(`File "${input.path}" appears to be binary and cannot be read as UTF-8 text.`);
    }
    const content = buf.toString('utf8');
    if (content.length === 0) {
      return `[${input.path}] (empty file, 0 lines)`;
    }

    const lines = content.split(/\r?\n/);
    const start = input.startLine ?? 1;
    if (start > lines.length) {
      return `[${input.path}] requested startLine=${start} exceeds total lines (${lines.length}).`;
    }
    const limit = input.maxLines ?? 400;
    const hardEnd = input.endLine !== undefined ? Math.min(lines.length, input.endLine) : lines.length;
    const end = Math.min(hardEnd, start + limit - 1);

    const header = `[${input.path}] lines ${start}-${end} of ${lines.length}`;
    const out: string[] = [header];
    let byteCount = Buffer.byteLength(header, 'utf8');
    let truncatedByBytes = false;
    let lastIncluded = start - 1;

    for (let i = start - 1; i < end; i++) {
      const formatted = `${i + 1}: ${lines[i]}`;
      const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1;
      if (out.length > 1 && byteCount + lineBytes > MAX_READ_OUTPUT_BYTES) {
        truncatedByBytes = true;
        break;
      }
      out.push(formatted);
      byteCount += lineBytes;
      lastIncluded = i + 1;
    }

    if (truncatedByBytes) {
      out.push(`... (output truncated at 48 KiB after line ${lastIncluded}; pass startLine/endLine to read more)`);
    } else if (end < lines.length) {
      out.push(`... (${lines.length - end} more lines remaining; pass startLine=${end + 1} to continue)`);
    }

    return out.join('\n');
  },
};

export const listDirTool: LocalToolDef<
  z.ZodObject<{
    path: z.ZodOptional<z.ZodString>;
    maxDepth: z.ZodOptional<z.ZodNumber>;
    includeHidden: z.ZodOptional<z.ZodBoolean>;
  }>
> = {
  name: 'list_dir',
  label: '列出目录',
  description: 'List files and directories inside a workspace directory (supports depth 1-4).',
  userDescription: '浏览工作区目录结构，支持递归深度控制与隐藏文件开关。',
  scope: 'workspace',
  category: 'workspace_read',
  requiresApproval: false,
  inputSchema: z.object({
    path: z.string().optional(),
    maxDepth: z.number().int().min(1).max(4).optional(),
    includeHidden: z.boolean().optional(),
  }),
  async execute(input, ctx) {
    ctx.signal?.throwIfAborted();
    const absPath = resolveInWorkspace(ctx.workspacePath, input.path ?? '.');
    const maxDepth = input.maxDepth ?? 1;
    const includeHidden = input.includeHidden ?? false;
    const maxEntries = 300;
    const lines: string[] = [];
    let truncated = false;

    const walk = async (dir: string, depth: number, prefix: string): Promise<void> => {
      if (lines.length >= maxEntries) {
        truncated = true;
        return;
      }
      ctx.signal?.throwIfAborted();
      const entries = (await fs.promises.readdir(dir, { withFileTypes: true }))
        .filter((entry) => {
          if (IGNORED_DIRS.has(entry.name)) return false;
          if (!includeHidden && entry.name.startsWith('.')) return false;
          return true;
        })
        .sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          return a.name.localeCompare(b.name);
        });

      for (const entry of entries) {
        if (lines.length >= maxEntries) {
          truncated = true;
          return;
        }
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          lines.push(`${rel}/`);
          if (depth < maxDepth) {
            await walk(path.join(dir, entry.name), depth + 1, rel);
          }
        } else {
          lines.push(rel);
        }
      }
    };

    await walk(absPath, 1, '');
    if (lines.length === 0) return '(empty directory)';
    if (truncated) lines.push(`... (truncated at ${maxEntries} entries)`);
    return lines.join('\n');
  },
};

export const findFilesTool: LocalToolDef<
  z.ZodObject<{
    pattern: z.ZodString;
    path: z.ZodOptional<z.ZodString>;
    maxResults: z.ZodOptional<z.ZodNumber>;
  }>
> = {
  name: 'find_files',
  label: '查找文件',
  description: 'Find workspace files by glob pattern (e.g. "*.tsx", "src/**/*.ts") or path substring.',
  userDescription: '按文件名或通配符在工作区快速检索文件列表。',
  scope: 'workspace',
  category: 'workspace_read',
  requiresApproval: false,
  inputSchema: z.object({
    pattern: z.string().min(1),
    path: z.string().optional(),
    maxResults: z.number().int().min(1).max(300).optional(),
  }),
  async execute(input, ctx) {
    ctx.signal?.throwIfAborted();
    const absRoot = resolveInWorkspace(ctx.workspacePath, input.path ?? '.');
    const maxResults = input.maxResults ?? 100;
    const rawPattern = input.pattern.trim();
    const isGlob = /[*?]/.test(rawPattern);
    const hasSlash = rawPattern.includes('/') || rawPattern.includes('\\');
    const matcher = isGlob ? globToRegExp(rawPattern) : undefined;
    const lowerSubstr = rawPattern.toLowerCase();
    const matches: string[] = [];

    const walk = async (dir: string): Promise<void> => {
      if (matches.length >= maxResults) return;
      ctx.signal?.throwIfAborted();
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (matches.length >= maxResults) return;
        if (IGNORED_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const rel = path.relative(ctx.workspacePath, full).replaceAll(path.sep, '/');
        const target = hasSlash ? rel : entry.name;
        const matched = matcher
          ? matcher.test(target)
          : rel.toLowerCase().includes(lowerSubstr);
        if (matched) {
          matches.push(rel);
        }
      }
    };

    const stat = await fs.promises.stat(absRoot);
    if (stat.isFile()) {
      const rel = path.relative(ctx.workspacePath, absRoot).replaceAll(path.sep, '/');
      const target = hasSlash ? rel : path.basename(rel);
      const matched = matcher ? matcher.test(target) : rel.toLowerCase().includes(lowerSubstr);
      if (matched) matches.push(rel);
    } else {
      await walk(absRoot);
    }

    if (matches.length === 0) return 'No files matched.';
    matches.sort();
    return matches.join('\n');
  },
};

export const searchTextTool: LocalToolDef<
  z.ZodObject<{
    query: z.ZodString;
    path: z.ZodOptional<z.ZodString>;
    isRegex: z.ZodOptional<z.ZodBoolean>;
    caseSensitive: z.ZodOptional<z.ZodBoolean>;
    filePattern: z.ZodOptional<z.ZodString>;
    maxMatches: z.ZodOptional<z.ZodNumber>;
  }>
> = {
  name: 'search_text',
  label: '搜索文本',
  description: 'Search text or regular expression across workspace files.',
  userDescription: '在工作区文件内搜索关键字或正则表达式，支持文件通配符过滤。',
  scope: 'workspace',
  category: 'workspace_read',
  requiresApproval: false,
  inputSchema: z.object({
    query: z.string().min(1),
    path: z.string().optional(),
    isRegex: z.boolean().optional(),
    caseSensitive: z.boolean().optional(),
    filePattern: z.string().optional(),
    maxMatches: z.number().int().min(1).max(200).optional(),
  }),
  async execute(input, ctx) {
    ctx.signal?.throwIfAborted();
    const root = resolveInWorkspace(ctx.workspacePath, input.path ?? '.');
    const maxMatches = input.maxMatches ?? 50;
    const caseSensitive = input.caseSensitive ?? true;
    const fileRegex = input.filePattern?.trim() ? globToRegExp(input.filePattern.trim()) : undefined;
    const filePatternHasSlash = Boolean(input.filePattern?.includes('/'));

    let textRegex: RegExp | undefined;
    if (input.isRegex) {
      try {
        textRegex = new RegExp(input.query, caseSensitive ? '' : 'i');
      } catch (err) {
        throw new Error(`Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const needle = caseSensitive ? input.query : input.query.toLowerCase();
    const matches: string[] = [];

    const scanFile = async (fullPath: string): Promise<void> => {
      if (matches.length >= maxMatches) return;
      ctx.signal?.throwIfAborted();
      const rel = path.relative(ctx.workspacePath, fullPath).replaceAll(path.sep, '/');
      if (fileRegex) {
        const target = filePatternHasSlash ? rel : path.basename(rel);
        if (!fileRegex.test(target)) return;
      }
      try {
        const stat = await fs.promises.stat(fullPath);
        if (!stat.isFile() || stat.size > MAX_SEARCH_FILE_BYTES) return;
        const buf = await fs.promises.readFile(fullPath);
        if (isLikelyBinary(buf)) return;
        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let idx = 0; idx < lines.length; idx++) {
          if (matches.length >= maxMatches) return;
          const line = lines[idx];
          const hit = textRegex
            ? textRegex.test(line)
            : (caseSensitive ? line : line.toLowerCase()).includes(needle);
          if (hit) {
            const trimmed = line.trim();
            const snippet = trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed;
            matches.push(`${rel}:${idx + 1}: ${snippet}`);
          }
        }
      } catch {
        // Ignore unreadable files
      }
    };

    const walk = async (dir: string): Promise<void> => {
      if (matches.length >= maxMatches) return;
      ctx.signal?.throwIfAborted();
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (matches.length >= maxMatches) return;
        if (IGNORED_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          await scanFile(full);
        }
      }
    };

    const rootStat = await fs.promises.stat(root);
    if (rootStat.isFile()) {
      await scanFile(root);
    } else {
      await walk(root);
    }

    return matches.length > 0 ? matches.join('\n') : 'No matches found.';
  },
};

interface FileVersion {
  metadata: string;
  digest: string;
}

function fileMetadata(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

async function hashStream(stream: fs.ReadStream): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

async function commitFile(
  ctx: ToolExecContext,
  target: string,
  content: string,
  expected: FileVersion | null,
): Promise<void> {
  ctx.signal?.throwIfAborted();
  const absPath = resolveInWorkspace(ctx.workspacePath, target);
  const conflict = new Error(`File "${target}" changed since approval preview. Re-read it and request approval again.`);
  if (!expected) {
    await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
    ctx.signal?.throwIfAborted();
    try {
      await fs.promises.writeFile(absPath, content, { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw conflict;
      throw err;
    }
    return;
  }

  // Open without creating or truncating. Verify and write through the same descriptor.
  const file = await fs.promises.open(absPath, 'r+').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'EISDIR') throw conflict;
    throw err;
  });
  try {
    if (fileMetadata(await file.stat({ bigint: true })) !== expected.metadata) throw conflict;
    const digest = await hashStream(file.createReadStream({ start: 0, autoClose: false, signal: ctx.signal }));
    ctx.signal?.throwIfAborted();
    const current = fs.statSync(absPath, { bigint: true, throwIfNoEntry: false });
    if (!current || fileMetadata(current) !== expected.metadata || digest !== expected.digest) throw conflict;
    // Don't yield between the final check and truncation to another approved write.
    fs.ftruncateSync(file.fd);
    await file.writeFile(content);
  } finally {
    await file.close();
  }
}

interface EditInput {
  path: string;
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

async function prepareFileEdit(input: EditInput, ctx: ToolExecContext) {
  ctx.signal?.throwIfAborted();
  const absPath = resolveInWorkspace(ctx.workspacePath, input.path);
  const stat = await fs.promises.stat(absPath, { bigint: true });
  if (!stat.isFile()) throw new Error(`Target "${input.path}" is not a regular file.`);
  if (stat.size > MAX_READ_BYTES) {
    throw new Error(`File "${input.path}" is too large to edit (${stat.size} bytes).`);
  }
  const buf = await fs.promises.readFile(absPath);
  if (isLikelyBinary(buf)) {
    throw new Error(`File "${input.path}" appears to be binary and cannot be edited as text.`);
  }
  const before = buf.toString('utf8');
  let occurrences = 0;
  let searchPos = 0;
  while (true) {
    const idx = before.indexOf(input.oldText, searchPos);
    if (idx < 0) break;
    occurrences++;
    searchPos = idx + input.oldText.length;
  }

  if (occurrences === 0) {
    throw new Error(`oldText not found in ${input.path}. Re-read the file and provide an exact match.`);
  }
  if (occurrences > 1 && !input.replaceAll) {
    throw new Error(
      `Found ${occurrences} matches for oldText in ${input.path}. Provide more surrounding context or set replaceAll=true.`,
    );
  }

  const after = input.replaceAll
    ? before.split(input.oldText).join(input.newText)
    : before.replace(input.oldText, () => input.newText);
  const diff = buildUnifiedDiffPreview(input.path, before, after);
  const version = { metadata: fileMetadata(stat), digest: createHash('sha256').update(buf).digest('hex') };
  return {
    description: `编辑文件 ${input.path}`,
    payload: { path: input.path, occurrences, replaceAll: Boolean(input.replaceAll), diff },
    async executeApproved() {
      await commitFile(ctx, input.path, after, version);
      const beforeLines = before.split(/\r?\n/).length;
      const afterLines = after.split(/\r?\n/).length;
      return `Edited ${input.path}: replaced ${occurrences} occurrence(s), lines ${beforeLines} -> ${afterLines}`;
    },
  };
}

export const editFileTool: LocalToolDef<
  z.ZodObject<{
    path: z.ZodString;
    oldText: z.ZodString;
    newText: z.ZodString;
    replaceAll: z.ZodOptional<z.ZodBoolean>;
  }>
> = {
  name: 'edit_file',
  label: '局部编辑文件',
  description: 'Replace an exact text block inside an existing workspace file (requires user approval).',
  userDescription: '精确替换现有文件中的指定片段，并在审批卡片展示差异预览（需审批）。',
  scope: 'workspace',
  category: 'workspace_write',
  requiresApproval: true,
  inputSchema: z.object({
    path: z.string().min(1),
    oldText: z.string().min(1),
    newText: z.string(),
    replaceAll: z.boolean().optional(),
  }),
  describeApproval: prepareFileEdit,
  async execute(input, ctx) {
    return (await prepareFileEdit(input, ctx)).executeApproved();
  },
};

async function prepareFileWrite(input: { path: string; content: string }, ctx: ToolExecContext) {
  ctx.signal?.throwIfAborted();
  const absPath = resolveInWorkspace(ctx.workspacePath, input.path);
  const bytes = Buffer.byteLength(input.content, 'utf8');
  const stat = fs.statSync(absPath, { bigint: true, throwIfNoEntry: false });
  const mode = stat ? 'overwrite' : 'create';
  let diff: string;
  let version: FileVersion | null = null;
  if (stat) {
    if (!stat.isFile()) {
      throw new Error(`Target "${input.path}" exists and is not a regular file.`);
    }
    let digest: string;
    if (stat.size <= MAX_DIFF_SOURCE_BYTES) {
      const buf = await fs.promises.readFile(absPath);
      digest = createHash('sha256').update(buf).digest('hex');
      diff = isLikelyBinary(buf)
        ? '(existing binary file will be overwritten)'
        : buildUnifiedDiffPreview(input.path, buf.toString('utf8'), input.content);
    } else {
      digest = await hashStream(fs.createReadStream(absPath, { signal: ctx.signal }));
      diff = `(existing file is ${stat.size} bytes; full diff omitted)`;
    }
    version = { metadata: fileMetadata(stat), digest };
  } else {
    diff = buildCreateFileDiffPreview(input.path, input.content);
  }

  return {
    description: `${mode === 'overwrite' ? '覆写' : '创建'}文件 ${input.path} (${bytes} B)`,
    payload: { path: input.path, mode, bytes, diff },
    async executeApproved() {
      await commitFile(ctx, input.path, input.content, version);
      return `Wrote ${bytes} bytes to ${input.path}`;
    },
  };
}

export const writeFileTool: LocalToolDef<
  z.ZodObject<{ path: z.ZodString; content: z.ZodString }>
> = {
  name: 'write_file',
  label: '写入文件',
  description: 'Create or overwrite a file inside the bound workspace (requires user approval).',
  userDescription: '创建新文件或完整覆写已有文件，审批卡片展示变更预览（需审批）。',
  scope: 'workspace',
  category: 'workspace_write',
  requiresApproval: true,
  inputSchema: z.object({
    path: z.string().min(1),
    content: z.string(),
  }),
  describeApproval: prepareFileWrite,
  async execute(input, ctx) {
    return (await prepareFileWrite(input, ctx)).executeApproved();
  },
};
