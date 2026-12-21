import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { generateText } from 'ai';
import { createProviderLanguageModel, ensureSiwcAccessToken } from '../core/provider-model.js';
import { createSiwcRoutes } from '../routes/siwc.js';
import {
  buildAuthorizationUrl,
  buildCodexAuthorizationUrl,
  createSiwcFetch,
  decodeCodexGif,
  decodeCodexPng,
  extractCodexAccountId,
  fetchCodexWebPage,
  generateCodexImage,
  listSiwcModels,
  MemorySecretBackend,
  normalizeCodexImageOptions,
  parseCodexUsage,
  parseManualCallbackInput,
  quotaRefreshMs,
  sanitizeSiwcResponsesPayload,
  searchCodexWeb,
  SIWC_DIRECT_SCOPE,
  SIWC_DYNAMIC_CLIENT_ID,
  SIWC_UNSUPPORTED_RESPONSE_FIELDS,
  SiwcAuthManager,
  SiwcCredentialStore,
  SiwcError,
  SiwcModelsService,
  SiwcUsageService,
  validateCodexCallbackParams,
} from './index.js';
import { CODEX_MODELS_CLIENT_VERSION, CODEX_OAUTH_CLIENT_ID } from './constants.js';

function createTempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-siwc-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createRsaSigner() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key-1', use: 'sig', alg: 'RS256' };

  function signJwt(payload: Record<string, unknown>, kid = 'test-key-1'): string {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = sign('RSA-SHA256', Buffer.from(`${header}.${body}`, 'ascii'), privateKey).toString('base64url');
    return `${header}.${body}.${sig}`;
  }

  return { jwk, signJwt };
}

test('buildAuthorizationUrl separates first-time dynamic registration and re-auth', () => {
  const freshUrl = new URL(
    buildAuthorizationUrl({
      authorizeUrl: 'https://auth.openai.com/api/accounts/authorize',
      agentNameHint: 'l2y',
      extAgentHostId: 'urn:uuid:test-host',
      redirectUri: 'http://127.0.0.1:43210/auth/callback',
      state: 'state-1',
      nonce: 'nonce-1',
      codeChallenge: 'challenge-1',
    }),
  );
  assert.equal(freshUrl.searchParams.get('client_id'), SIWC_DYNAMIC_CLIENT_ID);
  assert.equal(freshUrl.searchParams.get('agent_name_hint'), 'l2y');
  assert.equal(freshUrl.searchParams.get('ext_agent_host_id'), 'urn:uuid:test-host');
  assert.equal(freshUrl.searchParams.get('resource'), 'https://api.openai.com/v1');
  assert.equal(freshUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(freshUrl.searchParams.get('prompt'), null);

  const reauthUrl = new URL(
    buildAuthorizationUrl({
      authorizeUrl: 'https://auth.openai.com/api/accounts/authorize',
      existingClientId: 'issued-client-123',
      agentNameHint: 'l2y',
      extAgentHostId: 'urn:uuid:test-host',
      redirectUri: 'http://127.0.0.1:43210/auth/callback',
      state: 'state-2',
      nonce: 'nonce-2',
      codeChallenge: 'challenge-2',
      idTokenHint: 'id-token-hint',
      loginHint: 'user@example.com',
      requestConsent: true,
    }),
  );
  assert.equal(reauthUrl.searchParams.get('client_id'), 'issued-client-123');
  assert.equal(reauthUrl.searchParams.get('agent_name_hint'), null);
  assert.equal(reauthUrl.searchParams.get('id_token_hint'), 'id-token-hint');
  assert.equal(reauthUrl.searchParams.get('login_hint'), 'user@example.com');
  assert.equal(reauthUrl.searchParams.get('prompt'), 'consent');
});

test('end-to-end loopback login verifies RS256 ID token and persists encrypted credentials with 0600', async (t) => {
  const dir = createTempDir(t);
  const { jwk, signJwt } = createRsaSigner();
  let lastAuthorizeParams: URLSearchParams | undefined;

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/jwks.json')) {
      return Response.json({ keys: [jwk] });
    }
    if (url.endsWith('/oauth/token')) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      assert.equal(form.get('grant_type'), 'authorization_code');
      assert.equal(form.get('client_id'), 'issued-client-abc');
      assert.ok(form.get('code_verifier'));
      const idToken = signJwt({
        iss: 'https://auth.openai.com',
        aud: 'issued-client-abc',
        nonce: lastAuthorizeParams?.get('nonce'),
        sub: 'user-sub-1',
        email: 'cat@example.com',
        name: 'Cat Owner',
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      return Response.json({
        access_token: 'access-token-1',
        refresh_token: 'refresh-token-1',
        id_token: idToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: `openid profile email offline_access resource.invoke ${SIWC_DIRECT_SCOPE}`,
      });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const store = new SiwcCredentialStore({ directory: dir, preferKeyring: false });
  const manager = new SiwcAuthManager({
    store,
    fetch: mockFetch,
    openBrowser: async () => false,
  });

  const started = await manager.startLogin({ openBrowser: false });
  const authUrl = new URL(started.authorizationUrl);
  lastAuthorizeParams = authUrl.searchParams;
  const redirectUri = new URL(authUrl.searchParams.get('redirect_uri')!);
  redirectUri.searchParams.set('code', 'auth-code-1');
  redirectUri.searchParams.set('state', authUrl.searchParams.get('state')!);
  redirectUri.searchParams.set('client_id', 'issued-client-abc');

  const callbackRes = await globalThis.fetch(redirectUri);
  assert.equal(callbackRes.status, 200);
  assert.match(await callbackRes.text(), /ChatGPT 授权已完成/);

  const status = await started.completion;
  assert.equal(status.connected, true);
  assert.equal(status.sharingEnabled, true);
  assert.equal(status.email, 'cat@example.com');
  assert.equal(status.storageBackend, 'encrypted-file');

  const encMode = fs.statSync(path.join(dir, 'siwc-credentials.enc')).mode & 0o777;
  const keyMode = fs.statSync(path.join(dir, 'siwc-credentials.key')).mode & 0o777;
  assert.equal(encMode, 0o600);
  assert.equal(keyMode, 0o600);

  // Reload from disk with a fresh store & manager instance.
  const reloaded = new SiwcAuthManager({
    store: new SiwcCredentialStore({ directory: dir, preferKeyring: false }),
    fetch: mockFetch,
  });
  assert.equal(await reloaded.getAccessToken(), 'access-token-1');
});

test('login handles callback errors: invalid state ignored, access_denied cancels, missing client_id & subject mismatch fail', async () => {
  const { jwk, signJwt } = createRsaSigner();
  let nonce = '';

  const manager = new SiwcAuthManager({
    store: new SiwcCredentialStore({ backend: new MemorySecretBackend() }),
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith('/jwks.json')) return Response.json({ keys: [jwk] });
      if (url.endsWith('/oauth/token')) {
        return Response.json({
          access_token: 'access-1',
          refresh_token: 'refresh-1',
          id_token: signJwt({
            iss: 'https://auth.openai.com',
            aud: 'client-1',
            nonce,
            sub: 'sub-A',
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
          expires_in: 3600,
          scope: `openid ${SIWC_DIRECT_SCOPE}`,
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });

  // 1. Spoofed state returns 400 without killing attempt; access_denied cancels it.
  const attempt1 = await manager.startLogin({ openBrowser: false });
  const authUrl1 = new URL(attempt1.authorizationUrl);
  const cbBadState = new URL(authUrl1.searchParams.get('redirect_uri')!);
  cbBadState.searchParams.set('state', 'wrong-state');
  cbBadState.searchParams.set('code', 'c1');
  const badStateRes = await globalThis.fetch(cbBadState);
  assert.equal(badStateRes.status, 400);

  const cbDenied = new URL(authUrl1.searchParams.get('redirect_uri')!);
  cbDenied.searchParams.set('state', authUrl1.searchParams.get('state')!);
  cbDenied.searchParams.set('error', 'access_denied');
  await globalThis.fetch(cbDenied);
  await assert.rejects(attempt1.completion, (err: unknown) => err instanceof SiwcError && err.code === 'SIWC_LOGIN_CANCELLED');

  // 2. Missing client_id on first registration fails.
  const attempt2 = await manager.startLogin({ openBrowser: false });
  const authUrl2 = new URL(attempt2.authorizationUrl);
  const cbNoClient = new URL(authUrl2.searchParams.get('redirect_uri')!);
  cbNoClient.searchParams.set('state', authUrl2.searchParams.get('state')!);
  cbNoClient.searchParams.set('code', 'c2');
  await globalThis.fetch(cbNoClient);
  await assert.rejects(attempt2.completion, (err: unknown) => err instanceof SiwcError && err.code === 'SIWC_CALLBACK_ERROR');

  // 3. Complete a valid login, then re-auth with a mismatched subject fails.
  const attempt3 = await manager.startLogin({ openBrowser: false });
  const authUrl3 = new URL(attempt3.authorizationUrl);
  nonce = authUrl3.searchParams.get('nonce')!;
  const cbOk = new URL(authUrl3.searchParams.get('redirect_uri')!);
  cbOk.searchParams.set('state', authUrl3.searchParams.get('state')!);
  cbOk.searchParams.set('code', 'c3');
  cbOk.searchParams.set('client_id', 'client-1');
  await globalThis.fetch(cbOk);
  await attempt3.completion;

  const managerMismatch = new SiwcAuthManager({
    store: (manager as unknown as { options: { store: SiwcCredentialStore } }).options.store,
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith('/jwks.json')) return Response.json({ keys: [jwk] });
      return Response.json({
        access_token: 'access-2',
        refresh_token: 'refresh-2',
        id_token: signJwt({
          iss: 'https://auth.openai.com',
          aud: 'client-1',
          nonce,
          sub: 'sub-DIFFERENT',
          exp: Math.floor(Date.now() / 1000) + 3600,
        }),
        expires_in: 3600,
        scope: `openid ${SIWC_DIRECT_SCOPE}`,
      });
    },
  });
  const attempt4 = await managerMismatch.startLogin({ openBrowser: false });
  const authUrl4 = new URL(attempt4.authorizationUrl);
  nonce = authUrl4.searchParams.get('nonce')!;
  const cbMismatch = new URL(authUrl4.searchParams.get('redirect_uri')!);
  cbMismatch.searchParams.set('state', authUrl4.searchParams.get('state')!);
  cbMismatch.searchParams.set('code', 'c4');
  cbMismatch.searchParams.set('client_id', 'client-1');
  await globalThis.fetch(cbMismatch);
  await assert.rejects(attempt4.completion, (err: unknown) => err instanceof SiwcError && err.code === 'SIWC_OAUTH_ERROR');
});

test('single-flight refresh coalesces concurrent callers, invalid_grant marks needsReauth, and logout revokes token', async () => {
  const store = new SiwcCredentialStore({ backend: new MemorySecretBackend() });
  await store.update((curr) => ({
    ...curr,
    activeProfileId: 'p1',
    profiles: [
      {
        profileId: 'p1',
        label: 'test@example.com',
        issuer: 'https://auth.openai.com',
        subject: 'sub-1',
        email: 'test@example.com',
        name: 'Tester',
        clientId: 'client-xyz',
        needsReauth: false,
        lastAuthError: null,
        tokens: {
          accessToken: 'expired-access',
          refreshToken: 'refresh-1',
          idToken: null,
          tokenType: 'Bearer',
          expiresAt: Date.now() - 1000,
          scopes: ['openid', SIWC_DIRECT_SCOPE],
          savedAt: new Date().toISOString(),
        },
      },
    ],
  }));

  let refreshCount = 0;
  let mode: 'ok' | 'invalid_grant' | 'revoke' = 'ok';
  let revokedToken = '';

  const manager = new SiwcAuthManager({
    store,
    refreshRetryDelaysMs: [],
    fetch: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/oauth/token')) {
        refreshCount++;
        await new Promise((r) => setTimeout(r, 15));
        if (mode === 'invalid_grant') {
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        return Response.json({
          access_token: 'fresh-access',
          refresh_token: 'refresh-2',
          expires_in: 3600,
          scope: `openid ${SIWC_DIRECT_SCOPE}`,
        });
      }
      if (url.endsWith('/openid-configuration')) {
        return Response.json({ revocation_endpoint: 'https://auth.openai.com/api/accounts/oauth/revoke' });
      }
      if (url.endsWith('/oauth/revoke')) {
        const form = new URLSearchParams(String(init?.body ?? ''));
        revokedToken = form.get('token') ?? '';
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });

  const [t1, t2] = await Promise.all([manager.getAccessToken(), manager.getAccessToken()]);
  assert.equal(t1, 'fresh-access');
  assert.equal(t2, 'fresh-access');
  assert.equal(refreshCount, 1);

  const logoutRes = await manager.logout('p1');
  assert.equal(logoutRes.loggedOut, true);
  assert.equal(logoutRes.revokedRemotely, true);
  assert.equal(revokedToken, 'refresh-2');
  assert.equal(logoutRes.status.connected, false);

  // Restore tokens and test invalid_grant invalidation.
  await store.update((curr) => ({
    ...curr,
    profiles: curr.profiles.map((p) => ({
      ...p,
      tokens: {
        accessToken: 'a',
        refreshToken: 'bad-refresh',
        idToken: null,
        tokenType: 'Bearer',
        expiresAt: 0,
        scopes: ['openid', SIWC_DIRECT_SCOPE],
        savedAt: new Date().toISOString(),
      },
    })),
  }));
  mode = 'invalid_grant';
  await assert.rejects(manager.getAccessToken(), (err: unknown) => err instanceof SiwcError && err.code === 'SIWC_AUTH_EXPIRED');
  const postFail = await manager.getAuthStatus();
  assert.equal(postFail.needsReauth, true);
  assert.equal(postFail.lastAuthError, 'invalid_grant');
});

test('listSiwcModels filters visibility=list and retries once after 401 refresh', async () => {
  const store = new SiwcCredentialStore({ backend: new MemorySecretBackend() });
  await store.update((curr) => ({
    ...curr,
    activeProfileId: 'p1',
    profiles: [
      {
        profileId: 'p1',
        label: 'u@example.com',
        issuer: 'https://auth.openai.com',
        subject: 'sub-1',
        email: 'u@example.com',
        name: null,
        clientId: 'client-1',
        needsReauth: false,
        lastAuthError: null,
        tokens: {
          accessToken: 'stale-token',
          refreshToken: 'refresh-1',
          idToken: null,
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          scopes: ['openid', SIWC_DIRECT_SCOPE],
          savedAt: new Date().toISOString(),
        },
      },
    ],
  }));

  let modelCalls = 0;
  const manager = new SiwcAuthManager({
    store,
    fetch: async (input, init) => {
      const url = String(input);
      if (url.endsWith('/oauth/token')) {
        return Response.json({
          access_token: 'refreshed-token',
          refresh_token: 'refresh-2',
          expires_in: 3600,
          scope: `openid ${SIWC_DIRECT_SCOPE}`,
        });
      }
      if (url.endsWith('/models')) {
        modelCalls++;
        const authHeader = new Headers(init?.headers).get('authorization');
        if (authHeader === 'Bearer stale-token') {
          return new Response(JSON.stringify({ error: { code: 'token_expired' } }), { status: 401 });
        }
        assert.equal(authHeader, 'Bearer refreshed-token');
        return Response.json({
          models: [
            { slug: 'gpt-5', display_name: 'GPT-5', visibility: 'list', description: 'Flagship' },
            { slug: 'internal-hidden', display_name: 'Hidden', visibility: 'hide' },
          ],
        });
      }
      throw new Error(`Unexpected URL ${url}`);
    },
  });

  const models = await listSiwcModels(manager);
  assert.equal(modelCalls, 2);
  assert.deepEqual(models, [{ slug: 'gpt-5', displayName: 'GPT-5', description: 'Flagship' }]);
});

test('sanitizeSiwcResponsesPayload and createSiwcFetch enforce SIWC rules and translate errors', async () => {
  const inputPayload: Record<string, unknown> = {
    model: 'gpt-5',
    store: true,
    stream: false,
    input: [
      { role: 'system', content: 'be nice' },
      { role: 'user', content: 'hi' },
    ],
  };
  for (const field of SIWC_UNSUPPORTED_RESPONSE_FIELDS) {
    inputPayload[field] = 'should-strip';
  }
  const sanitized = sanitizeSiwcResponsesPayload(inputPayload) as Record<string, unknown>;
  assert.equal(sanitized.store, false);
  assert.equal(sanitized.stream, true);
  for (const field of SIWC_UNSUPPORTED_RESPONSE_FIELDS) {
    assert.equal(field in sanitized, false, `Expected ${field} to be stripped`);
  }
  assert.deepEqual(sanitized.input, [
    { role: 'developer', content: 'be nice' },
    { role: 'user', content: 'hi' },
  ]);

  const store = new SiwcCredentialStore({ backend: new MemorySecretBackend() });
  await store.update((curr) => ({
    ...curr,
    activeProfileId: 'p1',
    profiles: [
      {
        profileId: 'p1',
        label: 'u@example.com',
        issuer: 'https://auth.openai.com',
        subject: 'sub-1',
        email: 'u@example.com',
        name: null,
        clientId: 'client-1',
        needsReauth: false,
        lastAuthError: null,
        tokens: {
          accessToken: 'tok-1',
          refreshToken: 'ref-1',
          idToken: null,
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          scopes: ['openid', SIWC_DIRECT_SCOPE],
          savedAt: new Date().toISOString(),
        },
      },
    ],
  }));

  let mode: 'retry' | 'quota' = 'retry';
  const manager = new SiwcAuthManager({
    store,
    fetch: async () =>
      Response.json({
        access_token: 'tok-2',
        refresh_token: 'ref-2',
        expires_in: 3600,
        scope: `openid ${SIWC_DIRECT_SCOPE}`,
      }),
  });

  const wrappedFetch = createSiwcFetch(manager, 'siwc:active', async (_url, init) => {
    assert.equal(init?.redirect, 'error');
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.equal('temperature' in body, false);
    const auth = new Headers(init?.headers).get('authorization');
    if (mode === 'quota') {
      return Response.json(
        { error: { code: 'subscription_sharing_usage_limit_exceeded' } },
        { status: 429 },
      );
    }
    if (auth === 'Bearer tok-1') return new Response('unauthorized', { status: 401 });
    assert.equal(auth, 'Bearer tok-2');
    return Response.json({ ok: true });
  });

  const okRes = await wrappedFetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    body: JSON.stringify({ model: 'gpt-5', temperature: 0.7, store: true }),
  });
  assert.deepEqual(await okRes.json(), { ok: true });

  mode = 'quota';
  await assert.rejects(
    wrappedFetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-5' }),
    }),
    /ChatGPT 订阅用量已达上限/,
  );
});

test('createSiwcRoutes handles status, non-loopback 403, models, profile selection, and logout', async () => {
  const store = new SiwcCredentialStore({ backend: new MemorySecretBackend() });
  await store.update((curr) => ({
    ...curr,
    activeProfileId: 'p1',
    profiles: [
      {
        profileId: 'p1',
        label: 'a@example.com',
        issuer: 'https://auth.openai.com',
        subject: 'sub-a',
        email: 'a@example.com',
        name: null,
        clientId: 'c1',
        needsReauth: false,
        lastAuthError: null,
        tokens: {
          accessToken: 'tok-a',
          refreshToken: null,
          idToken: null,
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          scopes: ['openid', SIWC_DIRECT_SCOPE],
          savedAt: new Date().toISOString(),
        },
      },
      {
        profileId: 'p2',
        label: 'b@example.com',
        issuer: 'https://auth.openai.com',
        subject: 'sub-b',
        email: 'b@example.com',
        name: null,
        clientId: 'c2',
        needsReauth: false,
        lastAuthError: null,
        tokens: {
          accessToken: 'tok-b',
          refreshToken: null,
          idToken: null,
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          scopes: ['openid', SIWC_DIRECT_SCOPE],
          savedAt: new Date().toISOString(),
        },
      },
    ],
  }));

  const remoteManager = new SiwcAuthManager({
    store,
    available: false,
  });
  const remoteApp = createSiwcRoutes(remoteManager);
  const statusRes = await remoteApp.request('/status');
  assert.equal(statusRes.status, 200);
  assert.equal((await statusRes.json() as { available: boolean }).available, false);

  const loginRes = await remoteApp.request('/login', { method: 'POST', body: '{}' });
  assert.equal(loginRes.status, 403);

  const localManager = new SiwcAuthManager({
    store,
    available: true,
    fetch: async (input) => {
      assert.match(String(input), /\/models$/);
      return Response.json({
        models: [{ slug: 'gpt-5', display_name: 'GPT-5', visibility: 'list' }],
      });
    },
  });
  const localApp = createSiwcRoutes(localManager);

  const modelsRes = await localApp.request('/models');
  assert.equal(modelsRes.status, 200);
  assert.deepEqual(await modelsRes.json(), {
    models: [{ slug: 'gpt-5', displayName: 'GPT-5' }],
  });

  const selectRes = await localApp.request('/profiles/select', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profileId: 'p2' }),
  });
  assert.equal(selectRes.status, 200);
  assert.equal((await selectRes.json() as { activeProfileId: string }).activeProfileId, 'p2');

  const logoutRes = await localApp.request('/logout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profileId: 'p2' }),
  });
  assert.equal(logoutRes.status, 200);
  assert.equal((await logoutRes.json() as { loggedOut: boolean }).loggedOut, true);
});

function makeValidPng(width = 16, height = 12): Buffer {
  const buf = Buffer.alloc(32, 0);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR chunk length (13) and type
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  return buf;
}

async function startTestHttpServer(
  t: TestContext,
  handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void | Promise<void>,
): Promise<string> {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      res.statusCode = 500;
      res.end(err instanceof Error ? err.message : String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return `http://127.0.0.1:${addr.port}`;
}

function readHttpBody(req: import('node:http').IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

test('Codex URL, callback parser, validation, and JWT accountId extraction', () => {
  const { signJwt } = createRsaSigner();
  const authUrl = new URL(
    buildCodexAuthorizationUrl({
      authorizeUrl: 'https://auth.openai.com/oauth/authorize',
      redirectUri: 'http://localhost:1455/auth/callback',
      state: 'st-codex-1',
      codeChallenge: 'chal-1',
    }),
  );
  assert.equal(authUrl.searchParams.get('client_id'), CODEX_OAUTH_CLIENT_ID);
  assert.equal(authUrl.searchParams.get('scope'), 'openid profile email offline_access');
  assert.equal(authUrl.searchParams.get('id_token_add_organizations'), 'true');
  assert.equal(authUrl.searchParams.get('codex_cli_simplified_flow'), 'true');
  assert.equal(authUrl.searchParams.get('state'), 'st-codex-1');

  assert.deepEqual(parseManualCallbackInput('http://localhost:1455/auth/callback?code=c1&state=s1'), {
    code: 'c1',
    state: 's1',
    error: undefined,
  });
  assert.deepEqual(parseManualCallbackInput('code=c2&state=s2'), {
    code: 'c2',
    state: 's2',
    error: undefined,
  });
  assert.deepEqual(parseManualCallbackInput('c3#s3'), { code: 'c3', state: 's3' });
  assert.deepEqual(parseManualCallbackInput('c4'), { code: 'c4' });
  assert.equal(
    parseManualCallbackInput('http://localhost:1455/auth/callback?error=access_denied&error_description=nope').error,
    'access_denied',
  );

  assert.deepEqual(validateCodexCallbackParams({ code: 'ok', state: 'st' }, 'st', true), { code: 'ok' });
  assert.throws(() => validateCodexCallbackParams({ code: 'ok', state: 'wrong' }, 'st', true), /state/);
  assert.throws(() => validateCodexCallbackParams({ code: 'ok' }, 'st', true), /state/);
  assert.throws(
    () => validateCodexCallbackParams({ error: 'access_denied' }, 'st', true),
    (err: unknown) => err instanceof SiwcError && err.code === 'SIWC_LOGIN_CANCELLED',
  );
  assert.throws(
    () => validateCodexCallbackParams({ error: 'server_error' }, 'st', true),
    (err: unknown) => err instanceof SiwcError && err.code === 'SIWC_OAUTH_ERROR',
  );

  const jwt = signJwt({
    sub: 'user-codex',
    email: 'codex@example.com',
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-jwt-999' },
  });
  assert.equal(extractCodexAccountId(jwt), 'acct-jwt-999');
  assert.equal(extractCodexAccountId('not-a-jwt'), null);
});

test('Codex OAuth login (loopback + manual fallback + port collision), legacy upgrade, refresh, models, and fetch', async (t) => {
  const { signJwt } = createRsaSigner();
  let tokenGrantTypes: string[] = [];
  let refreshHasResource = false;
  let modelsHeaders: Record<string, string | string[] | undefined> = {};
  let modelsClientVersion: string | null = null;
  let responsesHeaders: Record<string, string | string[] | undefined> = {};
  let responsesBody: Record<string, unknown> = {};
  let refreshSeq = 0;

  const baseUrl = await startTestHttpServer(t, async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/oauth/token' && req.method === 'POST') {
      const form = new URLSearchParams((await readHttpBody(req)).toString('utf8'));
      const grantType = form.get('grant_type') ?? '';
      tokenGrantTypes.push(grantType);
      if (grantType === 'refresh_token') {
        refreshHasResource = form.has('resource');
      }
      refreshSeq += 1;
      const accessJwt = signJwt({
        sub: 'user-codex-1',
        email: 'codex-user@example.com',
        name: 'Codex Tester',
        'https://api.openai.com/auth': { chatgpt_account_id: 'acct-codex-01' },
      });
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          access_token: `${accessJwt}`,
          id_token: accessJwt,
          refresh_token: `rt-codex-${refreshSeq}`,
          expires_in: 3600,
          scope: 'openid profile email offline_access',
        }),
      );
      return;
    }

    if (reqUrl.pathname === '/backend-api/codex/models' && req.method === 'GET') {
      modelsHeaders = req.headers;
      modelsClientVersion = reqUrl.searchParams.get('client_version');
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          models: [
            {
              slug: 'gpt-internal-only',
              display_name: 'Internal Only',
              priority: 1,
              visibility: 'list',
              supported_in_api: false,
            },
            { slug: 'gpt-5-mini', display_name: 'GPT-5 mini', priority: 20, visibility: 'list' },
            { slug: 'gpt-5.4', display_name: 'GPT-5.4', priority: 5, visibility: 'list' },
          ],
        }),
      );
      return;
    }

    if (reqUrl.pathname === '/backend-api/codex/responses' && req.method === 'POST') {
      responsesHeaders = req.headers;
      responsesBody = JSON.parse((await readHttpBody(req)).toString('utf8')) as Record<string, unknown>;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.statusCode = 404;
    res.end('not found');
  });

  const dir = createTempDir(t);
  const store = new SiwcCredentialStore({ directory: dir, backend: new MemorySecretBackend() });
  await store.update((prev) => ({
    ...prev,
    activeProfileId: 'p-legacy',
    profiles: [
      {
        profileId: 'p-legacy',
        label: 'Legacy User',
        authMode: 'siwc',
        accountId: null,
        issuer: 'https://auth.openai.com',
        subject: 'user-legacy',
        email: 'codex-user@example.com',
        name: 'Legacy User',
        clientId: SIWC_DYNAMIC_CLIENT_ID,
        needsReauth: false,
        lastAuthError: null,
        tokens: {
          accessToken: 'legacy-at',
          refreshToken: null,
          idToken: null,
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          scopes: ['openid', SIWC_DIRECT_SCOPE],
          savedAt: new Date().toISOString(),
        },
      },
    ],
  }));

  const siwc = new SiwcAuthManager({
    store,
    codexCallbackPort: 0,
    openBrowser: async () => false,
    endpoints: {
      codexAuthorizeUrl: `${baseUrl}/oauth/authorize`,
      codexTokenUrl: `${baseUrl}/oauth/token`,
      codexBackendBaseUrl: `${baseUrl}/backend-api`,
    },
  });

  // Pre-upgrade checks
  const preStatus = siwc.getAuthStatusSync();
  assert.equal(preStatus.authMode, 'siwc');
  assert.equal(preStatus.codexReady, false);
  assert.equal(siwc.isCodexReadySync(), false);

  // Start Codex login upgrading 'p-legacy'
  const started = await siwc.startLogin({ authMode: 'codex', profileId: 'p-legacy' });
  assert.equal(started.authMode, 'codex');
  assert.equal(started.callbackListening, true);
  const authUrl = new URL(started.authorizationUrl);
  const state = authUrl.searchParams.get('state')!;
  const redirectUri = authUrl.searchParams.get('redirect_uri')!;

  // Wrong manual callback state should fail WITHOUT aborting pending login
  await assert.rejects(() => siwc.completeLogin('code-bad#wrong-state'), /state/);
  assert.equal(siwc.getAuthStatusSync().loginState, 'pending');

  // Trigger real loopback HTTP callback and wait for async token exchange + save
  const cbRes = await fetch(`${redirectUri}?code=loopback-code&state=${encodeURIComponent(state)}`);
  assert.equal(cbRes.status, 200);
  const deadline = Date.now() + 2000;
  while (siwc.getAuthStatusSync().loginState === 'pending') {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for Codex loopback login completion');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const upgradedStatus = siwc.getAuthStatusSync();
  assert.equal(upgradedStatus.activeProfileId, 'p-legacy');
  assert.equal(upgradedStatus.authMode, 'codex');
  assert.equal(upgradedStatus.accountId, 'acct-codex-01');
  assert.equal(upgradedStatus.codexReady, true);
  assert.equal(siwc.isCodexReadySync(), true);
  assert.equal(siwc.getResponsesBaseUrl(), `${baseUrl}/backend-api/codex`);

  // Refresh in Codex mode must NOT send resource parameter
  await siwc.refreshAccessToken('siwc:p-legacy');
  assert.equal(tokenGrantTypes.includes('refresh_token'), true);
  assert.equal(refreshHasResource, false);

  // Models in Codex mode route to /codex/models with chatgpt-account-id header & sort by priority
  const models = await listSiwcModels(siwc, { reference: 'siwc:p-legacy' });
  assert.equal(modelsClientVersion, CODEX_MODELS_CLIENT_VERSION);
  assert.equal(modelsClientVersion, '3.3.0');
  assert.deepEqual(
    models.map((m) => m.slug),
    ['gpt-5.4', 'gpt-5-mini'],
  );
  assert.equal(modelsHeaders['chatgpt-account-id'], 'acct-codex-01');
  assert.equal(modelsHeaders.originator, 'pi');

  // Responses fetch in Codex mode attaches headers and defaults instructions
  const sanitized = sanitizeSiwcResponsesPayload(
    { store: true, prompt_cache_retention: '24h' },
    'codex',
  ) as Record<string, unknown>;
  assert.equal(sanitized.instructions, '');
  assert.equal(sanitized.store, false);
  const codexFetch = createSiwcFetch(siwc, 'siwc:p-legacy');
  const respRes = await codexFetch(`${siwc.getResponsesBaseUrl()}/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-5.4', input: [], prompt_cache_key: 'room-cache-01' }),
  });
  assert.equal(respRes.status, 200);
  assert.equal(responsesHeaders['chatgpt-account-id'], 'acct-codex-01');
  assert.equal(responsesHeaders.originator, 'pi');
  assert.equal(responsesHeaders['openai-beta'], 'responses=experimental');
  assert.equal(responsesHeaders.session_id, 'room-cache-01');
  assert.equal(responsesBody.prompt_cache_key, 'room-cache-01');
  assert.equal(responsesBody.instructions, '');

  // Test port collision -> callbackListening: false + manual code#state completion
  const blocker: Server = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const blockedPort = (blocker.address() as { port: number }).port;
  t.after(() => new Promise<void>((resolve) => blocker.close(() => resolve())));

  const manualDir = path.join(dir, 'manual');
  const manualSiwc = new SiwcAuthManager({
    store: new SiwcCredentialStore({ directory: manualDir, backend: new MemorySecretBackend() }),
    codexCallbackPort: blockedPort,
    openBrowser: async () => false,
    endpoints: {
      codexAuthorizeUrl: `${baseUrl}/oauth/authorize`,
      codexTokenUrl: `${baseUrl}/oauth/token`,
      codexBackendBaseUrl: `${baseUrl}/backend-api`,
    },
  });
  const manualStart = await manualSiwc.startLogin({ authMode: 'codex' });
  assert.equal(manualStart.callbackListening, false);
  const manualState = new URL(manualStart.authorizationUrl).searchParams.get('state')!;
  const completedStatus = await manualSiwc.completeLogin(`manual-code#${manualState}`);
  assert.equal(completedStatus.connected, true);
  assert.equal(completedStatus.codexReady, true);
  assert.equal(completedStatus.accountId, 'acct-codex-01');
});

test('parseCodexUsage and SiwcUsageService support caching, force refresh, 401 retry, and SIWC error', async (t) => {
  const parsed = parseCodexUsage(
    {
      plan_type: 'plus',
      rate_limit_reached_type: 'primary',
      rate_limit: {
        primary_window: { used_percent: 100, limit_window_seconds: 18000, reset_at: 1_800_000_000 },
        secondary_window: { used_percent: 45, limit_window_seconds: 604800, reset_after_seconds: 600 },
      },
      additional_rate_limits: [
        {
          metered_feature: 'spark',
          limit_name: 'Spark',
          rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 3600 } },
        },
      ],
      chatpass: { windows: [{ used_percent: 25, limit_window_seconds: 86400 }] },
      credits: {
        has_credits: true,
        unlimited: false,
        balance: '12.50',
        expires_at: 1_800_000_000,
        approx_local_messages: [10, 20],
        approx_cloud_messages: [5, 10],
      },
      spend_control: {
        reached: true,
        individual_limit: { limit: '100', used: '25', remaining_percent: 75, reset_at: 1_800_000_500 },
      },
      rate_limit_reset_credits: { available_count: 2, credits: [{ status: 'available', expires_at: 1_800_100_000 }] },
    },
    1_700_000_000_000,
  );
  assert.equal(parsed.planType, 'plus');
  assert.equal(parsed.rateLimits.length, 2);
  assert.equal(parsed.rateLimits[0].windows[0].usedPercent, 100);
  assert.equal(parsed.rateLimits[0].windows[0].remainingPercent, 0);
  assert.equal(parsed.rateLimits[0].windows[1].resetsAt, 1_700_000_600);
  assert.equal(parsed.rateLimits[1].name, 'Spark');
  assert.equal(parsed.rateLimits[1].windows[0].usedPercent, 0);
  assert.equal(parsed.chatPass?.windows.length, 1);
  assert.deepEqual(parsed.credits?.approxLocalMessages, [10, 20]);
  assert.equal(parsed.spendControlReached, true);
  assert.equal(parsed.resetCredits?.availableCount, 2);
  assert.throws(
    () =>
      parseCodexUsage({
        rate_limit: { primary_window: { used_percent: 120, limit_window_seconds: 18000 } },
      }),
    /使用百分比/,
  );
  assert.equal(quotaRefreshMs(96), 15_000);
  assert.equal(quotaRefreshMs(85), 30_000);
  assert.equal(quotaRefreshMs(20), 60_000);

  let usageHits = 0;
  let refreshHits = 0;
  const { signJwt } = createRsaSigner();
  const baseUrl = await startTestHttpServer(t, async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/oauth/token' && req.method === 'POST') {
      refreshHits += 1;
      const jwt = signJwt({ sub: 'u1', email: 'u1@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-u1' } });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ access_token: 'at-refreshed', id_token: jwt, refresh_token: 'rt-2', expires_in: 3600 }));
      return;
    }
    if (reqUrl.pathname === '/backend-api/wham/usage' && req.method === 'GET') {
      usageHits += 1;
      assert.equal(req.headers['chatgpt-account-id'], 'acct-u1');
      if (req.headers.authorization === 'Bearer at-stale') {
        res.statusCode = 401;
        res.end('unauthorized');
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          plan_type: 'pro',
          rate_limit: { primary_window: { used_percent: 33, limit_window_seconds: 18000 } },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const dir = createTempDir(t);
  const store = new SiwcCredentialStore({ directory: dir, backend: new MemorySecretBackend() });
  await store.update((prev) => ({
    ...prev,
    activeProfileId: 'p-codex',
    profiles: [
      {
        profileId: 'p-siwc',
        label: 'Legacy',
        authMode: 'siwc',
        accountId: null,
        issuer: 'https://auth.openai.com',
        subject: 's-legacy',
        email: 'legacy@example.com',
        name: 'Legacy',
        clientId: SIWC_DYNAMIC_CLIENT_ID,
        needsReauth: false,
        lastAuthError: null,
        tokens: { accessToken: 'at-legacy', refreshToken: null, idToken: null, tokenType: 'Bearer', expiresAt: Date.now() + 3600_000, scopes: ['openid', SIWC_DIRECT_SCOPE], savedAt: new Date().toISOString() },
      },
      {
        profileId: 'p-codex',
        label: 'Codex',
        authMode: 'codex',
        accountId: 'acct-u1',
        issuer: 'https://auth.openai.com',
        subject: 's-codex',
        email: 'u1@example.com',
        name: 'Codex',
        clientId: CODEX_OAUTH_CLIENT_ID,
        needsReauth: false,
        lastAuthError: null,
        tokens: { accessToken: 'at-stale', refreshToken: 'rt-1', idToken: null, tokenType: 'Bearer', expiresAt: Date.now() + 3600_000, scopes: ['openid', 'offline_access'], savedAt: new Date().toISOString() },
      },
    ],
  }));

  const siwc = new SiwcAuthManager({
    store,
    endpoints: { codexTokenUrl: `${baseUrl}/oauth/token`, codexBackendBaseUrl: `${baseUrl}/backend-api` },
  });
  const usageService = new SiwcUsageService(siwc);

  // Legacy SIWC rejects with SIWC_CODEX_AUTH_REQUIRED
  await assert.rejects(
    () => usageService.read({ profileId: 'p-siwc' }),
    (err: unknown) => err instanceof SiwcError && err.code === 'SIWC_CODEX_AUTH_REQUIRED',
  );

  // 401 retry -> succeeds and caches
  const first = await usageService.read({ profileId: 'p-codex' });
  assert.equal(first.authMode, 'codex');
  assert.equal(first.usage.planType, 'pro');
  assert.equal(refreshHits, 1);
  assert.equal(usageHits, 2);

  // Cached hit does not hit HTTP again
  const cached = await usageService.read({ profileId: 'p-codex' });
  assert.equal(cached.usage.fetchedAt, first.usage.fetchedAt);
  assert.equal(usageHits, 2);

  // force=true bypasses cache
  await usageService.read({ profileId: 'p-codex', force: true });
  assert.equal(usageHits, 3);
});

test('searchCodexWeb & fetchCodexWebPage handle dedup, domain filters, retries, and URL guards', async (t) => {
  let searchCalls = 0;
  let failNext500 = false;
  let lastPayload: Record<string, unknown> = {};
  const { signJwt } = createRsaSigner();
  const baseUrl = await startTestHttpServer(t, async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/oauth/token' && req.method === 'POST') {
      const jwt = signJwt({ sub: 'u', email: 'u@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-search' } });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ access_token: 'at-good', id_token: jwt, refresh_token: 'rt-new', expires_in: 3600 }));
      return;
    }
    if (reqUrl.pathname === '/backend-api/codex/alpha/search' && req.method === 'POST') {
      searchCalls += 1;
      lastPayload = JSON.parse((await readHttpBody(req)).toString('utf8')) as Record<string, unknown>;
      if (req.headers.authorization === 'Bearer at-bad') {
        res.statusCode = 401;
        res.end('expired');
        return;
      }
      if (failNext500) {
        failNext500 = false;
        res.statusCode = 500;
        res.end('transient outage');
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          output: 'Main body summary',
          results: [
            { title: 'A', url: 'https://docs.example.com/a', snippet: 'One' },
            { title: 'A dup', url: 'https://docs.example.com/a', snippet: 'Dup' },
            { title: 'B', url: 'https://other.org/b', snippet: 'Filtered out' },
          ],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const dir = createTempDir(t);
  const store = new SiwcCredentialStore({ directory: dir, backend: new MemorySecretBackend() });
  await store.update((prev) => ({
    ...prev,
    activeProfileId: 'p1',
    profiles: [
      {
        profileId: 'p1',
        label: 'Search User',
        authMode: 'codex',
        accountId: 'acct-search',
        issuer: 'https://auth.openai.com',
        subject: 'u',
        email: 'u@example.com',
        name: 'U',
        clientId: CODEX_OAUTH_CLIENT_ID,
        needsReauth: false,
        lastAuthError: null,
        tokens: { accessToken: 'at-bad', refreshToken: 'rt-1', idToken: null, tokenType: 'Bearer', expiresAt: Date.now() + 3600_000, scopes: ['openid', 'offline_access'], savedAt: new Date().toISOString() },
      },
    ],
  }));

  const siwc = new SiwcAuthManager({
    store,
    endpoints: { codexTokenUrl: `${baseUrl}/oauth/token`, codexBackendBaseUrl: `${baseUrl}/backend-api` },
  });

  // First call hits 401 -> refreshes -> succeeds, deduplicates & filters domains
  const searchResult = await searchCodexWeb(siwc, {
    query: 'codex search docs',
    domains: ['docs.example.com'],
  });
  assert.equal((lastPayload.settings as { external_web_access?: boolean }).external_web_access, true);
  assert.ok(Array.isArray((lastPayload.commands as { search_query?: unknown[] }).search_query));
  assert.equal(searchResult.sources.length, 1);
  assert.equal(searchResult.sources[0].url, 'https://docs.example.com/a');

  // Second call retries once on 500
  failNext500 = true;
  const retryResult = await searchCodexWeb(siwc, { query: 'retry test' });
  assert.equal(retryResult.sources.length, 2);
  assert.ok(searchCalls >= 4);

  // fetchCodexWebPage validates URL schemes and credentials
  await assert.rejects(() => fetchCodexWebPage(siwc, { url: 'ftp://example.com' }), /http/);
  await assert.rejects(() => fetchCodexWebPage(siwc, { url: 'https://user:pass@example.com' }), /用户名/);

  const page = await fetchCodexWebPage(siwc, { url: 'https://docs.example.com/a' });
  assert.ok(Array.isArray((lastPayload.commands as { open?: unknown[] }).open));
  assert.equal(page.url, 'https://docs.example.com/a');
  assert.equal(page.content, 'Main body summary');
});

function makeValidAnimatedGif(width = 2, height = 2): Buffer {
  // Logical screen descriptor (no GCT -> flags 0) + 2 image descriptors + trailer
  const frame = Buffer.from([
    0x2c,
    0,
    0,
    0,
    0,
    width & 0xff,
    (width >> 8) & 0xff,
    height & 0xff,
    (height >> 8) & 0xff,
    0x00,
    0x02,
    0x00,
  ]);
  const header = Buffer.alloc(13, 0);
  header.write('GIF89a', 0, 'ascii');
  header.writeUInt16LE(width, 6);
  header.writeUInt16LE(height, 8);
  return Buffer.concat([header, frame, frame, Buffer.from([0x3b])]);
}

test('decodeCodexPng, normalizeCodexImageOptions, and generateCodexImage handle generation, edits, and errors', async (t) => {
  const pngBytes = makeValidPng(64, 32);
  const decoded = decodeCodexPng(pngBytes.toString('base64'));
  assert.equal(decoded.width, 64);
  assert.equal(decoded.height, 32);
  assert.throws(() => decodeCodexPng(Buffer.from('not-a-png').toString('base64')), /PNG/);
  assert.throws(() => decodeCodexPng(makeValidPng(4000, 4000).toString('base64')), /像素|超出限制/);

  const gifBytes = makeValidAnimatedGif(4, 4);
  const decodedGif = decodeCodexGif(gifBytes.toString('base64'));
  assert.equal(decodedGif.data.subarray(0, 6).toString('ascii'), 'GIF89a');
  assert.equal(decodedGif.width, 4);
  assert.throws(() => decodeCodexGif(Buffer.from('PNG').toString('base64')), /GIF/);

  assert.throws(() => normalizeCodexImageOptions({ gif: { frameCount: 4 }, editing: true }));
  assert.throws(() => normalizeCodexImageOptions({ model: 'gpt-image-2', quality: 'xhigh' }), /质量/);

  let generationBody: Record<string, unknown> = {};
  let editContentType = '';
  let editBody: Record<string, unknown> = {};
  let mode: 'ok' | '429' | '403' = 'ok';

  const baseUrl = await startTestHttpServer(t, async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (mode === '429') {
      res.statusCode = 429;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { resets_in_seconds: 120 } }));
      return;
    }
    if (mode === '403') {
      res.statusCode = 403;
      res.end('forbidden');
      return;
    }
    if (reqUrl.pathname === '/backend-api/codex/images/generations' && req.method === 'POST') {
      generationBody = JSON.parse((await readHttpBody(req)).toString('utf8')) as Record<string, unknown>;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ model: 'gpt-image-2', data: [{ b64_json: pngBytes.toString('base64') }] }));
      return;
    }
    if (reqUrl.pathname === '/backend-api/codex/images/edits' && req.method === 'POST') {
      editContentType = String(req.headers['content-type'] ?? '');
      editBody = JSON.parse((await readHttpBody(req)).toString('utf8')) as Record<string, unknown>;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ model: 'gpt-image-2', data: [{ b64_json: pngBytes.toString('base64') }] }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const dir = createTempDir(t);
  const store = new SiwcCredentialStore({ directory: dir, backend: new MemorySecretBackend() });
  await store.update((prev) => ({
    ...prev,
    activeProfileId: 'p1',
    profiles: [
      {
        profileId: 'p1',
        label: 'Img',
        authMode: 'codex',
        accountId: 'acct-img',
        issuer: 'https://auth.openai.com',
        subject: 'u',
        email: 'img@example.com',
        name: 'Img',
        clientId: CODEX_OAUTH_CLIENT_ID,
        needsReauth: false,
        lastAuthError: null,
        tokens: { accessToken: 'at-img', refreshToken: null, idToken: null, tokenType: 'Bearer', expiresAt: Date.now() + 3600_000, scopes: ['openid'], savedAt: new Date().toISOString() },
      },
    ],
  }));

  const siwc = new SiwcAuthManager({
    store,
    endpoints: { codexBackendBaseUrl: `${baseUrl}/backend-api` },
  });

  const generated = await generateCodexImage(siwc, {
    prompt: 'a cute cat',
    size: '1024x1024',
    quality: 'medium',
  });
  assert.equal(generationBody.prompt, 'a cute cat');
  assert.equal(generationBody.model, 'gpt-image-2');
  assert.equal(generated.mimeType, 'image/png');
  assert.equal(generated.reportedModel, 'gpt-image-2');

  const edited = await generateCodexImage(siwc, {
    prompt: 'add sunglasses',
    referenceImages: [{ data: pngBytes, mimeType: 'image/png' }],
  });
  assert.match(editContentType, /application\/json/);
  assert.ok(Array.isArray(editBody.images) && editBody.images.length === 1);
  assert.equal(edited.mimeType, 'image/png');

  mode = '429';
  await assert.rejects(() => generateCodexImage(siwc, { prompt: 'x' }), /上限.*约 2 分钟后重置/);
  mode = '403';
  await assert.rejects(() => generateCodexImage(siwc, { prompt: 'x' }), /403|权限/);
});

test('createSiwcRoutes exposes Codex /login, /login/complete, /usage, and cached /models endpoints', async (t) => {
  const { signJwt } = createRsaSigner();
  let modelHits = 0;
  const baseUrl = await startTestHttpServer(t, async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/oauth/token' && req.method === 'POST') {
      const jwt = signJwt({ sub: 'route-u', email: 'route@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-route' } });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ access_token: 'at-route', id_token: jwt, refresh_token: 'rt-route', expires_in: 3600 }));
      return;
    }
    if (reqUrl.pathname === '/backend-api/wham/usage' && req.method === 'GET') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ plan_type: 'plus', rate_limit: { primary_window: { used_percent: 15, limit_window_seconds: 18000 } } }));
      return;
    }
    if (reqUrl.pathname === '/backend-api/codex/models' && req.method === 'GET') {
      modelHits += 1;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          models: [{ slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', priority: 1, visibility: 'list' }],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const dir = createTempDir(t);
  const store = new SiwcCredentialStore({ directory: dir, backend: new MemorySecretBackend() });
  await store.update((prev) => ({
    ...prev,
    activeProfileId: 'p-siwc',
    profiles: [
      {
        profileId: 'p-siwc',
        label: 'Old',
        authMode: 'siwc',
        accountId: null,
        issuer: 'https://auth.openai.com',
        subject: 'old',
        email: 'old@example.com',
        name: 'Old',
        clientId: SIWC_DYNAMIC_CLIENT_ID,
        needsReauth: false,
        lastAuthError: null,
        tokens: { accessToken: 'at-old', refreshToken: null, idToken: null, tokenType: 'Bearer', expiresAt: Date.now() + 3600_000, scopes: ['openid', SIWC_DIRECT_SCOPE], savedAt: new Date().toISOString() },
      },
    ],
  }));

  const siwc = new SiwcAuthManager({
    store,
    codexCallbackPort: 0,
    openBrowser: async () => false,
    endpoints: {
      codexAuthorizeUrl: `${baseUrl}/oauth/authorize`,
      codexTokenUrl: `${baseUrl}/oauth/token`,
      codexBackendBaseUrl: `${baseUrl}/backend-api`,
    },
  });
  const app = createSiwcRoutes(siwc);

  // Legacy SIWC returns 409 SIWC_CODEX_AUTH_REQUIRED
  const legacyUsageRes = await app.request('/usage');
  assert.equal(legacyUsageRes.status, 409);
  assert.equal((await legacyUsageRes.json() as { code: string }).code, 'SIWC_CODEX_AUTH_REQUIRED');

  // /login/complete when no login is pending maps SiwcError to 400
  const badCompleteRes = await app.request('/login/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callbackInput: 'code#state' }),
  });
  assert.equal(badCompleteRes.status, 400);

  // Start Codex login -> complete via /login/complete -> GET /usage returns 200
  const startRes = await app.request('/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ authMode: 'codex', newProfile: true }),
  });
  assert.equal(startRes.status, 202);
  const started = (await startRes.json()) as { authorizationUrl: string; authMode: string; callbackListening: boolean };
  assert.equal(started.authMode, 'codex');
  assert.equal(started.callbackListening, true);
  const state = new URL(started.authorizationUrl).searchParams.get('state')!;

  const completeRes = await app.request('/login/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callbackInput: `http://localhost:1455/auth/callback?code=route-code&state=${state}` }),
  });
  assert.equal(completeRes.status, 200);
  const completedStatus = (await completeRes.json()) as { codexReady: boolean; activeProfileId: string };
  assert.equal(completedStatus.codexReady, true);

  const usageRes = await app.request('/usage');
  assert.equal(usageRes.status, 200);
  const usageJson = (await usageRes.json()) as { authMode: string; usage: { planType: string } };
  assert.equal(usageJson.authMode, 'codex');
  assert.equal(usageJson.usage.planType, 'plus');

  // GET /models hits upstream once, caches on repeat, and bypasses with ?force=1
  const modelsRes1 = await app.request('/models');
  assert.equal(modelsRes1.status, 200);
  assert.equal((await modelsRes1.json() as { models: { slug: string }[] }).models[0].slug, 'gpt-6.3-astra');
  assert.equal(modelHits, 1);

  const modelsRes2 = await app.request('/models');
  assert.equal(modelsRes2.status, 200);
  assert.equal((await modelsRes2.json() as { models: { slug: string }[] }).models.length, 1);
  assert.equal(modelHits, 1);

  const modelsForceRes = await app.request('/models?force=1');
  assert.equal(modelsForceRes.status, 200);
  assert.equal(modelHits, 2);
});

test('SiwcModelsService supports memory cache, force bypass, single-flight coalescing, onChange invalidation, and disk cache reuse', async (t) => {
  let modelHits = 0;
  let releaseDelayed: (() => void) | null = null;
  let clockNow = 1_700_000_000_000;

  const baseUrl = await startTestHttpServer(t, async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/backend-api/codex/models' && req.method === 'GET') {
      modelHits += 1;
      if (modelHits === 1) {
        await new Promise<void>((resolve) => {
          releaseDelayed = resolve;
          setTimeout(resolve, 25);
        });
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          models: [
            { slug: 'gpt-5.4', display_name: `GPT-5.4 (#${modelHits})`, priority: 5, visibility: 'list' },
          ],
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const dir = createTempDir(t);
  const cacheFilePath = path.join(dir, 'siwc-models-cache.json');
  const store = new SiwcCredentialStore({ directory: dir, backend: new MemorySecretBackend() });
  await store.update((prev) => ({
    ...prev,
    activeProfileId: 'p1',
    profiles: [
      {
        profileId: 'p1',
        label: 'Codex 1',
        authMode: 'codex',
        accountId: 'acct-1',
        issuer: 'https://auth.openai.com',
        subject: 'u1',
        email: 'u1@example.com',
        name: 'U1',
        clientId: CODEX_OAUTH_CLIENT_ID,
        needsReauth: false,
        lastAuthError: null,
        tokens: {
          accessToken: 'at-1',
          refreshToken: 'rt-1',
          idToken: null,
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          scopes: ['openid', 'offline_access'],
          savedAt: new Date().toISOString(),
        },
      },
      {
        profileId: 'p2',
        label: 'Codex 2',
        authMode: 'codex',
        accountId: 'acct-2',
        issuer: 'https://auth.openai.com',
        subject: 'u2',
        email: 'u2@example.com',
        name: 'U2',
        clientId: CODEX_OAUTH_CLIENT_ID,
        needsReauth: false,
        lastAuthError: null,
        tokens: {
          accessToken: 'at-2',
          refreshToken: 'rt-2',
          idToken: null,
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          scopes: ['openid', 'offline_access'],
          savedAt: new Date().toISOString(),
        },
      },
    ],
  }));

  const siwc = new SiwcAuthManager({
    store,
    endpoints: { codexBackendBaseUrl: `${baseUrl}/backend-api` },
  });
  const modelsService = new SiwcModelsService(siwc, {
    cacheFilePath,
    now: () => clockNow,
    ttlMs: 10 * 60_000,
  });

  // Single-flight coalescing: two concurrent reads issue only 1 upstream call
  const [c1, c2] = await Promise.all([modelsService.read(), modelsService.read()]);
  assert.equal(modelHits, 1);
  assert.equal(c1[0].displayName, 'GPT-5.4 (#1)');
  assert.equal(c2[0].displayName, 'GPT-5.4 (#1)');
  assert.ok(fs.existsSync(cacheFilePath));

  // Warm memory cache hit
  const warm = await modelsService.read();
  assert.equal(warm[0].slug, 'gpt-5.4');
  assert.equal(modelHits, 1);

  // New SiwcModelsService instance (simulating restart) reuses disk cache within TTL
  const restartedService = new SiwcModelsService(siwc, {
    cacheFilePath,
    now: () => clockNow,
    ttlMs: 10 * 60_000,
  });
  const fromDisk = await restartedService.read();
  assert.equal(fromDisk[0].displayName, 'GPT-5.4 (#1)');
  assert.equal(modelHits, 1);

  // force=true bypasses cache
  const forced = await restartedService.read({ force: true });
  assert.equal(forced[0].displayName, 'GPT-5.4 (#2)');
  assert.equal(modelHits, 2);

  // Expired TTL refetches automatically
  clockNow += 11 * 60_000;
  const expired = await restartedService.read();
  assert.equal(expired[0].displayName, 'GPT-5.4 (#3)');
  assert.equal(modelHits, 3);

  // siwc profile selection triggers onChange -> invalidates cache
  await siwc.selectProfile('p2');
  assert.equal(fs.existsSync(cacheFilePath), false);
  const afterSwitch = await restartedService.read();
  assert.equal(afterSwitch[0].displayName, 'GPT-5.4 (#4)');
  assert.equal(modelHits, 4);
  void releaseDelayed;
});

async function createTwoAccountStore(expired = false): Promise<SiwcCredentialStore> {
  const store = new SiwcCredentialStore({ backend: new MemorySecretBackend() });
  await store.update((current) => ({
    ...current,
    activeProfileId: 'a',
    profiles: ['a', 'b'].map((id) => ({
      profileId: id,
      label: id,
      authMode: 'codex' as const,
      accountId: `account-${id}`,
      issuer: 'https://auth.example.test',
      subject: id,
      email: `${id}@example.test`,
      name: null,
      clientId: CODEX_OAUTH_CLIENT_ID,
      needsReauth: false,
      lastAuthError: null,
      tokens: {
        accessToken: `access-${id}`,
        refreshToken: `refresh-${id}`,
        idToken: null,
        tokenType: 'Bearer',
        expiresAt: expired ? 0 : Date.now() + 3600_000,
        scopes: ['openid', SIWC_DIRECT_SCOPE],
        savedAt: new Date().toISOString(),
      },
    })),
  }));
  return store;
}

test('401 retries keep the original account after an active profile switch', async (t) => {
  const cases: Record<string, (siwc: SiwcAuthManager) => Promise<unknown>> = {
    responses: (siwc) => createSiwcFetch(siwc)('https://example.test/responses'),
    images: (siwc) => generateCodexImage(siwc, { prompt: 'test' }),
    search: (siwc) => searchCodexWeb(siwc, { query: 'test' }),
    page: (siwc) => fetchCodexWebPage(siwc, { url: 'https://example.test/' }),
    models: (siwc) => new SiwcModelsService(siwc).read(),
    usage: async (siwc) => {
      const usage = await new SiwcUsageService(siwc).read();
      assert.equal(usage.profileId, 'a');
      assert.equal(usage.email, 'a@example.test');
    },
  };

  for (const [name, request] of Object.entries(cases)) {
    await t.test(name, async () => {
      const store = await createTwoAccountStore();
      const attempts: (string | null)[][] = [];
      const refreshes: (string | null)[] = [];
      const siwc = new SiwcAuthManager({
        store,
        fetch: async (url, init) => {
          if (String(url).endsWith('/oauth/token')) {
            refreshes.push(new URLSearchParams(String(init?.body)).get('refresh_token'));
            return Response.json({ access_token: 'fresh-a', expires_in: 3600 });
          }
          const headers = new Headers(init?.headers);
          attempts.push([headers.get('authorization'), headers.get('chatgpt-account-id')]);
          if (attempts.length === 1) {
            await siwc.selectProfile('b');
            return new Response(null, { status: 401 });
          }
          return Response.json({
            models: [{ slug: 'test', visibility: 'list' }],
            plan_type: 'plus',
            results: [{ title: 'test', url: 'https://example.test/' }],
            output: 'test',
            data: [{ b64_json: makeValidPng().toString('base64') }],
          });
        },
      });

      await request(siwc);
      assert.deepEqual(refreshes, ['refresh-a']);
      assert.deepEqual(attempts, [
        ['Bearer access-a', 'account-a'],
        ['Bearer fresh-a', 'account-a'],
      ]);
      assert.equal(await siwc.getAccessToken(), 'access-b');
    });
  }
});

test('expiry refresh keeps the account header and preflight stops on account change', async () => {
  const store = await createTwoAccountStore(true);
  const siwc = new SiwcAuthManager({
    store,
    fetch: async (_url, init) => {
      const fromA = new URLSearchParams(String(init?.body)).get('refresh_token') === 'refresh-a';
      await siwc.selectProfile(fromA ? 'b' : 'a');
      return Response.json({ access_token: fromA ? 'fresh-a' : 'fresh-b', expires_in: 3600 });
    },
  });
  const context = await siwc.getAuthContext();
  assert.equal(context.profileId, 'a');
  assert.equal(context.accountId, 'account-a');
  assert.equal(context.accessToken, 'fresh-a');
  await assert.rejects(ensureSiwcAccessToken(siwc), { code: 'SIWC_AUTH_EXPIRED' });
});

test('provider binds the Responses endpoint and credentials at model construction', async () => {
  const store = await createTwoAccountStore();
  const calls: (string | null)[][] = [];
  const siwc = new SiwcAuthManager({
    store,
    endpoints: { codexBackendBaseUrl: 'https://example.test/backend-api' },
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      calls.push([String(url), headers.get('authorization'), headers.get('chatgpt-account-id')]);
      return Response.json({ error: { message: 'test denied' } }, { status: 403 });
    },
  });
  const model = createProviderLanguageModel({ provider: 'chatgpt-oauth', model: 'gpt-5', siwc });
  await siwc.selectProfile('b');
  await assert.rejects(generateText({ model, prompt: 'test', maxRetries: 0 }), /test denied/);
  assert.deepEqual(calls, [
    ['https://example.test/backend-api/codex/responses', 'Bearer access-a', 'account-a'],
  ]);
});

test('late refresh success and failure cannot restore or invalidate a replaced session', async (t) => {
  for (const action of ['logout', 'login']) {
    for (const outcome of ['success', 'invalid_grant', 'network']) {
      await t.test(`${action} then ${outcome}`, async (t) => {
        const store = await createTwoAccountStore();
        let release!: () => void;
        const pending = new Promise<void>((resolve) => {
          release = resolve;
        });
        let refreshCount = 0;
        const siwc = new SiwcAuthManager({
          store,
          codexCallbackPort: 0,
          refreshRetryDelaysMs: [0],
          fetch: async (_url, init) => {
            const grant = new URLSearchParams(String(init?.body)).get('grant_type');
            if (grant === 'authorization_code') {
              const payload = Buffer.from(JSON.stringify({
                sub: 'a',
                'https://api.openai.com/auth': { chatgpt_account_id: 'account-a' },
              })).toString('base64url');
              return Response.json({
                access_token: `mock.${payload}.token`,
                refresh_token: 'new-refresh',
                expires_in: 3600,
              });
            }
            if (++refreshCount > 1) {
              return Response.json({ access_token: 'fresh-login', expires_in: 3600 });
            }
            await pending;
            if (outcome === 'network') throw new Error('offline');
            if (outcome === 'invalid_grant') {
              return Response.json({ error: outcome }, { status: 400 });
            }
            return Response.json({ access_token: 'stale', expires_in: 3600 });
          },
        });
        t.after(() => siwc.close());
        const original = await siwc.getAuthContext();
        const oldRefresh = siwc.refreshAccessToken();
        if (action === 'logout') {
          await siwc.logout();
        } else {
          const started = await siwc.startLogin({ authMode: 'codex', openBrowser: false });
          const state = new URL(started.authorizationUrl).searchParams.get('state');
          await siwc.completeLogin(`code#${state}`);
          await assert.rejects(siwc.refreshAccessToken(original), { code: 'SIWC_AUTH_EXPIRED' });
        }

        const newRefresh = action === 'login' ? siwc.refreshAccessToken() : undefined;
        release();
        await assert.rejects(oldRefresh, { code: 'SIWC_AUTH_EXPIRED' });
        if (newRefresh) assert.equal(await newRefresh, 'fresh-login');
        const profile = store.getSnapshot().profiles[0];
        assert.equal(refreshCount, action === 'login' ? 2 : 1);
        assert.equal(profile.needsReauth, false);
        assert.equal(profile.lastAuthError, null);
        assert.equal(profile.tokens?.accessToken, action === 'login' ? 'fresh-login' : undefined);
      });
    }
  }
});

test('queued credential replacement wins over a refresh failure already waiting to write', async () => {
  const store = await createTwoAccountStore();
  const siwc = new SiwcAuthManager({ store, fetch: async () => assert.fail('unexpected network') });
  await store.update((data) => {
    data.profiles[0].tokens!.refreshToken = null;
    return data;
  });
  const replacement = store.update((data) => {
    data.profiles[0].tokens!.refreshToken = 'replacement';
    return data;
  });
  const stale = siwc.refreshAccessToken();
  await replacement;
  await assert.rejects(stale, { code: 'SIWC_AUTH_EXPIRED' });
  assert.equal(store.getSnapshot().profiles[0].tokens?.refreshToken, 'replacement');
  assert.equal(siwc.getAuthStatusSync().needsReauth, false);
});

test('a refresh token response for a different Codex account cannot authorize a retry', async () => {
  const store = await createTwoAccountStore();
  const payload = Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: 'account-b' },
  })).toString('base64url');
  const siwc = new SiwcAuthManager({
    store,
    fetch: async () => Response.json({ access_token: `mock.${payload}.token`, expires_in: 3600 }),
  });
  let calls = 0;
  const request = createSiwcFetch(siwc, 'siwc:active', async () => {
    calls++;
    return new Response(null, { status: 401 });
  });
  await assert.rejects(request('https://example.test/responses'), { code: 'SIWC_AUTH_EXPIRED' });
  assert.equal(calls, 1);
  assert.equal(siwc.getAuthStatusSync().lastAuthError, 'account_id_mismatch');
  assert.equal(await siwc.getAccessToken('siwc:b'), 'access-b');
});
