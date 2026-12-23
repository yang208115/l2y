import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setup as setupHub } from '../core/session.test-helpers.js';
import { AcpConnectionError, RpcError } from './acp-client/rpc-transport.js';
import { AcpSessionPool } from './acp-session-pool.js';
import { AgyAcpAdapter } from './agy-acp.js';
import { fixture } from './test-support.js';

const selected = 'gemini-pro-orchestrator-neon';
const peer = String.raw`
const fs = require('node:fs');
const [scenario, index, selected] = process.argv.slice(1);
const lines = require('node:readline').createInterface({ input: process.stdin });
const send = msg => console.log(JSON.stringify({ jsonrpc: '2.0', ...msg }));
const sessionId = 'bound';
lines.on('line', line => {
  fs.appendFileSync('wire', line + '\n');
  const { id, method, params } = JSON.parse(line);
  if (scenario === 'stall' && index === '2') return;
  if (method === 'session/new') {
    const neon = { value: 'new-id', name: 'Orchestrator (Neon)' };
    const other = { value: 'other', name: 'Orchestrator (Carbon)' };
    if (scenario === 'race' && index === '1') {
      const timer = setInterval(() => {
        if (!fs.existsSync('release')) return;
        clearInterval(timer);
        send({ id, result: { sessionId, configOptions: [{ id: 'model', options: [other] }] } });
      }, 10);
      return;
    }
    const options = scenario === 'cached' && index === '1' ? [{ ...neon, value: selected }]
      : scenario === 'missing' ? [other]
      : scenario === 'ambiguous' ? [neon, { ...neon, value: 'second-id' }]
      : scenario === 'same' || scenario === 'twice' ? [{ ...neon, value: selected }]
      : [other, neon];
    return send({ id, result: { sessionId, configOptions: [{ id: 'model', options }] } });
  }
  if (method === 'session/set_config_option') {
    if (scenario === 'mismatch' && params.value !== selected) {
      return send({ id, result: { configOptions: [{ id: 'model', currentValue: 'other' }] } });
    }
    if (scenario === 'tool') {
      send({ method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'tool_call', name: 'edit', toolCallId: 'tool',
      } } });
    }
    if (scenario === 'disconnect' && index === '1') process.exit(1);
    if (scenario === 'invalid') return send({ id, error: { code: -32602, message: 'Invalid option' } });
    if (scenario !== 'prompt' && scenario !== 'disconnect' && scenario !== 'prompt-rpc'
        && params.value === selected && !(scenario === 'same' && index !== '1')) {
      fs.writeSync(2, 'diagnostic');
      return send({ id, error: { code: -32602, message: 'Unknown model ID: ' + selected, data: { field: 'model' } } });
    }
  }
  if (method === 'session/prompt') {
    if (scenario === 'prompt') process.exit(1);
    if (scenario === 'prompt-rpc') return send({ id, error: { code: -32602, message: 'Unknown model ID: ' + selected } });
    send({ method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' },
    } } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  send({ id, result: {} });
});
`;

function setup(t: TestContext, scenario: string) {
  const data = fixture(t, 'agy');
  const notes: string[] = [];
  data.ctx.reportRetry = (detail) => notes.push(detail);
  let starts = 0;
  const adapter = new AgyAcpAdapter({
    model: selected,
    commandsWaitMs: 0,
    sessionPool: new AcpSessionPool(),
    spawn: (_cmd, _args, options) => {
      const child = spawn(process.execPath, ['-e', peer, scenario, String(++starts), selected], options);
      if (scenario === 'stall' && starts === 2) child.once('spawn', () => data.controller.abort());
      return child;
    },
  });
  t.after(() => adapter.closeAll());
  const calls = (method: string) => fs.readFileSync(path.join(data.workspacePath, 'wire'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line)).filter((msg) => msg.method === method);
  return { ...data, adapter, notes, calls, starts: () => starts };
}

for (const scenario of ['same', 'renamed', 'disconnect']) {
  test(`AGY recovers during setup (${scenario}) and sends exactly one prompt`, async (t) => {
    const { adapter, ctx, notes, events, calls, starts } = setup(t, scenario);
    await adapter.run(ctx);
    const expected = scenario === 'renamed' ? 'new-id' : selected;
    assert.equal(starts(), scenario === 'disconnect' ? 2 : 3);
    assert.deepEqual(calls('session/set_config_option').map((msg) => msg.params.value), [selected, expected]);
    assert.equal(calls('session/resume')[0].params.sessionId, 'bound');
    assert.equal(calls('session/prompt').length, 1);
    assert.equal(events.filter((e) => e.type === 'session_bound').length, 1);
    assert.equal(adapter.getRoomSessionStatus(ctx.task.roomId).state, 'idle_warm');
    assert.equal(events.filter((e) => e.type === 'artifact_created').length, 1);
    assert.deepEqual(events.at(-1), { type: 'completed', finalText: 'ok' });
    assert.match(notes[0], scenario === 'disconnect' ? /1 秒.*1\/3/ : /模型 ID.*1\/1/);
    assert.match(notes[1], /重试成功/);
    if (scenario !== 'disconnect') {
      const caps = await adapter.getCapabilities({ cwd: ctx.task.workspacePath });
      assert.equal(caps.selectedModel, selected);
      assert.ok(caps.models.some((m) => m.value === expected));
      assert.equal(starts(), 3);
    }
  });
}

test('AGY retry persists system feedback without editing settings or the answer', async (t) => {
  const { adapters, hub, repos, workspacePath } = setupHub(t);
  const room = repos.rooms.create({ workspacePath, participants: ['agy'] }, 'default-personal');
  repos.settings.setMany({ agyModel: selected });
  adapters.register(new AgyAcpAdapter({
    settings: repos.settings,
    commandsWaitMs: 0,
    spawn: (_cmd, _args, options) => spawn(process.execPath, ['-e', peer, 'renamed', '1', selected], options),
  }));
  const { task } = hub.dispatchMessage(room.id, { content: '@agy check', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));
  const messages = repos.messages.listByRoom(room.id).filter((msg) => msg.taskId === task.id);
  const feedback = messages.filter((msg) => msg.senderType === 'system');
  assert.match(feedback[0].content, /模型 ID.*1\/1/);
  assert.match(feedback[1].content, /重试成功.*new-id/);
  assert.equal(messages.find((msg) => msg.senderType === 'agy')?.content, 'ok');
  assert.equal(repos.settings.get('agyModel'), selected);
});

test('AGY refreshes a stale catalog and reuses the verified model on the next warm turn', async (t) => {
  const { adapter, ctx, starts, calls } = setup(t, 'cached');
  const cwd = ctx.task.workspacePath;
  assert.equal((await adapter.getCapabilities({ cwd })).models[0].value, selected);
  await adapter.run(ctx);
  assert.equal(adapter.getCachedCapabilities(cwd)?.selectedModel, selected);
  assert.equal(adapter.resolveActiveModel(cwd)?.model, 'Orchestrator (Neon)');
  await adapter.run({ ...ctx, task: { ...ctx.task, id: 'next', externalSessionId: 'bound' } });
  assert.equal(starts(), 4);
  assert.deepEqual(calls('session/set_config_option').map((msg) => msg.params.value), [selected, 'new-id']);
  assert.equal(calls('session/prompt').length, 2);
});

test('AGY ignores an older probe that finishes after model recovery', { timeout: 5000 }, async (t) => {
  const { adapter, ctx } = setup(t, 'race');
  const cwd = ctx.task.workspacePath;
  const slow = adapter.getCapabilities({ cwd });
  try {
    await adapter.run(ctx);
  } finally {
    fs.writeFileSync(path.join(cwd, 'release'), '');
  }
  assert.equal((await slow).models.length, 1);
  assert.equal(adapter.getCachedCapabilities(cwd)?.models.length, 2);
});

test('AGY stops before prompt if the server confirms a different model', async (t) => {
  const { adapter, ctx, calls } = setup(t, 'mismatch');
  await assert.rejects(adapter.run(ctx), /selected model other/);
  assert.equal(calls('session/prompt').length, 0);
});

test('AGY side questions recover before dispatch without replaying a prompt', async (t) => {
  const { adapter, ctx, calls } = setup(t, 'renamed');
  const answer = await adapter.askSideQuestion({
    roomId: ctx.task.roomId,
    workspacePath: ctx.task.workspacePath,
    signal: ctx.signal,
    question: 'status?',
    history: [],
    onDelta: () => {},
  });
  assert.equal(answer, 'ok');
  assert.equal(calls('session/prompt').length, 1);
});

for (const scenario of ['missing', 'ambiguous', 'twice']) {
  test(`AGY refuses an unverified model or second rejection (${scenario})`, async (t) => {
    const { adapter, ctx, notes, calls, starts } = setup(t, scenario);
    await assert.rejects(adapter.run(ctx), (error) => {
      assert.ok(error instanceof RpcError);
      assert.equal(error.code, -32602);
      assert.equal(error.configId, 'model');
      assert.deepEqual(error.data, { field: 'model' });
      assert.match(error.message, /Unknown model ID/);
      if (scenario !== 'twice') assert.match(error.message, /重新选择/);
      return true;
    });
    assert.equal(starts(), scenario === 'twice' ? 3 : 2);
    assert.equal(calls('session/set_config_option').length, scenario === 'twice' ? 2 : 1);
    assert.equal(calls('session/prompt').length, 0);
    assert.equal(adapter.getRoomSessionStatus(ctx.task.roomId).state, 'none');
    assert.match(notes.at(-1) ?? '', /重试失败/);
  });
}

for (const scenario of ['invalid', 'tool', 'prompt', 'prompt-rpc']) {
  test(`AGY never retries after invalid config, tools or prompt dispatch (${scenario})`, async (t) => {
    const { adapter, ctx, notes, calls, starts } = setup(t, scenario);
    await assert.rejects(adapter.run(ctx), scenario === 'prompt' ? AcpConnectionError : RpcError);
    assert.equal(starts(), 1);
    assert.equal(calls('session/prompt').length, scenario.startsWith('prompt') ? 1 : 0);
    assert.equal(adapter.getRoomSessionStatus(ctx.task.roomId).state, 'none');
    assert.deepEqual(notes, []);
  });
}

for (const scenario of ['disconnect', 'stall']) {
  test(`AGY cancellation stops backoff or a running refresh (${scenario})`, { timeout: 2000 }, async (t) => {
    const { adapter, ctx, events, calls, starts, notes } = setup(t, scenario);
    if (scenario === 'disconnect') {
      ctx.reportRetry = (detail) => {
        notes.push(detail);
        if (notes.length === 1) setImmediate(() => void adapter.cancel(ctx.task.id));
      };
    }
    await adapter.run(ctx);
    assert.equal(starts(), scenario === 'disconnect' ? 1 : 2);
    assert.equal(calls('session/prompt').length, 0);
    assert.equal(adapter.getCachedCapabilities(ctx.task.workspacePath), undefined);
    assert.equal(adapter.getRoomSessionStatus(ctx.task.roomId).state, 'none');
    assert.ok(!events.some((event) => event.type === 'completed'));
    assert.match(notes.at(-1) ?? '', /已取消/);
  });
}
