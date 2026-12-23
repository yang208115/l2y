import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Persona, ProfileCapsule } from '@l2y/shared';
import { MockLanguageModelV4 } from 'ai/test';
import { PersonalAgentAdapter } from '../adapters/personal.js';
import { buildPersonalInstructionSections } from '../adapters/prompt-builder.js';
import { fixture } from '../adapters/test-support.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import {
  formatRelevantMemoryBlock,
  routeCapsules,
  routeCapsulesLocally,
} from './capsule-router.js';
import { ContextAnalysisService, type PersonalRuntimeContextSnapshot } from './context-analysis.js';
import { ProfileMemoryService } from './profile-memory.js';

function makeChars(prefix: string, len: number): string {
  const unit = '规范偏好与项目上下文；';
  let out = prefix;
  while (Array.from(out).length < len) {
    out += unit;
  }
  return Array.from(out).slice(0, len).join('');
}

function makeTestCapsules(): ProfileCapsule[] {
  return [
    {
      id: 'l2y_dev',
      category: 'project',
      trigger: 'l2y 仓库开发、Hono API、pnpm 构建、React 前端工作台；排除：纯客观科普、通用 Python 语法问题。',
      content: makeChars('[l2y 项目开发] 默认使用 pnpm 与严格 TypeScript 零 any，遵循最小侵入修改原则。', 300),
      updated_at: '2026-12-16T10:00:00+08:00',
    },
    {
      id: 'cuda_perf',
      category: 'project',
      trigger: 'CUDA 算子优化、Triton Kernel、GPU 显存瓶颈排查；排除：通用计算机历史科普、纯格式转换。',
      content: makeChars('[CUDA 与 Triton 优化] 优先分析共享内存 bank conflict 与 warp occupancy。', 300),
      updated_at: '2026-12-16T10:00:00+08:00',
    },
    {
      id: 'comm_style',
      category: 'style',
      trigger: '代码审查、架构权衡建议、方案评审或重构规划；排除：纯文本翻译、无状态 JSON 格式化。',
      content: makeChars('[交流与评审偏好] 先给结论与风险点，再附带可执行最小改动路径。', 300),
      updated_at: '2026-12-16T10:00:00+08:00',
    },
    {
      id: 'py_uv',
      category: 'preference',
      trigger: 'Python 环境、uv run、pytest 依赖管理；排除：基础 Python 语法教学、算法题刷题。',
      content: makeChars('[Python 工具链] 使用 uv run / uv sync 管理虚拟环境与依赖，避免直接全局 pip。', 300),
      updated_at: '2026-12-16T10:00:00+08:00',
    },
  ];
}

function setupHarness(t: TestContext) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-capsule-router-'));
  const dataDir = path.join(rootDir, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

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
  return { rootDir, dataDir, repos };
}

test('routeCapsules uses Utility AI without thinking, sends only lightweight trigger indices, and caps at 3 IDs', async (t) => {
  const { repos } = setupHarness(t);
  repos.settings.setMany({
    utilityAiProvider: 'openai-compatible',
    utilityAiModel: 'qwen-plus',
    utilityAiBaseUrl: 'https://example.com/v1',
    utilityAiApiKey: 'sk-test-utility-key',
  });

  const capsules = makeTestCapsules();
  let capturedPrompt = '';
  let capturedProviderOptions: unknown;

  const res = await routeCapsules({
    prompt: '帮我做一次 l2y 代码审查并顺便看下 Triton Kernel 瓶颈',
    recentContext: ['user: 准备优化整个工作流'],
    capsules,
    settings: repos.settings,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => {
      capturedProviderOptions = opts.providerOptions;
      const firstMsg = opts.messages?.[0];
      capturedPrompt = typeof firstMsg?.content === 'string' ? firstMsg.content : '';
      return {
        fullStream: (async function* () {
          yield {
            type: 'text-delta',
            id: 'r1',
            text: '```json\n{"ids": ["l2y_dev", "cuda_perf", "unknown_id", "comm_style", "py_uv"]}\n```',
          };
        })(),
      };
    },
  });

  assert.equal(res.method, 'utility_ai');
  assert.deepEqual(
    res.capsules.map((c) => c.id),
    ['l2y_dev', 'cuda_perf', 'comm_style'],
  );
  // Ensure no-thinking option is passed and capsule content is NEVER sent to the pre-router
  assert.ok(capturedProviderOptions);
  assert.match(capturedPrompt, /l2y_dev/);
  assert.doesNotMatch(capturedPrompt, /\[l2y 项目开发\]/);
});

test('routeCapsules falls back cleanly to local deterministic scorer on timeout, invalid JSON, or missing config', async (t) => {
  const { repos } = setupHarness(t);
  const capsules = makeTestCapsules();

  // 1. Unconfigured Utility AI -> immediate local_rules
  const unconfigured = await routeCapsules({
    prompt: '请帮我用 pnpm 检查 l2y 仓库并给出代码审查建议',
    capsules,
    settings: repos.settings,
  });
  assert.equal(unconfigured.method, 'local_rules');
  assert.deepEqual(
    unconfigured.capsules.map((c) => c.id),
    ['l2y_dev', 'comm_style'],
  );

  // 2. Hard timeout fallback without blocking main conversation
  repos.settings.setMany({
    utilityAiProvider: 'openai',
    utilityAiModel: 'gpt-4o-mini',
    utilityAiApiKey: 'sk-test-timeout-key',
  });
  const timedOut = await routeCapsules({
    prompt: '排查 CUDA 算子优化与 Triton Kernel 的显存瓶颈',
    capsules,
    settings: repos.settings,
    timeoutMs: 60,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: ({ abortSignal }) => ({
      fullStream: (async function* () {
        await delay(500);
        if (abortSignal?.aborted) {
          yield { type: 'abort', reason: abortSignal.reason };
          return;
        }
        yield { type: 'text-delta', id: 'late', text: '{"ids":[]}' };
      })(),
    }),
  });
  assert.equal(timedOut.method, 'local_rules');
  assert.equal(timedOut.capsules[0]?.id, 'cuda_perf');
  assert.ok(timedOut.latencyMs < 350);

  // 3. Invalid JSON fallback
  const badJson = await routeCapsules({
    prompt: 'Python 环境如何使用 uv run 管理依赖？',
    capsules,
    settings: repos.settings,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: () => ({
      fullStream: (async function* () {
        yield { type: 'text-delta', id: 'bad', text: 'Not valid JSON at all' };
      })(),
    }),
  });
  assert.equal(badJson.method, 'local_rules');
  assert.equal(badJson.capsules[0]?.id, 'py_uv');
});

test('local capsule scorer respects cross-domain hits, exclusion boundaries, and negative objective/stateless prompts', () => {
  const capsules = makeTestCapsules();

  // Cross-domain multi-capsule hit
  const cross = routeCapsulesLocally({
    prompt: '在 l2y 仓库中做一次代码审查，并排查 CUDA 算子优化问题',
    capsules,
  });
  assert.equal(cross.length, 3);
  assert.deepEqual(
    new Set(cross.map((c) => c.id)),
    new Set(['l2y_dev', 'cuda_perf', 'comm_style']),
  );

  // Exclusion boundary blocks Python syntax / algorithm question
  const excludedPy = routeCapsulesLocally({
    prompt: '基础 Python 语法教学：装饰器和生成器有什么区别？',
    capsules,
  });
  assert.deepEqual(excludedPy, []);

  // Objective science Q&A returns []
  const objective = routeCapsulesLocally({
    prompt: '请问 TCP 三次握手与四次挥手分别发生在什么状态？',
    capsules,
  });
  assert.deepEqual(objective, []);

  // Stateless text cleaning/formatting returns []
  const stateless = routeCapsulesLocally({
    prompt: '请帮我把下面这段文本做一下中英文标点清洗和格式转换。',
    capsules,
  });
  assert.deepEqual(stateless, []);
});

test('L0 injects statically right after basePrompt with day-level timestamp cache stability, customAgent stays isolated, and L1 sits strictly in user message', async (t) => {
  const { rootDir, dataDir, repos } = setupHarness(t);
  const bundleDir = path.join(rootDir, 'bundle');
  fs.mkdirSync(bundleDir, { recursive: true });

  const l0Text = makeChars('# L0 用户静态画像\n无痕使用 <relevant_memory> 标签。', 1700);
  fs.writeFileSync(path.join(bundleDir, 'core_profile.md'), l0Text, 'utf8');
  fs.writeFileSync(
    path.join(bundleDir, 'capsules.json'),
    JSON.stringify(makeTestCapsules(), null, 2),
    'utf8',
  );
  repos.settings.setMany({ profileMemoryDir: bundleDir });

  // 1. Prompt Cache stability: same calendar day at different seconds produces identical system sections
  const persona: Persona = {
    id: 'p-cache',
    name: 'CacheTester',
    systemPrompt: 'System Base Prompt.',
    provider: 'openai',
    model: 'gpt-5',
    enabledTools: ['remember'],
    createdAt: 1,
    updatedAt: 1,
  };
  const s1 = buildPersonalInstructionSections(
    { persona, task: { workspacePath: '/tmp/ws' } },
    [],
    new Date(2026, 11, 16, 9, 5, 11),
    { profileCore: l0Text },
  );
  const s2 = buildPersonalInstructionSections(
    { persona, task: { workspacePath: '/tmp/ws' } },
    [],
    new Date(2026, 11, 16, 23, 58, 59),
    { profileCore: l0Text },
  );
  assert.equal(s1.runtimeContext, s2.runtimeContext);
  assert.match(s1.runtimeContext, /Current local time: \d{4}-\d{2}-\d{2} \(/);
  assert.doesNotMatch(s1.runtimeContext, /\d{2}:\d{2}:\d{2}/);

  // PluginAgent and ephemeral subagent isolation: L0 is omitted when pluginAgent or subagent is set
  const sSub = buildPersonalInstructionSections(
    {
      persona,
      pluginAgent: {
        id: 'plugin:test:agent:sub-tool',
        slug: 'sub-tool',
        name: 'SubTool',
        description: '',
        systemPrompt: 'Subagent only.',
        enabledTools: [],
        enabled: true,
        source: 'plugin',
        pluginId: 'test',
        createdAt: 1,
        updatedAt: 1,
      },
      task: { workspacePath: '/tmp/ws' },
    },
    [],
    new Date(2026, 11, 16, 12, 0, 0),
    { profileCore: l0Text },
  );
  assert.equal(sSub.profileCore, '');

  const sEphemeral = buildPersonalInstructionSections(
    {
      persona,
      task: { workspacePath: '/tmp/ws' },
    },
    [],
    new Date(2026, 11, 16, 12, 0, 0),
    { profileCore: l0Text, subagent: { role: 'Worker', kind: 'ephemeral' } },
  );
  assert.equal(sEphemeral.profileCore, '');

  // 2. End-to-end PersonalAgentAdapter verification: L0 in system instructions, L1 in user message, runtime snapshot aligned
  const profileMemory = new ProfileMemoryService({
    dataDir,
    settings: repos.settings,
    env: {},
  });
  const contextAnalysis = new ContextAnalysisService({
    repos,
    dataDir,
    profileMemory,
  });

  const draftPreview = contextAnalysis.previewDraftContext({ workspacePath: '' });
  const previewMemories = draftPreview.categories.find((c) => c.key === 'memories');
  assert.ok(previewMemories && previewMemories.tokens > 400);
  assert.match(previewMemories.detail ?? '', /L0 画像/);

  const { ctx } = fixture(t, 'personal');
  ctx.persona = persona;
  ctx.task.prompt = '请在 l2y 仓库中帮我用 pnpm 做一次代码审查';

  let capturedInstructions = '';
  let capturedLastUserContent = '';
  const snapshots: PersonalRuntimeContextSnapshot[] = [];

  const sdkStepUsage = {
    inputTokens: 2000,
    outputTokens: 50,
    totalTokens: 2050,
    inputTokenDetails: {
      noCacheTokens: 800,
      cacheReadTokens: 1200,
      cacheWriteTokens: 0,
    },
    outputTokenDetails: {
      textTokens: 50,
      reasoningTokens: 0,
    },
  };

  await new PersonalAgentAdapter({
    memories: repos.memories,
    profileMemory,
    onContextSnapshot: (_roomId, snap) => snapshots.push(snap),
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => {
      capturedInstructions = String(opts.instructions ?? '');
      const lastMsg = opts.messages?.at(-1);
      capturedLastUserContent = typeof lastMsg?.content === 'string' ? lastMsg.content : '';
      return {
        fullStream: (async function* () {
          yield { type: 'text-start', id: 'm1' } as never;
          yield { type: 'text-delta', id: 'm1', text: 'Reviewed.' } as never;
          yield {
            type: 'finish-step',
            finishReason: 'stop',
            usage: sdkStepUsage,
          } as never;
          yield {
            type: 'finish',
            finishReason: 'stop',
            totalUsage: sdkStepUsage,
          } as never;
        })(),
      };
    },
  }).run(ctx);

  // L0 sits immediately after basePrompt inside instructions, and NEVER contains routed L1 capsule payloads
  assert.ok(capturedInstructions.startsWith('System Base Prompt.\n\n# L0 用户静态画像'));
  assert.doesNotMatch(capturedInstructions, /\[l2y_dev\]/);
  assert.doesNotMatch(capturedInstructions, /\[l2y 项目开发\]/);

  // L1 <relevant_memory> sits strictly at the start of the current UserModelMessage
  assert.match(capturedLastUserContent, /^<relevant_memory>\n\[(?:l2y_dev|comm_style)\]/);
  assert.match(capturedLastUserContent, /\[l2y_dev\]/);
  assert.match(capturedLastUserContent, /\[comm_style\]/);
  assert.match(capturedLastUserContent, /请在 l2y 仓库中帮我用 pnpm 做一次代码审查$/);

  // Runtime snapshot reflects L0 + L1 inside memories category without double-counting L1 inside messages
  assert.equal(snapshots.length, 1);
  const memItem = snapshots[0].categories.find((c) => c.key === 'memories');
  const msgItem = snapshots[0].categories.find((c) => c.key === 'messages');
  assert.ok(memItem && memItem.tokens > 800);
  assert.ok(msgItem && msgItem.tokens < 150);
  assert.match(memItem.detail ?? '', /L0 画像/);
  assert.match(memItem.detail ?? '', /L1 2 胶囊\/规则路由/);
  assert.match(memItem.detail ?? '', /l2y_dev/);
  assert.match(memItem.detail ?? '', /comm_style/);
  assert.equal(snapshots[0].cache?.cachedTokens, 1200);

  // Negative prompt injects NO <relevant_memory> tag at all
  ctx.task.prompt = '什么是 TCP 三次握手？';
  let capturedNegativeUserContent = '';
  await new PersonalAgentAdapter({
    memories: repos.memories,
    profileMemory,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => {
      const lastMsg = opts.messages?.at(-1);
      capturedNegativeUserContent = typeof lastMsg?.content === 'string' ? lastMsg.content : '';
      return {
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'm2', text: 'TCP 3-way handshake.' };
        })(),
      };
    },
  }).run(ctx);
  assert.equal(formatRelevantMemoryBlock([]), '');
  assert.doesNotMatch(capturedNegativeUserContent, /<relevant_memory>/);

  // PluginAgent end-to-end isolation: no L0, no L1, and no profileMemory tools
  const { ctx: subCtx } = fixture(t, 'personal');
  subCtx.persona = { ...persona, enabledTools: ['remember', 'search_personal_archive', 'propose_profile_memory'] };
  subCtx.pluginAgent = {
    id: 'plugin:test:agent:worker',
    slug: 'worker',
    name: 'Worker',
    description: 'Tool worker',
    systemPrompt: 'Subagent tool worker.',
    enabledTools: ['remember', 'search_personal_archive', 'propose_profile_memory'],
    enabled: true,
    source: 'plugin',
    pluginId: 'test',
    createdAt: 1,
    updatedAt: 1,
  };
  subCtx.task.prompt = '请在 l2y 仓库中做一次代码审查';
  let subInstructions = '';
  let subUserContent = '';
  let subToolNames: string[] = [];
  await new PersonalAgentAdapter({
    memories: repos.memories,
    profileMemory,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => {
      subInstructions = String(opts.instructions ?? '');
      const lastMsg = opts.messages?.at(-1);
      subUserContent = typeof lastMsg?.content === 'string' ? lastMsg.content : '';
      subToolNames = Object.keys(opts.tools ?? {});
      return {
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'sub', text: 'sub ok' };
        })(),
      };
    },
  }).run(subCtx);
  assert.doesNotMatch(subInstructions, /L0 用户静态画像/);
  assert.doesNotMatch(subUserContent, /<relevant_memory>/);
  assert.deepEqual(subToolNames, ['remember']);
});

test('routeCapsules runs SIWC preflight for chatgpt-oauth and falls back cleanly on preflight error', async (t) => {
  const { repos } = setupHarness(t);
  const capsules = makeTestCapsules();
  repos.settings.setMany({
    utilityAiProvider: 'chatgpt-oauth',
    utilityAiModel: 'gpt-5-mini',
  });

  let preflightCalls = 0;
  const res = await routeCapsules({
    prompt: '请帮我用 pnpm 检查 l2y 仓库',
    capsules,
    settings: repos.settings,
    siwc: {
      isProfileReadySync: () => true,
      getAccessToken: async (profileId: string) => {
        preflightCalls++;
        assert.equal(profileId, 'siwc:active');
        throw new Error('SIWC preflight failed');
      },
      getResponsesBaseUrl: () => 'https://example.com',
    } as never,
  });
  assert.equal(preflightCalls, 1);
  assert.equal(res.method, 'local_rules');
  assert.equal(res.fallbackReason, 'SIWC preflight failed');
  assert.ok(res.capsules.length > 0);
});
