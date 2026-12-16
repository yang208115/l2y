import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { RoomStreamEvent } from '@l2y/shared';
import { Hono } from 'hono';
import { captureChanges } from '../../adapters/process.js';
import { buildAgentPrompt } from '../../adapters/prompt-builder.js';
import { AdapterRegistry } from '../../adapters/types.js';
import { createRepositories } from '../../db/repos.js';
import { initDatabase } from '../../db/sqlite.js';
import { createRoomRoutes } from '../../routes/rooms.js';
import { ApprovalGate } from '../approvals.js';
import { ArtifactStore } from '../artifacts.js';
import { RoomEventBus } from '../events.js';
import { RoomHub } from '../hub.js';

function createFixture(t: TestContext, options: { maxHandoffs?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-handoff-guard-'));
  const workspacePath = path.join(root, 'workspace');
  const dataDir = path.join(root, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(workspacePath, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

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
    if (db.open) db.close();
  });

  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const approvals = new ApprovalGate(repos.approvals, bus);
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
  const adapters = new AdapterRegistry();
  const hub = new RoomHub(
    repos,
    bus,
    approvals,
    store,
    adapters,
    undefined,
    options.maxHandoffs ?? 10,
  );
  const app = new Hono().route('/api/rooms', createRoomRoutes(repos, bus, hub, store));

  return { root, workspacePath, db, repos, bus, store, adapters, hub, app };
}

function initTempGitRepo(dir: string, files: Record<string, string> = { 'base.txt': 'v0\n' }) {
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

test('handoff attaches server-observed workspace diff evidence both with explicit captureChanges and hub fallback', async (t) => {
  const { repos, adapters, hub, store, workspacePath } = createFixture(t);
  initTempGitRepo(workspacePath);
  const room = repos.rooms.create(
    { title: 'RealEvidenceDiff', workspacePath, participants: ['codex', 'agy'] },
    'default-personal',
  );

  let mode: 'explicit' | 'fallback' = 'explicit';
  const agySeen: Array<{
    promptText: string;
    inputArtifactTypes: string[];
    workspaceState?: string;
    treeBefore?: string;
    treeAfter?: string;
    treeComplete?: boolean;
  }> = [];

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async (ctx) => {
      fs.writeFileSync(path.join(ctx.task.workspacePath, 'base.txt'), `${mode}-edit\n`);
      if (mode === 'explicit') {
        await captureChanges(ctx);
      }
      ctx.emit({ type: 'completed', finalText: 'implemented.\n@agy please review diff' });
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async (ctx) => {
      const promptText = buildAgentPrompt(ctx.task.prompt, ctx.inputArtifacts, store, {
        currentAgent: ctx.task.agent,
        roomHistory: ctx.history,
        collaboration: ctx.collaboration,
        handoff: ctx.handoff,
      });
      agySeen.push({
        promptText,
        inputArtifactTypes: ctx.inputArtifacts.map((a) => a.type),
        workspaceState: ctx.handoff?.evidence?.workspaceState,
        treeBefore: ctx.handoff?.evidence?.treeBefore,
        treeAfter: ctx.handoff?.evidence?.treeAfter,
        treeComplete: ctx.handoff?.evidence?.treeComplete,
      });
      ctx.emit({ type: 'completed', finalText: 'reviewed' });
    },
  });

  hub.dispatchMessage(room.id, { content: '@codex step 1', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  mode = 'fallback';
  hub.dispatchMessage(room.id, { content: '@codex step 2', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  assert.equal(agySeen.length, 2);
  for (const item of agySeen) {
    assert.equal(item.workspaceState, 'changed');
    assert.ok(item.treeBefore && item.treeAfter && item.treeBefore !== item.treeAfter);
    assert.equal(item.treeComplete, true);
    assert.deepEqual(item.inputArtifactTypes, ['git_diff']);
    assert.match(item.promptText, /\[Server-observed workspace & command evidence from sourceTaskId=/);
    assert.match(item.promptText, /Workspace changes: changed \(git tree [0-9a-f]+ -> [0-9a-f]+, complete=yes\)/);
    assert.match(item.promptText, /Diff artifacts attached: git diff/);
    assert.match(item.promptText, /Evidence discipline:/);
  }
});

test('handoff exposes unchanged workspace, command error telemetry, command_log artifact, and partial snapshot warning', async (t) => {
  const { root, repos, adapters, hub, store, workspacePath } = createFixture(t);
  initTempGitRepo(workspacePath);
  const subWorkspace = path.join(workspacePath, 'packages', 'sub');
  fs.mkdirSync(subWorkspace, { recursive: true });

  const room = repos.rooms.create(
    { title: 'CommandTelemetry', workspacePath, participants: ['codex', 'agy'] },
    'default-personal',
  );

  let agyPrompt = '';
  let agySubPrompt = '';

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async (ctx) => {
      const logArtifact = store.save({
        roomId: ctx.task.roomId,
        taskId: ctx.task.id,
        producer: 'codex',
        type: 'command_log',
        title: 'pnpm test output',
        summary: 'exit code 1',
        content: 'FAIL: assertion failed',
      });
      ctx.emit({ type: 'artifact_created', artifact: logArtifact });
      ctx.emit({
        type: 'tool_start',
        toolCallId: 'cmd-1',
        toolName: 'run_command',
        input: { command: 'pnpm test' },
      });
      ctx.emit({
        type: 'tool_end',
        toolCallId: 'cmd-1',
        toolName: 'run_command',
        isError: true,
        outputSummary: 'exit code 1: FAIL src/app.test.ts',
      });
      // Upstream claims pass despite failing command and zero workspace changes.
      ctx.emit({ type: 'completed', finalText: 'All fixed and tests pass!\n@agy please approve' });
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async (ctx) => {
      const built = buildAgentPrompt(ctx.task.prompt, ctx.inputArtifacts, store, {
        currentAgent: ctx.task.agent,
        roomHistory: ctx.history,
        collaboration: ctx.collaboration,
        handoff: ctx.handoff,
      });
      if (ctx.task.workspacePath === path.resolve(subWorkspace)) {
        agySubPrompt = built;
      } else {
        agyPrompt = built;
      }
      ctx.emit({ type: 'completed', finalText: 'checked telemetry' });
    },
  });

  hub.dispatchMessage(room.id, { content: '@codex check and hand off', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  assert.match(agyPrompt, /Workspace changes: none \(git tree unchanged [0-9a-f]+, complete=yes\)/);
  assert.match(agyPrompt, /Command log artifacts attached: pnpm test output/);
  assert.match(agyPrompt, /- \[error\] run_command:/);
  assert.match(agyPrompt, /exit code 1: FAIL src\/app\.test\.ts/);
  assert.match(agyPrompt, /Evidence discipline:/);

  // Subdirectory workspace produces complete=no warning.
  const subRoom = repos.rooms.create(
    { title: 'SubDirWarn', workspacePath: subWorkspace, participants: ['codex', 'agy'] },
    'default-personal',
  );
  hub.dispatchMessage(subRoom.id, { content: '@codex sub check', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(subRoom.id), false));
  assert.match(agySubPrompt, /complete=no\) — partial snapshot; verify full workspace directly/);

  // Sensitive .env in repo root also produces complete=no warning.
  const envRepo = path.join(root, 'env-repo');
  fs.mkdirSync(envRepo, { recursive: true });
  initTempGitRepo(envRepo);
  fs.writeFileSync(path.join(envRepo, '.env'), 'SECRET=1\n');
  const envRoom = repos.rooms.create(
    { title: 'EnvWarn', workspacePath: envRepo, participants: ['codex', 'agy'] },
    'default-personal',
  );
  let agyEnvPrompt = '';
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async (ctx) => {
      agyEnvPrompt = buildAgentPrompt(ctx.task.prompt, ctx.inputArtifacts, store, {
        currentAgent: ctx.task.agent,
        roomHistory: ctx.history,
        collaboration: ctx.collaboration,
        handoff: ctx.handoff,
      });
      ctx.emit({ type: 'completed', finalText: 'env checked' });
    },
  });
  hub.dispatchMessage(envRoom.id, { content: '@codex env check', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(envRoom.id), false));
  assert.match(agyEnvPrompt, /complete=no\) — partial snapshot; verify full workspace directly/);
});

test('legitimate plan -> critique -> implement (edit) -> review and 3-agent summary chains are NOT falsely braked', async (t) => {
  const { repos, adapters, hub, workspacePath } = createFixture(t, { maxHandoffs: 10 });
  initTempGitRepo(workspacePath);
  const room = repos.rooms.create(
    { title: 'LegitChain', workspacePath, participants: ['personal', 'codex', 'agy'] },
    'default-personal',
  );

  let step = 0;
  const visited: string[] = [];

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async (ctx) => {
      step++;
      visited.push(`codex#${step}`);
      if (step === 1) {
        // Plan (no workspace edit)
        ctx.emit({ type: 'completed', finalText: 'Proposed plan.\n@agy please critique plan' });
        return;
      }
      // Implement (edits file -> resets streak & edges)
      fs.writeFileSync(path.join(ctx.task.workspacePath, 'base.txt'), 'implemented\n');
      await captureChanges(ctx);
      ctx.emit({ type: 'completed', finalText: 'Implemented.\n@agy please review implementation' });
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async (ctx) => {
      step++;
      visited.push(`agy#${step}`);
      if (step === 2) {
        // Critique (no edit) -> back to Codex
        ctx.emit({ type: 'completed', finalText: 'Critique: handle edge case.\n@codex please implement' });
        return;
      }
      ctx.emit({ type: 'completed', finalText: 'Review passed!' });
    },
  });

  hub.dispatchMessage(room.id, { content: '@codex propose plan', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  assert.deepEqual(visited, ['codex#1', 'agy#2', 'codex#3', 'agy#4']);
  assert.deepEqual(repos.tasks.pausedHandoffs(room.id), []);

  // Also test 3-agent wrap-up without edits: personal -> codex -> agy -> personal
  const wrapRoom = repos.rooms.create(
    { title: 'WrapUp3', workspacePath, participants: ['personal', 'codex', 'agy'] },
    'default-personal',
  );
  const wrapOrder: string[] = [];
  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async (ctx) => {
      wrapOrder.push(`personal:${ctx.handoff ? 'handoff' : 'start'}`);
      if (!ctx.handoff) {
        ctx.emit({ type: 'completed', finalText: 'analyze\n@codex inspect' });
      } else {
        ctx.emit({ type: 'completed', finalText: 'final report to user' });
      }
    },
  });
  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      wrapOrder.push('codex');
      emit({ type: 'completed', finalText: 'inspected\n@agy second opinion' });
    },
  });
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      wrapOrder.push('agy');
      emit({ type: 'completed', finalText: 'confirmed\n@personal summarize' });
    },
  });

  hub.dispatchMessage(wrapRoom.id, { content: 'start 3-agent review', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(wrapRoom.id), false));
  assert.deepEqual(wrapOrder, ['personal:start', 'codex', 'agy', 'personal:handoff']);
  assert.deepEqual(repos.tasks.pausedHandoffs(wrapRoom.id), []);
});

test('runaway no-change ping-pong and streak limit brake auto-handoffs, emit SSE handoffs_updated, and support Resume & Discard', async (t) => {
  const { repos, adapters, hub, bus, app, workspacePath } = createFixture(t, { maxHandoffs: 10 });
  initTempGitRepo(workspacePath);
  const room = repos.rooms.create(
    { title: 'PingPongBrake', workspacePath, participants: ['personal', 'codex', 'agy'] },
    'default-personal',
  );

  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  const runs: string[] = [];
  let codexAfterResumeShouldStop = false;

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      runs.push('codex');
      if (codexAfterResumeShouldStop) {
        emit({ type: 'completed', finalText: 'codex final after user resume' });
      } else {
        emit({ type: 'completed', finalText: 'ping\n@agy your turn' });
      }
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async (ctx) => {
      runs.push(`agy:${ctx.handoff?.handoff.resumedByUser ? 'resumed' : 'auto'}`);
      emitDone(ctx.emit, 'pong\n@codex your turn');
    },
  });

  // 1. codex -> agy -> codex -> (tries @agy -> BRAKE on repeated edge!)
  hub.dispatchMessage(room.id, { content: '@codex loop', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  assert.deepEqual(runs, ['codex', 'agy:auto', 'codex']);
  const pausedRes = await app.request(`/api/rooms/${room.id}/handoffs`);
  assert.equal(pausedRes.status, 200);
  const pausedBody = (await pausedRes.json()) as { paused: Array<{ handoff: { sourceTaskId: string }; reason: string }> };
  assert.equal(pausedBody.paused.length, 1);
  assert.equal(pausedBody.paused[0].reason, 'stagnation');

  const handoffEvents = events.filter(
    (e): e is Extract<RoomStreamEvent, { type: 'handoffs_updated' }> => e.type === 'handoffs_updated',
  );
  assert.equal(handoffEvents.length, 1);
  assert.equal(handoffEvents[0].paused[0].reason, 'stagnation');
  assert.ok(
    repos.messages
      .listByRoom(room.id)
      .some((m) => m.senderType === 'system' && m.content.includes('已自动刹车')),
  );

  // 2. Resume via REST resets streak so agy -> @codex executes once before stopping
  codexAfterResumeShouldStop = true;
  const sourceTaskId = pausedBody.paused[0].handoff.sourceTaskId;
  const resumeRes = await app.request(`/api/rooms/${room.id}/handoffs/${sourceTaskId}/resume`, {
    method: 'POST',
  });
  assert.equal(resumeRes.status, 201);
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  assert.deepEqual(runs, ['codex', 'agy:auto', 'codex', 'agy:resumed', 'codex']);
  assert.deepEqual(repos.tasks.pausedHandoffs(room.id), []);
  const resumedTask = repos.tasks.listByRoom(room.id).find((tk) => tk.agent === 'agy' && tk.handoff?.resumedByUser);
  assert.ok(resumedTask);

  const clearedEvent = events
    .filter((e): e is Extract<RoomStreamEvent, { type: 'handoffs_updated' }> => e.type === 'handoffs_updated')
    .at(-1);
  assert.deepEqual(clearedEvent?.paused, []);

  // 3. Streak >= 4 without repeated edge (personal -> codex -> agy -> personal -> @agy -> BRAKE)
  const streakRoom = repos.rooms.create(
    { title: 'StreakBrake', workspacePath, participants: ['personal', 'codex', 'agy'] },
    'default-personal',
  );
  const streakEvents: RoomStreamEvent[] = [];
  bus.subscribe(streakRoom.id, (e) => streakEvents.push(e));
  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async ({ handoff, emit }) => {
      if (!handoff) emit({ type: 'completed', finalText: 'p1\n@codex go' });
      else emit({ type: 'completed', finalText: 'p2\n@agy new edge' });
    },
  });
  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'completed', finalText: 'c\n@agy go' });
    },
  });
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'completed', finalText: 'a\n@personal go' });
    },
  });

  hub.dispatchMessage(streakRoom.id, { content: 'start streak', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(streakRoom.id), false));

  const streakPaused = repos.tasks.pausedHandoffs(streakRoom.id);
  assert.equal(streakPaused.length, 1);
  assert.equal(streakPaused[0].reason, 'stagnation');
  assert.equal(streakPaused[0].handoff.targetAgent, 'agy');

  // Discard via DELETE emits cleared handoffs_updated
  const delRes = await app.request(
    `/api/rooms/${streakRoom.id}/handoffs/${streakPaused[0].handoff.sourceTaskId}`,
    { method: 'DELETE' },
  );
  assert.equal(delRes.status, 200);
  assert.deepEqual(repos.tasks.pausedHandoffs(streakRoom.id), []);
  const streakCleared = streakEvents
    .filter((e): e is Extract<RoomStreamEvent, { type: 'handoffs_updated' }> => e.type === 'handoffs_updated')
    .at(-1);
  assert.deepEqual(streakCleared?.paused, []);
});

test('user queue preemption takes precedence over stagnation brake without emitting stagnation notice', async (t) => {
  const { repos, adapters, hub, app, workspacePath } = createFixture(t, { maxHandoffs: 10 });
  initTempGitRepo(workspacePath);
  const room = repos.rooms.create(
    { title: 'PreemptBeforeBrake', workspacePath, participants: ['codex', 'agy'] },
    'default-personal',
  );

  let releaseHop3!: () => void;
  let hop3Ready!: () => void;
  const hop3Started = new Promise<void>((r) => { hop3Ready = r; });
  let codexTurns = 0;

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => { releaseHop3?.(); },
    run: async ({ task, emit }) => {
      codexTurns++;
      if (task.prompt === 'user-override') {
        emit({ type: 'completed', finalText: 'user override handled' });
        return;
      }
      if (codexTurns === 2) {
        hop3Ready();
        await new Promise<void>((r) => { releaseHop3 = r; });
      }
      emit({ type: 'completed', finalText: 'ping\n@agy next' });
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'completed', finalText: 'pong\n@codex back' });
    },
  });

  hub.dispatchMessage(room.id, { content: '@codex go', inputArtifactIds: [] });
  await hop3Started;

  const qRes = await app.request(`/api/rooms/${room.id}/queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'user-override', targetAgent: 'codex', inputArtifactIds: [] }),
  });
  assert.equal(qRes.status, 201);

  releaseHop3();
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  const paused = repos.tasks.pausedHandoffs(room.id);
  assert.equal(paused.length, 1);
  assert.equal(paused[0].reason, 'queue');
  assert.equal(
    repos.messages
      .listByRoom(room.id)
      .some((m) => m.senderType === 'system' && m.content.includes('已自动刹车')),
    false,
  );
  assert.ok(
    repos.messages
      .listByRoom(room.id)
      .some((m) => m.senderType === 'codex' && m.content === 'user override handled'),
  );
});

function emitDone(emit: (e: { type: 'completed'; finalText: string }) => void, text: string) {
  emit({ type: 'completed', finalText: text });
}
