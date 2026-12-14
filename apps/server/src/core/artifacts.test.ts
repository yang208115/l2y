import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { ArtifactStore } from './artifacts.js';
import { RoomEventBus } from './events.js';

function createArtifactFixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-artifacts-test-'));
  const workspacePath = path.join(root, 'workspace');
  const dataDir = path.join(root, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(workspacePath, { recursive: true });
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

  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const store = new ArtifactStore(
    {
      dataDir,
      artifactsDir,
      dbPath: ':memory:',
      host: '127.0.0.1',
      port: 4321,
      defaultModel: 'test',
      defaultProvider: 'openai',
    },
    repos.artifacts,
    bus,
  );
  const room = repos.rooms.create({ title: 'ArtTest', workspacePath, participants: ['codex'] }, 'default-personal');

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      stdio: 'pipe',
      encoding: 'utf8',
    });

  const initGit = (cwd = workspacePath, withCommit = true) => {
    git(cwd, 'init', '-q');
    git(cwd, 'config', 'user.name', 'Test User');
    git(cwd, 'config', 'user.email', 'test@example.com');
    if (withCommit) {
      fs.writeFileSync(path.join(cwd, 'base.txt'), 'line1\nline2\n');
      git(cwd, 'add', 'base.txt');
      git(cwd, 'commit', '--no-gpg-sign', '-qm', 'initial');
    }
  };

  return { root, workspacePath, store, room, git, initGit };
}

function countGitObjects(gitDir: string): number {
  const objectsDir = path.join(gitDir, 'objects');
  if (!fs.existsSync(objectsDir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(objectsDir)) {
    if (entry.length === 2) {
      total += fs.readdirSync(path.join(objectsDir, entry)).length;
    }
  }
  return total;
}

test('pre-existing user dirty/staged/untracked changes are not attributed when agent makes no changes, and real .git/index is untouched', async (t) => {
  const { workspacePath, store, room, git, initGit } = createArtifactFixture(t);
  initGit(workspacePath, true);

  fs.writeFileSync(path.join(workspacePath, 'base.txt'), 'line1\nuser-unstaged\n');
  fs.writeFileSync(path.join(workspacePath, 'staged.txt'), 'user-staged\n');
  git(workspacePath, 'add', 'staged.txt');
  fs.writeFileSync(path.join(workspacePath, 'untracked.txt'), 'user-untracked\n');

  const indexBefore = fs.readFileSync(path.join(workspacePath, '.git', 'index'));
  const objectsBefore = countGitObjects(path.join(workspacePath, '.git'));

  const baseline = await store.snapshotWorkspace(workspacePath);
  assert.equal(baseline?.kind, 'git');
  const tempDir = baseline.kind === 'git' ? baseline.tempDir : '';
  assert.ok(fs.existsSync(tempDir));

  const artifact = await store.captureGitDiff(room.id, 't1', 'codex', workspacePath, baseline);
  assert.equal(artifact, undefined);
  assert.equal(fs.existsSync(tempDir), false);
  assert.deepEqual(fs.readFileSync(path.join(workspacePath, '.git', 'index')), indexBefore);
  assert.equal(countGitObjects(path.join(workspacePath, '.git')), objectsBefore);
});

test('user and agent modifying the same file captures only the incremental task delta', async (t) => {
  const { workspacePath, store, room, initGit } = createArtifactFixture(t);
  initGit(workspacePath, true);

  // User already edited base.txt before the task started.
  fs.writeFileSync(path.join(workspacePath, 'base.txt'), 'line1\nuser-edit\nline2\n');
  // User also had a pre-existing untracked file that the agent later extends.
  fs.writeFileSync(path.join(workspacePath, 'notes.txt'), 'user-note-1\n');

  const baseline = await store.snapshotWorkspace(workspacePath);
  fs.writeFileSync(path.join(workspacePath, 'base.txt'), 'line1\nuser-edit\nline2\nagent-edit\n');
  fs.writeFileSync(path.join(workspacePath, 'notes.txt'), 'user-note-1\nagent-note-2\n');

  const artifact = await store.captureGitDiff(room.id, 't2', 'codex', workspacePath, baseline);
  assert.ok(artifact);
  const content = store.readContent(artifact);
  assert.match(content, /\+agent-edit/);
  assert.doesNotMatch(content, /\+user-edit/);
  assert.match(content, /\+agent-note-2/);
  assert.doesNotMatch(content, /\+user-note-1/);
});

test('agent committing inside task still captures task-window diff and notes HEAD change', async (t) => {
  const { workspacePath, store, room, git, initGit } = createArtifactFixture(t);
  initGit(workspacePath, true);

  const baseline = await store.snapshotWorkspace(workspacePath);
  fs.writeFileSync(path.join(workspacePath, 'base.txt'), 'line1\nline2\ncommitted-by-agent\n');
  fs.writeFileSync(path.join(workspacePath, 'new-committed.ts'), 'export const x = 1;\n');
  git(workspacePath, 'add', 'base.txt', 'new-committed.ts');
  git(workspacePath, 'commit', '--no-gpg-sign', '-qm', 'agent commit');

  const artifact = await store.captureGitDiff(room.id, 't3', 'codex', workspacePath, baseline);
  assert.ok(artifact);
  const content = store.readContent(artifact);
  assert.match(content, /HEAD changed during task/);
  assert.match(content, /\+committed-by-agent/);
  assert.match(content, /\+export const x = 1;/);
});

test('captures added, modified, deleted, renamed, staged, and untracked files accurately', async (t) => {
  const { workspacePath, store, room, git, initGit } = createArtifactFixture(t);
  initGit(workspacePath, true);

  fs.writeFileSync(path.join(workspacePath, 'rename-me.txt'), 'alpha\nbeta\ngamma\ndelta\n');
  fs.writeFileSync(path.join(workspacePath, 'delete-me.txt'), 'bye\n');
  git(workspacePath, 'add', 'rename-me.txt', 'delete-me.txt');
  git(workspacePath, 'commit', '--no-gpg-sign', '-qm', 'more files');

  const baseline = await store.snapshotWorkspace(workspacePath);

  // Rename + delete + staged add + modified + untracked
  git(workspacePath, 'mv', 'rename-me.txt', 'renamed.txt');
  fs.unlinkSync(path.join(workspacePath, 'delete-me.txt'));
  fs.writeFileSync(path.join(workspacePath, 'staged-new.txt'), 'staged content\n');
  git(workspacePath, 'add', 'staged-new.txt');
  fs.writeFileSync(path.join(workspacePath, 'base.txt'), 'line1\nmodified\n');
  fs.writeFileSync(path.join(workspacePath, 'fresh-untracked.txt'), 'hello untracked\n');

  const artifact = await store.captureGitDiff(room.id, 't4', 'agy', workspacePath, baseline);
  assert.ok(artifact);
  const content = store.readContent(artifact);
  assert.match(content, /R\d+\s+rename-me\.txt -> renamed\.txt/);
  assert.match(content, /D\s+delete-me\.txt/);
  assert.match(content, /A\s+staged-new\.txt/);
  assert.match(content, /M\s+base\.txt/);
  assert.match(content, /\?\? fresh-untracked\.txt/);
  assert.match(content, /hello untracked/);
});

test('works in repositories without an initial commit (unborn HEAD)', async (t) => {
  const { workspacePath, store, room, git, initGit } = createArtifactFixture(t);
  initGit(workspacePath, false);

  fs.writeFileSync(path.join(workspacePath, 'pre-staged.txt'), 'initial-user\n');
  git(workspacePath, 'add', 'pre-staged.txt');

  const baseline = await store.snapshotWorkspace(workspacePath);
  fs.writeFileSync(path.join(workspacePath, 'pre-staged.txt'), 'initial-user\nagent-added\n');
  fs.writeFileSync(path.join(workspacePath, 'brand-new.txt'), 'unborn-untracked\n');

  const artifact = await store.captureGitDiff(room.id, 't5', 'codex', workspacePath, baseline);
  assert.ok(artifact);
  const content = store.readContent(artifact);
  assert.match(content, /\+agent-added/);
  assert.doesNotMatch(content, /\+initial-user/);
  assert.match(content, /\?\? brand-new\.txt/);
  assert.match(content, /unborn-untracked/);
});

test('reverting edits back to identical content before task end produces no false artifact', async (t) => {
  const { workspacePath, store, room, initGit } = createArtifactFixture(t);
  initGit(workspacePath, true);

  const file = path.join(workspacePath, 'base.txt');
  const original = fs.readFileSync(file, 'utf8');
  const baseline = await store.snapshotWorkspace(workspacePath);

  fs.writeFileSync(file, 'temporary change\n');
  fs.writeFileSync(file, original);

  const artifact = await store.captureGitDiff(room.id, 't6', 'personal', workspacePath, baseline);
  assert.equal(artifact, undefined);
});

test('non-Git workspace degrades safely to file_snapshot on changes and returns undefined when unchanged', async (t) => {
  const { root, store, room } = createArtifactFixture(t);
  const nonGit = path.join(root, 'plain-dir');
  fs.mkdirSync(nonGit, { recursive: true });
  fs.writeFileSync(path.join(nonGit, 'existing.txt'), 'keep me\n');

  // Ensure parent directories do not accidentally resolve to a git repo in test runner.
  const prevCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = root;
  t.after(() => {
    if (prevCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = prevCeiling;
  });

  const baseUnchanged = await store.snapshotWorkspace(nonGit);
  assert.equal(baseUnchanged?.kind, 'non_git');
  assert.equal(await store.captureGitDiff(room.id, 't7a', 'personal', nonGit, baseUnchanged), undefined);

  const baseChanged = await store.snapshotWorkspace(nonGit);
  fs.writeFileSync(path.join(nonGit, 'existing.txt'), 'changed content\n');
  fs.writeFileSync(path.join(nonGit, 'added.txt'), 'new plain file\n');
  const artifact = await store.captureGitDiff(room.id, 't7b', 'personal', nonGit, baseChanged);
  assert.ok(artifact);
  assert.equal(artifact.type, 'file_snapshot');
  const content = store.readContent(artifact);
  assert.match(content, /Non-Git workspace degraded snapshot/);
  assert.match(content, /M\s+existing\.txt/);
  assert.match(content, /A\s+added\.txt/);
  assert.match(content, /new plain file/);
});

test('handles binary files, oversized files, symlinks, and redacts sensitive files safely', async (t) => {
  const { root, workspacePath, store, room, initGit } = createArtifactFixture(t);
  initGit(workspacePath, true);

  const outsideSecret = path.join(root, 'outside-secret.txt');
  fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_FILE');

  const baseline = await store.snapshotWorkspace(workspacePath);

  // Binary untracked file
  fs.writeFileSync(path.join(workspacePath, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x61, 0x62]));
  // Oversized file (> 2 MiB)
  fs.writeFileSync(path.join(workspacePath, 'huge.bin'), Buffer.alloc(2 * 1024 * 1024 + 1024, 0x41));
  // Symlink pointing outside workspace
  fs.symlinkSync(outsideSecret, path.join(workspacePath, 'escape-link'));
  // Sensitive .env file
  fs.writeFileSync(path.join(workspacePath, '.env'), 'OPENAI_API_KEY=sk-super-secret-value\n');

  const artifact = await store.captureGitDiff(room.id, 't8', 'codex', workspacePath, baseline);
  assert.ok(artifact);
  const content = store.readContent(artifact);
  assert.match(content, /\?\? bin\.dat/);
  assert.match(content, /\?\? escape-link/);
  assert.match(content, /huge\.bin \(oversized file/);
  assert.match(content, /\.env \(sensitive file redacted\)/);
  assert.doesNotMatch(content, /TOP_SECRET_OUTSIDE_FILE/);
  assert.doesNotMatch(content, /sk-super-secret-value/);
});

test('subdirectory workspace captures only edits inside subdirectory without crossing into sibling/parent paths', async (t) => {
  const { workspacePath, store, room, git, initGit } = createArtifactFixture(t);
  initGit(workspacePath, true);

  const subA = path.join(workspacePath, 'packages', 'sub-a');
  const subB = path.join(workspacePath, 'packages', 'sub-b');
  fs.mkdirSync(subA, { recursive: true });
  fs.mkdirSync(subB, { recursive: true });
  fs.writeFileSync(path.join(subA, 'inside.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(subB, 'sibling.ts'), 'export const b = 1;\n');
  git(workspacePath, 'add', '.');
  git(workspacePath, 'commit', '--no-gpg-sign', '-qm', 'subdirs');

  const baseline = await store.snapshotWorkspace(subA);
  // Modify outside subA (root + sibling) AND inside subA
  fs.writeFileSync(path.join(workspacePath, 'base.txt'), 'outside root edit\n');
  fs.writeFileSync(path.join(subB, 'sibling.ts'), 'export const b = 2;\n');
  fs.writeFileSync(path.join(subA, 'inside.ts'), 'export const a = 2;\n');

  const artifact = await store.captureGitDiff(room.id, 't9', 'agy', subA, baseline);
  assert.ok(artifact);
  const content = store.readContent(artifact);
  assert.match(content, /inside\.ts/);
  assert.match(content, /\+export const a = 2;/);
  assert.doesNotMatch(content, /base\.txt/);
  assert.doesNotMatch(content, /sibling\.ts/);
  assert.doesNotMatch(content, /outside root edit/);
});

test('cleanup releases temp snapshot directory even when captureGitDiff is skipped', async (t) => {
  const { workspacePath, store, initGit } = createArtifactFixture(t);
  initGit(workspacePath, true);
  const baseline = await store.snapshotWorkspace(workspacePath);
  assert.equal(baseline?.kind, 'git');
  const tempDir = baseline.kind === 'git' ? baseline.tempDir : '';
  assert.ok(fs.existsSync(tempDir));
  baseline.cleanup();
  baseline.cleanup(); // idempotent
  assert.equal(fs.existsSync(tempDir), false);
  // Prevent unused warning on crypto import if optimized out; verify digest helper indirectly.
  assert.equal(typeof crypto.createHash, 'function');
});
