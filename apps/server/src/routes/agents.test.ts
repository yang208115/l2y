import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Hono } from 'hono';
import { AdapterRegistry } from '../adapters/types.js';
import { providerStatus } from '../core/provider-settings.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createAgentRoutes } from './agents.js';

function createTestHarness(t: TestContext) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-agents-route-'));
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const db = initDatabase({
    dataDir,
    artifactsDir,
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test',
    defaultProvider: 'openai',
  });
  t.after(() => db.close());

  const repos = createRepositories(db);
  const adapters = new AdapterRegistry();
  const app = new Hono().route('/api/agents', createAgentRoutes(adapters, undefined, repos.settings));
  return { repos, app };
}

test('providerStatus distinguishes local overrides, env fallbacks, and unconfigured keys', (t) => {
  const { repos } = createTestHarness(t);
  const prevOpenai = process.env.OPENAI_API_KEY;
  const prevBase = process.env.OPENAI_BASE_URL;
  const prevAnthropic = process.env.ANTHROPIC_API_KEY;
  const prevGoogle = process.env.GOOGLE_GENERATIVE_AI_API_KEY;

  t.after(() => {
    if (prevOpenai === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenai;
    if (prevBase === undefined) delete process.env.OPENAI_BASE_URL;
    else process.env.OPENAI_BASE_URL = prevBase;
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevAnthropic;
    if (prevGoogle === undefined) delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    else process.env.GOOGLE_GENERATIVE_AI_API_KEY = prevGoogle;
  });

  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_BASE_URL;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;

  const initial = providerStatus(repos.settings);
  assert.equal(initial.openaiApiKeySource, 'none');
  assert.equal(initial.openaiBaseUrlSource, 'none');
  assert.equal(initial.anthropicApiKeySource, 'none');
  assert.equal(initial.googleApiKeySource, 'none');

  process.env.OPENAI_API_KEY = 'env-openai-key';
  process.env.OPENAI_BASE_URL = 'https://env.example/v1';
  repos.settings.setMany({
    openaiApiKey: 'local-openai-key',
    anthropicApiKey: 'local-anthropic-key',
  });

  const withOverrides = providerStatus(repos.settings);
  assert.equal(withOverrides.openaiApiKeySource, 'local');
  assert.equal(withOverrides.openaiBaseUrlSource, 'env');
  assert.equal(withOverrides.anthropicApiKeySource, 'local');
  assert.equal(withOverrides.googleApiKeySource, 'none');

  repos.settings.setMany({ openaiApiKey: '' });
  const afterClear = providerStatus(repos.settings);
  assert.equal(afterClear.openaiApiKeySource, 'env');
  assert.equal(afterClear.hasOpenaiApiKey, true);
});

test('GET /api/agents/personal/test validates params, reports missing keys, and returns live or error states', async (t) => {
  const { repos, app } = createTestHarness(t);
  const prevOpenai = process.env.OPENAI_API_KEY;
  const prevFetch = globalThis.fetch;

  t.after(() => {
    if (prevOpenai === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenai;
    globalThis.fetch = prevFetch;
  });

  delete process.env.OPENAI_API_KEY;

  const badProviderRes = await app.request('/api/agents/personal/test?provider=unknown');
  assert.equal(badProviderRes.status, 400);

  const badUrlRes = await app.request('/api/agents/personal/test?provider=openai&baseUrl=ftp://bad.local');
  assert.equal(badUrlRes.status, 400);

  const missingKeyRes = await app.request('/api/agents/personal/test?provider=openai');
  assert.equal(missingKeyRes.status, 200);
  const missingBody = (await missingKeyRes.json()) as {
    ok: boolean;
    source: string;
    models: unknown[];
    error?: string;
  };
  assert.equal(missingBody.ok, false);
  assert.equal(missingBody.source, 'preset');
  assert.ok(missingBody.models.length > 0);
  assert.match(missingBody.error ?? '', /API Key/);

  repos.settings.setMany({
    openaiApiKey: 'sk-test-live',
    openaiBaseUrl: 'https://mock-openai.local/v1',
  });

  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        data: [{ id: 'gpt-4.1-mini' }, { id: 'gpt-5' }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as typeof fetch;

  const liveRes = await app.request('/api/agents/personal/test?provider=openai');
  assert.equal(liveRes.status, 200);
  const liveBody = (await liveRes.json()) as {
    ok: boolean;
    source: string;
    latencyMs: number;
    models: Array<{ id: string }>;
  };
  assert.equal(liveBody.ok, true);
  assert.equal(liveBody.source, 'live');
  assert.equal(typeof liveBody.latencyMs, 'number');
  assert.deepEqual(
    liveBody.models.map((m) => m.id),
    ['gpt-4.1-mini', 'gpt-5'],
  );

  globalThis.fetch = (async () => new Response('unauthorized', { status: 401 })) as typeof fetch;
  const authErrRes = await app.request('/api/agents/personal/test?provider=openai');
  assert.equal(authErrRes.status, 200);
  const authErrBody = (await authErrRes.json()) as { ok: boolean; error?: string };
  assert.equal(authErrBody.ok, false);
  assert.match(authErrBody.error ?? '', /401/);
});

test('GET /api/agents/agy/models and /api/agents/codex/capabilities handle unregistered fallback and query forwarding', async (t) => {
  const { repos, app: fallbackApp } = createTestHarness(t);

  const agyMissing = await fallbackApp.request('/api/agents/agy/models');
  assert.equal(agyMissing.status, 200);
  assert.deepEqual(await agyMissing.json(), {
    available: false,
    models: [],
    commands: [],
    error: 'AGY adapter not registered',
  });

  const codexMissing = await fallbackApp.request('/api/agents/codex/capabilities');
  assert.equal(codexMissing.status, 200);
  assert.deepEqual(await codexMissing.json(), {
    available: false,
    models: [],
    commands: [],
    error: 'Codex adapter not registered',
  });

  const calls: Array<{ cwd?: string; refresh?: boolean }> = [];
  const mockCodex = {
    async updateConfig() { return undefined; },
    async getCapabilities(options: { cwd?: string; refresh?: boolean } = {}) {
      calls.push(options);
      return {
        available: true,
        model: 'gpt-6.3-astra',
        models: [],
        reasoningEffort: 'high',
        commands: [
          { name: 'review', description: 'Code review', category: 'builtin' as const, trigger: '/' as const },
        ],
      };
    },
  };
  const wiredApp = new Hono().route(
    '/api/agents',
    createAgentRoutes(new AdapterRegistry(), undefined, repos.settings, undefined, undefined, mockCodex),
  );
  const res = await wiredApp.request('/api/agents/codex/capabilities?cwd=%2Ftmp%2Frepo&refresh=1');
  assert.equal(res.status, 200);
  const body = (await res.json()) as { available: boolean; model?: string; commands: Array<{ name: string }> };
  assert.equal(body.available, true);
  assert.equal(body.model, 'gpt-6.3-astra');
  assert.equal(body.commands[0]?.name, 'review');
  assert.deepEqual(calls, [{ cwd: '/tmp/repo', refresh: true }]);
});

test('GET /api/agents/agy/usage handles unregistered fallback, no-store header, and refresh/force forwarding', async (t) => {
  const { repos, app: fallbackApp } = createTestHarness(t);

  const missingRes = await fallbackApp.request('/api/agents/agy/usage');
  assert.equal(missingRes.status, 200);
  assert.equal(missingRes.headers.get('cache-control'), 'no-store');
  const missingBody = (await missingRes.json()) as {
    available: boolean;
    groups: unknown[];
    error?: string;
  };
  assert.equal(missingBody.available, false);
  assert.deepEqual(missingBody.groups, []);
  assert.equal(missingBody.error, 'AGY adapter not registered');

  const usageCalls: Array<{ refresh?: boolean }> = [];
  const mockAgy = {
    async getCapabilities() {
      return { available: true, models: [], commands: [] };
    },
    async updateConfig() {
      return { available: true, models: [], commands: [] };
    },
    async getUsage(options: { refresh?: boolean } = {}) {
      usageCalls.push(options);
      return {
        available: true,
        fetchedAt: 1_700_000_000_000,
        groups: [
          {
            name: 'Gemini Models',
            models: ['Gemini Neon'],
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly' as const,
                remainingFraction: 0.5,
                remainingPercent: 50,
              },
            ],
          },
        ],
      };
    },
  };

  const wiredApp = new Hono().route(
    '/api/agents',
    createAgentRoutes(new AdapterRegistry(), mockAgy, repos.settings),
  );

  const defaultRes = await wiredApp.request('/api/agents/agy/usage');
  assert.equal(defaultRes.status, 200);
  assert.equal(defaultRes.headers.get('cache-control'), 'no-store');
  const defaultBody = (await defaultRes.json()) as { available: boolean; groups: Array<{ name: string }> };
  assert.equal(defaultBody.available, true);
  assert.equal(defaultBody.groups[0]?.name, 'Gemini Models');

  await wiredApp.request('/api/agents/agy/usage?refresh=1');
  await wiredApp.request('/api/agents/agy/usage?force=1');
  assert.deepEqual(usageCalls, [{ refresh: false }, { refresh: true }, { refresh: true }]);
});
