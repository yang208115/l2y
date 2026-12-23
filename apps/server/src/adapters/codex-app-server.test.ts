import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  extractToolInputDetail,
  summarizeToolInput,
  type AgentEvent,
  type RoomStreamEvent,
} from '@l2y/shared';
import { RoomHub } from '../core/hub.js';
import { CodexAdapter } from './codex.js';
import { CodexStream } from './codex-stream.js';
import { fixture } from './test-support.js';
import { createRoomFixture, fakeAppServerScript } from './codex.test-helpers.js';

test('summarizeToolInput, extractToolInputDetail, and CodexStream format file_change arrays cleanly without [object Object]', () => {
  const rawChanges = [
    { path: 'docs/plugins.md', kind: { type: 'add' }, diff: 'x'.repeat(2500) },
    { path: 'apps/server/src/index.ts', kind: 'update', diff: '+line' },
  ];
  assert.equal(
    summarizeToolInput(rawChanges, 'file_change'),
    'add docs/plugins.md, update apps/server/src/index.ts',
  );
  assert.equal(
    summarizeToolInput({ changes: rawChanges }, 'file_change'),
    'add docs/plugins.md, update apps/server/src/index.ts',
  );
  const detail = extractToolInputDetail(rawChanges, 'file_change');
  assert.ok(detail);
  assert.ok(!detail.includes('[object Object]'));
  assert.match(detail, /<2500 chars>/);

  const events: AgentEvent[] = [];
  const stream = new CodexStream((event) => events.push(event));
  stream.accept({
    type: 'item.started',
    item: { id: 'fc_1', type: 'file_change', changes: [{ path: 'docs/plugins.md', kind: 'add' }] },
  });
  stream.accept({
    type: 'item.completed',
    item: { id: 'fc_1', type: 'file_change', changes: [{ path: 'docs/plugins.md', kind: 'add' }], status: 'completed' },
  });
  stream.accept({
    type: 'item.completed',
    item: {
      id: 'q_async',
      type: 'agent_message',
      text: 'Pick\n- A',
      questions: [{ title: 'Pick', options: ['A', 'B'] }],
    },
  });

  const started = events.find((e) => e.type === 'tool_start');
  assert.ok(started && started.type === 'tool_start');
  assert.equal(summarizeToolInput(started.input, started.toolName), 'add docs/plugins.md');

  const ended = events.find((e) => e.type === 'tool_end');
  assert.ok(ended && ended.type === 'tool_end');
  assert.equal(ended.outputSummary, 'add docs/plugins.md');

  const qEvt = events.find((e) => e.type === 'questions_asked');
  assert.ok(qEvt && qEvt.type === 'questions_asked');
  assert.equal(qEvt.prompt.questions[0].question, 'Pick');
  assert.deepEqual(qEvt.prompt.questions[0].options, ['A', 'B']);
  assert.equal(stream.text, '');
});

test('CodexAdapter app-server transport streams turns, handles async & blocking questions with steer, and cancels via turn/interrupt', { timeout: 8000 }, async (t) => {
  // 1. Full turn with reasoning, commandExecution, fileChange, tokenUsage dedupe, and deltas
  {
    const { ctx, events } = fixture(t, 'codex');
    ctx.artifacts.captureGitDiff = async () => undefined;
    const adapter = new CodexAdapter({
      transport: 'app-server',
      spawnAppServer: (_cmd, _args, opts) =>
        spawn(process.execPath, ['-e', fakeAppServerScript, 'app-turn'], opts),
    });
    await adapter.run(ctx);
    assert.ok(events.some((e) => e.type === 'session_bound' && e.externalSessionId === 'thr-app-1'));
    assert.ok(events.some((e) => e.type === 'reasoning_delta' && e.delta.includes('Inspecting files')));
    const fileStart = events.find((e) => e.type === 'tool_start' && e.toolName === 'file_change');
    assert.ok(fileStart && fileStart.type === 'tool_start');
    assert.equal(summarizeToolInput(fileStart.input, 'file_change'), 'add docs/plugins.md');
    const usageEvents = events.filter((e) => e.type === 'usage_updated');
    assert.equal(usageEvents.length, 1);
    assert.equal(usageEvents[0].type === 'usage_updated' ? usageEvents[0].usage.contextSize : 0, 200000);
    const completed = events.find((e) => e.type === 'completed');
    assert.ok(completed && completed.type === 'completed');
    assert.equal(completed.finalText, 'Done! Created docs/plugins.md');
  }

  // 2. Async request_user_input_async emits questions_asked without duplicate bullet text and steers live turn
  {
    const { ctx, events } = fixture(t, 'codex');
    ctx.artifacts.captureGitDiff = async () => undefined;
    const wireLog = path.join(ctx.task.workspacePath, 'aq-wire.jsonl');
    let adapter!: CodexAdapter;
    const origEmit = ctx.emit;
    ctx.emit = (event) => {
      origEmit(event);
      if (event.type === 'questions_asked') {
        void adapter.steer(ctx.task.id, { prompt: '关于「Pick scope」：UI', inputArtifacts: [] });
      }
    };
    adapter = new CodexAdapter({
      transport: 'app-server',
      spawnAppServer: (_cmd, _args, opts) =>
        spawn(process.execPath, ['-e', fakeAppServerScript, 'app-async-question', wireLog], opts),
    });
    await adapter.run(ctx);
    const qEvt = events.find((e) => e.type === 'questions_asked');
    assert.ok(qEvt && qEvt.type === 'questions_asked');
    assert.equal(qEvt.prompt.questions[0].question, 'Pick scope');
    const completed = events.find((e) => e.type === 'completed');
    assert.ok(completed && completed.type === 'completed');
    assert.equal(completed.finalText, 'Checking options...\n\nGot: 关于「Pick scope」：UI');
    const wire = fs.readFileSync(wireLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(wire.some((m) => m.method === 'turn/steer' && m.params.expectedTurnId === 'turn-aq-1'));
  }

  // 3. Blocking item/tool/requestUserInput waits until adapter.steer maps answer back to Codex labels
  {
    const { ctx, events } = fixture(t, 'codex');
    ctx.artifacts.captureGitDiff = async () => undefined;
    const wireLog = path.join(ctx.task.workspacePath, 'blk-wire.jsonl');
    let adapter!: CodexAdapter;
    const origEmit = ctx.emit;
    ctx.emit = (event) => {
      origEmit(event);
      if (event.type === 'questions_asked') {
        void adapter.steer(ctx.task.id, {
          prompt: '关于「范围：优先做哪块？」：Plugin — 插件系统',
          inputArtifacts: [],
        });
      }
    };
    adapter = new CodexAdapter({
      transport: 'app-server',
      spawnAppServer: (_cmd, _args, opts) =>
        spawn(process.execPath, ['-e', fakeAppServerScript, 'app-blocking-question', wireLog], opts),
    });
    await adapter.run(ctx);
    const completed = events.find((e) => e.type === 'completed');
    assert.ok(completed && completed.type === 'completed');
    assert.match(completed.finalText, /Picked: Plugin/);
    const wire = fs.readFileSync(wireLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const reply = wire.find((m) => m.id === 99 && m.result);
    assert.deepEqual(reply?.result?.answers, { scope: { answers: ['Plugin'] } });
  }

  // 4. Resuming existing session uses thread/resume and cancel sends turn/interrupt
  {
    const { ctx } = fixture(t, 'codex');
    ctx.artifacts.captureGitDiff = async () => undefined;
    ctx.task.externalSessionId = 'thr-old-1';
    const wireLog = path.join(ctx.task.workspacePath, 'rc-wire.jsonl');
    const adapter = new CodexAdapter({
      transport: 'app-server',
      spawnAppServer: (_cmd, _args, opts) =>
        spawn(process.execPath, ['-e', fakeAppServerScript, 'app-resume-cancel', wireLog], opts),
    });
    const runPromise = adapter.run(ctx);
    while (!fs.existsSync(wireLog) || !fs.readFileSync(wireLog, 'utf8').includes('turn/start')) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await adapter.cancel(ctx.task.id);
    await runPromise;
    const wire = fs.readFileSync(wireLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(wire.some((m) => m.method === 'thread/resume' && m.params.threadId === 'thr-old-1'));
    assert.ok(wire.some((m) => m.method === 'turn/interrupt' && m.params.turnId === 'turn-rc-1'));
  }
});

test('Codex app-server sends workspace effort on new and resumed turns and omits it after reset', async (t) => {
  const { repos } = createRoomFixture(t);
  const { ctx, workspacePath } = fixture(t, 'codex');
  ctx.artifacts.captureGitDiff = async () => undefined;
  const wireLog = path.join(workspacePath, 'effort.jsonl');
  const config = new CodexAdapter({
    settings: repos.settings,
    spawnAppServer: (_, _args, opts) => spawn(process.execPath, ['-e', fakeAppServerScript, 'caps'], opts),
  });
  const runner = new CodexAdapter({
    settings: repos.settings, transport: 'app-server',
    spawnAppServer: (_, _args, opts) => spawn(process.execPath, ['-e', fakeAppServerScript, 'app-turn', wireLog], opts),
  });
  await config.updateConfig({ model: 'smart', reasoningEffort: 'low' }, workspacePath);
  await runner.run(ctx);
  ctx.task.externalSessionId = 'thr-app-1';
  await config.updateConfig({ reasoningEffort: 'medium' }, workspacePath);
  await runner.run(ctx);
  const reset = await config.updateConfig({ reasoningEffort: null }, workspacePath);
  assert.equal(reset?.reasoningEffort, 'high');
  assert.equal(reset?.selectedReasoningEffort, undefined);
  await runner.run(ctx);
  const wire = fs.readFileSync(wireLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const turns = wire.filter((msg) => msg.method === 'turn/start');
  assert.deepEqual(turns.map((msg) => msg.params.effort), ['low', 'medium', undefined]);
  assert.ok(turns.every((msg) => msg.params.model === 'smart'));
});

test('RoomHub live QuestionCard flow steers active Codex app-server turn cleanly', { timeout: 8000 }, async (t) => {
  const { adapters, room, repos, bus, gate, store } = createRoomFixture(t);
  store.captureGitDiff = async () => undefined;
  adapters.register(
    new CodexAdapter({
      transport: 'app-server',
      spawnAppServer: (_cmd, _args, opts) =>
        spawn(process.execPath, ['-e', fakeAppServerScript, 'app-blocking-question'], opts),
    }),
  );

  const hub = new RoomHub(repos, bus, gate, store, adapters);

  const events: RoomStreamEvent[] = [];
  let sawQuestionEvent = false;
  let activeTaskId = '';
  bus.subscribe(room.id, (evt) => {
    events.push(evt);
    if (evt.type === 'agent_event' && evt.event.type === 'questions_asked') {
      sawQuestionEvent = true;
    }
  });
  t.after(async () => {
    if (activeTaskId) {
      await hub.cancelTask(activeTaskId).catch(() => {});
    }
  });

  const dispatched = hub.dispatchMessage(room.id, {
    content: '@codex 帮我评估',
    targetAgent: 'codex',
    inputArtifactIds: [],
  });
  activeTaskId = dispatched.task.id;

  while (!sawQuestionEvent || !hub.getDraft(room.id)?.questions?.questions.length) {
    await new Promise((r) => setTimeout(r, 10));
  }

  const enqueued = hub.enqueueMessage(room.id, {
    content: '关于「范围：优先做哪块？」：Plugin — 插件系统',
    targetAgent: 'codex',
    inputArtifactIds: [],
  });
  assert.equal(enqueued.queued, true);
  if (enqueued.queued) {
    const sent = await hub.sendQueuedMessageNow(room.id, enqueued.queuedMessage.id);
    assert.equal(sent.mode, 'steered');
  }

  while (!events.some((e) => e.type === 'task_updated' && e.task.status === 'completed')) {
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.equal(hub.getDraft(room.id), undefined);
  const msgs = repos.messages.listByRoom(room.id);
  assert.equal(msgs.length, 4);
  assert.equal(msgs[0].senderType, 'user');
  assert.equal(msgs[1].senderType, 'codex');
  assert.equal(msgs[1].questions?.questions[0]?.question, '范围：优先做哪块？');
  assert.equal(msgs[2].senderType, 'user');
  assert.match(msgs[2].content, /Plugin/);
  assert.equal(msgs[3].senderType, 'codex');
  assert.match(msgs[3].content, /Picked: Plugin/);
});
