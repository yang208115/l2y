import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  advanceDraft,
  finalizeDraftSegments,
  finalizePartialDraft,
  partitionTurnSegments,
  resolveCompletedText,
  splitDraftAtSteer,
  startDraft,
  stripCodexDirectives,
  type ChatMessage,
  type MessageSegment,
  type Room,
  type RoomStreamEvent,
} from '@l2y/shared';
import { MockLanguageModelV4 } from 'ai/test';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { PersonalAgentAdapter } from '../adapters/personal.js';
import {
  collectIncrementalRoomHistory,
  parseHandoffDirective,
} from '../adapters/prompt-builder.js';
import { fixture } from '../adapters/test-support.js';
import { AdapterRegistry } from '../adapters/types.js';
import {
  createRepositories,
  hydrateLegacyPlanExitMessages,
  hydrateLegacyToolCallDetails,
} from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createArtifactRoutes } from '../routes/artifacts.js';
import { createMemoryRoutes } from '../routes/memories.js';
import { createPersonaRoutes } from '../routes/personas.js';
import { createRoomRoutes } from '../routes/rooms.js';
import { createSettingsRoutes } from '../routes/settings.js';
import { createWorkspaceRoutes } from '../routes/workspaces.js';
import { ApprovalGate } from './approvals.js';
import { ArtifactStore } from './artifacts.js';
import { RoomEventBus } from './events.js';
import { formatTaskError, RoomHub } from './hub.js';

function setup(t: TestContext, persistent = false) {
  const { workspacePath, ctx } = fixture(t, 'personal');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-session-data-'));
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const config = {
    dataDir, artifactsDir, dbPath: ':memory:',
    host: '127.0.0.1', port: 4321, defaultModel: 'test', defaultProvider: 'openai' as const,
  };
  const db = initDatabase(config);
  t.after(() => db.close());
  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const adapters = new AdapterRegistry();
  const store = new ArtifactStore(config, repos.artifacts, bus);
  const hub = new RoomHub(repos, bus, new ApprovalGate(repos.approvals, bus), store, adapters);
  const app = new Hono()
    .route('/api/workspaces', createWorkspaceRoutes(repos))
    .route('/api/personas', createPersonaRoutes(repos.personas, repos.settings))
    .route('/api/memories', createMemoryRoutes(repos.memories))
    .route('/api/artifacts', createArtifactRoutes(repos.artifacts, store))
    .route('/api/rooms', createRoomRoutes(repos, bus, hub, store))
    .route('/api/settings', createSettingsRoutes(repos.settings));
  const request = (url: string, body: object, method = 'POST') => app.request('/api/' + url, {
    method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
  });
  return { db, repos, bus, hub, adapters, store, app, request, workspacePath, config, ctx };
}

test('migrating an old messages table preserves rows across restarts', (t) => {
  const { config, workspacePath } = setup(t);
  config.dbPath = path.join(workspacePath, 'legacy.db');
  const legacy = new Database(config.dbPath);
  legacy.exec(`CREATE TABLE messages (
    id TEXT, room_id TEXT, sender_type TEXT, sender_name TEXT, target_agent TEXT,
    content TEXT, task_id TEXT, artifact_ids_json TEXT, created_at INTEGER
  );
  INSERT INTO messages VALUES ('1','r','user','u',NULL,'hello',NULL,'[]',1)`);
  legacy.close();
  for (let i = 0; i < 2; i++) {
    const db = initDatabase(config);
    const { messages } = createRepositories(db);
    const [first] = messages.listByRoom('r');
    assert.equal(first.content, 'hello');
    assert.equal(first.reasoning, undefined);
    assert.equal(first.segments, undefined);
    db.close();
  }
});

test('migrating an old personas table adds reasoning_effort and PersonaRepo updates or clears it', (t) => {
  const { config, workspacePath } = setup(t);
  config.dbPath = path.join(workspacePath, 'legacy-personas.db');
  const legacy = new Database(config.dbPath);
  legacy.exec(`CREATE TABLE personas (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, avatar TEXT, system_prompt TEXT NOT NULL,
    provider TEXT NOT NULL, model TEXT NOT NULL, base_url TEXT, enabled_tools_json TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  INSERT INTO personas VALUES ('p1','Legacy',NULL,'hi','openai','gpt-5',NULL,'[]',1,1)`);
  legacy.close();

  const db = initDatabase(config);
  const { personas, rooms } = createRepositories(db);
  assert.equal(personas.getById('p1')?.reasoningEffort, undefined);
  assert.equal(personas.getById('p1')?.temperature, undefined);
  assert.equal(personas.getById('p1')?.maxSteps, undefined);
  // Custom personas with empty tools must remain untouched by default-personal tool migration.
  assert.deepEqual(personas.getById('p1')?.enabledTools, []);
  const room = rooms.create({ defaultPersonaId: 'p1' }, 'p1');
  assert.throws(() => personas.deleteWithReassign('p1', 'missing'), /fallback persona/);
  assert.equal(rooms.getById(room.id)?.defaultPersonaId, 'p1');
  assert.equal(personas.deleteWithReassign('p1', 'default-personal'), true);
  assert.equal(rooms.getById(room.id)?.defaultPersonaId, 'default-personal');
  assert.ok(personas.getById('default-personal'));

  const created = personas.create({
    name: 'Deep',
    systemPrompt: '',
    provider: 'chatgpt-oauth',
    model: 'gpt-5',
    reasoningEffort: 'high',
    temperature: 0.4,
    maxSteps: 30,
    enabledTools: [],
  });
  assert.equal(created.reasoningEffort, 'high');
  assert.equal(created.temperature, 0.4);
  assert.equal(created.maxSteps, 30);

  const updated = personas.update(created.id, { reasoningEffort: 'low', temperature: 0.9, maxSteps: 15 });
  assert.equal(updated?.reasoningEffort, 'low');
  assert.equal(updated?.temperature, 0.9);
  assert.equal(updated?.maxSteps, 15);

  const cleared = personas.update(created.id, { reasoningEffort: '', temperature: null, maxSteps: null });
  assert.equal(cleared?.reasoningEffort, undefined);
  assert.equal(cleared?.temperature, undefined);
  assert.equal(cleared?.maxSteps, undefined);
  db.close();
});

test('pure chat enables only non-workspace tools when unbound, skips snapshots, and respects empty enabledTools', async (t) => {
  const { request, repos, adapters, store, bus, hub } = setup(t);
  const snapshot = t.mock.method(store, 'snapshotWorkspace');
  const { room }: { room: Room } = await (await request('rooms', {})).json();
  assert.equal(room.title, 'New session');
  assert.equal(room.workspacePath, '');
  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (event) => events.push(event));
  const seenToolSets: Array<string[] | undefined> = [];
  adapters.register(new PersonalAgentAdapter({
    memories: repos.memories,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: ({ tools }) => {
      seenToolSets.push(tools ? Object.keys(tools).sort() : undefined);
      return { fullStream: (async function* () {
        yield { type: 'reasoning-delta', text: 'Consider ', id: 'r' };
        await delay(10);
        yield { type: 'reasoning-delta', text: 'this', id: 'r' };
        yield { type: 'text-delta', text: 'Answer', id: 'a' };
      })() };
    },
  }));
  const input = { content: '  First\n    prompt with a very long title 👋 ', inputArtifactIds: [] };
  const { task } = hub.dispatchMessage(room.id, input);
  assert.equal(task.workspacePath, '');
  assert.throws(() => hub.dispatchMessage(room.id, input), /active task/);
  const second = repos.rooms.create({ title: '新对话' }, 'default-personal');
  hub.dispatchMessage(second.id, input);
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id) && !hub.isRoomBusy(second.id)));
  assert.deepEqual(seenToolSets[0], ['ask_question', 'forget_memory', 'recall_memory', 'remember']);
  assert.equal(snapshot.mock.callCount(), 0);
  assert.equal(repos.rooms.getById(room.id)?.title, 'First prompt with a very lon');
  assert.equal(repos.rooms.getById(second.id)?.title, repos.rooms.getById(room.id)?.title);
  assert.ok(events.some((e) => e.type === 'room_updated'));
  assert.deepEqual(events.flatMap((e) => e.type === 'agent_event' ? [e.event.type] : []),
    ['reasoning_delta', 'reasoning_delta', 'text_delta', 'completed']);
  const answer = repos.messages.listByRoom(room.id).at(-1)!;
  assert.equal(answer.content, 'Answer');
  assert.equal(answer.reasoning, 'Consider this');
  assert.ok(answer.reasoningDurationMs! > 0);
  repos.rooms.update(room.id, { title: 'New session' });
  hub.dispatchMessage(room.id, { ...input, content: 'Second' });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));
  assert.equal(repos.rooms.getById(room.id)?.title, 'New session');

  // Empty enabledTools passes tools: undefined
  const quietPersona = repos.personas.create({
    name: 'NoTools',
    systemPrompt: 'pure chat',
    provider: 'openai',
    model: 'test',
    enabledTools: [],
  });
  const quietRoom = repos.rooms.create({ title: 'Quiet', defaultPersonaId: quietPersona.id }, 'default-personal');
  hub.dispatchMessage(quietRoom.id, { content: 'hi', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(quietRoom.id)));
  assert.equal(seenToolSets.at(-1), undefined);
});

test('binding enables collaborators, saves tool outcomes and supports explicit unbinding', async (t) => {
  const { request, repos, adapters, workspacePath, hub } = setup(t);
  const room = repos.rooms.create({}, 'default-personal');
  const url = 'rooms/' + room.id;
  for (const agent of ['codex', 'agy']) {
    const res = await request(url + '/messages', { content: '@' + agent + ' help' });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /Bind a local project workspace/);
  }
  assert.equal(repos.messages.listByRoom(room.id).length, 0);
  const patch = (body: object) => request(url, body, 'PATCH');
  assert.equal((await patch({ workspacePath: workspacePath + '/missing' })).status, 400);
  assert.equal((await patch({ workspacePath })).status, 200);
  assert.equal((await (await patch({ title: 'Project' })).json()).room.workspacePath, workspacePath);
  adapters.register({
    kind: 'agy', healthCheck: async () => ({ kind: 'agy', ok: true }), cancel: async () => {},
    run: async ({ emit }) => {
      for (const id of ['one', 'two']) {
        emit({ type: 'tool_start', toolName: 'read', toolCallId: id, input: {} });
        emit({ type: 'tool_end', toolName: 'read', toolCallId: id, isError: id === 'two', outputSummary: id });
      }
      emit({ type: 'completed', finalText: 'Done' });
    },
  });
  hub.dispatchMessage(room.id, { content: '@agy help', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));
  assert.equal(repos.rooms.getById(room.id)?.title, 'Project');
  assert.deepEqual(repos.messages.listByRoom(room.id).at(-1)?.toolCalls, [
    { toolCallId: 'one', toolName: 'read', status: 'completed', outputSummary: 'one' },
    { toolCallId: 'two', toolName: 'read', status: 'error', outputSummary: 'two' },
  ]);
  assert.equal((await (await patch({ workspacePath: '' })).json()).room.workspacePath, '');
});

test('settings mask secrets and apply individual changes to health and runs without restarting', async (t) => {
  const { repos, app, request, ctx } = setup(t);
  const names = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'];
  for (const name of names) {
    const old = process.env[name];
    delete process.env[name];
    t.after(() => {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    });
  }
  const patch = (data: object) => request('settings', data, 'PATCH');
  const adapter = new PersonalAgentAdapter({
    settings: repos.settings,
    streamText: () => ({ fullStream: (async function* () {})() }),
  });
  ctx.persona = repos.personas.list()[0];
  assert.equal((await adapter.healthCheck()).ok, false);
  const secret = 'test-secret-1234';
  const base = 'https://local.example/v1';
  const res = await patch({ openaiApiKey: secret, openaiBaseUrl: base, anthropicApiKey: 'short' });
  assert.equal(res.status, 200);
  assert.doesNotMatch(await res.text(), /test-secret|short/);
  assert.equal((await adapter.healthCheck()).ok, true);
  await adapter.run(ctx);
  process.env.OPENAI_API_KEY = 'env-fallback';
  await patch({ anthropicApiKey: '', googleApiKey: 'another-key' });
  const status = await (await app.request('/api/settings')).json();
  assert.equal(status.hasAnthropicApiKey, false);
  assert.equal(status.hasGoogleApiKey, true);
  assert.equal(status.hasOpenaiApiKey, true);
  assert.match(status.openaiApiKeyHint, /1234$/);
  assert.doesNotMatch(JSON.stringify(status), /test-secret|another-key/);
  assert.equal(status.openaiBaseUrl, base);
  assert.equal(repos.settings.get('anthropicApiKey'), undefined);
  const keys: string[] = [];
  const inspect = new PersonalAgentAdapter({
    settings: repos.settings,
    resolveModel: (_, settings) => {
      keys.push(settings.openaiApiKey!);
      return new MockLanguageModelV4();
    },
    streamText: () => ({ fullStream: (async function* () {})() }),
  });
  await inspect.run(ctx);
  await patch({ openaiApiKey: '' });
  await inspect.run(ctx);
  assert.deepEqual(keys, [secret, 'env-fallback']);
  delete process.env.OPENAI_API_KEY;
  await assert.rejects(adapter.run(ctx), /Missing OPENAI_API_KEY/);
});

test('workspaces table backfills legacy rooms and /api/workspaces handles CRUD safely', async (t) => {
  const { config, workspacePath } = setup(t);
  config.dbPath = path.join(workspacePath, 'legacy-workspaces.db');
  const legacy = new Database(config.dbPath);
  legacy.exec(`
    CREATE TABLE rooms (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      default_persona_id TEXT NOT NULL,
      participants_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO rooms VALUES ('r1', 'Legacy Project', '${workspacePath.replaceAll("'", "''")}', 'default-personal', '["personal"]', 100, 200);
    INSERT INTO rooms VALUES ('r2', 'Chat Only', '', 'default-personal', '["personal"]', 150, 250);
  `);
  legacy.close();

  const migratedDb = initDatabase(config);
  const migratedRepos = createRepositories(migratedDb);
  const backfilled = migratedRepos.workspaces.list();
  assert.equal(backfilled.length, 1);
  assert.equal(backfilled[0].path, workspacePath);
  assert.equal(backfilled[0].createdAt, 100);
  assert.equal(backfilled[0].updatedAt, 200);
  migratedDb.close();

  const env = setup(t);
  const missingRes = await env.request('workspaces', { path: path.join(env.workspacePath, 'missing') });
  assert.equal(missingRes.status, 400);

  const addRes = await env.request('workspaces', { path: env.workspacePath });
  assert.equal(addRes.status, 201);
  const { workspace } = await addRes.json() as { workspace: { path: string } };
  assert.equal(workspace.path, env.workspacePath);

  const againRes = await env.request('workspaces', { path: env.workspacePath });
  assert.equal(againRes.status, 201);

  const listRes = await env.app.request('/api/workspaces');
  assert.equal(listRes.status, 200);
  const listed = await listRes.json() as { workspaces: Array<{ path: string }> };
  assert.equal(listed.workspaces.length, 1);
  assert.equal(listed.workspaces[0].path, env.workspacePath);

  const roomRes = await env.request('rooms', { title: '新会话', workspacePath: env.workspacePath });
  assert.equal(roomRes.status, 201);
  const { room } = await roomRes.json() as { room: Room };

  const blockedDelete = await env.app.request(`/api/workspaces?path=${encodeURIComponent(env.workspacePath)}`, {
    method: 'DELETE',
  });
  assert.equal(blockedDelete.status, 409);

  assert.equal((await env.app.request(`/api/rooms/${room.id}`, { method: 'DELETE' })).status, 200);
  const okDelete = await env.app.request(`/api/workspaces?path=${encodeURIComponent(env.workspacePath)}`, {
    method: 'DELETE',
  });
  assert.equal(okDelete.status, 200);
  const afterDelete = await (await env.app.request('/api/workspaces')).json() as { workspaces: unknown[] };
  assert.equal(afterDelete.workspaces.length, 0);
});

test('RoomHub saves ask_question prompt on ChatMessage and /api/rooms/:id/acp-messages serves persisted ACP frames', async (t) => {
  const { request, repos, adapters, workspacePath, hub, app, config } = setup(t);

  // Also verify legacy messages table migration adds questions_json & acp_messages table.
  config.dbPath = path.join(workspacePath, 'legacy-questions.db');
  const legacy = new Database(config.dbPath);
  legacy.exec(`CREATE TABLE messages (
    id TEXT, room_id TEXT, sender_type TEXT, sender_name TEXT, target_agent TEXT,
    content TEXT, task_id TEXT, artifact_ids_json TEXT, created_at INTEGER
  );`);
  legacy.close();
  const migratedDb = initDatabase(config);
  const msgCols = migratedDb.pragma('table_info(messages)') as Array<{ name: string }>;
  assert.equal(msgCols.some((c) => c.name === 'questions_json'), true);
  const acpTable = migratedDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='acp_messages'").get();
  assert.ok(acpTable);
  migratedDb.close();

  const room = repos.rooms.create({ title: 'QRoom', workspacePath, participants: ['agy'] }, 'default-personal');
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ task, emit }) => {
      repos.acpMessages.append({
        roomId: task.roomId,
        taskId: task.id,
        externalSessionId: 'ext-1',
        direction: 'in',
        method: 'session/update',
        sessionUpdate: 'tool_call',
        payload: { jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call' } } },
      });
      emit({
        type: 'questions_asked',
        prompt: {
          toolCallId: 'call_1',
          questions: [{ question: 'Pick one', options: ['A', 'B'], isMultiSelect: false }],
        },
      });
      emit({ type: 'completed', finalText: 'Pick one\n- [1] A\n- [2] B' });
    },
  });

  const sendRes = await request(`rooms/${room.id}/messages`, { content: '@agy ask me' });
  assert.equal(sendRes.status, 201);
  const { task } = await sendRes.json() as { task: { id: string } };
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  const messagesRes = await app.request(`/api/rooms/${room.id}/messages`);
  assert.equal(messagesRes.status, 200);
  const { messages } = await messagesRes.json() as {
    messages: Array<{ questions?: { toolCallId: string; questions: Array<{ question: string }> } }>;
  };
  assert.equal(messages.at(-1)?.questions?.toolCallId, 'call_1');
  assert.equal(messages.at(-1)?.questions?.questions[0].question, 'Pick one');

  const acpRes = await app.request(`/api/rooms/${room.id}/acp-messages?taskId=${encodeURIComponent(task.id)}`);
  assert.equal(acpRes.status, 200);
  const acpBody = await acpRes.json() as { messages: Array<{ sessionUpdate: string; externalSessionId: string }> };
  assert.equal(acpBody.messages.length, 1);
  assert.equal(acpBody.messages[0].sessionUpdate, 'tool_call');
  assert.equal(acpBody.messages[0].externalSessionId, 'ext-1');
});

test('collectIncrementalRoomHistory and parseHandoffDirective handle deltas, code blocks, and formatting', () => {
  const msg = (
    id: string,
    senderType: ChatMessage['senderType'],
    content: string,
    targetAgent?: ChatMessage['targetAgent'],
  ): ChatMessage => ({
    id,
    roomId: 'r1',
    senderType,
    senderName: senderType === 'user' ? '主人' : senderType,
    targetAgent,
    content,
    artifactIds: [],
    createdAt: 1,
  });

  const full = [
    msg('m1', 'user', '@agy 先看前端', 'agy'),
    msg('m2', 'agy', '前端已完成'),
    msg('m3', 'system', 'System noise'),
    msg('m4', 'codex', '后端已就绪'),
    msg('m5', 'user', '@codex 确认一下', 'codex'),
  ];

  // First turn without externalSessionId receives prior room history (excluding trigger message & system).
  assert.deepEqual(
    collectIncrementalRoomHistory(full.slice(0, 3), {
      agent: 'codex',
      hasExternalSession: false,
      excludeMessageId: 'm1',
    }).map((m) => m.id),
    ['m2'],
  );

  // Resumed turn with no messages after codex's last message returns [].
  assert.deepEqual(
    collectIncrementalRoomHistory(full.slice(0, 4), {
      agent: 'codex',
      hasExternalSession: true,
    }).map((m) => m.id),
    [],
  );

  // Resumed turn after another agent spoke returns only unread delta after agy's last turn.
  assert.deepEqual(
    collectIncrementalRoomHistory(full, {
      agent: 'agy',
      hasExternalSession: true,
      excludeMessageId: 'm5',
    }).map((m) => m.id),
    ['m4'],
  );

  assert.deepEqual(parseHandoffDirective('我改好了。\n\n@agy 请补充前端部分'), {
    targetAgent: 'agy',
    prompt: '请补充前端部分',
  });
  assert.deepEqual(parseHandoffDirective('@codex: 帮我看下类型'), {
    targetAgent: 'codex',
    prompt: '帮我看下类型',
  });
  assert.equal(parseHandoffDirective('你可以问 @agy 看看'), undefined);
  assert.equal(parseHandoffDirective('@agy   '), undefined);
  assert.equal(
    parseHandoffDirective('示例：\n```text\n@agy inside code block\n```\n已完成。'),
    undefined,
  );
});

test('RoomHub syncs unread room context and runs sequential handoff via native adapters', async (t) => {
  const { repos, adapters, bus, store, workspacePath } = setup(t);
  const hub = new RoomHub(repos, bus, new ApprovalGate(repos.approvals, bus), store, adapters);
  const room = repos.rooms.create(
    { title: 'Collab', workspacePath, participants: ['agy', 'codex', 'personal'] },
    'default-personal',
  );

  // Seed prior AGY turn with an existing ACP session ID.
  const priorTask = repos.tasks.create({
    id: 'prior-agy-task',
    roomId: room.id,
    agent: 'agy',
    workspacePath,
    prompt: '@agy 先分析',
    inputArtifactIds: [],
    externalSessionId: 'agy-acp-session-1',
    status: 'completed',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1,
    finishedAt: 2,
  });
  repos.messages.create({
    roomId: room.id,
    senderType: 'user',
    senderName: '主人',
    targetAgent: 'agy',
    content: '@agy 先分析需求',
    artifactIds: [],
    createdAt: 1,
  });
  repos.messages.create({
    roomId: room.id,
    senderType: 'agy',
    senderName: 'agy',
    content: '需求分析完成，等后端接口。',
    taskId: priorTask.id,
    artifactIds: [],
    createdAt: 2,
  });

  const streamEvents: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => streamEvents.push(evt));

  let codexHistoryIds: string[] = [];
  let agyContextSeen: {
    externalSessionId?: string;
    prompt: string;
    historyContents: string[];
    handoffSourceContent?: string;
    inputArtifactIds: string[];
    remainingHops?: number;
  } | undefined;

  const handoffArtifact = store.save({
    roomId: room.id,
    taskId: 'codex-task-placeholder',
    producer: 'codex',
    type: 'git_diff',
    title: 'changes',
    summary: 'api.ts',
    content: 'diff --git a/api.ts b/api.ts',
  });

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ history, emit }) => {
      codexHistoryIds = history.map((m) => m.content);
      emit({ type: 'artifact_created', artifact: handoffArtifact });
      emit({ type: 'completed', finalText: '后端接口已写好。\n\n@agy 请补充前端部分' });
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ task, history, handoff, inputArtifacts, collaboration, emit }) => {
      agyContextSeen = {
        externalSessionId: task.externalSessionId,
        prompt: task.prompt,
        historyContents: history.map((m) => m.content),
        handoffSourceContent: handoff?.sourceMessage?.content,
        inputArtifactIds: inputArtifacts.map((a) => a.id),
        remainingHops: collaboration?.remainingHops,
      };
      // Check room remains busy until full chain settles.
      assert.equal(hub.isRoomBusy(room.id), true);
      emit({ type: 'completed', finalText: '前端已接入完成喵！' });
    },
  });

  hub.dispatchMessage(room.id, { content: '@codex 请完成后端并交给 AGY', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  assert.deepEqual(codexHistoryIds, ['@agy 先分析需求', '需求分析完成，等后端接口。']);
  assert.ok(agyContextSeen);
  assert.equal(agyContextSeen.externalSessionId, 'agy-acp-session-1');
  assert.equal(agyContextSeen.prompt, '[Handoff from codex]: 请补充前端部分');
  assert.deepEqual(agyContextSeen.inputArtifactIds, [handoffArtifact.id]);
  assert.equal(agyContextSeen.remainingHops, 2);
  assert.match(agyContextSeen.handoffSourceContent ?? '', /后端接口已写好/);
  assert.equal(
    agyContextSeen.historyContents.some((c) => c.includes('后端接口已写好')),
    false,
  );

  const allMessages = repos.messages.listByRoom(room.id);
  assert.deepEqual(
    allMessages.map((m) => [m.senderType, m.content]),
    [
      ['user', '@agy 先分析需求'],
      ['agy', '需求分析完成，等后端接口。'],
      ['user', '@codex 请完成后端并交给 AGY'],
      ['codex', '后端接口已写好。\n\n@agy 请补充前端部分'],
      ['agy', '前端已接入完成喵！'],
    ],
  );

  const taskIdsUpdated = new Set(
    streamEvents
      .filter((e): e is Extract<RoomStreamEvent, { type: 'task_updated' }> => e.type === 'task_updated')
      .map((e) => e.task.id),
  );
  assert.equal(taskIdsUpdated.size, 2);
});

test('RoomHub handoff guards block maxHandoffs overflow, self-handoff, disabled peer, and questions_asked', async (t) => {
  const { repos, adapters, bus, store, workspacePath } = setup(t);
  const hub = new RoomHub(repos, bus, new ApprovalGate(repos.approvals, bus), store, adapters, undefined, 1);
  const room = repos.rooms.create(
    { title: 'Guards', workspacePath, participants: ['agy', 'codex'] },
    'default-personal',
  );

  let agyHopsSeen: number[] = [];
  let codexCalls = 0;

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      codexCalls++;
      if (codexCalls === 1) {
        emit({ type: 'completed', finalText: '第一棒完成\n@agy 请继续' });
      } else {
        // Self-handoff or disabled participant (@personal) should be ignored.
        emit({ type: 'completed', finalText: '自指或未启用\n@codex 自己问自己' });
      }
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ collaboration, emit }) => {
      agyHopsSeen.push(collaboration?.remainingHops ?? -1);
      // Even though AGY emits @codex, remainingHops is 0 (maxHandoffs=1), so it must stop!
      emit({ type: 'completed', finalText: '第二棒收到\n@codex 请不要再继续' });
    },
  });

  hub.dispatchMessage(room.id, { content: '@codex 开始接力', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));
  assert.equal(codexCalls, 1);
  assert.deepEqual(agyHopsSeen, [0]);

  // Self-handoff test.
  hub.dispatchMessage(room.id, { content: '@codex 第二次', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));
  assert.equal(codexCalls, 2);
  assert.equal(agyHopsSeen.length, 1);

  // Disabled participant (@personal) and questions_asked guard.
  const qRoom = repos.rooms.create(
    { title: 'QGuard', workspacePath, participants: ['agy', 'codex'] },
    'default-personal',
  );
  let codexRanForQRoom = false;
  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      codexRanForQRoom = true;
      emit({ type: 'completed', finalText: 'done' });
    },
  });
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({
        type: 'questions_asked',
        prompt: {
          toolCallId: 'q1',
          questions: [{ question: 'Choose?', options: ['A', 'B'], isMultiSelect: false }],
        },
      });
      emit({ type: 'completed', finalText: '请回答\n@codex 不要触发' });
    },
  });
  hub.dispatchMessage(qRoom.id, { content: '@agy 提问', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(qRoom.id)));
  assert.equal(codexRanForQRoom, false);
});

test('settings API validates and persists maxHandoffs and RoomHub applies changes dynamically', async (t) => {
  const { request, app, repos, adapters, bus, store, workspacePath } = setup(t);
  const hub = new RoomHub(repos, bus, new ApprovalGate(repos.approvals, bus), store, adapters);

  const initial = await (await app.request('/api/settings')).json() as { maxHandoffs: number };
  assert.equal(initial.maxHandoffs, 3);

  for (const invalid of [-1, 21, 1.5]) {
    const badRes = await request('settings', { maxHandoffs: invalid }, 'PATCH');
    assert.equal(badRes.status, 400);
  }

  const zeroRes = await request('settings', { maxHandoffs: 0 }, 'PATCH');
  assert.equal(zeroRes.status, 200);
  assert.equal((await zeroRes.json() as { maxHandoffs: number }).maxHandoffs, 0);

  const room = repos.rooms.create(
    { title: 'DynamicHandoff', workspacePath, participants: ['agy', 'codex'] },
    'default-personal',
  );

  let codexCount = 0;
  let agyCount = 0;
  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      codexCount++;
      emit({ type: 'completed', finalText: `codex-${codexCount}\n@agy 接力` });
    },
  });
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      agyCount++;
      emit({ type: 'completed', finalText: `agy-${agyCount}\n@codex 接力` });
    },
  });

  // With maxHandoffs = 0, codex runs once and does not trigger agy.
  hub.dispatchMessage(room.id, { content: '@codex 第一轮', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));
  assert.equal(codexCount, 1);
  assert.equal(agyCount, 0);

  // Dynamically update maxHandoffs = 2 without recreating RoomHub.
  const twoRes = await request('settings', { maxHandoffs: 2 }, 'PATCH');
  assert.equal(twoRes.status, 200);
  assert.equal((await twoRes.json() as { maxHandoffs: number }).maxHandoffs, 2);

  codexCount = 0;
  agyCount = 0;
  // Hop 0: codex -> Hop 1: agy -> Hop 2: codex -> stops before Hop 3.
  hub.dispatchMessage(room.id, { content: '@codex 第二轮', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));
  assert.equal(codexCount, 2);
  assert.equal(agyCount, 1);
});

test('settings API validates and persists defaultApprovalMode and applies it to new rooms', async (t) => {
  const { request, app } = setup(t);

  const initial = await (await app.request('/api/settings')).json() as { defaultApprovalMode: string };
  assert.equal(initial.defaultApprovalMode, 'manual');

  for (const invalid of ['invalid', 123]) {
    const badRes = await request('settings', { defaultApprovalMode: invalid }, 'PATCH');
    assert.equal(badRes.status, 400);
  }

  const guardSetRes = await request('settings', { defaultApprovalMode: 'ai_guard' }, 'PATCH');
  assert.equal(guardSetRes.status, 200);
  assert.equal((await guardSetRes.json() as { defaultApprovalMode: string }).defaultApprovalMode, 'ai_guard');

  const createDefaultGuardRes = await request('rooms', { title: 'DefaultGuard' }, 'POST');
  assert.equal(createDefaultGuardRes.status, 201);
  const { room: guardRoom } = await createDefaultGuardRes.json() as { room: Room };
  assert.equal(guardRoom.approvalMode, 'ai_guard');
  assert.equal(guardRoom.autoApprove, false);

  const explicitManualRes = await request('rooms', { title: 'ExplicitManual', approvalMode: 'manual' }, 'POST');
  assert.equal(explicitManualRes.status, 201);
  assert.equal((await explicitManualRes.json() as { room: Room }).room.approvalMode, 'manual');

  const legacyFalseRes = await request('rooms', { title: 'LegacyFalse', autoApprove: false }, 'POST');
  assert.equal(legacyFalseRes.status, 201);
  assert.equal((await legacyFalseRes.json() as { room: Room }).room.approvalMode, 'manual');

  const legacyTrueRes = await request('rooms', { title: 'LegacyTrue', autoApprove: true }, 'POST');
  assert.equal(legacyTrueRes.status, 201);
  const { room: legacyTrueRoom } = await legacyTrueRes.json() as { room: Room };
  assert.equal(legacyTrueRoom.approvalMode, 'auto');
  assert.equal(legacyTrueRoom.autoApprove, true);

  const autoSetRes = await request('settings', { defaultApprovalMode: 'auto' }, 'PATCH');
  assert.equal(autoSetRes.status, 200);
  assert.equal((await autoSetRes.json() as { defaultApprovalMode: string }).defaultApprovalMode, 'auto');

  const createDefaultAutoRes = await request('rooms', { title: 'DefaultAuto' }, 'POST');
  assert.equal(createDefaultAutoRes.status, 201);
  const { room: autoRoom } = await createDefaultAutoRes.json() as { room: Room };
  assert.equal(autoRoom.approvalMode, 'auto');
  assert.equal(autoRoom.autoApprove, true);

  const reloadGuardRes = await app.request(`/api/rooms/${guardRoom.id}`);
  assert.equal(reloadGuardRes.status, 200);
  assert.equal((await reloadGuardRes.json() as { room: Room }).room.approvalMode, 'ai_guard');
});

test('migrating an old rooms table adds auto_approve/approval_mode and RoomRepo persists modes', (t) => {
  const { config, workspacePath } = setup(t);
  config.dbPath = path.join(workspacePath, 'legacy-rooms.db');
  const legacy = new Database(config.dbPath);
  legacy.exec(`CREATE TABLE rooms (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL,
    default_persona_id TEXT NOT NULL, participants_json TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  INSERT INTO rooms VALUES ('r1','Legacy','','default-personal','["personal"]',1,1)`);
  legacy.close();

  const db = initDatabase(config);
  const { rooms } = createRepositories(db);
  assert.equal(rooms.getById('r1')?.autoApprove, false);
  assert.equal(rooms.getById('r1')?.approvalMode, 'manual');

  const created = rooms.create({ title: 'Auto', autoApprove: true }, 'default-personal');
  assert.equal(created.autoApprove, true);
  assert.equal(created.approvalMode, 'auto');
  const guarded = rooms.update(created.id, { approvalMode: 'ai_guard' });
  assert.equal(guarded?.approvalMode, 'ai_guard');
  assert.equal(guarded?.autoApprove, false);
  assert.equal(rooms.update(created.id, { autoApprove: true })?.approvalMode, 'auto');
  db.close();

  // Also verify migrating a rooms table that already had auto_approve=1 without approval_mode
  const midDbPath = path.join(workspacePath, 'mid-rooms.db');
  const mid = new Database(midDbPath);
  mid.exec(`CREATE TABLE rooms (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace_path TEXT NOT NULL,
    default_persona_id TEXT NOT NULL, participants_json TEXT NOT NULL,
    auto_approve INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  INSERT INTO rooms VALUES ('r2','MidAuto','','default-personal','["personal"]',1,1,1)`);
  mid.close();
  const db2 = initDatabase({ ...config, dbPath: midDbPath });
  const { rooms: rooms2 } = createRepositories(db2);
  assert.equal(rooms2.getById('r2')?.autoApprove, true);
  assert.equal(rooms2.getById('r2')?.approvalMode, 'auto');
  db2.close();
});

test('PATCH /api/rooms/:id autoApprove drains pending approvals, bypasses subsequent prompts, and restores prompts when disabled', async (t) => {
  const { request, repos, adapters, bus, hub, workspacePath } = setup(t);
  const room = repos.rooms.create(
    { title: 'AutoApproveFlow', workspacePath, participants: ['personal', 'agy'] },
    'default-personal',
  );
  assert.equal(room.autoApprove, false);

  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  let releaseSecondResult!: () => void;
  const secondResultReady = new Promise<void>((resolve) => {
    releaseSecondResult = resolve;
  });
  let secondDone = false;
  let releaseThirdCall!: () => void;
  const thirdCallReady = new Promise<void>((resolve) => {
    releaseThirdCall = resolve;
  });

  const results: boolean[] = [];
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ task, requestApproval, emit }) => {
      const r1 = await requestApproval({
        roomId: task.roomId,
        taskId: task.id,
        agent: 'agy',
        toolName: 'run_command',
        description: 'cmd-1',
        payload: { cmd: 'ls' },
      });
      results.push(r1);

      const r2 = await requestApproval({
        roomId: task.roomId,
        taskId: task.id,
        agent: 'agy',
        toolName: 'write_file',
        description: 'file-2',
        payload: { path: 'a.txt' },
      });
      results.push(r2);
      secondDone = true;
      releaseSecondResult();

      await thirdCallReady;
      const r3 = await requestApproval({
        roomId: task.roomId,
        taskId: task.id,
        agent: 'agy',
        toolName: 'run_command',
        description: 'cmd-3',
        payload: { cmd: 'pwd' },
      });
      results.push(r3);
      emit({ type: 'completed', finalText: 'all done' });
    },
  });

  hub.dispatchMessage(room.id, { content: '@agy run 3 tools', inputArtifactIds: [] });

  await t.waitFor(() => {
    assert.equal(repos.approvals.listPending(room.id).length, 1);
  });
  assert.equal(
    events.filter((e) => e.type === 'approval_requested').length,
    1,
  );

  // Switching to ai_guard persists mode without draining existing pending approval
  const guardRes = await request(`rooms/${room.id}`, { approvalMode: 'ai_guard' }, 'PATCH');
  assert.equal(guardRes.status, 200);
  const { room: guardRoom } = (await guardRes.json()) as { room: Room };
  assert.equal(guardRoom.approvalMode, 'ai_guard');
  assert.equal(guardRoom.autoApprove, false);
  assert.equal(repos.approvals.listPending(room.id).length, 1);

  // Enable autoApprove while task is waiting on first approval
  const enableRes = await request(`rooms/${room.id}`, { approvalMode: 'auto' }, 'PATCH');
  assert.equal(enableRes.status, 200);
  const { room: enabledRoom } = (await enableRes.json()) as { room: Room };
  assert.equal(enabledRoom.autoApprove, true);
  assert.equal(enabledRoom.approvalMode, 'auto');

  await secondResultReady;
  assert.equal(secondDone, true);
  assert.equal(repos.approvals.listPending(room.id).length, 0);
  assert.equal(
    events.filter((e) => e.type === 'approval_resolved' && e.approval.status === 'approved').length,
    1,
  );
  // Second call must have bypassed approval_requested and still logged an approved audit row
  assert.equal(
    events.filter((e) => e.type === 'approval_requested').length,
    1,
  );

  // Disable autoApprove before third call
  const disableRes = await request(`rooms/${room.id}`, { autoApprove: false }, 'PATCH');
  assert.equal(disableRes.status, 200);
  const { room: disabledRoom } = (await disableRes.json()) as { room: Room };
  assert.equal(disabledRoom.autoApprove, false);

  releaseThirdCall();

  await t.waitFor(() => {
    assert.equal(repos.approvals.listPending(room.id).length, 1);
  });
  assert.equal(
    events.filter((e) => e.type === 'approval_requested').length,
    2,
  );

  const [pendingThird] = repos.approvals.listPending(room.id);
  assert.equal(pendingThird.description, 'cmd-3');
  hub.approveAllForRoom(room.id);

  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));
  assert.deepEqual(results, [true, true, true]);
});

test('legacy default-personal tool list upgrades once on migration and DELETE /api/personas/:id reassigns rooms', async (t) => {
  const { config, workspacePath, app, request, repos } = setup(t);

  // Verify legacy default-personal gets new tools exactly once on startup migration.
  config.dbPath = path.join(workspacePath, 'legacy-default-persona.db');
  const legacy = new Database(config.dbPath);
  legacy.exec(`CREATE TABLE personas (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, avatar TEXT, system_prompt TEXT NOT NULL,
    provider TEXT NOT NULL, model TEXT NOT NULL, base_url TEXT, enabled_tools_json TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  INSERT INTO personas VALUES (
    'default-personal','嘻阳','🐱','hi','openai','gpt-4o-mini',NULL,
    '["read_file","list_dir","search_text","git_status_diff","write_file","run_command"]',1,1
  )`);
  legacy.close();

  const migratedDb = initDatabase(config);
  const migratedRepos = createRepositories(migratedDb);
  const upgraded = migratedRepos.personas.getById('default-personal')!;
  assert.ok(upgraded.enabledTools.includes('edit_file'));
  assert.ok(upgraded.enabledTools.includes('find_files'));
  assert.ok(upgraded.enabledTools.includes('ask_question'));
  assert.ok(upgraded.enabledTools.includes('remember'));
  migratedDb.close();

  // DELETE /api/personas/:id blocks default persona and reassigns room references cleanly.
  const delDefault = await app.request('/api/personas/default-personal', { method: 'DELETE' });
  assert.equal(delDefault.status, 400);

  const custom = repos.personas.create({
    name: 'TempPersona',
    systemPrompt: 'hi',
    provider: 'openai',
    model: 'gpt-4o-mini',
    enabledTools: [],
  });
  const room = repos.rooms.create({ title: 'BoundToTemp', defaultPersonaId: custom.id }, 'default-personal');

  const delCustom = await app.request(`/api/personas/${custom.id}`, { method: 'DELETE' });
  assert.equal(delCustom.status, 200);
  const delBody = (await delCustom.json()) as { ok: boolean; fallbackPersonaId: string };
  assert.equal(delBody.ok, true);
  assert.equal(delBody.fallbackPersonaId, 'default-personal');
  assert.equal(repos.personas.getById(custom.id), undefined);
  assert.equal(repos.rooms.getById(room.id)?.defaultPersonaId, 'default-personal');
  void request;
});

test('/api/memories supports CRUD, search, key upsert, workspace validation, and ask_question persistence', async (t) => {
  const { app, request, workspacePath, repos, adapters, hub } = setup(t);

  // Workspace memory without workspacePath fails with 400
  const badRes = await request('memories', { scope: 'workspace', content: 'oops' });
  assert.equal(badRes.status, 400);

  // Create global memory with key, then upsert same key
  const c1 = await request('memories', {
    scope: 'global',
    category: 'preference',
    key: 'lang',
    content: 'Prefer Chinese replies',
    pinned: true,
  });
  assert.equal(c1.status, 201);
  const created = (await c1.json()) as { memory: { id: string; content: string }; updated: boolean };
  assert.equal(created.updated, false);

  const c2 = await request('memories', {
    scope: 'global',
    category: 'preference',
    key: 'lang',
    content: 'Prefer concise Chinese replies',
    pinned: true,
  });
  assert.equal(c2.status, 200);
  const upserted = (await c2.json()) as { memory: { id: string; content: string }; updated: boolean };
  assert.equal(upserted.updated, true);
  assert.equal(upserted.memory.id, created.memory.id);

  // Create workspace memory and filter by query
  const wsRes = await request('memories', {
    scope: 'workspace',
    workspacePath,
    category: 'project',
    key: 'build',
    content: 'Run pnpm build before release',
  });
  assert.equal(wsRes.status, 201);

  const searchRes = await app.request('/api/memories?query=release');
  assert.equal(searchRes.status, 200);
  const searched = (await searchRes.json()) as { memories: Array<{ key?: string }> };
  assert.equal(searched.memories.length, 1);
  assert.equal(searched.memories[0].key, 'build');

  // Updating key to duplicate key in same scope returns 409
  const dupGlobal = await request('memories', {
    scope: 'global',
    key: 'other-key',
    content: 'another',
  });
  assert.equal(dupGlobal.status, 201);
  const dupId = ((await dupGlobal.json()) as { memory: { id: string } }).memory.id;
  const conflictRes = await request(`memories/${dupId}`, { key: 'lang' }, 'PATCH');
  assert.equal(conflictRes.status, 409);

  const delRes = await app.request(`/api/memories/${dupId}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);

  // PersonalAgentAdapter + ask_question through RoomHub persists questions without empty fallback text
  const room = repos.rooms.create({ title: 'PersonalQ' }, 'default-personal');
  adapters.register(
    new PersonalAgentAdapter({
      memories: repos.memories,
      resolveModel: () => new MockLanguageModelV4(),
      streamText: () => ({
        fullStream: (async function* () {
          // Simulate ask_question tool execution calling ctx.emit via PersonalAgentAdapter path
          yield { type: 'text-delta', id: 't', text: '' };
        })(),
      }),
    }),
  );
  // Also test hub persistence when questions_asked is emitted directly for personal
  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({
        type: 'questions_asked',
        prompt: {
          toolCallId: 'pq-1',
          questions: [{ question: 'Proceed?', options: ['Yes', 'No'], isMultiSelect: false }],
        },
      });
      emit({ type: 'completed', finalText: '' });
    },
  });
  hub.dispatchMessage(room.id, { content: 'Help me choose', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));
  const lastMsg = repos.messages.listByRoom(room.id).at(-1)!;
  assert.equal(lastMsg.content, '');
  assert.equal(lastMsg.questions?.toolCallId, 'pq-1');
});

test('POST /api/rooms/:id/uploads persists text/binary files, serves safe raw/content, and allows attachment-only messages', async (t) => {
  const { app, repos, adapters, hub, store, config, workspacePath } = setup(t);

  // Verify legacy artifacts table migration adds mime_type column cleanly.
  config.dbPath = path.join(workspacePath, 'legacy-artifacts.db');
  const legacy = new Database(config.dbPath);
  legacy.exec(`CREATE TABLE artifacts (
    id TEXT PRIMARY KEY, room_id TEXT NOT NULL, task_id TEXT NOT NULL, producer TEXT NOT NULL,
    type TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, file_path TEXT NOT NULL,
    byte_size INTEGER NOT NULL, created_at INTEGER NOT NULL
  );`);
  legacy.close();
  const migrated = initDatabase(config);
  const cols = migrated.pragma('table_info(artifacts)') as Array<{ name: string }>;
  assert.equal(cols.some((c) => c.name === 'mime_type'), true);
  const legacyRepos = createRepositories(migrated);
  const legacyRoom = legacyRepos.rooms.create({}, 'default-personal');
  const legacyStore = new ArtifactStore(config, legacyRepos.artifacts, new RoomEventBus());
  const attachment = legacyStore.saveBuffer({
    roomId: legacyRoom.id, taskId: 'user-upload', producer: 'user', type: 'uploaded_file',
    title: 'legacy.txt', summary: 'text', mimeType: 'text/plain', data: Buffer.from('legacy'),
  });
  const files = createArtifactRoutes(legacyRepos.artifacts, legacyStore);
  assert.equal((await files.request(`/${attachment.id}/raw`)).status, 200);
  assert.equal(legacyRepos.rooms.delete(legacyRoom.id), true);
  assert.equal(migrated.prepare('SELECT 1 FROM artifacts WHERE id = ?').get(attachment.id), undefined);
  assert.equal((await files.request(`/${attachment.id}/raw`)).status, 404);
  // A row orphaned before the upgrade must not be accessible by its previous id either.
  legacyRepos.artifacts.create(attachment);
  for (const suffix of ['', '/content', '/raw']) {
    assert.equal((await files.request(`/${attachment.id}${suffix}`)).status, 404);
  }
  migrated.close();

  const room = repos.rooms.create({ title: 'New session' }, 'default-personal');

  // Empty upload rejected
  const emptyForm = new FormData();
  const emptyRes = await app.request(`/api/rooms/${room.id}/uploads`, { method: 'POST', body: emptyForm });
  assert.equal(emptyRes.status, 400);

  // Upload text, PNG image, and SVG file
  const form = new FormData();
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  form.append('files', new File(['hello\nworld'], 'notes.ts', { type: '' }));
  form.append('files', new File([pngBytes], 'shot.png', { type: 'image/png' }));
  form.append('files', new File(['<svg><script>alert(1)</script></svg>'], 'icon.svg', { type: 'image/svg+xml' }));

  const uploadRes = await app.request(`/api/rooms/${room.id}/uploads`, {
    method: 'POST',
    body: form,
  });
  assert.equal(uploadRes.status, 201);
  const { artifacts: uploaded } = (await uploadRes.json()) as {
    artifacts: Array<{ id: string; title: string; type: string; mimeType?: string; producer: string }>;
  };
  assert.equal(uploaded.length, 3);
  const [txtArt, pngArt, svgArt] = uploaded;
  assert.equal(txtArt.type, 'uploaded_file');
  assert.equal(txtArt.producer, 'user');
  assert.equal(txtArt.mimeType, 'text/plain');
  assert.equal(pngArt.mimeType, 'image/png');
  assert.equal(svgArt.mimeType, 'image/svg+xml');

  // Text artifact returns text content; PNG returns isBinary=true
  const txtContent = (await (await app.request(`/api/artifacts/${txtArt.id}/content`)).json()) as {
    content: string;
    isBinary: boolean;
  };
  assert.equal(txtContent.isBinary, false);
  assert.equal(txtContent.content, 'hello\nworld');

  const pngContent = (await (await app.request(`/api/artifacts/${pngArt.id}/content`)).json()) as {
    content: string;
    isBinary: boolean;
  };
  assert.equal(pngContent.isBinary, true);
  assert.equal(pngContent.content, '');

  // Raw route serves PNG inline and SVG as attachment with nosniff
  const pngRaw = await app.request(`/api/artifacts/${pngArt.id}/raw`);
  assert.equal(pngRaw.status, 200);
  assert.equal(pngRaw.headers.get('content-type'), 'image/png');
  assert.match(pngRaw.headers.get('content-disposition') ?? '', /^inline;/);
  assert.equal(pngRaw.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await pngRaw.arrayBuffer()), pngBytes);

  const svgRaw = await app.request(`/api/artifacts/${svgArt.id}/raw`);
  assert.equal(svgRaw.status, 200);
  assert.match(svgRaw.headers.get('content-disposition') ?? '', /^attachment;/);
  assert.equal(svgRaw.headers.get('x-content-type-options'), 'nosniff');

  // Attachment-only message (empty content) succeeds and auto-titles room
  let seenInputIds: string[] = [];
  let seenPrompt = '';
  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async ({ task, inputArtifacts, emit }) => {
      seenPrompt = task.prompt;
      seenInputIds = inputArtifacts.map((a) => a.id);
      emit({ type: 'completed', finalText: 'Analyzed image' });
    },
  });

  const sendRes = await app.request(`/api/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '', inputArtifactIds: [pngArt.id] }),
  });
  assert.equal(sendRes.status, 201);
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  assert.deepEqual(seenInputIds, [pngArt.id]);
  assert.match(seenPrompt, /请查看并分析我附加的文件/);
  assert.equal(repos.rooms.getById(room.id)?.title, '文件：shot.png');
  const msgs = repos.messages.listByRoom(room.id);
  assert.equal(msgs[0].senderType, 'user');
  assert.deepEqual(msgs[0].artifactIds, [pngArt.id]);
  void store;
});

test('RoomHub tracks interleaved segments across streaming & DB persistence and emits approval status', async (t) => {
  const { repos, adapters, bus, hub, workspacePath, config } = setup(t);
  config.dbPath = path.join(workspacePath, 'interleaved.db');
  const db2 = initDatabase(config);
  const repos2 = createRepositories(db2);
  const bus2 = new RoomEventBus();
  const store2 = new ArtifactStore(config, repos2.artifacts, bus2);
  const gate2 = new ApprovalGate(repos2.approvals, bus2, 5000);
  const adapters2 = new AdapterRegistry();
  const hub2 = new RoomHub(repos2, bus2, gate2, store2, adapters2);

  const room = repos2.rooms.create({ title: 'Interleaved', workspacePath, participants: ['agy'] }, 'default-personal');
  const events: RoomStreamEvent[] = [];
  bus2.subscribe(room.id, (evt) => events.push(evt));

  let liveDraftSnapshot: ReturnType<typeof hub2.getDraft>;
  let approvalDraftSnapshot: ReturnType<typeof hub2.getDraft>;

  adapters2.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit, requestApproval }) => {
      emit({ type: 'reasoning_delta', delta: 'First thought' });
      await delay(10);
      emit({ type: 'text_delta', delta: 'Checking files...' });
      emit({ type: 'tool_start', toolCallId: 't1', toolName: 'run_command', input: { CommandLine: 'ls' } });
      const approvalPromise = requestApproval({
        roomId: room.id,
        taskId: repos2.tasks.listByRoom(room.id, 1)[0].id,
        agent: 'agy',
        toolName: 'run_command',
        description: 'ls',
        payload: { command: 'ls' },
      });
      await t.waitFor(() => {
        const pending = repos2.approvals.listPending(room.id);
        assert.equal(pending.length, 1);
      });
      approvalDraftSnapshot = hub2.getDraft(room.id);
      const [pendingApproval] = repos2.approvals.listPending(room.id);
      gate2.resolve(pendingApproval.id, true);
      assert.equal(await approvalPromise, true);
      emit({ type: 'tool_end', toolCallId: 't1', toolName: 'run_command', outputSummary: 'ok', isError: false });
      liveDraftSnapshot = hub2.getDraft(room.id);
      emit({ type: 'reasoning_delta', delta: 'Second thought' });
      await delay(10);
      emit({ type: 'text_delta', delta: 'All done.' });
      emit({ type: 'completed', finalText: 'Checking files...All done.' });
    },
  });

  hub2.dispatchMessage(room.id, { content: '@agy check', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub2.isRoomBusy(room.id)));

  assert.equal(approvalDraftSnapshot?.status, 'waiting_approval');
  assert.match(approvalDraftSnapshot?.statusDetail ?? '', /等待审批 run_command/);
  assert.equal(liveDraftSnapshot?.status, 'running');
  assert.equal(liveDraftSnapshot?.statusDetail, undefined);
  assert.deepEqual(
    liveDraftSnapshot?.segments?.map((s) => s.type),
    ['reasoning', 'text', 'tools'],
  );

  const statusEvents = events.filter((e) => e.type === 'agent_event' && e.event.type === 'status');
  assert.equal(statusEvents.length, 2);

  db2.close();

  const reopened = initDatabase(config);
  t.after(() => reopened.close());
  const persisted = createRepositories(reopened).messages.listByRoom(room.id).at(-1)!;
  assert.equal(persisted.content, 'Checking files...\n\nAll done.');
  assert.equal(persisted.reasoning, 'First thought\n\nSecond thought');
  assert.equal(persisted.segments?.length, 5);
  assert.deepEqual(
    persisted.segments?.map((s) => s.type),
    ['reasoning', 'text', 'tools', 'reasoning', 'text'],
  );
  assert.equal(persisted.segments?.[0].type === 'reasoning' && persisted.segments[0].startedAt, undefined);
  assert.ok(persisted.segments?.[0].type === 'reasoning' && persisted.segments[0].durationMs >= 5);
  assert.equal(persisted.segments?.[1].type === 'text' && persisted.segments[1].content, 'Checking files...');
  assert.equal(persisted.segments?.[2].type === 'tools' && persisted.segments[2].calls[0].status, 'completed');
  assert.equal(persisted.segments?.[4].type === 'text' && persisted.segments[4].content, 'All done.');

  void repos;
  void adapters;
  void bus;
  void hub;
});

test('failed edits and rollbacks preserve history, tasks, room state and the event stream', async (t) => {
  const { db, repos, adapters, bus, hub, request, workspacePath } = setup(t);
  const folder = path.join(workspacePath, 'moved');
  fs.mkdirSync(folder);
  const room = repos.rooms.create({ workspacePath: folder }, 'default-personal');
  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => emit({ type: 'completed', finalText: 'response' }),
  });
  for (const content of ['first', 'second']) {
    hub.dispatchMessage(room.id, { content, inputArtifactIds: [] });
    await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  }
  const messages = repos.messages.listByRoom(room.id);
  const tasks = repos.tasks.listByRoom(room.id);
  const before = repos.rooms.getById(room.id);
  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (e) => events.push(e));
  const edit = () => request(`rooms/${room.id}/messages/${messages[0].id}/edit`, { content: 'edited' });
  const unchanged = () => {
    assert.deepEqual(repos.messages.listByRoom(room.id), messages);
    assert.deepEqual(repos.tasks.listByRoom(room.id), tasks);
    assert.deepEqual(repos.rooms.getById(room.id), before);
    assert.equal(hub.isRoomBusy(room.id), false);
    assert.deepEqual(events, []);
  };
  fs.rmdirSync(folder);
  assert.equal((await edit()).status, 400);
  unchanged();
  fs.mkdirSync(folder);
  db.exec("CREATE TRIGGER reject_task BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'insert failed'); END");
  assert.equal((await edit()).status, 400);
  unchanged();
  db.exec("CREATE TRIGGER reject_delete BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT, 'delete failed'); END");
  assert.throws(() => hub.rollbackMessage(room.id, messages[0].id), /delete failed/);
  unchanged();
});

test('task setup failure while saving overflow leaves the room usable', async (t) => {
  const { repos, hub, store, adapters } = setup(t);
  const room = repos.rooms.create({}, 'default-personal');
  repos.messages.create({
    roomId: room.id, senderType: 'user', senderName: 'u', content: 'x'.repeat(17000), artifactIds: [],
  });
  const save = t.mock.method(store, 'save', () => { throw new Error('overflow save failed'); });
  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => emit({ type: 'completed', finalText: 'ok' }),
  });
  const send = () => hub.dispatchMessage(room.id, { content: 'hello', inputArtifactIds: [] }).task;
  const failed = send();
  await t.waitFor(() => assert.equal(hub.hasActiveTasks(), false));
  assert.equal(repos.tasks.getById(failed.id)?.status, 'failed');
  assert.match(repos.tasks.getById(failed.id)?.error ?? '', /overflow save failed/);
  save.mock.restore();
  const retry = send();
  await t.waitFor(() => assert.equal(hub.hasActiveTasks(), false));
  assert.equal(repos.tasks.getById(retry.id)?.status, 'completed');
});

for (const fault of ['message', 'task', 'sdk abort']) {
  test(`failed completion (${fault}) never publishes success or starts the next turn`, async (t) => {
    const { db, repos, hub, adapters, bus } = setup(t);
    const room = repos.rooms.create({}, 'default-personal');
    const events: RoomStreamEvent[] = [];
    bus.subscribe(room.id, (e) => events.push(e));
    if (fault === 'message') {
      db.exec(`CREATE TRIGGER fail_message BEFORE INSERT ON messages WHEN NEW.sender_type = 'personal'
        BEGIN SELECT RAISE(ABORT, 'message failed'); END`);
    } else if (fault === 'task') {
      db.exec(`CREATE TRIGGER fail_completion BEFORE UPDATE ON tasks WHEN NEW.status = 'completed'
        BEGIN SELECT RAISE(ABORT, 'status failed'); END`);
    }
    adapters.register(new PersonalAgentAdapter({
      resolveModel: () => new MockLanguageModelV4(),
      streamText: () => ({
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'answer', text: 'partial' } as never;
          if (fault === 'sdk abort') yield { type: 'abort' } as never;
        })(),
      }),
    }));
    const { task } = hub.dispatchMessage(room.id, { content: 'first', inputArtifactIds: [] });
    hub.enqueueMessage(room.id, { content: 'second', inputArtifactIds: [] });
    await t.waitFor(() => assert.equal(hub.hasActiveTasks(), false));
    assert.equal(repos.tasks.getById(task.id)?.status, 'failed');
    assert.equal(repos.tasks.listByRoom(room.id).length, 1);
    assert.equal(hub.listQueuedMessages(room.id).length, 1);
    assert.equal(events.some((e) => e.type === 'agent_event' && e.event.type === 'completed'), false);
    assert.equal(events.some((e) => e.type === 'task_updated' && e.task.status === 'completed'), false);
    const replies = repos.messages.listByRoom(room.id).filter((m) => m.senderType === 'personal');
    assert.deepEqual(replies.map((m) => m.content), fault === 'message' ? [] : ['partial']);
  });
}

test('POST rollback and edit truncate subsequent turns, preserve artifacts/session, and guard active/invalid runs', async (t) => {
  const { repos, adapters, bus, hub, app, store, workspacePath } = setup(t);
  const room = repos.rooms.create({ title: 'RollbackEdit', workspacePath, participants: ['personal', 'agy'] }, 'default-personal');

  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  let holdRun: (() => void) | undefined;
  let seenInputs: string[][] = [];

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ task, inputArtifacts, emit }) => {
      emit({ type: 'session_bound', externalSessionId: 'agy-sess-1' });
      seenInputs.push(inputArtifacts.map((a) => a.id));
      if (task.prompt === 'hold') {
        await new Promise<void>((resolve) => {
          holdRun = resolve;
        });
      }
      if (task.prompt === 'fail-turn') {
        throw new Error('boom');
      }
      emit({ type: 'completed', finalText: `reply:${task.prompt}` });
    },
  });

  const attachment = store.saveBuffer({
    roomId: room.id,
    taskId: 'user-upload',
    producer: 'user',
    type: 'uploaded_file',
    title: 'note.txt',
    summary: 'text/plain · 2 B',
    mimeType: 'text/plain',
    originalFilename: 'note.txt',
    data: Buffer.from('hi'),
  });

  // Turn 1 (preserved)
  const t1Res = await app.request(`/api/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'turn1', targetAgent: 'agy', inputArtifactIds: [] }),
  });
  assert.equal(t1Res.status, 201);
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  // Turn 2 (with attachment, fails)
  const t2Res = await app.request(`/api/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'fail-turn', targetAgent: 'agy', inputArtifactIds: [attachment.id] }),
  });
  assert.equal(t2Res.status, 201);
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  const beforeMsgs = repos.messages.listByRoom(room.id);
  assert.equal(beforeMsgs.length, 4);
  const [, t1Assistant, t2User, t2Err] = beforeMsgs;

  // Non-user message cannot be rolled back
  const nonUserRes = await app.request(`/api/rooms/${room.id}/messages/${t1Assistant.id}/rollback`, {
    method: 'POST',
  });
  assert.equal(nonUserRes.status, 400);

  // Invalid empty edit when target has no attachments must pre-validate without deleting messages
  const t1User = beforeMsgs[0];
  const badEditRes = await app.request(`/api/rooms/${room.id}/messages/${t1User.id}/edit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '   ' }),
  });
  assert.equal(badEditRes.status, 400);
  assert.equal(repos.messages.listByRoom(room.id).length, 4);

  // Edit Turn 2 user message: preserves attachment and targetAgent, rolls back Turn 2 & system error, resends
  const editRes = await app.request(`/api/rooms/${room.id}/messages/${t2User.id}/edit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'edited-turn2' }),
  });
  assert.equal(editRes.status, 201);
  const editBody = (await editRes.json()) as {
    removedIds: string[];
    userMessage: { id: string; content: string; targetAgent?: string; artifactIds: string[] };
  };
  assert.deepEqual(editBody.removedIds, [t2User.id, t2Err.id]);
  assert.equal(editBody.userMessage.content, 'edited-turn2');
  assert.equal(editBody.userMessage.targetAgent, 'agy');
  assert.deepEqual(editBody.userMessage.artifactIds, [attachment.id]);
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  const afterEditMsgs = repos.messages.listByRoom(room.id);
  assert.equal(afterEditMsgs.length, 4);
  assert.equal(afterEditMsgs[0].id, t1User.id);
  assert.equal(afterEditMsgs[3].content, 'reply:edited-turn2');
  assert.deepEqual(seenInputs.at(-1), [attachment.id]);
  assert.equal(
    repos.tasks.getLatestExternalSessionId(room.id, 'agy', workspacePath),
    'agy-sess-1',
  );

  // Busy guard returns 409
  await app.request(`/api/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'hold', targetAgent: 'agy', inputArtifactIds: [] }),
  });
  await t.waitFor(() => assert.ok(holdRun !== undefined));
  const busyRes = await app.request(`/api/rooms/${room.id}/messages/${editBody.userMessage.id}/rollback`, {
    method: 'POST',
  });
  assert.equal(busyRes.status, 409);
  holdRun!();
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  // Rollback Turn 2 returns original message + attachments and truncates Turn 2 & Turn 3
  const rollbackRes = await app.request(`/api/rooms/${room.id}/messages/${editBody.userMessage.id}/rollback`, {
    method: 'POST',
  });
  assert.equal(rollbackRes.status, 200);
  const rollbackBody = (await rollbackRes.json()) as {
    message: { id: string; content: string; artifactIds: string[] };
    removedIds: string[];
  };
  assert.equal(rollbackBody.message.id, editBody.userMessage.id);
  assert.equal(rollbackBody.message.content, 'edited-turn2');
  assert.deepEqual(rollbackBody.message.artifactIds, [attachment.id]);
  assert.equal(rollbackBody.removedIds.length, 4);
  assert.deepEqual(
    repos.messages.listByRoom(room.id).map((m) => m.id),
    [t1User.id, t1Assistant.id],
  );
  assert.equal(events.filter((e) => e.type === 'messages_truncated').length, 2);
});

test('advanceDraft handles tool_output append/replace/tail-truncation, steps_updated, and clean persisted toolCalls', async (t) => {
  const { advanceDraft, MAX_TOOL_OUTPUT_CHARS, startDraft } = await import('@l2y/shared');
  const { repos, adapters, hub, workspacePath } = setup(t);

  const initial = startDraft({
    id: 't-draft',
    roomId: 'r-draft',
    agent: 'agy',
    workspacePath,
    prompt: 'build',
    inputArtifactIds: [],
    status: 'running',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
  });

  let draft = advanceDraft(initial, {
    type: 'steps_updated',
    steps: [
      { title: 'Edit file', status: 'done' },
      { title: 'Run build', status: 'in_progress' },
    ],
  }, 1050);
  assert.deepEqual(draft.steps, [
    { title: 'Edit file', status: 'done' },
    { title: 'Run build', status: 'in_progress' },
  ]);

  draft = advanceDraft(draft, {
    type: 'tool_start',
    toolCallId: 'c1',
    toolName: 'run_command',
    input: { CommandLine: 'makepkg -f', WaitMsBeforeAsync: 10000, toolSummary: 'Build package' },
  }, 1100);
  assert.equal(draft.toolCalls[0].startedAt, 1100);
  assert.equal(draft.toolCalls[0].inputSummary, 'Build package · makepkg -f');

  draft = advanceDraft(draft, {
    type: 'tool_output',
    toolCallId: 'c1',
    toolName: 'run_command',
    output: 'part-1\r\n',
    mode: 'append',
  }, 1200);
  assert.equal(draft.toolCalls[0].outputSummary, 'part-1\n');

  const bigTail = `${'A'.repeat(MAX_TOOL_OUTPUT_CHARS)}TAIL_OK`;
  draft = advanceDraft(draft, {
    type: 'tool_output',
    toolCallId: 'c1',
    toolName: 'run_command',
    output: bigTail,
    mode: 'replace',
  }, 1300);
  assert.match(draft.toolCalls[0].outputSummary ?? '', /^\.\.\. \(前 7 字符已省略\)\n/);
  assert.ok(draft.toolCalls[0].outputSummary?.endsWith('TAIL_OK'));

  draft = advanceDraft(draft, {
    type: 'tool_end',
    toolCallId: 'c1',
    toolName: 'run_command',
    outputSummary: '',
    isError: false,
  }, 1500);
  assert.equal(draft.toolCalls[0].startedAt, 1100);
  assert.equal(draft.toolCalls[0].finishedAt, 1500);
  assert.ok(draft.toolCalls[0].outputSummary?.endsWith('TAIL_OK'));

  // RoomHub persistence strips streaming timestamps from ChatMessage.toolCalls
  const room = repos.rooms.create({ title: 'PersistClean', workspacePath, participants: ['agy'] }, 'default-personal');
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'tool_start', toolCallId: 'k1', toolName: 'run_command', input: { CommandLine: 'echo hi' } });
      emit({ type: 'tool_output', toolCallId: 'k1', toolName: 'run_command', output: 'hi\n', mode: 'append' });
      emit({ type: 'tool_end', toolCallId: 'k1', toolName: 'run_command', outputSummary: 'hi', isError: false });
      emit({ type: 'completed', finalText: 'done' });
    },
  });
  hub.dispatchMessage(room.id, { content: '@agy run', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  const persisted = repos.messages.listByRoom(room.id).at(-1)!;
  assert.deepEqual(persisted.toolCalls, [
    { toolCallId: 'k1', toolName: 'run_command', status: 'completed', inputSummary: 'echo hi', outputSummary: 'hi' },
  ]);
});

test('queued messages drain FIFO before a handoff, which waits for explicit single-use resume', async (t) => {
  const { repos, adapters, bus, hub, app, store, workspacePath } = setup(t);
  const room = repos.rooms.create(
    { title: 'QueueDrain', workspacePath, participants: ['personal', 'codex', 'agy'] },
    'default-personal',
  );

  const attachment = store.saveBuffer({
    roomId: room.id,
    taskId: 'user-upload',
    producer: 'user',
    type: 'uploaded_file',
    title: 'spec.txt',
    summary: 'text/plain · 4 B',
    mimeType: 'text/plain',
    originalFilename: 'spec.txt',
    data: Buffer.from('spec'),
  });

  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  let releaseFirst!: () => void;
  const firstReady = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let handoffSeen = false;

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ task, inputArtifacts, emit }) => {
      if (task.prompt === '@codex start') {
        await firstReady;
        emit({ type: 'completed', finalText: 'codex-done\n@agy handoff-step' });
        return;
      }
      emit({
        type: 'completed',
        finalText: `codex-reply:${task.prompt}:${inputArtifacts.map((a) => a.id).join(',')}`,
      });
    },
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ task, inputArtifacts, emit }) => {
      if (task.handoff) {
        handoffSeen = true;
        emit({ type: 'completed', finalText: 'agy-handoff-done' });
        return;
      }
      emit({
        type: 'completed',
        finalText: `agy-reply:${task.prompt}:${inputArtifacts.map((a) => a.id).join(',')}`,
      });
    },
  });

  hub.dispatchMessage(room.id, { content: '@codex start', inputArtifactIds: [] });

  const q1Res = await app.request(`/api/rooms/${room.id}/queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      content: 'follow-up 1',
      targetAgent: 'codex',
      inputArtifactIds: [attachment.id],
    }),
  });
  assert.equal(q1Res.status, 201);
  const q1Body = (await q1Res.json()) as { queued: boolean; queuedMessage: { id: string } };
  assert.equal(q1Body.queued, true);

  const q2Res = await app.request(`/api/rooms/${room.id}/queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      content: '@agy follow-up 2',
      inputArtifactIds: [],
    }),
  });
  assert.equal(q2Res.status, 201);
  const q2Body = (await q2Res.json()) as { queued: boolean; queuedMessage: { id: string } };
  assert.equal(q2Body.queued, true);

  const listRes = await app.request(`/api/rooms/${room.id}/queue`);
  assert.equal(listRes.status, 200);
  const listed = (await listRes.json()) as {
    queuedMessages: Array<{ id: string; content: string; targetAgent?: string; inputArtifactIds: string[] }>;
  };
  assert.deepEqual(
    listed.queuedMessages.map((q) => [q.id, q.content, q.targetAgent, q.inputArtifactIds]),
    [
      [q1Body.queuedMessage.id, 'follow-up 1', 'codex', [attachment.id]],
      [q2Body.queuedMessage.id, '@agy follow-up 2', 'agy', []],
    ],
  );

  releaseFirst();
  await t.waitFor(() => {
    assert.equal(hub.isRoomBusy(room.id), false);
    assert.equal(hub.listQueuedMessages(room.id).length, 0);
  });

  assert.equal(handoffSeen, false);
  const url = `/api/rooms/${room.id}/handoffs`;
  const paused = repos.tasks.pausedHandoffs(room.id);
  assert.equal(paused.length, 1);
  assert.equal(paused[0].reason, 'queue');
  assert.deepEqual(await (await app.request(url)).json(), { paused });
  const resume = `${url}/${paused[0].handoff.sourceTaskId}/resume`;
  assert.equal((await app.request(resume, { method: 'POST' })).status, 201);
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  assert.equal((await app.request(resume, { method: 'POST' })).status, 409);
  assert.deepEqual(repos.tasks.pausedHandoffs(room.id), []);
  assert.equal(handoffSeen, true);
  assert.deepEqual(
    repos.messages.listByRoom(room.id).map((m) => [m.senderType, m.content, m.artifactIds]),
    [
      ['user', '@codex start', []],
      ['codex', 'codex-done\n@agy handoff-step', []],
      ['user', 'follow-up 1', [attachment.id]],
      ['codex', `codex-reply:follow-up 1:${attachment.id}`, []],
      ['user', '@agy follow-up 2', []],
      ['agy', 'agy-reply:@agy follow-up 2:', []],
      ['agy', 'agy-handoff-done', []],
    ],
  );

  const queueUpdates = events.filter(
    (e): e is Extract<RoomStreamEvent, { type: 'queue_updated' }> => e.type === 'queue_updated',
  );
  assert.deepEqual(
    queueUpdates.map((e) => e.queuedMessages.length),
    [1, 2, 1, 0],
  );
});

test('queued messages pause auto-drain on cancel, failure, and questions_asked', async (t) => {
  const { repos, adapters, hub, workspacePath } = setup(t);
  const room = repos.rooms.create(
    { title: 'QueuePause', workspacePath, participants: ['agy'] },
    'default-personal',
  );

  let releaseHold!: () => void;
  let mode: 'hold' | 'fail' | 'question' = 'hold';
  let executedPrompts: string[] = [];

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {
      releaseHold?.();
    },
    run: async ({ task, emit }) => {
      executedPrompts.push(task.prompt);
      if (mode === 'hold') {
        await new Promise<void>((resolve) => {
          releaseHold = resolve;
        });
        return;
      }
      if (mode === 'fail') {
        throw new Error('simulated failure');
      }
      emit({
        type: 'questions_asked',
        prompt: {
          toolCallId: 'q_pause',
          questions: [{ question: 'Proceed?', options: ['Yes', 'No'], isMultiSelect: false }],
        },
      });
      emit({ type: 'completed', finalText: 'Waiting for answer' });
    },
  });

  // 1. Cancel pauses queue
  const { task: cancelledTask } = hub.dispatchMessage(room.id, { content: '@agy hold', inputArtifactIds: [] });
  const enqueued = hub.enqueueMessage(room.id, { content: '@agy queued-item', inputArtifactIds: [] });
  assert.equal(enqueued.queued, true);
  await hub.cancelTask(cancelledTask.id);
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  assert.equal(hub.listQueuedMessages(room.id).length, 1);

  // 2. Failure pauses queue
  mode = 'fail';
  hub.dispatchMessage(room.id, { content: '@agy trigger-fail', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  assert.equal(hub.listQueuedMessages(room.id).length, 1);

  // 3. questions_asked pauses queue
  mode = 'question';
  hub.dispatchMessage(room.id, { content: '@agy trigger-question', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  assert.equal(hub.listQueuedMessages(room.id).length, 1);
  assert.equal(executedPrompts.includes('@agy queued-item'), false);
});

test('queue routes handle idle immediate dispatch, edit validation/mentions, delete, and 404 guards', async (t) => {
  const { repos, adapters, hub, app, store, workspacePath } = setup(t);
  const room = repos.rooms.create(
    { title: 'QueueCrud', workspacePath, participants: ['personal', 'codex', 'agy'] },
    'default-personal',
  );

  const attachment = store.saveBuffer({
    roomId: room.id,
    taskId: 'user-upload',
    producer: 'user',
    type: 'uploaded_file',
    title: 'patch.diff',
    summary: 'text/plain · 5 B',
    mimeType: 'text/plain',
    originalFilename: 'patch.diff',
    data: Buffer.from('patch'),
  });

  let releaseHold!: () => void;
  const holdReady = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ task, emit }) => {
      if (task.prompt === '@agy hold') {
        await holdReady;
      }
      emit({ type: 'completed', finalText: `ok:${task.prompt}` });
    },
  });
  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ task, emit }) => {
      emit({ type: 'completed', finalText: `codex:${task.prompt}` });
    },
  });

  // Idle queue POST dispatches immediately
  const idleRes = await app.request(`/api/rooms/${room.id}/queue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '@agy immediate', inputArtifactIds: [] }),
  });
  assert.equal(idleRes.status, 201);
  const idleBody = (await idleRes.json()) as { queued: boolean; task?: { id: string } };
  assert.equal(idleBody.queued, false);
  assert.ok(idleBody.task?.id);
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  // Start holding task and queue 3 messages
  const { task: holdTask } = hub.dispatchMessage(room.id, { content: '@agy hold', inputArtifactIds: [] });
  const q1 = ((await (
    await app.request(`/api/rooms/${room.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'check code', targetAgent: 'codex', inputArtifactIds: [] }),
    })
  ).json()) as { queuedMessage: { id: string } }).queuedMessage;
  const q2 = ((await (
    await app.request(`/api/rooms/${room.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '@codex lint repo', inputArtifactIds: [] }),
    })
  ).json()) as { queuedMessage: { id: string } }).queuedMessage;
  const q3 = ((await (
    await app.request(`/api/rooms/${room.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '', inputArtifactIds: [attachment.id] }),
    })
  ).json()) as { queuedMessage: { id: string } }).queuedMessage;

  // Empty edit rejected without attachments
  const badPatch = await app.request(`/api/rooms/${room.id}/queue/${q1.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '   ' }),
  });
  assert.equal(badPatch.status, 400);

  // Empty edit allowed when attachment exists
  const okAttachPatch = await app.request(`/api/rooms/${room.id}/queue/${q3.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '   ' }),
  });
  assert.equal(okAttachPatch.status, 200);

  // Preserves switcher targetAgent when no @mention prefix changed
  const keepTargetRes = await app.request(`/api/rooms/${room.id}/queue/${q1.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'check code carefully' }),
  });
  assert.equal(keepTargetRes.status, 200);
  const keepTarget = ((await keepTargetRes.json()) as { queuedMessage: { targetAgent?: string; content: string } })
    .queuedMessage;
  assert.equal(keepTarget.targetAgent, 'codex');
  assert.equal(keepTarget.content, 'check code carefully');

  // Updates targetAgent when @agy prefix is added
  const mentionSwitchRes = await app.request(`/api/rooms/${room.id}/queue/${q1.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '@agy inspect ui' }),
  });
  assert.equal(mentionSwitchRes.status, 200);
  const switched = ((await mentionSwitchRes.json()) as { queuedMessage: { targetAgent?: string } }).queuedMessage;
  assert.equal(switched.targetAgent, 'agy');

  // Clears @codex prefix back to personal when edited out
  const clearPrefixRes = await app.request(`/api/rooms/${room.id}/queue/${q2.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'plain personal question' }),
  });
  assert.equal(clearPrefixRes.status, 200);
  const cleared = ((await clearPrefixRes.json()) as { queuedMessage: { targetAgent?: string } }).queuedMessage;
  assert.equal(cleared.targetAgent, 'personal');

  // Delete q3
  const delRes = await app.request(`/api/rooms/${room.id}/queue/${q3.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.deepEqual(
    hub.listQueuedMessages(room.id).map((q) => q.id),
    [q1.id, q2.id],
  );

  // 404 guards on missing queued item
  assert.equal(
    (
      await app.request(`/api/rooms/${room.id}/queue/missing-id`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'nope' }),
      })
    ).status,
    404,
  );
  assert.equal((await app.request(`/api/rooms/${room.id}/queue/missing-id`, { method: 'DELETE' })).status, 404);
  assert.equal(
    (await app.request(`/api/rooms/${room.id}/queue/missing-id/send-now`, { method: 'POST' })).status,
    404,
  );

  releaseHold();
  await hub.cancelTask(holdTask.id);
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
});

test('POST send-now cancels active task without draining others, promotes item, and restores position on dispatch failure', async (t) => {
  const { repos, adapters, hub, app, workspacePath } = setup(t);
  const disposableWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-disposable-ws-'));
  t.after(() => fs.rmSync(disposableWorkspace, { recursive: true, force: true }));

  const roomA = repos.rooms.create(
    { title: 'RoomA', workspacePath, participants: ['agy'] },
    'default-personal',
  );
  const roomDisposable = repos.rooms.create(
    { title: 'RoomDisposable', workspacePath: disposableWorkspace, participants: ['agy'] },
    'default-personal',
  );

  let holdFirstResolve: (() => void) | undefined;
  let holdSecondResolve: (() => void) | undefined;
  let holdDisposableResolve: (() => void) | undefined;
  const executionOrder: string[] = [];

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {
      holdFirstResolve?.();
      holdSecondResolve?.();
      holdDisposableResolve?.();
    },
    run: async ({ task, signal, emit }) => {
      executionOrder.push(task.prompt);
      if (task.prompt === '@agy initial-hold') {
        await new Promise<void>((resolve) => {
          holdFirstResolve = resolve;
        });
        return;
      }
      if (task.prompt === 'second queued') {
        await new Promise<void>((resolve) => {
          holdSecondResolve = resolve;
        });
        if (signal.aborted) return;
      }
      if (task.prompt === '@agy disposable-hold') {
        await new Promise<void>((resolve) => {
          holdDisposableResolve = resolve;
        });
        return;
      }
      emit({ type: 'completed', finalText: `done:${task.prompt}` });
    },
  });

  // 1. Start initial task in RoomA and queue q1 + q2
  hub.dispatchMessage(roomA.id, { content: '@agy initial-hold', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(holdFirstResolve !== undefined));

  const q1 = ((await (
    await app.request(`/api/rooms/${roomA.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'first queued', targetAgent: 'agy', inputArtifactIds: [] }),
    })
  ).json()) as { queuedMessage: { id: string } }).queuedMessage;

  const q2 = ((await (
    await app.request(`/api/rooms/${roomA.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'second queued', targetAgent: 'agy', inputArtifactIds: [] }),
    })
  ).json()) as { queuedMessage: { id: string } }).queuedMessage;

  // Promote q2 ahead of q1 via send-now
  const sendNowRes = await app.request(`/api/rooms/${roomA.id}/queue/${q2.id}/send-now`, {
    method: 'POST',
  });
  assert.equal(sendNowRes.status, 201);

  // q2 is running while q1 remains queued (not drained by initial-hold cancellation)
  await t.waitFor(() => assert.ok(holdSecondResolve !== undefined));
  assert.deepEqual(
    hub.listQueuedMessages(roomA.id).map((q) => q.id),
    [q1.id],
  );
  assert.deepEqual(executionOrder, ['@agy initial-hold', 'second queued']);

  // Complete q2 -> q1 auto-drains next
  holdSecondResolve!();
  await t.waitFor(() => {
    assert.equal(hub.isRoomBusy(roomA.id), false);
    assert.equal(hub.listQueuedMessages(roomA.id).length, 0);
  });
  assert.deepEqual(executionOrder, ['@agy initial-hold', 'second queued', 'first queued']);

  // 2. Restore original position if send-now fails due to missing workspace directory
  const { task: cancelHold } = hub.dispatchMessage(roomDisposable.id, {
    content: '@agy disposable-hold',
    inputArtifactIds: [],
  });
  await t.waitFor(() => assert.ok(holdDisposableResolve !== undefined));
  const p1 = ((await (
    await app.request(`/api/rooms/${roomDisposable.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'fail-first', targetAgent: 'agy', inputArtifactIds: [] }),
    })
  ).json()) as { queuedMessage: { id: string } }).queuedMessage;
  const p2 = ((await (
    await app.request(`/api/rooms/${roomDisposable.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'fail-second', targetAgent: 'agy', inputArtifactIds: [] }),
    })
  ).json()) as { queuedMessage: { id: string } }).queuedMessage;

  await hub.cancelTask(cancelHold.id);
  await t.waitFor(() => assert.equal(hub.isRoomBusy(roomDisposable.id), false));

  fs.rmSync(disposableWorkspace, { recursive: true, force: true });

  const failRes = await app.request(`/api/rooms/${roomDisposable.id}/queue/${p1.id}/send-now`, {
    method: 'POST',
  });
  assert.equal(failRes.status, 400);
  assert.deepEqual(
    hub.listQueuedMessages(roomDisposable.id).map((q) => [q.id, q.content]),
    [
      [p1.id, 'fail-first'],
      [p2.id, 'fail-second'],
    ],
  );
});

test('POST send-now uses native adapter steering without cancelling active task, handles 409 rejection, cross-agent fallback, and not_delivered safety net', async (t) => {
  const { repos, adapters, bus, hub, app, workspacePath } = setup(t);
  const room = repos.rooms.create(
    { title: 'SteerRoom', workspacePath, participants: ['personal', 'codex', 'agy'] },
    'default-personal',
  );

  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  let cancelCount = 0;
  let releaseHold!: () => void;
  let steerMode: 'accept' | 'reject' | 'not_delivered' = 'accept';
  let steeredPrompts: string[] = [];
  const executedTasks: Array<{ agent: string; prompt: string }> = [];

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {
      cancelCount++;
      releaseHold?.();
    },
    steer: async (_taskId, input) => {
      if (steerMode === 'reject') {
        return { steered: false, reason: '当前任务正在等待工具审批，请先处理审批后再引导当前任务。' };
      }
      steeredPrompts.push(input.prompt);
      if (steerMode === 'not_delivered') {
        return { steered: true, delivery: Promise.resolve('not_delivered') };
      }
      return { steered: true, delivery: Promise.resolve('delivered') };
    },
    run: async ({ task, signal, emit }) => {
      executedTasks.push({ agent: task.agent, prompt: task.prompt });
      if (task.prompt === '@agy long-run') {
        await new Promise<void>((resolve) => {
          releaseHold = resolve;
        });
        if (signal.aborted) return;
      }
      emit({ type: 'completed', finalText: `agy-done:${task.prompt}` });
    },
  });

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ task, emit }) => {
      executedTasks.push({ agent: task.agent, prompt: task.prompt });
      emit({ type: 'completed', finalText: `codex-done:${task.prompt}` });
    },
  });

  // 1. Steer active @agy task without cancelling it
  hub.dispatchMessage(room.id, { content: '@agy long-run', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(executedTasks.length, 1));

  const s1 = ((await (
    await app.request(`/api/rooms/${room.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'keep waiting', targetAgent: 'agy', inputArtifactIds: [] }),
    })
  ).json()) as { queuedMessage: { id: string } }).queuedMessage;

  const s2 = ((await (
    await app.request(`/api/rooms/${room.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'steer this turn', targetAgent: 'agy', inputArtifactIds: [] }),
    })
  ).json()) as { queuedMessage: { id: string } }).queuedMessage;

  const steerRes = await app.request(`/api/rooms/${room.id}/queue/${s2.id}/send-now`, { method: 'POST' });
  assert.equal(steerRes.status, 201);
  const steerBody = (await steerRes.json()) as { mode: string; userMessage: { id: string; taskId?: string } };
  assert.equal(steerBody.mode, 'steered');
  assert.equal(steerBody.userMessage.taskId, undefined);
  assert.equal(cancelCount, 0);
  assert.deepEqual(steeredPrompts, ['steer this turn']);
  assert.deepEqual(hub.listQueuedMessages(room.id).map((q) => q.id), [s1.id]);
  assert.ok(
    events.some(
      (e) =>
        e.type === 'draft_updated'
        && e.draft.statusDetail === '已引导当前任务（当前步骤后生效）',
    ),
  );

  // 2. Rejected steer while busy returns 409, keeps task alive, and leaves queue intact
  steerMode = 'reject';
  const rejectRes = await app.request(`/api/rooms/${room.id}/queue/${s1.id}/send-now`, { method: 'POST' });
  assert.equal(rejectRes.status, 409);
  assert.equal(cancelCount, 0);
  assert.deepEqual(hub.listQueuedMessages(room.id).map((q) => q.id), [s1.id]);

  // 3. Cross-agent target (@codex while @agy running) falls back to cancel + dispatch
  const codexQueued = ((await (
    await app.request(`/api/rooms/${room.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '@codex take over', inputArtifactIds: [] }),
    })
  ).json()) as { queuedMessage: { id: string } }).queuedMessage;

  const crossRes = await app.request(`/api/rooms/${room.id}/queue/${codexQueued.id}/send-now`, {
    method: 'POST',
  });
  assert.equal(crossRes.status, 201);
  const crossBody = (await crossRes.json()) as { mode: string };
  assert.equal(crossBody.mode, 'interrupted_and_dispatched');
  assert.equal(cancelCount, 1);

  await t.waitFor(() => {
    assert.equal(hub.isRoomBusy(room.id), false);
    assert.equal(hub.listQueuedMessages(room.id).length, 0);
  });
  // codex ran first after cross-agent send-now, then s1 drained after codex completed
  assert.deepEqual(
    executedTasks.map((item) => [item.agent, item.prompt]),
    [
      ['agy', '@agy long-run'],
      ['codex', '@codex take over'],
      ['agy', 'keep waiting'],
    ],
  );

  // 4. Undelivered steering safety net re-dispatches persisted userMessage once without duplicating it
  steerMode = 'not_delivered';
  executedTasks.length = 0;
  hub.dispatchMessage(room.id, { content: '@agy long-run', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(executedTasks.length, 1));

  const safetyQueued = ((await (
    await app.request(`/api/rooms/${room.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'safety follow-up', targetAgent: 'agy', inputArtifactIds: [] }),
    })
  ).json()) as { queuedMessage: { id: string } }).queuedMessage;

  const safetyRes = await app.request(`/api/rooms/${room.id}/queue/${safetyQueued.id}/send-now`, {
    method: 'POST',
  });
  assert.equal(safetyRes.status, 201);
  assert.equal(((await safetyRes.json()) as { mode: string }).mode, 'steered');

  releaseHold!();
  await t.waitFor(() => {
    assert.equal(hub.isRoomBusy(room.id), false);
    assert.equal(executedTasks.length, 2);
  });

  assert.deepEqual(
    executedTasks.map((item) => item.prompt),
    ['@agy long-run', 'safety follow-up'],
  );
  const userFollowups = repos.messages
    .listByRoom(room.id)
    .filter((m) => m.senderType === 'user' && m.content === 'safety follow-up');
  assert.equal(userFollowups.length, 1);
});

test('POST send-now flushes pre-steer draft before steered user message, preserves running tool, and deduplicates final text', async (t) => {
  const { repos, adapters, bus, hub, app, workspacePath } = setup(t);
  const room = repos.rooms.create(
    { title: 'SteerChronologyRoom', workspacePath, participants: ['personal', 'agy'] },
    'default-personal',
  );

  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  let releaseAfterSteer!: () => void;
  let markWaitingForSteer!: () => void;
  const waitingForSteer = new Promise<void>((resolve) => {
    markWaitingForSteer = resolve;
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {
      releaseAfterSteer?.();
    },
    steer: async () => ({
      steered: true,
      delivery: Promise.resolve('delivered'),
    }),
    run: async ({ signal, emit }) => {
      emit({ type: 'reasoning_delta', delta: '分析需求中' });
      emit({ type: 'text_delta', delta: '我先看看怎么设计首页' });
      emit({
        type: 'tool_start',
        toolCallId: 'call_1',
        toolName: 'read_file',
        input: { Path: '/tmp/a' },
      });
      emit({
        type: 'tool_end',
        toolCallId: 'call_1',
        toolName: 'read_file',
        outputSummary: 'ok',
      });
      emit({
        type: 'tool_start',
        toolCallId: 'call_2',
        toolName: 'search_web',
        input: { query: 'hero ui' },
      });
      markWaitingForSteer();

      await new Promise<void>((resolve) => {
        releaseAfterSteer = resolve;
      });
      if (signal.aborted) return;

      emit({
        type: 'tool_end',
        toolCallId: 'call_2',
        toolName: 'search_web',
        outputSummary: 'ref found',
      });
      emit({ type: 'text_delta', delta: '好的，我找到了参考图。' });
      emit({ type: 'completed', finalText: '我先看看怎么设计首页好的，我找到了参考图。' });
    },
  });

  hub.dispatchMessage(room.id, { content: '@agy design hero', inputArtifactIds: [] });
  await waitingForSteer;

  const queued = ((await (
    await app.request(`/api/rooms/${room.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '你要找参考图给他', targetAgent: 'agy', inputArtifactIds: [] }),
    })
  ).json()) as { queuedMessage: { id: string } }).queuedMessage;

  const eventCountBeforeSteer = events.length;
  const steerRes = await app.request(`/api/rooms/${room.id}/queue/${queued.id}/send-now`, {
    method: 'POST',
  });
  assert.equal(steerRes.status, 201);
  assert.equal(((await steerRes.json()) as { mode: string }).mode, 'steered');

  // Immediately verify split-flush SSE event sequence and reset live draft
  const steerEvents = events.slice(eventCountBeforeSteer);
  const createdTypes = steerEvents.filter(
    (e): e is Extract<RoomStreamEvent, { type: 'message_created' }> => e.type === 'message_created',
  );
  assert.equal(createdTypes.length, 2);
  assert.equal(createdTypes[0].message.senderType, 'agy');
  assert.equal(createdTypes[0].message.content, '我先看看怎么设计首页');
  assert.equal(createdTypes[0].keepStreaming, true);
  assert.equal(createdTypes[1].message.senderType, 'user');
  assert.equal(createdTypes[1].message.content, '你要找参考图给他');
  assert.equal(createdTypes[1].keepStreaming, true);

  const draftEvt = steerEvents.find(
    (e): e is Extract<RoomStreamEvent, { type: 'draft_updated' }> => e.type === 'draft_updated',
  );
  assert.ok(draftEvt);
  assert.equal(draftEvt.draft.content, '');
  assert.equal(draftEvt.draft.reasoning, '');
  assert.equal(draftEvt.draft.statusDetail, '已引导当前任务（当前步骤后生效）');
  assert.deepEqual(
    draftEvt.draft.toolCalls.map((c) => [c.toolCallId, c.status]),
    [['call_2', 'running']],
  );

  releaseAfterSteer();
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  const timeline = repos.messages.listByRoom(room.id);
  assert.deepEqual(
    timeline.map((m) => [m.senderType, m.content]),
    [
      ['user', '@agy design hero'],
      ['agy', '我先看看怎么设计首页'],
      ['user', '你要找参考图给他'],
      ['agy', '好的，我找到了参考图。'],
    ],
  );
  assert.equal(timeline[1].reasoning, '分析需求中');
  assert.deepEqual(
    timeline[1].toolCalls?.map((c) => c.toolCallId),
    ['call_1'],
  );
  assert.deepEqual(
    timeline[3].toolCalls?.map((c) => c.toolCallId),
    ['call_2'],
  );
});

test('POST send-now skips creating empty trailing assistant message when post-steer adds no output', async (t) => {
  const { repos, adapters, bus, hub, app, workspacePath } = setup(t);
  const room = repos.rooms.create(
    { title: 'SteerNoopTailRoom', workspacePath, participants: ['personal', 'agy'] },
    'default-personal',
  );

  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  let releaseAfterSteer!: () => void;
  let markWaitingForSteer!: () => void;
  const waitingForSteer = new Promise<void>((resolve) => {
    markWaitingForSteer = resolve;
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {
      releaseAfterSteer?.();
    },
    steer: async () => ({
      steered: true,
      delivery: Promise.resolve('delivered'),
    }),
    run: async ({ signal, emit }) => {
      emit({ type: 'text_delta', delta: '已经先回答了第一部分' });
      markWaitingForSteer();

      await new Promise<void>((resolve) => {
        releaseAfterSteer = resolve;
      });
      if (signal.aborted) return;

      emit({ type: 'completed', finalText: '已经先回答了第一部分' });
    },
  });

  hub.dispatchMessage(room.id, { content: '@agy start', inputArtifactIds: [] });
  await waitingForSteer;

  const queued = ((await (
    await app.request(`/api/rooms/${room.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '收到', targetAgent: 'agy', inputArtifactIds: [] }),
    })
  ).json()) as { queuedMessage: { id: string } }).queuedMessage;

  const steerRes = await app.request(`/api/rooms/${room.id}/queue/${queued.id}/send-now`, {
    method: 'POST',
  });
  assert.equal(steerRes.status, 201);

  releaseAfterSteer();
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  const timeline = repos.messages.listByRoom(room.id);
  assert.deepEqual(
    timeline.map((m) => [m.senderType, m.content]),
    [
      ['user', '@agy start'],
      ['agy', '已经先回答了第一部分'],
      ['user', '收到'],
    ],
  );
  assert.ok(events.some((e) => e.type === 'task_updated' && e.task.status === 'completed'));
});

test('stream draft reducer and Hub handle plan_exited upserts, ordering, trace preservation, and steer splitting', async (t) => {
  let draft = startDraft({
    id: 'task-plan',
    roomId: 'room-plan',
    agent: 'agy',
    workspacePath: '/tmp',
    prompt: 'make plan',
    inputArtifactIds: [],
    status: 'running',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
  });

  draft = advanceDraft(draft, { type: 'tool_start', toolCallId: 'c1', toolName: 'read_file', input: { Path: 'a.ts' } }, 1010);
  draft = advanceDraft(draft, { type: 'tool_end', toolCallId: 'c1', toolName: 'read_file', outputSummary: 'ok' }, 1020);
  draft = advanceDraft(draft, { type: 'plan_exited', toolCallId: 'p1', plan: '' }, 1030);
  draft = advanceDraft(draft, { type: 'plan_exited', toolCallId: 'p1', plan: '# Plan: Updated\n\nDetails' }, 1040);
  draft = advanceDraft(draft, { type: 'tool_start', toolCallId: 'c2', toolName: 'edit_file', input: { Path: 'a.ts' } }, 1050);
  draft = advanceDraft(draft, { type: 'tool_end', toolCallId: 'c2', toolName: 'edit_file', outputSummary: 'diff' }, 1060);

  assert.deepEqual(
    draft.toolCalls.map((c) => c.toolName),
    ['read_file', 'edit_file'],
  );
  assert.deepEqual(
    draft.segments?.map((s) => s.type),
    ['tools', 'plan_exit', 'tools'],
  );
  assert.deepEqual(draft.segments?.[1], {
    type: 'plan_exit',
    toolCallId: 'p1',
    plan: '# Plan: Updated\n\nDetails',
  });

  const finalized = finalizeDraftSegments(draft, 'All set', 1070);
  assert.deepEqual(
    finalized?.map((s) => s.type),
    ['tools', 'plan_exit', 'tools', 'text'],
  );

  // Plan-only trace before finalText should still preserve finalText via hasTrace
  let soloDraft = startDraft({
    id: 'task-plan-solo',
    roomId: 'room-plan',
    agent: 'agy',
    workspacePath: '/tmp',
    prompt: 'plan only',
    inputArtifactIds: [],
    status: 'running',
    round: 1,
    outputArtifactIds: [],
    startedAt: 2000,
  });
  soloDraft = advanceDraft(soloDraft, { type: 'plan_exited', toolCallId: 'p2', plan: '# Plan: Solo' }, 2010);
  const soloSegments = finalizeDraftSegments(soloDraft, 'Summary text', 2020);
  assert.deepEqual(soloSegments, [
    { type: 'plan_exit', toolCallId: 'p2', plan: '# Plan: Solo' },
    { type: 'text', content: 'Summary text' },
  ]);

  const split = splitDraftAtSteer(soloDraft, 2030);
  assert.deepEqual(split.flushed?.segments, [{ type: 'plan_exit', toolCallId: 'p2', plan: '# Plan: Solo' }]);
  assert.deepEqual(split.nextDraft.segments, []);

  // Hub end-to-end: turn that completes immediately after plan_exited does not emit empty-response placeholder
  const { repos, adapters, hub, workspacePath } = setup(t);
  const room = repos.rooms.create({ title: 'PlanOnlyTurn', workspacePath, participants: ['personal', 'agy'] }, 'default-personal');
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'plan_exited', toolCallId: 'call_hub_plan', plan: '# Plan: Hub\n\nBody' });
      emit({ type: 'completed', finalText: '' });
    },
  });

  hub.dispatchMessage(room.id, { content: '@agy plan', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  const persisted = repos.messages.listByRoom(room.id).at(-1)!;
  assert.equal(persisted.content, '');
  assert.equal(persisted.toolCalls, undefined);
  assert.deepEqual(persisted.segments, [
    { type: 'plan_exit', toolCallId: 'call_hub_plan', plan: '# Plan: Hub\n\nBody' },
  ]);
});

test('GET /api/rooms/:id/messages hydrates legacy exit_plan_mode tool calls from acp_messages', async (t) => {
  const { repos, app, workspacePath } = setup(t);
  const room = repos.rooms.create({ title: 'LegacyPlanHydration', workspacePath, participants: ['personal', 'agy'] }, 'default-personal');

  repos.acpMessages.append({
    roomId: room.id,
    taskId: 't-legacy-1',
    direction: 'in',
    method: 'session/update',
    sessionUpdate: 'tool_call',
    payload: {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_legacy_solo',
          name: 'exit_plan_mode',
          status: 'in_progress',
          rawInput: { plan: '# Plan: Legacy Solo\n\nFull markdown body' },
        },
      },
    },
  });
  repos.acpMessages.append({
    roomId: room.id,
    taskId: 't-legacy-2',
    direction: 'in',
    method: 'session/update',
    sessionUpdate: 'tool_call_update',
    payload: {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_legacy_mixed',
          name: 'exit_plan_mode',
          status: 'completed',
          args: { plan: '# Plan: Legacy Mixed\n\nStep A' },
        },
      },
    },
  });

  // 1. Solo exit_plan_mode in segments
  repos.messages.create({
    roomId: room.id,
    senderType: 'agy',
    senderName: 'Agy',
    content: 'Implemented!',
    toolCalls: [
      {
        toolCallId: 'call_legacy_solo',
        toolName: 'exit_plan_mode',
        status: 'completed',
        inputSummary: 'plan="# Plan: Legacy Solo…"',
        outputSummary: 'Run exit_plan_mode',
      },
    ],
    segments: [
      {
        type: 'tools',
        calls: [
          {
            toolCallId: 'call_legacy_solo',
            toolName: 'exit_plan_mode',
            status: 'completed',
            inputSummary: 'plan="# Plan: Legacy Solo…"',
            outputSummary: 'Run exit_plan_mode',
          },
        ],
      },
      { type: 'text', content: 'Implemented!' },
    ],
    taskId: 't-legacy-1',
    artifactIds: [],
  });

  // 2. Mixed read_file -> exit_plan_mode -> edit_file in one tools segment
  repos.messages.create({
    roomId: room.id,
    senderType: 'agy',
    senderName: 'Agy',
    content: 'Done',
    toolCalls: [
      { toolCallId: 'call_r1', toolName: 'read_file', status: 'completed' },
      { toolCallId: 'call_legacy_mixed', toolName: 'exit_plan_mode', status: 'completed' },
      { toolCallId: 'call_e1', toolName: 'edit_file', status: 'completed' },
    ],
    segments: [
      {
        type: 'tools',
        calls: [
          { toolCallId: 'call_r1', toolName: 'read_file', status: 'completed' },
          { toolCallId: 'call_legacy_mixed', toolName: 'exit_plan_mode', status: 'completed' },
          { toolCallId: 'call_e1', toolName: 'edit_file', status: 'completed' },
        ],
      },
      { type: 'text', content: 'Done' },
    ],
    taskId: 't-legacy-2',
    artifactIds: [],
  });

  // 3. Unsegmented legacy message with reasoning + exit_plan_mode
  repos.messages.create({
    roomId: room.id,
    senderType: 'agy',
    senderName: 'Agy',
    content: 'Old msg',
    reasoning: 'Old thinking',
    reasoningDurationMs: 500,
    toolCalls: [{ toolCallId: 'call_legacy_solo', toolName: 'exit_plan_mode', status: 'completed' }],
    taskId: 't-legacy-1',
    artifactIds: [],
  });

  const res = await app.request(`/api/rooms/${room.id}/messages`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { messages: ChatMessage[] };
  assert.equal(body.messages.length, 3);

  const [m1, m2, m3] = body.messages;
  assert.equal(m1.toolCalls, undefined);
  assert.deepEqual(m1.segments, [
    { type: 'plan_exit', toolCallId: 'call_legacy_solo', plan: '# Plan: Legacy Solo\n\nFull markdown body' },
    { type: 'text', content: 'Implemented!' },
  ]);

  assert.deepEqual(
    m2.toolCalls?.map((c) => c.toolCallId),
    ['call_r1', 'call_e1'],
  );
  assert.deepEqual(
    m2.segments?.map((s) => s.type),
    ['tools', 'plan_exit', 'tools', 'text'],
  );
  assert.deepEqual(m2.segments?.[1], {
    type: 'plan_exit',
    toolCallId: 'call_legacy_mixed',
    plan: '# Plan: Legacy Mixed\n\nStep A',
  });

  assert.equal(m3.toolCalls, undefined);
  assert.deepEqual(m3.segments, [
    { type: 'reasoning', content: 'Old thinking', durationMs: 500 },
    { type: 'plan_exit', toolCallId: 'call_legacy_solo', plan: '# Plan: Legacy Solo\n\nFull markdown body' },
    { type: 'text', content: 'Old msg' },
  ]);

  // Fast path skips getPlans when no legacy exit_plan_mode exists
  let called = false;
  const untouched = hydrateLegacyPlanExitMessages([m1], () => {
    called = true;
    return new Map();
  });
  assert.equal(called, false);
  assert.equal(untouched[0], m1);
});

test('tasks migration adds usage_json, backfills historical Agy usage from acp_messages once, and GET /api/rooms/:id/stats aggregates sessions and tokens', async (t) => {
  const { config, workspacePath } = setup(t);
  const otherWs = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-stats-other-ws-'));
  t.after(() => fs.rmSync(otherWs, { recursive: true, force: true }));

  // 1. Legacy database migration + Agy backfill from acp_messages
  config.dbPath = path.join(workspacePath, 'legacy-usage.db');
  const legacy = new Database(config.dbPath);
  legacy.exec(`
    CREATE TABLE rooms (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      default_persona_id TEXT NOT NULL,
      participants_json TEXT NOT NULL,
      auto_approve INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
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
    CREATE TABLE acp_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT,
      task_id TEXT,
      external_session_id TEXT,
      direction TEXT NOT NULL,
      method TEXT,
      session_update TEXT,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    INSERT INTO rooms VALUES ('r-legacy', 'Legacy Room', '${workspacePath.replaceAll("'", "''")}', 'default-personal', '["personal","codex","agy"]', 0, 100, 100);
    INSERT INTO tasks VALUES ('t-agy-legacy', 'r-legacy', 'agy', '${workspacePath.replaceAll("'", "''")}', 'hi', '[]', 'agy-ext-legacy', 'completed', 1, 'ok', NULL, '[]', 100, 200);
    INSERT INTO acp_messages (room_id, task_id, external_session_id, direction, method, session_update, payload_json, created_at)
    VALUES
      ('r-legacy', 't-agy-legacy', 'agy-ext-legacy', 'in', 'session/update', 'usage_update', '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-ext-legacy","update":{"sessionUpdate":"usage_update","used":25861,"size":1048576,"_meta":{"antigravity":{"turnUsage":{"inputTokens":3019,"outputTokens":599,"cachedReadTokens":22243,"cachedWriteTokens":0,"thoughtTokens":458,"totalTokens":25861}}}}}}', 150),
      ('r-legacy', 't-agy-legacy', 'agy-ext-legacy', 'in', NULL, NULL, '{"jsonrpc":"2.0","result":{"stopReason":"end_turn","usage":{"inputTokens":3019,"outputTokens":599,"cachedReadTokens":22243,"cachedWriteTokens":0,"thoughtTokens":458,"totalTokens":25861}},"id":5}', 190);
  `);
  legacy.close();

  const migratedDb = initDatabase(config);
  const migratedRepos = createRepositories(migratedDb);
  const backfilledTask = migratedRepos.tasks.getById('t-agy-legacy');
  assert.deepEqual(backfilledTask?.usage, {
    inputTokens: 25262,
    outputTokens: 599,
    totalTokens: 25861,
    cachedInputTokens: 22243,
    cacheWriteTokens: 0,
    reasoningTokens: 458,
    contextUsed: 25861,
    contextSize: 1048576,
  });
  migratedDb.close();

  // Re-opening must be idempotent and skip backfill cleanly
  const reopenedDb = initDatabase(config);
  const reopenedRepos = createRepositories(reopenedDb);
  assert.equal(reopenedRepos.settings.get('task_usage_backfilled_v1'), '1');
  assert.deepEqual(reopenedRepos.tasks.getById('t-agy-legacy')?.usage, backfilledTask?.usage);
  reopenedDb.close();

  // 2. Live RoomHub usage_updated persistence + GET /api/rooms/:id/stats
  const env = setup(t);
  assert.equal((await env.app.request('/api/rooms/missing-room/stats')).status, 404);

  const room = env.repos.rooms.create(
    { title: 'Stats Room', workspacePath: env.workspacePath, participants: ['personal', 'codex', 'agy'] },
    'default-personal',
  );

  // Older unrecorded personal task + older codex session in another workspace
  env.repos.tasks.create({
    id: 't-unrecorded',
    roomId: room.id,
    agent: 'personal',
    workspacePath: env.workspacePath,
    prompt: 'early',
    inputArtifactIds: [],
    status: 'completed',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
    finishedAt: 1100,
  });
  env.repos.tasks.create({
    id: 't-codex-old-ws',
    roomId: room.id,
    agent: 'codex',
    workspacePath: otherWs,
    prompt: 'old ws',
    inputArtifactIds: [],
    externalSessionId: 'codex-other-ws-1',
    usage: {
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 125,
      cachedInputTokens: 40,
      reasoningTokens: 5,
    },
    status: 'completed',
    round: 2,
    outputArtifactIds: [],
    startedAt: 2000,
    finishedAt: 2100,
  });

  env.adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'session_bound', externalSessionId: 'codex-curr-ws-1' });
      emit({
        type: 'usage_updated',
        usage: {
          inputTokens: 500,
          outputTokens: 100,
          totalTokens: 600,
          cachedInputTokens: 200,
          cacheWriteTokens: 10,
          reasoningTokens: 30,
        },
      });
      emit({ type: 'completed', finalText: 'codex done' });
    },
  });
  env.adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'session_bound', externalSessionId: 'agy-curr-ws-1' });
      emit({
        type: 'usage_updated',
        usage: {
          inputTokens: 1000,
          outputTokens: 200,
          totalTokens: 1200,
          cachedInputTokens: 700,
          cacheWriteTokens: 0,
          reasoningTokens: 50,
          contextUsed: 1200,
          contextSize: 1048576,
        },
      });
      emit({ type: 'completed', finalText: 'agy done' });
    },
  });

  env.hub.dispatchMessage(room.id, { content: '@codex check', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!env.hub.isRoomBusy(room.id)));

  env.hub.dispatchMessage(room.id, { content: '@agy check', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!env.hub.isRoomBusy(room.id)));

  const statsRes = await env.app.request(`/api/rooms/${room.id}/stats`);
  assert.equal(statsRes.status, 200);
  const { stats } = (await statsRes.json()) as {
    stats: import('@l2y/shared').RoomSessionStats;
  };

  assert.equal(stats.roomId, room.id);
  assert.equal(stats.externalSessions.codex?.sessionId, 'codex-curr-ws-1');
  assert.equal(stats.externalSessions.codex?.workspacePath, env.workspacePath);
  assert.equal(stats.externalSessions.agy?.sessionId, 'agy-curr-ws-1');
  assert.equal(stats.externalSessionHistory.length, 3);

  const { performance: totalsPerf, ...totalsCounts } = stats.totals;
  assert.deepEqual(totalsCounts, {
    taskCount: 4,
    recordedTaskCount: 3,
    inputTokens: 1600,
    outputTokens: 325,
    totalTokens: 1925,
    cachedInputTokens: 940,
    cacheWriteTokens: 10,
    reasoningTokens: 85,
  });
  assert.equal(totalsPerf?.turnCount, 4);
  assert.equal(totalsPerf?.measuredTaskCount, 2);
  assert.equal(totalsPerf?.stepCount, 2);
  assert.equal(totalsPerf?.cacheHitPercent, 58.8);

  const personalStats = stats.byAgent.find((a) => a.agent === 'personal')!;
  assert.equal(personalStats.taskCount, 1);
  assert.equal(personalStats.recordedTaskCount, 0);
  assert.equal(personalStats.totalTokens, 0);

  const codexStats = stats.byAgent.find((a) => a.agent === 'codex')!;
  assert.equal(codexStats.taskCount, 2);
  assert.equal(codexStats.recordedTaskCount, 2);
  assert.equal(codexStats.inputTokens, 600);
  assert.equal(codexStats.outputTokens, 125);
  assert.equal(codexStats.totalTokens, 725);

  const agyStats = stats.byAgent.find((a) => a.agent === 'agy')!;
  assert.equal(agyStats.taskCount, 1);
  assert.equal(agyStats.recordedTaskCount, 1);
  assert.equal(agyStats.latestContextUsed, 1200);
  assert.equal(agyStats.latestContextSize, 1048576);

  assert.equal(stats.recentTasks.length, 4);
  assert.equal(stats.recentTasks[0].agent, 'agy');
});

test('finalizePartialDraft closes reasoning, settles running tools, and returns null when empty', () => {
  const emptyDraft = startDraft({
    id: 't-empty',
    roomId: 'r1',
    agent: 'personal',
    workspacePath: '',
    prompt: 'hi',
    inputArtifactIds: [],
    status: 'running',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
  });
  assert.equal(finalizePartialDraft(emptyDraft, 1500), null);

  let draft = startDraft({
    id: 't-partial',
    roomId: 'r1',
    agent: 'personal',
    workspacePath: '/tmp/ws',
    prompt: 'check',
    inputArtifactIds: [],
    status: 'running',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
  });
  draft = advanceDraft(draft, { type: 'reasoning_delta', delta: 'Thinking step' }, 1100);
  draft = advanceDraft(
    draft,
    { type: 'tool_start', toolCallId: 'c1', toolName: 'read_file', input: { Path: 'a.ts' } },
    1200,
  );
  draft = advanceDraft(
    draft,
    { type: 'tool_end', toolCallId: 'c1', toolName: 'read_file', outputSummary: 'file body' },
    1250,
  );
  draft = advanceDraft(draft, { type: 'text_delta', delta: 'Partial answer' }, 1300);
  draft = advanceDraft(
    draft,
    { type: 'tool_start', toolCallId: 'c2', toolName: 'run_command', input: { CommandLine: 'pnpm test' } },
    1350,
  );
  draft = advanceDraft(
    draft,
    { type: 'tool_start', toolCallId: 'c3', toolName: 'search_text', input: { Query: 'foo' } },
    1360,
  );
  draft = advanceDraft(
    draft,
    { type: 'tool_output', toolCallId: 'c3', toolName: 'search_text', output: 'line 1', mode: 'replace' },
    1370,
  );
  // Active trailing reasoning stays open until finalizePartialDraft closes it
  draft = advanceDraft(draft, { type: 'reasoning_delta', delta: 'Wait' }, 1400);

  const partial = finalizePartialDraft(draft, 1600, {
    interruptedToolNote: '任务异常中断，工具未完成',
  });
  assert.ok(partial);
  assert.equal(partial.content, 'Partial answer');
  assert.equal(partial.reasoning, 'Thinking step\n\nWait');
  assert.equal(partial.reasoningDurationMs, 300);
  assert.equal(partial.toolCalls?.length, 3);
  assert.deepEqual(
    partial.toolCalls?.map((c) => [c.toolCallId, c.status, c.outputSummary]),
    [
      ['c1', 'completed', 'file body'],
      ['c2', 'error', '任务异常中断，工具未完成'],
      ['c3', 'error', 'line 1'],
    ],
  );
  assert.deepEqual(
    partial.segments?.map((s) => s.type),
    ['reasoning', 'tools', 'text', 'tools', 'reasoning'],
  );
  const lastSeg = partial.segments?.at(-1);
  assert.equal(lastSeg?.type, 'reasoning');
  if (lastSeg?.type === 'reasoning') {
    assert.equal(lastSeg.durationMs, 200);
    assert.equal(lastSeg.startedAt, undefined);
  }
});

test('formatTaskError preserves plain errors, unwraps nested causes/statusCode, and guards cycles', () => {
  assert.equal(formatTaskError(new Error('boom')), 'boom');

  const rootCause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
  const midCause = new TypeError('terminated', { cause: rootCause });
  const apiError = Object.assign(
    new Error('Failed to process successful response', { cause: midCause }),
    { statusCode: 200 },
  );
  const formatted = formatTaskError(apiError);
  assert.match(formatted, /^Failed to process successful response \(/);
  assert.match(formatted, /HTTP 200/);
  assert.match(formatted, /terminated/);
  assert.match(formatted, /UND_ERR_SOCKET: other side closed/);

  // Cyclic cause must terminate cleanly
  const a: Error & { cause?: unknown } = new Error('outer');
  const b: Error & { cause?: unknown } = new Error('inner', { cause: a });
  a.cause = b;
  assert.equal(formatTaskError(a), 'outer (inner)');
});

test('RoomHub persists partial assistant output before Task error and skips empty assistant messages on early failure', async (t) => {
  const { repos, adapters, bus, hub, store, workspacePath } = setup(t);
  const room = repos.rooms.create(
    { title: 'PartialOnError', workspacePath, participants: ['personal'] },
    'default-personal',
  );

  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  let failImmediately = false;
  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async ({ task, emit }) => {
      if (failImmediately) {
        throw new Error('preflight failed');
      }
      emit({ type: 'reasoning_delta', delta: '梳理方案中' });
      await delay(5);
      emit({
        type: 'tool_start',
        toolCallId: 't1',
        toolName: 'read_file',
        input: { Path: 'README.md' },
      });
      emit({
        type: 'tool_end',
        toolCallId: 't1',
        toolName: 'read_file',
        outputSummary: 'readme content',
      });
      emit({ type: 'text_delta', delta: '建议先拆分步骤：' });
      emit({
        type: 'tool_start',
        toolCallId: 't2',
        toolName: 'search_text',
        input: { Query: 'hub' },
      });
      const art = store.save({
        roomId: task.roomId,
        taskId: task.id,
        producer: 'personal',
        type: 'markdown_report',
        title: 'Partial Draft Artifact',
        summary: 'draft',
        content: 'partial artifact body',
      });
      emit({ type: 'artifact_created', artifact: art });

      const root = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
      const apiErr = Object.assign(
        new Error('Failed to process successful response', {
          cause: new TypeError('terminated', { cause: root }),
        }),
        { statusCode: 200 },
      );
      throw apiErr;
    },
  });

  const { task } = hub.dispatchMessage(room.id, { content: '给出协同开发思路', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  const messages = repos.messages.listByRoom(room.id);
  // user -> partial personal -> system error
  assert.equal(messages.length, 3);
  assert.equal(messages[0].senderType, 'user');
  assert.equal(messages[1].senderType, 'personal');
  assert.equal(messages[1].content, '建议先拆分步骤：');
  assert.equal(messages[1].reasoning, '梳理方案中');
  assert.ok((messages[1].reasoningDurationMs ?? -1) >= 0);
  assert.equal(messages[1].toolCalls?.length, 2);
  assert.equal(messages[1].toolCalls?.[0].status, 'completed');
  assert.equal(messages[1].toolCalls?.[1].status, 'error');
  assert.equal(messages[1].toolCalls?.[1].outputSummary, '任务异常中断，工具未完成');
  assert.deepEqual(
    messages[1].segments?.map((s) => s.type),
    ['reasoning', 'tools', 'text', 'tools'],
  );
  assert.equal(messages[1].artifactIds.length, 1);

  assert.equal(messages[2].senderType, 'system');
  assert.deepEqual(messages[2].artifactIds, []);
  assert.match(messages[2].content, /Failed to process successful response/);
  assert.match(messages[2].content, /UND_ERR_SOCKET: other side closed/);

  const createdOrder = events
    .filter((e): e is Extract<RoomStreamEvent, { type: 'message_created' }> => e.type === 'message_created')
    .map((e) => e.message.senderType);
  assert.deepEqual(createdOrder, ['user', 'personal', 'system']);

  const failedTask = repos.tasks.getById(task.id)!;
  assert.equal(failedTask.status, 'failed');
  assert.equal(failedTask.summary, '建议先拆分步骤：');
  assert.match(failedTask.error ?? '', /UND_ERR_SOCKET: other side closed/);
  assert.equal(failedTask.outputArtifactIds.length, 1);

  // Early failure with zero output creates only the system error message
  failImmediately = true;
  hub.dispatchMessage(room.id, { content: '立刻失败', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  const afterEarlyFail = repos.messages.listByRoom(room.id);
  assert.equal(afterEarlyFail.length, 5);
  assert.equal(afterEarlyFail[3].senderType, 'user');
  assert.equal(afterEarlyFail[4].senderType, 'system');
  assert.equal(afterEarlyFail[4].content, 'Task error (personal): preflight failed');
});

test('RoomHub persists partial assistant output on adapter failed event and on mid-turn cancellation', async (t) => {
  const { repos, adapters, bus, hub, workspacePath } = setup(t);
  const room = repos.rooms.create(
    { title: 'PartialOnFailAndCancel', workspacePath, participants: ['agy'] },
    'default-personal',
  );

  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  let mode: 'emit-failed' | 'cancel-with-output' | 'cancel-empty' = 'emit-failed';
  let releaseHold!: () => void;
  let readyHold!: () => void;

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {
      releaseHold?.();
    },
    run: async ({ signal, emit }) => {
      if (mode === 'emit-failed') {
        emit({ type: 'text_delta', delta: '执行到一半出错了' });
        emit({ type: 'failed', error: 'adapter reported failure' });
        return;
      }
      if (mode === 'cancel-with-output') {
        emit({ type: 'reasoning_delta', delta: '准备分析文件' });
        emit({ type: 'text_delta', delta: '已读完配置文件，正在继续' });
        emit({
          type: 'tool_start',
          toolCallId: 'c_hold',
          toolName: 'run_command',
          input: { CommandLine: 'sleep 10' },
        });
      }
      readyHold();
      await new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
      if (signal.aborted) return;
    },
  });

  // 1. Adapter emits `failed` event mid-turn
  hub.dispatchMessage(room.id, { content: '@agy fail event', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  let msgs = repos.messages.listByRoom(room.id);
  assert.deepEqual(
    msgs.map((m) => [m.senderType, m.content]),
    [
      ['user', '@agy fail event'],
      ['agy', '执行到一半出错了'],
      ['system', 'Task failed (agy): adapter reported failure'],
    ],
  );

  // 2. Mid-turn cancelTask preserves partial output BEFORE task_updated(cancelled)
  mode = 'cancel-with-output';
  const waitReady1 = new Promise<void>((resolve) => {
    readyHold = resolve;
  });
  const startEventIdx = events.length;
  const { task: cancelledWithOutput } = hub.dispatchMessage(room.id, {
    content: '@agy cancel me',
    inputArtifactIds: [],
  });
  await waitReady1;

  const cancelledTask = await hub.cancelTask(cancelledWithOutput.id);
  assert.equal(cancelledTask?.status, 'cancelled');
  assert.equal(cancelledTask?.summary, '已读完配置文件，正在继续');

  msgs = repos.messages.listByRoom(room.id);
  assert.equal(msgs.length, 5);
  assert.equal(msgs[3].senderType, 'user');
  assert.equal(msgs[4].senderType, 'agy');
  assert.equal(msgs[4].content, '已读完配置文件，正在继续');
  assert.equal(msgs[4].reasoning, '准备分析文件');
  assert.equal(msgs[4].toolCalls?.[0].status, 'error');
  assert.equal(msgs[4].toolCalls?.[0].outputSummary, '任务已停止，工具未完成');

  const cancelEvents = events.slice(startEventIdx);
  const partialCreatedIdx = cancelEvents.findIndex(
    (e) => e.type === 'message_created' && e.message.id === msgs[4].id,
  );
  const cancelledStatusIdx = cancelEvents.findIndex(
    (e) => e.type === 'task_updated' && e.task.id === cancelledWithOutput.id && e.task.status === 'cancelled',
  );
  assert.ok(partialCreatedIdx >= 0);
  assert.ok(cancelledStatusIdx > partialCreatedIdx);

  // 3. Cancel with zero output creates no assistant message
  mode = 'cancel-empty';
  const waitReady2 = new Promise<void>((resolve) => {
    readyHold = resolve;
  });
  const { task: emptyCancelTask } = hub.dispatchMessage(room.id, {
    content: '@agy cancel empty',
    inputArtifactIds: [],
  });
  await waitReady2;
  await hub.cancelTask(emptyCancelTask.id);
  msgs = repos.messages.listByRoom(room.id);
  assert.equal(msgs.length, 6);
  assert.equal(msgs[5].senderType, 'user');
  assert.equal(msgs[5].content, '@agy cancel empty');
});

test('RoomHub mid-turn steer followed by error flushes only post-steer partial output without duplication', async (t) => {
  const { repos, adapters, hub, app, workspacePath } = setup(t);
  const room = repos.rooms.create(
    { title: 'SteerThenError', workspacePath, participants: ['agy'] },
    'default-personal',
  );

  let releaseAfterSteer!: () => void;
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {
      releaseAfterSteer?.();
    },
    steer: async () => ({
      steered: true,
      delivery: Promise.resolve('delivered'),
    }),
    run: async ({ emit }) => {
      emit({ type: 'text_delta', delta: '第一阶段输出' });
      markReady();
      await new Promise<void>((resolve) => {
        releaseAfterSteer = resolve;
      });
      emit({ type: 'text_delta', delta: '第二阶段半截输出' });
      throw new Error('stream dropped after steer');
    },
  });

  hub.dispatchMessage(room.id, { content: '@agy start', inputArtifactIds: [] });
  await ready;

  const queued = ((await (
    await app.request(`/api/rooms/${room.id}/queue`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '中途插话', targetAgent: 'agy', inputArtifactIds: [] }),
    })
  ).json()) as { queuedMessage: { id: string } }).queuedMessage;

  const steerRes = await app.request(`/api/rooms/${room.id}/queue/${queued.id}/send-now`, {
    method: 'POST',
  });
  assert.equal(steerRes.status, 201);

  releaseAfterSteer();
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  const msgs = repos.messages.listByRoom(room.id);
  assert.deepEqual(
    msgs.map((m) => [m.senderType, m.content]),
    [
      ['user', '@agy start'],
      ['agy', '第一阶段输出'],
      ['user', '中途插话'],
      ['agy', '第二阶段半截输出'],
      ['system', 'Task error (agy): stream dropped after steer'],
    ],
  );
});

test('advanceDraft splits consecutive text deltas when newSegment is true', () => {
  const baseTask = {
    id: 'task-split',
    roomId: 'room-1',
    agent: 'agy' as const,
    workspacePath: '/tmp',
    prompt: 'hi',
    inputArtifactIds: [],
    status: 'running' as const,
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
  };
  let draft = startDraft(baseTask);
  draft = advanceDraft(draft, { type: 'text_delta', delta: '进度汇报' }, 1010);
  draft = advanceDraft(draft, { type: 'text_delta', delta: '中…' }, 1020);
  draft = advanceDraft(draft, { type: 'text_delta', delta: '最终结论', newSegment: true }, 1030);
  draft = advanceDraft(draft, { type: 'text_delta', delta: '完成！' }, 1040);

  assert.deepEqual(draft.segments, [
    { type: 'text', content: '进度汇报中…' },
    { type: 'text', content: '最终结论完成！' },
  ]);
  assert.equal(draft.content, '进度汇报中…\n\n最终结论完成！');
  assert.equal(resolveCompletedText(draft, '进度汇报中…最终结论完成！'), '进度汇报中…\n\n最终结论完成！');
});

test('partitionTurnSegments collapses completed execution process and preserves segment indices', () => {
  // 1. Live streaming draft never collapses.
  const screenshotShape: MessageSegment[] = [
    { type: 'reasoning', content: 'Checking config', durationMs: 3200 },
    { type: 'text', content: '主人~ 嘻阳先确认一下配置喵！' },
    {
      type: 'tools',
      calls: [
        { toolCallId: 't1', toolName: 'read_file', status: 'completed' },
        { toolCallId: 't2', toolName: 'read_file', status: 'completed' },
      ],
    },
    { type: 'reasoning', content: 'Draft answer', durationMs: 5000 },
    { type: 'text', content: '\n\n可以关掉喵！结论是直接在 vite.config.ts 里把 server.hmr 设为 false 就行。' },
    { type: 'reasoning', content: 'Refining final answer', durationMs: 5700 },
    { type: 'text', content: '\n\n**可以关掉喵！** 三个方案供选择：' },
  ];

  const livePartition = partitionTurnSegments(screenshotShape, { collapseProcess: false });
  assert.equal(livePartition.processSegments.length, 0);
  assert.equal(livePartition.visibleSegments.length, 7);

  // 2. Completed multi-step turn collapses everything before the final text and keeps original indices.
  const completedPartition = partitionTurnSegments(screenshotShape, { collapseProcess: true });
  assert.deepEqual(
    completedPartition.processSegments.map((entry) => entry.index),
    [0, 1, 2, 3, 4, 5],
  );
  assert.deepEqual(
    completedPartition.visibleSegments.map((entry) => entry.index),
    [6],
  );
  assert.deepEqual(completedPartition.processSummary, {
    reportCount: 2,
    toolCallCount: 2,
    reasoningCount: 3,
    reasoningDurationMs: 13900,
    planCount: 0,
    hasToolError: false,
  });
  assert.equal(completedPartition.finalText, '**可以关掉喵！** 三个方案供选择：');

  // 3. Consecutive progress + final report shape (09:18 fix) also collapses cleanly.
  const consecutiveShape: MessageSegment[] = [
    { type: 'reasoning', content: 'Planning', durationMs: 4800 },
    { type: 'plan_exit', toolCallId: 'p1', plan: '# Plan' },
    { type: 'text', content: '正在修改配置喵！' },
    {
      type: 'tools',
      calls: [{ toolCallId: 't1', toolName: 'edit_file', status: 'completed' }],
    },
    { type: 'text', content: '正在运行验证喵~' },
    { type: 'text', content: '好啦主人~ 已经全部改完啦！' },
  ];
  const consecutivePartition = partitionTurnSegments(consecutiveShape, { collapseProcess: true });
  assert.deepEqual(
    consecutivePartition.processSegments.map((entry) => entry.index),
    [0, 1, 2, 3, 4],
  );
  assert.equal(consecutivePartition.processSummary?.reportCount, 2);
  assert.equal(consecutivePartition.processSummary?.planCount, 1);
  assert.equal(consecutivePartition.processSummary?.toolCallCount, 1);
  assert.equal(consecutivePartition.finalText, '好啦主人~ 已经全部改完啦！');

  // 4. Compact 1-2 trace prefixes without intermediate text stay uncollapsed.
  for (const compact of [
    [
      { type: 'reasoning', content: 'Thinking', durationMs: 1200 },
      { type: 'text', content: 'Direct answer' },
    ],
    [
      { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }] },
      { type: 'text', content: 'Direct answer' },
    ],
    [
      { type: 'reasoning', content: 'Thinking', durationMs: 1200 },
      { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }] },
      { type: 'text', content: 'Direct answer' },
    ],
  ] satisfies MessageSegment[][]) {
    const res = partitionTurnSegments(compact, { collapseProcess: true });
    assert.equal(res.processSegments.length, 0);
    assert.equal(res.visibleSegments.length, compact.length);
  }

  // 5. Deep tool-only stack (>= 3 meaningful blocks with tools/plans) collapses even without intermediate text.
  const deepToolsOnly: MessageSegment[] = [
    { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }] },
    { type: 'reasoning', content: 'Step 2', durationMs: 1000 },
    { type: 'tools', calls: [{ toolCallId: 't2', toolName: 'run_command', status: 'error' }] },
    { type: 'reasoning', content: 'Step 3', durationMs: 500 },
    { type: 'text', content: 'Done with diagnostics.' },
  ];
  const deepRes = partitionTurnSegments(deepToolsOnly, { collapseProcess: true });
  assert.equal(deepRes.processSegments.length, 4);
  assert.equal(deepRes.processSummary?.hasToolError, true);
  assert.equal(deepRes.processSummary?.reportCount, 0);
  assert.equal(deepRes.finalText, 'Done with diagnostics.');

  // 6. Interrupted / trailing-execution messages do NOT collapse.
  for (const trailing of [
    [
      { type: 'reasoning', content: 'Start', durationMs: 500 },
      { type: 'text', content: '先看看配置文件。' },
      { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }] },
    ],
    [
      { type: 'text', content: '执行中...' },
      { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'run_command', status: 'completed' }] },
      { type: 'reasoning', content: 'Interrupted before final text', durationMs: 500 },
    ],
  ] satisfies MessageSegment[][]) {
    const res = partitionTurnSegments(trailing, { collapseProcess: true });
    assert.equal(res.processSegments.length, 0);
  }

  // 7. Whitespace-only or cleaned-empty text (e.g. Codex directives) is ignored in reportCount and finalText.
  const cleanedEmptyShape: MessageSegment[] = [
    { type: 'text', content: '   \n\n  ' },
    { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }] },
    { type: 'text', content: '::browser-complete{title="Check"}' },
    { type: 'tools', calls: [{ toolCallId: 't2', toolName: 'edit_file', status: 'completed' }] },
    { type: 'text', content: '最终结果在这里' },
  ];
  const cleanedNoReportRes = partitionTurnSegments(cleanedEmptyShape, {
    collapseProcess: true,
    cleanText: (text) => stripCodexDirectives(text),
  });
  assert.equal(cleanedNoReportRes.processSegments.length, 0);

  const directiveFilteredShape: MessageSegment[] = [
    { type: 'text', content: '先查一下' },
    { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }] },
    { type: 'text', content: '::browser-complete{title="Check"}' },
    { type: 'text', content: '最终结果在这里' },
    { type: 'text', content: '::browser-complete{title="Tail"}' },
  ];
  const cleanedRes = partitionTurnSegments(directiveFilteredShape, {
    collapseProcess: true,
    cleanText: (text) => stripCodexDirectives(text),
  });
  assert.equal(cleanedRes.processSegments.length, 3);
  assert.equal(cleanedRes.processSummary?.reportCount, 1);
  assert.equal(cleanedRes.processSummary?.toolCallCount, 1);
  assert.equal(cleanedRes.finalText, '最终结果在这里');
});

test('advanceDraft preserves untruncated command inputDetail, persists via RoomHub, and hydrates legacy Agy commands', async (t) => {
  const { repos, adapters, hub, app, workspacePath } = setup(t);

  // 1. advanceDraft keeps full multi-line command in inputDetail while truncating inputSummary at 240 chars,
  //    and omits inputDetail when identical to inputSummary.
  const longCommand = [
    'python3 - <<\'EOF\'',
    'import json, pathlib',
    `items = [${Array.from({ length: 20 }, (_, i) => `"item_${i}"`).join(', ')}]`,
    'print(json.dumps({"count": len(items), "cwd": str(pathlib.Path.cwd())}, indent=2))',
    'EOF',
  ].join('\n');

  let draft = startDraft({
    id: 'task-detail-1',
    roomId: 'room-1',
    agent: 'agy',
    workspacePath: '/tmp',
    prompt: 'hi',
    inputArtifactIds: [],
    status: 'running',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
  });

  draft = advanceDraft(
    draft,
    {
      type: 'tool_start',
      toolCallId: 'cmd_long',
      toolName: 'run_command',
      input: {
        CommandLine: longCommand,
        WaitMsBeforeAsync: 10000,
        toolSummary: 'Audit noise categories, short text, long dumps, and secret patterns',
      },
    },
    1010,
  );
  draft = advanceDraft(
    draft,
    {
      type: 'tool_start',
      toolCallId: 'cmd_short',
      toolName: 'run_command',
      input: { CommandLine: 'ls -la' },
    },
    1020,
  );
  draft = advanceDraft(
    draft,
    {
      type: 'tool_end',
      toolCallId: 'cmd_long',
      toolName: 'run_command',
      outputSummary: 'ok',
      isError: false,
    },
    1030,
  );
  draft = advanceDraft(
    draft,
    {
      type: 'tool_end',
      toolCallId: 'cmd_short',
      toolName: 'run_command',
      outputSummary: 'ok',
      isError: false,
    },
    1040,
  );

  assert.ok((draft.toolCalls[0].inputSummary?.length ?? 0) <= 240);
  assert.ok(draft.toolCalls[0].inputSummary?.endsWith('…'));
  assert.equal(draft.toolCalls[0].inputDetail, longCommand);
  assert.equal(draft.toolCalls[1].inputSummary, 'ls -la');
  assert.equal(draft.toolCalls[1].inputDetail, undefined);

  // 2. RoomHub persists inputDetail on ChatMessage.toolCalls and segments.
  const room = repos.rooms.create(
    { title: 'CommandDetail', workspacePath, participants: ['agy'] },
    'default-personal',
  );
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({
        type: 'tool_start',
        toolCallId: 'live_cmd',
        toolName: 'run_command',
        input: {
          CommandLine: longCommand,
          toolSummary: 'Run audit script',
        },
      });
      emit({
        type: 'tool_end',
        toolCallId: 'live_cmd',
        toolName: 'run_command',
        outputSummary: 'done',
        isError: false,
      });
      emit({ type: 'completed', finalText: 'All checked.' });
    },
  });

  hub.dispatchMessage(room.id, { content: '@agy run', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  const persisted = repos.messages.listByRoom(room.id).at(-1)!;
  assert.equal(persisted.toolCalls?.[0].inputDetail, longCommand);
  const toolsSeg = persisted.segments?.find((s) => s.type === 'tools');
  assert.equal(toolsSeg?.type === 'tools' ? toolsSeg.calls[0].inputDetail : undefined, longCommand);

  // 3. GET /api/rooms/:id/messages hydrates legacy Agy tool calls from acp_messages.
  const legacyRoom = repos.rooms.create(
    { title: 'LegacyCommandHydration', workspacePath, participants: ['agy'] },
    'default-personal',
  );
  const legacyCmd = `${'echo hello && '.repeat(25)}echo done`;
  repos.acpMessages.append({
    roomId: legacyRoom.id,
    taskId: 'legacy-task-1',
    direction: 'in',
    method: 'session/update',
    sessionUpdate: 'tool_call',
    payload: {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'legacy_cmd_1',
          name: 'run_command',
          status: 'in_progress',
          rawInput: {
            CommandLine: legacyCmd,
            toolSummary: 'Long legacy command',
          },
        },
      },
    },
  });

  repos.messages.create({
    roomId: legacyRoom.id,
    senderType: 'agy',
    senderName: 'Agy',
    content: 'Finished',
    artifactIds: [],
    toolCalls: [
      {
        toolCallId: 'legacy_cmd_1',
        toolName: 'run_command',
        status: 'completed',
        inputSummary: `Long legacy command · ${legacyCmd}`.slice(0, 239) + '…',
        outputSummary: 'done',
      },
    ],
    segments: [
      {
        type: 'tools',
        calls: [
          {
            toolCallId: 'legacy_cmd_1',
            toolName: 'run_command',
            status: 'completed',
            inputSummary: `Long legacy command · ${legacyCmd}`.slice(0, 239) + '…',
            outputSummary: 'done',
          },
        ],
      },
      { type: 'text', content: 'Finished' },
    ],
  });

  const res = await app.request(`/api/rooms/${legacyRoom.id}/messages`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { messages: ChatMessage[] };
  assert.equal(body.messages[0].toolCalls?.[0].inputDetail, legacyCmd);
  const legacyToolsSeg = body.messages[0].segments?.[0];
  assert.equal(legacyToolsSeg?.type === 'tools' ? legacyToolsSeg.calls[0].inputDetail : undefined, legacyCmd);

  // Fast path skips getDetails when all Agy tool calls already have inputDetail or sender is not agy.
  let queried = false;
  const skipped = hydrateLegacyToolCallDetails(body.messages, () => {
    queried = true;
    return new Map();
  });
  assert.equal(queried, false);
  assert.equal(skipped, body.messages);
});

test('multiple rooms can run concurrently on identical, symlinked, and parent/child workspaces while invalid workspaces fail fast', async (t) => {
  const { repos, adapters, hub, app } = setup(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-concurrent-ws-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const repo = path.join(root, 'repo');
  const child = path.join(repo, 'packages', 'app');
  const repoLink = path.join(root, 'repo-link');
  const regularFile = path.join(root, 'plain.txt');
  const danglingLink = path.join(root, 'dangling-link');
  const removableDir = path.join(root, 'removable-dir');

  fs.mkdirSync(child, { recursive: true });
  fs.mkdirSync(removableDir, { recursive: true });
  fs.symlinkSync(repo, repoLink, 'dir');
  fs.writeFileSync(regularFile, 'not a dir');
  fs.symlinkSync(path.join(root, 'missing-target'), danglingLink, 'dir');

  const roomRepo = repos.rooms.create({ title: 'Repo1', workspacePath: repo, participants: ['agy'] }, 'default-personal');
  const roomSame = repos.rooms.create({ title: 'Repo2', workspacePath: repo, participants: ['agy'] }, 'default-personal');
  const roomLink = repos.rooms.create({ title: 'RepoLink', workspacePath: repoLink, participants: ['agy'] }, 'default-personal');
  const roomChild = repos.rooms.create({ title: 'RepoChild', workspacePath: child, participants: ['agy'] }, 'default-personal');

  const resolvers = new Map<string, () => void>();
  const startedRooms = new Set<string>();

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async (taskId) => {
      resolvers.get(taskId)?.();
    },
    run: async ({ task, emit, signal }) => {
      startedRooms.add(task.roomId);
      await new Promise<void>((resolve) => {
        resolvers.set(task.id, resolve);
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      if (!signal.aborted) {
        emit({ type: 'completed', finalText: `done:${task.roomId}` });
      }
    },
  });

  const { task: taskRepo } = hub.dispatchMessage(roomRepo.id, { content: '@agy run repo', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(startedRooms.has(roomRepo.id)));

  const sameRes = await app.request(`/api/rooms/${roomSame.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'run same', targetAgent: 'agy', inputArtifactIds: [] }),
  });
  assert.equal(sameRes.status, 201);
  const { task: taskSame } = (await sameRes.json()) as { task: { id: string } };

  const { task: taskLink } = hub.dispatchMessage(roomLink.id, { content: '@agy run link', inputArtifactIds: [] });
  const { task: taskChild } = hub.dispatchMessage(roomChild.id, { content: '@agy run child', inputArtifactIds: [] });

  await t.waitFor(() => {
    assert.ok(startedRooms.has(roomSame.id));
    assert.ok(startedRooms.has(roomLink.id));
    assert.ok(startedRooms.has(roomChild.id));
  });

  assert.equal(hub.isRoomBusy(roomRepo.id), true);
  assert.equal(hub.isRoomBusy(roomSame.id), true);
  assert.equal(hub.isRoomBusy(roomLink.id), true);
  assert.equal(hub.isRoomBusy(roomChild.id), true);

  for (const id of [taskRepo.id, taskSame.id, taskLink.id, taskChild.id]) {
    resolvers.get(id)?.();
  }

  await t.waitFor(() => {
    assert.equal(hub.isRoomBusy(roomRepo.id), false);
    assert.equal(hub.isRoomBusy(roomSame.id), false);
    assert.equal(hub.isRoomBusy(roomLink.id), false);
    assert.equal(hub.isRoomBusy(roomChild.id), false);
  });

  for (const id of [taskRepo.id, taskSame.id, taskLink.id, taskChild.id]) {
    assert.equal(repos.tasks.getById(id)?.status, 'completed');
  }

  // Invalid workspaces (regular file, dangling symlink, deleted dir) fail fast with HTTP 400 and leave no messages/tasks
  const roomFile = repos.rooms.create({ title: 'BadFile', workspacePath: regularFile, participants: ['agy'] }, 'default-personal');
  const roomDangling = repos.rooms.create({ title: 'BadLink', workspacePath: danglingLink, participants: ['agy'] }, 'default-personal');
  const roomDeleted = repos.rooms.create({ title: 'BadDeleted', workspacePath: removableDir, participants: ['agy'] }, 'default-personal');
  fs.rmSync(removableDir, { recursive: true, force: true });

  for (const badRoom of [roomFile, roomDangling, roomDeleted]) {
    const res = await app.request(`/api/rooms/${badRoom.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'should fail', targetAgent: 'agy', inputArtifactIds: [] }),
    });
    assert.equal(res.status, 400);
    assert.equal(hub.isRoomBusy(badRoom.id), false);
    assert.equal(repos.messages.listByRoom(badRoom.id).length, 0);
    assert.equal(repos.tasks.listByRoom(badRoom.id).length, 0);
  }
});
