import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createTempDir } from './acp-client.test-helpers.js';
import { AcpSessionPool } from './acp-session-pool.js';
import { AgyAcpAdapter } from './agy-acp.js';
import { fixture } from './test-support.js';

const SUB_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const POOL_PEER = String.raw`
const fs = require('node:fs');
const input = fs.createReadStream(null, { fd: 0 });
const lines = require('node:readline').createInterface({ input });
const logLine = (line) => fs.writeSync(1, line + '\n');
const wirePath = process.argv[1];
const subId = process.argv[2];
const send = (msg) => logLine(JSON.stringify({ jsonrpc: '2.0', ...msg }));
const log = (msg) => fs.appendFileSync(wirePath, JSON.stringify(msg) + '\n');
let sessionId = 'pool-session-1', promptCount = 0;
const update = (sessionUpdate, fields) => send({
  method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } },
});
lines.on('close', () => log({ method: 'EOF' }));
lines.on('line', (line) => {
  const msg = JSON.parse(line);
  log(msg);
  const { id, method, params } = msg;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1 } });
  if (method === 'session/new') return send({ id, result: { sessionId } });
  if (method === 'session/set_mode') return send({ id, result: {} });
  if (method === 'session/close') return send({ id, result: {} });
  if (method === 'session/prompt') {
    promptCount++;
    if (promptCount === 1) {
      update('tool_call', {
        toolCallId: subId + ':call_sub_1',
        name: 'run_command',
        status: 'in_progress',
        rawInput: { CommandLine: 'pnpm typecheck' },
      });
      update('tool_call_update', {
        toolCallId: subId + ':call_sub_1',
        name: 'run_command',
        status: 'completed',
        rawOutput: { output: 'ok' },
      });
      update('agent_message_chunk', { content: { type: 'text', text: 'turn-1' } });
      send({ id, result: { stopReason: 'end_turn' } });
      // Emit a background permission request shortly after turn-1 finishes.
      setTimeout(() => {
        send({
          id: 'bg-perm-1',
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: {
              toolCallId: subId + ':call_bg_1',
              name: 'run_command',
              kind: 'execute',
              args: { CommandLine: 'pnpm test' },
            },
            options: [
              { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
              { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
            ],
          },
        });
      }, 40);
      return;
    }
    update('agent_message_chunk', { content: { type: 'text', text: 'turn-2' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
});
`;

test('AcpSessionPool reuses live process, attributes subagent calls, and forwards background approval', { timeout: 8000 }, async (t) => {
  const data = fixture(t, 'agy');
  const logDir = createTempDir(t, 'l2y-acp-pool-');
  const wirePath = path.join(logDir, 'wire.jsonl');

  let bgApprovedResolve!: (req: Record<string, unknown>) => void;
  const bgApprovalSeen = new Promise<Record<string, unknown>>((resolve) => {
    bgApprovedResolve = resolve;
  });

  const pool = new AcpSessionPool({
    idleTtlMs: 2000,
    backgroundTtlMs: 10_000,
    hasAliveSubagents: () => ({ alive: true, count: 2 }),
  });
  t.after(() => pool.closeAll());

  let spawnCount = 0;
  const adapter = new AgyAcpAdapter({
    sessionPool: pool,
    resolveSubagent: (_root, subId) =>
      subId === SUB_ID
        ? { conversationId: SUB_ID, role: 'Spec Miner', typeName: 'teamwork_spec_miner' }
        : undefined,
    onBackgroundApproval: async (req) => {
      bgApprovedResolve(req.payload);
      return true;
    },
    spawn(_command, _args, opts) {
      spawnCount += 1;
      return spawn(process.execPath, ['-e', POOL_PEER, wirePath, SUB_ID], opts);
    },
  });

  await adapter.run(data.ctx);
  assert.equal(spawnCount, 1);
  assert.equal(pool.getRoomStatus(data.ctx.task.roomId).state, 'background_teamwork');

  const toolStart = data.events.find((e) => e.type === 'tool_start');
  assert.ok(toolStart && toolStart.type === 'tool_start');
  assert.deepEqual(toolStart.subagent, {
    conversationId: SUB_ID,
    role: 'Spec Miner',
    typeName: 'teamwork_spec_miner',
  });

  // Verify background permission request fires after turn 1 completes and carries _subagent.
  const bgPayload = await bgApprovalSeen;
  assert.deepEqual(bgPayload._subagent, {
    conversationId: SUB_ID,
    role: 'Spec Miner',
    typeName: 'teamwork_spec_miner',
  });
  // Let handleAcpPermissionRequest flush the approval response on stdout before turn-2 aborts bgAbortController.
  await new Promise((r) => setTimeout(r, 30));

  // Run turn 2 on same room/workspace: must reuse existing process without re-initializing.
  const second = fixture(t, 'agy');
  second.ctx.task.roomId = data.ctx.task.roomId;
  second.ctx.task.workspacePath = data.ctx.task.workspacePath;
  second.ctx.task.externalSessionId = 'pool-session-1';
  await adapter.run(second.ctx);

  assert.equal(spawnCount, 1);
  assert.ok(second.events.some((e) => e.type === 'completed' && e.finalText === 'turn-2'));

  await pool.closeRoom(data.ctx.task.roomId);
  assert.equal(pool.getRoomStatus(data.ctx.task.roomId).state, 'none');

  const wire = fs.readFileSync(wirePath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(wire.filter((m) => m.method === 'initialize').length, 1);
  assert.equal(wire.filter((m) => m.method === 'session/new').length, 1);
  assert.equal(wire.filter((m) => m.method === 'session/prompt').length, 2);
  assert.deepEqual(wire.find((m) => m.id === 'bg-perm-1')?.result?.outcome, {
    outcome: 'selected',
    optionId: 'allow',
  });
});

test('AcpSessionPool closes idle_warm entry after TTL', { timeout: 5000 }, async (t) => {
  const data = fixture(t, 'agy');
  const logDir = createTempDir(t, 'l2y-acp-idle-');
  const wirePath = path.join(logDir, 'wire.jsonl');

  const pool = new AcpSessionPool({
    idleTtlMs: 80,
    backgroundTtlMs: 5000,
    hasAliveSubagents: () => ({ alive: false, count: 0 }),
  });
  t.after(() => pool.closeAll());

  const adapter = new AgyAcpAdapter({
    sessionPool: pool,
    spawn(_command, _args, opts) {
      return spawn(process.execPath, ['-e', POOL_PEER, wirePath, SUB_ID], opts);
    },
  });

  await adapter.run(data.ctx);
  assert.equal(pool.getRoomStatus(data.ctx.task.roomId).state, 'idle_warm');

  await new Promise((r) => setTimeout(r, 260));
  assert.equal(pool.getRoomStatus(data.ctx.task.roomId).state, 'none');
});

test('AcpSessionPool downgrades background_teamwork to idle_warm and expires once subagents finish', { timeout: 5000 }, async (t) => {
  const data = fixture(t, 'agy');
  const logDir = createTempDir(t, 'l2y-acp-downgrade-');
  const wirePath = path.join(logDir, 'wire.jsonl');

  let alive = true;
  let statusChanges = 0;
  const pool = new AcpSessionPool({
    idleTtlMs: 80,
    backgroundTtlMs: 5000,
    backgroundCheckIntervalMs: 30,
    hasAliveSubagents: () => (alive ? { alive: true, count: 2 } : { alive: false, count: 0 }),
    onStatusChange: () => {
      statusChanges += 1;
    },
  });
  t.after(() => pool.closeAll());

  const adapter = new AgyAcpAdapter({
    sessionPool: pool,
    spawn(_command, _args, opts) {
      return spawn(process.execPath, ['-e', POOL_PEER, wirePath, SUB_ID], opts);
    },
  });

  await adapter.run(data.ctx);
  assert.equal(pool.getRoomStatus(data.ctx.task.roomId).state, 'background_teamwork');

  const beforeDowngrade = statusChanges;
  alive = false;

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(pool.getRoomStatus(data.ctx.task.roomId).state, 'idle_warm');
  assert.ok(statusChanges > beforeDowngrade);

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(pool.getRoomStatus(data.ctx.task.roomId).state, 'none');
});

test('AcpSessionPool serializes async hasAliveSubagents checks across touch, sweep, and resolveRoomStatus', { timeout: 5000 }, async (t) => {
  const data = fixture(t, 'agy');
  const logDir = createTempDir(t, 'l2y-acp-async-pool-');
  const wirePath = path.join(logDir, 'wire.jsonl');

  let alive = true;
  let active = 0;
  let maxActive = 0;
  const pool = new AcpSessionPool({
    idleTtlMs: 80,
    backgroundTtlMs: 5000,
    backgroundCheckIntervalMs: 25,
    hasAliveSubagents: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((r) => setTimeout(r, 35));
        return alive ? { alive: true, count: 2 } : { alive: false, count: 0 };
      } finally {
        active -= 1;
      }
    },
  });
  t.after(() => pool.closeAll());

  const adapter = new AgyAcpAdapter({
    sessionPool: pool,
    spawn(_command, _args, opts) {
      return spawn(process.execPath, ['-e', POOL_PEER, wirePath, SUB_ID], opts);
    },
  });

  await adapter.run(data.ctx);
  assert.equal(pool.getRoomStatus(data.ctx.task.roomId).state, 'background_teamwork');

  pool.touch(data.ctx.task.roomId);
  pool.touch(data.ctx.task.roomId);
  const resolved = await pool.resolveRoomStatus(data.ctx.task.roomId);
  assert.equal(resolved.state, 'background_teamwork');
  assert.equal(resolved.aliveSubagentCount, 2);
  assert.equal(maxActive, 1);

  alive = false;
  await t.waitFor(async () => {
    assert.equal((await pool.resolveRoomStatus(data.ctx.task.roomId)).state, 'idle_warm');
  });
  assert.equal(maxActive, 1);

  await t.waitFor(() => {
    assert.equal(pool.getRoomStatus(data.ctx.task.roomId).state, 'none');
  });
});

test('AcpSessionPool drops stale async reconcile result after acquire', { timeout: 5000 }, async (t) => {
  const data = fixture(t, 'agy');
  const logDir = createTempDir(t, 'l2y-acp-stale-acquire-');
  const wirePath = path.join(logDir, 'wire.jsonl');

  let releaseStale!: (value: { alive: boolean; count: number }) => void;
  let callCount = 0;
  const pool = new AcpSessionPool({
    idleTtlMs: 40,
    backgroundTtlMs: 5000,
    backgroundCheckIntervalMs: 5000,
    hasAliveSubagents: async () => {
      callCount += 1;
      if (callCount === 1) return { alive: true, count: 1 };
      return new Promise((resolve) => {
        releaseStale = resolve;
      });
    },
  });
  t.after(() => pool.closeAll());

  const adapter = new AgyAcpAdapter({
    sessionPool: pool,
    spawn(_command, _args, opts) {
      return spawn(process.execPath, ['-e', POOL_PEER, wirePath, SUB_ID], opts);
    },
  });

  await adapter.run(data.ctx);
  assert.equal(pool.getRoomStatus(data.ctx.task.roomId).state, 'background_teamwork');

  pool.touch(data.ctx.task.roomId);
  await t.waitFor(() => assert.ok(releaseStale));
  const acquired = pool.acquire(data.ctx.task.roomId, data.ctx.task.workspacePath, 'pool-session-1');
  assert.ok(acquired);
  assert.equal(pool.getRoomStatus(data.ctx.task.roomId).state, 'active_turn');

  releaseStale({ alive: false, count: 0 });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(pool.getRoomStatus(data.ctx.task.roomId).state, 'active_turn');
  assert.equal(acquired.isClosed(), false);
});

const ASYNC_ORDER_PEER = String.raw`
const fs = require('node:fs');
const input = fs.createReadStream(null, { fd: 0 });
const lines = require('node:readline').createInterface({ input });
const subId = process.argv[1];
const send = (msg) => fs.writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
let sessionId = 'async-order-session';
const update = (sessionUpdate, fields) => send({
  method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } },
});
lines.on('line', (line) => {
  const msg = JSON.parse(line);
  const { id, method } = msg;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1 } });
  if (method === 'session/new') return send({ id, result: { sessionId } });
  if (method === 'session/set_mode') return send({ id, result: {} });
  if (method === 'session/close') return send({ id, result: {} });
  if (method === 'session/prompt') {
    update('tool_call', {
      toolCallId: subId + ':call_order',
      name: 'run_command',
      status: 'in_progress',
      rawInput: { CommandLine: 'echo hi' },
    });
    send({
      id: 'perm-order',
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: {
          toolCallId: subId + ':call_order',
          name: 'run_command',
          kind: 'execute',
          args: { CommandLine: 'echo hi' },
        },
        options: [
          { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
          { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
        ],
      },
    });
    update('tool_call_update', {
      toolCallId: subId + ':call_order',
      name: 'run_command',
      status: 'completed',
      rawOutput: { output: 'hi' },
    });
    update('agent_message_chunk', { content: { type: 'text', text: 'done' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
});
`;

test('AcpClient preserves event order and permission ordering with out-of-order async resolveSubagent', { timeout: 5000 }, async (t) => {
  const data = fixture(t, 'agy');
  const order: string[] = [];
  let resolveCount = 0;

  data.ctx.emit = (ev) => {
    data.events.push(ev);
    order.push(ev.type);
  };
  data.ctx.requestApproval = async (req) => {
    order.push('request_approval');
    assert.deepEqual(req.payload._subagent, {
      conversationId: SUB_ID,
      role: 'Order Worker',
      typeName: 'worker',
    });
    return true;
  };

  const adapter = new AgyAcpAdapter({
    resolveSubagent: async () => {
      resolveCount += 1;
      // First lookup (tool_call) resolves slower than later lookups (permission/tool_call_update).
      const delayMs = resolveCount === 1 ? 45 : 5;
      await new Promise((r) => setTimeout(r, delayMs));
      return { conversationId: SUB_ID, role: 'Order Worker', typeName: 'worker' };
    },
    spawn(_command, _args, opts) {
      return spawn(process.execPath, ['-e', ASYNC_ORDER_PEER, SUB_ID], opts);
    },
  });

  await adapter.run(data.ctx);

  const toolStartIdx = order.indexOf('tool_start');
  const approvalIdx = order.indexOf('request_approval');
  const toolEndIdx = order.indexOf('tool_end');
  const textIdx = order.indexOf('text_delta');
  const completedIdx = order.indexOf('completed');
  assert.ok(toolStartIdx >= 0 && toolStartIdx < toolEndIdx);
  assert.ok(toolEndIdx < textIdx);
  assert.ok(textIdx < completedIdx);
  assert.ok(toolStartIdx < approvalIdx);

  const toolStart = data.events.find((e) => e.type === 'tool_start');
  const toolEnd = data.events.find((e) => e.type === 'tool_end');
  const completed = data.events.find((e) => e.type === 'completed');
  assert.ok(toolStart && toolStart.type === 'tool_start');
  assert.ok(toolEnd && toolEnd.type === 'tool_end');
  assert.ok(completed && completed.type === 'completed');
  assert.deepEqual(toolStart.subagent, {
    conversationId: SUB_ID,
    role: 'Order Worker',
    typeName: 'worker',
  });
  assert.deepEqual(toolEnd.subagent, {
    conversationId: SUB_ID,
    role: 'Order Worker',
    typeName: 'worker',
  });
  assert.equal(completed.finalText, 'done');
});

const ASK_QUESTION_POOL_PEER = String.raw`
const fs = require('node:fs');
const input = fs.createReadStream(null, { fd: 0 });
const lines = require('node:readline').createInterface({ input });
const send = (msg) => fs.writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
let sessionId = 'ask-pool-session';
let promptCount = 0;
let activePromptId = null;
const questionArgs = {
  questions: [
    {
      is_multi_select: false,
      question: '手机端顶栏的「新建会话」按钮希望放在哪个位置？',
      options: ['(Recommended) 右侧操作按钮组的最左边', '整个顶栏的最左边'],
    },
  ],
};
const update = (sessionUpdate, fields) => send({
  method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } },
});
lines.on('line', (line) => {
  const msg = JSON.parse(line);
  const { id, method } = msg;
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1 } });
  if (method === 'session/new' || method === 'session/resume') return send({ id, result: { sessionId } });
  if (method === 'session/set_mode') return send({ id, result: {} });
  if (method === 'session/close') return send({ id, result: {} });
  if (method === 'session/prompt') {
    promptCount++;
    if (promptCount === 1) {
      update('tool_call', {
        toolCallId: 'call_q_pool_1',
        name: 'ask_question',
        status: 'in_progress',
        kind: 'other',
        args: questionArgs,
        rawInput: questionArgs,
      });
      update('tool_call_update', {
        toolCallId: 'call_q_pool_1',
        name: 'ask_question',
        status: 'pending',
        kind: 'other',
        args: questionArgs,
        rawInput: questionArgs,
      });
      update('agent_message_chunk', { content: { type: 'text', text: '请选择按钮位置' } });
      return send({ id, result: { stopReason: 'end_turn' } });
    }
    if (promptCount === 2) {
      activePromptId = id;
      // Real agy acp settles Turn 1's suspended ask_question at the start of Turn 2 with rawInput intact.
      update('tool_call_update', {
        toolCallId: 'call_q_pool_1',
        name: 'ask_question',
        status: 'in_progress',
        kind: 'other',
        args: questionArgs,
        rawInput: questionArgs,
      });
      update('tool_call_update', {
        toolCallId: 'call_q_pool_1',
        name: 'ask_question',
        status: 'completed',
        kind: 'other',
        args: questionArgs,
        rawInput: questionArgs,
      });
      update('agent_message_chunk', { content: { type: 'text', text: '收到回答，开始修改-' } });
      return;
    }
    if (promptCount === 3) {
      if (activePromptId !== null) {
        send({ id: activePromptId, result: { stopReason: 'cancelled' } });
      }
      update('agent_message_chunk', { content: { type: 'text', text: '已改好！' } });
      return send({ id, result: { stopReason: 'end_turn' } });
    }
  }
});
`;

test('AcpSessionPool suppresses prior-turn ask_question settlement updates on follow-up turns while keeping steer available', { timeout: 5000 }, async (t) => {
  const turn1 = fixture(t, 'agy');
  const pool = new AcpSessionPool({
    idleTtlMs: 5000,
    backgroundTtlMs: 10_000,
    hasAliveSubagents: () => ({ alive: false, count: 0 }),
  });
  t.after(() => pool.closeAll());

  let spawnCount = 0;
  const adapter = new AgyAcpAdapter({
    sessionPool: pool,
    spawn(_command, _args, opts) {
      spawnCount += 1;
      return spawn(process.execPath, ['-e', ASK_QUESTION_POOL_PEER], opts);
    },
  });

  // Turn 1: emits ask_question once.
  await adapter.run(turn1.ctx);
  assert.equal(spawnCount, 1);
  assert.equal(turn1.events.filter((e) => e.type === 'questions_asked').length, 1);

  // Turn 2 (reusing pooled client): delayed settlement tool_call_update for call_q_pool_1 must NOT re-emit questions_asked,
  // and steering must NOT be blocked by Turn 1's question state.
  const turn2 = fixture(t, 'agy');
  turn2.ctx.task.roomId = turn1.ctx.task.roomId;
  turn2.ctx.task.workspacePath = turn1.ctx.task.workspacePath;
  turn2.ctx.task.externalSessionId = 'ask-pool-session';
  let steerPromise: ReturnType<AgyAcpAdapter['steer']> | undefined;
  turn2.ctx.emit = (ev) => {
    turn2.events.push(ev);
    if (ev.type === 'text_delta' && ev.delta === '收到回答，开始修改-' && !steerPromise) {
      steerPromise = adapter.steer(turn2.ctx.task.id, { prompt: '顺便构建验证', inputArtifacts: [] });
    }
  };
  await adapter.run(turn2.ctx);
  assert.equal(spawnCount, 1);
  assert.ok(steerPromise);
  assert.deepEqual(await steerPromise, { steered: true });
  assert.equal(turn2.events.filter((e) => e.type === 'questions_asked').length, 0);
  assert.equal(turn2.events.some((e) => e.type === 'tool_end'), false);
  assert.deepEqual(turn2.events.at(-1), { type: 'completed', finalText: '收到回答，开始修改-已改好！' });

  // Fresh process resume (no pooled memory): orphan tool_call_update without tool_call in current turn is also ignored.
  await pool.closeAll();
  const resumed = fixture(t, 'agy');
  resumed.ctx.task.externalSessionId = 'ask-pool-session';
  const resumeAdapter = new AgyAcpAdapter({
    spawn(_command, _args, opts) {
      const child = spawn(process.execPath, ['-e', String.raw`
        const fs = require('node:fs');
        const lines = require('node:readline').createInterface({ input: fs.createReadStream(null, { fd: 0 }) });
        const send = (msg) => fs.writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
        lines.on('line', (line) => {
          const { id, method } = JSON.parse(line);
          if (method === 'initialize') return send({ id, result: { protocolVersion: 1 } });
          if (method === 'session/resume') return send({ id, result: { sessionId: 'ask-pool-session' } });
          if (method === 'session/set_mode') return send({ id, result: {} });
          if (method === 'session/prompt') {
            send({
              method: 'session/update',
              params: {
                sessionId: 'ask-pool-session',
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'call_old_q',
                  name: 'ask_question',
                  status: 'in_progress',
                  rawInput: { questions: [{ question: 'Old?', options: ['Yes', 'No'], is_multi_select: false }] },
                },
              },
            });
            send({
              method: 'session/update',
              params: {
                sessionId: 'ask-pool-session',
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Resumed clean' } },
              },
            });
            return send({ id, result: { stopReason: 'end_turn' } });
          }
        });
      `], opts);
      return child;
    },
  });
  await resumeAdapter.run(resumed.ctx);
  assert.equal(resumed.events.filter((e) => e.type === 'questions_asked').length, 0);
  assert.deepEqual(resumed.events.at(-1), { type: 'completed', finalText: 'Resumed clean' });
});

test('pooled ACP questions without a unique ID deduplicate only within their turn', { timeout: 5000 }, async (t) => {
  const pool = new AcpSessionPool();
  t.after(() => pool.closeAll());
  let spawned = 0;
  const adapter = new AgyAcpAdapter({
    sessionPool: pool,
    spawn(_command, _args, opts) {
      spawned++;
      return spawn(process.execPath, ['-e', String.raw`
        const lines = require('node:readline').createInterface({ input: process.stdin });
        const send = (msg) => console.log(JSON.stringify({ jsonrpc: '2.0', ...msg }));
        const sessionId = 'no-id-session';
        let turn = 0;
        lines.on('line', (line) => {
          const { id, method } = JSON.parse(line);
          if (method === 'initialize') return send({ id, result: { protocolVersion: 1 } });
          if (method === 'session/new') return send({ id, result: { sessionId } });
          if (method !== 'session/prompt') return send({ id, result: {} });
          const rawInput = { questions: [{ question: 'Q' + (++turn), options: ['Y', 'N'] }] };
          for (const sessionUpdate of ['tool_call', 'tool_call_update']) {
            const update = { sessionUpdate, name: 'ask_question', rawInput, status: 'pending' };
            send({ method: 'session/update', params: { sessionId, update } });
          }
          send({ id, result: { stopReason: 'end_turn' } });
        });
      `], opts);
    },
  });
  const first = fixture(t, 'agy');
  const second = fixture(t, 'agy');
  second.ctx.task.roomId = first.ctx.task.roomId;
  second.ctx.task.workspacePath = first.ctx.task.workspacePath;
  second.ctx.task.externalSessionId = 'no-id-session';
  for (const [i, turn] of [first, second].entries()) {
    await adapter.run(turn.ctx);
    assert.equal(spawned, 1);
    const questions = turn.events.filter((event) => event.type === 'questions_asked');
    assert.deepEqual(questions.map((event) => event.prompt.questions[0].question), [`Q${i + 1}`]);
  }
});
