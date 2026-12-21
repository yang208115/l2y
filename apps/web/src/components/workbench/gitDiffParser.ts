export interface GitDiffStatusItem {
  status: string;
  path: string;
  oldPath?: string;
  note?: string;
}

export interface SplitDiffCell {
  kind: 'ctx' | 'del' | 'add' | 'empty';
  lineNumber: number | null;
  marker: '' | ' ' | '-' | '+';
  text: string;
  noNewline?: boolean;
}

export type SplitDiffRow =
  | { kind: 'hunk'; text: string }
  | { kind: 'meta'; text: string }
  | { kind: 'pair'; left: SplitDiffCell; right: SplitDiffCell };

export interface ParsedDiffFile {
  key: string;
  path: string;
  oldPath?: string;
  status: 'A' | 'D' | 'M' | 'R' | 'C';
  additions: number;
  deletions: number;
  isBinary: boolean;
  metaLines: string[];
  rows: SplitDiffRow[];
}

export interface UntrackedPreviewSection {
  path: string;
  content: string;
}

export interface ParsedGitDiffArtifact {
  notes: string[];
  statusItems: GitDiffStatusItem[];
  files: ParsedDiffFile[];
  untrackedFiles: UntrackedPreviewSection[];
  redactedLines: string[];
  truncatedNotice?: string;
  diffNotice?: string;
}

const WRAPPER_HEADER_PREFIX = '# Task-window workspace delta';
const WORKSPACE_CHANGES_HEADER = '# Workspace changes';
const UNIFIED_DIFF_HEADER = '# Unified diff (task start -> task end)';
const UNTRACKED_PREFIX = '# Untracked: ';
const REDACTED_HEADER = '# Redacted or oversized paths (content omitted)';
const DIFF_UNAVAILABLE_NOTICE = '(diff unavailable or too large)';
const TRUNCATED_RE = /^\[diff truncated at (\d+) bytes\]$/;
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"') || trimmed.length < 2) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\' || i + 1 >= inner.length) {
      const codeBytes = new TextEncoder().encode(ch);
      for (const b of codeBytes) bytes.push(b);
      continue;
    }
    const next = inner[i + 1];
    if (/[0-7]/.test(next) && i + 3 < inner.length && /[0-7][0-7]/.test(inner.slice(i + 2, i + 4))) {
      bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
      i += 3;
      continue;
    }
    i += 1;
    switch (next) {
      case 'n':
        bytes.push(0x0a);
        break;
      case 'r':
        bytes.push(0x0d);
        break;
      case 't':
        bytes.push(0x09);
        break;
      case 'b':
        bytes.push(0x08);
        break;
      case 'f':
        bytes.push(0x0c);
        break;
      case 'v':
        bytes.push(0x0b);
        break;
      case 'a':
        bytes.push(0x07);
        break;
      case '"':
        bytes.push(0x22);
        break;
      case '\\':
        bytes.push(0x5c);
        break;
      default: {
        const codeBytes = new TextEncoder().encode(next);
        for (const b of codeBytes) bytes.push(b);
        break;
      }
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function stripDiffPrefix(rawPath: string, prefix: 'a/' | 'b/'): string {
  const unquoted = unquoteGitPath(rawPath);
  if (unquoted.startsWith(prefix)) {
    return unquoted.slice(prefix.length);
  }
  return unquoted;
}

function parseDiffGitHeader(line: string): { oldPath?: string; newPath?: string } {
  const rest = line.slice('diff --git '.length);
  const tokens: string[] = [];
  let i = 0;
  while (i < rest.length && tokens.length < 2) {
    while (i < rest.length && rest[i] === ' ') i++;
    if (i >= rest.length) break;
    if (rest[i] === '"') {
      let end = i + 1;
      while (end < rest.length) {
        if (rest[end] === '\\') {
          end += 2;
          continue;
        }
        if (rest[end] === '"') {
          end += 1;
          break;
        }
        end += 1;
      }
      tokens.push(rest.slice(i, end));
      i = end;
    } else {
      let end = i;
      while (end < rest.length && rest[end] !== ' ') end++;
      tokens.push(rest.slice(i, end));
      i = end;
    }
  }
  if (tokens.length < 2) return {};
  const oldTok = tokens[0] === '/dev/null' ? undefined : stripDiffPrefix(tokens[0], 'a/');
  const newTok = tokens[1] === '/dev/null' ? undefined : stripDiffPrefix(tokens[1], 'b/');
  return { oldPath: oldTok, newPath: newTok };
}

function parseStatusLine(line: string): GitDiffStatusItem | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('?? ')) {
    const rest = trimmed.slice(3).trim();
    return { status: '??', path: unquoteGitPath(rest) };
  }
  const match = /^([A-Z]\d*)\s{1,2}(.+)$/.exec(trimmed);
  if (!match) return null;
  const status = match[1];
  let body = match[2];
  let note: string | undefined;
  const noteMatch = /^(.*)\s+\(([^()]+)\)$/.exec(body);
  if (noteMatch) {
    body = noteMatch[1].trim();
    note = noteMatch[2].trim();
  }
  const arrowIdx = body.indexOf(' -> ');
  if (arrowIdx >= 0) {
    const oldPath = unquoteGitPath(body.slice(0, arrowIdx));
    const nextPath = unquoteGitPath(body.slice(arrowIdx + 4));
    return { status, oldPath, path: nextPath, ...(note ? { note } : {}) };
  }
  return { status, path: unquoteGitPath(body), ...(note ? { note } : {}) };
}

function emptyCell(): SplitDiffCell {
  return { kind: 'empty', lineNumber: null, marker: '', text: '' };
}

function flushChangeBuffers(
  rows: SplitDiffRow[],
  delBuf: SplitDiffCell[],
  addBuf: SplitDiffCell[],
): void {
  const maxLen = Math.max(delBuf.length, addBuf.length);
  for (let i = 0; i < maxLen; i++) {
    rows.push({
      kind: 'pair',
      left: delBuf[i] ?? emptyCell(),
      right: addBuf[i] ?? emptyCell(),
    });
  }
  delBuf.length = 0;
  addBuf.length = 0;
}

function parseHunkLines(
  lines: readonly string[],
  startIndex: number,
  options?: { allowBinaryLines?: boolean },
): {
  rows: SplitDiffRow[];
  additions: number;
  deletions: number;
  isBinary: boolean;
  metaLines: string[];
} {
  let additions = 0;
  let deletions = 0;
  let isBinary = false;
  const metaLines: string[] = [];
  const rows: SplitDiffRow[] = [];

  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  const delBuf: SplitDiffCell[] = [];
  const addBuf: SplitDiffCell[] = [];
  let lastChangeSide: 'del' | 'add' | null = null;

  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('@@ ')) {
      const m = HUNK_RE.exec(line);
      if (m) {
        flushChangeBuffers(rows, delBuf, addBuf);
        lastChangeSide = null;
        oldLine = Number.parseInt(m[1], 10);
        oldRemaining = m[2] !== undefined ? Number.parseInt(m[2], 10) : 1;
        newLine = Number.parseInt(m[3], 10);
        newRemaining = m[4] !== undefined ? Number.parseInt(m[4], 10) : 1;
        rows.push({ kind: 'hunk', text: line });
        continue;
      }
    }

    if (options?.allowBinaryLines && (line.startsWith('Binary files ') || line === 'GIT binary patch')) {
      flushChangeBuffers(rows, delBuf, addBuf);
      lastChangeSide = null;
      isBinary = true;
      metaLines.push(line);
      continue;
    }

    if (line.startsWith('-')) {
      delBuf.push({
        kind: 'del',
        lineNumber: oldLine++,
        marker: '-',
        text: line.slice(1),
      });
      if (oldRemaining > 0) oldRemaining -= 1;
      deletions += 1;
      lastChangeSide = 'del';
      continue;
    }

    if (line.startsWith('+')) {
      addBuf.push({
        kind: 'add',
        lineNumber: newLine++,
        marker: '+',
        text: line.slice(1),
      });
      if (newRemaining > 0) newRemaining -= 1;
      additions += 1;
      lastChangeSide = 'add';
      continue;
    }

    if (line.startsWith('\\')) {
      if (lastChangeSide === 'del' && delBuf.length > 0) {
        delBuf[delBuf.length - 1].noNewline = true;
      } else if (lastChangeSide === 'add' && addBuf.length > 0) {
        addBuf[addBuf.length - 1].noNewline = true;
      } else if (rows.length > 0 && rows[rows.length - 1].kind === 'pair') {
        const prevPair = rows[rows.length - 1] as { kind: 'pair'; left: SplitDiffCell; right: SplitDiffCell };
        if (prevPair.left.kind === 'ctx' && prevPair.right.kind === 'ctx') {
          prevPair.left.noNewline = true;
          prevPair.right.noNewline = true;
        } else {
          flushChangeBuffers(rows, delBuf, addBuf);
          rows.push({ kind: 'meta', text: line });
        }
      } else {
        flushChangeBuffers(rows, delBuf, addBuf);
        rows.push({ kind: 'meta', text: line });
      }
      continue;
    }

    if (line.startsWith(' ') || (line === '' && oldRemaining > 0 && newRemaining > 0)) {
      flushChangeBuffers(rows, delBuf, addBuf);
      lastChangeSide = null;
      const text = line.startsWith(' ') ? line.slice(1) : '';
      rows.push({
        kind: 'pair',
        left: { kind: 'ctx', lineNumber: oldLine++, marker: ' ', text },
        right: { kind: 'ctx', lineNumber: newLine++, marker: ' ', text },
      });
      if (oldRemaining > 0) oldRemaining -= 1;
      if (newRemaining > 0) newRemaining -= 1;
      continue;
    }

    if (line === '') {
      continue;
    }

    flushChangeBuffers(rows, delBuf, addBuf);
    lastChangeSide = null;
    rows.push({ kind: 'meta', text: line });
  }

  flushChangeBuffers(rows, delBuf, addBuf);
  return { rows, additions, deletions, isBinary, metaLines };
}

export function parsePatchToSplitRows(patch: string): SplitDiffRow[] {
  if (!patch.trim()) return [];
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  return parseHunkLines(lines, 0).rows;
}

export function firstAddedLineNumber(rows: readonly SplitDiffRow[]): number | undefined {
  for (const row of rows) {
    if (row.kind === 'pair' && row.right.kind === 'add' && row.right.lineNumber !== null) {
      return row.right.lineNumber;
    }
  }
  return undefined;
}

function parseSingleFileBlock(lines: string[], fallbackIndex: number): ParsedDiffFile {
  const header = parseDiffGitHeader(lines[0] ?? '');
  let oldPath = header.oldPath;
  let newPath = header.newPath;
  let status: ParsedDiffFile['status'] = 'M';
  let hasExplicitStatus = false;
  let isBinary = false;
  const metaLines: string[] = [];
  let hunkStart = -1;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('@@ ')) {
      if (HUNK_RE.test(line)) {
        hunkStart = i;
        break;
      }
    }

    if (line.startsWith('new file mode ')) {
      status = 'A';
      hasExplicitStatus = true;
      metaLines.push(line);
    } else if (line.startsWith('deleted file mode ')) {
      status = 'D';
      hasExplicitStatus = true;
      metaLines.push(line);
    } else if (line.startsWith('rename from ')) {
      status = 'R';
      hasExplicitStatus = true;
      oldPath = unquoteGitPath(line.slice('rename from '.length));
      metaLines.push(line);
    } else if (line.startsWith('rename to ')) {
      status = 'R';
      hasExplicitStatus = true;
      newPath = unquoteGitPath(line.slice('rename to '.length));
      metaLines.push(line);
    } else if (line.startsWith('copy from ')) {
      status = 'C';
      hasExplicitStatus = true;
      oldPath = unquoteGitPath(line.slice('copy from '.length));
      metaLines.push(line);
    } else if (line.startsWith('copy to ')) {
      status = 'C';
      hasExplicitStatus = true;
      newPath = unquoteGitPath(line.slice('copy to '.length));
      metaLines.push(line);
    } else if (line.startsWith('--- ')) {
      const raw = line.slice(4).trim();
      if (raw === '/dev/null') {
        if (!hasExplicitStatus) status = 'A';
      } else {
        oldPath = stripDiffPrefix(raw, 'a/');
      }
    } else if (line.startsWith('+++ ')) {
      const raw = line.slice(4).trim();
      if (raw === '/dev/null') {
        if (!hasExplicitStatus) status = 'D';
      } else {
        newPath = stripDiffPrefix(raw, 'b/');
      }
    } else if (
      line.startsWith('Binary files ')
      || line === 'GIT binary patch'
    ) {
      isBinary = true;
      metaLines.push(line);
    } else if (line.trim()) {
      metaLines.push(line);
    }
  }

  const parsedHunks = hunkStart >= 0
    ? parseHunkLines(lines, hunkStart, { allowBinaryLines: true })
    : { rows: [] as SplitDiffRow[], additions: 0, deletions: 0, isBinary: false, metaLines: [] as string[] };

  if (parsedHunks.isBinary) isBinary = true;
  if (parsedHunks.metaLines.length > 0) metaLines.push(...parsedHunks.metaLines);

  const resolvedPath = newPath ?? oldPath ?? `file-${fallbackIndex + 1}`;
  const includeOldPath = (status === 'R' || status === 'C') && oldPath && oldPath !== resolvedPath;
  return {
    key: `${fallbackIndex}:${includeOldPath ? `${oldPath}->` : ''}${resolvedPath}`,
    path: resolvedPath,
    ...(includeOldPath ? { oldPath } : {}),
    status,
    additions: parsedHunks.additions,
    deletions: parsedHunks.deletions,
    isBinary,
    metaLines,
    rows: parsedHunks.rows,
  };
}

function parseUnifiedDiffBody(lines: string[]): {
  files: ParsedDiffFile[];
  truncatedNotice?: string;
  diffNotice?: string;
} {
  let endIdx = lines.length;
  let truncatedNotice: string | undefined;
  let diffNotice: string | undefined;

  while (endIdx > 0 && lines[endIdx - 1].trim() === '') {
    endIdx -= 1;
  }

  if (endIdx > 0) {
    const tail = lines[endIdx - 1].trim();
    const truncMatch = TRUNCATED_RE.exec(tail);
    if (truncMatch) {
      truncatedNotice = `差异内容已按 ${Number.parseInt(truncMatch[1], 10).toLocaleString()} 字节截断`;
      endIdx -= 1;
      while (endIdx > 0 && lines[endIdx - 1].trim() === '') endIdx -= 1;
    }
  }

  const trimmed = lines.slice(0, endIdx);
  if (trimmed.length === 1 && trimmed[0].trim() === DIFF_UNAVAILABLE_NOTICE) {
    return { files: [], truncatedNotice, diffNotice: '差异内容不可用或过大' };
  }

  const files: ParsedDiffFile[] = [];
  let currentBlock: string[] | null = null;
  for (const line of trimmed) {
    if (line.startsWith('diff --git ')) {
      if (currentBlock) {
        files.push(parseSingleFileBlock(currentBlock, files.length));
      }
      currentBlock = [line];
    } else if (currentBlock) {
      currentBlock.push(line);
    } else if (line.trim() === DIFF_UNAVAILABLE_NOTICE) {
      diffNotice = '差异内容不可用或过大';
    }
  }
  if (currentBlock) {
    files.push(parseSingleFileBlock(currentBlock, files.length));
  }

  return {
    files,
    ...(truncatedNotice ? { truncatedNotice } : {}),
    ...(diffNotice ? { diffNotice } : {}),
  };
}

function isWrapperArtifact(lines: string[]): boolean {
  return lines.some(
    (line) =>
      line.startsWith(WRAPPER_HEADER_PREFIX)
      || line === WORKSPACE_CHANGES_HEADER
      || line === UNIFIED_DIFF_HEADER
      || line.startsWith(UNTRACKED_PREFIX)
      || line === REDACTED_HEADER,
  );
}

export function parseGitDiffArtifact(rawContent: string): ParsedGitDiffArtifact {
  const normalized = rawContent.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  if (!isWrapperArtifact(lines)) {
    const parsed = parseUnifiedDiffBody(lines);
    return {
      notes: [],
      statusItems: [],
      files: parsed.files,
      untrackedFiles: [],
      redactedLines: [],
      ...(parsed.truncatedNotice ? { truncatedNotice: parsed.truncatedNotice } : {}),
      ...(parsed.diffNotice ? { diffNotice: parsed.diffNotice } : {}),
    };
  }

  const notes: string[] = [];
  const statusItems: GitDiffStatusItem[] = [];
  const diffLines: string[] = [];
  const untrackedFiles: UntrackedPreviewSection[] = [];
  const redactedLines: string[] = [];

  type Section = 'preamble' | 'status' | 'diff' | 'untracked' | 'redacted';
  let section: Section = 'preamble';
  let currentUntracked: { path: string; lines: string[] } | null = null;

  const commitUntracked = () => {
    if (!currentUntracked) return;
    while (
      currentUntracked.lines.length > 0
      && currentUntracked.lines[currentUntracked.lines.length - 1] === ''
    ) {
      currentUntracked.lines.pop();
    }
    untrackedFiles.push({
      path: currentUntracked.path,
      content: currentUntracked.lines.join('\n'),
    });
    currentUntracked = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const prevEmpty = i === 0 || lines[i - 1] === '';

    if (section === 'preamble') {
      if (line === WORKSPACE_CHANGES_HEADER) {
        section = 'status';
        continue;
      }
      if (line === UNIFIED_DIFF_HEADER) {
        section = 'diff';
        continue;
      }
      if (line.startsWith(UNTRACKED_PREFIX)) {
        section = 'untracked';
        currentUntracked = { path: unquoteGitPath(line.slice(UNTRACKED_PREFIX.length)), lines: [] };
        continue;
      }
      if (line === REDACTED_HEADER) {
        section = 'redacted';
        continue;
      }
      if (line.startsWith('# Note: ')) {
        notes.push(line.slice('# Note: '.length));
      } else if (line.startsWith('# ') && !line.startsWith(WRAPPER_HEADER_PREFIX)) {
        notes.push(line.slice(2));
      }
      continue;
    }

    if (section === 'status') {
      if (line === UNIFIED_DIFF_HEADER) {
        section = 'diff';
        continue;
      }
      if (line.startsWith(UNTRACKED_PREFIX)) {
        section = 'untracked';
        currentUntracked = { path: unquoteGitPath(line.slice(UNTRACKED_PREFIX.length)), lines: [] };
        continue;
      }
      if (line === REDACTED_HEADER) {
        section = 'redacted';
        continue;
      }
      const item = parseStatusLine(line);
      if (item) statusItems.push(item);
      continue;
    }

    if (section === 'diff') {
      if (line.startsWith(UNTRACKED_PREFIX)) {
        section = 'untracked';
        currentUntracked = { path: unquoteGitPath(line.slice(UNTRACKED_PREFIX.length)), lines: [] };
        continue;
      }
      if (line === REDACTED_HEADER) {
        section = 'redacted';
        continue;
      }
      diffLines.push(line);
      continue;
    }

    if (section === 'untracked') {
      if (prevEmpty && line.startsWith(UNTRACKED_PREFIX)) {
        commitUntracked();
        currentUntracked = { path: unquoteGitPath(line.slice(UNTRACKED_PREFIX.length)), lines: [] };
        continue;
      }
      if (prevEmpty && line === REDACTED_HEADER) {
        commitUntracked();
        section = 'redacted';
        continue;
      }
      currentUntracked?.lines.push(line);
      continue;
    }

    if (line.trim()) {
      redactedLines.push(line.trim());
    }
  }

  commitUntracked();
  const parsed = parseUnifiedDiffBody(diffLines);

  return {
    notes,
    statusItems,
    files: parsed.files,
    untrackedFiles,
    redactedLines,
    ...(parsed.truncatedNotice ? { truncatedNotice: parsed.truncatedNotice } : {}),
    ...(parsed.diffNotice ? { diffNotice: parsed.diffNotice } : {}),
  };
}
