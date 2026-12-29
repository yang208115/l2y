import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import type { ToolSet } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import { setTrustedOriginsProvider } from '../core/trusted-origins.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createPluginRoutes } from '../routes/plugins.js';
import { HeadlessAgentService } from './headless-agent.js';
import { PluginIngressServer } from './ingress.js';
import { loadLocalPluginDirectory, PluginValidationError } from './loader.js';
import { PluginRuntimeManager } from './runtime-manager.js';
import { PluginService } from './service.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const ONEBOT_PLUGIN_DIR = path.join(REPO_ROOT, 'examples/plugins/onebot-v11');

async function allocateFreePort(host = '127.0.0.1'): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, host, () => {
      const addr = probe.address();
      if (!addr || typeof addr === 'string') {
        probe.close();
        reject(new Error('Failed to allocate free port'));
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

function copyDirRecursive(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

function createHarness(
  t: TestContext,
  opts?: {
    onTurn?: (args: { tools: ToolSet; userText: string; idx: number }) => Promise<string> | string;
  },
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-console-ui-test-'));
  const dataDir = path.join(dir, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const db = initDatabase({
    dataDir,
    artifactsDir,
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 0,
    defaultModel: 'mock-model',
    defaultProvider: 'openai',
  });
  t.after(() => db.close());

  const repos = createRepositories(db);
  let turnIdx = 0;

  const headlessAgent = new HeadlessAgentService({
    personas: repos.personas,
    settings: repos.settings,
    memories: repos.memories,
    skills: repos.skills,
    plugins: repos.plugins,
    dataDir,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (streamOpts) => {
      const idx = turnIdx++;
      const tools = (streamOpts.tools ?? {}) as ToolSet;
      const lastUser = [...(streamOpts.messages ?? [])].reverse().find((m) => m.role === 'user');
      const userText =
        typeof lastUser?.content === 'string'
          ? lastUser.content
          : Array.isArray(lastUser?.content)
            ? lastUser.content
                .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
                .map((p) => p.text)
                .join('\n')
            : '';

      let cancelled = false;
      const fullStream = new ReadableStream<Record<string, unknown>>({
        async start(controller) {
          try {
            const reply = opts?.onTurn
              ? await opts.onTurn({ tools, userText, idx })
              : `回复：${userText}`;
            if (cancelled) return;
            controller.enqueue({ type: 'tool-call', toolCallId: `tc-${idx}`, toolName: 'qq_poke', input: {} });
            controller.enqueue({
              type: 'tool-result',
              toolCallId: `tc-${idx}`,
              toolName: 'qq_poke',
              output: 'ok',
            });
            controller.enqueue({ type: 'text-delta', text: reply });
            controller.enqueue({
              type: 'finish-step',
              finishReason: 'stop',
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            });
            await streamOpts.onStepEnd?.({
              finishReason: 'stop',
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              response: { messages: [{ role: 'assistant', content: reply }] },
            } as unknown as Parameters<NonNullable<typeof streamOpts.onStepEnd>>[0]);
            controller.enqueue({ type: 'finish', finishReason: 'stop' });
            controller.close();
          } catch (err) {
            controller.error(err);
          }
        },
        cancel() {
          cancelled = true;
        },
      });
      return { fullStream } as unknown as ReturnType<
        NonNullable<ConstructorParameters<typeof HeadlessAgentService>[0]['streamText']>
      >;
    },
  });

  const runtimeManager = new PluginRuntimeManager({
    plugins: repos.plugins,
    headlessAgent,
  });
  t.after(async () => {
    await runtimeManager.stopAll();
  });

  const pluginService = new PluginService({
    plugins: repos.plugins,
    skills: repos.skills,
    runtimeManager,
    dataDir,
  });

  const ingress = new PluginIngressServer({
    settings: repos.settings,
    runtimeManager,
    mainHost: '127.0.0.1',
    mainPort: 4321,
    onLog: () => {},
  });
  t.after(async () => {
    await ingress.stop();
  });

  return { repos, runtimeManager, pluginService, ingress };
}

test('plugin UI manifest validates HTML entry, hashes UI assets, and rejects unsafe paths', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-ui-digest-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const pluginCopy = path.join(tmpDir, 'onebot-copy');
  copyDirRecursive(ONEBOT_PLUGIN_DIR, pluginCopy);

  const base = loadLocalPluginDirectory(pluginCopy);
  assert.equal(base.manifest.version, '0.3.0');
  assert.equal(base.runtime?.ui?.entry, 'ui/index.html');
  assert.ok(base.permissions.some((p) => p.includes('WebUI')));

  // Modifying index.html, console.css, or console.js changes the digest
  for (const rel of ['ui/index.html', 'ui/console.css', 'ui/console.js']) {
    const target = path.join(pluginCopy, rel);
    const orig = fs.readFileSync(target, 'utf8');
    fs.writeFileSync(target, `${orig}\n<!-- tweak ${rel} -->`);
    const next = loadLocalPluginDirectory(pluginCopy);
    assert.notEqual(next.digest, base.digest, `Expected digest change when ${rel} changes`);
    fs.writeFileSync(target, orig);
  }

  // Non-HTML UI entry is rejected
  const manifestPath = path.join(pluginCopy, 'plugin.json');
  const origManifest = fs.readFileSync(manifestPath, 'utf8');
  const badManifest = JSON.parse(origManifest);
  badManifest.runtime.ui.entry = 'ui/console.js';
  fs.writeFileSync(manifestPath, JSON.stringify(badManifest, null, 2));
  assert.throws(
    () => loadLocalPluginDirectory(pluginCopy),
    (err: unknown) => err instanceof PluginValidationError && err.status === 400,
  );
  fs.writeFileSync(manifestPath, origManifest);

  // Escaping symlink inside ui/ is rejected
  const outsideFile = path.join(tmpDir, 'secret.js');
  fs.writeFileSync(outsideFile, 'export const secret = 1;');
  fs.symlinkSync(outsideFile, path.join(pluginCopy, 'ui/evil.js'));
  assert.throws(
    () => loadLocalPluginDirectory(pluginCopy),
    (err: unknown) => err instanceof PluginValidationError && err.status === 400,
  );
});

test('UI static routes enforce CSP/traversal/loopback guards and ingress isolates console APIs', async (t) => {
  const { pluginService, runtimeManager, ingress } = createHarness(t);
  const preview = pluginService.preview({ sourceDir: ONEBOT_PLUGIN_DIR });
  await pluginService.installOrUpdate({ sourceDir: ONEBOT_PLUGIN_DIR, expectedDigest: preview.digest });
  await pluginService.configureRuntime('onebot-v11', {
    enabled: true,
    config: { mode: 'reverse_ws', accessToken: 'tok-123' },
  });

  const loopbackApp = new Hono();
  loopbackApp.route(
    '/api/plugins',
    createPluginRoutes(pluginService, {
      allowLocalFilesystem: true,
      runtimeManager,
      pluginIngress: ingress,
    }),
  );

  // Redirect /ui -> /ui/index.html
  const redirectRes = await loopbackApp.request('/api/plugins/onebot-v11/ui?theme=dark');
  assert.equal(redirectRes.status, 302);
  assert.equal(redirectRes.headers.get('location'), '/api/plugins/onebot-v11/ui/index.html?theme=dark');

  // Strict security headers on UI assets
  for (const [asset, expectedType] of [
    ['index.html', 'text/html'],
    ['console.css', 'text/css'],
    ['console.js', 'text/javascript'],
  ] as const) {
    const res = await loopbackApp.request(`/api/plugins/onebot-v11/ui/${asset}`);
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes(expectedType));
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    const csp = res.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("connect-src 'none'"));
    assert.ok(csp.includes("frame-ancestors 'self'"));
    assert.ok(!csp.includes('http://100.64.0.2:5173'));
  }

  // Dynamic trusted origins are included in plugin UI CSP directives
  setTrustedOriginsProvider(() => new Set(['http://100.64.0.2:5173']));
  try {
    const trustedUiRes = await loopbackApp.request('/api/plugins/onebot-v11/ui/index.html');
    assert.equal(trustedUiRes.status, 200);
    const csp = trustedUiRes.headers.get('content-security-policy') || '';
    for (const directive of ['script-src', 'style-src', 'img-src', 'font-src']) {
      const part = csp.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${directive} `));
      assert.ok(part?.includes('http://100.64.0.2:5173'), `Expected ${directive} to allow trusted origin`);
    }
    assert.ok(csp.includes("connect-src 'none'"));
    assert.ok(csp.includes("frame-ancestors 'self'"));
  } finally {
    setTrustedOriginsProvider(null);
  }
  const restoredUiRes = await loopbackApp.request('/api/plugins/onebot-v11/ui/index.html');
  assert.ok(!(restoredUiRes.headers.get('content-security-policy') || '').includes('http://100.64.0.2:5173'));

  // Traversal attempts rejected
  for (const badPath of [
    '/api/plugins/onebot-v11/ui/../index.mjs',
    '/api/plugins/onebot-v11/ui/../plugin.json',
    '/api/plugins/onebot-v11/ui/%2e%2e/index.mjs',
  ]) {
    const res = await loopbackApp.request(badPath);
    assert.ok(res.status === 404 || res.status === 400, `Expected 400/404 for ${badPath}, got ${res.status}`);
  }

  // Non-loopback host rejects /ui, /console-api, and /runtime/sessions with 403
  const nonLoopbackApp = new Hono();
  nonLoopbackApp.route(
    '/api/plugins',
    createPluginRoutes(pluginService, {
      allowLocalFilesystem: false,
      runtimeManager,
      pluginIngress: ingress,
    }),
  );
  for (const guarded of [
    '/api/plugins/onebot-v11/ui/index.html',
    '/api/plugins/onebot-v11/console-api/overview',
    '/api/plugins/onebot-v11/runtime/sessions',
  ]) {
    const res = await nonLoopbackApp.request(guarded);
    assert.equal(res.status, 403, `Expected 403 for ${guarded}, got ${res.status}`);
  }

  // PluginIngressServer exposes /ext/status ONLY; console-api, ui, and sessions are all 404
  const ingressPort = await allocateFreePort('127.0.0.1');
  await ingress.configure({ enabled: true, host: '127.0.0.1', port: ingressPort });

  const statusRes = await fetch(`http://127.0.0.1:${ingressPort}/api/plugins/onebot-v11/ext/status`);
  assert.equal(statusRes.status, 200);

  for (const blocked of [
    { method: 'GET', path: '/api/plugins/onebot-v11/console-api/overview' },
    { method: 'POST', path: '/api/plugins/onebot-v11/console-api/send' },
    { method: 'GET', path: '/api/plugins/onebot-v11/ui/index.html' },
    { method: 'GET', path: '/api/plugins/onebot-v11/runtime/sessions' },
  ]) {
    const res = await fetch(`http://127.0.0.1:${ingressPort}${blocked.path}`, {
      method: blocked.method,
    });
    assert.equal(res.status, 404, `Expected 404 on ingress for ${blocked.method} ${blocked.path}, got ${res.status}`);
  }
});

test('OneBot v11 console API end-to-end: overview, targets, sessions, activity, pause, send, clear', async (t) => {
  const receivedCalls: Array<{ action: string; params: Record<string, unknown> }> = [];
  let turnCount = 0;

  const { pluginService, runtimeManager } = createHarness(t, {
    onTurn: ({ userText }) => {
      turnCount += 1;
      return `已收到喵：${userText}`;
    },
  });

  const preview = pluginService.preview({ sourceDir: ONEBOT_PLUGIN_DIR });
  await pluginService.installOrUpdate({ sourceDir: ONEBOT_PLUGIN_DIR, expectedDigest: preview.digest });
  await pluginService.configureRuntime('onebot-v11', {
    enabled: true,
    config: {
      mode: 'reverse_ws',
      accessToken: 'console-secret',
      passiveGroupContext: true,
      processingFeedback: false,
      triggerMode: 'at_or_private',
    },
  });

  const mainApp = new Hono();
  mainApp.route(
    '/api/plugins',
    createPluginRoutes(pluginService, {
      allowLocalFilesystem: true,
      runtimeManager,
    }),
  );

  const server = serve({ fetch: mainApp.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const mainPort = (server.address() as net.AddressInfo).port;
  server.on('upgrade', (req, socket, head) => {
    if (!runtimeManager.handleUpgrade(req, socket, head)) socket.destroy();
  });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // Connect simulated OneBot v11 client
  const ws = new WebSocket(`ws://127.0.0.1:${mainPort}/ws/plugins/onebot-v11`, {
    headers: { Authorization: 'Bearer console-secret' },
  });
  t.after(() => ws.terminate());

  ws.on('message', (raw) => {
    const req = JSON.parse(String(raw)) as { action: string; params?: Record<string, unknown>; echo?: string };
    receivedCalls.push({ action: req.action, params: req.params ?? {} });
    let data: unknown = {};
    if (req.action === 'get_login_info') data = { user_id: 10086, nickname: '嘻阳测试号' };
    else if (req.action === 'get_version_info') data = { app_name: 'MockOneBot', app_version: '1.0.0' };
    else if (req.action === 'get_group_list') data = [{ group_id: 777888, group_name: '测试喵群', member_count: 12 }];
    else if (req.action === 'get_friend_list') data = [{ user_id: 12345, nickname: '主人', remark: '主人大人' }];
    else if (req.action === 'send_group_msg' || req.action === 'send_private_msg') data = { message_id: 999 };
    ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: req.echo }));
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  // Wait for handshake to finish
  const waitUntil = async (fn: () => Promise<boolean> | boolean, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await fn()) return;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error('Condition timed out');
  };

  await waitUntil(async () => {
    const res = await fetch(`http://127.0.0.1:${mainPort}/api/plugins/onebot-v11/console-api/overview`);
    const body = (await res.json()) as { connected: boolean; selfId: string | null };
    return body.connected && body.selfId === '10086';
  });

  // Overview omits secret accessToken
  const overviewRes = await fetch(`http://127.0.0.1:${mainPort}/api/plugins/onebot-v11/console-api/overview`);
  const overview = (await overviewRes.json()) as Record<string, unknown> & {
    nickname: string;
    paused: boolean;
    config: Record<string, unknown>;
  };
  assert.equal(overview.nickname, '嘻阳测试号');
  assert.equal(overview.paused, false);
  assert.equal('accessToken' in overview.config, false);

  // Targets returns mocked group & friend lists
  const targetsRes = await fetch(`http://127.0.0.1:${mainPort}/api/plugins/onebot-v11/console-api/targets?refresh=1`);
  const targets = (await targetsRes.json()) as {
    groups: Array<{ id: string; name: string }>;
    friends: Array<{ id: string; remark?: string }>;
  };
  assert.equal(targets.groups[0]?.id, '777888');
  assert.equal(targets.groups[0]?.name, '测试喵群');
  assert.equal(targets.friends[0]?.id, '12345');

  // Passive message + triggered @bot message
  ws.send(
    JSON.stringify({
      post_type: 'message',
      message_type: 'group',
      group_id: 777888,
      user_id: 12345,
      message_id: 1,
      sender: { nickname: '主人' },
      message: [{ type: 'text', data: { text: '今天天气不错' } }],
    }),
  );
  ws.send(
    JSON.stringify({
      post_type: 'message',
      message_type: 'group',
      group_id: 777888,
      user_id: 12345,
      message_id: 2,
      sender: { nickname: '主人' },
      message: [
        { type: 'at', data: { qq: '10086' } },
        { type: 'text', data: { text: ' 嗨嗨' } },
      ],
    }),
  );

  await waitUntil(() => receivedCalls.some((c) => c.action === 'send_group_msg'));
  assert.equal(turnCount, 1);

  // Sessions & messages
  const sessionsRes = await fetch(`http://127.0.0.1:${mainPort}/api/plugins/onebot-v11/console-api/sessions`);
  const sessionsBody = (await sessionsRes.json()) as {
    sessions: Array<{ sessionKey: string; label: string; messageCount: number }>;
  };
  assert.equal(sessionsBody.sessions.length, 1);
  assert.equal(sessionsBody.sessions[0]?.sessionKey, 'qq:group:777888');
  assert.equal(sessionsBody.sessions[0]?.label, '测试喵群');
  assert.ok(sessionsBody.sessions[0].messageCount >= 3);

  const detailRes = await fetch(
    `http://127.0.0.1:${mainPort}/api/plugins/onebot-v11/console-api/sessions/${encodeURIComponent('qq:group:777888')}`,
  );
  const detailBody = (await detailRes.json()) as { messages: Array<{ role: string; text: string }> };
  assert.ok(detailBody.messages.some((m) => m.text.includes('今天天气不错')));
  assert.ok(detailBody.messages.some((m) => m.role === 'assistant' && m.text.includes('已收到喵')));

  // Activity captures passive_context, message_in, tool_call, agent_reply
  const actRes = await fetch(`http://127.0.0.1:${mainPort}/api/plugins/onebot-v11/console-api/activity`);
  const actBody = (await actRes.json()) as { activity: Array<{ kind: string }> };
  const kinds = new Set(actBody.activity.map((a) => a.kind));
  assert.ok(kinds.has('passive_context'));
  assert.ok(kinds.has('message_in'));
  assert.ok(kinds.has('tool_call'));
  assert.ok(kinds.has('agent_reply'));

  // Pause prevents auto-reply on next @bot message
  const pauseRes = await fetch(`http://127.0.0.1:${mainPort}/api/plugins/onebot-v11/console-api/pause`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ paused: true }),
  });
  assert.deepEqual(await pauseRes.json(), { paused: true });

  ws.send(
    JSON.stringify({
      post_type: 'message',
      message_type: 'group',
      group_id: 777888,
      user_id: 12345,
      message_id: 3,
      sender: { nickname: '主人' },
      message: [
        { type: 'at', data: { qq: '10086' } },
        { type: 'text', data: { text: ' 暂停时应该不回' } },
      ],
    }),
  );
  await waitUntil(async () => {
    const r = await fetch(`http://127.0.0.1:${mainPort}/api/plugins/onebot-v11/console-api/activity`);
    const b = (await r.json()) as { activity: Array<{ summary: string }> };
    return b.activity.some((a) => a.summary.includes('已暂停回复'));
  });
  assert.equal(turnCount, 1);

  // Resume
  await fetch(`http://127.0.0.1:${mainPort}/api/plugins/onebot-v11/console-api/pause`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ paused: false }),
  });

  // Manual send dispatches send_group_msg and records message_out
  const callsBeforeSend = receivedCalls.filter((c) => c.action === 'send_group_msg').length;
  const sendRes = await fetch(`http://127.0.0.1:${mainPort}/api/plugins/onebot-v11/console-api/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ targetType: 'group', targetId: '777888', text: '控制台测试发送' }),
  });
  assert.equal(sendRes.status, 200);
  await waitUntil(() => receivedCalls.filter((c) => c.action === 'send_group_msg').length > callsBeforeSend);

  const actAfterSendRes = await fetch(`http://127.0.0.1:${mainPort}/api/plugins/onebot-v11/console-api/activity?kind=message`);
  const actAfterSend = (await actAfterSendRes.json()) as { activity: Array<{ kind: string; summary: string }> };
  assert.ok(actAfterSend.activity.some((a) => a.kind === 'message_out' && a.summary.includes('控制台测试发送')));

  // Clear single session
  const delRes = await fetch(
    `http://127.0.0.1:${mainPort}/api/plugins/onebot-v11/console-api/sessions/${encodeURIComponent('qq:group:777888')}`,
    { method: 'DELETE' },
  );
  assert.equal(delRes.status, 200);
  const afterDel = (await (
    await fetch(`http://127.0.0.1:${mainPort}/api/plugins/onebot-v11/console-api/sessions`)
  ).json()) as { sessions: unknown[] };
  assert.equal(afterDel.sessions.length, 0);
});
