import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type { InstalledPlugin, PluginPreview } from '@l2y/shared';
import { serve } from '@hono/node-server';
import { WebSocket, WebSocketServer } from 'ws';
import {
  attachMockOneBotResponder,
  createRuntimeHarness,
  ONEBOT_PLUGIN_DIR,
  TINY_PNG,
  waitForAction,
  waitForWsClose,
  waitForWsOpen,
} from './runtime-onebot.test-helpers.js';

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

test('OneBot v11 skips sending fallback message when agent returns empty text', async (t) => {
  const h = createRuntimeHarness(t, {
    onTurn: async (call, _prompt, idx) => {
      if (idx === 0) {
        await call.tools.qq_poke.execute!(
          { user_id: '30001' },
          { toolCallId: 'p-empty', messages: [], context: undefined },
        );
        return '';
      }
      return '   ';
    },
  });
  const actionLog: Array<{ action: string; params: Record<string, unknown> }> = [];

  const mockWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => mockWss.once('listening', resolve));
  const mockPort = (mockWss.address() as AddressInfo).port;
  t.after(() => mockWss.close());

  const clientConnected = new Promise<WebSocket>((resolve) => {
    mockWss.once('connection', (ws) => {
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
      capturePokeEvents: true,
      enablePlatformActions: true,
      processingFeedback: true,
      triggerMode: 'at_or_private',
    },
  });

  const serverSideWs = await clientConnected;
  await waitForAction(actionLog, (a) => a.action === 'get_login_info');

  // 1. Poke triggers qq_poke tool with empty text -> poke sent, no fallback text message sent.
  serverSideWs.send(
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
  await waitForAction(actionLog, (a) => a.action === 'send_poke');

  // 2. @ message returns whitespace-only text -> processing emoji removed, no fallback text message sent.
  serverSideWs.send(
    JSON.stringify({
      post_type: 'message',
      message_type: 'group',
      self_id: 10001,
      group_id: 20001,
      user_id: 30001,
      message_id: 77,
      message: [
        { type: 'at', data: { qq: '10001' } },
        { type: 'text', data: { text: ' 测试空回复' } },
      ],
    }),
  );
  await waitForAction(
    actionLog,
    (a) => a.action === 'set_msg_emoji_like' && a.params.message_id === '77' && a.params.set === false,
  );

  assert.equal(h.capturedCalls.length, 2);
  assert.equal(actionLog.some((a) => a.action === 'send_group_msg'), false);
  assert.equal(actionLog.some((a) => a.action === 'send_private_msg'), false);

  const closePromise = waitForWsClose(serverSideWs);
  await h.pluginService.configureRuntime('onebot-v11', { enabled: false });
  await closePromise;
});
