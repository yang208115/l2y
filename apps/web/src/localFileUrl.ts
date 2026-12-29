import { defaultUrlTransform } from 'react-markdown';

export interface ParsedLocalFileUrl {
  rawUrl: string;
  filePath: string;
  fileName: string;
  hash: string;
  displayPath: string;
  line?: number;
  endLine?: number;
}

export interface ParseLocalFileUrlOptions {
  workspacePath?: string;
}

export function buildLocalFileUrl(filePath: string, options?: { download?: boolean }): string {
  const params = new URLSearchParams({ path: filePath });
  if (options?.download) params.set('download', '1');
  return `/api/fs/file?${params.toString()}`;
}

const KNOWN_EXTENSIONLESS_FILES = new Set([
  'makefile',
  'dockerfile',
  'license',
  'changelog',
  'readme',
  'agents',
  'procfile',
  'justfile',
  'gemfile',
  'rakefile',
]);

const COMMON_WEB_TLD_RE =
  /\.(?:com|org|net|edu|gov|io|ai|co|cn|xyz|site|online|app|dev|me|tv|cc|gg)$/i;

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, '/');
}

function normalizeLocalPath(rawPath: string): string {
  const normalized = normalizeSlashes(rawPath);
  const winMatch = /^([A-Za-z]:)(\/.*)$/.exec(normalized);
  let root = '';
  let rest = normalized;
  if (winMatch) {
    root = `${winMatch[1]}/`;
    rest = winMatch[2];
  } else if (normalized.startsWith('/')) {
    root = '/';
    rest = normalized.slice(1);
  }

  const stack: string[] = [];
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return `${root}${stack.join('/')}`;
}

function resolveWorkspaceRelativePath(workspacePath: string, relPath: string): string | null {
  const trimmedWs = normalizeSlashes(workspacePath.trim());
  if (!trimmedWs.startsWith('/') && !/^[A-Za-z]:\//.test(trimmedWs)) {
    return null;
  }
  const normWs = normalizeLocalPath(trimmedWs);
  const base = normWs === '/' ? '/' : normWs.replace(/\/+$/, '');
  const combined = base === '/' ? `/${relPath}` : `${base}/${relPath}`;
  return normalizeLocalPath(combined);
}

function extractTrailingLineSuffix(rawPath: string): {
  pathWithoutLine: string;
  line?: number;
  endLine?: number;
  suffix: string;
} {
  const match = /^(.*?):(\d+)(?::(\d+))?(?:-(\d+)(?::\d+)?)?$/.exec(rawPath);
  if (!match) {
    return { pathWithoutLine: rawPath, suffix: '' };
  }
  const prefix = match[1];
  if (!prefix || /^[A-Za-z]$/.test(prefix)) {
    return { pathWithoutLine: rawPath, suffix: '' };
  }
  const start = Number(match[2]);
  if (!Number.isSafeInteger(start) || start < 1) {
    return { pathWithoutLine: rawPath, suffix: '' };
  }
  const suffix = rawPath.slice(prefix.length);
  if (match[4]) {
    const end = Number(match[4]);
    if (Number.isSafeInteger(end) && end >= start) {
      return { pathWithoutLine: prefix, line: start, endLine: end, suffix };
    }
  }
  return { pathWithoutLine: prefix, line: start, suffix };
}

function parseLineAnchor(hash: string): { line?: number; endLine?: number } {
  if (!hash) return {};
  const match = /^#L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(hash.trim());
  if (!match) return {};
  const start = Number(match[1]);
  if (!Number.isSafeInteger(start) || start < 1) return {};
  if (!match[2]) return { line: start };
  const end = Number(match[2]);
  if (Number.isSafeInteger(end) && end >= start) {
    return { line: start, endLine: end };
  }
  return { line: start };
}

function safeDecodePathname(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname
      .split('/')
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment.replace(/%[0-9A-Fa-f]{2}/g, (match) => {
            try {
              return decodeURIComponent(match);
            } catch {
              return match;
            }
          });
        }
      })
      .join('/');
  }
}

export function parseLocalFileUrl(
  rawHref: string | undefined,
  options?: ParseLocalFileUrlOptions,
): ParsedLocalFileUrl | null {
  const trimmed = rawHref?.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return null;

  if (/^file:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }

    if (parsed.protocol !== 'file:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== '' && host !== 'localhost') return null;

    const decoded = safeDecodePathname(parsed.pathname);
    let filePath = /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
    if (!filePath || /[\0\r\n]/.test(filePath)) return null;
    if (!filePath.startsWith('/') && !/^[A-Za-z]:\//.test(filePath)) return null;

    const hash = parsed.hash || '';
    const hashLines = parseLineAnchor(hash);
    let colonSuffix = '';
    let line = hashLines.line;
    let endLine = hashLines.endLine;

    if (line === undefined) {
      const extracted = extractTrailingLineSuffix(filePath);
      if (extracted.line !== undefined) {
        filePath = extracted.pathWithoutLine;
        line = extracted.line;
        endLine = extracted.endLine;
        colonSuffix = extracted.suffix;
      }
    }

    const fileName = filePath.split(/[\\/]/).filter(Boolean).pop() || filePath;
    const displayPath = hash
      ? `${filePath}${hash}`
      : colonSuffix
        ? `${filePath}${colonSuffix}`
        : filePath;

    return {
      rawUrl: trimmed,
      filePath,
      fileName,
      hash,
      displayPath,
      line,
      endLine,
    };
  }

  if (trimmed.startsWith('#') || trimmed.startsWith('?') || trimmed.startsWith('//')) {
    return null;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return null;
  }
  if (/^(?:mailto|tel|sms|data|javascript|vbscript|about|blob|view-source|chrome|edge|vscode|cursor|conversation):/i.test(trimmed)) {
    return null;
  }

  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const hash = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';
  if (!beforeHash || beforeHash.includes('?')) return null;

  const {
    pathWithoutLine,
    line: colonLine,
    endLine: colonEndLine,
    suffix: colonSuffix,
  } = extractTrailingLineSuffix(beforeHash);
  const decoded = normalizeSlashes(safeDecodePathname(pathWithoutLine));
  if (!decoded || /[\0\r\n]/.test(decoded)) return null;

  const hashLines = parseLineAnchor(hash);
  let filePath: string;

  if (decoded.startsWith('/')) {
    if (
      decoded === '/'
      || decoded.startsWith('//')
      || decoded === '/api'
      || decoded.startsWith('/api/')
      || decoded === '/internal'
      || decoded.startsWith('/internal/')
    ) {
      return null;
    }
    filePath = normalizeLocalPath(decoded);
  } else if (/^[A-Za-z]:\//.test(decoded)) {
    filePath = normalizeLocalPath(decoded);
  } else {
    const workspacePath = options?.workspacePath?.trim();
    if (!workspacePath) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(decoded)) return null;

    if (!decoded.startsWith('./') && !decoded.startsWith('../') && !decoded.includes('/')) {
      const hasLineAnchor = colonLine !== undefined || hashLines.line !== undefined;
      if (!hasLineAnchor && COMMON_WEB_TLD_RE.test(decoded)) {
        return null;
      }
      if (
        !hasLineAnchor
        && !decoded.includes('.')
        && !KNOWN_EXTENSIONLESS_FILES.has(decoded.toLowerCase())
      ) {
        return null;
      }
    }

    const resolved = resolveWorkspaceRelativePath(workspacePath, decoded);
    if (!resolved) return null;
    filePath = resolved;
  }

  const line = hashLines.line ?? colonLine;
  const endLine = hashLines.line !== undefined ? hashLines.endLine : colonEndLine;
  const fileName = filePath.split(/[\\/]/).filter(Boolean).pop() || filePath;
  const displayPath = hash
    ? `${filePath}${hash}`
    : colonSuffix
      ? `${filePath}${colonSuffix}`
      : filePath;

  return {
    rawUrl: trimmed,
    filePath,
    fileName,
    hash,
    displayPath,
    line,
    endLine,
  };
}

export function markdownUrlTransform(
  url: string,
  key: string,
  node: { tagName?: string },
  workspacePath?: string,
): string {
  if (
    ((key === 'href' && node?.tagName === 'a') || (key === 'src' && node?.tagName === 'img'))
    && parseLocalFileUrl(url, { workspacePath })
  ) {
    return url;
  }
  return defaultUrlTransform(url);
}

function isBareAbsoluteLocalDestination(text: string): boolean {
  return (
    (text.startsWith('/') && !text.startsWith('//') && !/^\/(?:api|internal)(?:\/|$|[ \t)])/i.test(text))
    || /^[A-Za-z]:[\\/]/.test(text)
  );
}

function looksLikeRelativeLocalDestination(urlPart: string): boolean {
  if (
    urlPart.startsWith('./')
    || urlPart.startsWith('../')
    || isBareAbsoluteLocalDestination(urlPart)
  ) {
    return true;
  }
  return (
    urlPart.includes('/')
    && /(?:\.[A-Za-z0-9]{1,12}|:\d+(?::\d+)?(?:-\d+)?|#L?\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i.test(urlPart)
  );
}

function normalizeLocalFileDestination(rawInner: string, workspacePath?: string): string | null {
  const leadingMatch = /^[ \t]*/.exec(rawInner);
  const leadingWs = leadingMatch ? leadingMatch[0] : '';
  const afterLeading = rawInner.slice(leadingWs.length);
  const trailingMatch = /[ \t]*$/.exec(afterLeading);
  const trailingWs = trailingMatch ? trailingMatch[0] : '';
  const core =
    trailingWs.length > 0 ? afterLeading.slice(0, afterLeading.length - trailingWs.length) : afterLeading;

  if (!core || core.startsWith('<')) {
    return null;
  }

  const isFileScheme = /^file:\/\//i.test(core);
  if (!isFileScheme) {
    if (!isBareAbsoluteLocalDestination(core) && !workspacePath?.trim()) return null;
    if (/[\[\]]/.test(core)) return null;
    if (/^(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|sms|data|javascript|vbscript|about|blob|view-source|chrome|edge|vscode|cursor|conversation):|[#?]|\/\/)/i.test(core)) {
      return null;
    }
  }

  // Separate an optional CommonMark link title without mistaking apostrophes in paths for titles.
  const titleMatch = /^(.*?)([ \t]+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'))$/.exec(core);
  const urlPart = titleMatch ? titleMatch[1].replace(/[ \t]+$/, '') : core;
  const titlePart = titleMatch ? titleMatch[2] : '';

  if (!/[ \t]/.test(urlPart)) {
    return null;
  }
  if (!isFileScheme && !looksLikeRelativeLocalDestination(urlPart)) {
    return null;
  }

  const encodedUrl = urlPart.replace(/ /g, '%20').replace(/\t/g, '%09');
  if (!parseLocalFileUrl(encodedUrl, { workspacePath })) {
    return null;
  }

  return `${leadingWs}${encodedUrl}${titlePart}${trailingWs}`;
}

function stripBlockquoteAndIndent(line: string): string {
  return line.replace(/^(?:[ ]{0,3}>[ \t]?)*[ \t]*/, '');
}

function matchOpeningFence(line: string): { char: '`' | '~'; length: number } | null {
  const stripped = stripBlockquoteAndIndent(line);
  const match = /^(`{3,}|~{3,})(.*)$/.exec(stripped);
  if (!match) return null;
  const marker = match[1];
  const info = match[2];
  if (marker[0] === '`' && info.includes('`')) {
    return null;
  }
  return { char: marker[0] as '`' | '~', length: marker.length };
}

function isClosingFence(line: string, fence: { char: '`' | '~'; length: number }): boolean {
  const stripped = stripBlockquoteAndIndent(line);
  const re = fence.char === '`' ? /^(`{3,})[ \t]*$/ : /^(~{3,})[ \t]*$/;
  const match = re.exec(stripped);
  return match !== null && match[1].length >= fence.length;
}

/**
 * Normalizes unencoded horizontal whitespace inside Markdown local file link destinations
 * outside of code blocks and inline code spans so CommonMark parsers recognize them as links.
 */
export function normalizeMarkdownLocalFileLinks(markdown: string, workspacePath?: string): string {
  const trimmedWorkspace = workspacePath?.trim() || undefined;
  if (
    !markdown
    || (
      !trimmedWorkspace
      && !/file:\/\//i.test(markdown)
      && !/(?:\]\([ \t]*|^(?:[ ]{0,3}>[ \t]?)*[ ]{0,3}\[[^\]\r\n]+\]:[ \t]*)(?:\/(?!\/)|[A-Za-z]:[\\/])/m.test(markdown)
    )
  ) {
    return markdown;
  }

  const len = markdown.length;
  const out: string[] = [];
  let lastEmit = 0;
  let fence: { char: '`' | '~'; length: number } | null = null;
  let bracketDepth = 0;
  const unmatchedBacktickLengths = new Set<number>();

  function getLineBounds(start: number): {
    lineEnd: number;
    contentEnd: number;
    nextLineStart: number;
  } {
    const nl = markdown.indexOf('\n', start);
    const lineEnd = nl === -1 ? len : nl;
    const contentEnd = lineEnd > start && markdown[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;
    const nextLineStart = nl === -1 ? len : nl + 1;
    return { lineEnd, contentEnd, nextLineStart };
  }

  function findClosingBacktickRun(startPos: number, targetLen: number): number {
    let p = startPos;
    while (p < len) {
      const ch = markdown[p];
      if (ch === '\n') {
        const nextStart = p + 1;
        if (nextStart >= len) return -1;
        const bounds = getLineBounds(nextStart);
        const nextLine = markdown.slice(nextStart, bounds.contentEnd);
        if (/^[ \t]*$/.test(nextLine) || matchOpeningFence(nextLine) !== null) {
          return -1;
        }
        p = nextStart;
        continue;
      }
      if (ch === '`') {
        let runEnd = p + 1;
        while (runEnd < len && markdown[runEnd] === '`') {
          runEnd++;
        }
        if (runEnd - p === targetLen) {
          return runEnd;
        }
        p = runEnd;
        continue;
      }
      p++;
    }
    return -1;
  }

  let lineStart = 0;
  while (lineStart < len) {
    let { lineEnd, contentEnd, nextLineStart } = getLineBounds(lineStart);
    const line = markdown.slice(lineStart, contentEnd);

    if (fence !== null) {
      if (isClosingFence(line, fence)) {
        fence = null;
      }
      if (nextLineStart <= lineStart) break;
      lineStart = nextLineStart;
      continue;
    }

    const opened = matchOpeningFence(line);
    if (opened !== null) {
      fence = opened;
      bracketDepth = 0;
      unmatchedBacktickLengths.clear();
      if (nextLineStart <= lineStart) break;
      lineStart = nextLineStart;
      continue;
    }

    if (/^[ \t]*$/.test(line)) {
      bracketDepth = 0;
      unmatchedBacktickLengths.clear();
      if (nextLineStart <= lineStart) break;
      lineStart = nextLineStart;
      continue;
    }

    if (bracketDepth === 0) {
      const refMatch = /^((?:[ ]{0,3}>[ \t]?)*[ ]{0,3}\[[^\]\r\n]+\]:[ \t]*)([^\r\n]+)$/.exec(line);
      if (refMatch) {
        const destStart = lineStart + refMatch[1].length;
        const normalized = normalizeLocalFileDestination(refMatch[2], trimmedWorkspace);
        if (normalized !== null) {
          out.push(markdown.slice(lastEmit, destStart), normalized);
          lastEmit = contentEnd;
        }
        if (nextLineStart <= lineStart) break;
        lineStart = nextLineStart;
        continue;
      }
    }

    let i = lineStart;
    while (i < contentEnd) {
      const ch = markdown[i];

      if (ch === '`') {
        let runEnd = i + 1;
        while (runEnd < len && markdown[runEnd] === '`') {
          runEnd++;
        }
        const runLen = runEnd - i;
        if (!unmatchedBacktickLengths.has(runLen)) {
          const closeEnd = findClosingBacktickRun(runEnd, runLen);
          if (closeEnd !== -1) {
            i = closeEnd;
            if (closeEnd > lineEnd) {
              ({ lineEnd, contentEnd, nextLineStart } = getLineBounds(closeEnd));
            }
            continue;
          }
          unmatchedBacktickLengths.add(runLen);
        }
        i = runEnd;
        continue;
      }

      if (ch === '\\') {
        i += i + 1 < contentEnd ? 2 : 1;
        continue;
      }

      if (ch === '[') {
        bracketDepth++;
        i++;
        continue;
      }

      if (ch === ']') {
        if (bracketDepth > 0) {
          bracketDepth--;
          if (i + 1 < contentEnd && markdown[i + 1] === '(') {
            const destStart = i + 2;
            let urlStart = destStart;
            while (urlStart < contentEnd && (markdown[urlStart] === ' ' || markdown[urlStart] === '\t')) {
              urlStart++;
            }
            const isFileUrl = markdown.slice(urlStart, urlStart + 7).toLowerCase() === 'file://';
            const nextSlice = markdown.slice(urlStart, urlStart + 24);
            const isBareAbsoluteStart = isBareAbsoluteLocalDestination(nextSlice);
            const canTryLocal =
              isFileUrl
              || isBareAbsoluteStart
              || (
                Boolean(trimmedWorkspace)
                && urlStart < contentEnd
                && !/^[<#?]/.test(markdown[urlStart])
                && !markdown.startsWith('//', urlStart)
                && !/^(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|sms|data|javascript|vbscript|about|blob|view-source|chrome|edge|vscode|cursor|conversation):)/i.test(
                  nextSlice,
                )
              );

            if (canTryLocal) {
              let parenDepth = 1;
              let j = urlStart;
              while (j < contentEnd) {
                const c = markdown[j];
                if (c === '\\' && j + 1 < contentEnd) {
                  const nextChar = markdown[j + 1];
                  if (nextChar === '(' || nextChar === ')' || nextChar === '\\') {
                    j += 2;
                    continue;
                  }
                }
                if (c === '(') {
                  parenDepth++;
                } else if (c === ')') {
                  parenDepth--;
                  if (parenDepth === 0) break;
                }
                j++;
              }
              if (parenDepth === 0) {
                const normalized = normalizeLocalFileDestination(
                  markdown.slice(destStart, j),
                  trimmedWorkspace,
                );
                if (normalized !== null) {
                  out.push(markdown.slice(lastEmit, destStart), normalized);
                  lastEmit = j;
                  i = j + 1;
                  continue;
                }
                if (isFileUrl) {
                  i = j + 1;
                  continue;
                }
              }
              i += 2;
              continue;
            }
          }
        }
        i++;
        continue;
      }

      i++;
    }

    if (nextLineStart <= lineStart) break;
    lineStart = nextLineStart;
  }

  if (out.length === 0) {
    return markdown;
  }
  out.push(markdown.slice(lastEmit));
  return out.join('');
}
