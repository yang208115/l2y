import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { SiwcAuthManager } from './auth-manager.js';
import {
  CODEX_BACKEND_BASE_URL,
  CODEX_OAUTH_ORIGINATOR,
  CODEX_USER_AGENT,
} from './constants.js';
import { classifyCodexHttpFailure, readJsonWithin } from './http-error.js';
import { SiwcError } from './types.js';

const DEFAULT_SEARCH_MODEL = 'gpt-5.6-luna';
const MAX_OUTPUT_TOKENS = 4096;
const MAX_SOURCE_DATE_CHARS = 64;
const MAX_FETCH_CONTENT_CHARS = 64_000;
const MAX_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024;
const RETRYABLE_STATUSES = new Set([500, 502, 503, 504]);

export interface CodexSearchSource {
  url: string;
  title: string;
  snippet?: string;
  publishedAt?: string;
}

export interface CodexSearchResult {
  sources: CodexSearchSource[];
  output?: string;
}

export interface CodexFetchResult {
  url: string;
  content: string;
  truncated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function displayText(value: unknown): string | undefined {
  const raw = nonEmpty(value)?.replace(/\s+/gu, ' ').trim();
  return raw && raw.length > 0 ? raw : undefined;
}

function boundedDisplayText(value: unknown, max: number): string | undefined {
  const text = displayText(value);
  if (text === undefined) return undefined;
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function normalizeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 8192) return undefined;
  try {
    const parsed = new URL(raw);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password
    ) {
      return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

function parseSource(value: unknown): CodexSearchSource | undefined {
  if (!isRecord(value)) return undefined;
  const rawUrl = nonEmpty(value.url);
  if (!rawUrl) return undefined;
  const href = normalizeHttpUrl(rawUrl);
  if (!href) return undefined;
  const parsed = new URL(href);
  const title = displayText(value.title) ?? parsed.hostname;
  const snippet = displayText(value.snippet);
  const publishedAt =
    boundedDisplayText(value.published_at, MAX_SOURCE_DATE_CHARS) ??
    boundedDisplayText(value.publishedAt, MAX_SOURCE_DATE_CHARS);
  return {
    url: href,
    title,
    ...(snippet ? { snippet } : {}),
    ...(publishedAt ? { publishedAt } : {}),
  };
}

function normalizeDomainFilters(domains?: readonly string[]): string[] {
  if (!domains?.length) return [];
  const normalized: string[] = [];
  for (const raw of domains) {
    const cleaned = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (cleaned) normalized.push(cleaned);
  }
  return normalized;
}

function markdownFormatHint(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const values = parsed.searchParams.getAll('accept');
    if (
      parsed.hostname === 'learn.microsoft.com' &&
      values.length === 1 &&
      values[0] === 'text/markdown'
    ) {
      return '无法读取 Microsoft Learn 的 Markdown URL，请移除 accept=text/markdown 参数后重试。';
    }
  } catch {
    /* Ignore invalid URL. */
  }
  return undefined;
}

export async function searchCodexWeb(
  siwc: SiwcAuthManager,
  params: {
    query: string;
    mode?: 'live' | 'cached';
    model?: string;
    domains?: readonly string[];
    reference?: string;
    signal?: AbortSignal;
    fetch?: typeof globalThis.fetch;
  },
): Promise<CodexSearchResult> {
  params.signal?.throwIfAborted();
  const query = params.query.trim();
  if (!query) {
    throw new Error('搜索关键词不能为空');
  }

  const reference = params.reference ?? 'siwc:active';
  const fetcher = params.fetch ?? siwc.fetcher;
  const baseUrl = (siwc.endpoints.codexBackendBaseUrl || CODEX_BACKEND_BASE_URL).replace(/\/+$/, '');
  const searchUrl = `${baseUrl}/codex/alpha/search`;
  const model = params.model?.trim() || DEFAULT_SEARCH_MODEL;
  const mode = params.mode ?? 'live';
  const requestId = randomUUID();

  let creds = await siwc.getCodexCredentials(reference, params.signal);
  let refreshed = false;

  for (let attempt = 0; attempt < 2; attempt++) {
    let response: Response;
    try {
      const fetchSignal = params.signal
        ? AbortSignal.any([params.signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000);
      response = await fetcher(searchUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${creds.accessToken}`,
          'chatgpt-account-id': creds.accountId,
          accept: 'application/json',
          'content-type': 'application/json',
          originator: CODEX_OAUTH_ORIGINATOR,
          'user-agent': CODEX_USER_AGENT,
        },
        body: JSON.stringify({
          id: requestId,
          model,
          input: query,
          commands: {
            search_query: [{ q: query }],
            response_length: 'short',
          },
          settings: {
            allowed_callers: ['direct'],
            external_web_access: mode === 'live',
          },
          max_output_tokens: MAX_OUTPUT_TOKENS,
        }),
        signal: fetchSignal,
      });
    } catch (err) {
      if (params.signal?.aborted) throw params.signal.reason;
      throw new Error(
        err instanceof Error && err.name === 'TimeoutError'
          ? 'ChatGPT 订阅联网搜索超时，请稍后重试'
          : 'ChatGPT 订阅联网搜索请求失败',
      );
    }

    params.signal?.throwIfAborted();

    if (response.status === 401 && !refreshed) {
      refreshed = true;
      await siwc.refreshAccessToken(reference, params.signal);
      creds = await siwc.getCodexCredentials(reference, params.signal);
      continue;
    }

    if (!response.ok) {
      if (RETRYABLE_STATUSES.has(response.status) && attempt === 0) {
        try {
          await response.body?.cancel();
        } catch {
          /* Ignore cancel errors. */
        }
        await wait(300, undefined, { signal: params.signal });
        continue;
      }
      const failure = await classifyCodexHttpFailure(response);
      if (failure.kind === 'renew') {
        throw new SiwcError('SIWC_AUTH_EXPIRED', failure.message, false, 401);
      }
      throw new Error(failure.message);
    }

    const payload = await readJsonWithin(response, MAX_SEARCH_RESPONSE_BYTES);
    if (!isRecord(payload) || !Array.isArray(payload.results)) {
      throw new Error('Codex 返回的搜索响应格式无效');
    }

    const seen = new Set<string>();
    const sources: CodexSearchSource[] = [];
    for (const item of payload.results) {
      const source = parseSource(item);
      if (!source || seen.has(source.url)) continue;
      seen.add(source.url);
      sources.push(source);
    }

    const domains = normalizeDomainFilters(params.domains);
    const filteredSources =
      domains.length > 0
        ? sources.filter((source) => {
            const hostname = new URL(source.url).hostname.toLowerCase();
            return domains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
          })
        : sources;

    const output =
      typeof payload.output === 'string' && payload.output.trim()
        ? payload.output.trim()
        : undefined;

    return {
      sources: filteredSources,
      ...(output ? { output } : {}),
    };
  }

  throw new Error('ChatGPT 订阅联网搜索失败，请重试');
}

export async function fetchCodexWebPage(
  siwc: SiwcAuthManager,
  params: {
    url: string;
    model?: string;
    reference?: string;
    signal?: AbortSignal;
    fetch?: typeof globalThis.fetch;
  },
): Promise<CodexFetchResult> {
  params.signal?.throwIfAborted();
  const normalizedUrl = normalizeHttpUrl(params.url.trim());
  if (!normalizedUrl) {
    throw new Error('网页 URL 必须是合法的 http:// 或 https:// 地址，且不能包含用户名或密码');
  }

  const reference = params.reference ?? 'siwc:active';
  const fetcher = params.fetch ?? siwc.fetcher;
  const baseUrl = (siwc.endpoints.codexBackendBaseUrl || CODEX_BACKEND_BASE_URL).replace(/\/+$/, '');
  const searchUrl = `${baseUrl}/codex/alpha/search`;
  const model = params.model?.trim() || DEFAULT_SEARCH_MODEL;
  const requestId = randomUUID();

  let creds = await siwc.getCodexCredentials(reference, params.signal);
  let refreshed = false;

  for (let attempt = 0; attempt < 2; attempt++) {
    let response: Response;
    try {
      const fetchSignal = params.signal
        ? AbortSignal.any([params.signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000);
      response = await fetcher(searchUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${creds.accessToken}`,
          'chatgpt-account-id': creds.accountId,
          accept: 'application/json',
          'content-type': 'application/json',
          originator: CODEX_OAUTH_ORIGINATOR,
          'user-agent': CODEX_USER_AGENT,
        },
        body: JSON.stringify({
          id: requestId,
          model,
          input: normalizedUrl,
          commands: {
            open: [{ ref_id: normalizedUrl }],
            response_length: 'long',
          },
          settings: {
            allowed_callers: ['direct'],
            external_web_access: true,
          },
          max_output_tokens: MAX_OUTPUT_TOKENS,
        }),
        signal: fetchSignal,
      });
    } catch (err) {
      if (params.signal?.aborted) throw params.signal.reason;
      throw new Error(
        err instanceof Error && err.name === 'TimeoutError'
          ? '读取网页超时，请稍后重试'
          : 'ChatGPT 订阅网页读取请求失败',
      );
    }

    params.signal?.throwIfAborted();

    if (response.status === 401 && !refreshed) {
      refreshed = true;
      await siwc.refreshAccessToken(reference, params.signal);
      creds = await siwc.getCodexCredentials(reference, params.signal);
      continue;
    }

    if (!response.ok) {
      if (RETRYABLE_STATUSES.has(response.status) && attempt === 0) {
        try {
          await response.body?.cancel();
        } catch {
          /* Ignore cancel errors. */
        }
        await wait(250, undefined, { signal: params.signal });
        continue;
      }
      const failure = await classifyCodexHttpFailure(response);
      if (failure.kind === 'renew') {
        throw new SiwcError('SIWC_AUTH_EXPIRED', failure.message, false, 401);
      }
      throw new Error(failure.message);
    }

    const value = await readJsonWithin(response, MAX_SEARCH_RESPONSE_BYTES);
    if (!isRecord(value)) {
      throw new Error('Codex 返回了无效的网页读取响应');
    }

    const source = Array.isArray(value.results)
      ? value.results.find(
          (item) =>
            isRecord(item) &&
            normalizeHttpUrl(item.url) !== undefined &&
            item.type !== 'error' &&
            item.title !== 'Internal Error',
        )
      : undefined;

    const output = typeof value.output === 'string' ? value.output : '';
    const heading = output.split(/\r?\n/u, 1)[0]?.trim() ?? '';
    const headingUrl = heading.endsWith(')')
      ? normalizeHttpUrl(heading.slice(heading.lastIndexOf(' (') + 2, -1))
      : undefined;
    const metadata = output.slice(0, 1024);
    const pageUrl = isRecord(source)
      ? normalizeHttpUrl(source.url)
      : headingUrl && /Content type:/u.test(metadata) && /Source: open\(/u.test(metadata)
        ? headingUrl
        : undefined;
    const internalError = /^Internal Error(?:\s|\(|$)/iu.test(heading);

    if (!pageUrl || !output.trim() || internalError) {
      if (
        attempt === 0 &&
        !source &&
        /^Internal Error(?:\s*\(\s*\))?\s*$/iu.test(heading) &&
        !/non-retryable|not accessible|not safe|blocked|robots|forbidden|access denied/iu.test(
          output,
        )
      ) {
        await wait(250, undefined, { signal: params.signal });
        continue;
      }
      if (
        internalError &&
        /(?:^|\n)Failed to fetch [^\n]*:\s*\(\d+\)\s*Timeout fetching/iu.test(output)
      ) {
        throw new Error('目标网页抓取超时，请尝试其他页面或稍后重试');
      }
      if (/not safe|blocked|robots|forbidden|access denied/iu.test(output)) {
        throw new Error('目标网页拒绝抓取或因安全策略无法访问');
      }
      if (internalError && /^URL(?: https?:\/\/\S+)? is not accessible via this tool\./imu.test(output)) {
        const hint = markdownFormatHint(normalizedUrl);
        if (hint) throw new Error(hint);
      }
      throw new Error('无法读取该网页内容，请尝试其他 URL');
    }

    const truncated = output.length > MAX_FETCH_CONTENT_CHARS;
    return {
      url: pageUrl,
      content: truncated ? output.slice(0, MAX_FETCH_CONTENT_CHARS) : output,
      truncated,
    };
  }

  throw new Error('读取网页失败，请重试');
}
