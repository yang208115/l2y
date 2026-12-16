import { APICallError, NoOutputGeneratedError } from 'ai';

export const DEFAULT_MAX_STREAM_RETRIES = 3;
export const DEFAULT_MAX_TOTAL_STREAM_RETRIES = 6;
export const DEFAULT_RETRY_BASE_DELAY_MS = 1000;
export const MAX_RETRY_DELAY_MS = 10_000;

const MAX_CAUSE_DEPTH = 8;
const MAX_OVERLAP_WINDOW = 200;
const MAX_LEADING_WS_FOR_DEDUP = 4;

const RETRYABLE_NETWORK_CODES = new Set([
  'UND_ERR_SOCKET',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENETRESET',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ERR_STREAM_PREMATURE_CLOSE',
  'SocketError',
  'ConnectionClosed',
  'ConnectionRefused',
  'FailedToOpenSocket',
]);

const RETRYABLE_STATUS_CODES = new Set([408, 409, 429]);

const PERMANENT_FAILURE_PATTERNS = [
  /insufficient_quota/i,
  /exceeded your current quota/i,
  /\bbilling\b/i,
  /invalid_api_key/i,
  /incorrect api key/i,
  /\bauthentication\b/i,
  /\bunauthorized\b/i,
  /permission denied/i,
  /context_length_exceeded/i,
  /maximum context length/i,
  /content_filter/i,
  /invalid_request_error/i,
  /model_not_found/i,
  /ChatGPT 订阅额度/u,
  /ChatGPT 订阅授权已失效/u,
  /ChatGPT 拒绝了本次订阅请求/u,
  /被网络或 Cloudflare 拦截/u,
  /尚未登录 ChatGPT/u,
  /请重新登录/u,
  /已达上限/u,
];

const TRANSIENT_MESSAGE_PATTERNS = [
  /\bterminated\b/i,
  /other side closed/i,
  /socket hang up/i,
  /premature close/i,
  /failed to process successful response/i,
  /fetch failed|failed to fetch|network error/i,
  /connection reset|connection closed|broken pipe|unexpected eof|stream (?:closed|disconnected|interrupted|reset)|econnreset|etimedout|epipe|und_err_socket/i,
  /overloaded|temporarily unavailable|service unavailable|bad gateway|gateway timeout|internal server error|server_error/i,
];

const SIGNIFICANT_CONTENT_RE = /\p{L}|\p{N}/u;
const CJK_SCRIPT_RE =
  /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u;

interface ErrorNode {
  raw: unknown;
  name?: string;
  message: string;
  code?: string;
  statusCode?: number;
  isRetryable?: boolean;
  responseBody?: string;
  retryAfterMs?: number;
  responseHeaders?: Record<string, string>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectErrorChain(error: unknown): ErrorNode[] {
  const nodes: ErrorNode[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  let depth = 0;

  while (current !== undefined && current !== null && depth < MAX_CAUSE_DEPTH) {
    if (seen.has(current)) break;
    seen.add(current);
    depth++;

    if (current instanceof Error) {
      const rec = current as Error & {
        code?: unknown;
        statusCode?: unknown;
        status?: unknown;
        isRetryable?: unknown;
        responseBody?: unknown;
        retryAfterMs?: unknown;
        responseHeaders?: unknown;
      };
      const rawCode = rec.code;
      const rawStatus =
        typeof rec.statusCode === 'number'
          ? rec.statusCode
          : typeof rec.status === 'number'
            ? rec.status
            : undefined;
      nodes.push({
        raw: current,
        name: current.name,
        message: current.message || '',
        code:
          typeof rawCode === 'string' || typeof rawCode === 'number'
            ? String(rawCode).trim()
            : undefined,
        statusCode: rawStatus,
        isRetryable: typeof rec.isRetryable === 'boolean' ? rec.isRetryable : undefined,
        responseBody: typeof rec.responseBody === 'string' ? rec.responseBody : undefined,
        retryAfterMs:
          typeof rec.retryAfterMs === 'number' && Number.isFinite(rec.retryAfterMs)
            ? rec.retryAfterMs
            : undefined,
        responseHeaders: isPlainRecord(rec.responseHeaders)
          ? (rec.responseHeaders as Record<string, string>)
          : undefined,
      });
      current = current.cause;
    } else if (isPlainRecord(current)) {
      const rawCode = current.code;
      const rawStatus =
        typeof current.statusCode === 'number'
          ? current.statusCode
          : typeof current.status === 'number'
            ? current.status
            : undefined;
      nodes.push({
        raw: current,
        name: typeof current.name === 'string' ? current.name : undefined,
        message: typeof current.message === 'string' ? current.message : '',
        code:
          typeof rawCode === 'string' || typeof rawCode === 'number'
            ? String(rawCode).trim()
            : undefined,
        statusCode: rawStatus,
        isRetryable:
          typeof current.isRetryable === 'boolean' ? current.isRetryable : undefined,
        responseBody:
          typeof current.responseBody === 'string' ? current.responseBody : undefined,
        retryAfterMs:
          typeof current.retryAfterMs === 'number' && Number.isFinite(current.retryAfterMs)
            ? current.retryAfterMs
            : undefined,
        responseHeaders: isPlainRecord(current.responseHeaders)
          ? (current.responseHeaders as Record<string, string>)
          : undefined,
      });
      current = current.cause;
    } else {
      nodes.push({
        raw: current,
        message: String(current),
      });
      break;
    }
  }

  return nodes;
}

/** Determine whether an error from streamText/provider transport is safe and worthwhile to retry. */
export function isRetryableStreamError(error: unknown): boolean {
  if (error === undefined || error === null) return false;
  const nodes = collectErrorChain(error);

  let hasRetryableNetworkCode = false;
  let hasExplicitNonRetryable = false;

  for (const node of nodes) {
    if (node.name === 'AbortError') return false;

    if (
      node.statusCode !== undefined
      && node.statusCode >= 400
      && node.statusCode < 500
      && !RETRYABLE_STATUS_CODES.has(node.statusCode)
    ) {
      return false;
    }

    const haystack = node.responseBody ? `${node.message}\n${node.responseBody}` : node.message;
    if (haystack && PERMANENT_FAILURE_PATTERNS.some((pattern) => pattern.test(haystack))) {
      return false;
    }

    if (node.code && RETRYABLE_NETWORK_CODES.has(node.code)) {
      hasRetryableNetworkCode = true;
    }
    if (node.isRetryable === false) {
      hasExplicitNonRetryable = true;
    }
  }

  if (hasExplicitNonRetryable && !hasRetryableNetworkCode) {
    return false;
  }

  if (hasRetryableNetworkCode) return true;

  for (const node of nodes) {
    if (APICallError.isInstance(node.raw) && node.raw.isRetryable === true) {
      return true;
    }
    if (node.isRetryable === true) {
      return true;
    }
    if (
      NoOutputGeneratedError.isInstance(node.raw)
      || node.name === 'AI_NoOutputGeneratedError'
    ) {
      return true;
    }
    if (
      node.statusCode !== undefined
      && (RETRYABLE_STATUS_CODES.has(node.statusCode)
        || (node.statusCode >= 500 && node.statusCode <= 599))
    ) {
      return true;
    }
    if (node.message && TRANSIENT_MESSAGE_PATTERNS.some((pattern) => pattern.test(node.message))) {
      return true;
    }
  }

  return false;
}

function parseRetryAfterHeader(headers: Record<string, string> | undefined): number | undefined {
  if (!headers) return undefined;
  let raw: string | undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'retry-after' && typeof value === 'string') {
      raw = value.trim();
      break;
    }
  }
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

/** Compute exponential backoff delay in ms, honoring Retry-After hints when present. */
export function computeStreamRetryDelayMs(
  error: unknown,
  attempt: number,
  baseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
): number {
  if (baseDelayMs <= 0) return 0;

  const nodes = collectErrorChain(error);
  for (const node of nodes) {
    const hinted = node.retryAfterMs ?? parseRetryAfterHeader(node.responseHeaders);
    if (hinted !== undefined && Number.isFinite(hinted) && hinted >= 0) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.max(baseDelayMs, hinted));
    }
  }

  const exponent = Math.max(0, attempt - 1);
  return Math.min(MAX_RETRY_DELAY_MS, baseDelayMs * 2 ** exponent);
}

/** Sleep for `ms`, waking early if `signal` aborts. */
export async function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return;

  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Instruct the model to continue seamlessly right after the interrupted text cutoff. */
export function buildContinuationPrompt(partialText: string): string {
  const tail = partialText.slice(-80);
  return [
    '[System notice: Your previous output stream was interrupted due to a transient network disconnect.]',
    'The text already delivered to the user is in your immediately preceding assistant message above.',
    `It stopped right after: ${JSON.stringify(tail)}`,
    'Continue seamlessly from the exact cutoff point to finish your response.',
    'Rules:',
    '- Output ONLY the remaining continuation starting immediately after the cutoff.',
    '- Do NOT repeat or rephrase text already sent, and do NOT mention or apologize for the interruption.',
    '- Preserve the exact language, tone, formatting, and any open Markdown blocks (lists, tables, code fences).',
  ].join('\n');
}

export interface ContinuationOverlapDeduper {
  push(delta: string): string;
  flush(): string;
  readonly done: boolean;
}

function isSignificantOverlap(matched: string, fullPrevious: string): boolean {
  if (!SIGNIFICANT_CONTENT_RE.test(matched)) return false;
  if (CJK_SCRIPT_RE.test(matched)) return matched.length >= 3;
  if (matched === fullPrevious && fullPrevious.trim().length >= 3) return true;
  return matched.length >= 6;
}

function findBestOverlap(
  tail: string,
  tailTrimmed: string,
  candidate: string,
  fullPrevious: string,
): number {
  const maxExact = Math.min(tail.length, candidate.length);
  for (let len = maxExact; len >= 1; len--) {
    const prefix = candidate.slice(0, len);
    if (tail.endsWith(prefix) && isSignificantOverlap(prefix, fullPrevious)) {
      return len;
    }
  }

  const wsLen = candidate.length - candidate.trimStart().length;
  if (wsLen > 0 && wsLen <= MAX_LEADING_WS_FOR_DEDUP) {
    const rest = candidate.slice(wsLen);
    const maxTrimmed = Math.min(tailTrimmed.length, rest.length);
    for (let len = maxTrimmed; len >= 1; len--) {
      const prefix = rest.slice(0, len);
      if (tailTrimmed.endsWith(prefix) && isSignificantOverlap(prefix, fullPrevious)) {
        return wsLen + len;
      }
    }
  }

  return 0;
}

function couldGrowLongerOverlap(tail: string, tailTrimmed: string, buf: string): boolean {
  if (buf.length >= tail.length + MAX_LEADING_WS_FOR_DEDUP) return false;

  if (tail.includes(buf)) {
    if (tail.endsWith(buf) && tail.indexOf(buf) === tail.length - buf.length) {
      // Already anchored at the very end of `tail` with no earlier occurrence;
      // future characters cannot extend a match inside `tail`.
    } else {
      return true;
    }
  }

  const wsLen = buf.length - buf.trimStart().length;
  if (wsLen > 0 && wsLen <= MAX_LEADING_WS_FOR_DEDUP) {
    const rest = buf.slice(wsLen);
    if (rest.length === 0) return true;
    if (tailTrimmed.includes(rest)) {
      if (
        tailTrimmed.endsWith(rest)
        && tailTrimmed.indexOf(rest) === tailTrimmed.length - rest.length
      ) {
        return false;
      }
      return true;
    }
  }

  return false;
}

/**
 * Buffer only the minimal leading prefix of a continuation response needed to strip
 * repeated tail text from `previousText`, emitting non-overlapping deltas immediately.
 */
export function createContinuationOverlapDeduper(
  previousText: string,
): ContinuationOverlapDeduper {
  const tail = previousText.slice(-MAX_OVERLAP_WINDOW);
  const tailTrimmed = tail.trimEnd();
  let buffer = '';
  let finished = tail.length === 0;

  const resolveBuffer = (): string => {
    const cut = findBestOverlap(tail, tailTrimmed, buffer, previousText);
    const out = buffer.slice(cut);
    buffer = '';
    finished = true;
    return out;
  };

  return {
    get done() {
      return finished;
    },
    push(delta: string): string {
      if (finished || !delta) return delta;
      buffer += delta;
      if (couldGrowLongerOverlap(tail, tailTrimmed, buffer)) {
        return '';
      }
      return resolveBuffer();
    },
    flush(): string {
      if (finished || !buffer) {
        finished = true;
        buffer = '';
        return '';
      }
      return resolveBuffer();
    },
  };
}
