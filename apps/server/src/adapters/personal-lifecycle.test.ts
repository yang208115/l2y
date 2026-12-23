import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { streamText } from 'ai';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import type { PersonalRuntimeContextSnapshot } from '../core/context-analysis.js';
import { ApprovalGate } from '../core/approvals.js';
import { ArtifactStore } from '../core/artifacts.js';
import { RoomEventBus } from '../core/events.js';
import { RoomHub } from '../core/hub.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { PersonalAgentAdapter } from './personal.js';
import { AdapterRegistry } from './types.js';
import { setup, toolModel } from './personal.test-helpers.js';

test('PersonalAgentAdapter emits newSegment when consecutive steps both emit text without intervening tools or reasoning', async (t) => {
  const stepUsage = {
    inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 2, text: 2, reasoning: 0 },
  };
  const dummyModel = new MockLanguageModelV4();

  // 1. Consecutive text-emitting steps separated by finish-step emit newSegment on the second step's first delta.
  {
    const { ctx, events } = setup(t);
    const adapter = new PersonalAgentAdapter({
      resolveModel: () => dummyModel,
      streamText: () => ({
        fullStream: (async function* () {
          yield { type: 'text-start', id: 's1' } as never;
          yield { type: 'text-delta', id: 's1', text: 'step1 ' } as never;
          yield { type: 'text-delta', id: 's1', text: 'progress' } as never;
          yield { type: 'finish-step', finishReason: 'stop', usage: stepUsage } as never;
          yield { type: 'text-start', id: 's2' } as never;
          yield { type: 'text-delta', id: 's2', text: 'final ' } as never;
          yield { type: 'text-delta', id: 's2', text: 'answer' } as never;
          yield { type: 'finish-step', finishReason: 'stop', usage: stepUsage } as never;
          yield { type: 'finish', finishReason: 'stop', totalUsage: stepUsage } as never;
        })(),
      }),
    });

    await adapter.run(ctx);
    assert.deepEqual(
      events.filter((e) => e.type === 'text_delta'),
      [
        { type: 'text_delta', delta: 'step1 ' },
        { type: 'text_delta', delta: 'progress' },
        { type: 'text_delta', delta: 'final ', newSegment: true },
        { type: 'text_delta', delta: 'answer' },
      ],
    );
  }

  // 2. tool-call -> finish-step -> text-delta does NOT emit newSegment because the tool already separates segments.
  {
    const { ctx, events } = setup(t, ['read_file']);
    const adapter = new PersonalAgentAdapter({
      resolveModel: () => dummyModel,
      streamText: () => ({
        fullStream: (async function* () {
          yield { type: 'tool-call', toolCallId: 'c1', toolName: 'read_file', input: { path: 'a' } } as never;
          yield { type: 'tool-result', toolCallId: 'c1', toolName: 'read_file', output: 'ok' } as never;
          yield { type: 'finish-step', finishReason: 'tool-calls', usage: stepUsage } as never;
          yield { type: 'text-start', id: 's1' } as never;
          yield { type: 'text-delta', id: 's1', text: 'after tool' } as never;
          yield { type: 'finish-step', finishReason: 'stop', usage: stepUsage } as never;
          yield { type: 'finish', finishReason: 'stop', totalUsage: stepUsage } as never;
        })(),
      }),
    });

    await adapter.run(ctx);
    assert.deepEqual(
      events.filter((e) => e.type === 'text_delta'),
      [{ type: 'text_delta', delta: 'after tool' }],
    );
  }
});

test('multi-step tool context snapshot uses pre-step messages before adding step outputTokens', async (t) => {
  const { ctx } = setup(t, ['read_file']);
  fs.writeFileSync(path.join(ctx.task.workspacePath, 'note.txt'), 'tiny note', 'utf8');
  const snapshots: PersonalRuntimeContextSnapshot[] = [];

  const model = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'huge-0' },
          { type: 'text-delta', id: 'huge-0', delta: 'A'.repeat(4000) },
          { type: 'text-end', id: 'huge-0' },
          {
            type: 'tool-call',
            toolName: 'read_file',
            toolCallId: 'rf-snap',
            input: JSON.stringify({ path: 'note.txt' }),
          },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
            usage: {
              inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 40, text: 40, reasoning: 0 },
            },
          },
        ]),
      },
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'final-1' },
          { type: 'text-delta', id: 'final-1', delta: 'ok' },
          { type: 'text-end', id: 'final-1' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 180, noCache: 180, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 30, text: 30, reasoning: 0 },
            },
          },
        ]),
      },
    ],
  });

  await new PersonalAgentAdapter({
    resolveModel: () => model,
    onContextSnapshot: (_roomId, snapshot) => snapshots.push(snapshot),
  }).run(ctx);

  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[0].usedTokens, 140);
  assert.equal(snapshots[1].usedTokens, 210);
  const sum0 = snapshots[0].categories.reduce((acc, item) => acc + item.tokens, 0);
  const sum1 = snapshots[1].categories.reduce((acc, item) => acc + item.tokens, 0);
  assert.equal(sum0, 140);
  assert.equal(sum1, 210);
  // Step 0 snapshot runs at finish-step (before onStepEnd commits the 4000-char assistant message),
  // so messages must NOT be inflated by that 4000-char output on top of stepUsage.outputTokens.
  const msg0 = snapshots[0].categories.find((c) => c.key === 'messages')?.tokens ?? 0;
  const msg1 = snapshots[1].categories.find((c) => c.key === 'messages')?.tokens ?? 0;
  assert.ok(msg0 < 70, `expected step 0 messages < 70 (no double-counted 4000-char output), got ${msg0}`);
  assert.ok(msg1 > msg0, `expected step 1 messages (${msg1}) to reflect committed step 0 output over step 0 (${msg0})`);
});

test('attempt usage deduplicates finish-step vs finish.totalUsage and falls back on empty step usage', async (t) => {
  const dummyModel = new MockLanguageModelV4();

  // Case A: Both finish-step and finish report usage -> count finish-step once (15, not 30).
  {
    const { ctx, events } = setup(t);
    const usage = {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    };
    const snapshots: PersonalRuntimeContextSnapshot[] = [];
    await new PersonalAgentAdapter({
      resolveModel: () => dummyModel,
      onContextSnapshot: (_roomId, s) => snapshots.push(s),
      streamText: () => ({
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'a', text: 'hi' } as never;
          yield { type: 'finish-step', finishReason: 'stop', usage } as never;
          yield { type: 'finish', finishReason: 'stop', totalUsage: usage } as never;
        })(),
      }),
    }).run(ctx);

    const usageEvents = events.filter(
      (e): e is Extract<typeof e, { type: 'usage_updated' }> => e.type === 'usage_updated',
    );
    assert.equal(usageEvents.length, 1);
    assert.equal(usageEvents[0].usage.totalTokens, 15);
    assert.equal(usageEvents[0].usage.contextUsed, 15);
    assert.equal(snapshots.length, 1);
  }

  // Case B: finish-step reports zero usage, finish reports valid totalUsage -> fallback to totalUsage.
  {
    const { ctx, events } = setup(t);
    const zeroUsage = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    };
    const totalUsage = {
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
    };
    const snapshots: PersonalRuntimeContextSnapshot[] = [];
    await new PersonalAgentAdapter({
      resolveModel: () => dummyModel,
      onContextSnapshot: (_roomId, s) => snapshots.push(s),
      streamText: () => ({
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'b', text: 'hi' } as never;
          yield { type: 'finish-step', finishReason: 'stop', usage: zeroUsage } as never;
          yield { type: 'finish', finishReason: 'stop', totalUsage } as never;
        })(),
      }),
    }).run(ctx);

    const usageEvents = events.filter(
      (e): e is Extract<typeof e, { type: 'usage_updated' }> => e.type === 'usage_updated',
    );
    assert.equal(usageEvents.length, 1);
    assert.equal(usageEvents[0].usage.totalTokens, 20);
    assert.equal(usageEvents[0].usage.contextUsed, 20);
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].usedTokens, 20);
  }
});

test('ask_question suppresses retry on subsequent disconnect and RoomHub skips auto-handoff', async (t) => {
  // 1. Adapter refuses to retry a retryable error after questions_asked was emitted.
  {
    const { ctx, events } = setup(t, ['ask_question']);
    let directAttempts = 0;
    const realAdapter = new PersonalAgentAdapter({
      resolveModel: () => new MockLanguageModelV4(),
      retryBaseDelayMs: 0,
      streamText: (opts) => {
        directAttempts++;
        return {
          fullStream: (async function* () {
            await opts.tools!.ask_question!.execute!(
              { questions: [{ question: 'Pick one', options: ['A', 'B'], isMultiSelect: false }] },
              { toolCallId: 'q-real', messages: [], context: undefined },
            );
            throw Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
          })(),
        };
      },
    });
    await assert.rejects(() => realAdapter.run(ctx), /other side closed/);
    assert.equal(directAttempts, 1);
    assert.equal(events.some((e) => e.type === 'questions_asked'), true);
  }

  // 2. RoomHub does not trigger trailing @codex auto-handoff when ask_question was emitted.
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-ask-no-handoff-'));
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
    const bus = new RoomEventBus();
    const approvals = new ApprovalGate(repos.approvals, bus);
    const artifacts = new ArtifactStore(config, repos.artifacts, bus);
    const adapters = new AdapterRegistry();
    let codexRuns = 0;
    adapters.register({
      kind: 'personal',
      healthCheck: async () => ({ kind: 'personal', ok: true }),
      cancel: async () => {},
      run: async (runCtx) => {
        runCtx.emit({
          type: 'questions_asked',
          prompt: {
            toolCallId: 'q-hub',
            questions: [{ question: 'Proceed?', options: ['Yes', 'No'], isMultiSelect: false }],
          },
        });
        runCtx.emit({ type: 'completed', finalText: '请确认后再继续\n@codex check this' });
      },
    });
    adapters.register({
      kind: 'codex',
      healthCheck: async () => ({ kind: 'codex', ok: true }),
      cancel: async () => {},
      run: async () => {
        codexRuns++;
      },
    });
    const hub = new RoomHub(repos, bus, approvals, artifacts, adapters);
    const room = repos.rooms.create(
      { title: 'AskNoHandoff', workspacePath: dir, participants: ['personal', 'codex'] },
      'default-personal',
    );
    hub.dispatchMessage(room.id, { content: '帮我决策', targetAgent: 'personal', inputArtifactIds: [] });
    await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
    assert.equal(codexRuns, 0);
  }
});

for (const { delegated, plugin, timeout } of [
  { delegated: false, plugin: true, timeout: true },
  { delegated: true, plugin: true, timeout: true },
  { delegated: true, plugin: false, timeout: false },
  { delegated: true, plugin: false, timeout: true },
]) {
  const scenario = `${delegated ? 'delegated' : 'main'} ${plugin ? 'plugin timeout' : timeout ? 'ephemeral timeout' : 'ephemeral SDK abort'}`;
  test(`${scenario} rejects the personal turn without completing`, { timeout: 5000 }, async (t) => {
    const { ctx, events, workspacePath } = setup(t, ['delegate_agent']);
    const db = initDatabase({
      dataDir: workspacePath, artifactsDir: workspacePath, dbPath: ':memory:',
      host: '127.0.0.1', port: 4321, defaultModel: 'test', defaultProvider: 'openai',
    });
    t.after(() => db.close());
    const { plugins, skills } = createRepositories(db);
    let pluginAgentSlug: string | undefined;
    if (plugin) {
      const pluginDir = path.join(workspacePath, 'timeout-plugin');
      fs.mkdirSync(path.join(pluginDir, 'agents'), { recursive: true });
      fs.writeFileSync(path.join(pluginDir, 'agents', 'reviewer.md'), 'Review carefully.');
      fs.writeFileSync(
        path.join(pluginDir, 'plugin.json'),
        JSON.stringify({
          apiVersion: 1,
          id: 'tp',
          name: 'Timeout Plugin',
          version: '0.1.0',
          contributes: {
            agents: [{ id: 'reviewer', name: 'Reviewer', promptPath: 'agents/reviewer.md', allowedTools: [] }],
          },
        }),
      );
      const { PluginService } = await import('../plugins/service.js');
      const pluginService = new PluginService({ plugins, skills, dataDir: workspacePath });
      const preview = pluginService.preview({ sourceDir: pluginDir, workspacePath });
      await pluginService.installOrUpdate({ sourceDir: pluginDir, expectedDigest: preview.digest });
      await pluginService.setActivation('tp', { workspacePath, enabled: true });
      pluginAgentSlug = 'tp-reviewer';
      if (!delegated) {
        ctx.pluginAgent = {
          id: 'plugin:tp:agent:reviewer',
          slug: pluginAgentSlug,
          name: 'Reviewer',
          description: '',
          systemPrompt: 'Review carefully.',
          enabledTools: [],
          enabled: true,
          source: 'plugin',
          pluginId: 'tp',
          createdAt: 1,
          updatedAt: 1,
        };
      }
    }

    const parent = toolModel(
      'delegate_agent',
      pluginAgentSlug
        ? { agent: pluginAgentSlug, task: 'review' }
        : { role: 'Reviewer', task: 'review', tools: [] },
    );
    const adapter = new PersonalAgentAdapter({
      plugins,
      skills,
      dataDir: workspacePath,
      pluginAgentTimeoutMs: 50,
      subagentTimeoutMs: 50,
      resolveModel: (persona) => persona?.id === ctx.persona?.id ? parent : new MockLanguageModelV4(),
      streamText: (opts) => {
        // The SDK converts a rejected delegate_agent call into a tool-error part.
        if (opts.model === parent) return streamText(opts);
        return { fullStream: (async function* () {
          yield { type: 'text-delta', id: 'm', text: 'partial' } as const;
          if (timeout) {
            const signal = opts.abortSignal!;
            if (!signal.aborted) {
              await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
            }
            throw signal.reason;
          }
          yield { type: 'abort' } as const;
        })() };
      },
    });

    await assert.rejects(adapter.run(ctx), timeout ? /timed out/i : /aborted/i);
    assert.equal(ctx.signal.aborted, false);
    assert.ok(!events.some((event) => event.type === 'completed'));
    if (delegated) {
      assert.ok(events.some((e) => e.type === 'tool_end' && e.toolName === 'delegate_agent' && e.isError));
      assert.equal(parent.doStreamCalls.length, 1);
    }
  });
}
