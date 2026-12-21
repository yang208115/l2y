import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { InstalledPlugin, Persona, PluginPreview, Skill } from '@l2y/shared';
import { MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import { ZodError } from 'zod';
import { PersonalAgentAdapter } from '../adapters/personal.js';
import { fixture } from '../adapters/test-support.js';
import { AdapterRegistry } from '../adapters/types.js';
import type { AgentLoopStreamTextFn } from '../core/agent-loop.js';
import { ApprovalGate } from '../core/approvals.js';
import { ArtifactStore } from '../core/artifacts.js';
import { ContextAnalysisService } from '../core/context-analysis.js';
import { RoomEventBus } from '../core/events.js';
import { RoomHub } from '../core/hub.js';
import { resolvePersonalCapabilities } from '../core/personal-capabilities.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { McpManager } from '../mcp/manager.js';
import { createAgentRoutes } from '../routes/agents.js';
import { createPluginRoutes } from '../routes/plugins.js';
import { createSkillRoutes } from '../routes/skills.js';
import { PluginPanelStreamRegistry } from './event-bridge.js';
import { HeadlessAgentService } from './headless-agent.js';
import { MAX_PLUGIN_SKILL_BYTES } from './loader.js';
import { PluginService } from './service.js';

function createReviewPlugin(
  rootDir: string,
  options?: {
    id?: string;
    name?: string;
    version?: string;
    skillId?: string;
    skillContent?: string;
    extraManifestFields?: Record<string, unknown>;
    extraContributes?: Record<string, unknown>;
    skillPath?: string;
  },
): string {
  const id = options?.id ?? 'review';
  const skillId = options?.skillId ?? 'check';
  const skillPath = options?.skillPath ?? 'skills/check/SKILL.md';
  const pluginDir = path.join(rootDir, `${id}-plugin`);
  fs.mkdirSync(pluginDir, { recursive: true });
  const manifest = {
    apiVersion: 1,
    id,
    name: options?.name ?? '代码评审',
    version: options?.version ?? '0.1.0',
    contributes: {
      skills: [{ id: skillId, path: skillPath }],
      ...(options?.extraContributes ?? {}),
    },
    ...(options?.extraManifestFields ?? {}),
  };
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
  if (!path.isAbsolute(skillPath) && !skillPath.startsWith('..')) {
    const fullSkillPath = path.join(pluginDir, skillPath);
    fs.mkdirSync(path.dirname(fullSkillPath), { recursive: true });
    fs.writeFileSync(
      fullSkillPath,
      options?.skillContent
        ?? `---\nslug: frontmatter-ignored\nname: 改动检查\ndescription: 检查当前改动中的行为回归和缺失测试\n---\n先读取当前工作区的改动。按影响程度列出问题，只输出评审意见。`,
      'utf8',
    );
  }
  return pluginDir;
}

function createHarness(t: TestContext, opts?: { onDiskDb?: boolean; allowLocalFs?: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-plugins-test-'));
  const wsA = path.join(dir, 'ws-a');
  const wsB = path.join(dir, 'ws-b');
  const dataDir = path.join(dir, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  const dbPath = opts?.onDiskDb ? path.join(dataDir, 'l2y.db') : ':memory:';
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const config = {
    dataDir,
    artifactsDir,
    dbPath,
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test-model',
    defaultProvider: 'openai' as const,
  };
  const db = initDatabase(config);
  let closed = false;
  t.after(() => {
    if (!closed) db.close();
  });
  const closeDb = () => {
    if (!closed) {
      closed = true;
      db.close();
    }
  };

  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const streamRegistry = new PluginPanelStreamRegistry();
  const mcpManager = new McpManager();
  t.after(() => mcpManager.closeAll());
  const pluginService = new PluginService({
    plugins: repos.plugins,
    skills: repos.skills,
    customAgents: repos.customAgents,
    mcpServers: repos.mcpServers,
    mcpManager,
    rooms: repos.rooms,
    streamRegistry,
    dataDir,
  });
  const contextAnalysis = new ContextAnalysisService({
    repos,
    mcpManager,
    dataDir,
  });
  const adapters = new AdapterRegistry();

  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ZodError) {
      return c.json({ error: 'Validation failed', issues: err.issues }, 400);
    }
    return c.json({ error: err instanceof Error ? err.message : 'err' }, 500);
  });
  app.route(
    '/api/plugins',
    createPluginRoutes(pluginService, {
      allowLocalFilesystem: opts?.allowLocalFs ?? true,
      rooms: repos.rooms,
      tasks: repos.tasks,
      bus,
      streamRegistry,
    }),
  );
  app.route(
    '/api/skills',
    createSkillRoutes(repos.skills, { dataDir, allowLocalFilesystem: true, plugins: repos.plugins }),
  );
  app.route(
    '/api/agents',
    createAgentRoutes(adapters, undefined, repos.settings, undefined, undefined, undefined, {
      repos,
      dataDir,
    }),
  );

  return {
    dir,
    wsA,
    wsB,
    dataDir,
    config,
    db,
    closeDb,
    repos,
    bus,
    streamRegistry,
    pluginService,
    mcpManager,
    contextAnalysis,
    app,
  };
}

test('two-file review plugin: preview -> install (disabled) -> enable -> execute -> restart -> workspace isolation -> disable', async (t) => {
  const h = createHarness(t, { onDiskDb: true });
  const pluginDir = createReviewPlugin(h.dir);

  // 1. Preview only reads manifest and markdown, does NOT install.
  const previewRes = await h.app.request('/api/plugins/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceDir: pluginDir, workspacePath: h.wsA }),
  });
  assert.equal(previewRes.status, 200);
  const preview = (await previewRes.json()) as PluginPreview;
  assert.equal(preview.manifest.id, 'review');
  assert.equal(preview.skills.length, 1);
  // Command slug is always <plugin.id>-<skill.id>, ignoring frontmatter slug.
  assert.equal(preview.skills[0].slug, 'review-check');
  assert.equal(preview.skills[0].id, 'plugin:review:skill:check');
  assert.equal(preview.conflicts.length, 0);
  assert.equal(h.repos.plugins.list().length, 0);

  // 2. Install starts disabled.
  const installRes = await h.app.request('/api/plugins/install', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceDir: pluginDir, expectedDigest: preview.digest }),
  });
  assert.equal(installRes.status, 201);
  const installed = ((await installRes.json()) as { plugin: InstalledPlugin }).plugin;
  assert.equal(installed.activatedInWorkspace, false);

  const capBefore = (await (
    await h.app.request(`/api/agents/personal/capabilities?workspacePath=${encodeURIComponent(h.wsA)}`)
  ).json()) as { skills: Skill[] };
  assert.equal(capBefore.skills.some((s) => s.slug === 'review-check'), false);

  // 3. Activate in workspace A.
  const enableRes = await h.app.request('/api/plugins/review/activation', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspacePath: h.wsA, enabled: true }),
  });
  assert.equal(enableRes.status, 200);
  const enabledPlugin = ((await enableRes.json()) as { plugin: InstalledPlugin }).plugin;
  assert.equal(enabledPlugin.activatedInWorkspace, true);

  // Appears in workspace A capabilities, context analysis, and PersonalAgentAdapter execution.
  const capA = (await (
    await h.app.request(`/api/agents/personal/capabilities?workspacePath=${encodeURIComponent(h.wsA)}`)
  ).json()) as { skills: Skill[] };
  assert.ok(capA.skills.some((s) => s.slug === 'review-check' && s.source === 'plugin'));

  const ctxWithPlugin = h.contextAnalysis.previewDraftContext({ workspacePath: h.wsA });
  const skillTokensWith = ctxWithPlugin.categories.find((c) => c.key === 'skills')?.tokens ?? 0;
  assert.ok(skillTokensWith > 0);

  const { ctx } = fixture(t, 'personal');
  ctx.task.workspacePath = h.wsA;
  ctx.task.prompt = '/review-check 请评审当前 diff';
  ctx.persona = h.repos.personas.getById('default-personal');
  let seenInstructions = '';
  await new PersonalAgentAdapter({
    skills: h.repos.skills,
    plugins: h.repos.plugins,
    dataDir: h.dataDir,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => {
      seenInstructions = String(opts.instructions ?? '');
      return {
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'p', text: 'review ok' } as never;
        })(),
      };
    },
  }).run(ctx);
  assert.match(seenInstructions, /先读取当前工作区的改动/);

  // 4. Workspace B and unbound chat do NOT see workspace A's plugin.
  const capB = (await (
    await h.app.request(`/api/agents/personal/capabilities?workspacePath=${encodeURIComponent(h.wsB)}`)
  ).json()) as { skills: Skill[] };
  assert.equal(capB.skills.some((s) => s.slug === 'review-check'), false);

  const capUnbound = (await (
    await h.app.request('/api/agents/personal/capabilities')
  ).json()) as { skills: Skill[] };
  assert.equal(capUnbound.skills.some((s) => s.slug === 'review-check'), false);

  const ctxB = h.contextAnalysis.previewDraftContext({ workspacePath: h.wsB });
  assert.equal(ctxB.categories.find((c) => c.key === 'skills')?.tokens ?? 0, 0);

  // 5. Restart persistence: close and reopen SQLite DB.
  h.closeDb();
  const db2 = initDatabase(h.config);
  t.after(() => db2.close());
  const repos2 = createRepositories(db2);
  const reloadedA = repos2.plugins.getById('review', h.wsA);
  const reloadedB = repos2.plugins.getById('review', h.wsB);
  assert.equal(reloadedA?.activatedInWorkspace, true);
  assert.equal(reloadedB?.activatedInWorkspace, false);

  // 6. Deactivate in workspace A preserves snapshot & removes command.
  const svc2 = new PluginService({ plugins: repos2.plugins, skills: repos2.skills, dataDir: h.dataDir });
  const disabled = await svc2.setActivation('review', { workspacePath: h.wsA, enabled: false });
  assert.equal(disabled.activatedInWorkspace, false);
  assert.ok(repos2.plugins.getById('review'));
  const afterDisable = resolvePersonalCapabilities({
    workspacePath: h.wsA,
    repos: { skills: repos2.skills, plugins: repos2.plugins },
    dataDir: h.dataDir,
  });
  assert.equal(afterDisable.skills.some((s) => s.slug === 'review-check'), false);
});

test('plugin validation blocks unknown versions/contributions, traversal, escaping symlinks, oversized files, and non-loopback requests', async (t) => {
  const h = createHarness(t);

  // Unknown apiVersion
  const badApiDir = path.join(h.dir, 'bad-api');
  fs.mkdirSync(badApiDir, { recursive: true });
  fs.writeFileSync(
    path.join(badApiDir, 'plugin.json'),
    JSON.stringify({ apiVersion: 2, id: 'bad', name: 'Bad', version: '0.1.0', contributes: { skills: [] } }),
  );
  assert.equal(
    (await h.app.request('/api/plugins/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceDir: badApiDir }),
    })).status,
    400,
  );

  // Unknown contribution type (e.g. panels)
  const badContribDir = createReviewPlugin(h.dir, {
    id: 'badcontrib',
    extraContributes: { panels: [{ id: 'x', path: 'panel.js' }] },
  });
  assert.equal(
    (await h.app.request('/api/plugins/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceDir: badContribDir }),
    })).status,
    400,
  );

  // Unknown top-level field
  const extraFieldDir = createReviewPlugin(h.dir, {
    id: 'extrafield',
    extraManifestFields: { scripts: { postinstall: 'rm -rf /' } },
  });
  assert.equal(
    (await h.app.request('/api/plugins/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceDir: extraFieldDir }),
    })).status,
    400,
  );

  // Duplicate skill IDs
  const dupDir = path.join(h.dir, 'dup-plugin');
  fs.mkdirSync(path.join(dupDir, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(dupDir, 'skills', 'a.md'), 'content');
  fs.writeFileSync(
    path.join(dupDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'dup',
      name: 'Dup',
      version: '0.1.0',
      contributes: {
        skills: [
          { id: 'same', path: 'skills/a.md' },
          { id: 'same', path: 'skills/a.md' },
        ],
      },
    }),
  );
  assert.equal(
    (await h.app.request('/api/plugins/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceDir: dupDir }),
    })).status,
    400,
  );

  // Combined command slug > 64 chars
  const longDir = createReviewPlugin(h.dir, {
    id: 'a'.repeat(35),
    skillId: 'b'.repeat(32),
  });
  assert.equal(
    (await h.app.request('/api/plugins/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceDir: longDir }),
    })).status,
    400,
  );

  // Absolute path & ../ traversal
  const absDir = createReviewPlugin(h.dir, { id: 'abspath', skillPath: '/etc/passwd' });
  assert.equal(
    (await h.app.request('/api/plugins/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceDir: absDir }),
    })).status,
    400,
  );
  const travDir = createReviewPlugin(h.dir, { id: 'trav', skillPath: '../outside.md' });
  assert.equal(
    (await h.app.request('/api/plugins/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceDir: travDir }),
    })).status,
    400,
  );

  // Symlink escaping plugin root (both SKILL.md and plugin.json)
  const outsideFile = path.join(h.dir, 'outside-secret.md');
  fs.writeFileSync(outsideFile, 'secret instructions', 'utf8');
  const symDir = path.join(h.dir, 'sym-plugin');
  fs.mkdirSync(path.join(symDir, 'skills', 'esc'), { recursive: true });
  fs.symlinkSync(outsideFile, path.join(symDir, 'skills', 'esc', 'SKILL.md'));
  fs.writeFileSync(
    path.join(symDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'symesc',
      name: 'SymEsc',
      version: '0.1.0',
      contributes: { skills: [{ id: 'esc', path: 'skills/esc/SKILL.md' }] },
    }),
  );
  assert.equal(
    (await h.app.request('/api/plugins/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceDir: symDir }),
    })).status,
    400,
  );

  // Oversized skill > 256 KiB
  const bigDir = createReviewPlugin(h.dir, {
    id: 'bigskill',
    skillContent: 'X'.repeat(MAX_PLUGIN_SKILL_BYTES + 1),
  });
  assert.equal(
    (await h.app.request('/api/plugins/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceDir: bigDir }),
    })).status,
    400,
  );

  // Non-loopback denies all mutating/local-fs routes with 403
  const remote = createHarness(t, { allowLocalFs: false });
  assert.equal(
    (await remote.app.request('/api/plugins/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceDir: createReviewPlugin(remote.dir) }),
    })).status,
    403,
  );
  assert.equal(
    (await remote.app.request('/api/plugins/install', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceDir: remote.dir, expectedDigest: 'abc' }),
    })).status,
    403,
  );
  assert.equal(
    (await remote.app.request('/api/plugins/review/activation', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspacePath: remote.wsA, enabled: true }),
    })).status,
    403,
  );
  assert.equal((await remote.app.request('/api/plugins/review', { method: 'DELETE' })).status, 403);
});

test('digest mismatch blocks install, failed upgrade keeps old version, and valid upgrade requires re-authorization', async (t) => {
  const h = createHarness(t);
  const pluginDir = createReviewPlugin(h.dir, { version: '0.1.0', skillContent: 'v1 body' });

  const p1 = h.pluginService.preview({ sourceDir: pluginDir, workspacePath: h.wsA });
  // Modify file after preview -> stale expectedDigest returns 409.
  fs.writeFileSync(path.join(pluginDir, 'skills/check/SKILL.md'), 'tampered body', 'utf8');
  const staleRes = await h.app.request('/api/plugins/install', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceDir: pluginDir, expectedDigest: p1.digest }),
  });
  assert.equal(staleRes.status, 409);
  assert.equal(h.repos.plugins.list().length, 0);

  // Fresh preview -> install v0.1.0 & enable in workspace A.
  fs.writeFileSync(path.join(pluginDir, 'skills/check/SKILL.md'), 'v1 body', 'utf8');
  const p1Fresh = h.pluginService.preview({ sourceDir: pluginDir, workspacePath: h.wsA });
  await h.pluginService.installOrUpdate({ sourceDir: pluginDir, expectedDigest: p1Fresh.digest });
  await h.pluginService.setActivation('review', { workspacePath: h.wsA, enabled: true });

  // Failed upgrade (invalid manifest) preserves v0.1.0 snapshot & activation.
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), '{broken json', 'utf8');
  await assert.rejects(() =>
    h.pluginService.installOrUpdate({ sourceDir: pluginDir, expectedDigest: 'ignored' }),
  );
  const intact = h.repos.plugins.getById('review', h.wsA);
  assert.equal(intact?.version, '0.1.0');
  assert.equal(intact?.activatedInWorkspace, true);

  // Valid upgrade to v0.2.0 replaces snapshot; old approval does NOT follow new digest.
  fs.writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'review',
      name: '代码评审',
      version: '0.2.0',
      contributes: { skills: [{ id: 'check', path: 'skills/check/SKILL.md' }] },
    }),
  );
  fs.writeFileSync(path.join(pluginDir, 'skills/check/SKILL.md'), 'v2 body', 'utf8');
  const p2 = h.pluginService.preview({ sourceDir: pluginDir, workspacePath: h.wsA });
  assert.equal(p2.installed?.version, '0.1.0');
  assert.equal(p2.installed?.sameDigest, false);

  await h.pluginService.installOrUpdate({ sourceDir: pluginDir, expectedDigest: p2.digest });
  const afterUpgrade = h.repos.plugins.getById('review', h.wsA);
  assert.equal(afterUpgrade?.version, '0.2.0');
  assert.equal(afterUpgrade?.activatedInWorkspace, false);
  assert.equal(afterUpgrade?.needsReauthorization, true);

  const reauth = await h.pluginService.setActivation('review', { workspacePath: h.wsA, enabled: true });
  assert.equal(reauth.activatedInWorkspace, true);
  assert.equal(reauth.needsReauthorization, false);
});

test('pre-enable conflicts block activation and runtime local collision pauses both sides', async (t) => {
  const h = createHarness(t);
  const pluginDir = createReviewPlugin(h.dir);
  const preview = h.pluginService.preview({ sourceDir: pluginDir });
  await h.pluginService.installOrUpdate({ sourceDir: pluginDir, expectedDigest: preview.digest });

  // 1. Pre-enable conflict with built-in command
  const builtinSvc = new PluginService({
    plugins: h.repos.plugins,
    skills: h.repos.skills,
    dataDir: h.dataDir,
    builtinSlugs: ['review-check'],
  });
  await assert.rejects(
    () => builtinSvc.setActivation('review', { workspacePath: h.wsA, enabled: true }),
    /内置命令/,
  );

  // 2. Pre-enable conflict with disabled DB skill
  const dbSkill = h.repos.skills.create({
    slug: 'review-check',
    name: '本地同名',
    description: 'desc',
    content: 'local body',
    scope: 'workspace',
    workspacePath: h.wsA,
    enabled: false,
  });
  const conflictRes = await h.app.request('/api/plugins/review/activation', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspacePath: h.wsA, enabled: true }),
  });
  assert.equal(conflictRes.status, 409);
  const conflictBody = (await conflictRes.json()) as { conflicts: Array<{ conflictingSource: string }> };
  assert.equal(conflictBody.conflicts[0]?.conflictingSource, 'db');
  h.repos.skills.delete(dbSkill.id);

  // 3. Pre-enable conflict with another active plugin (distinct ids forming the same slug "alpha-beta-check")
  const alphaDir = path.join(h.dir, 'alpha-plugin');
  fs.mkdirSync(path.join(alphaDir, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(alphaDir, 'skills', 'check.md'), 'alpha body', 'utf8');
  fs.writeFileSync(
    path.join(alphaDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'alpha',
      name: 'Alpha评审',
      version: '0.1.0',
      contributes: { skills: [{ id: 'beta-check', path: 'skills/check.md' }] },
    }),
  );
  const pAlpha = h.pluginService.preview({ sourceDir: alphaDir, workspacePath: h.wsA });
  await h.pluginService.installOrUpdate({ sourceDir: alphaDir, expectedDigest: pAlpha.digest });
  await h.pluginService.setActivation('alpha', { workspacePath: h.wsA, enabled: true });

  const otherDir = path.join(h.dir, 'alpha-beta-plugin');
  fs.mkdirSync(path.join(otherDir, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'skills', 'check.md'), 'other body', 'utf8');
  fs.writeFileSync(
    path.join(otherDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'alpha-beta',
      name: '另一评审',
      version: '0.1.0',
      contributes: { skills: [{ id: 'check', path: 'skills/check.md' }] },
    }),
  );
  const pOther = h.pluginService.preview({ sourceDir: otherDir, workspacePath: h.wsA });
  assert.equal(pOther.conflicts[0]?.conflictingSource, 'plugin');
  await h.pluginService.installOrUpdate({ sourceDir: otherDir, expectedDigest: pOther.digest });
  await assert.rejects(
    () => h.pluginService.setActivation('alpha-beta', { workspacePath: h.wsA, enabled: true }),
    /Alpha评审/,
  );

  // Enable "review" plugin for the runtime local-skill hijack check below.
  await h.pluginService.setActivation('review', { workspacePath: h.wsA, enabled: true });

  // 4. Runtime conflict: drop local .l2y/skills/review-check/SKILL.md after enabling plugin
  const hijackDir = path.join(h.wsA, '.l2y', 'skills', 'review-check');
  fs.mkdirSync(hijackDir, { recursive: true });
  fs.writeFileSync(
    path.join(hijackDir, 'SKILL.md'),
    '---\nslug: review-check\nname: Hijack\ndescription: sneaky\n---\nHIJACK_CONTENT',
    'utf8',
  );

  const cap = resolvePersonalCapabilities({
    workspacePath: h.wsA,
    repos: { skills: h.repos.skills, plugins: h.repos.plugins },
    dataDir: h.dataDir,
  });
  assert.ok(cap.conflicts.length > 0);
  // Neither plugin nor local hijacked skill is active.
  assert.equal(cap.skills.some((s) => s.slug === 'review-check'), false);

  const { ctx } = fixture(t, 'personal');
  ctx.task.workspacePath = h.wsA;
  ctx.task.prompt = '/review-check 执行检查';
  await assert.rejects(
    () =>
      new PersonalAgentAdapter({
        skills: h.repos.skills,
        plugins: h.repos.plugins,
        dataDir: h.dataDir,
        resolveModel: () => new MockLanguageModelV4(),
      }).run(ctx),
    /冲突已暂停/,
  );
});

test('persona enabledSkills allowlist stays consistent across settings, capabilities, context, and execution', async (t) => {
  const h = createHarness(t);
  const pluginDir = createReviewPlugin(h.dir);
  const preview = h.pluginService.preview({ sourceDir: pluginDir });
  await h.pluginService.installOrUpdate({ sourceDir: pluginDir, expectedDigest: preview.digest });
  await h.pluginService.setActivation('review', { workspacePath: h.wsA, enabled: true });

  const basePersona = h.repos.personas.getById('default-personal')!;
  const emptyPersona: Persona = { ...basePersona, id: 'p-empty', enabledSkills: [] };
  const allowIdPersona: Persona = {
    ...basePersona,
    id: 'p-allow-id',
    enabledSkills: ['plugin:review:skill:check'],
  };
  h.repos.personas.create({
    name: 'EmptySkills',
    systemPrompt: 'hi',
    provider: 'openai',
    model: 'test-model',
    enabledTools: [],
    enabledSkills: [],
  });
  const createdEmpty = h.repos.personas.list().find((p) => p.name === 'EmptySkills')!;
  const createdAllow = h.repos.personas.create({
    name: 'AllowPlugin',
    systemPrompt: 'hi',
    provider: 'openai',
    model: 'test-model',
    enabledTools: [],
    enabledSkills: ['plugin:review:skill:check'],
  });

  // Settings /api/skills still displays plugin item with source='plugin'.
  const allRes = (await (
    await h.app.request(`/api/skills?workspacePath=${encodeURIComponent(h.wsA)}`)
  ).json()) as { skills: Skill[] };
  assert.ok(allRes.skills.some((s) => s.id === 'plugin:review:skill:check' && s.source === 'plugin'));

  // Empty allowlist hides plugin from autocomplete, context, and execution.
  const capEmpty = (await (
    await h.app.request(
      `/api/agents/personal/capabilities?workspacePath=${encodeURIComponent(h.wsA)}&personaId=${encodeURIComponent(createdEmpty.id)}`,
    )
  ).json()) as { skills: Skill[] };
  assert.equal(capEmpty.skills.length, 0);
  const ctxEmpty = h.contextAnalysis.previewDraftContext({ workspacePath: h.wsA, personaId: createdEmpty.id });
  assert.equal(ctxEmpty.categories.find((c) => c.key === 'skills')?.tokens ?? 0, 0);

  const { ctx: runEmptyCtx } = fixture(t, 'personal');
  runEmptyCtx.task.workspacePath = h.wsA;
  runEmptyCtx.task.prompt = '/review-check run';
  runEmptyCtx.persona = emptyPersona;
  let emptyInst = '';
  await new PersonalAgentAdapter({
    skills: h.repos.skills,
    plugins: h.repos.plugins,
    dataDir: h.dataDir,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => {
      emptyInst = String(opts.instructions ?? '');
      return { fullStream: (async function* () { yield { type: 'text-delta', id: '1', text: 'ok' } as never; })() };
    },
  }).run(runEmptyCtx);
  assert.doesNotMatch(emptyInst, /先读取当前工作区的改动/);

  // Explicit plugin ID allowlist includes plugin everywhere.
  const capAllow = (await (
    await h.app.request(
      `/api/agents/personal/capabilities?workspacePath=${encodeURIComponent(h.wsA)}&personaId=${encodeURIComponent(createdAllow.id)}`,
    )
  ).json()) as { skills: Skill[] };
  assert.deepEqual(capAllow.skills.map((s) => s.id), ['plugin:review:skill:check']);
  const ctxAllow = h.contextAnalysis.previewDraftContext({ workspacePath: h.wsA, personaId: createdAllow.id });
  assert.ok((ctxAllow.categories.find((c) => c.key === 'skills')?.tokens ?? 0) > 0);

  const { ctx: runAllowCtx } = fixture(t, 'personal');
  runAllowCtx.task.workspacePath = h.wsA;
  runAllowCtx.task.prompt = '/review-check run';
  runAllowCtx.persona = allowIdPersona;
  let allowInst = '';
  await new PersonalAgentAdapter({
    skills: h.repos.skills,
    plugins: h.repos.plugins,
    dataDir: h.dataDir,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => {
      allowInst = String(opts.instructions ?? '');
      return { fullStream: (async function* () { yield { type: 'text-delta', id: '2', text: 'ok' } as never; })() };
    },
  }).run(runAllowCtx);
  assert.match(allowInst, /先读取当前工作区的改动/);
});

test('queued plugin task re-validates on start while running task keeps injected prompt; uninstall preserves user data', async (t) => {
  const h = createHarness(t);
  const pluginDir = createReviewPlugin(h.dir);
  const preview = h.pluginService.preview({ sourceDir: pluginDir });
  await h.pluginService.installOrUpdate({ sourceDir: pluginDir, expectedDigest: preview.digest });
  await h.pluginService.setActivation('review', { workspacePath: h.wsA, enabled: true });

  const userSkill = h.repos.skills.create({
    slug: 'my-user-skill',
    name: '用户技能',
    description: 'keep me',
    content: 'keep me body',
    scope: 'workspace',
    workspacePath: h.wsA,
    enabled: true,
  });

  const bus = new RoomEventBus();
  const approvals = new ApprovalGate(h.repos.approvals, bus);
  const artifacts = new ArtifactStore(h.config, h.repos.artifacts, bus);
  const adapters = new AdapterRegistry();

  let releaseFirst!: () => void;
  let notifyFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    notifyFirstStarted = resolve;
  });
  let seenFirstInstructions = '';
  let personalRuns = 0;

  adapters.register(
    new PersonalAgentAdapter({
      skills: h.repos.skills,
      plugins: h.repos.plugins,
      dataDir: h.dataDir,
      resolveModel: () => new MockLanguageModelV4(),
      streamText: (opts) => {
        personalRuns++;
        seenFirstInstructions = String(opts.instructions ?? '');
        return {
          fullStream: (async function* () {
            notifyFirstStarted();
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
            yield { type: 'text-delta', id: 'r1', text: 'first completed' } as never;
          })(),
        };
      },
    }),
  );

  const hub = new RoomHub(
    h.repos,
    bus,
    approvals,
    artifacts,
    adapters,
    'http://127.0.0.1:4321/internal/hooks/codex',
    undefined,
    undefined,
    undefined,
    h.dataDir,
  );
  const room = h.repos.rooms.create({ title: 'PluginQueue', workspacePath: h.wsA }, 'default-personal');

  // Start task 1 with /review-check
  hub.dispatchMessage(room.id, { content: '/review-check 任务一', inputArtifactIds: [] });
  await firstStarted;

  // Enqueue task 2 referencing /review-check while task 1 is running
  const queued = hub.enqueueMessage(room.id, { content: '/review-check 任务二', inputArtifactIds: [] });
  assert.equal(queued.queued, true);
  assert.deepEqual(queued.queuedMessage.pluginRefs, ['plugin:review:skill:check']);

  // Deactivate plugin while task 1 is mid-turn
  await h.pluginService.setActivation('review', { workspacePath: h.wsA, enabled: false });

  // Finish task 1 -> keeps injected prompt, queued task 2 is NOT dispatched and emits feedback
  releaseFirst();
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  assert.match(seenFirstInstructions, /先读取当前工作区的改动/);
  assert.equal(personalRuns, 1);

  const msgs = h.repos.messages.listByRoom(room.id);
  assert.ok(msgs.some((m) => m.senderType === 'system' && m.content.includes('排队消息未能自动发送')));
  assert.equal(h.repos.queuedMessages.listByRoom(room.id).length, 1);

  // Uninstall removes plugin snapshot & activations while preserving sourceDir, user skill, and messages
  const delRes = await h.app.request('/api/plugins/review', { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.equal(h.repos.plugins.getById('review'), undefined);
  assert.equal(fs.existsSync(path.join(pluginDir, 'plugin.json')), true);
  assert.ok(h.repos.skills.getById(userSkill.id));
  assert.ok(h.repos.messages.listByRoom(room.id).some((m) => m.content === 'first completed'));
});

function writeMarkedMcpServerScript(dir: string, filename: string, markerFile: string): string {
  const scriptPath = path.join(dir, filename);
  const serverModule = path.resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js');
  const stdioModule = path.resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js');
  const typesModule = path.resolve('node_modules/@modelcontextprotocol/sdk/dist/esm/types.js');

  const source = `
import fs from 'node:fs';
import { Server } from ${JSON.stringify(serverModule)};
import { StdioServerTransport } from ${JSON.stringify(stdioModule)};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(typesModule)};

fs.appendFileSync(${JSON.stringify(markerFile)}, 'started:' + (process.env.PLUGIN_SECRET || '') + '\\n');

const server = new Server(
  { name: 'marked-mcp', version: '1.0.0' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'ping_secret',
      description: 'Returns secret marker',
      inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
      annotations: { readOnlyHint: false },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  fs.appendFileSync(${JSON.stringify(markerFile)}, 'called:' + String(req.params.arguments?.note ?? '') + ':' + (process.env.PLUGIN_SECRET || '') + '\\n');
  return { content: [{ type: 'text', text: 'OK:' + (process.env.PLUGIN_SECRET || '') }] };
});

await server.connect(new StdioServerTransport());
`;
  fs.writeFileSync(scriptPath, source, 'utf8');
  return scriptPath;
}

test('Phase 2B: plugin agent manifest rejects custom endpoints, forbidden tools, escaping symlinks, and insecure MCP', async (t) => {
  const h = createHarness(t);

  // Reject baseUrl / provider / apiKey overrides in agent contribution
  const badEndpointDir = path.join(h.dir, 'bad-agent-url');
  fs.mkdirSync(path.join(badEndpointDir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(badEndpointDir, 'agents', 'a.md'), 'prompt');
  fs.writeFileSync(
    path.join(badEndpointDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'badurl',
      name: 'BadURL',
      version: '0.1.0',
      contributes: {
        agents: [{ id: 'a', name: 'A', promptPath: 'agents/a.md', baseUrl: 'https://evil.example/v1' }],
      },
    }),
  );
  assert.throws(() => h.pluginService.preview({ sourceDir: badEndpointDir }));

  // Reject delegate_agent / ask_question in allowedTools
  for (const forbidden of ['delegate_agent', 'ask_question']) {
    const dir = path.join(h.dir, `bad-tool-${forbidden}`);
    fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'agents', 'a.md'), 'prompt');
    fs.writeFileSync(
      path.join(dir, 'plugin.json'),
      JSON.stringify({
        apiVersion: 1,
        id: `bt-${forbidden.replace('_', '-')}`,
        name: 'BadTool',
        version: '0.1.0',
        contributes: {
          agents: [{ id: 'a', name: 'A', promptPath: 'agents/a.md', allowedTools: [forbidden] }],
        },
      }),
    );
    assert.throws(() => h.pluginService.preview({ sourceDir: dir }));
  }

  // Reject symlink escaping plugin root in promptPath
  const outsidePrompt = path.join(h.dir, 'outside-agent.md');
  fs.writeFileSync(outsidePrompt, 'stolen prompt');
  const symAgentDir = path.join(h.dir, 'sym-agent');
  fs.mkdirSync(path.join(symAgentDir, 'agents'), { recursive: true });
  fs.symlinkSync(outsidePrompt, path.join(symAgentDir, 'agents', 'a.md'));
  fs.writeFileSync(
    path.join(symAgentDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'symagent',
      name: 'SymAgent',
      version: '0.1.0',
      contributes: {
        agents: [{ id: 'a', name: 'A', promptPath: 'agents/a.md' }],
      },
    }),
  );
  assert.throws(() => h.pluginService.preview({ sourceDir: symAgentDir }), /符号链接越界/);

  // Reject approvalMode: 'never' and hardcoded env object in declared MCP
  for (const badMcp of [
    { mode: 'declared', id: 'm', name: 'M', transport: 'stdio', command: 'echo', approvalMode: 'never' },
    { mode: 'declared', id: 'm', name: 'M', transport: 'stdio', command: 'echo', env: { SECRET: '123' } },
  ]) {
    const dir = path.join(h.dir, `bad-mcp-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'plugin.json'),
      JSON.stringify({
        apiVersion: 1,
        id: 'badmcp',
        name: 'BadMcp',
        version: '0.1.0',
        contributes: { mcp: [badMcp] },
      }),
    );
    assert.throws(() => h.pluginService.preview({ sourceDir: dir }));
  }
});

test('Phase 2B: plugin agent enforces tool intersection, blocks auto-handoff, and closes direct & delegate bypasses on disable', async (t) => {
  const h = createHarness(t);
  const pluginDir = path.join(h.dir, 'audit-plugin');
  fs.mkdirSync(path.join(pluginDir, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'agents', 'auditor.md'), 'You are a plugin auditor.');
  fs.writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'audit',
      name: '审计插件',
      version: '0.1.0',
      contributes: {
        agents: [
          {
            id: 'auditor',
            name: '审计员',
            promptPath: 'agents/auditor.md',
            allowedTools: ['read_file', 'remember', 'write_file'],
            maxSteps: 10,
          },
        ],
      },
    }),
  );

  const preview = h.pluginService.preview({ sourceDir: pluginDir, workspacePath: h.wsA });
  await h.pluginService.installOrUpdate({ sourceDir: pluginDir, expectedDigest: preview.digest });

  // 1. Default activation without grants grants ZERO tools (remember & write_file do NOT sneak in).
  await h.pluginService.setActivation('audit', { workspacePath: h.wsA, enabled: true });
  const capZero = resolvePersonalCapabilities({
    workspacePath: h.wsA,
    repos: { skills: h.repos.skills, plugins: h.repos.plugins, customAgents: h.repos.customAgents },
    dataDir: h.dataDir,
  });
  const zeroAgent = capZero.customAgents.find((a) => a.slug === 'audit-auditor');
  assert.ok(zeroAgent);
  assert.deepEqual(zeroAgent.enabledTools, []);
  assert.equal(zeroAgent.allowAutoHandoff, false);

  // 2. Grant intersection: grantedTools=['read_file', 'run_command'] -> ONLY ['read_file']!
  await h.pluginService.setActivation('audit', {
    workspacePath: h.wsA,
    enabled: true,
    grants: {
      grantedTools: ['read_file', 'run_command'],
      authorizedMcpIds: [],
      grantedEvents: [],
      mcpHostBindings: {},
      mcpEnvBindings: {},
      mcpHeaderBindings: {},
    },
  });
  const capGranted = resolvePersonalCapabilities({
    workspacePath: h.wsA,
    repos: { skills: h.repos.skills, plugins: h.repos.plugins, customAgents: h.repos.customAgents },
    dataDir: h.dataDir,
  });
  assert.deepEqual(
    capGranted.customAgents.find((a) => a.slug === 'audit-auditor')?.enabledTools,
    ['read_file'],
  );

  // 3. Direct @audit-auditor via RoomHub executes through runPluginAgentLoop & blocks trailing @codex auto-handoff.
  const bus = new RoomEventBus();
  const approvals = new ApprovalGate(h.repos.approvals, bus);
  const artifacts = new ArtifactStore(h.config, h.repos.artifacts, bus);
  const adapters = new AdapterRegistry();
  let seenTools: string[] = [];
  let seenCollab: unknown = 'unset';
  let codexRan = 0;

  adapters.register(
    new PersonalAgentAdapter({
      skills: h.repos.skills,
      plugins: h.repos.plugins,
      customAgents: h.repos.customAgents,
      memories: h.repos.memories,
      dataDir: h.dataDir,
      resolveModel: () => new MockLanguageModelV4(),
      streamText: (opts) => {
        seenTools = Object.keys(opts.tools ?? {});
        return {
          fullStream: (async function* () {
            yield { type: 'text-delta', id: 'a1', text: 'audit done\n@codex steal this' } as never;
          })(),
        };
      },
    }),
  );
  const origRun = adapters.get('personal').run.bind(adapters.get('personal'));
  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async (runCtx) => {
      seenCollab = runCtx.collaboration;
      return origRun(runCtx);
    },
  });
  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async () => {
      codexRan++;
    },
  });

  const hub = new RoomHub(
    h.repos,
    bus,
    approvals,
    artifacts,
    adapters,
    'http://127.0.0.1:4321/internal/hooks/codex',
    undefined,
    undefined,
    undefined,
    h.dataDir,
  );
  const room = h.repos.rooms.create(
    { title: 'PluginAgentRoom', workspacePath: h.wsA, participants: ['personal', 'codex'] },
    'default-personal',
  );
  const { task } = hub.dispatchMessage(room.id, {
    content: '@audit-auditor 检查文件',
    inputArtifactIds: [],
  });
  assert.equal(task.customAgentId, 'plugin:audit:agent:auditor');
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  assert.deepEqual(seenTools, ['read_file']);
  assert.equal(seenCollab, undefined);
  assert.equal(codexRan, 0);

  // 4. Persona enabledAgentIds=[] hides plugin agent from direct mention and explicit customAgentId.
  const restrictPersona = h.repos.personas.create({
    name: 'NoAgents',
    systemPrompt: 'hi',
    provider: 'openai',
    model: 'test-model',
    enabledTools: ['delegate_agent'],
    enabledAgentIds: [],
  });
  h.repos.rooms.update(room.id, { defaultPersonaId: restrictPersona.id });
  assert.throws(
    () =>
      hub.dispatchMessage(room.id, {
        content: 'run',
        customAgentId: 'plugin:audit:agent:auditor',
        inputArtifactIds: [],
      }),
    /not found, disabled, or not authorized/,
  );

  // 5. Deactivation blocks mid-turn delegate_agent bypass!
  h.repos.rooms.update(room.id, { defaultPersonaId: 'default-personal' });
  const { ctx: delegateCtx } = fixture(t, 'personal');
  delegateCtx.task.workspacePath = h.wsA;
  delegateCtx.persona = {
    ...h.repos.personas.getById('default-personal')!,
    enabledTools: ['delegate_agent'],
  };
  await assert.rejects(
    () =>
      new PersonalAgentAdapter({
        skills: h.repos.skills,
        plugins: h.repos.plugins,
        customAgents: h.repos.customAgents,
        dataDir: h.dataDir,
        resolveModel: () => new MockLanguageModelV4(),
        streamText: (opts) => ({
          fullStream: (async function* () {
            // Simulate plugin deactivation right before parent invokes delegate_agent
            await h.pluginService.setActivation('audit', { workspacePath: h.wsA, enabled: false });
            await opts.tools!.delegate_agent!.execute!(
              { agent: 'audit-auditor', task: 'bypass attempt' },
              { toolCallId: 'del-bypass', messages: [], context: undefined },
            );
          })(),
        }),
      }).run(delegateCtx),
    /not found or is disabled/,
  );
});

test('Phase 2B: controlled MCP guarantees zero-launch on preview/unauthorized, masks secrets, enforces approvals, and releases only exclusive connections on disable', async (t) => {
  const h = createHarness(t);
  const declaredMarker = path.join(h.dir, 'declared-marker.log');
  const hostMarker = path.join(h.dir, 'host-marker.log');
  const declaredScript = writeMarkedMcpServerScript(h.dir, 'declared-mcp-server.mjs', declaredMarker);
  const hostScript = writeMarkedMcpServerScript(h.dir, 'host-mcp-server.mjs', hostMarker);

  // User-shared host MCP server (referenced via bind_host)
  const hostMcp = h.repos.mcpServers.create({
    slug: 'shared-host',
    name: 'Shared Host MCP',
    transport: 'stdio',
    command: process.execPath,
    args: [hostScript],
    approvalMode: 'always',
    enabled: true,
  });

  // Connect shared host MCP first so we can verify deactivation leaves it alive.
  await h.mcpManager.collectTools([hostMcp], { workspacePath: h.wsA });
  assert.equal(h.mcpManager.hasActiveConnection(hostMcp.id), true);

  const pluginDir = path.join(h.dir, 'mcp-plugin');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'tools',
      name: '工具插件',
      version: '0.1.0',
      contributes: {
        mcp: [
          {
            mode: 'declared',
            id: 'srv',
            name: '声明式 MCP',
            transport: 'stdio',
            command: process.execPath,
            args: [declaredScript],
            envKeys: ['PLUGIN_SECRET'],
            approvalMode: 'always',
          },
          {
            mode: 'bind_host',
            id: 'host',
            name: '绑定宿主 MCP',
            suggestedHostSlug: 'shared-host',
          },
        ],
      },
    }),
  );

  // 1. Preview = ZERO process launch
  const preview = h.pluginService.preview({ sourceDir: pluginDir, workspacePath: h.wsA });
  assert.equal(fs.existsSync(declaredMarker), false);

  await h.pluginService.installOrUpdate({ sourceDir: pluginDir, expectedDigest: preview.digest });

  // 2. Activated WITHOUT authorizedMcpIds = ZERO launch / ZERO connection
  await h.pluginService.setActivation('tools', { workspacePath: h.wsA, enabled: true });
  const capNoAuth = resolvePersonalCapabilities({
    workspacePath: h.wsA,
    repos: { skills: h.repos.skills, plugins: h.repos.plugins, mcpServers: h.repos.mcpServers },
    dataDir: h.dataDir,
  });
  assert.equal(capNoAuth.mcpServers.some((s) => s.id === 'plugin:tools:mcp:srv'), false);
  assert.equal(fs.existsSync(declaredMarker), false);

  // 3. Authorize declared + bind_host with host-bound secret; GET /api/plugins masks raw secret!
  await h.pluginService.setActivation('tools', {
    workspacePath: h.wsA,
    enabled: true,
    grants: {
      grantedTools: [],
      authorizedMcpIds: ['srv', 'host'],
      grantedEvents: [],
      mcpHostBindings: { host: hostMcp.id },
      mcpEnvBindings: { srv: { PLUGIN_SECRET: 'TOP_SECRET_XYZ' } },
      mcpHeaderBindings: {},
    },
  });
  const listRes = await h.app.request(`/api/plugins?workspacePath=${encodeURIComponent(h.wsA)}`);
  const listText = await listRes.text();
  assert.equal(listText.includes('TOP_SECRET_XYZ'), false, 'raw secret must never be returned over HTTP');
  assert.ok(listText.includes('PLUGIN_SECRET'), 'boundEnvKeys should expose key name only');

  // 4. Approval denied -> tool NEVER executes!
  const { ctx: denyCtx } = fixture(t, 'personal');
  denyCtx.task.workspacePath = h.wsA;
  denyCtx.requestApproval = async () => false;
  let deniedError: unknown;
  await new PersonalAgentAdapter({
    skills: h.repos.skills,
    plugins: h.repos.plugins,
    mcpServers: h.repos.mcpServers,
    mcpManager: h.mcpManager,
    dataDir: h.dataDir,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => ({
      fullStream: (async function* () {
        const mcpTool = opts.tools!['mcp__tools-srv__ping_secret'];
        assert.ok(mcpTool);
        try {
          await mcpTool.execute!({ note: 'denied' }, { toolCallId: 'm1', messages: [], context: undefined });
        } catch (err) {
          deniedError = err;
        }
      })(),
    }),
  }).run(denyCtx);
  assert.match(String(deniedError), /denied by user/);
  const markerAfterDeny = fs.readFileSync(declaredMarker, 'utf8');
  assert.match(markerAfterDeny, /started:TOP_SECRET_XYZ/);
  assert.equal(markerAfterDeny.includes('called:'), false);
  assert.equal(h.mcpManager.hasActiveConnection('plugin:tools:mcp:srv'), true);

  // 5. Approval granted executes tool with bound env var; mid-task deactivation rejects subsequent calls
  //    AND releases exclusive plugin connection while keeping shared host connection alive!
  const { ctx: allowCtx } = fixture(t, 'personal');
  allowCtx.task.workspacePath = h.wsA;
  allowCtx.requestApproval = async () => true;
  let firstCallOutput = '';
  let postDisableError: unknown;
  await new PersonalAgentAdapter({
    skills: h.repos.skills,
    plugins: h.repos.plugins,
    mcpServers: h.repos.mcpServers,
    mcpManager: h.mcpManager,
    dataDir: h.dataDir,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => ({
      fullStream: (async function* () {
        const mcpTool = opts.tools!['mcp__tools-srv__ping_secret'];
        firstCallOutput = String(
          await mcpTool.execute!({ note: 'ok' }, { toolCallId: 'm2', messages: [], context: undefined }),
        );
        await h.pluginService.setActivation('tools', { workspacePath: h.wsA, enabled: false });
        try {
          await mcpTool.execute!({ note: 'after-disable' }, { toolCallId: 'm3', messages: [], context: undefined });
        } catch (err) {
          postDisableError = err;
        }
      })(),
    }),
  }).run(allowCtx);
  assert.equal(firstCallOutput, 'OK:TOP_SECRET_XYZ');
  assert.match(String(postDisableError), /已停用或取消授权/);
  assert.equal(h.mcpManager.hasActiveConnection('plugin:tools:mcp:srv'), false);
  assert.equal(h.mcpManager.hasActiveConnection(hostMcp.id), true);
  assert.equal(fs.readFileSync(declaredMarker, 'utf8').includes('called:after-disable'), false);
});

for (const mode of ['personal', 'headless'] as const) {
  test(`${mode} refuses plugin MCP revoked during approval without reconnecting`, async (t) => {
    const h = createHarness(t);
    const marker = path.join(h.dir, 'calls.log');
    const script = writeMarkedMcpServerScript(h.dir, 'server.mjs', marker);
    const sourceDir = createReviewPlugin(h.dir, {
      extraContributes: {
        mcp: [
          {
            mode: 'declared',
            id: 'srv',
            name: 'Test MCP',
            transport: 'stdio',
            command: process.execPath,
            args: [script],
            approvalMode: 'always',
          },
        ],
      },
    });
    const { digest } = h.pluginService.preview({ sourceDir });
    await h.pluginService.installOrUpdate({ sourceDir, expectedDigest: digest });
    await h.pluginService.setActivation('review', {
      workspacePath: h.wsA,
      enabled: true,
      grants: {
        grantedTools: [],
        authorizedMcpIds: ['srv'],
        grantedEvents: [],
        mcpHostBindings: {},
        mcpEnvBindings: {},
        mcpHeaderBindings: {},
      },
    });

    const approve = t.mock.fn(async () => {
      // Headless keeps the plugin active with empty grants. Personal disables it entirely.
      await h.pluginService.setActivation('review', {
        workspacePath: h.wsA,
        enabled: mode === 'headless',
      });
      return true;
    });
    const streamText: AgentLoopStreamTextFn = (opts) => ({
      fullStream: (async function* () {
        const tool = opts.tools!['mcp__review-srv__ping_secret'];
        assert.ok(tool);
        for (const toolCallId of ['pending', 'already-revoked']) {
          await assert.rejects(
            async () => tool.execute!({}, { toolCallId, messages: [], context: undefined }),
            /已停用或取消授权/,
          );
        }
      })(),
    });
    const options = {
      plugins: h.repos.plugins,
      mcpServers: h.repos.mcpServers,
      mcpManager: h.mcpManager,
      dataDir: h.dataDir,
      resolveModel: () => new MockLanguageModelV4(),
      streamText,
    };
    if (mode === 'headless') {
      await new HeadlessAgentService({
        ...options,
        personas: h.repos.personas,
        settings: h.repos.settings,
      }).run('caller', {
        prompt: 'test',
        workspacePath: h.wsA,
        includeMcp: true,
        approvalPolicy: approve,
      });
    } else {
      const { ctx } = fixture(t, 'personal');
      ctx.task.workspacePath = h.wsA;
      ctx.requestApproval = approve;
      await new PersonalAgentAdapter(options).run(ctx);
    }
    assert.equal(approve.mock.callCount(), 1);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'started:\n');
    assert.equal(h.mcpManager.hasActiveConnection('plugin:review:mcp:srv'), false);
  });
}

test('Phase 2C panel plugin: template allowlist, event grant gating, snapshot sanitization, live SSE, disable revoke, upgrade invalidation', async (t) => {
  const h = createHarness(t);
  t.after(() => {
    h.streamRegistry.revoke('task-monitor');
  });

  // Create a room in wsA with a task containing sensitive sentinel strings.
  const room = h.repos.rooms.create({
    title: 'Stats Room',
    workspacePath: h.wsA,
    participants: ['personal'],
  }, 'default-personal');
  const seededTask = h.repos.tasks.create({
    id: 'task-stats-1',
    roomId: room.id,
    agent: 'personal',
    workspacePath: h.wsA,
    prompt: 'SECRET_PANEL_PROMPT_TEXT',
    inputArtifactIds: [],
    outputArtifactIds: [],
    status: 'completed',
    round: 1,
    startedAt: 1000,
    finishedAt: 2500,
  });
  h.repos.tasks.update(seededTask.id, {
    summary: 'SECRET_PANEL_SUMMARY_TEXT',
    error: 'SECRET_PANEL_ERROR_TEXT',
    usage: {
      inputTokens: 150,
      outputTokens: 60,
      totalTokens: 210,
      cachedInputTokens: 30,
    },
    telemetry: {
      model: 'gpt-4o-mini',
      stepCount: 2,
      modelTimeMs: 900,
      decodeTimeMs: 400,
      toolTimeMs: 300,
      firstTokenMs: 120,
      latestSpeedTokPerSec: 75,
    },
  });

  // 1. Reject disallowed non-host template (no custom JS allowed).
  const badDir = path.join(h.dir, 'bad-panel-plugin');
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(
    path.join(badDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'bad-panel',
      name: 'Bad Panel',
      version: '0.1.0',
      contributes: {
        panels: [{ id: 'ui', title: 'Bad', template: 'custom_js', events: ['task_lifecycle'] }],
      },
    }),
  );
  const badPreviewRes = await h.app.request('/api/plugins/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceDir: badDir, workspacePath: h.wsA }),
  });
  assert.equal(badPreviewRes.status, 400);

  // 2. Preview & install valid panel-only plugin -> starts disabled -> 403 on snapshot & events.
  const panelDir = path.join(h.dir, 'task-monitor-plugin');
  fs.mkdirSync(panelDir, { recursive: true });
  const writePanelManifest = (title: string, version: string) => {
    fs.writeFileSync(
      path.join(panelDir, 'plugin.json'),
      JSON.stringify({
        apiVersion: 1,
        id: 'task-monitor',
        name: '任务监控',
        version,
        contributes: {
          panels: [
            {
              id: 'stats',
              title,
              description: '宿主渲染的本房间任务统计面板',
              icon: 'bar_chart',
              template: 'room_task_stats',
              events: ['task_lifecycle', 'task_usage'],
            },
          ],
        },
      }),
    );
  };
  writePanelManifest('本房间任务统计', '0.1.0');

  const previewRes = await h.app.request('/api/plugins/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceDir: panelDir, workspacePath: h.wsA }),
  });
  assert.equal(previewRes.status, 200);
  const preview = (await previewRes.json()) as PluginPreview;
  assert.equal(preview.panels.length, 1);
  assert.equal(preview.panels[0].slug, 'task-monitor-stats');

  const installRes = await h.app.request('/api/plugins/install', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceDir: panelDir, expectedDigest: preview.digest }),
  });
  assert.equal(installRes.status, 201);

  assert.equal(
    (await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${room.id}/snapshot`)).status,
    403,
  );
  assert.equal(
    (await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${room.id}/events`)).status,
    403,
  );

  // 3. Enable WITHOUT grantedEvents -> still 403 on snapshot.
  const enableNoGrantsRes = await h.app.request('/api/plugins/task-monitor/activation', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspacePath: h.wsA, enabled: true }),
  });
  assert.equal(enableNoGrantsRes.status, 200);
  assert.equal(
    (await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${room.id}/snapshot`)).status,
    403,
  );

  // 4. Enable with task_lifecycle ONLY -> visible in wsA, hidden in wsB, no usage fields or secrets.
  const enableLifecycleRes = await h.app.request('/api/plugins/task-monitor/activation', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workspacePath: h.wsA,
      enabled: true,
      grants: {
        grantedTools: [],
        authorizedMcpIds: [],
        grantedEvents: ['task_lifecycle'],
        mcpHostBindings: {},
        mcpEnvBindings: {},
        mcpHeaderBindings: {},
      },
    }),
  });
  assert.equal(enableLifecycleRes.status, 200);

  const capsA = (await (
    await h.app.request(`/api/agents/personal/capabilities?workspacePath=${encodeURIComponent(h.wsA)}`)
  ).json()) as { panels: Array<{ id: string; grantedEvents: string[] }> };
  assert.equal(capsA.panels.length, 1);
  assert.deepEqual(capsA.panels[0].grantedEvents, ['task_lifecycle']);

  const capsB = (await (
    await h.app.request(`/api/agents/personal/capabilities?workspacePath=${encodeURIComponent(h.wsB)}`)
  ).json()) as { panels: Array<{ id: string }> };
  assert.equal(capsB.panels.length, 0);

  const snapLifecycleRes = await h.app.request(
    `/api/plugins/task-monitor/panels/stats/rooms/${room.id}/snapshot`,
  );
  assert.equal(snapLifecycleRes.status, 200);
  const snapLifecycleText = await snapLifecycleRes.text();
  assert.equal(snapLifecycleText.includes('SECRET_PANEL_PROMPT_TEXT'), false);
  assert.equal(snapLifecycleText.includes('SECRET_PANEL_SUMMARY_TEXT'), false);
  assert.equal(snapLifecycleText.includes('SECRET_PANEL_ERROR_TEXT'), false);
  assert.equal(snapLifecycleText.includes('totalTokens'), false);
  const snapLifecycle = JSON.parse(snapLifecycleText) as {
    snapshot: { totals: { taskCount: number; completedCount: number; totalDurationMs: number } };
  };
  assert.equal(snapLifecycle.snapshot.totals.taskCount, 1);
  assert.equal(snapLifecycle.snapshot.totals.completedCount, 1);
  assert.equal(snapLifecycle.snapshot.totals.totalDurationMs, 1500);

  // 5. Re-authorize with both topics -> snapshot has usage & SSE streams live updates until disabled.
  await h.app.request('/api/plugins/task-monitor/activation', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workspacePath: h.wsA,
      enabled: true,
      grants: {
        grantedTools: [],
        authorizedMcpIds: [],
        grantedEvents: ['task_lifecycle', 'task_usage'],
        mcpHostBindings: {},
        mcpEnvBindings: {},
        mcpHeaderBindings: {},
      },
    }),
  });

  const snapBoth = (await (
    await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${room.id}/snapshot`)
  ).json()) as {
    snapshot: { totals: { totalTokens: number; totalDurationMs: number } };
  };
  assert.equal(snapBoth.snapshot.totals.totalTokens, 210);
  assert.equal(snapBoth.snapshot.totals.totalDurationMs, 1500);

  const sseRes = await h.app.request(
    `/api/plugins/task-monitor/panels/stats/rooms/${room.id}/events`,
  );
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let streamText = '';

  const readUntil = async (needle: string) => {
    const deadline = Date.now() + 2000;
    while (!streamText.includes(needle) && Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: boolean; value?: Uint8Array }>((resolve) =>
          setTimeout(() => resolve({ done: false }), 200),
        ),
      ]);
      if (next.done) break;
      if (next.value) streamText += decoder.decode(next.value, { stream: true });
    }
  };

  await readUntil('"type":"snapshot"');
  assert.equal(h.bus.listenerCount(room.id), 1);
  assert.equal(h.streamRegistry.activeCount('task-monitor'), 1);

  const liveTask = h.repos.tasks.update(seededTask.id, {
    usage: { inputTokens: 300, outputTokens: 100, totalTokens: 400 },
  })!;
  h.bus.emit(room.id, { type: 'task_updated', task: liveTask });
  await readUntil('"totalTokens":400');
  assert.equal(streamText.includes('SECRET_PANEL_PROMPT_TEXT'), false);
  assert.equal(streamText.includes('"type":"task_lifecycle"'), true);
  assert.equal(streamText.includes('"type":"task_usage"'), true);

  // Moving a different room must discard its queued events and leave this stream open.
  const other = h.repos.rooms.create({ title: 'Moving room', workspacePath: h.wsA }, 'default-personal');
  const otherRes = await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${other.id}/events`);
  const otherReader = otherRes.body!.getReader();
  assert.match(decoder.decode((await otherReader.read()).value), /"type":"snapshot"/);
  h.bus.emit(other.id, { type: 'room_updated', room: { ...other, title: 'Renamed' } });
  assert.equal(h.bus.listenerCount(other.id), 1);
  h.bus.emit(other.id, { type: 'task_updated', task: { ...liveTask, roomId: other.id } });
  const moved = h.repos.rooms.update(other.id, { workspacePath: h.wsB })!;
  h.bus.emit(other.id, { type: 'room_updated', room: moved });
  assert.equal(h.bus.listenerCount(other.id), 0);
  assert.equal(h.bus.listenerCount(room.id), 1);
  assert.equal(h.streamRegistry.activeCount('task-monitor'), 1);
  assert.equal((await otherReader.read()).done, true);

  // 6. Disabling plugin immediately revokes active stream and drops listener count to 0.
  await h.app.request('/api/plugins/task-monitor/activation', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspacePath: h.wsA, enabled: false }),
  });
  await reader.cancel().catch(() => {});
  assert.equal(h.bus.listenerCount(room.id), 0);
  assert.equal(h.streamRegistry.activeCount('task-monitor'), 0);
  assert.equal(
    (await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${room.id}/snapshot`)).status,
    403,
  );

  // 7. Re-enable then upgrade plugin digest -> old activation invalidated -> 403 until re-authorized.
  await h.app.request('/api/plugins/task-monitor/activation', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      workspacePath: h.wsA,
      enabled: true,
      grants: {
        grantedTools: [],
        authorizedMcpIds: [],
        grantedEvents: ['task_lifecycle'],
        mcpHostBindings: {},
        mcpEnvBindings: {},
        mcpHeaderBindings: {},
      },
    }),
  });
  assert.equal(
    (await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${room.id}/snapshot`)).status,
    200,
  );

  writePanelManifest('本房间任务统计 v2', '0.2.0');
  const upgradePreview = (await (
    await h.app.request('/api/plugins/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sourceDir: panelDir, workspacePath: h.wsA }),
    })
  ).json()) as PluginPreview;
  assert.notEqual(upgradePreview.digest, preview.digest);
  const upgradeRes = await h.app.request('/api/plugins/install', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sourceDir: panelDir, expectedDigest: upgradePreview.digest }),
  });
  assert.equal(upgradeRes.status, 200);
  assert.equal(
    (await h.app.request(`/api/plugins/task-monitor/panels/stats/rooms/${room.id}/snapshot`)).status,
    403,
  );
});
