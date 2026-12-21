import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ProfileCapsule } from '@l2y/shared';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { PersonalAgentAdapter } from '../adapters/personal.js';
import { fixture } from '../adapters/test-support.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createMemoryRoutes } from '../routes/memories.js';
import {
  ProfileMemoryService,
  redactPrivacyAndSecrets,
  scanPrivacyAndSecrets,
} from './profile-memory.js';

function makeCharsText(prefix: string, targetLength: number): string {
  const unit = '工程协作偏好与严格类型规范；';
  let out = prefix;
  while (Array.from(out).length < targetLength) {
    out += unit;
  }
  return Array.from(out).slice(0, targetLength).join('');
}

function createSampleCapsules(count = 15): ProfileCapsule[] {
  const list: ProfileCapsule[] = [];
  for (let i = 1; i <= count; i++) {
    const pad = String(i).padStart(2, '0');
    list.push({
      id: `capsule_${pad}`,
      category: i % 2 === 0 ? 'preference' : 'project',
      trigger: `涉及主题_${pad} 或 l2y 记忆同步工作流；排除：纯客观科普、基础语法问答。`,
      content: makeCharsText(`[胶囊 ${pad}] 长期架构习惯与协作上下文摘要：`, 300),
      updated_at: '2026-12-16T10:00:00+08:00',
    });
  }
  return list;
}

function createTestArchiveDb(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE entries (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        month TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE entries_fts USING fts5(
        title,
        content,
        content='entries',
        content_rowid='rowid',
        tokenize='unicode61'
      );
      CREATE TRIGGER entries_ai AFTER INSERT ON entries BEGIN
        INSERT INTO entries_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
      END;
    `);

    const insert = db.prepare(
      'INSERT INTO entries (id, source, month, title, content) VALUES (?, ?, ?, ?, ?)',
    );
    insert.run(
      'arc-1',
      'codex',
      '2026-11',
      '网关 部署 排查 笔记',
      [
        '排查 C++ 编译 与 网关 部署 节点连接时暴露内网节点 192.168.50.123，',
        '凭证 sk-proj-abc123def456ghi789jkl012 和 ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 已轮换，',
        '联系邮箱 alice.dev@example.org 手机号 +86 13812345678，',
        '私聊好友_42 账号 123456789 提到今年28岁和爸爸讨论部署，内部代号 ProjectOrion。',
      ].join(' '),
    );
    insert.run(
      'arc-2',
      'claude',
      '2026-08',
      '早期 Rust 试验记录',
      '这是 2026-08 的历史记录，包含私钥 -----BEGIN PRIVATE KEY----- SECRET_BODY -----END PRIVATE KEY----- 和本地词 SecretCodename。',
    );
  } finally {
    db.close();
  }
}

function createValidBundleDir(baseDir: string, options?: { withArchive?: boolean }): string {
  fs.mkdirSync(baseDir, { recursive: true });
  fs.writeFileSync(
    path.join(baseDir, 'core_profile.md'),
    makeCharsText('# 用户画像与全局交互内核\n- 使用 pnpm 与严格 TypeScript。\n', 1750),
    'utf8',
  );
  fs.writeFileSync(
    path.join(baseDir, 'capsules.json'),
    JSON.stringify(createSampleCapsules(15), null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(baseDir, 'atoms_reduced.json'),
    JSON.stringify(
      {
        fact: [{ id: 'f1', category: 'fact', topic: 'pkg', statement: '使用 pnpm 管理 monorepo。', month: '2026-12' }],
        preference: [{ id: 'p1', category: 'preference', topic: 'ts', statement: '严格 TypeScript 零 any。', month: '2026-12' }],
        project: [{ id: 'pr1', category: 'project', topic: 'l2y', statement: 'l2y 多智能体协作工作台。', month: '2026-12' }],
        style: [{ id: 's1', category: 'style', topic: 'reply', statement: '先给结论再展开细节。', month: '2026-12' }],
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(
    path.join(baseDir, '.local_privacy_terms.txt'),
    '# 注释行\nProjectOrion\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(baseDir, '.c2c_alias_map.local.json'),
    JSON.stringify({ '私聊好友_42': 'SecretCodename' }),
    'utf8',
  );
  if (options?.withArchive) {
    createTestArchiveDb(path.join(baseDir, 'archive.db'));
  }
  return baseDir;
}

function setupServerHarness(t: TestContext, envOverrides: Record<string, string | undefined> = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-profile-mem-'));
  const dataDir = path.join(rootDir, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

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
  const profileMemory = new ProfileMemoryService({
    dataDir,
    settings: repos.settings,
    env: envOverrides,
  });
  const app = new Hono().route(
    '/api/memories',
    createMemoryRoutes(repos.memories, { profileMemory, allowLocalFilesystem: true }),
  );

  return { rootDir, dataDir, repos, profileMemory, app };
}

test('addressing priority (SettingsRepo > env > default), mtime hot-reload, and bundle import copy/bind', async (t) => {
  const { rootDir, dataDir, repos, profileMemory, app } = setupServerHarness(t, {
    L2Y_PROFILE_MEMORY_DIR: path.join(os.tmpdir(), 'nonexistent-env-dir-placeholder'),
  });

  const envBundleDir = createValidBundleDir(path.join(rootDir, 'env-bundle'));
  const settingsBundleDir = createValidBundleDir(path.join(rootDir, 'settings-bundle'), {
    withArchive: true,
  });

  const envService = new ProfileMemoryService({
    dataDir,
    settings: repos.settings,
    env: { L2Y_PROFILE_MEMORY_DIR: envBundleDir },
  });

  // 1. Default -> env -> settings priority
  assert.equal(profileMemory.resolvePaths().dirSource, 'env');
  assert.equal(envService.resolvePaths().dir, envBundleDir);
  assert.equal(envService.resolvePaths().dirSource, 'env');

  repos.settings.setMany({ profileMemoryDir: settingsBundleDir });
  assert.equal(envService.resolvePaths().dir, settingsBundleDir);
  assert.equal(envService.resolvePaths().dirSource, 'settings');
  assert.equal(envService.resolvePaths().archiveDbSource, 'bundle');
  assert.equal(envService.isArchiveAvailable(), true);

  // 2. mtimeMs hot-reload without restarting
  const initialCore = envService.getCoreProfile();
  assert.match(initialCore, /用户画像与全局交互内核/);
  const updatedCore = makeCharsText('# 热重载后更新的用户画像\n- 新增热加载验证标记。\n', 1750);
  const corePath = path.join(settingsBundleDir, 'core_profile.md');
  fs.writeFileSync(corePath, updatedCore, 'utf8');
  const futureTime = new Date(Date.now() + 5000);
  fs.utimesSync(corePath, futureTime, futureTime);
  assert.match(envService.getCoreProfile(), /热重载后更新的用户画像/);

  // 3. Copy import into default ${dataDir}/profile-memory with overwrite snapshot
  const defaultDir = path.join(dataDir, 'profile-memory');
  fs.mkdirSync(defaultDir, { recursive: true });
  fs.writeFileSync(path.join(defaultDir, 'core_profile.md'), 'old-core-content', 'utf8');

  const importRes = await app.request('/api/memories/profile/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceDir: settingsBundleDir, mode: 'copy', overwrite: true }),
  });
  assert.equal(importRes.status, 200);
  const importBody = (await importRes.json()) as {
    mode: string;
    snapshotDir?: string;
    importedFiles: string[];
    status: { dir: string; dirSource: string; archiveAvailable: boolean };
  };
  assert.equal(importBody.mode, 'copy');
  assert.ok(importBody.snapshotDir && fs.existsSync(importBody.snapshotDir));
  assert.equal(fs.readFileSync(path.join(importBody.snapshotDir, 'core_profile.md'), 'utf8'), 'old-core-content');
  assert.ok(importBody.importedFiles.includes('core_profile.md'));
  assert.ok(importBody.importedFiles.includes('archive.db'));

  // Clear env override check on clean service
  const cleanService = new ProfileMemoryService({
    dataDir,
    settings: repos.settings,
    env: {},
  });
  assert.equal(cleanService.resolvePaths().dir, defaultDir);
  assert.equal(cleanService.resolvePaths().dirSource, 'default');
  assert.equal(cleanService.isArchiveAvailable(), true);

  // Check L2 archiveDbPath priority: settings > L2Y_ARCHIVE_DB_PATH > bundle/archive.db
  const envArchiveDb = path.join(rootDir, 'env-archive.db');
  const settingsArchiveDb = path.join(rootDir, 'settings-archive.db');
  createTestArchiveDb(envArchiveDb);
  createTestArchiveDb(settingsArchiveDb);
  const archivePrioritySvc = new ProfileMemoryService({
    dataDir,
    settings: repos.settings,
    env: { L2Y_ARCHIVE_DB_PATH: envArchiveDb },
  });
  assert.equal(archivePrioritySvc.resolvePaths().archiveDbPath, envArchiveDb);
  assert.equal(archivePrioritySvc.resolvePaths().archiveDbSource, 'env');

  repos.settings.setMany({ profileArchiveDbPath: settingsArchiveDb });
  assert.equal(archivePrioritySvc.resolvePaths().archiveDbPath, settingsArchiveDb);
  assert.equal(archivePrioritySvc.resolvePaths().archiveDbSource, 'settings');
  repos.settings.setMany({ profileArchiveDbPath: '' });

  // 4. Bind mode updates SettingsRepo directly
  const bindRes = await app.request('/api/memories/profile/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceDir: envBundleDir, mode: 'bind' }),
  });
  assert.equal(bindRes.status, 200);
  const bindBody = (await bindRes.json()) as {
    mode: string;
    status: { dir: string; dirSource: string };
  };
  assert.equal(bindBody.mode, 'bind');
  assert.equal(bindBody.status.dir, envBundleDir);
  assert.equal(bindBody.status.dirSource, 'settings');
});

test('L2 FTS5 archive search handles syntax errors safely and redacts secrets & personal privacy outbound', (t) => {
  const { rootDir, repos, dataDir } = setupServerHarness(t);
  const bundleDir = createValidBundleDir(path.join(rootDir, 'l2-bundle'), { withArchive: true });
  repos.settings.setMany({ profileMemoryDir: bundleDir });

  const service = new ProfileMemoryService({ dataDir, settings: repos.settings, env: {} });

  // Normal search with source & sinceMonth filter
  const filtered = service.searchArchive({
    query: '网关 部署',
    source: 'codex',
    sinceMonth: '2026-10',
    limit: 5,
  });
  assert.equal(filtered.hits.length, 1);
  assert.equal(filtered.usedFallbackPhrase, false);
  const hitText = filtered.hits[0].excerpt;
  assert.doesNotMatch(hitText, /192\.168\.50\.123/);
  assert.doesNotMatch(hitText, /sk-proj-abc123/);
  assert.doesNotMatch(hitText, /ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ/);
  assert.doesNotMatch(hitText, /alice\.dev@example\.org/);
  assert.doesNotMatch(hitText, /13812345678/);
  assert.doesNotMatch(hitText, /私聊好友_42/);
  assert.doesNotMatch(hitText, /123456789/);
  assert.doesNotMatch(hitText, /今年28岁/);
  assert.doesNotMatch(hitText, /爸爸/);
  assert.doesNotMatch(hitText, /ProjectOrion/);
  assert.match(hitText, /\[REDACTED_IP\]/);
  assert.match(hitText, /\[REDACTED_SECRET\]/);
  assert.match(hitText, /\[REDACTED_EMAIL\]/);
  assert.match(hitText, /\[REDACTED_PHONE\]/);
  assert.match(hitText, /\[REDACTED_CONTACT\]/);
  assert.match(hitText, /\[REDACTED_ACCOUNT\]/);
  assert.match(hitText, /\[REDACTED_PERSONAL\]/);
  assert.match(hitText, /\[REDACTED_LOCAL_TERM\]/);

  // FTS5 special characters (C++, unmatched quotes, colon, trailing star) fall back cleanly without throwing
  const specialRes = service.searchArchive({ query: 'C++ "网关*:' });
  assert.equal(specialRes.usedFallbackPhrase, true);
  assert.ok(specialRes.hits.length >= 1);

  // PEM private key + c2c alias local term redaction check
  const rustRes = service.searchArchive({ query: 'Rust' });
  assert.equal(rustRes.hits.length, 1);
  assert.doesNotMatch(rustRes.hits[0].excerpt, /BEGIN PRIVATE KEY/);
  assert.doesNotMatch(rustRes.hits[0].excerpt, /SecretCodename/);
  assert.match(rustRes.hits[0].excerpt, /\[REDACTED_PRIVATE_KEY\]/);
  assert.match(rustRes.hits[0].excerpt, /\[REDACTED_LOCAL_TERM\]/);

  // Direct helper verification
  const scan = scanPrivacyAndSecrets('contact: alice@x.io 10.0.0.1', []);
  assert.equal(scan.clean, false);
  assert.equal(redactPrivacyAndSecrets('ip 10.0.0.1', []), 'ip [REDACTED_IP]');
});

test('propose_profile_memory writes only inbox.jsonl, enforces privacy gate, and apply validates dryRun/allowDelete/.snapshots', async (t) => {
  const { rootDir, repos, profileMemory, app } = setupServerHarness(t);
  const bundleDir = createValidBundleDir(path.join(rootDir, 'sync-bundle'));
  repos.settings.setMany({ profileMemoryDir: bundleDir });

  // Snapshot original bytes of L0/L1/atoms
  const coreBefore = fs.readFileSync(path.join(bundleDir, 'core_profile.md'), 'utf8');
  const capsBefore = fs.readFileSync(path.join(bundleDir, 'capsules.json'), 'utf8');
  const atomsBefore = fs.readFileSync(path.join(bundleDir, 'atoms_reduced.json'), 'utf8');

  // 1. Privacy gate rejects secrets / PII / local terms without creating inbox.jsonl
  const rejectedSecret = profileMemory.appendProposal({
    category: 'preference',
    topic: 'token',
    statement: 'My key is sk-proj-abcdefghijklmnopqrstuvwxyz123456',
  });
  assert.equal(rejectedSecret.accepted, false);
  assert.doesNotMatch(rejectedSecret.reason ?? '', /sk-proj-abcdefghijklmnopqrstuvwxyz/);
  assert.equal(fs.existsSync(path.join(bundleDir, 'inbox.jsonl')), false);

  const rejectedLocal = profileMemory.appendProposal({
    category: 'project',
    topic: 'codename',
    statement: 'Currently building ProjectOrion service.',
  });
  assert.equal(rejectedLocal.accepted, false);

  // 2. Clean proposal writes ONLY to inbox.jsonl with UTC+8 timestamp
  const accepted = profileMemory.appendProposal({
    category: 'project',
    topic: 'l2y_memory',
    statement: '主力个人记忆系统已升级为 L0/L1/L2 三层便携记忆包架构。',
    target_capsule_id: 'capsule_01',
  });
  assert.equal(accepted.accepted, true);
  assert.ok(accepted.proposal);
  assert.match(accepted.proposal.created_at, /\+08:00$/);
  assert.equal(fs.readFileSync(path.join(bundleDir, 'core_profile.md'), 'utf8'), coreBefore);
  assert.equal(fs.readFileSync(path.join(bundleDir, 'capsules.json'), 'utf8'), capsBefore);
  assert.equal(fs.readFileSync(path.join(bundleDir, 'atoms_reduced.json'), 'utf8'), atomsBefore);

  // Also queue a second proposal to test DELETE /profile/inbox/:proposalId
  const second = profileMemory.appendProposal({
    category: 'style',
    topic: 'temp_note',
    statement: '临时测试提案将被单条删除。',
  });
  assert.equal(second.accepted, true);

  const delInboxRes = await app.request(
    `/api/memories/profile/inbox/${second.proposal!.proposal_id}`,
    { method: 'DELETE' },
  );
  assert.equal(delInboxRes.status, 200);
  assert.equal(profileMemory.getInbox().length, 1);

  // Compile sync prompt includes pending proposal and capsule index
  const compileRes = await app.request('/api/memories/profile/compile-sync-prompt', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(compileRes.status, 200);
  const compiled = (await compileRes.json()) as {
    prompt: string;
    proposalCount: number;
    capsuleCount: number;
  };
  assert.equal(compiled.proposalCount, 1);
  assert.equal(compiled.capsuleCount, 15);
  assert.match(compiled.prompt, /三层便携记忆包架构/);

  // 3. Delete guard rejects deletion without allowDelete=true
  const deleteGuardRes = await app.request('/api/memories/profile/apply', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      dryRun: false,
      allowDelete: false,
      patch: { atoms_delete: ['f1'] },
    }),
  });
  assert.equal(deleteGuardRes.status, 400);

  // 4. Gate failure blocks short capsule without exclusion boundary (422)
  const gateFailRes = await app.request('/api/memories/profile/apply', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      dryRun: false,
      patch: {
        capsules_upsert: [
          {
            id: 'capsule_01',
            category: 'project',
            trigger: '无排除边界',
            content: '太短了',
          },
        ],
      },
    }),
  });
  assert.equal(gateFailRes.status, 422);

  // 5. Dry-run returns unified diff without modifying disk
  const validPatch = {
    atoms_upsert: [
      {
        id: 'pr_l2y_sync',
        category: 'project',
        topic: 'l2y_memory',
        statement: 'l2y 原生接入 L0/L1/L2 便携记忆包与受控提案流。',
      },
    ],
    capsules_upsert: [
      {
        id: 'capsule_01',
        category: 'project',
        trigger: '涉及主题_01 或 l2y 记忆同步工作流；排除：纯客观科普、基础语法问答。',
        content: makeCharsText('[胶囊 01 已更新] 新增 L0/L1/L2 原生融合偏好：', 310),
      },
    ],
    consumed_proposal_ids: [accepted.proposal!.proposal_id],
  };

  const dryRes = await app.request('/api/memories/profile/apply', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dryRun: true, patch: validPatch }),
  });
  assert.equal(dryRes.status, 200);
  const dryBody = (await dryRes.json()) as {
    ok: boolean;
    dryRun: boolean;
    applied: boolean;
    diff: string;
  };
  assert.equal(dryBody.ok, true);
  assert.equal(dryBody.dryRun, true);
  assert.equal(dryBody.applied, false);
  assert.match(dryBody.diff, /\+\+\+ b\/capsules\.json/);
  assert.equal(fs.readFileSync(path.join(bundleDir, 'capsules.json'), 'utf8'), capsBefore);

  // 6. Real apply creates .snapshots backup, writes atomically, and archives inbox.jsonl
  const applyRes = await app.request('/api/memories/profile/apply', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dryRun: false, patch: validPatch }),
  });
  assert.equal(applyRes.status, 200);
  const applyBody = (await applyRes.json()) as {
    ok: boolean;
    applied: boolean;
    snapshotDir?: string;
    archivedCount: number;
  };
  assert.equal(applyBody.ok, true);
  assert.equal(applyBody.applied, true);
  assert.equal(applyBody.archivedCount, 1);
  assert.ok(applyBody.snapshotDir && fs.existsSync(applyBody.snapshotDir));
  assert.equal(fs.readFileSync(path.join(applyBody.snapshotDir, 'capsules.json'), 'utf8'), capsBefore);
  assert.equal(profileMemory.getInbox().length, 0);
  const archivedLines = fs
    .readFileSync(path.join(bundleDir, 'inbox_archived.jsonl'), 'utf8')
    .trim()
    .split('\n');
  assert.equal(archivedLines.length, 1);
  assert.match(archivedLines[0], /archived_at/);

  // 7. allowDelete=true deletes atom cleanly
  const allowDelRes = await app.request('/api/memories/profile/apply', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      dryRun: false,
      allowDelete: true,
      patch: { atoms_delete: ['pr_l2y_sync'] },
    }),
  });
  assert.equal(allowDelRes.status, 200);
  assert.equal(
    profileMemory.getAtoms().buckets.project.some((a) => a.id === 'pr_l2y_sync'),
    false,
  );

  // 8. Legacy /api/memories CRUD still works alongside /profile/*
  const legacyPost = await app.request('/api/memories', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scope: 'global', category: 'note', content: 'Legacy item' }),
  });
  assert.equal(legacyPost.status, 201);
  const legacyList = await app.request('/api/memories');
  assert.equal(legacyList.status, 200);
  const legacyData = (await legacyList.json()) as { memories: Array<{ content: string }> };
  assert.equal(legacyData.memories.some((m) => m.content === 'Legacy item'), true);
});

for (const [failure, hasArchive] of [['write', true], ['rename', true], ['rename', false]] as const) {
  test(`applyPatch rolls back inbox ${failure} failure and retries once (existing archive: ${hasArchive})`, (t) => {
    const { profileMemory } = setupServerHarness(t);
    const dir = createValidBundleDir(profileMemory.getDefaultDir());
    const inboxPath = path.join(dir, 'inbox.jsonl');
    const archivePath = path.join(dir, 'inbox_archived.jsonl');
    const { proposal } = profileMemory.appendProposal({
      category: 'project', topic: 'sync', statement: '同步记忆包。',
    });
    assert.ok(proposal);
    if (hasArchive) {
      fs.writeFileSync(archivePath, JSON.stringify({ ...proposal, proposal_id: 'old' }));
    } else {
      fs.unlinkSync(path.join(dir, 'atoms_reduced.json'));
    }
    const readBundle = () => fs.readdirSync(dir)
      .filter((name) => name !== '.snapshots')
      .map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')]);
    const before = readBundle();
    const input = {
      core_profile_markdown: makeCharsText('# 更新画像', 1750),
      capsules_upsert: [{ ...createSampleCapsules(1)[0], content: makeCharsText('更新胶囊', 300) }],
      atoms_upsert: [{ id: 'sync', category: 'project' as const, statement: proposal.statement }],
      consumed_proposal_ids: [proposal.proposal_id],
    };
    if (failure === 'write') {
      const write = fs.writeFileSync;
      t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
        if (String(args[0]).startsWith(`${inboxPath}.`)) throw new Error('injected write failure');
        write(...args);
      });
    } else {
      const rename = fs.renameSync;
      t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
        if (to === inboxPath) throw new Error('injected rename failure');
        rename(from, to);
      });
    }
    assert.throws(() => profileMemory.applyPatch(input), /injected .* failure/);
    t.mock.restoreAll();
    assert.deepEqual(readBundle(), before);
    assert.deepEqual(profileMemory.getInbox(), [proposal]);

    const result = profileMemory.applyPatch(input);
    assert.equal(result.applied, true);
    assert.equal(result.archivedCount, 1);
    assert.deepEqual(profileMemory.getInbox(), []);
    const ids = fs.readFileSync(archivePath, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line).proposal_id);
    assert.deepEqual(ids, hasArchive ? ['old', proposal.proposal_id] : [proposal.proposal_id]);
  });
}

test('applyPatch consumes an already archived proposal without appending it again', (t) => {
  const { profileMemory } = setupServerHarness(t);
  const dir = createValidBundleDir(profileMemory.getDefaultDir());
  const { proposal } = profileMemory.appendProposal({
    category: 'project', topic: 'sync', statement: '同步记忆包。',
  });
  assert.ok(proposal);
  const archivePath = path.join(dir, 'inbox_archived.jsonl');
  const archived = JSON.stringify({ ...proposal, archived_at: proposal.created_at });
  fs.writeFileSync(archivePath, archived);
  const input = { consumed_proposal_ids: [proposal.proposal_id] };
  const preview = profileMemory.applyPatch({ ...input, dryRun: true });
  assert.equal(preview.archivedCount, 0);
  assert.deepEqual(profileMemory.getInbox(), [proposal]);

  const applied = profileMemory.applyPatch(input);
  assert.equal(applied.applied, true);
  assert.equal(applied.archivedCount, 0);
  assert.equal(applied.summary.inboxArchived, 0);
  assert.deepEqual(profileMemory.getInbox(), []);
  assert.equal(fs.readFileSync(archivePath, 'utf8'), archived);
});

test('PersonalAgentAdapter exposes search_personal_archive & propose_profile_memory conditionally and executes without approval', async (t) => {
  const { rootDir, repos, dataDir } = setupServerHarness(t);
  const bundleDir = createValidBundleDir(path.join(rootDir, 'adapter-bundle'), {
    withArchive: true,
  });

  const { ctx, events } = fixture(t, 'personal');
  ctx.persona = {
    id: 'p-prof',
    name: 'Personal',
    systemPrompt: 'Base system prompt.',
    provider: 'openai',
    model: 'test-model',
    enabledTools: ['remember', 'search_personal_archive', 'propose_profile_memory'],
    createdAt: 1,
    updatedAt: 1,
  };

  const approve = t.mock.fn(async () => false);
  ctx.requestApproval = approve;

  const profileMemory = new ProfileMemoryService({
    dataDir,
    settings: repos.settings,
    env: {},
  });

  // Before enabling bundle directory, profile tools are NOT exposed
  let exposedBefore: string[] = [];
  await new PersonalAgentAdapter({
    memories: repos.memories,
    profileMemory,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => {
      exposedBefore = Object.keys(opts.tools ?? {}).sort();
      return {
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'm', text: 'ok' };
        })(),
      };
    },
  }).run(ctx);
  assert.deepEqual(exposedBefore, ['remember']);

  // Bind bundle with archive.db -> both tools become available
  repos.settings.setMany({ profileMemoryDir: bundleDir });

  const finish = (unified: 'tool-calls' | 'stop') => ({
    type: 'finish' as const,
    finishReason: { unified, raw: unified },
    usage: {
      inputTokens: { total: 4, noCache: 4, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 2, text: 2, reasoning: 0 },
    },
  });

  const searchModel = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          {
            type: 'tool-call',
            toolName: 'search_personal_archive',
            toolCallId: 'arch-1',
            input: JSON.stringify({ query: 'C++ 网关', limit: 3 }),
          },
          finish('tool-calls'),
        ]),
      },
      {
        stream: convertArrayToReadableStream([
          {
            type: 'tool-call',
            toolName: 'propose_profile_memory',
            toolCallId: 'prop-1',
            input: JSON.stringify({
              category: 'preference',
              topic: 'editor',
              statement: '偏好在 l2y 中自动运行无副作用的只读记忆检索。',
              target_capsule_id: 'capsule_02',
            }),
          },
          finish('tool-calls'),
        ]),
      },
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 't1' },
          { type: 'text-delta', id: 't1', delta: 'done' },
          { type: 'text-end', id: 't1' },
          finish('stop'),
        ]),
      },
    ],
  });

  await new PersonalAgentAdapter({
    memories: repos.memories,
    profileMemory,
    resolveModel: () => searchModel,
  }).run(ctx);

  assert.equal(approve.mock.callCount(), 0);
  const toolEnds = events.filter((e) => e.type === 'tool_end');
  assert.equal(toolEnds.length, 2);
  assert.equal(toolEnds[0].isError, false);
  assert.match(toolEnds[0].outputSummary, /\[REDACTED_IP\]/);
  assert.doesNotMatch(toolEnds[0].outputSummary, /192\.168\.50\.123/);
  assert.equal(toolEnds[1].isError, false);
  assert.match(toolEnds[1].outputSummary, /Queued profile memory proposal/);
  assert.equal(profileMemory.getInbox().length, 1);
});

test('atoms_reduced.json categories wrapper with current_state/evolution/key_entities/latest_month parses, validates, and round-trips losslessly', async (t) => {
  const { rootDir, repos, profileMemory, app } = setupServerHarness(t);
  const bundleDir = createValidBundleDir(path.join(rootDir, 'categories-bundle'));

  const atomsPayload = {
    generated_at: '2026-12-17T00:05:53+08:00',
    reduced_counts: { fact: 1, preference: 1, project: 1, style: 1 },
    reduced_total: 4,
    categories: {
      fact: [
        {
          id: 'fact_os',
          topic: '操作系统',
          current_state: '主力系统为 Arch Linux 与 linux-lts 内核。',
          evolution: '2025 年底迁移至 Arch Linux。',
          key_entities: ['Arch Linux', 'linux-lts'],
          latest_month: '2026-12',
          confidence: 'high',
        },
      ],
      preference: [
        {
          id: 'pref_ts',
          topic: '前端工具链',
          current_state: '使用 pnpm 与严格 TypeScript。',
          evolution: '放弃 npm。',
          key_entities: ['pnpm', 'TypeScript'],
          latest_month: '2026-12',
          confidence: 'high',
        },
      ],
      project: [
        {
          id: 'proj_l2y',
          topic: 'l2y',
          current_state: 'l2y 多智能体协作工作台。',
          key_entities: ['l2y'],
          latest_month: '2026-12',
          confidence: 'high',
        },
      ],
      style: [
        {
          id: 'style_concise',
          topic: '回复风格',
          current_state: '先给结论再展开实现细节。',
          latest_month: '2026-12',
          confidence: 'high',
        },
      ],
    },
  };

  const atomsPath = path.join(bundleDir, 'atoms_reduced.json');
  fs.writeFileSync(atomsPath, JSON.stringify(atomsPayload, null, 2), 'utf8');
  repos.settings.setMany({ profileMemoryDir: bundleDir });

  // 1. Status counts all 4 atoms across categories
  const statusRes = await app.request('/api/memories/profile/status');
  assert.equal(statusRes.status, 200);
  const statusBody = (await statusRes.json()) as {
    status: {
      validation: { ok: boolean };
      atomCounts: { fact: number; preference: number; project: number; style: number; total: number };
      files: { atomsReduced: { count?: number } };
    };
  };
  assert.equal(statusBody.status.validation.ok, true);
  assert.deepEqual(statusBody.status.atomCounts, {
    fact: 1,
    preference: 1,
    project: 1,
    style: 1,
    total: 4,
  });
  assert.equal(statusBody.status.files.atomsReduced.count, 4);

  // 2. Compile sync prompt reflects rich atom metadata
  const compiled = profileMemory.compileSyncPrompt();
  assert.equal(compiled.atomCount, 4);
  assert.match(compiled.prompt, /2025 年底迁移至 Arch Linux/);
  assert.match(compiled.prompt, /fact_os/);

  // 3. Updating only capsules leaves atoms_reduced.json byte-identical without spurious diff
  const rawAtomsBefore = fs.readFileSync(atomsPath, 'utf8');
  const capsuleOnlyRes = profileMemory.applyPatch({
    dryRun: true,
    patch: {
      capsules_upsert: [
        {
          id: 'capsule_01',
          category: 'project',
          trigger: '涉及主题_01 或 l2y 记忆同步工作流；排除：纯客观科普、基础语法问答。',
          content: makeCharsText('[胶囊 01 测试] 保持 atoms_reduced.json 不变：', 300),
        },
      ],
    },
  });
  assert.equal(capsuleOnlyRes.ok, true);
  assert.equal(capsuleOnlyRes.diffs['atoms_reduced.json'], undefined);

  // 4. Privacy gate catches secrets/PII inside current_state and evolution
  const badAtomRes = profileMemory.applyPatch({
    dryRun: true,
    patch: {
      atoms_upsert: [
        {
          id: 'fact_leak',
          category: 'fact',
          current_state: '内网主机正常。',
          evolution: '曾把密钥 sk-proj-abcdefghijklmnopqrstuvwxyz123456 写在日志里。',
        },
      ],
    },
  });
  assert.equal(badAtomRes.ok, false);
  assert.match(badAtomRes.error ?? '', /fact_leak/);

  // 5. Real apply upserting one existing atom + adding one new atom preserves categories wrapper & metadata
  const applyRes = await app.request('/api/memories/profile/apply', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      dryRun: false,
      patch: {
        atoms_upsert: [
          {
            id: 'proj_l2y',
            category: 'project',
            current_state: 'l2y 已原生支持三层个人记忆包及 categories 格式原子库。',
            latest_month: '2026-12',
          },
          {
            id: 'fact_new',
            category: 'fact',
            topic: '工具偏好',
            current_state: '使用 uv 管理 Python 虚拟环境。',
            key_entities: ['uv'],
            latest_month: '2026-12',
          },
        ],
      },
    }),
  });
  assert.equal(applyRes.status, 200);
  const savedAtoms = JSON.parse(fs.readFileSync(atomsPath, 'utf8')) as {
    generated_at?: string;
    reduced_counts?: Record<string, number>;
    reduced_total?: number;
    categories?: Record<string, Array<Record<string, unknown>>>;
  };
  assert.equal(savedAtoms.generated_at, '2026-12-17T00:05:53+08:00');
  assert.equal(savedAtoms.reduced_total, 5);
  assert.deepEqual(savedAtoms.reduced_counts, { fact: 2, preference: 1, project: 1, style: 1 });
  assert.equal(savedAtoms.categories?.fact?.[0]?.evolution, '2025 年底迁移至 Arch Linux。');
  assert.deepEqual(savedAtoms.categories?.project?.[0]?.key_entities, ['l2y']);
  assert.equal(
    savedAtoms.categories?.project?.[0]?.current_state,
    'l2y 已原生支持三层个人记忆包及 categories 格式原子库。',
  );
  assert.notEqual(fs.readFileSync(atomsPath, 'utf8'), rawAtomsBefore);
});
