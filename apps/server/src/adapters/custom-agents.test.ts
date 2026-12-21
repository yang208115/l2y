import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import { ZodError } from 'zod';
import { CreateCustomAgentInputSchema, type Persona } from '@l2y/shared';
import { ApprovalGate } from '../core/approvals.js';
import { ArtifactStore } from '../core/artifacts.js';
import { RoomEventBus } from '../core/events.js';
import { RoomHub } from '../core/hub.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createCustomAgentRoutes } from '../routes/custom-agents.js';
import { PersonalAgentAdapter } from './personal.js';
import { fixture } from './test-support.js';
import { AdapterRegistry } from './types.js';

function createTestEnv(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-agents-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = {
    dataDir: dir,
    artifactsDir: path.join(dir, 'artifacts'),
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test-model',
    defaultProvider: 'openai' as const,
  };
  fs.mkdirSync(config.artifactsDir, { recursive: true });
  const db = initDatabase(config);
  t.after(() => db.close());
  const repos = createRepositories(db);
  return { dir, config, repos };
}

test('CustomAgentSlugSchema rejects built-in agent names', () => {
  for (const reserved of ['personal', 'codex', 'agy']) {
    const parsed = CreateCustomAgentInputSchema.safeParse({
      slug: reserved,
      name: 'Reserved',
      systemPrompt: 'hi',
    });
    assert.equal(parsed.success, false);
  }
});

test('PersonalAgentAdapter delegates to CustomAgent via delegate_agent, prevents recursion, and propagates approvals', async (t) => {
  const { repos } = createTestEnv(t);
  const { ctx, events, workspacePath } = fixture(t, 'personal');

  const persona: Persona = {
    id: 'p1',
    name: 'Coordinator',
    systemPrompt: 'You coordinate work.',
    provider: 'openai',
    model: 'parent-model',
    enabledTools: ['delegate_agent', 'read_file'],
    createdAt: 1,
    updatedAt: 1,
  };
  ctx.persona = persona;

  repos.customAgents.create({
    slug: 'writer-bot',
    name: 'Writer Bot',
    description: 'Writes files cleanly',
    systemPrompt: 'Write requested file.',
    enabledTools: ['write_file', 'delegate_agent'],
    enabled: true,
  });

  const finish = (unified: 'tool-calls' | 'stop') => ({
    type: 'finish' as const,
    finishReason: { unified, raw: unified },
    usage: {
      inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
  });

  let callNum = 0;
  const subStreamModel = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          {
            type: 'tool-call',
            toolName: 'write_file',
            toolCallId: 'sub-w1',
            input: JSON.stringify({ path: 'note.txt', content: 'from-subagent' }),
          },
          finish('tool-calls'),
        ]),
      },
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 's' },
          { type: 'text-delta', id: 's', delta: 'Created note.txt' },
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
            toolCallId: 'del-1',
            input: JSON.stringify({
              agent: 'writer-bot',
              task: 'Create note.txt',
            }),
          },
          finish('tool-calls'),
        ]),
      },
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'p' },
          { type: 'text-delta', id: 'p', delta: 'All done.' },
          { type: 'text-end', id: 'p' },
          finish('stop'),
        ]),
      },
    ],
  });

  const approveSpy = t.mock.fn<typeof ctx.requestApproval>(async () => true);
  ctx.requestApproval = approveSpy;

  // Run with real streamText + MockLanguageModelV4 to exercise full sub-agent loop
  const realAdapter = new PersonalAgentAdapter({
    customAgents: repos.customAgents,
    resolveModel: () => {
      callNum++;
      return callNum === 1 ? parentModel : subStreamModel;
    },
  });

  await realAdapter.run(ctx);
  assert.equal(approveSpy.mock.callCount(), 1);
  assert.equal(fs.readFileSync(path.join(workspacePath, 'note.txt'), 'utf8'), 'from-subagent');

  const delegateEnd = events.find((e) => e.type === 'tool_end' && e.toolName === 'delegate_agent');
  assert.ok(delegateEnd && delegateEnd.type === 'tool_end');
  assert.equal(delegateEnd.isError, false);
  assert.match(delegateEnd.outputSummary, /Writer Bot/);
  assert.match(delegateEnd.outputSummary, /Created note\.txt/);
  assert.ok(events.some((e) => e.type === 'tool_output' && e.toolName === 'delegate_agent'));
  assert.equal(events.at(-1)?.type, 'completed');
  // Sub-agent model received write_file output, NOT delegate_agent
  assert.equal(subStreamModel.doStreamCalls.length, 2);
  const subTools = (subStreamModel.doStreamCalls[0].tools ?? []).map((item) => item.name);
  assert.equal(subTools.includes('write_file'), true);
  assert.equal(subTools.includes('delegate_agent'), false);
});

test('RoomHub routes @<custom-slug> directly to CustomAgent and persists customAgent.name', async (t) => {
  const { config, repos } = createTestEnv(t);
  const bus = new RoomEventBus();
  const approvals = new ApprovalGate(repos.approvals, bus);
  const artifacts = new ArtifactStore(config, repos.artifacts, bus);
  const adapters = new AdapterRegistry();

  const custom = repos.customAgents.create({
    slug: 'reviewer',
    name: '审查专家',
    avatar: '🔍',
    description: 'Code reviewer',
    systemPrompt: 'You are a strict code reviewer.',
    enabledTools: ['recall_memory'],
    enabled: true,
  });

  let seenCustomAgentId: string | undefined;
  let seenInstructions = '';

  adapters.register(
    new PersonalAgentAdapter({
      settings: repos.settings,
      memories: repos.memories,
      customAgents: repos.customAgents,
      resolveModel: () => new MockLanguageModelV4(),
      streamText: (opts) => {
        seenInstructions = String(opts.instructions);
        return {
          fullStream: (async function* () {
            yield { type: 'text-delta', id: 'm', text: 'Reviewed cleanly.' };
          })(),
        };
      },
    }),
  );

  // Spy via hub execution
  const hub = new RoomHub(repos, bus, approvals, artifacts, adapters);
  const room = repos.rooms.create({ title: 'CustomAgentRoom' }, 'default-personal');

  const { task } = hub.dispatchMessage(room.id, {
    content: '@reviewer 检查这段逻辑',
    inputArtifactIds: [],
  });
  seenCustomAgentId = task.customAgentId;
  assert.equal(seenCustomAgentId, custom.id);
  assert.equal(task.agent, 'personal');

  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  assert.match(seenInstructions, /You are a strict code reviewer\./);
  assert.match(seenInstructions, /Custom Agent: 审查专家 \(@reviewer\)/);

  const messages = repos.messages.listByRoom(room.id);
  const reply = messages.at(-1)!;
  assert.equal(reply.senderType, 'personal');
  assert.equal(reply.senderName, '审查专家');
  assert.equal(reply.content, 'Reviewed cleanly.');

  // CRUD routes
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ZodError) return c.json({ error: 'Validation failed' }, 400);
    return c.json({ error: err instanceof Error ? err.message : 'err' }, 500);
  });
  app.route('/api/custom-agents', createCustomAgentRoutes(repos.customAgents));

  const getRes = await app.request('/api/custom-agents');
  assert.equal(getRes.status, 200);
  const body = (await getRes.json()) as { agents: Array<{ id: string }> };
  assert.equal(body.agents.length, 1);

  const patchRes = await app.request(`/api/custom-agents/${custom.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '高级审查员' }),
  });
  assert.equal(patchRes.status, 200);
  assert.equal(repos.customAgents.getById(custom.id)?.name, '高级审查员');
});

test('Direct @custom-agent supports steering while omitting ask_question, context snapshots, and promptCacheKey', async (t) => {
  const { ctx, events } = fixture(t, 'personal');
  const persona: Persona = {
    id: 'p-base',
    name: 'Base',
    systemPrompt: 'Base prompt',
    provider: 'openai',
    model: 'gpt-4o-mini',
    enabledTools: ['ask_question', 'read_file'],
    createdAt: 1,
    updatedAt: 1,
  };
  ctx.persona = persona;
  ctx.customAgent = {
    id: 'ca-direct',
    slug: 'reviewer',
    name: 'Reviewer',
    description: 'Direct reviewer',
    systemPrompt: 'Review directly.',
    enabledTools: ['ask_question', 'read_file'],
    enabled: true,
    source: 'db',
    createdAt: 1,
    updatedAt: 1,
  };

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
              controller.enqueue({
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 2, text: 2, reasoning: 0 },
                },
              });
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
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 6, noCache: 6, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 3, text: 3, reasoning: 0 },
            },
          },
        ]),
      };
    },
  });

  const realAdapter = new PersonalAgentAdapter({
    resolveModel: () => model,
    onContextSnapshot: () => {
      snapshotCalled = true;
    },
  });

  const runPromise = realAdapter.run(ctx);
  await ready;
  await t.waitFor(() =>
    assert.ok(events.some((e) => e.type === 'text_delta' && e.delta === 'initial')),
  );
  const steerRes = await realAdapter.steer(ctx.task.id, {
    prompt: '补充关注边界条件',
    inputArtifacts: [],
  });
  assert.equal(steerRes.steered, true);
  releaseStream();
  await runPromise;

  assert.equal(await steerRes.delivery, 'delivered');
  assert.equal(snapshotCalled, false);

  // Also assert tool filtering & absent promptCacheKey via streamText spy.
  const spyAdapter = new PersonalAgentAdapter({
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
