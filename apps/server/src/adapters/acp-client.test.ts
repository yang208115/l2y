import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createAgentRoutes } from '../routes/agents.js';
import { DEFAULT_ACP_PROGRESS_PROMPT, probeAcpModels } from './acp-client.js';
import { AgyAcpAdapter } from './agy-acp.js';
import { fixture } from './test-support.js';
import { AdapterRegistry } from './types.js';
import { createTempDir, peer, setup } from './acp-client.test-helpers.js';

for (const approved of [true, false]) {
  test(`ACP new, updates, unknown request and approval=${approved}`, { timeout: 5000 }, async (t) => {
    const { ctx, events, adapter, wire, workspacePath, artifact } = setup(t, 'new', { sandbox: true });
    const approve = t.mock.fn<typeof ctx.requestApproval>(async () => approved);
    ctx.requestApproval = approve;
    await adapter.run(ctx);
    const messages = wire();
    assert.deepEqual(messages.slice(0, 4).map((m) => m.method),
      ['initialize', 'session/new', 'session/set_mode', 'session/prompt']);
    assert.deepEqual(messages[0].params, { protocolVersion: 1, clientInfo: { name: 'l2y', version: '0.1.0' } });
    assert.deepEqual(messages[1].params, { cwd: workspacePath, mcpServers: [] });
    assert.deepEqual(messages[2].params, { sessionId: 'new-id', modeId: 'accept-edits' });
    assert.deepEqual(messages[3].params, { sessionId: 'new-id', prompt: [{ type: 'text', text: 'check this' }] });
    assert.deepEqual(messages.find((m) => m.id === 0), {
      jsonrpc: '2.0', id: 0, error: { code: -32601, message: 'Method not found' },
    });
    assert.deepEqual(messages.find((m) => m.id === 'perm').result.outcome,
      { outcome: 'selected', optionId: approved ? 'yes' : 'no' });
    assert.equal(messages.at(-1).method, 'EOF');
    assert.equal(approve.mock.callCount(), 1);
    const [request] = approve.mock.calls[0].arguments;
    assert.equal(request.description, 'file');
    assert.equal(request.payload.mode, 'plan');
    assert.deepEqual(request.payload.toolCall, {
      toolCallId: 'T', name: 'edit', kind: 'edit', title: 'Edit file',
      args: { Path: 'file' }, rawInput: { text: 'hello' }, locations: [{ path: 'a' }],
    });
    assert.deepEqual(events, [
      { type: 'session_bound', externalSessionId: 'new-id' },
      { type: 'text_delta', delta: '喵' },
      { type: 'tool_start', toolCallId: 'T', toolName: 'edit', input: { path: 'a' } },
      { type: 'tool_end', toolCallId: 'T', toolName: 'edit', isError: false, outputSummary: 'completed' },
      { type: 'text_delta', delta: '!' },
      { type: 'artifact_created', artifact },
      { type: 'completed', finalText: '喵!' },
    ]);
  });
}

for (const scenario of ['resume', 'load', 'new']) {
  test(`ACP restores mode after ${scenario} for existing sessions`, { timeout: 5000 }, async (t) => {
    const { ctx, adapter, wire } = setup(t, scenario, { mode: 'plan' });
    ctx.task.externalSessionId = 'old-id';
    await adapter.run(ctx);
    const messages = wire();
    const attempts = ['resume', 'load', 'new'];
    assert.deepEqual(messages.filter((m) => m.method?.startsWith('session/')).map((m) => m.method), [
      ...attempts.slice(0, attempts.indexOf(scenario) + 1).map((m) => 'session/' + m),
      'session/set_mode', 'session/prompt',
    ]);
    assert.deepEqual(messages.find((m) => m.method === 'session/set_mode').params,
      { sessionId: scenario === 'new' ? 'new-id' : 'old-id', modeId: 'plan' });
  });
}

test('ACP abort cancels pending permission without blocking unrelated RPCs', { timeout: 5000 }, async (t) => {
  const { adapter, ctx, controller, wire, events } = setup(t, 'cancel');
  ctx.requestApproval = () => new Promise(() => {});
  ctx.emit = (event) => {
    events.push(event);
    if (event.type === 'text_delta' && event.delta === '!') controller.abort();
  };
  await adapter.run(ctx);
  await adapter.cancel(ctx.task.id);
  const messages = wire();
  assert.deepEqual(messages.slice(-3), [
    { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'new-id' } },
    { jsonrpc: '2.0', id: 'perm', result: { outcome: { outcome: 'cancelled' } } },
    { method: 'EOF' },
  ]);
  assert.ok(!events.some((e) => e.type === 'completed'));
});

for (const cancel of [false, true]) {
  test(`ACP settles a prompt when final usage throws (cancel=${cancel})`, { timeout: 5000 }, async (t) => {
    const { adapter, ctx, controller, events, wire } = setup(t, 'final-usage');
    const failure = new Error('final usage failed');
    ctx.emit = (event) => {
      events.push(event);
      if (event.type === 'usage_updated') {
        if (cancel) controller.abort();
        throw failure;
      }
    };
    if (cancel) {
      await adapter.run(ctx);
      assert.ok(wire().some((m) => m.method === 'session/cancel'));
    } else {
      await assert.rejects(adapter.run(ctx), (error) => error === failure);
    }
    assert.equal(wire().at(-1).method, 'EOF');
    assert.ok(!events.some((event) => event.type === 'completed'));
    assert.equal((await adapter.steer(ctx.task.id, { prompt: 'late', inputArtifacts: [] })).steered, false);
  });
}

test('ACP rejects the turn if final steer usage fails after the initial prompt ends', { timeout: 5000 }, async (t) => {
  const { adapter, ctx, events } = setup(t, 'steer-final-usage');
  let steer: ReturnType<AgyAcpAdapter['steer']> | undefined;
  ctx.emit = (event) => {
    events.push(event);
    if (event.type === 'text_delta') {
      steer = adapter.steer(ctx.task.id, { prompt: 'continue', inputArtifacts: [] });
    }
    if (event.type === 'usage_updated') throw new Error('steer usage failed');
  };
  await assert.rejects(adapter.run(ctx), /steer usage failed/);
  assert.ok(steer);
  await steer;
  assert.ok(!events.some((event) => event.type === 'completed'));
});

test('ACP exit exhausts three reconnects with bounded stderr', { timeout: 12000 }, async (t) => {
  const { adapter, ctx, wire, events } = setup(t, 'crash');
  await assert.rejects(adapter.run(ctx), (err: Error) => {
    assert.match(err.message, /diagnostic/);
    assert.ok(err.message.length < 4200);
    return true;
  });
  assert.equal(wire().filter((msg) => msg.method === 'initialize').length, 4);
  const details = events.filter((event) => event.type === 'status').map((event) => event.detail);
  assert.deepEqual(details.map((detail) => detail?.match(/(\d+) 秒/)?.[1]), ['1', '2', '4', undefined]);
  assert.match(details.at(-1) ?? '', /重试失败/);
});

test('probeAcpModels reads models and per-model thoughtLevels and closes probe session', { timeout: 5000 }, async (t) => {
  const { workspacePath } = fixture(t, 'agy');
  const logDir = createTempDir(t, 'l2y-acp-probe-wire-');
  const wirePath = path.join(logDir, 'wire.jsonl');
  const probed = await probeAcpModels(workspacePath, {
    spawn: (_cmd, _args, opts) => {
      assert.equal(opts.cwd, workspacePath);
      return spawn(process.execPath, ['-e', peer, 'new', wirePath], opts);
    },
  });
  assert.equal(probed.defaultModel, 'gemini-4-neon');
  assert.equal(probed.defaultThoughtLevel, 'high');
  assert.deepEqual(probed.models, [
    {
      value: 'gemini-4-neon',
      name: 'Gemini 4 Neon',
      thoughtLevels: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ],
    },
    {
      value: 'claude-opus-5-5',
      name: 'Claude Opus 5.5',
      thoughtLevels: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ]);
  const messages = fs.readFileSync(wirePath, 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(messages.some((m) => m.method === 'session/close'), true);
});

test('AgyAcpAdapter applies configured model/thoughtLevel, skips unsupported levels, and streams agent_thought_chunk', { timeout: 5000 }, async (t) => {
  const { ctx, events, workspacePath } = fixture(t, 'agy');
  const dataDir = createTempDir(t, 'l2y-acp-data-');
  const logDir = createTempDir(t, 'l2y-acp-wire-');
  const wirePath = path.join(logDir, 'wire.jsonl');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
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
  const adapter = new AgyAcpAdapter({
    settings: repos.settings,
    spawn: (_cmd, _args, opts) => {
      assert.equal(opts.cwd, workspacePath);
      return spawn(process.execPath, ['-e', peer, 'thought', wirePath], opts);
    },
  });

  const routes = createAgentRoutes(new AdapterRegistry(), adapter);
  const getRes = await routes.request(`/agy/models?cwd=${encodeURIComponent(workspacePath)}`);
  assert.equal(getRes.status, 200);
  const caps = (await getRes.json()) as { available: boolean; models: Array<{ value: string }> };
  assert.equal(caps.available, true);
  assert.deepEqual(caps.models.map((m) => m.value), ['gemini-4-neon', 'claude-opus-5-5']);

  // Select claude-opus-5-5 and xhigh; xhigh is unsupported by claude-opus-5-5 so it must be skipped cleanly.
  const patchRes = await routes.request(`/agy/config?cwd=${encodeURIComponent(workspacePath)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-5-5', thoughtLevel: 'xhigh' }),
  });
  assert.equal(patchRes.status, 200);

  await adapter.run(ctx);
  const wire = fs.readFileSync(wirePath, 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  const setConfigs = wire.filter((m) => m.method === 'session/set_config_option');
  assert.equal(setConfigs.length, 1);
  assert.deepEqual(setConfigs[0].params, { sessionId: 'new-id', configId: 'model', value: 'claude-opus-5-5' });
  assert.equal(events.some((e) => e.type === 'reasoning_delta' && e.delta === 'thinking...'), true);
});

test('AgyAcpAdapter persists all inbound ACP JSON frames and emits deduplicated questions_asked', { timeout: 5000 }, async (t) => {
  const { ctx, events, workspacePath } = fixture(t, 'agy');
  const dataDir = createTempDir(t, 'l2y-acp-data-');
  const logDir = createTempDir(t, 'l2y-acp-wire-');
  const wirePath = path.join(logDir, 'wire.jsonl');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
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
  const room = repos.rooms.create({ title: 'ask', workspacePath, participants: ['agy'] }, 'default-personal');
  ctx.task.roomId = room.id;

  const adapter = new AgyAcpAdapter({
    settings: repos.settings,
    acpMessages: repos.acpMessages,
    spawn: (_cmd, _args, opts) => {
      assert.equal(opts.cwd, workspacePath);
      return spawn(process.execPath, ['-e', peer, 'ask_question', wirePath], opts);
    },
  });

  await adapter.run(ctx);

  const questionEvents = events.filter((e) => e.type === 'questions_asked');
  assert.equal(questionEvents.length, 1);
  assert.equal(questionEvents[0].prompt.toolCallId, 'call_q1');
  assert.deepEqual(questionEvents[0].prompt.questions, [
    { question: '喜欢哪种饮品？', options: ['(Recommended) 奶茶', '咖啡'], isMultiSelect: false },
    { question: '周末想做什么？', options: ['写代码', '打游戏'], isMultiSelect: true },
  ]);
  assert.equal(events.some((e) => e.type === 'tool_start'), false);

  const rawRecords = repos.acpMessages.listByTask(ctx.task.id);
  assert.equal(rawRecords.length, 7);
  assert.deepEqual(
    rawRecords.map((r) => r.sessionUpdate ?? 'rpc-result'),
    ['rpc-result', 'rpc-result', 'rpc-result', 'tool_call', 'tool_call_update', 'agent_message_chunk', 'rpc-result'],
  );
  const toolCallRecord = rawRecords.find((r) => r.sessionUpdate === 'tool_call')!;
  assert.equal(toolCallRecord.method, 'session/update');
  assert.equal(toolCallRecord.externalSessionId, 'new-id');
  assert.equal((toolCallRecord.payload as { params: { update: { toolCallId: string } } }).params.update.toolCallId, 'call_q1');
});

test('ACP injects systemPrompt.append on new/resume when advertised, respects override/false, and skips probe', { timeout: 5000 }, async (t) => {
  const defaultRun = setup(t, 'antigravity-meta');
  await defaultRun.adapter.run(defaultRun.ctx);
  const newCall = defaultRun.wire().find((m) => m.method === 'session/new');
  assert.deepEqual(newCall.params, {
    cwd: defaultRun.workspacePath,
    mcpServers: [],
    _meta: { antigravity: { systemPrompt: { append: DEFAULT_ACP_PROGRESS_PROMPT } } },
  });

  const resumeCustom = setup(t, 'antigravity-meta-resume', { systemPromptAppend: 'Custom progress rule' });
  resumeCustom.ctx.task.externalSessionId = 'old-id';
  await resumeCustom.adapter.run(resumeCustom.ctx);
  const resumeCall = resumeCustom.wire().find((m) => m.method === 'session/resume');
  assert.deepEqual(resumeCall.params, {
    cwd: resumeCustom.workspacePath,
    mcpServers: [],
    sessionId: 'old-id',
    _meta: { antigravity: { systemPrompt: { append: 'Custom progress rule' } } },
  });

  const disabled = setup(t, 'antigravity-meta', { systemPromptAppend: false });
  await disabled.adapter.run(disabled.ctx);
  const disabledNew = disabled.wire().find((m) => m.method === 'session/new');
  assert.deepEqual(disabledNew.params, { cwd: disabled.workspacePath, mcpServers: [] });

  const logDir = createTempDir(t, 'l2y-acp-probe-meta-');
  const probeWirePath = path.join(logDir, 'wire.jsonl');
  await probeAcpModels(defaultRun.workspacePath, {
    spawn: (_cmd, _args, opts) => spawn(process.execPath, ['-e', peer, 'antigravity-meta', probeWirePath], opts),
  });
  const probeWire = fs.readFileSync(probeWirePath, 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(probeWire.find((m) => m.method === 'session/new').params, {
    cwd: defaultRun.workspacePath,
    mcpServers: [],
  });
});

test('ACP extracts object rawOutput, diff content, live tool_output, update_steps, and update_focus', { timeout: 5000 }, async (t) => {
  const { ctx, events, adapter } = setup(t, 'progress-rich');
  await adapter.run(ctx);

  const startedNames = events
    .filter((e) => e.type === 'tool_start')
    .map((e) => e.toolName);
  assert.deepEqual(startedNames, ['run_command', 'edit_file']);

  const stepsEvents = events.filter((e) => e.type === 'steps_updated');
  assert.equal(stepsEvents.length, 2);
  assert.deepEqual(stepsEvents[1].steps, [
    { title: 'Inspect files', status: 'done' },
    { title: 'Run build', status: 'in_progress' },
  ]);

  const statusEvents = events.filter((e) => e.type === 'status');
  assert.ok(statusEvents.some((e) => e.status === 'running' && e.detail === 'Running package build'));

  const outputEvents = events.filter((e) => e.type === 'tool_output');
  assert.deepEqual(outputEvents, [
    { type: 'tool_output', toolCallId: 'call_cmd', toolName: 'run_command', output: 'step 1\n', mode: 'replace' },
  ]);

  const cmdEnd = events.find((e) => e.type === 'tool_end' && e.toolCallId === 'call_cmd');
  assert.ok(cmdEnd && cmdEnd.type === 'tool_end');
  assert.match(cmdEnd.outputSummary, /step 1\nstep 2/);
  assert.notEqual(cmdEnd.outputSummary, 'npm run build');

  const editEnd = events.find((e) => e.type === 'tool_end' && e.toolCallId === 'call_edit');
  assert.ok(editEnd && editEnd.type === 'tool_end');
  assert.equal(editEnd.outputSummary, '--- /tmp/a.ts\n- old\n+ new');
});
