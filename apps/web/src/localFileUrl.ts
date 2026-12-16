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
