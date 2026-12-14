import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { RoomEventBus } from './events.js';
import {
  DEFAULT_INTERRUPTED_TASK_ERROR,
  InstanceLock,
  recoverInterruptedState,
} from './recovery.js';

function createRecoveryFixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-recovery-test-'));
  const artifactsDir = path.join(dir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  const dbPath = path.join(dir, 'l2y.db');
  const db = initDatabase({
    dataDir: dir,
    artifactsDir,
    dbPath,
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
  return { dir, dbPath, db, repos, bus };
}

test('startup recovery converges non-terminal tasks and pending approvals while preserving history and sessions', (t) => {
  const { db, repos, bus, dir } = createRecoveryFixture(t);
  const room = repos.rooms.create({ title: 'Recover', participants: ['personal', 'codex', 'agy'] }, 'default-personal');

  const userMsg = repos.messages.create({
    roomId: room.id,
    senderType: 'user',
    senderName: '主人',
    targetAgent: 'codex',
    content: 'run task',
    artifactIds: [],
    createdAt: 100,
  });

  const artifactFile = path.join(dir, 'artifacts', room.id, 'art-1.diff');
  fs.mkdirSync(path.dirname(artifactFile), { recursive: true });
  fs.writeFileSync(artifactFile, 'diff --git a/a.ts b/a.ts');
  repos.artifacts.create({
    id: 'art-1',
    roomId: room.id,
    taskId: 't-running',
    producer: 'codex',
    type: 'git_diff',
    title: 'partial diff',
    summary: 'a.ts',
    filePath: artifactFile,
    byteSize: 21,
    createdAt: 150,
  });

  const completedTask = repos.tasks.create({
    id: 't-done',
    roomId: room.id,
    agent: 'personal',
    workspacePath: '',
    prompt: 'already finished',
    inputArtifactIds: [],
    externalSessionId: 'ext-done',
    status: 'completed',
    round: 1,
    summary: 'done summary',
    outputArtifactIds: [],
    startedAt: 50,
    finishedAt: 80,
  });

  repos.tasks.create({
    id: 't-queued',
    roomId: room.id,
    agent: 'agy',
    workspacePath: '/tmp/ws',
    prompt: 'queued work',
    inputArtifactIds: [],
    externalSessionId: 'ext-agy-1',
    status: 'queued',
    round: 2,
    outputArtifactIds: [],
    startedAt: 110,
  });

  repos.tasks.create({
    id: 't-running',
    roomId: room.id,
    agent: 'codex',
    workspacePath: '/tmp/ws',
    prompt: 'running work',
    inputArtifactIds: [],
    externalSessionId: 'ext-codex-1',
    status: 'running',
    round: 3,
    outputArtifactIds: ['art-1'],
    startedAt: 120,
  });

  repos.tasks.create({
    id: 't-waiting',
    roomId: room.id,
    agent: 'personal',
    workspacePath: '',
    prompt: 'waiting approval',
    inputArtifactIds: [],
    status: 'waiting_approval',
    round: 4,
    outputArtifactIds: [],
    startedAt: 130,
  });

  repos.approvals.create({
    id: 'app-pending',
    roomId: room.id,
    taskId: 't-waiting',
    agent: 'personal',
    toolName: 'write_file',
    description: 'write x',
    payload: {},
    status: 'pending',
    createdAt: 135,
  });

  repos.approvals.create({
    id: 'app-approved',
    roomId: room.id,
    taskId: 't-done',
    agent: 'personal',
    toolName: 'run_command',
    description: 'echo ok',
    payload: {},
    status: 'approved',
    createdAt: 60,
    resolvedAt: 65,
  });

  const first = recoverInterruptedState({ db, repos, bus });
  assert.equal(first.skipped, false);
  assert.equal(first.recoveredTasks.length, 3);
  assert.equal(first.resolvedApprovals.length, 1);

  assert.equal(repos.tasks.listNonTerminal().length, 0);
  assert.equal(repos.approvals.listPending().length, 0);

  for (const id of ['t-queued', 't-running', 't-waiting']) {
    const tRecovered = repos.tasks.getById(id)!;
    assert.equal(tRecovered.status, 'failed');
    assert.equal(tRecovered.error, DEFAULT_INTERRUPTED_TASK_ERROR);
    assert.ok(tRecovered.finishedAt && tRecovered.finishedAt >= tRecovered.startedAt);
  }

  // Preserved externalSessionId, outputArtifactIds, historical messages, and artifacts.
  assert.equal(repos.tasks.getById('t-running')?.externalSessionId, 'ext-codex-1');
  assert.deepEqual(repos.tasks.getById('t-running')?.outputArtifactIds, ['art-1']);
  assert.equal(repos.tasks.getLatestExternalSessionId(room.id, 'codex', '/tmp/ws'), 'ext-codex-1');
  assert.equal(repos.tasks.getLatestExternalSessionId(room.id, 'agy', '/tmp/ws'), 'ext-agy-1');
  assert.equal(repos.artifacts.getById('art-1')?.filePath, artifactFile);

  // Completed task and previously resolved approval must be untouched.
  const untouched = repos.tasks.getById(completedTask.id)!;
  assert.equal(untouched.status, 'completed');
  assert.equal(untouched.finishedAt, 80);
  assert.equal(untouched.summary, 'done summary');
  assert.equal(repos.approvals.getById('app-approved')?.status, 'approved');
  assert.equal(repos.approvals.getById('app-approved')?.resolvedAt, 65);
  assert.equal(repos.approvals.getById('app-pending')?.status, 'denied');

  const messagesAfterFirst = repos.messages.listByRoom(room.id);
  assert.equal(messagesAfterFirst[0].id, userMsg.id);
  assert.equal(messagesAfterFirst.filter((m) => m.senderType === 'system').length, 3);

  // Second run of recovery must be strictly idempotent.
  const second = recoverInterruptedState({ db, repos, bus });
  assert.equal(second.skipped, false);
  assert.equal(second.recoveredTasks.length, 0);
  assert.equal(second.resolvedApprovals.length, 0);
  assert.equal(repos.messages.listByRoom(room.id).length, messagesAfterFirst.length);
});

test('InstanceLock blocks recovery when an active sibling instance holds the DB lock and reclaims stale locks', (t) => {
  const { db, repos, bus, dbPath } = createRecoveryFixture(t);
  const room = repos.rooms.create({ title: 'LockTest', participants: ['personal'] }, 'default-personal');
  repos.tasks.create({
    id: 't-live',
    roomId: room.id,
    agent: 'personal',
    workspacePath: '',
    prompt: 'still running in active sibling',
    inputArtifactIds: [],
    status: 'running',
    round: 1,
    outputArtifactIds: [],
    startedAt: 100,
  });

  const lockPath = `${dbPath}.instance.lock`;
  const lockA = new InstanceLock(lockPath, { currentPid: 11111, isPidAlive: () => false });
  assert.deepEqual(lockA.acquire(), { acquired: true });

  // Sibling instance sees PID 11111 is alive -> cannot acquire lock, must skip recovery.
  const lockB = new InstanceLock(lockPath, { currentPid: 22222, isPidAlive: (pid) => pid === 11111 });
  assert.deepEqual(lockB.acquire(), { acquired: false, activePid: 11111 });
  const skipped = recoverInterruptedState({ db, repos, bus, instanceLock: lockB });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'database_in_use');
  assert.equal(skipped.activePid, 11111);
  assert.equal(repos.tasks.getById('t-live')?.status, 'running');

  // Once PID 11111 dies without releasing lock (crash simulation), new starter reclaims stale lock and recovers.
  const lockC = new InstanceLock(lockPath, { currentPid: 33333, isPidAlive: () => false });
  assert.deepEqual(lockC.acquire(), { acquired: true });
  const recovered = recoverInterruptedState({ db, repos, bus, instanceLock: lockC });
  assert.equal(recovered.skipped, false);
  assert.equal(recovered.recoveredTasks.length, 1);
  assert.equal(repos.tasks.getById('t-live')?.status, 'failed');

  lockC.release();
  assert.equal(fs.existsSync(lockPath), false);
});
