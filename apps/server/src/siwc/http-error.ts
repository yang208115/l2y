const CHALLENGE_MARKERS =
  /just a moment|cf-chl|_cf_chl_opt|attention required|enable javascript and cookies|challenge-platform/iu;
const SAFE_SHORT_TEXT = /^[\p{L}\p{N} .,:;'()_-]{1,160}$/u;
const SUPPORT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,80}$/u;
const MAX_RETRY_AFTER_MS = 5 * 60_000;

export type CodexHttpFailureKind = 'renew' | 'blocked' | 'denied' | 'rate_limit' | 'other';

export interface CodexHttpFailure {
  kind: CodexHttpFailureKind;
  message: string;
  retryAfterMs?: number;
  requestId?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Read response text up to `maxBytes` without consuming the caller's response when cloning is supported. */
export async function readTextWithin(response: Response, maxBytes: number): Promise<string> {
  const target = typeof response.clone === 'function' ? response.clone() : response;
  if (!target.body) return '';
  const reader = target.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      const remaining = maxBytes - bytes;
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        bytes += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(buf);
      bytes += buf.length;
    }
  } catch {
    return '';
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, bytes).toString('utf8');
}

/** Read and parse a JSON response body while enforcing a strict maximum decoded byte size. */
export async function readJsonWithin(response: Response, maxBytes: number): Promise<unknown> {
  const contentLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error('Codex 响应体积超出允许限制');
  }
  if (!response.body) {
    throw new Error('Codex 返回了空响应');
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      bytes += buf.length;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('Codex 响应体积超出允许限制');
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('响应体积超出')) throw err;
    throw new Error('读取 Codex 响应失败');
  }
  const raw = Buffer.concat(chunks, bytes).toString('utf8');
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error('Codex 返回的 JSON 格式无效');
  }
}

export async function isBlockedByNetwork(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  try {
    const header = (name: string) => String(response.headers?.get?.(name) ?? '');
    if (/challenge/iu.test(header('cf-mitigated'))) return true;
    if (!/html/iu.test(header('content-type'))) return false;
    if (/cloudflare/iu.test(header('server'))) return true;
    const text = await readTextWithin(response, 8192);
    return CHALLENGE_MARKERS.test(text);
  } catch {
    return false;
  }
}

function extractRetryAfterMs(response: Response, nowMs: number): number | undefined {
  const raw = response.headers?.get?.('retry-after')?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  const delay = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : Date.parse(raw) - nowMs;
  if (!Number.isFinite(delay) || delay < 0) return undefined;
  return Math.min(delay, MAX_RETRY_AFTER_MS);
}

function formatResetDuration(resetAtMs: number, nowMs: number): string {
  const minutes = Math.max(1, Math.ceil((resetAtMs - nowMs) / 60_000));
  return minutes >= 120 ? `约 ${Math.round(minutes / 60)} 小时后重置` : `约 ${minutes} 分钟后重置`;
}

function extractSupportId(response: Response): string | undefined {
  const candidate =
    response.headers?.get?.('x-codex-imagegen-request-id') ??
    response.headers?.get?.('x-request-id') ??
    response.headers?.get?.('cf-ray');
  return typeof candidate === 'string' && SUPPORT_ID_PATTERN.test(candidate.trim())
    ? candidate.trim()
    : undefined;
}

export async function classifyCodexHttpFailure(
  response: Response,
  nowMs = Date.now(),
): Promise<CodexHttpFailure> {
  const requestId = extractSupportId(response);

  if (response.status === 401) {
    return {
      kind: 'renew',
      message: 'ChatGPT 订阅授权已失效，请重新登录',
      ...(requestId ? { requestId } : {}),
    };
  }

  if (response.status === 403) {
    if (await isBlockedByNetwork(response)) {
      return {
        kind: 'blocked',
        message:
          '请求在到达 ChatGPT 前被网络或 Cloudflare 拦截（HTTP 403），登录状态本身正常，请稍后重试或检查代理/VPN',
        ...(requestId ? { requestId } : {}),
      };
    }

    let reason: string | undefined;
    try {
      const text = await readTextWithin(response, 16 * 1024);
      const parsed = JSON.parse(text) as unknown;
      if (isPlainRecord(parsed)) {
        const err = isPlainRecord(parsed.error) ? parsed.error : undefined;
        const candidates = [err?.message, parsed.detail, err?.code];
        for (const item of candidates) {
          if (typeof item === 'string' && SAFE_SHORT_TEXT.test(item.trim())) {
            reason = item.trim();
            break;
          }
        }
      }
    } catch {
      /* Ignore unreadable refusal body. */
    }

    return {
      kind: 'denied',
      message: `ChatGPT 拒绝了本次订阅请求（HTTP 403${reason ? `：${reason}` : ''}）。当前账号或工作区订阅方案可能未包含该能力，重新登录通常无法解决。`,
      ...(requestId ? { requestId } : {}),
    };
  }

  if (response.status === 429) {
    const retryAfterMs = extractRetryAfterMs(response, nowMs);
    let resetNote = '';
    try {
      const text = await readTextWithin(response, 16 * 1024);
      const parsed = JSON.parse(text) as unknown;
      const err = isPlainRecord(parsed) && isPlainRecord(parsed.error) ? parsed.error : undefined;
      if (err) {
        const atMs =
          typeof err.resets_at === 'number' && Number.isSafeInteger(err.resets_at) && err.resets_at > 0
            ? err.resets_at * 1000
            : typeof err.resets_in_seconds === 'number' &&
                Number.isSafeInteger(err.resets_in_seconds) &&
                err.resets_in_seconds > 0
              ? nowMs + err.resets_in_seconds * 1000
              : undefined;
        if (atMs !== undefined) {
          resetNote = `（${formatResetDuration(atMs, nowMs)}）`;
        }
      }
    } catch {
      /* Ignore unreadable rate-limit body. */
    }

    return {
      kind: 'rate_limit',
      message: `ChatGPT 订阅额度或请求频率已达上限${resetNote}，请稍后再试`,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(requestId ? { requestId } : {}),
    };
  }

  let detail: string | undefined;
  try {
    const text = await readTextWithin(response, 8192);
    const parsed = JSON.parse(text) as unknown;
    if (isPlainRecord(parsed)) {
      const err = isPlainRecord(parsed.error) ? parsed.error : undefined;
      const msg = typeof err?.message === 'string' ? err.message.trim() : undefined;
      if (msg && msg.length <= 200) {
        detail = msg;
      }
    }
  } catch {
    /* Ignore unreadable error body. */
  }

  return {
    kind: 'other',
    message: detail
      ? `ChatGPT 订阅接口请求失败（HTTP ${response.status}：${detail}）`
      : `ChatGPT 订阅接口请求失败（HTTP ${response.status}）`,
    ...(requestId ? { requestId } : {}),
  };
}
