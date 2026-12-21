import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { loadLocalPluginDirectory } from './loader.js';
import { createRuntimeHarness, ONEBOT_PLUGIN_DIR } from './runtime-onebot.test-helpers.js';

test('runtime preview is zero-execution, hashes helper modules too, and rejects invalid entry extensions', (t) => {
  const h = createRuntimeHarness(t);

  const loaded = loadLocalPluginDirectory(ONEBOT_PLUGIN_DIR);
  assert.equal(loaded.manifest.id, 'onebot-v11');
  assert.equal(loaded.runtime?.entry, 'index.mjs');
  assert.ok(loaded.fileCount >= 5, 'should include plugin.json + index/transport/decoder/tools');
  assert.ok(loaded.permissions.some((p) => p.includes('可执行同进程')));

  // Side-effect plugin + helper module must NOT execute on preview and helper edit must change digest.
  const badMarker = path.join(h.dir, 'should-not-exist');
  const multiDir = path.join(h.dir, 'multi-file-plugin');
  fs.mkdirSync(multiDir, { recursive: true });
  fs.writeFileSync(
    path.join(multiDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'multi-file',
      name: 'Multi File',
      version: '0.1.0',
      runtime: { entry: 'index.mjs', capabilities: ['agent'] },
    }),
  );
  fs.writeFileSync(
    path.join(multiDir, 'index.mjs'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(badMarker)}, 'executed'); export default { setup() {} };`,
  );
  fs.writeFileSync(path.join(multiDir, 'helper.mjs'), 'export const v = 1;\n');
  const firstDigest = loadLocalPluginDirectory(multiDir).digest;
  assert.equal(fs.existsSync(badMarker), false);

  fs.writeFileSync(path.join(multiDir, 'helper.mjs'), 'export const v = 2;\n');
  const secondDigest = loadLocalPluginDirectory(multiDir).digest;
  assert.notEqual(firstDigest, secondDigest);

  // Reject non-ESM extension (.sh)
  const badExtDir = path.join(h.dir, 'bad-ext-plugin');
  fs.mkdirSync(badExtDir, { recursive: true });
  fs.writeFileSync(
    path.join(badExtDir, 'plugin.json'),
    JSON.stringify({
      apiVersion: 1,
      id: 'bad-ext',
      name: 'Bad Ext',
      version: '0.1.0',
      runtime: { entry: 'run.sh', capabilities: ['agent'] },
    }),
  );
  fs.writeFileSync(path.join(badExtDir, 'run.sh'), '#!/bin/sh\necho hi\n');
  assert.throws(() => loadLocalPluginDirectory(badExtDir), /仅支持 \.mjs \/ \.js \/ \.ts/);
});

test('runtime verifies installed files on start, restart, boot and UI requests, and recovers after a missing directory', async (t) => {
  const { dir, pluginService, runtimeManager, app } = createRuntimeHarness(t);
  const id = 'verify-files';
  const sourceDir = path.join(dir, id);
  fs.mkdirSync(path.join(sourceDir, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'plugin.json'), JSON.stringify({
    apiVersion: 1, id, name: 'Verify', version: '1.0.0',
    runtime: { entry: 'main.mjs', ui: { entry: 'ui/index.html' } },
  }));
  const entry = path.join(sourceDir, 'main.mjs');
  const original = 'export default { setup(ctx) { ctx.setRuntimeMeta({ dir: ctx.pluginDir }); } }';
  const ui = path.join(sourceDir, 'ui/index.html');
  fs.writeFileSync(entry, original);
  fs.writeFileSync(ui, '<p>original</p>');
  const preview = pluginService.preview({ sourceDir });
  await pluginService.installOrUpdate({ sourceDir, expectedDigest: preview.digest });
  const marker = path.join(dir, 'executed');
  const changed = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, "changed");\n${original}`;
  fs.writeFileSync(entry, changed);
  const rejected = await pluginService.configureRuntime(id, { enabled: true });
  assert.equal(rejected.runtimeState?.status, 'error');
  assert.equal(rejected.runtimeState?.needsReauthorization, true);
  assert.equal(fs.existsSync(marker), false);

  fs.writeFileSync(entry, original);
  const started = await runtimeManager.restart(id);
  assert.equal(started.status, 'running');
  assert.equal(started.needsReauthorization, false);
  assert.notEqual(started.meta.dir, sourceDir);
  const snapshot = String(started.meta.dir);
  fs.writeFileSync(entry, changed);
  assert.equal(fs.readFileSync(path.join(snapshot, 'main.mjs'), 'utf8'), original);
  assert.equal((await runtimeManager.restart(id)).status, 'error');
  assert.equal(fs.existsSync(snapshot), false);
  await runtimeManager.startEnabledOnBoot();
  assert.equal(runtimeManager.getRuntimeState(id)?.status, 'error');
  assert.equal(fs.existsSync(marker), false);

  fs.writeFileSync(entry, original);
  fs.writeFileSync(ui, '<p>changed</p>');
  assert.equal((await app.request(`/api/plugins/${id}/ui/index.html`)).status, 409);
  fs.writeFileSync(ui, '<p>original</p>');
  fs.renameSync(sourceDir, sourceDir + '-moved');
  const failed = await runtimeManager.restart(id);
  assert.equal(failed.status, 'error');
  assert.match(failed.lastError ?? '', /目录不存在/);
  fs.renameSync(sourceDir + '-moved', sourceDir);
  fs.unlinkSync(entry);
  assert.equal((await runtimeManager.restart(id)).status, 'error');
  fs.writeFileSync(entry, original);
  const recovered = await runtimeManager.restart(id);
  assert.equal(recovered.status, 'running');
  assert.equal(recovered.lastError, undefined);
});

test('headless prompts include global context and only the selected workspace', async (t) => {
  const { repos, headlessAgent, capturedCalls, dir } = createRuntimeHarness(t);
  for (const key of ['global', 'alpha', 'beta']) {
    const scope = key === 'global' ? 'global' : 'workspace';
    const workspacePath = key === 'global' ? undefined : path.join(dir, key);
    repos.memories.upsert({ scope, workspacePath, content: `memory-${key}` });
    repos.skills.create({ scope, workspacePath, slug: `skill-${key}`, name: key, content: key });
  }
  await headlessAgent.run('test', { prompt: 'unbound', allowedTools: [] });
  await headlessAgent.run('test', { prompt: 'bound', workspacePath: path.join(dir, 'alpha') });
  for (const kind of ['memory', 'skill']) {
    assert.ok(capturedCalls[0].instructions.includes(`${kind}-global`));
    assert.ok(!capturedCalls[0].instructions.includes(`${kind}-alpha`));
    assert.ok(!capturedCalls[0].instructions.includes(`${kind}-beta`));
    assert.ok(capturedCalls[1].instructions.includes(`${kind}-global`));
    assert.ok(capturedCalls[1].instructions.includes(`${kind}-alpha`));
    assert.ok(!capturedCalls[1].instructions.includes(`${kind}-beta`));
  }
});

test('clearing a headless session invalidates active and queued turns without erasing new messages', async (t) => {
  for (const all of [false, true]) {
    let started!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const { headlessAgent, capturedCalls } = createRuntimeHarness(t, {
      onTurn: async () => { started(); await wait; return 'old reply'; },
    });
    const run = (prompt: string) => headlessAgent.run('sample', { sessionKey: 'room', prompt });
    if (!all) headlessAgent.appendContext('sample', 'room', 'old history');
    headlessAgent.appendContext('other', 'room', 'other plugin');
    const first = run('first');
    await ready;
    const second = run('second');
    if (all) headlessAgent.clearPluginSessions('sample');
    else headlessAgent.clearSession('sample', 'room');
    headlessAgent.appendContext('sample', 'room', 'new history');
    release();
    assert.equal((await first).aborted, true);
    assert.equal((await second).aborted, true);
    assert.equal(capturedCalls.length, 1);
    assert.deepEqual(headlessAgent.getSessionMessages('sample', 'room').map((m) => m.text), ['new history']);
    assert.deepEqual(headlessAgent.listSessions('other'), ['room']);
    assert.equal((await run('after reset')).aborted, false);
  }
});

test('HeadlessAgentService supports passive appendContext, JSON-schema extraTools, and excludes ask_question / delegate_agent', async (t) => {
  const h = createRuntimeHarness(t, {
    onTurn: (_call, prompt, idx) => `ans-${idx}:${prompt}`,
  });

  h.headlessAgent.appendContext('onebot-v11', 'qq:group:1', '群聊前情消息', { senderName: '路人甲' });
  const r1 = await h.headlessAgent.run('onebot-v11', {
    sessionKey: 'qq:group:1',
    prompt: '总结一下刚才说的',
    senderName: '小明',
    approvalPolicy: 'deny',
    extraTools: {
      ping_json: {
        description: 'JSON schema test tool',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
          additionalProperties: false,
        },
        execute: (input) => `pong:${String((input as { text?: string }).text ?? '')}`,
      },
    },
  });
  assert.equal(r1.completedSteps, 1);
  assert.equal(r1.usage?.totalTokens, 15);
  assert.equal(h.capturedCalls[0].toolNames.includes('ask_question'), false);
  assert.equal(h.capturedCalls[0].toolNames.includes('delegate_agent'), false);
  assert.equal(h.capturedCalls[0].toolNames.includes('ping_json'), true);
  assert.equal((h.capturedCalls[0].messages as Array<{ role: string }>).length, 2); // passive + triggered

  h.headlessAgent.clearSession('onebot-v11', 'qq:group:1');
  assert.deepEqual(h.headlessAgent.listSessions('onebot-v11'), []);
});
