import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AgentHandoff, RoomStreamEvent } from '@l2y/shared';
import { MockLanguageModelV4 } from 'ai/test';
import Database from 'better-sqlite3';
import { PersonalAgentAdapter } from '../adapters/personal.js';
import {
  buildAgentPrompt,
  MAX_HANDOFF_UPSTREAM_CHARS,
  MAX_HISTORY_MESSAGE_CHARS,
  MAX_HISTORY_TOTAL_CHARS,
  parseHandoffDirective,
} from '../adapters/prompt-builder.js';
import { AdapterRegistry } from '../adapters/types.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { ApprovalGate } from './approvals.js';
import { ArtifactStore } from './artifacts.js';
import { RoomEventBus } from './events.js';
import { RoomHub } from './hub.js';

function createCollabFixture(t: TestContext, maxHandoffs = 3) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-collab-test-'));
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
  const gate = new ApprovalGate(repos.approvals, bus);
  const store = new ArtifactStore(
    { dataDir, artifactsDir, dbPath: ':memory:', host: '127.0.0.1', port: 4321, defaultModel: 'test', defaultProvider: 'openai' },
    repos.artifacts,
    bus,
  );
  const adapters = new AdapterRegistry();
  const hub = new RoomHub(repos, bus, gate, store, adapters, undefined, maxHandoffs);

  return { root, workspacePath, dataDir, artifactsDir, db, repos, bus, gate, store, adapters, hub };
}

test('parseHandoffDirective rejects code blocks, indents, blockquotes, lists, and package/tool tokens', () => {
  assert.equal(parseHandoffDirective('```ts\n@agy run this\n```'), undefined);
  assert.equal(parseHandoffDirective('~~~\n@codex run this\n~~~'), undefined);
  assert.equal(parseHandoffDirective('```ts\n@personal unclosed fence'), undefined);
  assert.equal(parseHandoffDirective('@agy earlier line\n```\n@codex inside trailing fence\n```'), undefined);
  assert.equal(parseHandoffDirective('    @agy indented code block'), undefined);
  assert.equal(parseHandoffDirective('\t@codex tabbed code block'), undefined);
  assert.equal(parseHandoffDirective('> @agy quoted directive'), undefined);
  assert.equal(parseHandoffDirective('- @agy bullet list item'), undefined);
  assert.equal(parseHandoffDirective('1. @codex numbered list item'), undefined);
  assert.equal(parseHandoffDirective('Please inspect @agy/sdk and @codex-cli'), undefined);
  assert.equal(parseHandoffDirective('@agy/pkg do work'), undefined);
  assert.equal(parseHandoffDirective('@codex-cli run check'), undefined);
  assert.equal(parseHandoffDirective('You can ask @personal later'), undefined);

  assert.deepEqual(parseHandoffDirective('Summary ready.\n\n@codex implement tests'), {
    targetAgent: 'codex',
    prompt: 'implement tests',
  });
  assert.deepEqual(parseHandoffDirective('Done.\n@personal: summarize changes'), {
    targetAgent: 'personal',
    prompt: 'summarize changes',
  });
});

test('direct upstream handoff > 2000 chars is preserved intact and structured AgentHandoff is persisted without duplicate history', async (t) => {
  const { repos, adapters, hub, store, workspacePath } = createCollabFixture(t);
  const room = repos.rooms.create(
    { title: 'LongHandoff', workspacePath, participants: ['codex', 'agy'] },
    'default-personal',
  );

  const marker = 'LONG_UPSTREAM_TAIL_MARKER_5000';
  const longBody = `${'A'.repeat(4900)}\n${marker}`;
  assert.ok(longBody.length > 2000 && longBody.length < MAX_HANDOFF_UPSTREAM_CHARS);

  let agyBuiltPrompt = '';
  let agyHistoryIds: string[] = [];
  let agyHandoff: AgentHandoff | undefined;

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'completed', finalText: `${longBody}\n\n@agy please review` });
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async (ctx) => {
      agyHandoff = ctx.handoff?.handoff;
      agyHistoryIds = ctx.history.map((m) => m.id);
      agyBuiltPrompt = buildAgentPrompt(ctx.task.prompt, ctx.inputArtifacts, store, {
        currentAgent: ctx.task.agent,
        roomHistory: ctx.history,
        collaboration: ctx.collaboration,
        handoff: ctx.handoff,
      });
      emitDone(ctx.emit, 'reviewed');
    },
  });

  const { task: sourceTask } = hub.dispatchMessage(room.id, { content: '@codex analyze', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  assert.ok(agyHandoff);
  assert.equal(agyHandoff.sourceTaskId, sourceTask.id);
  assert.equal(agyHandoff.sourceAgent, 'codex');
  assert.equal(agyHandoff.targetAgent, 'agy');
  assert.equal(agyHandoff.instruction, 'please review');
  assert.equal(agyHandoff.depth, 1);
  assert.ok(!agyHistoryIds.includes(agyHandoff.sourceMessageId));

  // Verify persisted on Task in DB.
  const tasks = repos.tasks.listByRoom(room.id);
  const downstreamTask = tasks.find((tk) => tk.id !== sourceTask.id)!;
  assert.deepEqual(downstreamTask.handoff, agyHandoff);

  // Full > 2000-char upstream reply reaches downstream without 2000-char truncation and without duplicate injection.
  assert.match(agyBuiltPrompt, new RegExp(marker));
  assert.equal(agyBuiltPrompt.split(marker).length - 1, 1);
});

test('extremely long upstream handoff > 16000 chars truncates safely and writes readable full-content artifact reference', async (t) => {
  const { repos, adapters, hub, store, workspacePath } = createCollabFixture(t);
  const room = repos.rooms.create(
    { title: 'HugeHandoff', workspacePath, participants: ['agy', 'codex'] },
    'default-personal',
  );

  const hugeTail = 'HUGE_TAIL_BEYOND_16000_CHARS';
  const hugeBody = `${'B'.repeat(MAX_HANDOFF_UPSTREAM_CHARS + 5000)}\n${hugeTail}`;
  let codexPrompt = '';
  let overflowFile = '';

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'completed', finalText: `${hugeBody}\n@codex inspect huge output` });
    },
  });

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async (ctx) => {
      overflowFile = ctx.handoff?.overflowRef?.filePath ?? '';
      codexPrompt = buildAgentPrompt(ctx.task.prompt, ctx.inputArtifacts, store, {
        currentAgent: ctx.task.agent,
        roomHistory: ctx.history,
        collaboration: ctx.collaboration,
        handoff: ctx.handoff,
      });
      ctx.emit({ type: 'completed', finalText: 'ok' });
    },
  });

  hub.dispatchMessage(room.id, { content: '@agy generate huge report', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  assert.doesNotMatch(codexPrompt, new RegExp(hugeTail));
  assert.match(codexPrompt, /Full upstream reply truncated: read complete/);
  assert.ok(overflowFile && fs.existsSync(overflowFile));
  assert.match(codexPrompt, new RegExp(overflowFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const fullContentOnDisk = fs.readFileSync(overflowFile, 'utf8');
  assert.match(fullContentOnDisk, new RegExp(hugeTail));
});

test('Personal adapter distinguishes user, personal, codex, agy identities, forwards collaboration, and participates in bidirectional handoffs', async (t) => {
  const { repos, adapters, hub, workspacePath } = createCollabFixture(t, 4);
  const room = repos.rooms.create(
    { title: 'PersonalCollab', workspacePath, participants: ['personal', 'codex', 'agy'] },
    'default-personal',
  );

  // Seed prior turns from personal, codex, agy, and user.
  repos.messages.create({
    roomId: room.id,
    senderType: 'user',
    senderName: '主人',
    targetAgent: 'personal',
    content: '之前的提问',
    artifactIds: [],
    createdAt: 10,
  });
  repos.messages.create({
    roomId: room.id,
    senderType: 'personal',
    senderName: '嘻阳',
    content: '嘻阳之前的回答',
    artifactIds: [],
    createdAt: 20,
  });
  repos.messages.create({
    roomId: room.id,
    senderType: 'agy',
    senderName: 'agy',
    content: 'AGY 之前的方案',
    artifactIds: [],
    createdAt: 30,
  });

  const capturedPersonalCalls: Array<{
    instructions?: unknown;
    messages: Array<{ role: string; content: unknown }>;
  }> = [];

  adapters.register(new PersonalAgentAdapter({
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => {
      capturedPersonalCalls.push({
        instructions: opts.instructions,
        messages: opts.messages as Array<{ role: string; content: unknown }>,
      });
      const callIdx = capturedPersonalCalls.length;
      const reply = callIdx === 1
        ? '收到，交给 Codex 写实现。\n\n@codex 请实现功能'
        : '全流程已汇总完成喵！';
      return {
        fullStream: (async function* () {
          yield { type: 'text-delta', id: `p-${callIdx}`, text: reply };
        })(),
      };
    },
  }));

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'completed', finalText: 'Codex 已写好代码。\n\n@agy 请审查代码' });
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'completed', finalText: 'AGY 审查通过。\n\n@personal 请向主人汇报' });
    },
  });

  // Personal -> Codex -> Agy -> Personal
  hub.dispatchMessage(room.id, { content: '帮我协调完成任务', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  assert.equal(capturedPersonalCalls.length, 2);

  // First Personal call checks speaker identities, collaboration prompt, no system promotion, and no duplicate user prompt.
  const firstCall = capturedPersonalCalls[0];
  assert.ok(!firstCall.messages.some((m) => m.role === 'system'));
  const rolesAndContents = firstCall.messages.map((m) => ({ role: m.role, text: String(m.content) }));
  assert.equal(rolesAndContents[0].role, 'user');
  assert.match(rolesAndContents[0].text, /主人 \(user\) -> personal/);
  assert.equal(rolesAndContents[1].role, 'assistant');
  assert.equal(rolesAndContents[1].text, '嘻阳之前的回答');
  // Other agent (agy) must NOT be disguised as Personal's own assistant turn.
  assert.equal(rolesAndContents[2].role, 'user');
  assert.match(rolesAndContents[2].text, /Room history \| agy/);
  assert.match(rolesAndContents[2].text, /AGY 之前的方案/);

  const currentPromptText = rolesAndContents[3].text;
  assert.match(currentPromptText, /Enabled peers in this room: @codex, @agy/);
  assert.match(currentPromptText, /Remaining auto-handoffs: 4/);
  assert.match(currentPromptText, /\[Current task instruction\]\n帮我协调完成任务/);
  assert.equal(currentPromptText.split('帮我协调完成任务').length - 1, 1);

  // Second Personal call (codex/agy -> personal) checks direct handoff context & remaining hops = 1.
  const secondCallPrompt = String(capturedPersonalCalls[1].messages.at(-1)?.content);
  assert.match(secondCallPrompt, /Handoff context from agy/);
  assert.match(secondCallPrompt, /AGY 审查通过/);
  assert.match(secondCallPrompt, /Remaining auto-handoffs: 1/);
  // Direct upstream AGY message must not be duplicated in room history.
  const priorHistoryTexts = capturedPersonalCalls[1].messages.slice(0, -1).map((m) => String(m.content));
  assert.equal(priorHistoryTexts.some((txt) => txt.includes('AGY 审查通过')), false);
});

test('handoff failures (disabled agent, depth limit, invalid workspace) emit user-visible feedback, concurrent workspace handoffs succeed, and duplicate dispatch is prevented', async (t) => {
  const { repos, adapters, hub, workspacePath, bus } = createCollabFixture(t, 1);

  // 1. Disabled peer feedback + parent task stays completed
  const disabledRoom = repos.rooms.create(
    { title: 'DisabledPeer', workspacePath, participants: ['codex'] },
    'default-personal',
  );
  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'completed', finalText: 'finished step\n@agy take over' });
    },
  });
  const { task: disabledParent } = hub.dispatchMessage(disabledRoom.id, { content: '@codex go', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(disabledRoom.id), false));
  assert.equal(repos.tasks.getById(disabledParent.id)?.status, 'completed');
  const disabledMsgs = repos.messages.listByRoom(disabledRoom.id);
  assert.ok(disabledMsgs.some((m) => m.senderType === 'system' && m.content.includes('not enabled')));

  // 2. Depth limit reached feedback
  const depthRoom = repos.rooms.create(
    { title: 'DepthLimit', workspacePath, participants: ['codex', 'agy'] },
    'default-personal',
  );
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'completed', finalText: 'hop 1 done\n@codex loop again' });
    },
  });
  hub.dispatchMessage(depthRoom.id, { content: '@codex start', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(depthRoom.id), false));
  const depthMsgs = repos.messages.listByRoom(depthRoom.id);
  assert.ok(depthMsgs.some((m) => m.senderType === 'system' && m.content.includes('maxHandoffs limit')));

  // 3. Concurrent handoff dispatch on the same workspace succeeds while another room runs, and invalid workspace emits user-visible feedback
  const room1 = repos.rooms.create(
    { title: 'PersonalToAgy', workspacePath, participants: ['personal', 'agy'] },
    'default-personal',
  );
  const room2 = repos.rooms.create(
    { title: 'WorkspaceHolder', workspacePath, participants: ['agy'] },
    'default-personal',
  );
  let releaseHolder!: () => void;
  let holderStarted!: () => void;
  const holderReady = new Promise<void>((r) => { holderStarted = r; });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ task, emit, signal }) => {
      if (task.roomId === room2.id) {
        holderStarted();
        await new Promise<void>((resolve) => {
          releaseHolder = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }
      if (!signal.aborted) emit({ type: 'completed', finalText: 'agy done' });
    },
  });
  adapters.register(new PersonalAgentAdapter({
    resolveModel: () => new MockLanguageModelV4(),
    streamText: () => ({
      fullStream: (async function* () {
        yield { type: 'text-delta', id: 'p', text: '分析完成' };
      })(),
    }),
  }));

  const eventsRoom1: RoomStreamEvent[] = [];
  bus.subscribe(room1.id, (e) => eventsRoom1.push(e));

  // Complete an upstream Personal task in room1.
  const { task: personalTask } = hub.dispatchMessage(room1.id, { content: '先分析一下', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room1.id), false));
  assert.equal(repos.tasks.getById(personalTask.id)?.status, 'completed');
  const upstreamMsg = repos.messages.listByRoom(room1.id).at(-1)!;

  // Hold workspace active via room2, then dispatch handoff in room1 on the same workspace -> must succeed concurrently.
  const { task: holderTask } = hub.dispatchMessage(room2.id, { content: '@agy hold workspace', inputArtifactIds: [] });
  await holderReady;

  const concurrentTask = hub.dispatchHandoffTask(room1.id, {
    sourceTaskId: personalTask.id,
    sourceMessageId: upstreamMsg.id,
    sourceAgent: 'personal',
    targetAgent: 'agy',
    instruction: '请改代码',
    contextMessageIds: [upstreamMsg.id],
    artifactIds: [],
    depth: 1,
  });
  assert.ok(concurrentTask);
  assert.equal(hub.isRoomBusy(room2.id), true);
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room1.id), false));
  assert.equal(repos.tasks.getById(concurrentTask.id)?.status, 'completed');
  assert.equal(hub.isRoomBusy(room2.id), true);

  // Release holder
  releaseHolder();
  await hub.cancelTask(holderTask.id);
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room2.id), false));

  // Invalid/deleted workspace during handoff emits user-visible feedback & keeps upstream completed.
  const removableDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-handoff-bad-ws-'));
  t.after(() => fs.rmSync(removableDir, { recursive: true, force: true }));
  const brokenRoom = repos.rooms.create(
    { title: 'BrokenWorkspace', workspacePath: removableDir, participants: ['personal', 'agy'] },
    'default-personal',
  );
  const { task: brokenUpstream } = hub.dispatchMessage(brokenRoom.id, { content: '分析目录', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(brokenRoom.id), false));
  assert.equal(repos.tasks.getById(brokenUpstream.id)?.status, 'completed');
  const brokenUpstreamMsg = repos.messages.listByRoom(brokenRoom.id).at(-1)!;
  fs.rmSync(removableDir, { recursive: true, force: true });

  const failedHandoffTask = hub.dispatchHandoffTask(brokenRoom.id, {
    sourceTaskId: brokenUpstream.id,
    sourceMessageId: brokenUpstreamMsg.id,
    sourceAgent: 'personal',
    targetAgent: 'agy',
    instruction: '请改代码',
    contextMessageIds: [brokenUpstreamMsg.id],
    artifactIds: [],
    depth: 1,
  });
  assert.equal(failedHandoffTask, undefined);
  assert.equal(repos.tasks.getById(brokenUpstream.id)?.status, 'completed');
  assert.ok(
    repos.messages.listByRoom(brokenRoom.id).some(
      (m) => m.senderType === 'system' && m.content.includes('Handoff failed (personal -> @agy)'),
    ),
  );

  // 4. Duplicate handoff dispatch for the same sourceTaskId + sourceMessageId is ignored
  const cleanRoom = repos.rooms.create(
    { title: 'Dedupe', workspacePath, participants: ['codex', 'agy'] },
    'default-personal',
  );
  const srcMsg = repos.messages.create({
    roomId: cleanRoom.id,
    senderType: 'codex',
    senderName: 'codex',
    content: 'done\n@agy next',
    artifactIds: [],
  });
  const handoffPayload: AgentHandoff = {
    sourceTaskId: 'src-task-dedupe',
    sourceMessageId: srcMsg.id,
    sourceAgent: 'codex',
    targetAgent: 'agy',
    instruction: 'next',
    contextMessageIds: [srcMsg.id],
    artifactIds: [],
    depth: 1,
  };
  const firstDispatched = hub.dispatchHandoffTask(cleanRoom.id, handoffPayload);
  assert.ok(firstDispatched);
  await t.waitFor(() => assert.equal(hub.isRoomBusy(cleanRoom.id), false));
  const secondDispatched = hub.dispatchHandoffTask(cleanRoom.id, handoffPayload);
  assert.equal(secondDispatched, undefined);
  assert.equal(repos.tasks.listByRoom(cleanRoom.id).length, 1);
});

test('cross-room artifacts and cross-room handoff references are rejected', async (t) => {
  const { repos, adapters, hub, store, workspacePath } = createCollabFixture(t);
  const roomA = repos.rooms.create(
    { title: 'RoomA', workspacePath, participants: ['personal', 'agy'] },
    'default-personal',
  );
  const roomB = repos.rooms.create(
    { title: 'RoomB', workspacePath, participants: ['personal', 'agy'] },
    'default-personal',
  );

  const foreignMsg = repos.messages.create({
    roomId: roomA.id,
    senderType: 'agy',
    senderName: 'agy',
    content: 'SECRET_ROOM_A_MESSAGE',
    artifactIds: [],
  });
  const foreignArtifact = store.save({
    roomId: roomA.id,
    taskId: 't-foreign',
    producer: 'agy',
    type: 'markdown_report',
    title: 'secret',
    summary: 'secret summary',
    content: 'SECRET_ROOM_A_ARTIFACT',
  });

  let receivedArtifactIds: string[] = [];
  adapters.register(new PersonalAgentAdapter({
    resolveModel: () => new MockLanguageModelV4(),
    streamText: () => ({
      fullStream: (async function* () {
        yield { type: 'text-delta', id: 'p', text: 'ok' };
      })(),
    }),
  }));
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ inputArtifacts, emit }) => {
      receivedArtifactIds = inputArtifacts.map((a) => a.id);
      emit({ type: 'completed', finalText: 'done' });
    },
  });

  // 1. Direct message with foreign inputArtifactIds strips foreign artifacts.
  hub.dispatchMessage(roomB.id, {
    content: '@agy check',
    inputArtifactIds: [foreignArtifact.id],
  });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(roomB.id), false));
  assert.deepEqual(receivedArtifactIds, []);

  // 2. Cross-room handoff referencing RoomA message/artifact in RoomB is rejected with system notice.
  const rejectedMsg = hub.dispatchHandoffTask(roomB.id, {
    sourceTaskId: 't-foreign',
    sourceMessageId: foreignMsg.id,
    sourceAgent: 'agy',
    targetAgent: 'personal',
    instruction: 'leak it',
    contextMessageIds: [foreignMsg.id],
    artifactIds: [],
    depth: 1,
  });
  assert.equal(rejectedMsg, undefined);

  const localMsg = repos.messages.create({
    roomId: roomB.id,
    senderType: 'agy',
    senderName: 'agy',
    content: 'local message',
    artifactIds: [],
  });
  const rejectedArt = hub.dispatchHandoffTask(roomB.id, {
    sourceTaskId: 't-local',
    sourceMessageId: localMsg.id,
    sourceAgent: 'agy',
    targetAgent: 'personal',
    instruction: 'leak artifact',
    contextMessageIds: [localMsg.id],
    artifactIds: [foreignArtifact.id],
    depth: 1,
  });
  assert.equal(rejectedArt, undefined);

  const roomBMessages = repos.messages.listByRoom(roomB.id);
  assert.ok(roomBMessages.some((m) => m.senderType === 'system' && m.content.includes('cross-room')));
  assert.equal(roomBMessages.some((m) => m.content.includes('SECRET_ROOM_A_MESSAGE')), false);
});

test('tasks table migration adds handoff_json without data loss on legacy DBs', (t) => {
  const { root } = createCollabFixture(t);
  const legacyPath = path.join(root, 'legacy-tasks.db');
  const legacy = new Database(legacyPath);
  legacy.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      prompt TEXT NOT NULL,
      input_artifact_ids_json TEXT NOT NULL,
      external_session_id TEXT,
      status TEXT NOT NULL,
      round INTEGER NOT NULL,
      summary TEXT,
      error TEXT,
      output_artifact_ids_json TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    INSERT INTO tasks VALUES ('t-old','r1','codex','','old prompt','[]','ext-1','completed',1,'sum',NULL,'[]',1,2);
  `);
  legacy.close();

  const migrated = initDatabase({
    dataDir: root,
    artifactsDir: path.join(root, 'artifacts'),
    dbPath: legacyPath,
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test',
    defaultProvider: 'openai',
  });
  t.after(() => migrated.close());
  const migratedRepos = createRepositories(migrated);
  const oldTask = migratedRepos.tasks.getById('t-old');
  assert.equal(oldTask?.externalSessionId, 'ext-1');
  assert.equal(oldTask?.handoff, undefined);
});

test('manual @agy relay preserves ~6500-char Codex reply intact without 2000-char truncation', async (t) => {
  const { repos, adapters, hub, store, workspacePath } = createCollabFixture(t);
  const room = repos.rooms.create(
    { title: 'ManualRelay', workspacePath, participants: ['agy', 'codex'] },
    'default-personal',
  );

  const tailMarker = 'CODEX_REVIEW_ITEM_6_TAIL_MARKER';
  const codexReview = `${'R'.repeat(6450)}\n${tailMarker}`;
  let agyRunCount = 0;
  let relayedPrompt = '';

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async (ctx) => {
      agyRunCount += 1;
      if (agyRunCount === 1) {
        ctx.emit({ type: 'session_bound', externalSessionId: 'agy-sess-manual' });
        emitDone(ctx.emit, 'initial proposal');
        return;
      }
      relayedPrompt = buildAgentPrompt(ctx.task.prompt, ctx.inputArtifacts, store, {
        currentAgent: ctx.task.agent,
        roomHistory: ctx.history,
        historyOverflowRefs: ctx.historyOverflowRefs,
        collaboration: ctx.collaboration,
        handoff: ctx.handoff,
      });
      emitDone(ctx.emit, 'addressed all 6 items');
    },
  });

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emitDone(emit, codexReview);
    },
  });

  hub.dispatchMessage(room.id, { content: '@agy propose design', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  hub.dispatchMessage(room.id, { content: '@codex review design', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  hub.dispatchMessage(room.id, { content: '@agy', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  assert.equal(agyRunCount, 2);
  assert.match(relayedPrompt, new RegExp(tailMarker));
  assert.doesNotMatch(relayedPrompt, /Message truncated from/);
});

test('room history messages exceeding MAX_HISTORY_MESSAGE_CHARS attach a deduplicated overflow artifact across turns', async (t) => {
  const { repos, adapters, hub, store, workspacePath } = createCollabFixture(t);
  const room = repos.rooms.create(
    { title: 'HistoryOverflow', workspacePath, participants: ['agy', 'codex'] },
    'default-personal',
  );

  const tailMarker = 'HISTORY_OVERFLOW_TAIL_BEYOND_16000';
  const hugeReply = `${'H'.repeat(MAX_HISTORY_MESSAGE_CHARS + 3000)}\n${tailMarker}`;
  const agyPrompts: string[] = [];
  const overflowPaths: string[] = [];

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emitDone(emit, hugeReply);
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async (ctx) => {
      const ref = ctx.historyOverflowRefs ? [...ctx.historyOverflowRefs.values()][0] : undefined;
      if (ref) overflowPaths.push(ref.filePath);
      agyPrompts.push(
        buildAgentPrompt(ctx.task.prompt, ctx.inputArtifacts, store, {
          currentAgent: ctx.task.agent,
          roomHistory: ctx.history,
          historyOverflowRefs: ctx.historyOverflowRefs,
          collaboration: ctx.collaboration,
          handoff: ctx.handoff,
        }),
      );
      emitDone(ctx.emit, 'ok');
    },
  });

  hub.dispatchMessage(room.id, { content: '@codex emit huge reply', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  hub.dispatchMessage(room.id, { content: '@agy first read', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  // Second manual turn without an external session still includes the same overflowing message via history.
  const codexMsg = repos.messages.listByRoom(room.id).find((m) => m.senderType === 'codex')!;
  hub.dispatchMessage(room.id, { content: '@agy second read', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  // Both turns had the huge Codex reply in room history and reused the single overflow artifact.
  assert.match(agyPrompts[0], /Message truncated from \d+ to \d+ chars: read complete content from artifact/);
  assert.doesNotMatch(agyPrompts[0], new RegExp(tailMarker));
  assert.match(agyPrompts[1], /Message truncated from \d+ to \d+ chars: read complete content from artifact/);
  assert.ok(overflowPaths[0] && fs.existsSync(overflowPaths[0]));
  assert.equal(overflowPaths[1], overflowPaths[0]);
  assert.match(agyPrompts[0], new RegExp(overflowPaths[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(fs.readFileSync(overflowPaths[0], 'utf8'), new RegExp(tailMarker));

  const overflowArtifacts = repos.artifacts
    .listByRoom(room.id)
    .filter((a) => a.type === 'markdown_report' && a.summary.includes(`messageId=${codexMsg.id}`));
  assert.equal(overflowArtifacts.length, 1);
});

test('buildAgentPrompt reports omitted older messages when room history exceeds MAX_HISTORY_TOTAL_CHARS', (t) => {
  const { repos, store, workspacePath } = createCollabFixture(t);
  const room = repos.rooms.create(
    { title: 'HistoryBudget', workspacePath, participants: ['agy', 'codex'] },
    'default-personal',
  );

  const chunkLen = Math.floor(MAX_HISTORY_TOTAL_CHARS / 2) + 100;
  const m1 = repos.messages.create({
    roomId: room.id,
    senderType: 'codex',
    senderName: 'codex',
    content: `OLD_MSG_${'1'.repeat(chunkLen)}`,
    artifactIds: [],
    createdAt: 10,
  });
  const m2 = repos.messages.create({
    roomId: room.id,
    senderType: 'agy',
    senderName: 'agy',
    content: `MID_MSG_${'2'.repeat(chunkLen)}`,
    artifactIds: [],
    createdAt: 20,
  });
  const m3 = repos.messages.create({
    roomId: room.id,
    senderType: 'user',
    senderName: '主人',
    content: 'LATEST_SHORT_MSG',
    artifactIds: [],
    createdAt: 30,
  });

  const prompt = buildAgentPrompt('continue', [], store, {
    currentAgent: 'agy',
    roomHistory: [m1, m2, m3],
  });

  assert.match(prompt, /\[1 older room message\(s\) omitted due to history budget\]/);
  assert.match(prompt, /LATEST_SHORT_MSG/);
  assert.match(prompt, /MID_MSG_/);
  assert.doesNotMatch(prompt, /OLD_MSG_/);
});

function emitDone(emit: (e: { type: 'completed'; finalText: string }) => void, text: string) {
  emit({ type: 'completed', finalText: text });
}
