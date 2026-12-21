import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Persona, Skill } from '@l2y/shared';
import { MockLanguageModelV4 } from 'ai/test';
import { PersonalAgentAdapter } from '../adapters/personal.js';
import { fixture } from '../adapters/test-support.js';
import { AdapterRegistry } from '../adapters/types.js';
import { ApprovalGate } from '../core/approvals.js';
import { ArtifactStore } from '../core/artifacts.js';
import { RoomEventBus } from '../core/events.js';
import { RoomHub } from '../core/hub.js';
import { createHarness, createReviewPlugin } from './plugins.test-helpers.js';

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
