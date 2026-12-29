import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Hono } from 'hono';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createSettingsRoutes } from '../routes/settings.js';
import { SETTING_KEY_UI_STASHED_DRAFTS } from './ui-preferences.js';

function createTestApp(t: TestContext) {
  const db = initDatabase({
    dataDir: '.',
    dbPath: ':memory:',
    artifactsDir: '.',
    host: '127.0.0.1',
    port: 4321,
    webPort: 5173,
    defaultProvider: 'openai',
    defaultModel: 'test',
  });
  t.after(() => db.close());
  const repos = createRepositories(db);
  const app = new Hono();
  app.route('/api/settings', createSettingsRoutes(repos.settings));
  return { app, repos };
}

test('GET/PATCH /api/settings/ui-preferences round-trips all 6 fields and merges maps', async (t) => {
  const { app, repos } = createTestApp(t);

  // Empty DB returns {}
  const emptyRes = await app.request('/api/settings/ui-preferences');
  assert.equal(emptyRes.status, 200);
  assert.deepEqual(await emptyRes.json(), {});

  const petsPayload = {
    enabled: true,
    paused: false,
    size: 'lg',
    showBubbles: true,
    reactToSession: true,
    followCursor: false,
    showVortexOrb: true,
    activePets: [{ id: 'pet-1', speciesId: 'custom-1', name: '小橘' }],
    customTemplates: [
      {
        id: 'custom-1',
        name: '小橘',
        tagline: '测试自定义宠物',
        imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        createdAt: 1700000000000,
      },
    ],
  };

  // Full initial PATCH
  const patch1 = await app.request('/api/settings/ui-preferences', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5173' },
    body: JSON.stringify({
      colorScheme: 'dark',
      soundEnabled: false,
      pets: petsPayload,
      collapsedWorkspaces: { '/repo/a': false, '/repo/b': true },
      agentBySession: { 'room-1': 'codex', 'room-2': 'agy' },
      stashedDrafts: { 'room-1': '暂存草稿一', 'room-2': '暂存草稿二' },
    }),
  });
  assert.equal(patch1.status, 200);
  assert.deepEqual(await patch1.json(), {
    colorScheme: 'dark',
    soundEnabled: false,
    pets: petsPayload,
    collapsedWorkspaces: { '/repo/a': false, '/repo/b': true },
    agentBySession: { 'room-1': 'codex', 'room-2': 'agy' },
    stashedDrafts: { 'room-1': '暂存草稿一', 'room-2': '暂存草稿二' },
  });

  // Partial map merge & deletions (null / empty string for draft)
  const patch2 = await app.request('/api/settings/ui-preferences', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5173' },
    body: JSON.stringify({
      collapsedWorkspaces: { '/repo/b': null, '/repo/c': false },
      agentBySession: { 'room-1': null, 'room-3': 'personal' },
      stashedDrafts: { 'room-1': null, 'room-2': '' },
    }),
  });
  assert.equal(patch2.status, 200);
  const afterMerge = await patch2.json();
  assert.deepEqual(afterMerge, {
    colorScheme: 'dark',
    soundEnabled: false,
    pets: petsPayload,
    collapsedWorkspaces: { '/repo/a': false, '/repo/c': false },
    agentBySession: { 'room-2': 'agy', 'room-3': 'personal' },
    stashedDrafts: {},
  });

  // Cleared stashedDrafts persists as '{}' so clients won't re-seed stale local drafts
  assert.equal(repos.settings.get(SETTING_KEY_UI_STASHED_DRAFTS), '{}');

  const getRes = await app.request('/api/settings/ui-preferences');
  assert.equal(getRes.status, 200);
  assert.deepEqual(await getRes.json(), afterMerge);
});

test('PATCH /api/settings/ui-preferences validates payloads and enforces origin guards', async (t) => {
  const { app } = createTestApp(t);

  // Cross-site and untrusted origin rejected
  const crossSite = await app.request('/api/settings/ui-preferences', {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://127.0.0.1:5173',
      'Sec-Fetch-Site': 'cross-site',
    },
    body: JSON.stringify({ colorScheme: 'dark' }),
  });
  assert.equal(crossSite.status, 403);
  assert.equal(((await crossSite.json()) as { code: string }).code, 'FORBIDDEN_ORIGIN');

  const untrusted = await app.request('/api/settings/ui-preferences', {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example.com',
    },
    body: JSON.stringify({ colorScheme: 'dark' }),
  });
  assert.equal(untrusted.status, 403);

  // Invalid payloads rejected with 400
  for (const invalidBody of [
    { colorScheme: 'neon' },
    { unknownField: true },
    {
      pets: {
        enabled: true,
        paused: false,
        size: 'md',
        showBubbles: true,
        reactToSession: true,
        followCursor: true,
        showVortexOrb: true,
        activePets: [],
        customTemplates: [
          {
            id: 'bad',
            name: 'bad',
            tagline: 'bad',
            imageDataUrl: 'https://evil.example.com/pic.png',
            createdAt: 1,
          },
        ],
      },
    },
  ]) {
    const res = await app.request('/api/settings/ui-preferences', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5173' },
      body: JSON.stringify(invalidBody),
    });
    assert.equal(res.status, 400);
  }
});
