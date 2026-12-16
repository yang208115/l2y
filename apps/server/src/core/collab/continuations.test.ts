import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { RoomStreamEvent } from '@l2y/shared';
import { Hono } from 'hono';
import { captureChanges } from '../../adapters/process.js';
import { AdapterRegistry } from '../../adapters/types.js';
import { createRepositories } from '../../db/repos.js';
import { initDatabase } from '../../db/sqlite.js';
import { createRoomRoutes } from '../../routes/rooms.js';
import { ApprovalGate } from '../approvals.js';
import { ArtifactStore } from '../artifacts.js';
import { RoomEventBus } from '../events.js';
import { RoomHub } from '../hub.js';
import { recoverInterruptedState } from '../recovery.js';

function createCollabFixture(t: TestContext, options: { dbPath?: string; workspacePath?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-step1-test-'));
  const workspacePath = options.workspacePath ?? path.join(root, 'workspace');
  const dataDir = path.join(root, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(workspacePath, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const config = {
    dataDir,
    artifactsDir,
    dbPath: options.dbPath ?? ':memory:',
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test',
    defaultProvider: 'openai' as const,
  };

  const buildStack = () => {
    const db = initDatabase(config);
    const repos = createRepositories(db);
    const bus = new RoomEventBus();
    const adapters = new AdapterRegistry();
    const store = new ArtifactStore(config, repos.artifacts, bus);
    const hub = new RoomHub(repos, bus, new ApprovalGate(repos.approvals, bus), store, adapters);
    const app = new Hono().route('/api/rooms', createRoomRoutes(repos, bus, hub, store));
    return { db, repos, bus, adapters, store, hub, app };
  };

  const stack = buildStack();
  t.after(() => {
    if (stack.db.open) stack.db.close();
  });

  return { root, workspacePath, config, buildStack, ...stack };
}

function initTempGitRepo(dir: string, files: Record<string, string> = { 'base.txt': 'initial\n' }) {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
  git('init', '-q');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-qm', 'initial');
  return git;
}

test('out-of-order multi-steer receipts preserve FIFO queue > steer > handoff order and pause handoff', async (t) => {
  const { repos, adapters, hub, app, workspacePath } = createCollabFixture(t);
  const room = repos.rooms.create(
    { title: 'SteerOrder', workspacePath, participants: ['personal', 'agy'] },
    'default-personal',
  );

  let releaseRun!: () => void;
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  const receipts: Array<(status: 'delivered' | 'not_delivered') => void> = [];
  const executionOrder: string[] = [];

  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {
      releaseRun?.();
    },
    steer: async () => ({
      steered: true,
      delivery: new Promise<'delivered' | 'not_delivered'>((resolve) => {
        receipts.push(resolve);
      }),
    }),
    run: async ({ task, emit }) => {
      executionOrder.push(`personal:${task.prompt}`);
      if (task.prompt === 'initial') {
        markReady();
        await new Promise<void>((resolve) => {
          releaseRun = resolve;
        });
        emit({ type: 'completed', finalText: 'done\n@agy handoff-after-steers' });
        return;
      }
      emit({ type: 'completed', finalText: `reply:${task.prompt}` });
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ task, emit }) => {
      executionOrder.push(`agy:${task.prompt}`);
      emit({ type: 'completed', finalText: 'agy-ok' });
    },
  });

  const { task: t1 } = hub.dispatchMessage(room.id, { content: 'initial', inputArtifactIds: [] });
  await ready;

  const enqueue = async (content: string) => {
    const res = await app.request(`/api/rooms/${room.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content, targetAgent: 'personal', inputArtifactIds: [] }),
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as { queuedMessage: { id: string } }).queuedMessage.id;
  };

  const s1Id = await enqueue('steer-1');
  const s2Id = await enqueue('steer-2');
  await enqueue('queued-1');

  assert.equal((await app.request(`/api/rooms/${room.id}/queue/${s1Id}/send-now`, { method: 'POST' })).status, 201);
  assert.equal((await app.request(`/api/rooms/${room.id}/queue/${s2Id}/send-now`, { method: 'POST' })).status, 201);
  assert.equal(receipts.length, 2);

  // Resolve receipts out-of-order: steer-2 fails first, steer-1 fails second.
  releaseRun();
  await new Promise((r) => setTimeout(r, 20));
  receipts[1]('not_delivered');
  await new Promise((r) => setTimeout(r, 20));
  receipts[0]('not_delivered');

  await t.waitFor(() => {
    assert.equal(hub.isRoomBusy(room.id), false);
    assert.equal(executionOrder.length, 4);
  });

  assert.deepEqual(executionOrder, [
    'personal:initial',
    'personal:queued-1',
    'personal:steer-1',
    'personal:steer-2',
  ]);

  const paused = repos.tasks.pausedHandoffs(room.id);
  assert.equal(paused.length, 1);
  assert.equal(paused[0].reason, 'queue');
  assert.equal(paused[0].handoff.sourceTaskId, t1.id);
  assert.equal(repos.tasks.nextSteer(room.id), undefined);
});

test('steer-only preemption pauses handoff with reason steer and supports single-use resume', async (t) => {
  const { repos, adapters, hub, app, workspacePath } = createCollabFixture(t);
  const room = repos.rooms.create(
    { title: 'SteerOnlyPause', workspacePath, participants: ['personal', 'agy'] },
    'default-personal',
  );

  let releaseRun!: () => void;
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  let agyHandoffCalls = 0;

  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {
      releaseRun?.();
    },
    steer: async () => ({
      steered: true,
      delivery: Promise.resolve('not_delivered' as const),
    }),
    run: async ({ task, emit }) => {
      if (task.prompt === 'start') {
        markReady();
        await new Promise<void>((resolve) => {
          releaseRun = resolve;
        });
        emit({ type: 'completed', finalText: 'need agy\n@agy next' });
        return;
      }
      emit({ type: 'completed', finalText: 'steer-handled' });
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ task, emit }) => {
      if (task.handoff) agyHandoffCalls++;
      emit({ type: 'completed', finalText: 'agy-resumed' });
    },
  });

  const { task: t1 } = hub.dispatchMessage(room.id, { content: 'start', inputArtifactIds: [] });
  await ready;

  const qRes = await app.request(`/api/rooms/${room.id}/queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'missed steer', targetAgent: 'personal', inputArtifactIds: [] }),
  });
  const qId = ((await qRes.json()) as { queuedMessage: { id: string } }).queuedMessage.id;
  assert.equal((await app.request(`/api/rooms/${room.id}/queue/${qId}/send-now`, { method: 'POST' })).status, 201);

  releaseRun();
  await t.waitFor(() => {
    assert.equal(hub.isRoomBusy(room.id), false);
    assert.ok(repos.tasks.listByRoom(room.id).some((tk) => tk.prompt === 'missed steer' && tk.status === 'completed'));
  });

  assert.equal(agyHandoffCalls, 0);
  const paused = repos.tasks.pausedHandoffs(room.id);
  assert.equal(paused.length, 1);
  assert.equal(paused[0].reason, 'steer');
  assert.equal(paused[0].handoff.sourceTaskId, t1.id);

  const resumeUrl = `/api/rooms/${room.id}/handoffs/${t1.id}/resume`;
  const firstResume = await app.request(resumeUrl, { method: 'POST' });
  assert.equal(firstResume.status, 201);
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  assert.equal(agyHandoffCalls, 1);

  // Duplicate resume must return 409 without creating another task.
  const secondResume = await app.request(resumeUrl, { method: 'POST' });
  assert.equal(secondResume.status, 409);
  assert.equal(agyHandoffCalls, 1);
  assert.deepEqual(repos.tasks.pausedHandoffs(room.id), []);
});

test('uncertain steer delivery pauses handoff with reason uncertain, warns user, and allows discard', async (t) => {
  const { repos, adapters, hub, app, workspacePath } = createCollabFixture(t);
  const room = repos.rooms.create(
    { title: 'UncertainDelivery', workspacePath, participants: ['personal', 'agy'] },
    'default-personal',
  );

  let releaseRun!: () => void;
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  let agyRan = false;

  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {
      releaseRun?.();
    },
    steer: async () => ({
      steered: true,
      delivery: Promise.reject(new Error('receipt channel broke')),
    }),
    run: async ({ emit }) => {
      markReady();
      await new Promise<void>((resolve) => {
        releaseRun = resolve;
      });
      emit({ type: 'completed', finalText: 'finished\n@agy next' });
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      agyRan = true;
      emit({ type: 'completed', finalText: 'should not auto run' });
    },
  });

  const { task: t1 } = hub.dispatchMessage(room.id, { content: 'go', inputArtifactIds: [] });
  await ready;

  const qRes = await app.request(`/api/rooms/${room.id}/queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'uncertain steer', targetAgent: 'personal', inputArtifactIds: [] }),
  });
  const qId = ((await qRes.json()) as { queuedMessage: { id: string } }).queuedMessage.id;
  assert.equal((await app.request(`/api/rooms/${room.id}/queue/${qId}/send-now`, { method: 'POST' })).status, 201);

  releaseRun();
  await t.waitFor(() => {
    assert.equal(hub.isRoomBusy(room.id), false);
    assert.equal(repos.tasks.pausedHandoffs(room.id).length, 1);
  });

  assert.equal(agyRan, false);
  const paused = repos.tasks.pausedHandoffs(room.id);
  assert.equal(paused[0].reason, 'uncertain');
  assert.ok(
    repos.messages.listByRoom(room.id).some(
      (m) => m.senderType === 'system' && m.content.includes('无法确认任务收尾或引导投递结果'),
    ),
  );

  const discardUrl = `/api/rooms/${room.id}/handoffs/${t1.id}`;
  assert.equal((await app.request(discardUrl, { method: 'DELETE' })).status, 200);
  assert.equal((await app.request(discardUrl, { method: 'DELETE' })).status, 404);
  assert.deepEqual(repos.tasks.pausedHandoffs(room.id), []);
});

test('paused handoffs survive on-disk SQLite restart, enforce route 404 & queue guards, and resume once', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-restart-db-'));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const dbPath = path.join(tempRoot, 'restart.db');
  const fixture = createCollabFixture(t, { dbPath });

  const room = fixture.repos.rooms.create(
    { title: 'RestartPersist', workspacePath: fixture.workspacePath, participants: ['codex', 'agy'] },
    'default-personal',
  );

  let releaseFirst!: () => void;
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  fixture.adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {
      releaseFirst?.();
    },
    run: async ({ task, emit }) => {
      if (task.prompt === '@codex first') {
        markReady();
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        emit({ type: 'completed', finalText: 'codex-step\n@agy continue' });
        return;
      }
      emit({ type: 'completed', finalText: 'codex-follow' });
    },
  });
  fixture.adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => emit({ type: 'completed', finalText: 'agy-after-restart' }),
  });

  const { task: t1 } = fixture.hub.dispatchMessage(room.id, { content: '@codex first', inputArtifactIds: [] });
  await ready;
  fixture.hub.enqueueMessage(room.id, { content: '@codex user-follow', inputArtifactIds: [] });
  releaseFirst();

  await t.waitFor(() => {
    assert.equal(fixture.hub.isRoomBusy(room.id), false);
    assert.equal(fixture.hub.listQueuedMessages(room.id).length, 0);
  });

  assert.equal(fixture.repos.tasks.pausedHandoffs(room.id).length, 1);
  fixture.db.close();

  // Reopen the same on-disk SQLite DB after simulated server restart.
  const reopened = fixture.buildStack();
  t.after(() => {
    if (reopened.db.open) reopened.db.close();
  });
  recoverInterruptedState({ db: reopened.db, repos: reopened.repos, bus: reopened.bus });

  let agyRunCount = 0;
  reopened.adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ task, emit }) => {
      if (task.handoff?.sourceTaskId === t1.id) agyRunCount++;
      emit({ type: 'completed', finalText: 'agy-restarted-ok' });
    },
  });

  // Route 404 checks for nonexistent rooms.
  assert.equal((await reopened.app.request(`/api/rooms/missing-room/handoffs/${t1.id}/resume`, { method: 'POST' })).status, 404);
  assert.equal((await reopened.app.request(`/api/rooms/missing-room/handoffs/${t1.id}`, { method: 'DELETE' })).status, 404);

  const listRes = await reopened.app.request(`/api/rooms/${room.id}/handoffs`);
  assert.equal(listRes.status, 200);
  const listed = (await listRes.json()) as { paused: Array<{ handoff: { sourceTaskId: string } }> };
  assert.equal(listed.paused.length, 1);
  assert.equal(listed.paused[0].handoff.sourceTaskId, t1.id);

  // While a persisted user queued message exists (e.g. paused after a crash/failure), resume must be blocked with 409.
  const queuedDuringPause = reopened.repos.queuedMessages.create({
    roomId: room.id,
    content: '@codex wait-first',
    targetAgent: 'codex',
    inputArtifactIds: [],
  });
  assert.equal(
    (await reopened.app.request(`/api/rooms/${room.id}/handoffs/${t1.id}/resume`, { method: 'POST' })).status,
    409,
  );
  assert.equal(agyRunCount, 0);

  // Clear queue, then resume once; duplicate resume returns 409.
  reopened.hub.deleteQueuedMessage(room.id, queuedDuringPause.id);
  const resumeOk = await reopened.app.request(`/api/rooms/${room.id}/handoffs/${t1.id}/resume`, { method: 'POST' });
  assert.equal(resumeOk.status, 201);
  await t.waitFor(() => assert.equal(reopened.hub.isRoomBusy(room.id), false));
  assert.equal(agyRunCount, 1);

  const resumeDup = await reopened.app.request(`/api/rooms/${room.id}/handoffs/${t1.id}/resume`, { method: 'POST' });
  assert.equal(resumeDup.status, 409);
  assert.equal(agyRunCount, 1);
});

test('stale deferred steer is cleared on permanent workspace mismatch so future handoffs are not permanently blocked', async (t) => {
  const { root, repos, adapters, hub, app, workspacePath } = createCollabFixture(t);
  const nextWorkspace = path.join(root, 'workspace-2');
  fs.mkdirSync(nextWorkspace, { recursive: true });

  const room = repos.rooms.create(
    { title: 'PoisonSteer', workspacePath, participants: ['personal', 'agy'] },
    'default-personal',
  );

  let releaseT1!: () => void;
  let markT1Ready!: () => void;
  const t1Ready = new Promise<void>((resolve) => {
    markT1Ready = resolve;
  });
  let agyCount = 0;

  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {
      releaseT1?.();
    },
    steer: async () => ({
      steered: true,
      delivery: Promise.resolve('not_delivered' as const),
    }),
    run: async ({ task, emit }) => {
      if (task.prompt === 't1') {
        markT1Ready();
        await new Promise<void>((resolve) => {
          releaseT1 = resolve;
        });
        emit({ type: 'completed', finalText: 't1-done' });
        return;
      }
      if (task.prompt === 't2') {
        emit({ type: 'completed', finalText: 't2-done\n@agy from-t2' });
        return;
      }
      emit({ type: 'completed', finalText: 't3-done\n@agy from-t3' });
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      agyCount++;
      emit({ type: 'completed', finalText: 'agy-ok' });
    },
  });

  // T1 records an undelivered steer while bound to workspacePath.
  hub.dispatchMessage(room.id, { content: 't1', inputArtifactIds: [] });
  await t1Ready;
  const qRes = await app.request(`/api/rooms/${room.id}/queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'stale steer', targetAgent: 'personal', inputArtifactIds: [] }),
  });
  const qId = ((await qRes.json()) as { queuedMessage: { id: string } }).queuedMessage.id;
  await app.request(`/api/rooms/${room.id}/queue/${qId}/send-now`, { method: 'POST' });

  // Prevent auto-dispatch during T1 finish by queueing an agent run after updating workspace,
  // or directly test the stale steer left behind when workspace changes before T2 finishes:
  // Enqueue T2? Wait: instead, temporarily suppress auto-drain by updating workspace AFTER T1 creates deferred steer:
  // Actually, if T1 is still running when workspace changes, T1's advanceRoom will hit dispatchDeferredSteer immediately!
  // Let's change workspace while T1 is running, let T1 finish -> deferred steer clears once; then T2 runs cleanly.
  repos.rooms.update(room.id, { workspacePath: nextWorkspace });
  releaseT1();

  await t.waitFor(() => {
    assert.equal(hub.isRoomBusy(room.id), false);
    assert.ok(
      repos.messages.listByRoom(room.id).some(
        (m) => m.senderType === 'system' && m.content.includes('引导消息或工作区已变更'),
      ),
    );
  });
  assert.equal(repos.tasks.nextSteer(room.id), undefined);

  // Now simulate a new turn T2 with a handoff to @agy: it must NOT be blocked by the stale steer.
  hub.dispatchMessage(room.id, { content: 't2', inputArtifactIds: [] });
  await t.waitFor(() => {
    assert.equal(hub.isRoomBusy(room.id), false);
    assert.equal(agyCount, 1);
  });

  // Also test deferred steer invalidated between two completed turns (using a second queued message to pause T2's steer, or direct deferSteer check).
  hub.dispatchMessage(room.id, { content: 't3', inputArtifactIds: [] });
  await t.waitFor(() => {
    assert.equal(hub.isRoomBusy(room.id), false);
    assert.equal(agyCount, 2);
  });
});

test('RoomHub persists treeBefore/treeAfter/headBefore/headAfter/treeComplete for read-only, mutating, incomplete, non-git, and cancelled tasks', async (t) => {
  const { root, repos, adapters, bus, hub, workspacePath } = createCollabFixture(t);
  initTempGitRepo(workspacePath);

  let mode: 'readonly' | 'mutate' | 'cancel' = 'readonly';
  let releaseCancel!: () => void;
  let markCancelReady!: () => void;
  const cancelReady = new Promise<void>((resolve) => {
    markCancelReady = resolve;
  });

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {
      releaseCancel?.();
    },
    run: async (ctx) => {
      if (mode === 'readonly') {
        // Deliberately do NOT call captureChanges(ctx).
        ctx.emit({ type: 'completed', finalText: 'read-only check' });
        return;
      }
      if (mode === 'mutate') {
        fs.writeFileSync(path.join(ctx.task.workspacePath, 'base.txt'), 'updated-by-codex\n');
        await captureChanges(ctx);
        ctx.emit({ type: 'completed', finalText: 'mutated' });
        return;
      }
      ctx.emit({ type: 'text_delta', delta: 'halfway' });
      markCancelReady();
      await new Promise<void>((resolve) => {
        releaseCancel = resolve;
      });
    },
  });

  // 1. Read-only / no-diff turn in clean git root -> treeComplete = true, treeBefore === treeAfter
  const room = repos.rooms.create(
    { title: 'GitSnap', workspacePath, participants: ['codex'] },
    'default-personal',
  );
  const { task: roTask } = hub.dispatchMessage(room.id, { content: '@codex read', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  const persistedRo = repos.tasks.getById(roTask.id)!;
  assert.ok(persistedRo.treeBefore && persistedRo.treeAfter);
  assert.equal(persistedRo.treeBefore, persistedRo.treeAfter);
  assert.ok(persistedRo.headBefore && persistedRo.headBefore === persistedRo.headAfter);
  assert.equal(persistedRo.treeComplete, true);

  // 2. Mutating turn calling captureChanges -> treeComplete = true, treeBefore !== treeAfter
  mode = 'mutate';
  const { task: mutTask } = hub.dispatchMessage(room.id, { content: '@codex edit', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  const persistedMut = repos.tasks.getById(mutTask.id)!;
  assert.ok(persistedMut.treeBefore && persistedMut.treeAfter);
  assert.notEqual(persistedMut.treeBefore, persistedMut.treeAfter);
  assert.equal(persistedMut.headBefore, persistedMut.headAfter);
  assert.equal(persistedMut.treeComplete, true);

  // 3. Cancelled turn -> persists treeAfter/treeComplete quietly without extra running task_updated event
  mode = 'cancel';
  const events: RoomStreamEvent[] = [];
  const unsub = bus.subscribe(room.id, (evt) => events.push(evt));
  const { task: cancelTarget } = hub.dispatchMessage(room.id, { content: '@codex cancel', inputArtifactIds: [] });
  await cancelReady;
  const startIdx = events.length;
  const cancelledTask = await hub.cancelTask(cancelTarget.id);
  unsub();
  assert.equal(cancelledTask?.status, 'cancelled');
  assert.ok(cancelledTask?.treeBefore && cancelledTask?.treeAfter);
  assert.equal(cancelledTask?.treeBefore, cancelledTask?.treeAfter);
  assert.equal(cancelledTask?.treeComplete, true);
  const cancelSlice = events.slice(startIdx);
  const partialIdx = cancelSlice.findIndex((e) => e.type === 'message_created' && e.message.senderType === 'codex');
  const cancelEvtIdx = cancelSlice.findIndex(
    (e) => e.type === 'task_updated' && e.task.id === cancelTarget.id && e.task.status === 'cancelled',
  );
  assert.ok(partialIdx >= 0 && cancelEvtIdx > partialIdx);
  const spuriousRunning = cancelSlice
    .slice(partialIdx, cancelEvtIdx)
    .some((e) => e.type === 'task_updated' && e.task.id === cancelTarget.id && e.task.status === 'running');
  assert.equal(spuriousRunning, false);

  // 4. Subdirectory workspace -> treeComplete = false
  mode = 'readonly';
  const subDir = path.join(workspacePath, 'packages', 'sub');
  fs.mkdirSync(subDir, { recursive: true });
  const subRoom = repos.rooms.create(
    { title: 'SubDir', workspacePath: subDir, participants: ['codex'] },
    'default-personal',
  );
  const { task: subTask } = hub.dispatchMessage(subRoom.id, { content: '@codex sub', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(subRoom.id), false));
  const persistedSub = repos.tasks.getById(subTask.id)!;
  assert.ok(persistedSub.treeBefore && persistedSub.treeAfter);
  assert.equal(persistedSub.treeComplete, false);

  // 5. Sensitive .env in repo root -> treeComplete = false
  fs.writeFileSync(path.join(workspacePath, '.env'), 'SECRET=1\n');
  const { task: envTask } = hub.dispatchMessage(room.id, { content: '@codex env', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  const persistedEnv = repos.tasks.getById(envTask.id)!;
  assert.ok(persistedEnv.treeBefore && persistedEnv.treeAfter);
  assert.equal(persistedEnv.treeComplete, false);
  fs.rmSync(path.join(workspacePath, '.env'));

  // 6. Oversized untracked file (> 2 MiB) -> treeComplete = false
  fs.writeFileSync(path.join(workspacePath, 'huge.bin'), Buffer.alloc(2 * 1024 * 1024 + 512, 0x41));
  const { task: hugeTask } = hub.dispatchMessage(room.id, { content: '@codex huge', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  const persistedHuge = repos.tasks.getById(hugeTask.id)!;
  assert.ok(persistedHuge.treeBefore && persistedHuge.treeAfter);
  assert.equal(persistedHuge.treeComplete, false);
  fs.rmSync(path.join(workspacePath, 'huge.bin'));

  // 7. Non-Git workspace -> no treeBefore/treeAfter, treeComplete = false
  const nonGitDir = path.join(root, 'plain-dir');
  fs.mkdirSync(nonGitDir, { recursive: true });
  const nonGitRoom = repos.rooms.create(
    { title: 'NonGit', workspacePath: nonGitDir, participants: ['codex'] },
    'default-personal',
  );
  const { task: nonGitTask } = hub.dispatchMessage(nonGitRoom.id, { content: '@codex plain', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(nonGitRoom.id), false));
  const persistedNonGit = repos.tasks.getById(nonGitTask.id)!;
  assert.equal(persistedNonGit.treeBefore, undefined);
  assert.equal(persistedNonGit.treeAfter, undefined);
  assert.equal(persistedNonGit.treeComplete, false);
});
