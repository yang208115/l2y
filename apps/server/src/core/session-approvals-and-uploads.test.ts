import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import type { Room, RoomStreamEvent } from '@l2y/shared';
import { MockLanguageModelV4 } from 'ai/test';
import Database from 'better-sqlite3';
import { PersonalAgentAdapter } from '../adapters/personal.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createArtifactRoutes } from '../routes/artifacts.js';
import { ArtifactStore } from './artifacts.js';
import { RoomEventBus } from './events.js';
import { setup } from './session.test-helpers.js';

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
  let runCount = 0;
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ task, emit }) => {
      runCount += 1;
      if (runCount === 1) {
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
        return;
      }
      // Replay of the exact same non-generic toolCallId on follow-up turn must be suppressed by RoomHub.
      emit({
        type: 'questions_asked',
        prompt: {
          toolCallId: 'call_1',
          questions: [{ question: 'Pick one', options: ['A', 'B'], isMultiSelect: false }],
        },
      });
      emit({ type: 'completed', finalText: 'Got your answer: A' });
    },
  });

  const sendRes = await request(`rooms/${room.id}/messages`, { content: '@agy ask me' });
  assert.equal(sendRes.status, 201);
  const { task } = await sendRes.json() as { task: { id: string } };
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  const messagesRes = await app.request(`/api/rooms/${room.id}/messages`);
  assert.equal(messagesRes.status, 200);
  const { messages } = await messagesRes.json() as {
    messages: Array<{ content: string; questions?: { toolCallId: string; questions: Array<{ question: string }> } }>;
  };
  assert.equal(messages.at(-1)?.questions?.toolCallId, 'call_1');
  assert.equal(messages.at(-1)?.questions?.questions[0].question, 'Pick one');

  // Follow-up user answer must NOT carry duplicate `call_1` questions onto the post-answer assistant reply.
  const followUpRes = await request(`rooms/${room.id}/messages`, { content: '@agy 关于「Pick one」：A' });
  assert.equal(followUpRes.status, 201);
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));
  const afterFollowUp = await (await app.request(`/api/rooms/${room.id}/messages`)).json() as {
    messages: Array<{ content: string; questions?: { toolCallId: string } }>;
  };
  assert.equal(afterFollowUp.messages.at(-1)?.content, 'Got your answer: A');
  assert.equal(afterFollowUp.messages.at(-1)?.questions, undefined);

  const acpRes = await app.request(`/api/rooms/${room.id}/acp-messages?taskId=${encodeURIComponent(task.id)}`);
  assert.equal(acpRes.status, 200);
  const acpBody = await acpRes.json() as { messages: Array<{ sessionUpdate: string; externalSessionId: string }> };
  assert.equal(acpBody.messages.length, 1);
  assert.equal(acpBody.messages[0].sessionUpdate, 'tool_call');
  assert.equal(acpBody.messages[0].externalSessionId, 'ext-1');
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
