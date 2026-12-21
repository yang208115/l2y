import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { CODEX_MODELS_CLIENT_VERSION, CODEX_OAUTH_CLIENT_ID } from './constants.js';
import {
  buildCodexAuthorizationUrl,
  createSiwcFetch,
  extractCodexAccountId,
  fetchCodexWebPage,
  listSiwcModels,
  MemorySecretBackend,
  parseCodexUsage,
  parseManualCallbackInput,
  quotaRefreshMs,
  sanitizeSiwcResponsesPayload,
  searchCodexWeb,
  SIWC_DIRECT_SCOPE,
  SIWC_DYNAMIC_CLIENT_ID,
  SiwcAuthManager,
  SiwcCredentialStore,
  SiwcError,
  SiwcUsageService,
  validateCodexCallbackParams,
} from './index.js';
import { createRsaSigner, createTempDir, readHttpBody, startTestHttpServer } from './siwc.test-helpers.js';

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
