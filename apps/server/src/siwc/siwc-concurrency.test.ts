import assert from 'node:assert/strict';
import test from 'node:test';
import { generateText } from 'ai';
import { createProviderLanguageModel, ensureSiwcAccessToken } from '../core/provider-model.js';
import {
  createSiwcFetch,
  fetchCodexWebPage,
  generateCodexImage,
  searchCodexWeb,
  SiwcAuthManager,
  SiwcModelsService,
  SiwcUsageService,
} from './index.js';
import { createTwoAccountStore, makeValidPng } from './siwc.test-helpers.js';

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
