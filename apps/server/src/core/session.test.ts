import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Room, RoomStreamEvent } from '@l2y/shared';
import { MockLanguageModelV4 } from 'ai/test';
import Database from 'better-sqlite3';
import { PersonalAgentAdapter } from '../adapters/personal.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { setup } from './session.test-helpers.js';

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
  assert.deepEqual(seenToolSets[0], ['ask_question', 'delegate_agent', 'forget_memory', 'recall_memory', 'remember']);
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
