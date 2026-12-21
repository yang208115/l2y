import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { InstalledPlugin, PluginPreview, Skill } from '@l2y/shared';
import { MockLanguageModelV4 } from 'ai/test';
import { PersonalAgentAdapter } from '../adapters/personal.js';
import { fixture } from '../adapters/test-support.js';
import { resolvePersonalCapabilities } from '../core/personal-capabilities.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { MAX_PLUGIN_SKILL_BYTES } from './loader.js';
import { PluginService } from './service.js';
import { createHarness, createReviewPlugin } from './plugins.test-helpers.js';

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
