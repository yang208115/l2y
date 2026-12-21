import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createSiwcRoutes } from '../routes/siwc.js';
import { CODEX_OAUTH_CLIENT_ID } from './constants.js';
import {
  decodeCodexGif,
  decodeCodexPng,
  generateCodexImage,
  MemorySecretBackend,
  normalizeCodexImageOptions,
  SIWC_DIRECT_SCOPE,
  SIWC_DYNAMIC_CLIENT_ID,
  SiwcAuthManager,
  SiwcCredentialStore,
  SiwcModelsService,
} from './index.js';
import {
  createRsaSigner,
  createTempDir,
  makeValidAnimatedGif,
  makeValidPng,
  readHttpBody,
  startTestHttpServer,
} from './siwc.test-helpers.js';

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
