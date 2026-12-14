import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdapterRegistry } from '../adapters/types.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { ApprovalGate } from './approvals.js';
import { ArtifactStore } from './artifacts.js';
import { RoomEventBus } from './events.js';
import { RoomHub } from './hub.js';
import { WorkspaceLockError, WorkspaceLockManager } from './workspace-lock.js';

function createTempDirs(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-wslock-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const child = path.join(repo, 'packages', 'app');
  const repoOther = path.join(root, 'repo-other');
  const siblingLink = path.join(root, 'repo-link');
  const childLink = path.join(root, 'child-link');
  fs.mkdirSync(child, { recursive: true });
  fs.mkdirSync(repoOther, { recursive: true });
  fs.symlinkSync(repo, siblingLink, 'dir');
  fs.symlinkSync(child, childLink, 'dir');
  return { root, repo, child, repoOther, siblingLink, childLink };
}

test('WorkspaceLockManager enforces mutex for identical, symlinked, and parent/child paths while allowing disjoint/prefix-similar paths', (t) => {
  const { root, repo, child, repoOther, siblingLink, childLink } = createTempDirs(t);
  const locks = new WorkspaceLockManager();

  // 1. Identical directory conflict
  locks.acquire(repo, 't1');
  assert.throws(
    () => locks.acquire(repo, 't2'),
    (err: unknown) => err instanceof WorkspaceLockError && err.code === 'LOCK_CONFLICT',
  );

  // 2. Symlink pointing to same directory conflicts
  assert.throws(
    () => locks.acquire(siblingLink, 't2'),
    (err: unknown) => err instanceof WorkspaceLockError && err.code === 'LOCK_CONFLICT',
  );

  // 3. Parent locked -> child & symlinked child conflict
  assert.throws(
    () => locks.acquire(child, 't2'),
    (err: unknown) => err instanceof WorkspaceLockError && err.code === 'LOCK_CONFLICT',
  );
  assert.throws(
    () => locks.acquire(childLink, 't2'),
    (err: unknown) => err instanceof WorkspaceLockError && err.code === 'LOCK_CONFLICT',
  );

  // 4. Similar prefix /repo-other & unrelated directory are allowed concurrently
  locks.acquire(repoOther, 't-other');
  assert.equal(locks.listActive().length, 2);
  locks.release('t-other');
  locks.release('t1');

  // 5. Child locked -> parent & symlinked parent conflict (bidirectional)
  locks.acquire(child, 't-child');
  assert.throws(
    () => locks.acquire(repo, 't-parent'),
    (err: unknown) => err instanceof WorkspaceLockError && err.code === 'LOCK_CONFLICT',
  );
  assert.throws(
    () => locks.acquire(siblingLink, 't-parent-link'),
    (err: unknown) => err instanceof WorkspaceLockError && err.code === 'LOCK_CONFLICT',
  );
  locks.release('t-child');

  // 6. Symlink locked -> real path conflicts
  locks.acquire(siblingLink, 't-link');
  assert.throws(
    () => locks.acquire(repo, 't-real'),
    (err: unknown) => err instanceof WorkspaceLockError && err.code === 'LOCK_CONFLICT',
  );
  locks.release('t-link');

  // 7. Invalid / missing / broken symlink / regular file must throw and never bypass lock
  const regularFile = path.join(root, 'plain.txt');
  fs.writeFileSync(regularFile, 'x');
  const danglingLink = path.join(root, 'dangling');
  fs.symlinkSync(path.join(root, 'missing-target'), danglingLink, 'dir');

  for (const invalid of [path.join(root, 'non-existent'), regularFile, danglingLink]) {
    assert.throws(
      () => locks.acquire(invalid, 't-bad'),
      (err: unknown) => err instanceof WorkspaceLockError && err.code === 'INVALID_WORKSPACE',
    );
  }
  assert.equal(locks.listActive().length, 0);
});

test('RoomHub enforces symlink/parent-child workspace locks across rooms and releases locks on success, error, and cancel', async (t) => {
  const { root, repo, child, repoOther, siblingLink } = createTempDirs(t);
  const dataDir = path.join(root, 'data');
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
  const bus = new RoomEventBus();
  const gate = new ApprovalGate(repos.approvals, bus);
  const artifacts = new ArtifactStore(
    { dataDir, artifactsDir, dbPath: ':memory:', host: '127.0.0.1', port: 4321, defaultModel: 'test', defaultProvider: 'openai' },
    repos.artifacts,
    bus,
  );
  const adapters = new AdapterRegistry();
  const hub = new RoomHub(repos, bus, gate, artifacts, adapters);

  const roomRepo = repos.rooms.create({ title: 'Repo', workspacePath: repo, participants: ['agy'] }, 'default-personal');
  const roomLink = repos.rooms.create({ title: 'Link', workspacePath: siblingLink, participants: ['agy'] }, 'default-personal');
  const roomChild = repos.rooms.create({ title: 'Child', workspacePath: child, participants: ['agy'] }, 'default-personal');
  const roomOther = repos.rooms.create({ title: 'Other', workspacePath: repoOther, participants: ['agy'] }, 'default-personal');

  let releaseHold!: () => void;
  let mode: 'hold' | 'throw' | 'ok' = 'hold';
  let startedHold!: () => void;
  let holdStarted = new Promise<void>((r) => { startedHold = r; });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ task, emit, signal }) => {
      if (mode === 'throw') {
        throw new Error('simulated adapter crash');
      }
      if (mode === 'hold' && task.roomId === roomRepo.id) {
        startedHold();
        await new Promise<void>((resolve) => {
          releaseHold = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }
      if (!signal.aborted) {
        emit({ type: 'completed', finalText: 'done' });
      }
    },
  });

  // Start task on repo and hold it open.
  const { task: heldTask } = hub.dispatchMessage(roomRepo.id, { content: '@agy hold', inputArtifactIds: [] });
  await holdStarted;

  // Symlinked room & child room must be rejected while repo is active.
  assert.throws(() => hub.dispatchMessage(roomLink.id, { content: '@agy link', inputArtifactIds: [] }), /conflicts with active task/);
  assert.throws(() => hub.dispatchMessage(roomChild.id, { content: '@agy child', inputArtifactIds: [] }), /conflicts with active task/);

  // /repo-other room runs concurrently without conflict!
  mode = 'ok';
  hub.dispatchMessage(roomOther.id, { content: '@agy other', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(roomOther.id), false));

  // Cancel held task -> lock must be released reliably.
  await hub.cancelTask(heldTask.id);
  await t.waitFor(() => assert.equal(hub.isRoomBusy(roomRepo.id), false));

  // Adapter throwing an error must also release lock reliably.
  mode = 'throw';
  hub.dispatchMessage(roomChild.id, { content: '@agy fail', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(roomChild.id), false));

  // Now symlinked room can acquire lock and succeed.
  mode = 'ok';
  hub.dispatchMessage(roomLink.id, { content: '@agy succeed', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(roomLink.id), false));
  assert.equal(repos.tasks.listByRoom(roomLink.id)[0].status, 'completed');
  void releaseHold;
});
