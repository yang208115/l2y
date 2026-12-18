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

export function parseLocalFileUrl(rawHref: string | undefined): ParsedLocalFileUrl | null {
  const trimmed = rawHref?.trim();
  if (!trimmed || !/^file:\/\//i.test(trimmed)) return null;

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
  const filePath = /^\/[A-Za-z]:\//.test(decoded) ? decoded.slice(1) : decoded;
  if (!filePath || /[\0\r\n]/.test(filePath)) return null;
  if (!filePath.startsWith('/') && !/^[A-Za-z]:\//.test(filePath)) return null;

  const fileName = filePath.split(/[\\/]/).filter(Boolean).pop() || filePath;
  const hash = parsed.hash || '';
  const displayPath = hash ? `${filePath}${hash}` : filePath;
  const { line, endLine } = parseLineAnchor(hash);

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
): string {
  if (key === 'href' && node?.tagName === 'a' && parseLocalFileUrl(url)) {
    return url;
  }
  return defaultUrlTransform(url);
}

function normalizeLocalFileDestination(rawInner: string): string | null {
  const leadingMatch = /^[ \t]*/.exec(rawInner);
  const leadingWs = leadingMatch ? leadingMatch[0] : '';
  const afterLeading = rawInner.slice(leadingWs.length);
  const trailingMatch = /[ \t]*$/.exec(afterLeading);
  const trailingWs = trailingMatch ? trailingMatch[0] : '';
  const core =
    trailingWs.length > 0 ? afterLeading.slice(0, afterLeading.length - trailingWs.length) : afterLeading;

  if (!core || core.startsWith('<') || !/^file:\/\//i.test(core)) {
    return null;
  }

  // Separate an optional CommonMark link title without mistaking apostrophes in paths for titles.
  const titleMatch = /^(.*?)([ \t]+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'))$/.exec(core);
  const urlPart = titleMatch ? titleMatch[1].replace(/[ \t]+$/, '') : core;
  const titlePart = titleMatch ? titleMatch[2] : '';

  if (!/[ \t]/.test(urlPart)) {
    return null;
  }

  const encodedUrl = urlPart.replace(/ /g, '%20').replace(/\t/g, '%09');
  if (!parseLocalFileUrl(encodedUrl)) {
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
 * Normalizes unencoded horizontal whitespace inside Markdown `file://` link destinations
 * outside of code blocks and inline code spans so CommonMark parsers recognize them as links.
 */
export function normalizeMarkdownLocalFileLinks(markdown: string): string {
  if (!markdown || !/file:\/\//i.test(markdown)) {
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
      const refMatch = /^((?:[ ]{0,3}>[ \t]?)*[ ]{0,3}\[[^\]\r\n]+\]:[ \t]*)(file:\/\/[^\r\n]+)$/i.exec(line);
      if (refMatch) {
        const destStart = lineStart + refMatch[1].length;
        const normalized = normalizeLocalFileDestination(refMatch[2]);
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
            if (markdown.slice(urlStart, urlStart + 7).toLowerCase() === 'file://') {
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
                const normalized = normalizeLocalFileDestination(markdown.slice(destStart, j));
                if (normalized !== null) {
                  out.push(markdown.slice(lastEmit, destStart), normalized);
                  lastEmit = j;
                }
                i = j + 1;
                continue;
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
