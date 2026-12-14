import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';
import {
  CODEX_OAUTH_CLIENT_ID,
  CODEX_OAUTH_ORIGINATOR,
  CODEX_OAUTH_REDIRECT_PORT,
  CODEX_OAUTH_REDIRECT_URI,
  CODEX_OAUTH_SCOPE,
  SIWC_CALLBACK_HOST,
  SIWC_CALLBACK_PATH,
  SIWC_DYNAMIC_CLIENT_ID,
  SIWC_RESOURCE,
  SIWC_SCOPE_STRING,
} from './constants.js';
import { SiwcError } from './types.js';

export function generateOAuthRandom(): string {
  return randomBytes(32).toString('base64url');
}

export function generatePkce(): { verifier: string; challenge: string; method: 'S256' } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge, method: 'S256' };
}

function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function buildAuthorizationUrl(params: {
  authorizeUrl: string;
  existingClientId?: string | null;
  agentNameHint: string;
  extAgentHostId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  idTokenHint?: string | null;
  loginHint?: string | null;
  requestConsent?: boolean;
}): string {
  const url = new URL(params.authorizeUrl);
  const query = new URLSearchParams();
  if (params.existingClientId) {
    query.set('client_id', params.existingClientId);
    if (params.idTokenHint) query.set('id_token_hint', params.idTokenHint);
    if (params.loginHint) query.set('login_hint', params.loginHint);
  } else {
    query.set('client_id', SIWC_DYNAMIC_CLIENT_ID);
    query.set('agent_name_hint', params.agentNameHint);
  }
  query.set('ext_agent_host_id', params.extAgentHostId);
  query.set('response_type', 'code');
  query.set('redirect_uri', params.redirectUri);
  query.set('scope', SIWC_SCOPE_STRING);
  query.set('resource', SIWC_RESOURCE);
  query.set('state', params.state);
  query.set('nonce', params.nonce);
  query.set('code_challenge', params.codeChallenge);
  query.set('code_challenge_method', 'S256');
  if (params.requestConsent) query.set('prompt', 'consent');
  url.search = query.toString();
  return url.toString();
}

export function buildCodexAuthorizationUrl(params: {
  authorizeUrl: string;
  clientId?: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  originator?: string;
}): string {
  const url = new URL(params.authorizeUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId ?? CODEX_OAUTH_CLIENT_ID);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('scope', CODEX_OAUTH_SCOPE);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', params.state);
  url.searchParams.set('id_token_add_organizations', 'true');
  url.searchParams.set('codex_cli_simplified_flow', 'true');
  url.searchParams.set('originator', params.originator ?? CODEX_OAUTH_ORIGINATOR);
  return url.toString();
}

export function parseManualCallbackInput(rawInput: string): {
  code?: string;
  state?: string;
  error?: string;
} {
  const value = rawInput.trim();
  if (!value) return {};
  try {
    const parsed = new URL(value);
    return {
      code: parsed.searchParams.get('code')?.trim() || undefined,
      state: parsed.searchParams.get('state')?.trim() || undefined,
      error: parsed.searchParams.get('error')?.trim() || undefined,
    };
  } catch {
    /* Not a full URL; fall through to query/hash/bare code forms. */
  }
  if (value.includes('#')) {
    const [codePart, statePart] = value.split('#', 2);
    return {
      code: codePart?.trim() || undefined,
      state: statePart?.trim() || undefined,
    };
  }
  if (value.includes('code=') || value.includes('error=')) {
    const params = new URLSearchParams(value.startsWith('?') ? value.slice(1) : value);
    return {
      code: params.get('code')?.trim() || undefined,
      state: params.get('state')?.trim() || undefined,
      error: params.get('error')?.trim() || undefined,
    };
  }
  return { code: value };
}

export function validateCodexCallbackParams(
  params: { code?: string; state?: string; error?: string },
  expectedState: string,
  requireState: boolean,
): { code: string } {
  if (params.error) {
    if (params.error === 'access_denied') {
      throw new SiwcError('SIWC_LOGIN_CANCELLED', '已取消 ChatGPT 授权');
    }
    const sanitized = params.error.replace(/[^\w.-]/g, '_').slice(0, 120);
    throw new SiwcError('SIWC_OAUTH_ERROR', `ChatGPT 授权失败：${sanitized}`);
  }

  if (requireState || params.state !== undefined) {
    if (!params.state || !constantTimeEquals(params.state, expectedState)) {
      throw new SiwcError('SIWC_CALLBACK_ERROR', 'OAuth state 校验失败');
    }
  }

  const code = params.code?.trim();
  if (!code) {
    throw new SiwcError('SIWC_CALLBACK_ERROR', 'OAuth 回调缺少授权码');
  }
  return { code };
}

export function validateCallbackParams(
  url: URL,
  expectedState: string,
  existingClientId: string | null,
): { code: string; clientId: string; callbackScope: string | null } {
  const state = url.searchParams.get('state');
  if (!state || !constantTimeEquals(state, expectedState)) {
    throw new SiwcError('SIWC_CALLBACK_ERROR', 'OAuth state 校验失败');
  }

  const error = url.searchParams.get('error');
  if (error) {
    if (error === 'access_denied') {
      throw new SiwcError('SIWC_LOGIN_CANCELLED', '已取消 ChatGPT 授权');
    }
    const sanitized = error.replace(/[^\w.-]/g, '_').slice(0, 120);
    throw new SiwcError('SIWC_OAUTH_ERROR', `ChatGPT 授权失败：${sanitized}`);
  }

  const code = url.searchParams.get('code')?.trim();
  if (!code) {
    throw new SiwcError('SIWC_CALLBACK_ERROR', 'OAuth 回调缺少授权码');
  }

  const returnedClientId = url.searchParams.get('client_id')?.trim() ?? null;
  let clientId: string;
  if (!existingClientId) {
    if (!returnedClientId || returnedClientId === SIWC_DYNAMIC_CLIENT_ID) {
      throw new SiwcError('SIWC_CALLBACK_ERROR', '首次注册回调缺少有效的签发 client_id');
    }
    clientId = returnedClientId;
  } else {
    if (returnedClientId && returnedClientId !== existingClientId) {
      throw new SiwcError('SIWC_CALLBACK_ERROR', '回调返回的客户端标识与已保存账号不匹配');
    }
    clientId = existingClientId;
  }

  return {
    code,
    clientId,
    callbackScope: url.searchParams.get('scope')?.trim() || null,
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderCallbackPage(title: string, message: string, ok: boolean): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #1a1714; color: #f3ede3; }
  main { max-width: 440px; padding: 28px; border-radius: 12px; border: 1px solid ${ok ? '#3d7a5a' : '#b8424b'}; background: #231f1b; }
  h1 { margin: 0 0 12px; font-size: 20px; }
  p { margin: 0; color: #c4b9aa; line-height: 1.6; font-size: 14px; }
</style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
}

function sendHtml(response: ServerResponse, status: number, html: string): void {
  response.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(html);
}

export interface LoopbackCallbackServer {
  readonly redirectUri: string;
  readonly result: Promise<{ code: string; clientId: string; callbackScope: string | null }>;
  close(): Promise<void>;
}

export function startCallbackServer(options: {
  expectedState: string;
  existingClientId: string | null;
  timeoutMs: number;
  port?: number;
  signal?: AbortSignal;
}): Promise<LoopbackCallbackServer> {
  return new Promise((resolveStart, rejectStart) => {
    let settleDone = false;
    let resolveResult!: (value: {
      code: string;
      clientId: string;
      callbackScope: string | null;
    }) => void;
    let rejectResult!: (reason: unknown) => void;
    const result = new Promise<{ code: string; clientId: string; callbackScope: string | null }>(
      (resolve, reject) => {
        resolveResult = resolve;
        rejectResult = reject;
      },
    );

    let redirectUri = `http://${SIWC_CALLBACK_HOST}${SIWC_CALLBACK_PATH}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let server: Server;

    const finishReject = (error: unknown) => {
      if (settleDone) return;
      settleDone = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      rejectResult(error);
    };
    const finishResolve = (value: {
      code: string;
      clientId: string;
      callbackScope: string | null;
    }) => {
      if (settleDone) return;
      settleDone = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolveResult(value);
    };
    const onAbort = () => {
      finishReject(new SiwcError('SIWC_LOGIN_CANCELLED', 'ChatGPT 登录已取消'));
    };

    server = createServer((req, res) => {
      try {
        if (req.method !== 'GET') {
          sendHtml(
            res,
            405,
            renderCallbackPage('不支持的请求方式', '请通过浏览器重定向完成登录。', false),
          );
          return;
        }
        const url = new URL(req.url || '/', redirectUri);
        if (url.pathname !== SIWC_CALLBACK_PATH) {
          sendHtml(res, 404, renderCallbackPage('路径不存在', '无效的 OAuth 回调路径。', false));
          return;
        }
        const state = url.searchParams.get('state');
        if (!state || !constantTimeEquals(state, options.expectedState)) {
          // Reject spoofed/stale callback requests in the browser without aborting the active attempt.
          sendHtml(
            res,
            400,
            renderCallbackPage(
              'OAuth 状态不匹配',
              '本次回调与当前登录会话不匹配，请关闭此页面后在 l2y 中重试。',
              false,
            ),
          );
          return;
        }
        const parsed = validateCallbackParams(url, options.expectedState, options.existingClientId);
        sendHtml(
          res,
          200,
          renderCallbackPage(
            'ChatGPT 授权已完成',
            '正在 l2y 中完成登录验证，你可以关闭此浏览器标签页返回 l2y。',
            true,
          ),
        );
        finishResolve(parsed);
      } catch (error) {
        const message =
          error instanceof SiwcError ? error.message : '处理 ChatGPT 授权回调时发生错误。';
        sendHtml(res, 400, renderCallbackPage('ChatGPT 授权未完成', message, false));
        finishReject(error);
      }
    });

    server.once('error', rejectStart);
    server.listen(options.port ?? 0, SIWC_CALLBACK_HOST, () => {
      server.removeListener('error', rejectStart);
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        rejectStart(new SiwcError('SIWC_CALLBACK_ERROR', '无法确定本地回调服务器端口'));
        return;
      }
      redirectUri = `http://${SIWC_CALLBACK_HOST}:${address.port}${SIWC_CALLBACK_PATH}`;
      if (options.signal?.aborted) {
        onAbort();
      } else {
        options.signal?.addEventListener('abort', onAbort, { once: true });
      }
      timer = setTimeout(() => {
        finishReject(new SiwcError('SIWC_LOGIN_TIMEOUT', '等待 ChatGPT 浏览器授权超时'));
      }, options.timeoutMs);
      server.on('error', finishReject);

      resolveStart({
        redirectUri,
        result,
        close: () =>
          new Promise<void>((resolveClose) => {
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', onAbort);
            if (!settleDone) {
              finishReject(new SiwcError('SIWC_LOGIN_CANCELLED', 'ChatGPT 登录已关闭'));
            }
            server.close(() => resolveClose());
            server.closeAllConnections();
          }),
      });
    });
  });
}

export interface CodexCallbackSession {
  readonly redirectUri: string;
  readonly callbackListening: boolean;
  readonly result: Promise<{ code: string }>;
  submitManual(rawInput: string): void;
  close(): Promise<void>;
}

export function startCodexCallbackSession(options: {
  expectedState: string;
  timeoutMs: number;
  port?: number;
  signal?: AbortSignal;
}): Promise<CodexCallbackSession> {
  return new Promise((resolveStart) => {
    let settleDone = false;
    let resolveResult!: (value: { code: string }) => void;
    let rejectResult!: (reason: unknown) => void;
    const result = new Promise<{ code: string }>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });

    const requestedPort = options.port ?? CODEX_OAUTH_REDIRECT_PORT;
    let redirectUri = CODEX_OAUTH_REDIRECT_URI;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let server: Server | undefined;

    const finishReject = (error: unknown) => {
      if (settleDone) return;
      settleDone = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      rejectResult(error);
    };
    const finishResolve = (value: { code: string }) => {
      if (settleDone) return;
      settleDone = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolveResult(value);
    };
    const onAbort = () => {
      finishReject(new SiwcError('SIWC_LOGIN_CANCELLED', 'ChatGPT 登录已取消'));
    };

    const startTimerAndSignal = () => {
      if (options.signal?.aborted) {
        onAbort();
      } else {
        options.signal?.addEventListener('abort', onAbort, { once: true });
      }
      timer = setTimeout(() => {
        finishReject(new SiwcError('SIWC_LOGIN_TIMEOUT', '等待 ChatGPT 浏览器授权超时'));
      }, options.timeoutMs);
    };

    const submitManual = (rawInput: string) => {
      if (settleDone) {
        throw new SiwcError('SIWC_CALLBACK_ERROR', '当前 ChatGPT 登录会话已结束');
      }
      const parsed = parseManualCallbackInput(rawInput);
      try {
        const validated = validateCodexCallbackParams(parsed, options.expectedState, false);
        finishResolve(validated);
      } catch (err) {
        if (err instanceof SiwcError && err.code === 'SIWC_LOGIN_CANCELLED') {
          finishReject(err);
        }
        throw err;
      }
    };

    const close = () =>
      new Promise<void>((resolveClose) => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (!settleDone) {
          finishReject(new SiwcError('SIWC_LOGIN_CANCELLED', 'ChatGPT 登录已关闭'));
        }
        if (!server) {
          resolveClose();
          return;
        }
        server.close(() => resolveClose());
        server.closeAllConnections();
      });

    server = createServer((req, res) => {
      try {
        if (req.method !== 'GET') {
          sendHtml(
            res,
            405,
            renderCallbackPage('不支持的请求方式', '请通过浏览器重定向完成登录。', false),
          );
          return;
        }
        const url = new URL(req.url || '/', `http://${SIWC_CALLBACK_HOST}`);
        if (url.pathname !== SIWC_CALLBACK_PATH) {
          sendHtml(res, 404, renderCallbackPage('路径不存在', '无效的 OAuth 回调路径。', false));
          return;
        }
        const state = url.searchParams.get('state')?.trim();
        if (!state || !constantTimeEquals(state, options.expectedState)) {
          sendHtml(
            res,
            400,
            renderCallbackPage(
              'OAuth 状态不匹配',
              '本次回调与当前登录会话不匹配，请关闭此页面后在 l2y 中重试。',
              false,
            ),
          );
          return;
        }
        const validated = validateCodexCallbackParams(
          {
            code: url.searchParams.get('code') ?? undefined,
            state,
            error: url.searchParams.get('error') ?? undefined,
          },
          options.expectedState,
          true,
        );
        sendHtml(
          res,
          200,
          renderCallbackPage(
            'ChatGPT 订阅授权已完成',
            '正在 l2y 中完成登录验证，你可以关闭此浏览器标签页返回 l2y。',
            true,
          ),
        );
        finishResolve(validated);
      } catch (error) {
        const message =
          error instanceof SiwcError ? error.message : '处理 ChatGPT 授权回调时发生错误。';
        sendHtml(res, 400, renderCallbackPage('ChatGPT 授权未完成', message, false));
        finishReject(error);
      }
    });

    const onListenError = () => {
      // Port 1455 may already be occupied by Codex CLI; gracefully degrade to manual callback input.
      try {
        server?.close();
      } catch {
        /* Ignore cleanup error. */
      }
      server = undefined;
      startTimerAndSignal();
      resolveStart({
        redirectUri: CODEX_OAUTH_REDIRECT_URI,
        callbackListening: false,
        result,
        submitManual,
        close,
      });
    };

    server.once('error', onListenError);
    server.listen(requestedPort, SIWC_CALLBACK_HOST, () => {
      server?.removeListener('error', onListenError);
      const address = server?.address();
      if (!address || typeof address === 'string') {
        onListenError();
        return;
      }
      redirectUri =
        requestedPort === CODEX_OAUTH_REDIRECT_PORT
          ? CODEX_OAUTH_REDIRECT_URI
          : `http://${SIWC_CALLBACK_HOST}:${address.port}${SIWC_CALLBACK_PATH}`;
      startTimerAndSignal();
      server?.on('error', finishReject);

      resolveStart({
        redirectUri,
        callbackListening: true,
        result,
        submitManual,
        close,
      });
    });
  });
}

export async function openSystemBrowser(targetUrl: string): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }
  const allowed =
    parsed.protocol === 'https:' ||
    (parsed.protocol === 'http:' && parsed.hostname === SIWC_CALLBACK_HOST);
  if (!allowed) return false;

  const command =
    process.platform === 'darwin'
      ? { cmd: 'open', args: [targetUrl] }
      : process.platform === 'win32'
        ? { cmd: 'cmd', args: ['/c', 'start', '', targetUrl] }
        : { cmd: 'xdg-open', args: [targetUrl] };

  return new Promise((resolve) => {
    try {
      const child = spawn(command.cmd, command.args, {
        detached: true,
        stdio: 'ignore',
      });
      child.once('error', () => resolve(false));
      child.once('spawn', () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}
