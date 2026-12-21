import type { SiwcAuthMode } from '@l2y/shared';
import type { SiwcAuthManager } from './auth-manager.js';
import {
  CODEX_OAUTH_ORIGINATOR,
  CODEX_USER_AGENT,
  SIWC_UNSUPPORTED_RESPONSE_FIELDS,
} from './constants.js';
import { classifyCodexHttpFailure } from './http-error.js';
import type { SiwcSession } from './types.js';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Enforce SIWC/Codex Responses API request requirements (`store: false`, `stream: true`, no system role). */
export function sanitizeSiwcResponsesPayload(
  payload: unknown,
  authMode: SiwcAuthMode = 'siwc',
): unknown {
  if (!isPlainRecord(payload)) return payload;
  const next: Record<string, unknown> = { ...payload, store: false, stream: true };
  for (const field of SIWC_UNSUPPORTED_RESPONSE_FIELDS) delete next[field];
  if (Array.isArray(next.input)) {
    next.input = next.input.map((item) =>
      isPlainRecord(item) && item.role === 'system' ? { ...item, role: 'developer' } : item,
    );
  }
  if (authMode === 'codex' && typeof next.instructions !== 'string') {
    next.instructions = '';
  }
  return next;
}

const SIWC_ERROR_MESSAGES: Record<string, string> = {
  subscription_sharing_usage_limit_exceeded:
    'ChatGPT 订阅用量已达上限，请稍后再试或前往 ChatGPT 设置调整用量限制。',
  subscription_sharing_workplace_individual_usage_limit_exceeded:
    'ChatGPT 个人工作区订阅用量已达上限，请稍后再试或检查 ChatGPT 设置。',
  subscription_sharing_invalid_user:
    '当前 ChatGPT 账号登录状态无效，请在设置中重新登录 ChatGPT。',
  subscription_sharing_user_not_eligible:
    '当前 ChatGPT 账号暂不支持订阅额度直接调用，请确认已开通可用订阅或开启相关权限。',
  chatpass_v2_scope_not_authorized:
    '当前 ChatGPT 授权缺少订阅调用权限，请在设置中点击「授权使用 ChatGPT 订阅额度」。',
  chatpass_v2_invalid_authorization_context:
    'ChatGPT 授权上下文无效，请在设置中重新登录 ChatGPT。',
  subscription_sharing_unsupported_capability:
    '当前 ChatGPT 订阅接口不支持请求中的某项能力或参数。',
  subscription_sharing_usage_unavailable:
    'ChatGPT 订阅额度服务暂时不可用，请稍后再试。',
  subscription_sharing_user_unavailable:
    'ChatGPT 用户服务暂时不可用，请稍后再试。',
};

export function formatSiwcApiError(status: number, body: unknown): string | null {
  if (!isPlainRecord(body) || !isPlainRecord(body.error)) return null;
  const code = typeof body.error.code === 'string' ? body.error.code : '';
  const mapped = SIWC_ERROR_MESSAGES[code];
  if (mapped) return mapped;
  if (status === 401 || status === 403) {
    const rawMsg = typeof body.error.message === 'string' ? body.error.message.trim() : '';
    return rawMsg
      ? `ChatGPT 授权校验失败（${rawMsg}）`
      : 'ChatGPT 授权已失效或权限不足，请在设置中重新登录。';
  }
  return null;
}

function createSiwcHttpError(message: string, statusCode: number, isRetryable: boolean): Error {
  return Object.assign(new Error(message), { statusCode, isRetryable });
}

export function createSiwcFetch(
  siwc: SiwcAuthManager,
  reference: string | SiwcSession = 'siwc:active',
  baseFetch: typeof globalThis.fetch = siwc.fetcher,
): typeof globalThis.fetch {
  return async (input, init) => {
    const signal = init?.signal ?? undefined;
    const authCtx = await siwc.getAuthContext(reference, signal);

    let nextBody = init?.body;
    let promptCacheKey: string | undefined;
    if (typeof nextBody === 'string') {
      try {
        const parsed = JSON.parse(nextBody) as unknown;
        const sanitized = sanitizeSiwcResponsesPayload(parsed, authCtx.authMode);
        if (
          isPlainRecord(sanitized)
          && typeof sanitized.prompt_cache_key === 'string'
          && sanitized.prompt_cache_key.trim().length > 0
        ) {
          promptCacheKey = sanitized.prompt_cache_key.trim();
        }
        nextBody = JSON.stringify(sanitized);
      } catch {
        /* Leave non-JSON bodies untouched. */
      }
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${authCtx.accessToken}`);
      if (authCtx.authMode === 'codex') {
        headers.set('chatgpt-account-id', authCtx.accountId);
        headers.set('originator', CODEX_OAUTH_ORIGINATOR);
        headers.set('OpenAI-Beta', 'responses=experimental');
        headers.set('accept', 'text/event-stream');
        headers.set('user-agent', CODEX_USER_AGENT);
        if (promptCacheKey && !headers.has('session_id')) {
          headers.set('session_id', promptCacheKey);
        }
      }

      const response = await baseFetch(input, {
        ...init,
        headers,
        body: nextBody,
        redirect: 'error',
      });

      if (response.status === 401 && attempt === 0) {
        authCtx.accessToken = await siwc.refreshAccessToken(authCtx, signal);
        continue;
      }

      if (!response.ok) {
        const body = await response
          .clone()
          .json()
          .catch(() => null);
        const message = formatSiwcApiError(response.status, body);
        if (message) {
          throw createSiwcHttpError(message, response.status, response.status >= 500);
        }
        if (authCtx.authMode === 'codex') {
          const classified = await classifyCodexHttpFailure(response.clone());
          const retryable =
            classified.kind === 'other' && (response.status === 408 || response.status >= 500);
          throw createSiwcHttpError(classified.message, response.status, retryable);
        }
      }

      return response;
    }

    throw new Error('ChatGPT 授权已失效，请在设置中重新登录。');
  };
}
