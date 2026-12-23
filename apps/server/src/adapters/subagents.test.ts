import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import {
  PluginAgentSlugSchema,
  summarizeToolInput,
  type Persona,
  type PluginAgent,
} from '@l2y/shared';
import { ApprovalGate } from '../core/approvals.js';
import { ArtifactStore } from '../core/artifacts.js';
import { RoomEventBus } from '../core/events.js';
import { RoomHub } from '../core/hub.js';
import { resolvePersonalCapabilities } from '../core/personal-capabilities.js';
import { ProfileMemoryService } from '../core/profile-memory.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { McpManager } from '../mcp/manager.js';
import { AsyncSemaphore } from '../plugins/agent-runner.js';
import { PluginService } from '../plugins/service.js';
import { PersonalAgentAdapter } from './personal.js';
import { runSubAgent } from './personal/subagent-and-btw.js';
import { fixture } from './test-support.js';
import { AdapterRegistry } from './types.js';

function createTestEnv(t: test.TestContext, dbPath = ':memory:') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-subagents-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = {
    dataDir: dir,
    artifactsDir: path.join(dir, 'artifacts'),
    dbPath,
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test-model',
    defaultProvider: 'openai' as const,
  };
  fs.mkdirSync(config.artifactsDir, { recursive: true });
  const db = initDatabase(config);
  t.after(() => db.close());
  const repos = createRepositories(db);
  return { dir, config, db, repos };
}

function finish(unified: 'tool-calls' | 'stop', inputTokens = 2, outputTokens = 1) {
  return {
    type: 'finish' as const,
    finishReason: { unified, raw: unified },
    usage: {
      inputTokens: { total: inputTokens, noCache: inputTokens, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: outputTokens, text: outputTokens, reasoning: 0 },
    },
  };
}

test('PluginAgentSlugSchema rejects built-in agent names', () => {
  for (const reserved of ['personal', 'codex', 'agy']) {
    const parsed = PluginAgentSlugSchema.safeParse(reserved);
    assert.equal(parsed.success, false);
  }
  assert.equal(PluginAgentSlugSchema.safeParse('review-auditor').success, true);
});

test('summarizeToolInput formats delegate_agent calls concisely', () => {
  assert.equal(
    summarizeToolInput({ role: '并发审查', task: '检查服务端竞态条件', tools: ['read_file', 'search_text'] }, 'delegate_agent'),
    '[并发审查] 检查服务端竞态条件 (2 工具)',
  );
  assert.equal(
    summarizeToolInput({ task: '快速检查' }, 'delegate_agent'),
    '[临时子智能体] 快速检查',
  );
  assert.equal(
    summarizeToolInput({ agent: '@audit-bot', task: '运行审计' }, 'delegate_agent'),
    '@audit-bot 运行审计',
  );
});

test('ephemeral subagent inherits parent model, isolates context, defaults to read-only tools, and never leaks L0/L1', async (t) => {
  const { dir, repos } = createTestEnv(t);
  const { ctx, events, workspacePath } = fixture(t, 'personal');

  const profileDir = path.join(dir, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, 'core.md'), '# L0 Secret Profile\nOnly for main agent.');
  fs.writeFileSync(
    path.join(profileDir, 'capsules.json'),
    JSON.stringify([
      {
        id: 'cap-1',
        title: 'l2y',
        triggers: ['l2y', '审查'],
        summary: 'L1 private capsule',
        body: 'Should never enter subagent context.',
      },
    ]),
  );
  repos.settings.setMany({ profileMemoryEnabled: '1', profileMemoryDir: profileDir });
  const profileMemory = new ProfileMemoryService({
    dataDir: dir,
    settings: repos.settings,
    env: {},
  });

  ctx.persona = {
    id: 'p-main',
    name: 'Main',
    systemPrompt: 'Parent system prompt.',
    provider: 'openai',
    model: 'parent-gpt-5',
    baseUrl: 'https://parent.example/v1',
    reasoningEffort: 'high',
    temperature: 0.3,
    enabledTools: ['delegate_agent', 'read_file', 'search_text', 'write_file', 'run_command', 'ask_question'],
    createdAt: 1,
    updatedAt: 1,
  };
  ctx.history = [
    {
      id: 'h1',
      roomId: ctx.task.roomId,
      senderType: 'user',
      senderName: '主人',
      content: 'ROOM_HISTORY_SECRET_TOKEN',
      artifactIds: [],
      createdAt: 1,
    },
  ];
  fs.writeFileSync(path.join(workspacePath, 'sample.txt'), 'hello-subagent');

  const seenPersonas: Array<Persona | undefined> = [];
  let subInstructions = '';
  let subPromptText = '';
  let subToolNames: string[] = [];

  const parentModel = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          {
            type: 'tool-call',
            toolName: 'delegate_agent',
            toolCallId: 'del-iso',
            input: JSON.stringify({
              role: '只读研究员',
              task: '审查 l2y sample.txt',
              instructions: 'Only report facts from sample.txt.',
              context: 'Check exact greeting.',
            }),
          },
          finish('tool-calls'),
        ]),
      },
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'p-end' },
          { type: 'text-delta', id: 'p-end', delta: 'Synthesized.' },
          { type: 'text-end', id: 'p-end' },
          finish('stop'),
        ]),
      },
    ],
  });

  const subModel = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 's-1' },
          { type: 'text-delta', id: 's-1', delta: 'Found hello-subagent.' },
          { type: 'text-end', id: 's-1' },
          finish('stop', 120, 30),
        ]),
      },
    ],
  });

  await new PersonalAgentAdapter({
    memories: repos.memories,
    profileMemory,
    resolveModel: (persona) => {
      seenPersonas.push(persona);
      return persona?.id?.startsWith('subagent:') ? subModel : parentModel;
    },
  }).run(ctx);

  const subPersona = seenPersonas.find((p) => p?.id?.startsWith('subagent:'));
  assert.ok(subPersona);
  assert.equal(subPersona.provider, 'openai');
  assert.equal(subPersona.model, 'parent-gpt-5');
  assert.equal(subPersona.baseUrl, 'https://parent.example/v1');
  assert.equal(subPersona.reasoningEffort, 'high');
  assert.equal(subPersona.temperature, 0.3);

  const firstSubCall = subModel.doStreamCalls[0];
  subToolNames = (firstSubCall.tools ?? []).map((item) => item.name).sort();
  assert.deepEqual(subToolNames, ['read_file', 'search_text']);
  assert.equal(subToolNames.includes('write_file'), false);
  assert.equal(subToolNames.includes('run_command'), false);
  assert.equal(subToolNames.includes('delegate_agent'), false);
  assert.equal(subToolNames.includes('ask_question'), false);

  const serializedPrompt = JSON.stringify(firstSubCall.prompt);
  subInstructions = serializedPrompt;
  subPromptText = serializedPrompt;
  assert.doesNotMatch(subPromptText, /ROOM_HISTORY_SECRET_TOKEN/);
  assert.doesNotMatch(subInstructions, /L0 Secret Profile/);
  assert.doesNotMatch(subInstructions, /Should never enter subagent context/);
  assert.match(subInstructions, /Only report facts from sample\.txt\./);
  assert.match(subPromptText, /Check exact greeting\./);

  const delEnd = events.find((e) => e.type === 'tool_end' && e.toolName === 'delegate_agent');
  assert.ok(delEnd && delEnd.type === 'tool_end');
  assert.equal(delEnd.isError, false);
  assert.match(delEnd.outputSummary, /Sub-Agent: 只读研究员/);
  assert.match(delEnd.outputSummary, /tokens=150 \(in=120, out=30\)/);
  assert.match(delEnd.outputSummary, /Found hello-subagent\./);
});

test('ephemeral subagent narrows explicit tools, blocks forbidden/unauthorized tools, and propagates parent approvals', async (t) => {
  const { ctx, events, workspacePath } = fixture(t, 'personal');
  ctx.persona = {
    id: 'p-narrow',
    name: 'Coordinator',
    systemPrompt: 'Coordinate work.',
    provider: 'openai',
    model: 'parent-model',
    enabledTools: ['delegate_agent', 'read_file', 'write_file'],
    createdAt: 1,
    updatedAt: 1,
  };

  for (const approved of [true, false]) {
    const targetFile = approved ? 'approved.txt' : 'denied.txt';
    const subModel = new MockLanguageModelV4({
      doStream: [
        {
          stream: convertArrayToReadableStream([
            {
              type: 'tool-call',
              toolName: 'write_file',
              toolCallId: `w-${approved}`,
              input: JSON.stringify({ path: targetFile, content: 'from-temp-subagent' }),
            },
            finish('tool-calls'),
          ]),
        },
        {
          stream: convertArrayToReadableStream([
            { type: 'text-start', id: 's' },
            { type: 'text-delta', id: 's', delta: approved ? 'wrote file' : 'write denied' },
            { type: 'text-end', id: 's' },
            finish('stop'),
          ]),
        },
      ],
    });
    const parentModel = new MockLanguageModelV4({
      doStream: [
        {
          stream: convertArrayToReadableStream([
            {
              type: 'tool-call',
              toolName: 'delegate_agent',
              toolCallId: `del-${approved}`,
              input: JSON.stringify({
                role: 'Writer',
                task: `Create ${targetFile}`,
                tools: ['write_file', 'run_command', 'delegate_agent', 'ask_question'],
              }),
            },
            finish('tool-calls'),
          ]),
        },
        {
          stream: convertArrayToReadableStream([
            { type: 'text-start', id: 'p' },
            { type: 'text-delta', id: 'p', delta: 'done' },
            { type: 'text-end', id: 'p' },
            finish('stop'),
          ]),
        },
      ],
    });

    const seenDescriptions: string[] = [];
    ctx.requestApproval = async (req) => {
      seenDescriptions.push(req.description);
      return approved;
    };

    await new PersonalAgentAdapter({
      resolveModel: (selected) => (selected?.id?.startsWith('subagent:') ? subModel : parentModel),
    }).run(ctx);

    const subTools = (subModel.doStreamCalls[0].tools ?? []).map((item) => item.name);
    assert.deepEqual(subTools, ['write_file']);
    assert.equal(seenDescriptions.length, 1);
    assert.match(seenDescriptions[0], /^\[子智能体: Writer\] /);
    assert.equal(fs.existsSync(path.join(workspacePath, targetFile)), approved);
  }

  assert.ok(events.some((e) => e.type === 'tool_output' && e.output.includes('权限收窄')));
});

test('runSubAgent strictly forbids recursive nesting regardless of depth or pluginAgent', async (t) => {
  const { ctx } = fixture(t, 'personal');
  const mcpManager = new McpManager();
  t.after(() => mcpManager.closeAll());
  const semaphore = new AsyncSemaphore(2);
  const pluginAgent: PluginAgent = {
    id: 'plugin:p:agent:a',
    slug: 'p-a',
    name: 'Plugin A',
    description: '',
    systemPrompt: 'hi',
    enabledTools: [],
    enabled: true,
    source: 'plugin',
    pluginId: 'p',
    createdAt: 1,
    updatedAt: 1,
  };

  await assert.rejects(
    () =>
      runSubAgent({
        options: {},
        mcpManager,
        parentCtx: ctx,
        parentToolCtx: { workspacePath: ctx.task.workspacePath, requestApproval: async () => false },
        parentSkills: [],
        parentMcpTools: [],
        availablePluginAgents: [],
        semaphore,
        depth: 1,
        input: { role: 'Grandchild', task: 'forbidden' },
        onMutation: () => {},
        onAbort: () => {},
      }),
    /nested sub-agents/i,
  );

  await assert.rejects(
    () =>
      runSubAgent({
        options: {},
        mcpManager,
        parentCtx: { ...ctx, pluginAgent },
        parentToolCtx: { workspacePath: ctx.task.workspacePath, requestApproval: async () => false },
        parentSkills: [],
        parentMcpTools: [],
        availablePluginAgents: [],
        semaphore,
        depth: 0,
        input: { role: 'Nested', task: 'forbidden' },
        onMutation: () => {},
        onAbort: () => {},
      }),
    /nested sub-agents/i,
  );
});

test('parallel ephemeral subagents obey bounded concurrency and accumulate usage without overwriting parent contextUsed', async (t) => {
  const { ctx, events } = fixture(t, 'personal');
  ctx.persona = {
    id: 'p-par',
    name: 'Parallel',
    systemPrompt: 'Coordinate parallel checks.',
    provider: 'openai',
    model: 'parent-model',
    enabledTools: ['delegate_agent'],
    createdAt: 1,
    updatedAt: 1,
  };

  const parentModel = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          { type: 'tool-call', toolName: 'delegate_agent', toolCallId: 'd1', input: JSON.stringify({ role: 'R1', task: 't1', tools: [] }) },
          { type: 'tool-call', toolName: 'delegate_agent', toolCallId: 'd2', input: JSON.stringify({ role: 'R2', task: 't2', tools: [] }) },
          { type: 'tool-call', toolName: 'delegate_agent', toolCallId: 'd3', input: JSON.stringify({ role: 'R3', task: 't3', tools: [] }) },
          { type: 'tool-call', toolName: 'delegate_agent', toolCallId: 'd4', input: JSON.stringify({ role: 'R4', task: 't4', tools: [] }) },
          finish('tool-calls', 100, 20),
        ]),
      },
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'pf' },
          { type: 'text-delta', id: 'pf', delta: 'All 4 summarized.' },
          { type: 'text-end', id: 'pf' },
          finish('stop', 150, 30),
        ]),
      },
    ],
  });

  let active = 0;
  let peak = 0;
  const subModel = new MockLanguageModelV4({
    doStream: async () => {
      active += 1;
      peak = Math.max(peak, active);
      return {
        stream: new ReadableStream({
          async start(controller) {
            await new Promise((resolve) => setTimeout(resolve, 40));
            controller.enqueue({ type: 'text-start', id: 's' });
            controller.enqueue({ type: 'text-delta', id: 's', delta: 'checked' });
            controller.enqueue({ type: 'text-end', id: 's' });
            controller.enqueue(finish('stop', 50, 10));
            active -= 1;
            controller.close();
          },
        }),
      };
    },
  });

  await new PersonalAgentAdapter({
    maxConcurrentSubagents: 2,
    resolveModel: (selected) => (selected?.id?.startsWith('subagent:') ? subModel : parentModel),
  }).run(ctx);

  assert.equal(peak, 2);
  assert.equal(active, 0);
  const completedDelegates = events.filter((e) => e.type === 'tool_end' && e.toolName === 'delegate_agent' && !e.isError);
  assert.equal(completedDelegates.length, 4);
  assert.ok(events.some((e) => e.type === 'tool_output' && e.output.includes('排队等待并发槽位')));

  const lastUsage = [...events].reverse().find((e): e is Extract<typeof e, { type: 'usage_updated' }> => e.type === 'usage_updated');
  assert.ok(lastUsage);
  // 4 subagents (50+10 each = 240) + parent step 1 (100+20=120) + parent step 2 (150+30=180) = 540
  assert.equal(lastUsage.usage.totalTokens, 540);
  assert.equal(lastUsage.usage.contextUsed, 180);
});

test('cancelling parent AbortController stops active and queued subagents and releases slots', async (t) => {
  const { ctx, events } = fixture(t, 'personal');
  const controller = new AbortController();
  ctx.signal = controller.signal;
  ctx.persona = {
    id: 'p-cancel',
    name: 'Parent',
    systemPrompt: 'Coordinate.',
    provider: 'openai',
    model: 'parent-model',
    enabledTools: ['delegate_agent'],
    createdAt: 1,
    updatedAt: 1,
  };

  const parentModel = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          { type: 'tool-call', toolName: 'delegate_agent', toolCallId: 'c1', input: JSON.stringify({ role: 'A', task: 'wait', tools: [] }) },
          { type: 'tool-call', toolName: 'delegate_agent', toolCallId: 'c2', input: JSON.stringify({ role: 'B', task: 'wait', tools: [] }) },
          finish('tool-calls'),
        ]),
      },
    ],
  });

  let active = 0;
  let releasedAfterAbort = 0;
  const subModel = new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => {
      active += 1;
      return {
        stream: new ReadableStream({
          start(streamController) {
            streamController.enqueue({ type: 'text-start', id: 's' });
            streamController.enqueue({ type: 'text-delta', id: 's', delta: 'working' });
            const onAbort = () => {
              active -= 1;
              releasedAfterAbort += 1;
              streamController.error(abortSignal?.reason ?? new Error('cancelled'));
            };
            if (abortSignal?.aborted) {
              onAbort();
            } else {
              abortSignal?.addEventListener('abort', onAbort, { once: true });
            }
          },
        }),
      };
    },
  });

  const runPromise = new PersonalAgentAdapter({
    maxConcurrentSubagents: 1,
    resolveModel: (selected) => (selected?.id?.startsWith('subagent:') ? subModel : parentModel),
  }).run(ctx);

  await t.waitFor(() => assert.ok(events.some((e) => e.type === 'tool_output' && e.output.includes('排队等待并发槽位'))));
  controller.abort(new Error('user stopped'));
  await runPromise.catch(() => {});

  assert.equal(active, 0);
  assert.equal(releasedAfterAbort, 1);
  assert.equal(events.some((e) => e.type === 'completed'), false);
});

test('legacy SQLite custom_agents rows are preserved untouched yet ignored by runtime, hub, and delegate_agent', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-legacy-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'legacy.sqlite');

  // Seed a legacy database with custom_agents table and an enabled row before running initDatabase.
  const seedDb = new Database(dbPath);
  seedDb.exec(`
    CREATE TABLE custom_agents (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      system_prompt TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO custom_agents (id, slug, name, system_prompt, enabled, created_at, updated_at)
    VALUES ('legacy-id', 'legacy-bot', 'Legacy Bot', 'Legacy prompt', 1, 100, 100);
  `);
  seedDb.close();

  const config = {
    dataDir: dir,
    artifactsDir: path.join(dir, 'artifacts'),
    dbPath,
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test-model',
    defaultProvider: 'openai' as const,
  };
  fs.mkdirSync(config.artifactsDir, { recursive: true });
  const db = initDatabase(config);
  t.after(() => db.close());
  const repos = createRepositories(db);

  // Legacy data must remain untouched.
  const legacyRows = db.prepare('SELECT id, slug, name FROM custom_agents').all() as Array<{ id: string; slug: string; name: string }>;
  assert.deepEqual(legacyRows, [{ id: 'legacy-id', slug: 'legacy-bot', name: 'Legacy Bot' }]);

  // Capabilities ignore legacy custom_agents table completely.
  const caps = resolvePersonalCapabilities({ repos, dataDir: dir });
  assert.deepEqual(caps.pluginAgents, []);

  // RoomHub does not resolve @legacy-bot as a custom agent.
  const bus = new RoomEventBus();
  const approvals = new ApprovalGate(repos.approvals, bus);
  const artifacts = new ArtifactStore(config, repos.artifacts, bus);
  const adapters = new AdapterRegistry();
  adapters.register(
    new PersonalAgentAdapter({
      settings: repos.settings,
      resolveModel: () => new MockLanguageModelV4(),
      streamText: () => ({
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'm', text: 'normal personal reply' } as never;
        })(),
      }),
    }),
  );
  const hub = new RoomHub(repos, bus, approvals, artifacts, adapters);
  const room = repos.rooms.create({ title: 'LegacyRoom' }, 'default-personal');
  const { task } = hub.dispatchMessage(room.id, {
    content: '@legacy-bot 你好',
    inputArtifactIds: [],
  });
  assert.equal(task.customAgentId, undefined);
  assert.equal(task.agent, 'personal');
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  // delegate_agent({ agent: 'legacy-bot' }) fails cleanly.
  const { ctx, events } = fixture(t, 'personal');
  ctx.persona = {
    id: 'p-leg',
    name: 'Main',
    systemPrompt: 'Main',
    provider: 'openai',
    model: 'm',
    enabledTools: ['delegate_agent'],
    createdAt: 1,
    updatedAt: 1,
  };
  await new PersonalAgentAdapter({
    plugins: repos.plugins,
    resolveModel: () =>
      new MockLanguageModelV4({
        doStream: [
          {
            stream: convertArrayToReadableStream([
              { type: 'tool-call', toolName: 'delegate_agent', toolCallId: 'del-leg', input: JSON.stringify({ agent: 'legacy-bot', task: 'hi' }) },
              finish('tool-calls'),
            ]),
          },
          {
            stream: convertArrayToReadableStream([
              { type: 'text-start', id: 'p' },
              { type: 'text-delta', id: 'p', delta: 'handled error' },
              { type: 'text-end', id: 'p' },
              finish('stop'),
            ]),
          },
        ],
      }),
  }).run(ctx);
  const errEnd = events.find((e) => e.type === 'tool_end' && e.toolName === 'delegate_agent');
  assert.ok(errEnd && errEnd.type === 'tool_end');
  assert.equal(errEnd.isError, true);
  assert.match(errEnd.outputSummary, /not found or is disabled/);
});

test('direct @plugin-agent supports steering while omitting ask_question, context snapshots, and promptCacheKey', async (t) => {
  const { dir, repos } = createTestEnv(t);
  const pluginDir = path.join(dir, 'steer-plugin');
  fs.mkdirSync(path.join(pluginDir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'agents', 'reviewer.md'), 'Review directly.');
  fs.writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'st',
      name: 'Steer Plugin',
      version: '0.1.0',
      contributes: {
        agents: [{ id: 'reviewer', name: 'Reviewer', promptPath: 'agents/reviewer.md', allowedTools: ['read_file'] }],
      },
    }),
  );
  const pluginService = new PluginService({ plugins: repos.plugins, skills: repos.skills, dataDir: dir });
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const preview = pluginService.preview({ sourceDir: pluginDir, workspacePath: ws });
  await pluginService.installOrUpdate({ sourceDir: pluginDir, expectedDigest: preview.digest });
  await pluginService.setActivation('st', {
    workspacePath: ws,
    enabled: true,
    grants: {
      grantedTools: ['read_file'],
      authorizedMcpIds: [],
      grantedEvents: [],
      mcpHostBindings: {},
      mcpEnvBindings: {},
      mcpHeaderBindings: {},
    },
  });

  const pluginAgent = resolvePersonalCapabilities({
    workspacePath: ws,
    repos: { plugins: repos.plugins, skills: repos.skills },
    dataDir: dir,
  }).pluginAgents[0];
  assert.ok(pluginAgent);

  const { ctx, events } = fixture(t, 'personal');
  ctx.task.workspacePath = ws;
  ctx.persona = {
    id: 'p-base',
    name: 'Base',
    systemPrompt: 'Base prompt',
    provider: 'openai',
    model: 'gpt-4o-mini',
    enabledTools: ['ask_question', 'read_file'],
    createdAt: 1,
    updatedAt: 1,
  };
  ctx.pluginAgent = pluginAgent;

  let snapshotCalled = false;
  let seenTools: string[] = [];
  let seenOpenAiOptions: unknown;
  let releaseStream!: () => void;
  let notifyReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    notifyReady = resolve;
  });

  let callIdx = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const idx = callIdx++;
      if (idx === 0) {
        return {
          stream: new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: 'text-start', id: 'd1' });
              controller.enqueue({ type: 'text-delta', id: 'd1', delta: 'initial' });
              notifyReady();
              await new Promise<void>((resolve) => {
                releaseStream = resolve;
              });
              controller.enqueue({ type: 'text-end', id: 'd1' });
              controller.enqueue(finish('stop', 4, 2));
              controller.close();
            },
          }),
        };
      }
      return {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'd2' },
          { type: 'text-delta', id: 'd2', delta: 'steered reply' },
          { type: 'text-end', id: 'd2' },
          finish('stop', 6, 3),
        ]),
      };
    },
  });

  const adapter = new PersonalAgentAdapter({
    plugins: repos.plugins,
    skills: repos.skills,
    dataDir: dir,
    resolveModel: () => model,
    onContextSnapshot: () => {
      snapshotCalled = true;
    },
  });
  const runPromise = adapter.run(ctx);
  await ready;
  await t.waitFor(() =>
    assert.ok(events.some((e) => e.type === 'text_delta' && e.delta === 'initial')),
  );
  const steerRes = await adapter.steer(ctx.task.id, {
    prompt: '补充关注边界条件',
    inputArtifacts: [],
  });
  assert.equal(steerRes.steered, true);
  releaseStream();
  await runPromise;

  assert.equal(await steerRes.delivery, 'delivered');
  assert.equal(snapshotCalled, false);

  const spyAdapter = new PersonalAgentAdapter({
    plugins: repos.plugins,
    skills: repos.skills,
    dataDir: dir,
    resolveModel: () => model,
    onContextSnapshot: () => {
      snapshotCalled = true;
    },
    streamText: (opts) => {
      seenTools = Object.keys(opts.tools ?? {});
      seenOpenAiOptions = opts.providerOptions?.openai;
      return {
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 's', text: 'ok' } as never;
        })(),
      };
    },
  });
  await spyAdapter.run(ctx);
  assert.equal(seenTools.includes('ask_question'), false);
  assert.equal(seenTools.includes('read_file'), true);
  assert.equal(seenOpenAiOptions, undefined);
  assert.equal(snapshotCalled, false);
});
