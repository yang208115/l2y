import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { InstalledPlugin, PluginPreview } from '@l2y/shared';
import { serve } from '@hono/node-server';
import type { ToolSet } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import { WebSocket, WebSocketServer } from 'ws';
import { ZodError } from 'zod';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { ProfileMemoryService } from '../core/profile-memory.js';
import { routeCapsulesLocally } from '../core/capsule-router.js';
import { createPluginRoutes } from '../routes/plugins.js';
import { HeadlessAgentService } from './headless-agent.js';
import { loadLocalPluginDirectory } from './loader.js';
import { PluginRuntimeManager } from './runtime-manager.js';
import { PluginService } from './service.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const ONEBOT_PLUGIN_DIR = path.join(REPO_ROOT, 'examples/plugins/onebot-v11');

// Minimal valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

interface CapturedCall {
  instructions: string;
  messages: unknown[];
  toolNames: string[];
  tools: ToolSet;
}

function createRuntimeHarness(
  t: TestContext,
  opts?: {
    onTurn?: (call: CapturedCall, userText: string, idx: number) => Promise<string> | string;
  },
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-runtime-plugin-test-'));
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
  const capturedCalls: CapturedCall[] = [];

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
      const messages = (streamOpts.messages ?? []) as unknown[];
      const tools = (streamOpts.tools ?? {}) as ToolSet;
      const captured: CapturedCall = {
        instructions: String(streamOpts.instructions ?? ''),
        messages,
        toolNames: Object.keys(tools),
        tools,
      };
      capturedCalls.push(captured);

      const lastUser = [...(streamOpts.messages ?? [])].reverse().find((m) => m.role === 'user');
      const userText =
        typeof lastUser?.content === 'string'
          ? lastUser.content
          : Array.isArray(lastUser?.content)
            ? lastUser.content
                .map((p) => (p.type === 'text' ? p.text : ''))
                .join(' ')
            : '';

      return {
        fullStream: (async function* () {
          const reply = opts?.onTurn
            ? await opts.onTurn(captured, userText, idx)
            : `回复#${idx + 1}:${userText}`;
          yield { type: 'text-start' as const, id: 't1' };
          yield { type: 'text-delta' as const, id: 't1', text: reply };
          yield { type: 'text-end' as const, id: 't1' };
          yield {
            type: 'finish-step' as const,
            finishReason: 'stop' as const,
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
          await streamOpts.onStepEnd?.({
            response: { messages: [{ role: 'assistant', content: reply }] },
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          } as never);
          yield {
            type: 'finish' as const,
            finishReason: 'stop' as const,
            totalUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        })() as AsyncIterable<never>,
      };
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
    customAgents: repos.customAgents,
    mcpServers: repos.mcpServers,
    runtimeManager,
    dataDir,
  });

  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ZodError) {
      return c.json({ error: 'Validation failed', issues: err.issues }, 400);
    }
    return c.json({ error: err instanceof Error ? err.message : 'err' }, 500);
  });
  app.route(
    '/api/plugins',
    createPluginRoutes(pluginService, {
      allowLocalFilesystem: true,
      runtimeManager,
    }),
  );

  return { dir, repos, headlessAgent, runtimeManager, pluginService, app, capturedCalls };
}

function attachMockOneBotResponder(ws: WebSocket, actionLog: Array<{ action: string; params: Record<string, unknown> }>) {
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString('utf8')) as {
      action?: string;
      params?: Record<string, unknown>;
      echo?: string;
    };
    if (!frame.action) return;
    actionLog.push({ action: frame.action, params: frame.params ?? {} });

    if (!frame.echo) return;
    let data: unknown = {};
    if (frame.action === 'get_login_info') {
      data = { user_id: 10001, nickname: '嘻阳Bot' };
    } else if (frame.action === 'get_version_info') {
      data = { app_name: 'NapCat', app_version: '4.18.0', protocol_version: '11' };
    } else if (frame.action === 'get_msg') {
      data = {
        sender: { card: '引用作者' },
        message: [{ type: 'text', data: { text: '这是被引用的原话' } }],
      };
    } else if (frame.action === 'get_forward_msg') {
      data = {
        messages: [
          {
            sender: { nickname: 'Alice' },
            content: [{ type: 'text', data: { text: '转发第一条' } }],
          },
          {
            sender: { nickname: 'Bob' },
            content: [{ type: 'text', data: { text: '转发第二条' } }],
          },
        ],
      };
    } else if (frame.action === 'get_group_member_info') {
      data = { card: '测试群友', nickname: '群友' };
    } else if (frame.action === 'send_group_msg' || frame.action === 'send_private_msg') {
      data = { message_id: Math.floor(Math.random() * 100000) + 1000 };
    } else if (frame.action === 'send_group_forward_msg') {
      data = { message_id: 99999 };
    }
    ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: frame.echo }));
  });
}

async function waitForAction(
  actionLog: Array<{ action: string; params: Record<string, unknown> }>,
  predicate: (entry: { action: string; params: Record<string, unknown> }) => boolean,
  timeoutMs = 3000,
): Promise<{ action: string; params: Record<string, unknown> }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = actionLog.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for OneBot action. Seen: ${actionLog.map((a) => a.action).join(', ')}`);
}

function waitForWsOpen(ws: WebSocket, timeoutMs = 3000): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS open')), timeoutMs);
    timer.unref?.();
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitForWsClose(ws: WebSocket, timeoutMs = 3000): Promise<number> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve(1000);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for WS close')), timeoutMs);
    timer.unref?.();
    ws.once('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

test('runtime preview is zero-execution, hashes helper modules too, and rejects invalid entry extensions', (t) => {
  const h = createRuntimeHarness(t);

  const loaded = loadLocalPluginDirectory(ONEBOT_PLUGIN_DIR);
  assert.equal(loaded.manifest.id, 'onebot-v11');
  assert.equal(loaded.runtime?.entry, 'index.mjs');
  assert.ok(loaded.fileCount >= 5, 'should include plugin.json + index/transport/decoder/tools');
  assert.ok(loaded.permissions.some((p) => p.includes('可执行同进程')));

  // Side-effect plugin + helper module must NOT execute on preview and helper edit must change digest.
  const badMarker = path.join(h.dir, 'should-not-exist');
  const multiDir = path.join(h.dir, 'multi-file-plugin');
  fs.mkdirSync(multiDir, { recursive: true });
  fs.writeFileSync(
    path.join(multiDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'multi-file',
      name: 'Multi File',
      version: '0.1.0',
      runtime: { entry: 'index.mjs', capabilities: ['agent'] },
    }),
  );
  fs.writeFileSync(
    path.join(multiDir, 'index.mjs'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(badMarker)}, 'executed'); export default { setup() {} };`,
  );
  fs.writeFileSync(path.join(multiDir, 'helper.mjs'), 'export const v = 1;\n');
  const firstDigest = loadLocalPluginDirectory(multiDir).digest;
  assert.equal(fs.existsSync(badMarker), false);

  fs.writeFileSync(path.join(multiDir, 'helper.mjs'), 'export const v = 2;\n');
  const secondDigest = loadLocalPluginDirectory(multiDir).digest;
  assert.notEqual(firstDigest, secondDigest);

  // Reject non-ESM extension (.sh)
  const badExtDir = path.join(h.dir, 'bad-ext-plugin');
  fs.mkdirSync(badExtDir, { recursive: true });
  fs.writeFileSync(
    path.join(badExtDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'bad-ext',
      name: 'Bad Ext',
      version: '0.1.0',
      runtime: { entry: 'run.sh', capabilities: ['agent'] },
    }),
  );
  fs.writeFileSync(path.join(badExtDir, 'run.sh'), '#!/bin/sh\necho hi\n');
  assert.throws(() => loadLocalPluginDirectory(badExtDir), /仅支持 \.mjs \/ \.js \/ \.ts/);
});

test('runtime verifies installed files on start, restart, boot and UI requests, and recovers after a missing directory', async (t) => {
  const { dir, pluginService, runtimeManager, app } = createRuntimeHarness(t);
  const id = 'verify-files';
  const sourceDir = path.join(dir, id);
  fs.mkdirSync(path.join(sourceDir, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'plugin.json'), JSON.stringify({
    apiVersion: 1, id, name: 'Verify', version: '1.0.0',
    runtime: { entry: 'main.mjs', ui: { entry: 'ui/index.html' } },
  }));
  const entry = path.join(sourceDir, 'main.mjs');
  const original = 'export default { setup(ctx) { ctx.setRuntimeMeta({ dir: ctx.pluginDir }); } }';
  const ui = path.join(sourceDir, 'ui/index.html');
  fs.writeFileSync(entry, original);
  fs.writeFileSync(ui, '<p>original</p>');
  const preview = pluginService.preview({ sourceDir });
  await pluginService.installOrUpdate({ sourceDir, expectedDigest: preview.digest });
  const marker = path.join(dir, 'executed');
  const changed = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, "changed");\n${original}`;
  fs.writeFileSync(entry, changed);
  const rejected = await pluginService.configureRuntime(id, { enabled: true });
  assert.equal(rejected.runtimeState?.status, 'error');
  assert.equal(rejected.runtimeState?.needsReauthorization, true);
  assert.equal(fs.existsSync(marker), false);

  fs.writeFileSync(entry, original);
  const started = await runtimeManager.restart(id);
  assert.equal(started.status, 'running');
  assert.equal(started.needsReauthorization, false);
  assert.notEqual(started.meta.dir, sourceDir);
  const snapshot = String(started.meta.dir);
  fs.writeFileSync(entry, changed);
  assert.equal(fs.readFileSync(path.join(snapshot, 'main.mjs'), 'utf8'), original);
  assert.equal((await runtimeManager.restart(id)).status, 'error');
  assert.equal(fs.existsSync(snapshot), false);
  await runtimeManager.startEnabledOnBoot();
  assert.equal(runtimeManager.getRuntimeState(id)?.status, 'error');
  assert.equal(fs.existsSync(marker), false);

  fs.writeFileSync(entry, original);
  fs.writeFileSync(ui, '<p>changed</p>');
  assert.equal((await app.request(`/api/plugins/${id}/ui/index.html`)).status, 409);
  fs.writeFileSync(ui, '<p>original</p>');
  fs.renameSync(sourceDir, sourceDir + '-moved');
  const failed = await runtimeManager.restart(id);
  assert.equal(failed.status, 'error');
  assert.match(failed.lastError ?? '', /目录不存在/);
  fs.renameSync(sourceDir + '-moved', sourceDir);
  fs.unlinkSync(entry);
  assert.equal((await runtimeManager.restart(id)).status, 'error');
  fs.writeFileSync(entry, original);
  const recovered = await runtimeManager.restart(id);
  assert.equal(recovered.status, 'running');
  assert.equal(recovered.lastError, undefined);
});

test('headless prompts include global context and only the selected workspace', async (t) => {
  const { repos, headlessAgent, capturedCalls, dir } = createRuntimeHarness(t);
  for (const key of ['global', 'alpha', 'beta']) {
    const scope = key === 'global' ? 'global' : 'workspace';
    const workspacePath = key === 'global' ? undefined : path.join(dir, key);
    repos.memories.upsert({ scope, workspacePath, content: `memory-${key}` });
    repos.skills.create({ scope, workspacePath, slug: `skill-${key}`, name: key, content: key });
  }
  await headlessAgent.run('test', { prompt: 'unbound', allowedTools: [] });
  await headlessAgent.run('test', { prompt: 'bound', workspacePath: path.join(dir, 'alpha') });
  for (const kind of ['memory', 'skill']) {
    assert.ok(capturedCalls[0].instructions.includes(`${kind}-global`));
    assert.ok(!capturedCalls[0].instructions.includes(`${kind}-alpha`));
    assert.ok(!capturedCalls[0].instructions.includes(`${kind}-beta`));
    assert.ok(capturedCalls[1].instructions.includes(`${kind}-global`));
    assert.ok(capturedCalls[1].instructions.includes(`${kind}-alpha`));
    assert.ok(!capturedCalls[1].instructions.includes(`${kind}-beta`));
  }
});

test('clearing a headless session invalidates active and queued turns without erasing new messages', async (t) => {
  for (const all of [false, true]) {
    let started!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const { headlessAgent, capturedCalls } = createRuntimeHarness(t, {
      onTurn: async () => { started(); await wait; return 'old reply'; },
    });
    const run = (prompt: string) => headlessAgent.run('sample', { sessionKey: 'room', prompt });
    if (!all) headlessAgent.appendContext('sample', 'room', 'old history');
    headlessAgent.appendContext('other', 'room', 'other plugin');
    const first = run('first');
    await ready;
    const second = run('second');
    if (all) headlessAgent.clearPluginSessions('sample');
    else headlessAgent.clearSession('sample', 'room');
    headlessAgent.appendContext('sample', 'room', 'new history');
    release();
    assert.equal((await first).aborted, true);
    assert.equal((await second).aborted, true);
    assert.equal(capturedCalls.length, 1);
    assert.deepEqual(headlessAgent.getSessionMessages('sample', 'room').map((m) => m.text), ['new history']);
    assert.deepEqual(headlessAgent.listSessions('other'), ['room']);
    assert.equal((await run('after reset')).aborted, false);
  }
});

test('HeadlessAgentService supports passive appendContext, JSON-schema extraTools, and excludes ask_question / delegate_agent', async (t) => {
  const h = createRuntimeHarness(t, {
    onTurn: (_call, prompt, idx) => `ans-${idx}:${prompt}`,
  });

  h.headlessAgent.appendContext('onebot-v11', 'qq:group:1', '群聊前情消息', { senderName: '路人甲' });
  const r1 = await h.headlessAgent.run('onebot-v11', {
    sessionKey: 'qq:group:1',
    prompt: '总结一下刚才说的',
    senderName: '小明',
    approvalPolicy: 'deny',
    extraTools: {
      ping_json: {
        description: 'JSON schema test tool',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
          additionalProperties: false,
        },
        execute: (input) => `pong:${String((input as { text?: string }).text ?? '')}`,
      },
    },
  });
  assert.equal(r1.completedSteps, 1);
  assert.equal(r1.usage?.totalTokens, 15);
  assert.equal(h.capturedCalls[0].toolNames.includes('ask_question'), false);
  assert.equal(h.capturedCalls[0].toolNames.includes('delegate_agent'), false);
  assert.equal(h.capturedCalls[0].toolNames.includes('ping_json'), true);
  assert.equal((h.capturedCalls[0].messages as Array<{ role: string }>).length, 2); // passive + triggered

  h.headlessAgent.clearSession('onebot-v11', 'qq:group:1');
  assert.deepEqual(h.headlessAgent.listSessions('onebot-v11'), []);
});

test('OneBot v11 reverse_ws end-to-end: handshake, image vision, quote/forward expansion, processing feedback, passive context, poke trigger, platform tools, and raw API blacklist', async (t) => {
  // Local loopback PNG server for multimodal image download test
  const imgServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(TINY_PNG);
  });
  await new Promise<void>((resolve) => imgServer.listen(0, '127.0.0.1', resolve));
  const imgPort = (imgServer.address() as AddressInfo).port;
  const imgUrl = `http://127.0.0.1:${imgPort}/sample.png`;
  t.after(() => {
    imgServer.close();
    imgServer.closeAllConnections?.();
  });

  const actionLog: Array<{ action: string; params: Record<string, unknown> }> = [];
  let rawBlacklistResult = '';
  let pokeToolResult = '';
  let forwardToolResult = '';

  const h = createRuntimeHarness(t, {
    onTurn: async (call, prompt, idx) => {
      if (idx === 0) {
        // Exercise injected QQ platform tools & Raw API blacklist
        pokeToolResult = String(
          await call.tools.qq_poke.execute!({ user_id: '30001' }, { toolCallId: 'p1', messages: [], context: undefined }),
        );
        forwardToolResult = String(
          await call.tools.qq_send_forward.execute!(
            { nodes: [{ name: '嘻阳', text: '汇总节点1' }] },
            { toolCallId: 'f1', messages: [], context: undefined },
          ),
        );
        rawBlacklistResult = String(
          await call.tools.qq_raw_api.execute!(
            { api: 'set_restart', params: {} },
            { toolCallId: 'r1', messages: [], context: undefined },
          ),
        );
      }
      return `喵~ #${idx + 1}: ${prompt.slice(0, 80)}`;
    },
  });

  const server = serve({
    fetch: h.app.fetch,
    hostname: '127.0.0.1',
    port: 0,
  });
  server.on('upgrade', (req, socket, head) => {
    if (!h.runtimeManager.handleUpgrade(req, socket, head)) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    }
  });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => {
    server.close();
    (server as unknown as http.Server).closeAllConnections?.();
  });

  const preview = (await (
    await fetch(`${baseUrl}/api/plugins/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceDir: ONEBOT_PLUGIN_DIR }),
    })
  ).json()) as PluginPreview;
  assert.equal(
    (
      await fetch(`${baseUrl}/api/plugins/install`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sourceDir: ONEBOT_PLUGIN_DIR, expectedDigest: preview.digest }),
      })
    ).status,
    201,
  );

  const enableRes = await fetch(`${baseUrl}/api/plugins/onebot-v11/runtime`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      config: {
        mode: 'reverse_ws',
        accessToken: 'secret-ob-token',
        triggerMode: 'at_or_private',
        replyQuote: true,
        passiveGroupContext: true,
        processingFeedback: true,
        capturePokeEvents: true,
        enablePlatformActions: true,
        enableRawApi: true,
      },
    }),
  });
  assert.equal(enableRes.status, 200);
  const enableText = await enableRes.text();
  assert.equal(enableText.includes('secret-ob-token'), false);
  const enabledPlugin = (JSON.parse(enableText) as { plugin: InstalledPlugin }).plugin;
  assert.equal(enabledPlugin.runtimeState?.status, 'running');
  assert.deepEqual(enabledPlugin.runtimeState?.secretKeysSet, ['accessToken']);

  // Reject bad token with 4401
  const badWs = new WebSocket(`ws://127.0.0.1:${port}/ws/plugins/onebot-v11`, {
    headers: { Authorization: 'Bearer wrong-token' },
  });
  assert.equal(await waitForWsClose(badWs), 4401);

  // Connect valid simulated NapCat client
  const goodWs = new WebSocket(`ws://127.0.0.1:${port}/ws/plugins/onebot-v11`, {
    headers: { Authorization: 'Bearer secret-ob-token', 'X-Self-ID': '10001' },
  });
  attachMockOneBotResponder(goodWs, actionLog);
  await waitForWsOpen(goodWs);
  t.after(() => goodWs.terminate());

  await waitForAction(actionLog, (a) => a.action === 'get_login_info');
  await waitForAction(actionLog, (a) => a.action === 'get_version_info');

  // 1. Non-@ group message is NOT replied to, but stored as passive group context.
  goodWs.send(
    JSON.stringify({
      post_type: 'message',
      message_type: 'group',
      self_id: 10001,
      group_id: 20001,
      user_id: 30009,
      message_id: 10,
      sender: { card: '前情甲' },
      message: [{ type: 'text', data: { text: '今天服务器重启过一次' } }],
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(actionLog.some((a) => a.action === 'send_group_msg'), false);

  // 2. @bot message with reply quote + forward + image triggers full pipeline!
  goodWs.send(
    JSON.stringify({
      post_type: 'message',
      message_type: 'group',
      self_id: 10001,
      group_id: 20001,
      user_id: 30001,
      message_id: 42,
      sender: { card: '主人' },
      message: [
        { type: 'reply', data: { id: '9' } },
        { type: 'at', data: { qq: '10001' } },
        { type: 'text', data: { text: ' 看看图和转发' } },
        { type: 'image', data: { url: imgUrl } },
        { type: 'forward', data: { id: 'fwd-1' } },
      ],
    }),
  );

  const groupReply = await waitForAction(actionLog, (a) => a.action === 'send_group_msg');
  const likeAdd = await waitForAction(
    actionLog,
    (a) => a.action === 'set_msg_emoji_like' && a.params.set === true,
  );
  const likeRemove = await waitForAction(
    actionLog,
    (a) => a.action === 'set_msg_emoji_like' && a.params.set === false,
  );
  assert.equal(likeAdd.params.emoji_id, '212');
  assert.equal(likeRemove.params.emoji_id, '212');

  const groupMsgParams = groupReply.params as { message: Array<{ type: string; data: { id?: string; text?: string } }> };
  assert.equal(groupMsgParams.message[0].type, 'reply');
  assert.equal(groupMsgParams.message[0].data.id, '42');

  // Verify model prompt contained passive context, quote expansion, forward expansion, and multimodal PNG!
  const firstCall = h.capturedCalls[0];
  const serializedFirstMsgs = JSON.stringify(firstCall.messages);
  assert.ok(serializedFirstMsgs.includes('今天服务器重启过一次'), 'passive group context missing');
  assert.ok(serializedFirstMsgs.includes('这是被引用的原话'), 'reply quote expansion missing');
  assert.ok(serializedFirstMsgs.includes('转发第一条'), 'forward expansion missing');
  const lastUserMsg = firstCall.messages[firstCall.messages.length - 1] as {
    content: Array<{ type: string; mediaType?: string }>;
  };
  assert.ok(
    Array.isArray(lastUserMsg.content)
      && lastUserMsg.content.some((p) => p.type === 'image' && p.mediaType === 'image/png'),
    'downloaded PNG should be passed as multimodal image part',
  );

  // Verify platform tools & Raw API blacklist
  assert.match(pokeToolResult, /已戳一戳/);
  assert.match(forwardToolResult, /已发送合并转发/);
  assert.match(rawBlacklistResult, /禁止调用/);
  assert.ok(actionLog.some((a) => a.action === 'send_poke'));
  assert.ok(actionLog.some((a) => a.action === 'send_group_forward_msg'));
  assert.equal(actionLog.some((a) => a.action === 'set_restart'), false);

  // 3. Feedback echo notice must NOT be appended as context or replied to; poke targeting bot MUST reply!
  goodWs.send(
    JSON.stringify({
      post_type: 'notice',
      notice_type: 'group_msg_emoji_like',
      sub_type: 'add',
      self_id: 10001,
      group_id: 20001,
      user_id: 10001,
      message_id: 42,
      emoji_id: '212',
    }),
  );
  const callsBeforePoke = h.capturedCalls.length;
  goodWs.send(
    JSON.stringify({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'poke',
      self_id: 10001,
      group_id: 20001,
      sender_id: 30001,
      target_id: 10001,
    }),
  );
  await waitForAction(
    actionLog,
    (a) => a.action === 'send_group_msg' && JSON.stringify(a.params).includes('#2'),
  );
  assert.equal(h.capturedCalls.length, callsBeforePoke + 1);

  // 4. Built-in /status & /reset
  goodWs.send(
    JSON.stringify({
      post_type: 'message',
      message_type: 'group',
      self_id: 10001,
      group_id: 20001,
      user_id: 30001,
      message_id: 50,
      message: '[CQ:at,qq=10001] /status',
    }),
  );
  await waitForAction(
    actionLog,
    (a) => a.action === 'send_group_msg' && JSON.stringify(a.params).includes('NapCat 4.18.0'),
  );

  goodWs.send(
    JSON.stringify({
      post_type: 'message',
      message_type: 'group',
      self_id: 10001,
      group_id: 20001,
      user_id: 30001,
      message_id: 51,
      message: '[CQ:at,qq=10001] /reset',
    }),
  );
  await waitForAction(
    actionLog,
    (a) => a.action === 'send_group_msg' && JSON.stringify(a.params).includes('已清空'),
  );
  assert.equal(h.headlessAgent.listSessions('onebot-v11').length, 0);

  // 5. Status HTTP extension endpoint reflects handshake metadata
  const status = (await (await fetch(`${baseUrl}/api/plugins/onebot-v11/ext/status`)).json()) as {
    connected: boolean;
    selfId: string;
    nickname: string;
    implementation: { name: string; version: string };
  };
  assert.equal(status.connected, true);
  assert.equal(status.selfId, '10001');
  assert.equal(status.nickname, '嘻阳Bot');
  assert.equal(status.implementation.name, 'NapCat');

  // 6. Stop cleanly closes WS and unmounts HTTP extension
  const closePromise = waitForWsClose(goodWs);
  await fetch(`${baseUrl}/api/plugins/onebot-v11/runtime`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  await closePromise;
  assert.equal((await fetch(`${baseUrl}/api/plugins/onebot-v11/ext/status`)).status, 404);
});

test('OneBot v11 forward_ws connects with Bearer header and upgrade digest invalidates active runtime', async (t) => {
  const h = createRuntimeHarness(t, {
    onTurn: (_call, prompt) => `fwd:${prompt}`,
  });
  const actionLog: Array<{ action: string; params: Record<string, unknown> }> = [];

  const mockWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => mockWss.once('listening', resolve));
  const mockPort = (mockWss.address() as AddressInfo).port;
  t.after(() => mockWss.close());

  let observedAuth = '';
  const clientConnected = new Promise<WebSocket>((resolve) => {
    mockWss.once('connection', (ws, req) => {
      observedAuth = String(req.headers['authorization'] ?? '');
      attachMockOneBotResponder(ws, actionLog);
      resolve(ws);
    });
  });

  const preview = h.pluginService.preview({ sourceDir: ONEBOT_PLUGIN_DIR });
  await h.pluginService.installOrUpdate({
    sourceDir: ONEBOT_PLUGIN_DIR,
    expectedDigest: preview.digest,
  });
  await h.pluginService.configureRuntime('onebot-v11', {
    enabled: true,
    config: {
      mode: 'forward_ws',
      wsUrl: `ws://127.0.0.1:${mockPort}`,
      accessToken: 'fwd-secret',
    },
  });

  const serverSideWs = await clientConnected;
  assert.equal(observedAuth, 'Bearer fwd-secret');
  await waitForAction(actionLog, (a) => a.action === 'get_login_info');

  serverSideWs.send(
    JSON.stringify({
      post_type: 'message',
      message_type: 'private',
      self_id: 10001,
      user_id: 99999,
      message_id: 7,
      message: [{ type: 'text', data: { text: '正向测试' } }],
    }),
  );
  const pmReply = await waitForAction(actionLog, (a) => a.action === 'send_private_msg');
  assert.match(JSON.stringify(pmReply), /fwd:/);

  const closePromise = waitForWsClose(serverSideWs);
  await h.pluginService.configureRuntime('onebot-v11', { enabled: false });
  await closePromise;

  // Upgrade digest invalidation when a helper module changes
  const copyDir = path.join(h.dir, 'reload-plugin');
  fs.mkdirSync(copyDir, { recursive: true });
  fs.writeFileSync(
    path.join(copyDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'reload-demo',
      name: 'Reload Demo',
      version: '0.1.0',
      runtime: { entry: 'index.mjs', capabilities: ['agent'] },
    }),
  );
  fs.writeFileSync(
    path.join(copyDir, 'index.mjs'),
    `import { v } from './helper.mjs'; export default { setup(ctx) { ctx.setRuntimeMeta({ v }); } };`,
  );
  fs.writeFileSync(path.join(copyDir, 'helper.mjs'), 'export const v = 1;\n');
  const p1 = h.pluginService.preview({ sourceDir: copyDir });
  await h.pluginService.installOrUpdate({ sourceDir: copyDir, expectedDigest: p1.digest });
  const started = await h.pluginService.configureRuntime('reload-demo', { enabled: true });
  assert.equal(started.runtimeState?.status, 'running');
  assert.equal(started.runtimeState?.meta.v, 1);

  fs.writeFileSync(path.join(copyDir, 'helper.mjs'), 'export const v = 2;\n');
  const p2 = h.pluginService.preview({ sourceDir: copyDir });
  assert.notEqual(p1.digest, p2.digest);
  const upgraded = await h.pluginService.installOrUpdate({
    sourceDir: copyDir,
    expectedDigest: p2.digest,
  });
  assert.equal(upgraded.plugin.runtimeState?.status, 'stopped');
  assert.equal(upgraded.plugin.runtimeState?.needsReauthorization, true);
  await assert.rejects(
    h.pluginService.configureRuntime('reload-demo', { config: {} }),
    /重新确认信任/,
  );
  assert.equal(h.runtimeManager.getRuntimeState('reload-demo')?.needsReauthorization, true);
  const restarted = await h.pluginService.configureRuntime('reload-demo', { enabled: true });
  assert.equal(restarted.runtimeState?.status, 'running');
  assert.equal(restarted.runtimeState?.meta.v, 2);
});

test('HeadlessAgentService injects L0 core profile, routes L1 capsules cleanly, and OneBot records memory_route activity', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-headless-memory-route-'));
  const dataDir = path.join(dir, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  const profileDir = path.join(dataDir, 'profile-memory');
  fs.mkdirSync(artifactsDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(
    path.join(profileDir, 'core_profile.md'),
    'L0 核心画像：主人偏好中文简短回答，叫嘻阳。',
  );
  fs.writeFileSync(
    path.join(profileDir, 'capsules.json'),
    JSON.stringify([
      {
        id: 'cap-coffee',
        category: 'preference',
        trigger: '讨论咖啡、拿铁、饮品口味偏好',
        content: '主人最喜欢冰美式，少冰不加糖。',
        updated_at: '2026-12-20T00:00:00Z',
      },
      {
        id: 'cap-rust',
        category: 'fact',
        trigger: '讨论 Rust 编译错误与 Cargo 配置',
        content: '主人写 Rust 时优先使用 cargo nextest。',
        updated_at: '2026-12-20T00:00:00Z',
      },
    ]),
  );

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
  const profileMemory = new ProfileMemoryService({ dataDir, settings: repos.settings });

  const capturedInstructions: string[] = [];
  const capturedMessages: unknown[][] = [];
  const routerInputs: Array<{ prompt: string; recentContext?: readonly string[]; capsuleIds: string[] }> = [];
  let failRouter: Error | undefined;

  const headlessAgent = new HeadlessAgentService({
    personas: repos.personas,
    settings: repos.settings,
    memories: repos.memories,
    profileMemory,
    plugins: repos.plugins,
    dataDir,
    capsuleRouter: async (params) => {
      routerInputs.push({
        prompt: params.prompt,
        recentContext: params.recentContext,
        capsuleIds: params.capsules.map((c) => c.id),
      });
      if (failRouter) throw failRouter;
      const coffee = params.capsules.find((c) => c.id === 'cap-coffee');
      return {
        capsules: coffee ? [coffee] : [],
        method: 'utility_ai',
        latencyMs: 12,
      };
    },
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (streamOpts) => {
      capturedInstructions.push(String(streamOpts.instructions ?? ''));
      capturedMessages.push((streamOpts.messages ?? []) as unknown[]);
      return {
        fullStream: (async function* () {
          const reply = '冰美式好喝喵~';
          yield { type: 'text-start' as const, id: 't1' };
          yield { type: 'text-delta' as const, id: 't1', text: reply };
          yield { type: 'text-end' as const, id: 't1' };
          yield {
            type: 'finish-step' as const,
            finishReason: 'stop' as const,
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
          await streamOpts.onStepEnd?.({
            response: { messages: [{ role: 'assistant', content: reply }] },
            finishReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          } as unknown as Parameters<NonNullable<typeof streamOpts.onStepEnd>>[0]);
          yield { type: 'finish' as const, finishReason: 'stop' as const };
        })(),
      } as unknown as ReturnType<
        NonNullable<ConstructorParameters<typeof HeadlessAgentService>[0]['streamText']>
      >;
    },
  });

  // 1) Passive group context precedes routed multimodal turn
  headlessAgent.appendContext('onebot-v11', 'qq:group:42', '刚刚聊到下午茶', { senderName: '群友A' });
  const run1 = await headlessAgent.run('onebot-v11', {
    sessionKey: 'qq:group:42',
    prompt: '点什么咖啡好？',
    senderName: '主人',
    images: [{ data: TINY_PNG, mimeType: 'image/png' }],
  });

  assert.deepEqual(run1.memoryRouting, {
    profileCoreInjected: true,
    method: 'utility_ai',
    capsuleIds: ['cap-coffee'],
    latencyMs: 12,
  });

  // L0 appears right after persona system prompt (and before appended/extra sections)
  const personaPrompt = repos.personas.list()[0]!.systemPrompt.trim();
  const inst1 = capturedInstructions[0]!;
  assert.ok(inst1.includes('L0 核心画像：主人偏好中文简短回答，叫嘻阳。'));
  if (personaPrompt) {
    assert.ok(inst1.indexOf(personaPrompt) < inst1.indexOf('L0 核心画像'));
  }

  // Router received prompt, passive recentContext (with speaker label), and full capsule list
  assert.equal(routerInputs.length, 1);
  assert.equal(routerInputs[0]!.prompt, '点什么咖啡好？');
  assert.ok(routerInputs[0]!.recentContext?.some((line) => line.includes('刚刚聊到下午茶')));
  assert.ok(routerInputs[0]!.recentContext?.includes('[发言人] 主人'));
  assert.deepEqual(routerInputs[0]!.capsuleIds, ['cap-coffee', 'cap-rust']);

  // Outgoing user message has <relevant_memory> AND keeps multimodal image part
  const sentLast = capturedMessages[0]!.at(-1) as {
    role: string;
    content: Array<{ type: string; text?: string }>;
  };
  assert.equal(sentLast.role, 'user');
  assert.ok(Array.isArray(sentLast.content));
  const textPart = sentLast.content.find((p) => p.type === 'text');
  const imgPart = sentLast.content.find((p) => p.type === 'image');
  assert.ok(textPart?.text?.includes('<relevant_memory>'));
  assert.ok(textPart?.text?.includes('[cap-coffee]'));
  assert.ok(textPart?.text?.includes('主人最喜欢冰美式'));
  assert.ok(imgPart, 'multimodal image part must be preserved');

  // Stored session history MUST NOT retain <relevant_memory>
  const stored = headlessAgent.getSessionMessages('onebot-v11', 'qq:group:42');
  assert.ok(stored.every((m) => !m.text.includes('<relevant_memory>')));

  // 2) includeProfileMemory: false skips both L0 and L1
  const runSkipProfile = await headlessAgent.run('onebot-v11', {
    sessionKey: 'qq:group:43',
    prompt: '点什么咖啡好？',
    includeProfileMemory: false,
  });
  assert.equal(runSkipProfile.memoryRouting, undefined);
  assert.ok(!capturedInstructions[1]!.includes('L0 核心画像'));
  assert.equal(routerInputs.length, 1);

  // 3) includeMemories: false skips L0 and L1 by default
  const runSkipAll = await headlessAgent.run('onebot-v11', {
    sessionKey: 'qq:group:44',
    prompt: '点什么咖啡好？',
    includeMemories: false,
  });
  assert.equal(runSkipAll.memoryRouting, undefined);
  assert.ok(!capturedInstructions[2]!.includes('L0 核心画像'));
  assert.equal(routerInputs.length, 1);

  // 4) Non-abort router errors fail soft while AbortError propagates
  failRouter = new Error('router boom');
  const runSoftFail = await headlessAgent.run('onebot-v11', {
    sessionKey: 'qq:group:45',
    prompt: '点什么咖啡好？',
  });
  assert.equal(runSoftFail.text, '冰美式好喝喵~');
  assert.equal(runSoftFail.memoryRouting?.profileCoreInjected, true);
  assert.equal(runSoftFail.memoryRouting?.method, 'none');

  const abortCtrl = new AbortController();
  const abortErr = new Error('cancelled');
  abortErr.name = 'AbortError';
  abortCtrl.abort(abortErr);
  failRouter = abortErr;
  await assert.rejects(
    () =>
      headlessAgent.run('onebot-v11', {
        sessionKey: 'qq:group:46',
        prompt: '点什么咖啡好？',
        signal: abortCtrl.signal,
      }),
    (err: unknown) => err === abortErr,
  );
  failRouter = undefined;

  // 5) OneBot v11 records memory_route activity visible in /console-api/activity?kind=memory
  const runtimeManager = new PluginRuntimeManager({ plugins: repos.plugins, headlessAgent });
  t.after(async () => {
    await runtimeManager.stopAll();
  });
  const pluginService = new PluginService({
    plugins: repos.plugins,
    skills: repos.skills,
    runtimeManager,
    dataDir,
  });
  const preview = pluginService.preview({ sourceDir: ONEBOT_PLUGIN_DIR });
  await pluginService.installOrUpdate({ sourceDir: ONEBOT_PLUGIN_DIR, expectedDigest: preview.digest });
  await pluginService.configureRuntime('onebot-v11', {
    enabled: true,
    config: { mode: 'reverse_ws', accessToken: 'mem-tok', processingFeedback: false },
  });

  const mainApp = new Hono();
  mainApp.route('/api/plugins', createPluginRoutes(pluginService, { allowLocalFilesystem: true, runtimeManager }));
  const server = serve({ fetch: mainApp.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const mainPort = (server.address() as AddressInfo).port;
  server.on('upgrade', (req, socket, head) => {
    if (!runtimeManager.handleUpgrade(req, socket, head)) socket.destroy();
  });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const ws = new WebSocket(`ws://127.0.0.1:${mainPort}/ws/plugins/onebot-v11`, {
    headers: { Authorization: 'Bearer mem-tok' },
  });
  t.after(() => ws.terminate());
  const actionLog: Array<{ action: string; params: Record<string, unknown> }> = [];
  attachMockOneBotResponder(ws, actionLog);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  await waitForAction(actionLog, (a) => a.action === 'get_login_info');

  ws.send(
    JSON.stringify({
      post_type: 'message',
      message_type: 'private',
      self_id: 10001,
      user_id: 54321,
      message_id: 99,
      sender: { nickname: '主人' },
      message: [{ type: 'text', data: { text: '推荐个咖啡' } }],
    }),
  );
  await waitForAction(actionLog, (a) => a.action === 'send_private_msg');

  const actRes = await fetch(
    `http://127.0.0.1:${mainPort}/api/plugins/onebot-v11/console-api/activity?kind=memory`,
  );
  assert.equal(actRes.status, 200);
  const actBody = (await actRes.json()) as { activity: Array<{ kind: string; summary: string }> };
  assert.equal(actBody.activity.length, 1);
  assert.equal(actBody.activity[0]!.kind, 'memory_route');
  assert.ok(actBody.activity[0]!.summary.includes('AI 路由'));
  assert.ok(actBody.activity[0]!.summary.includes('cap-coffee'));
});

test('HeadlessAgentService passes up to 4 passive context messages and speaker handle to routeCapsulesLocally', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-headless-speaker-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const bundleDir = path.join(dataDir, 'profile-memory');
  fs.mkdirSync(bundleDir, { recursive: true });
  fs.writeFileSync(path.join(bundleDir, 'core_profile.md'), 'L0 画像测试文本。', 'utf8');
  fs.writeFileSync(
    path.join(bundleDir, 'capsules.json'),
    JSON.stringify([
      {
        id: 'qq_group_social_graph_and_banter',
        category: 'interaction_style',
        trigger: '涉及常驻 QQ 群聊氛围或熟人外号互损时触发；锚点：小时运不玩游戏、秋岩、小孕阳；排除：纯编码排错不触发。',
        content: '小时运不玩游戏是死党群群主，常喊小孕阳，聊正事直接无视外号。',
        updated_at: '2026-12',
      },
      {
        id: 'cap-coffee',
        category: 'preference',
        trigger: '涉及咖啡饮品推荐时触发；锚点：咖啡、美式；排除：群聊熟人互损不触发。',
        content: '喜欢冰美式。',
        updated_at: '2026-12',
      },
    ]),
    'utf8',
  );

  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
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
  const profileMemory = new ProfileMemoryService({ dataDir, settings: repos.settings });
  const observedContexts: Array<readonly string[] | undefined> = [];
  let routedIds: string[] = [];

  const headlessAgent = new HeadlessAgentService({
    personas: repos.personas,
    settings: repos.settings,
    memories: repos.memories,
    profileMemory,
    plugins: repos.plugins,
    dataDir,
    capsuleRouter: async (params) => {
      observedContexts.push(params.recentContext);
      const matched = routeCapsulesLocally({
        prompt: params.prompt,
        recentContext: params.recentContext,
        capsules: params.capsules,
      });
      routedIds = matched.map((c) => c.id);
      return { capsules: matched, method: 'local_rules', latencyMs: 1 };
    },
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (streamOpts) => ({
      fullStream: (async function* () {
        yield { type: 'text-start' as const, id: 't1' };
        yield { type: 'text-delta' as const, id: 't1', text: '？' };
        yield { type: 'text-end' as const, id: 't1' };
        yield {
          type: 'finish-step' as const,
          finishReason: 'stop' as const,
          usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 },
        };
        await streamOpts.onStepEnd?.({
          response: { messages: [{ role: 'assistant', content: '？' }] },
          finishReason: 'stop',
          usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 },
        } as unknown as Parameters<NonNullable<typeof streamOpts.onStepEnd>>[0]);
        yield { type: 'finish' as const, finishReason: 'stop' as const };
      })(),
    }) as unknown as ReturnType<
      NonNullable<ConstructorParameters<typeof HeadlessAgentService>[0]['streamText']>
    >,
  });

  for (let i = 1; i <= 5; i += 1) {
    headlessAgent.appendContext('onebot-v11', 'qq:group:99', `历史消息${i}`, { senderName: '群友X' });
  }
  const res = await headlessAgent.run('onebot-v11', {
    sessionKey: 'qq:group:99',
    prompt: '小孕阳在吗',
    senderName: '小时运不玩游戏',
  });

  assert.equal(res.text, '？');
  const ctxLines = observedContexts[0] ?? [];
  assert.ok(!ctxLines.some((l) => l.includes('历史消息1')), 'should keep only last 4 history lines');
  assert.ok(ctxLines.some((l) => l.includes('历史消息2')));
  assert.ok(ctxLines.some((l) => l.includes('历史消息5')));
  assert.ok(ctxLines.includes('[发言人] 小时运不玩游戏'));
  assert.deepEqual(routedIds, ['qq_group_social_graph_and_banter']);
});
