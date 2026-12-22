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
