import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { RoomStreamEvent } from '@l2y/shared';
import { Hono } from 'hono';
import { AdapterRegistry } from '../adapters/types.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createApprovalRoutes } from '../routes/approvals.js';
import { ApprovalGate } from './approvals.js';
import { ArtifactStore } from './artifacts.js';
import { RoomEventBus } from './events.js';
import { RoomHub } from './hub.js';

function createApprovalFixture(t: TestContext, defaultTimeoutMs = 5000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-approvals-test-'));
  const artifactsDir = path.join(dir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  const db = initDatabase({
    dataDir: dir,
    artifactsDir,
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test',
    defaultProvider: 'openai',
  });
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const gate = new ApprovalGate(repos.approvals, bus, defaultTimeoutMs);
  const app = new Hono().route('/api/approvals', createApprovalRoutes(repos.approvals, gate));
  const room = repos.rooms.create({ title: 'ApprovalTest', participants: ['personal', 'agy'] }, 'default-personal');

  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  const postResolve = (id: string, approved: boolean) =>
    app.request(`/api/approvals/${id}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved }),
    });

  return { dir, db, repos, bus, gate, app, room, events, postResolve };
}

test('denied approval cannot be overwritten by subsequent approve and emits approval_resolved once', async (t) => {
  const { repos, gate, room, events, postResolve } = createApprovalFixture(t);

  const pendingPromise = gate.request({
    roomId: room.id,
    taskId: 'task-1',
    agent: 'personal',
    toolName: 'write_file',
    description: 'write a.txt',
    payload: { path: 'a.txt' },
  });

  const [pending] = repos.approvals.listPending(room.id);
  assert.ok(pending);

  const denyRes = await postResolve(pending.id, false);
  assert.equal(denyRes.status, 200);
  const denyBody = (await denyRes.json()) as { approval: { status: string; resolvedAt?: number } };
  assert.equal(denyBody.approval.status, 'denied');
  assert.equal(await pendingPromise, false);

  const lateApproveRes = await postResolve(pending.id, true);
  assert.equal(lateApproveRes.status, 409);
  const lateBody = (await lateApproveRes.json()) as { approval: { status: string; resolvedAt?: number } };
  assert.equal(lateBody.approval.status, 'denied');
  assert.equal(lateBody.approval.resolvedAt, denyBody.approval.resolvedAt);

  assert.equal(repos.approvals.getById(pending.id)?.status, 'denied');
  assert.equal(repos.approvals.listPending(room.id).length, 0);
  assert.equal(events.filter((e) => e.type === 'approval_resolved').length, 1);
});

test('approved approval cannot be overwritten by subsequent deny and emits approval_resolved once', async (t) => {
  const { repos, gate, room, events, postResolve } = createApprovalFixture(t);

  const pendingPromise = gate.request({
    roomId: room.id,
    taskId: 'task-2',
    agent: 'personal',
    toolName: 'run_command',
    description: 'ls',
    payload: { command: 'ls' },
  });

  const [pending] = repos.approvals.listPending(room.id);
  const approveRes = await postResolve(pending.id, true);
  assert.equal(approveRes.status, 200);
  assert.equal(await pendingPromise, true);

  const lateDenyRes = await postResolve(pending.id, false);
  assert.equal(lateDenyRes.status, 409);
  const lateBody = (await lateDenyRes.json()) as { approval: { status: string } };
  assert.equal(lateBody.approval.status, 'approved');

  assert.equal(repos.approvals.getById(pending.id)?.status, 'approved');
  assert.equal(events.filter((e) => e.type === 'approval_resolved').length, 1);
});

test('duplicate and concurrent approvals are idempotent and emit approval_resolved once', async (t) => {
  const { repos, gate, room, events, postResolve } = createApprovalFixture(t);

  const pendingPromise = gate.request({
    roomId: room.id,
    taskId: 'task-3',
    agent: 'agy',
    toolName: 'edit',
    description: 'edit file',
    payload: {},
  });

  const [pending] = repos.approvals.listPending(room.id);

  const [r1, r2, r3] = await Promise.all([
    postResolve(pending.id, true),
    postResolve(pending.id, true),
    postResolve(pending.id, false),
  ]);

  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 409);
  assert.equal(await pendingPromise, true);

  const againSame = await postResolve(pending.id, true);
  assert.equal(againSame.status, 200);
  assert.equal(((await againSame.json()) as { approval: { status: string } }).approval.status, 'approved');
  assert.equal(repos.approvals.getById(pending.id)?.status, 'approved');
  assert.equal(events.filter((e) => e.type === 'approval_resolved').length, 1);
});

test('timeout vs manual approval race converges to a single terminal status and single SSE event', async (t) => {
  const { repos, gate, room, events, postResolve } = createApprovalFixture(t, 40);

  // Case 1: timeout wins first, manual approval arrives late -> 409 and stays timeout.
  const timedOutPromise = gate.request({
    roomId: room.id,
    taskId: 'task-timeout-1',
    agent: 'codex',
    toolName: 'shell',
    description: 'slow cmd',
    payload: {},
    timeoutMs: 25,
  });
  const [p1] = repos.approvals.listPending(room.id);
  assert.equal(await timedOutPromise, false);

  const lateManual = await postResolve(p1.id, true);
  assert.equal(lateManual.status, 409);
  assert.equal(repos.approvals.getById(p1.id)?.status, 'timeout');
  assert.equal(events.filter((e) => e.type === 'approval_resolved' && e.approval.id === p1.id).length, 1);

  // Case 2: manual approval wins before timeout fires -> stays approved after timeout window passes.
  const manualFirstPromise = gate.request({
    roomId: room.id,
    taskId: 'task-timeout-2',
    agent: 'codex',
    toolName: 'shell',
    description: 'fast approval',
    payload: {},
    timeoutMs: 35,
  });
  const [p2] = repos.approvals.listPending(room.id);
  const manualRes = await postResolve(p2.id, true);
  assert.equal(manualRes.status, 200);
  assert.equal(await manualFirstPromise, true);

  await delay(60);
  assert.equal(repos.approvals.getById(p2.id)?.status, 'approved');
  assert.equal(events.filter((e) => e.type === 'approval_resolved' && e.approval.id === p2.id).length, 1);
});

test('task cancellation vs manual approval race resolves atomically with a single SSE event', async (t) => {
  const { dir, repos, bus, gate, room, events, postResolve } = createApprovalFixture(t);
  const adapters = new AdapterRegistry();
  const artifacts = new ArtifactStore(
    {
      dataDir: dir,
      artifactsDir: path.join(dir, 'artifacts'),
      dbPath: ':memory:',
      host: '127.0.0.1',
      port: 4321,
      defaultModel: 'test',
      defaultProvider: 'openai',
    },
    repos.artifacts,
    bus,
  );
  const hub = new RoomHub(repos, bus, gate, artifacts, adapters);

  let approvalDecision: boolean | undefined;
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ task, requestApproval, signal }) => {
      approvalDecision = await requestApproval({
        roomId: task.roomId,
        taskId: task.id,
        agent: 'agy',
        toolName: 'edit',
        description: 'race edit',
        payload: {},
      });
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
  });

  const workspacePath = path.join(dir, 'workspace');
  fs.mkdirSync(workspacePath, { recursive: true });
  const agyRoom = repos.rooms.create(
    { title: 'RaceRoom', workspacePath, participants: ['personal', 'agy'] },
    'default-personal',
  );
  bus.subscribe(agyRoom.id, (evt) => events.push(evt));

  const { task } = hub.dispatchMessage(agyRoom.id, { content: '@agy edit', inputArtifactIds: [] });
  await t.waitFor(() => {
    assert.equal(repos.approvals.listPending(agyRoom.id).length, 1);
  });

  const [pending] = repos.approvals.listPending(agyRoom.id);
  const [cancelRes, manualRes] = await Promise.all([
    hub.cancelTask(task.id),
    postResolve(pending.id, true),
  ]);

  assert.equal(cancelRes?.status, 'cancelled');
  const finalStatus = repos.approvals.getById(pending.id)?.status;
  assert.ok(finalStatus === 'denied' || finalStatus === 'approved');
  if (finalStatus === 'denied') {
    assert.equal(manualRes.status, 409);
    assert.equal(approvalDecision, false);
  } else {
    assert.equal(manualRes.status, 200);
    assert.equal(approvalDecision, true);
  }
  assert.equal(repos.approvals.listPending(room.id).length, 0);
  assert.equal(events.filter((e) => e.type === 'approval_resolved' && e.approval.id === pending.id).length, 1);
});

test('batch approveAllForRoom only transitions pending approvals and skips already resolved ones', async (t) => {
  const { repos, gate, room, events } = createApprovalFixture(t);

  const p1 = gate.request({
    roomId: room.id,
    taskId: 't1',
    agent: 'personal',
    toolName: 'write_file',
    description: 'file 1',
    payload: {},
  });
  const p2 = gate.request({
    roomId: room.id,
    taskId: 't1',
    agent: 'personal',
    toolName: 'write_file',
    description: 'file 2',
    payload: {},
  });
  const p3 = gate.request({
    roomId: room.id,
    taskId: 't2',
    agent: 'agy',
    toolName: 'run_command',
    description: 'cmd 3',
    payload: {},
  });

  const pendingList = repos.approvals.listPending(room.id);
  assert.equal(pendingList.length, 3);

  // Deny the first one before batch approveAllForRoom runs.
  const deniedFirst = gate.resolve(pendingList[0].id, false);
  assert.equal(deniedFirst?.status, 'denied');
  assert.equal(await p1, false);

  const batchApproved = gate.approveAllForRoom(room.id);
  assert.equal(batchApproved.length, 2);
  assert.deepEqual(
    batchApproved.map((a) => a.id).sort(),
    [pendingList[1].id, pendingList[2].id].sort(),
  );
  assert.equal(await p2, true);
  assert.equal(await p3, true);

  // Calling approveAllForRoom again must be a no-op.
  assert.deepEqual(gate.approveAllForRoom(room.id), []);
  assert.equal(repos.approvals.getById(pendingList[0].id)?.status, 'denied');
  assert.equal(repos.approvals.getById(pendingList[1].id)?.status, 'approved');
  assert.equal(repos.approvals.getById(pendingList[2].id)?.status, 'approved');
  assert.equal(events.filter((e) => e.type === 'approval_resolved').length, 3);
});
