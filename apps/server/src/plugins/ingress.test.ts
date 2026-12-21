import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createPluginRoutes } from '../routes/plugins.js';
import { HeadlessAgentService } from './headless-agent.js';
import { PluginIngressServer, SETTING_KEY_PLUGIN_INGRESS } from './ingress.js';
import { PluginRuntimeManager } from './runtime-manager.js';
import { PluginService } from './service.js';

async function allocateFreePort(host = '127.0.0.1'): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, host, () => {
      const addr = probe.address();
      if (!addr || typeof addr === 'string') {
        probe.close();
        reject(new Error('Failed to allocate ephemeral port'));
        return;
      }
      const { port } = addr;
      probe.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function createEchoPluginDir(t: TestContext, pluginId = 'echo-ingress'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-ingress-plugin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify(
      {
        apiVersion: 1,
        id: pluginId,
        name: 'Echo Ingress Test Plugin',
        version: '0.1.0',
        runtime: {
          entry: 'index.mjs',
          scope: 'global',
          capabilities: ['ws', 'http'],
          configSchema: [],
        },
      },
      null,
      2,
    ),
  );

  fs.writeFileSync(
    path.join(dir, 'index.mjs'),
    `
export default {
  setup(ctx) {
    ctx.ws.registerPath('/', (socket) => {
      socket.on('message', (data) => {
        socket.send('echo:' + String(data));
      });
    });
    ctx.http.route((app) => {
      app.get('/ping', (c) => c.json({ ok: true, from: 'plugin' }));
      app.post('/webhook', async (c) => {
        const body = await c.req.json();
        return c.json({ received: body });
      });
    });
  },
};
`,
  );

  return dir;
}

function createHarness(
  t: TestContext,
  opts?: {
    mainHost?: string;
    mainPort?: number;
    envHost?: string;
    envPort?: number;
  },
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-ingress-test-'));
  const dataDir = path.join(dir, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const db = initDatabase({
    dataDir,
    artifactsDir,
    dbPath: ':memory:',
    host: opts?.mainHost ?? '127.0.0.1',
    port: opts?.mainPort ?? 4321,
    defaultModel: 'mock-model',
    defaultProvider: 'openai',
  });
  t.after(() => db.close());

  const repos = createRepositories(db);
  const headlessAgent = new HeadlessAgentService({
    personas: repos.personas,
    settings: repos.settings,
    memories: repos.memories,
    skills: repos.skills,
    plugins: repos.plugins,
    dataDir,
    resolveModel: () => new MockLanguageModelV4(),
  });
  const runtimeManager = new PluginRuntimeManager({
    plugins: repos.plugins,
    headlessAgent,
  });
  t.after(async () => {
    await runtimeManager.stopAll();
  });

  const ingress = new PluginIngressServer({
    settings: repos.settings,
    runtimeManager,
    mainHost: opts?.mainHost ?? '127.0.0.1',
    mainPort: opts?.mainPort ?? 4321,
    envHost: opts?.envHost,
    envPort: opts?.envPort,
    onLog: () => {},
  });
  t.after(async () => {
    await ingress.stop();
  });

  const pluginService = new PluginService({
    plugins: repos.plugins,
    skills: repos.skills,
    runtimeManager,
    dataDir,
  });

  return { repos, runtimeManager, ingress, pluginService };
}

function attemptWsUpgrade(url: string): Promise<{ opened: boolean; statusCode?: number; error?: string }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    let settled = false;
    const done = (result: { opened: boolean; statusCode?: number; error?: string }) => {
      if (settled) return;
      settled = true;
      try {
        ws.terminate();
      } catch {
        // Ignore cleanup errors
      }
      resolve(result);
    };
    ws.once('open', () => done({ opened: true }));
    ws.once('unexpected-response', (_req, res) => {
      done({ opened: false, statusCode: res.statusCode });
    });
    ws.once('error', (err) => {
      done({ opened: false, error: err.message });
    });
  });
}

test('PluginIngressServer only exposes plugin WS and /ext HTTP routes and closes sockets on disable', async (t) => {
  const { ingress, pluginService } = createHarness(t);
  const pluginDir = createEchoPluginDir(t);
  const port = await allocateFreePort('127.0.0.1');

  const preview = pluginService.preview({ sourceDir: pluginDir });
  await pluginService.installOrUpdate({ sourceDir: pluginDir, expectedDigest: preview.digest });
  await pluginService.configureRuntime('echo-ingress', { enabled: true, config: {} });

  const status = await ingress.configure({ enabled: true, host: '127.0.0.1', port });
  assert.equal(status.running, true);
  assert.equal(status.enabled, true);
  assert.equal(status.source, 'local');
  assert.equal(status.listeningPort, port);

  // Plugin HTTP GET and POST webhook routes work on ingress port
  const pingRes = await fetch(`http://127.0.0.1:${port}/api/plugins/echo-ingress/ext/ping`);
  assert.equal(pingRes.status, 200);
  assert.deepEqual(await pingRes.json(), { ok: true, from: 'plugin' });

  const postRes = await fetch(`http://127.0.0.1:${port}/api/plugins/echo-ingress/ext/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event: 'message', id: 42 }),
  });
  assert.equal(postRes.status, 200);
  assert.deepEqual(await postRes.json(), { received: { event: 'message', id: 42 } });

  // Strict allowlist: every non-plugin endpoint returns 404
  const blockedPaths = [
    '/',
    '/api/health',
    '/api/plugins',
    '/api/plugins/ingress',
    '/api/rooms',
    '/api/settings',
    '/api/fs',
    '/api/workbench',
    '/s/test',
  ];
  for (const blockedPath of blockedPaths) {
    const res = await fetch(`http://127.0.0.1:${port}${blockedPath}`);
    assert.equal(res.status, 404, `Expected 404 for ${blockedPath}, got ${res.status}`);
  }

  // Non-plugin WS upgrades are rejected with 404
  for (const wsPath of ['/ws/terminal', '/ws/other', '/']) {
    const result = await attemptWsUpgrade(`ws://127.0.0.1:${port}${wsPath}`);
    assert.equal(result.opened, false, `Expected WS upgrade rejection on ${wsPath}`);
    assert.equal(result.statusCode, 404, `Expected HTTP 404 on ${wsPath}`);
  }

  // Plugin WS upgrade succeeds and echoes messages
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/plugins/echo-ingress`);
  const closed = new Promise<void>((resolve) => {
    ws.once('close', () => resolve());
  });
  const reply = await new Promise<string>((resolve, reject) => {
    ws.once('open', () => ws.send('hello-qq'));
    ws.once('message', (data) => resolve(String(data)));
    ws.once('error', reject);
  });
  assert.equal(reply, 'echo:hello-qq');

  // The echo plugin has no error listener. A protocol error must only close that peer.
  const badPeer = new WebSocket(`ws://127.0.0.1:${port}/ws/plugins/echo-ingress`);
  const closeCode = await new Promise<number>((resolve, reject) => {
    badPeer.once('error', reject);
    badPeer.once('close', resolve);
    badPeer.once('open', () => badPeer.send('unmasked', { mask: false }));
  });
  assert.equal(closeCode, 1002);
  assert.equal(ws.readyState, WebSocket.OPEN);

  // Disabling immediately closes active WS connections and stops listening
  const stopped = await ingress.configure({ enabled: false });
  assert.equal(stopped.running, false);
  assert.equal(stopped.enabled, false);
  await closed;

  await assert.rejects(() => fetch(`http://127.0.0.1:${port}/api/plugins/echo-ingress/ext/ping`));
});

test('plugin ingress routes enforce loopback guard, conflict check, persistence, rollback, and env fallback', async (t) => {
  const mainPort = await allocateFreePort('127.0.0.1');
  const portA = await allocateFreePort('127.0.0.1');
  const portB = await allocateFreePort('127.0.0.1');
  const envPort = await allocateFreePort('127.0.0.1');

  const { repos, runtimeManager, ingress, pluginService } = createHarness(t, {
    mainHost: '127.0.0.1',
    mainPort,
    envHost: '127.0.0.1',
    envPort,
  });

  // 1) Env fallback starts when no local DB setting exists
  const envStatus = ingress.getStatus();
  assert.equal(envStatus.source, 'env');
  assert.equal(envStatus.enabled, true);
  assert.equal(envStatus.port, envPort);
  const startedFromEnv = await ingress.startIfEnabled();
  assert.equal(startedFromEnv.running, true);
  assert.equal(startedFromEnv.listeningPort, envPort);

  // 2) Loopback guard on PUT /api/plugins/ingress while GET remains readable
  const nonLoopbackApp = new Hono();
  nonLoopbackApp.route(
    '/api/plugins',
    createPluginRoutes(pluginService, {
      allowLocalFilesystem: false,
      runtimeManager,
      pluginIngress: ingress,
    }),
  );
  const nonLoopbackGet = await nonLoopbackApp.request('/api/plugins/ingress');
  assert.equal(nonLoopbackGet.status, 200);
  const nonLoopbackPut = await nonLoopbackApp.request('/api/plugins/ingress', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(nonLoopbackPut.status, 403);

  // 3) Loopback routes: main-server port conflict returns 400 and does not overwrite DB
  const loopbackApp = new Hono();
  loopbackApp.route(
    '/api/plugins',
    createPluginRoutes(pluginService, {
      allowLocalFilesystem: true,
      runtimeManager,
      pluginIngress: ingress,
    }),
  );
  const conflictRes = await loopbackApp.request('/api/plugins/ingress', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, host: '0.0.0.0', port: mainPort }),
  });
  assert.equal(conflictRes.status, 400);
  assert.equal(repos.settings.get(SETTING_KEY_PLUGIN_INGRESS), undefined);

  // 4) Enabling via route persists to settings with source='local'
  const enableRes = await loopbackApp.request('/api/plugins/ingress', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, host: '127.0.0.1', port: portA }),
  });
  assert.equal(enableRes.status, 200);
  const enableBody = (await enableRes.json()) as { ingress: { running: boolean; source: string; listeningPort?: number } };
  assert.equal(enableBody.ingress.running, true);
  assert.equal(enableBody.ingress.source, 'local');
  assert.equal(enableBody.ingress.listeningPort, portA);

  // 5) Rollback when target portB is already occupied: returns 409 and keeps portA alive & persisted
  const blocker = http.createServer((_req, res) => res.end('busy'));
  await new Promise<void>((resolve) => blocker.listen(portB, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  });

  const busyRes = await loopbackApp.request('/api/plugins/ingress', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, host: '127.0.0.1', port: portB }),
  });
  assert.equal(busyRes.status, 409);

  const afterRollback = ingress.getStatus();
  assert.equal(afterRollback.running, true);
  assert.equal(afterRollback.listeningPort, portA);
  const persisted = JSON.parse(repos.settings.get(SETTING_KEY_PLUGIN_INGRESS)!) as { port: number; enabled: boolean };
  assert.equal(persisted.enabled, true);
  assert.equal(persisted.port, portA);

  // Confirm portA is actually still answering HTTP (404 from isolated ingress app)
  const stillAlive = await fetch(`http://127.0.0.1:${portA}/api/health`);
  assert.equal(stillAlive.status, 404);

  // 6) A fresh PluginIngressServer instance restores persisted config on startIfEnabled()
  await ingress.stop();
  const restored = new PluginIngressServer({
    settings: repos.settings,
    runtimeManager,
    mainHost: '127.0.0.1',
    mainPort,
    onLog: () => {},
  });
  t.after(async () => {
    await restored.stop();
  });
  const restoredStatus = await restored.startIfEnabled();
  assert.equal(restoredStatus.running, true);
  assert.equal(restoredStatus.source, 'local');
  assert.equal(restoredStatus.listeningPort, portA);
});
