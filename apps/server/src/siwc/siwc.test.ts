import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createSiwcRoutes } from '../routes/siwc.js';
import {
  buildAuthorizationUrl,
  createSiwcFetch,
  listSiwcModels,
  MemorySecretBackend,
  sanitizeSiwcResponsesPayload,
  SIWC_DIRECT_SCOPE,
  SIWC_DYNAMIC_CLIENT_ID,
  SIWC_UNSUPPORTED_RESPONSE_FIELDS,
  SiwcAuthManager,
  SiwcCredentialStore,
  SiwcError,
} from './index.js';
import { createRsaSigner, createTempDir } from './siwc.test-helpers.js';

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
