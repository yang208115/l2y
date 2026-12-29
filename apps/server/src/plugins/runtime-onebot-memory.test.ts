import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { serve } from '@hono/node-server';
import { MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import { routeCapsulesLocally } from '../core/capsule-router.js';
import { ProfileMemoryService } from '../core/profile-memory.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createPluginRoutes } from '../routes/plugins.js';
import { HeadlessAgentService } from './headless-agent.js';
import { PluginRuntimeManager } from './runtime-manager.js';
import { PluginService } from './service.js';
import {
  attachMockOneBotResponder,
  ONEBOT_PLUGIN_DIR,
  TINY_PNG,
  waitForAction,
} from './runtime-onebot.test-helpers.js';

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
    content: Array<{ type: string; text?: string; mediaType?: string }>;
  };
  assert.equal(sentLast.role, 'user');
  assert.ok(Array.isArray(sentLast.content));
  const textPart = sentLast.content.find((p) => p.type === 'text');
  const imgPart = sentLast.content.find((p) => p.type === 'file' && p.mediaType?.startsWith('image/'));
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
