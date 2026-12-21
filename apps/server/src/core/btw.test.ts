import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Hono } from 'hono';
import type { RoomStreamEvent } from '@l2y/shared';
import { PersonalAgentAdapter } from '../adapters/personal.js';
import { AdapterRegistry, type AdapterSideQuestionContext } from '../adapters/types.js';
import { ApprovalGate } from '../core/approvals.js';
import { ArtifactStore } from '../core/artifacts.js';
import { RoomEventBus } from '../core/events.js';
import { RoomHub } from '../core/hub.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createRoomRoutes } from '../routes/rooms.js';

function createHarness(t: TestContext) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-btw-test-'));
  const workspacePath = path.join(dataDir, 'workspace');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(workspacePath, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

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
  const bus = new RoomEventBus();
  const gate = new ApprovalGate(repos.approvals, bus, 2500);
  const store = new ArtifactStore(
    { dataDir, artifactsDir, dbPath: ':memory:', host: '127.0.0.1', port: 4321, defaultModel: 'test', defaultProvider: 'openai' },
    repos.artifacts,
    bus,
  );
  const adapters = new AdapterRegistry();
  const room = repos.rooms.create(
    { title: 'btw-room', workspacePath, participants: ['personal', 'codex', 'agy'] },
    'default-personal',
  );
  return { repos, bus, gate, store, adapters, room, workspacePath };
}

test('RoomHub and room routes run /btw concurrently during an active main task without polluting messages or tasks', { timeout: 5000 }, async (t) => {
  const { repos, bus, gate, store, adapters, room } = createHarness(t);

  let releaseMainTask!: () => void;
  const mainStarted = new Promise<void>((resolveMainStarted) => {
    adapters.register({
      kind: 'codex',
      healthCheck: async () => ({ kind: 'codex', ok: true }),
      cancel: async () => {},
      run: async (ctx) => {
        ctx.emit({ type: 'session_bound', externalSessionId: 'codex-live-thread' });
        ctx.emit({ type: 'text_delta', delta: 'working on main task...' });
        resolveMainStarted();
        await new Promise<void>((resolve) => {
          releaseMainTask = resolve;
        });
        ctx.emit({ type: 'completed', finalText: 'main task done' });
      },
    });
  });

  let capturedBtwCtx: AdapterSideQuestionContext | undefined;
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async () => {},
  });
  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async () => {},
    askSideQuestion: async (ctx) => {
      capturedBtwCtx = ctx;
      ctx.onDelta('Quick ');
      await new Promise((r) => setTimeout(r, 20));
      ctx.onDelta('answer!');
      return 'Quick answer!';
    },
  });

  const hub = new RoomHub(repos, bus, gate, store, adapters);
  const app = new Hono().route('/api/rooms', createRoomRoutes(repos, bus, hub, store));

  const seenEvents: RoomStreamEvent[] = [];
  const unsubscribe = bus.subscribe(room.id, (ev) => seenEvents.push(ev));
  t.after(unsubscribe);

  const mainCompleted = new Promise<void>((resolve) => {
    const off = bus.subscribe(room.id, (ev) => {
      if (ev.type === 'task_updated' && ev.task.status === 'completed') {
        off();
        resolve();
      }
    });
  });

  hub.dispatchMessage(room.id, { content: '@codex do long work', inputArtifactIds: [] });
  await mainStarted;
  assert.equal(hub.isRoomBusy(room.id), true);

  const btwCompleted = new Promise<void>((resolve) => {
    const off = bus.subscribe(room.id, (ev) => {
      if (ev.type === 'btw_updated' && ev.btw?.status === 'completed') {
        off();
        resolve();
      }
    });
  });

  // Trigger /btw while main task is running
  const btwRes = await app.request(`/api/rooms/${room.id}/btw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: 'What is happening?', targetAgent: 'personal' }),
  });
  assert.equal(btwRes.status, 201);
  const { btw: initialBtw } = (await btwRes.json()) as { btw: { id: string; status: string } };
  assert.equal(initialBtw.status, 'running');

  await btwCompleted;
  assert.equal(capturedBtwCtx?.liveDraftText, 'working on main task...');
  assert.equal(hub.getBtwState(room.id)?.answer, 'Quick answer!');
  assert.equal(hub.getBtwState(room.id)?.status, 'completed');

  // Verify no messages or tasks were added for /btw
  assert.equal(repos.tasks.listByRoom(room.id).length, 1);
  assert.equal(repos.messages.listByRoom(room.id).length, 1); // Only the user message for main task

  // Finish main task cleanly
  releaseMainTask();
  await mainCompleted;
  assert.equal(repos.tasks.listByRoom(room.id).length, 1);
  assert.equal(repos.messages.listByRoom(room.id).length, 2); // User + main assistant reply

  // Dismiss clears btw state and emits btw: null
  const dismissRes = await app.request(`/api/rooms/${room.id}/btw`, { method: 'DELETE' });
  assert.equal(dismissRes.status, 200);
  assert.equal(hub.getBtwState(room.id), null);
  assert.equal(seenEvents.at(-1)?.type, 'btw_updated');
});

test('RoomHub.cancelBtw cancels an in-flight /btw and PersonalAgentAdapter.askSideQuestion omits tools', { timeout: 5000 }, async (t) => {
  const { repos, bus, gate, store, adapters, room, workspacePath } = createHarness(t);

  let capturedToolKeys: unknown = 'unset';
  let capturedInstructions = '';
  const personal = new PersonalAgentAdapter({
    settings: repos.settings,
    resolveModel: () => ({}) as never,
    streamText: (opts) => {
      capturedToolKeys = opts.tools;
      capturedInstructions = String(opts.instructions ?? '');
      async function* stream() {
        yield { type: 'text-delta', id: 't1', text: 'Part 1 ' };
        await new Promise((r) => setTimeout(r, 15));
        yield { type: 'text-delta', id: 't1', text: 'Part 2' };
      }
      return { fullStream: stream() as never };
    },
  });

  const directDeltas: string[] = [];
  const directAnswer = await personal.askSideQuestion({
    roomId: room.id,
    workspacePath,
    question: 'Explain btw',
    persona: repos.personas.list()[0],
    history: [],
    signal: new AbortController().signal,
    onDelta: (d) => directDeltas.push(d),
  });
  assert.equal(directAnswer, 'Part 1 Part 2');
  assert.deepEqual(directDeltas, ['Part 1 ', 'Part 2']);
  assert.equal(capturedToolKeys, undefined);
  assert.match(capturedInstructions, /side question \(\/btw\)/);

  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async () => {},
    askSideQuestion: (ctx) =>
      new Promise((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
  });
  const hub = new RoomHub(repos, bus, gate, store, adapters);
  const app = new Hono().route('/api/rooms', createRoomRoutes(repos, bus, hub, store));

  await app.request(`/api/rooms/${room.id}/btw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: 'Long btw', targetAgent: 'personal' }),
  });

  const cancelRes = await app.request(`/api/rooms/${room.id}/btw/cancel`, { method: 'POST' });
  assert.equal(cancelRes.status, 200);
  const body = (await cancelRes.json()) as { btw: { status: string } | null };
  assert.equal(body.btw?.status, 'cancelled');
});

test('Multi-turn /btw threads record active main-task anchor, reasoning duration, multi-tab isolation, and promote to conversation', { timeout: 5000 }, async (t) => {
  const { repos, bus, gate, store, adapters, room } = createHarness(t);

  let releaseMainTask!: () => void;
  const mainStarted = new Promise<void>((resolveMainStarted) => {
    adapters.register({
      kind: 'codex',
      healthCheck: async () => ({ kind: 'codex', ok: true }),
      cancel: async () => {},
      run: async (ctx) => {
        ctx.emit({
          type: 'steps_updated',
          steps: [
            { title: '构建归档库', status: 'done' },
            { title: '人工复核时序消解原子', status: 'in_progress' },
          ],
        });
        ctx.emit({
          type: 'tool_start',
          toolCallId: 'tc-1',
          toolName: 'read_file',
          input: { Path: 'atoms_reduced.json' },
        });
        ctx.emit({ type: 'text_delta', delta: 'scanning workspace...' });
        resolveMainStarted();
        await new Promise<void>((resolve) => {
          releaseMainTask = resolve;
        });
        ctx.emit({ type: 'completed', finalText: 'scan finished' });
      },
    });
  });

  const capturedPriorTurns: Array<unknown> = [];
  const capturedLiveSnapshots: Array<string | undefined> = [];
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async () => {},
    askSideQuestion: async (ctx) => {
      capturedPriorTurns.push(ctx.priorTurns ?? []);
      capturedLiveSnapshots.push(ctx.liveDraftText);
      ctx.onReasoningDelta?.('Checking side context...');
      await new Promise((r) => setTimeout(r, 15));
      ctx.onDelta(`Reply to: ${ctx.question}`);
      return `Reply to: ${ctx.question}`;
    },
  });
  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async () => {},
    askSideQuestion: async (ctx) => {
      ctx.onDelta(`Personal: ${ctx.question}`);
      return `Personal: ${ctx.question}`;
    },
  });

  const hub = new RoomHub(repos, bus, gate, store, adapters);
  const app = new Hono().route('/api/rooms', createRoomRoutes(repos, bus, hub, store));

  const dispatched = hub.dispatchMessage(room.id, {
    content: '@codex 看看这个项目',
    inputArtifactIds: [],
  });
  await mainStarted;

  const waitForThreadCompleted = (threadId: string) =>
    new Promise<void>((resolve) => {
      const current = hub.getBtwState(room.id, threadId);
      if (current?.status === 'completed') {
        resolve();
        return;
      }
      const off = bus.subscribe(room.id, (ev) => {
        if (ev.type === 'btw_updated') {
          const found = ev.btwThreads?.find((item) => item.id === threadId);
          if (found?.status === 'completed') {
            off();
            resolve();
          }
        }
      });
    });

  // 1. Start first Side Question thread during active main task
  const firstRes = await app.request(`/api/rooms/${room.id}/btw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: '测试btw', targetAgent: 'agy' }),
  });
  assert.equal(firstRes.status, 201);
  const { btw: thread1 } = (await firstRes.json()) as {
    btw: {
      id: string;
      title: string;
      anchorMessageId?: string;
      anchorExcerpt?: string;
      startedDuringTask?: boolean;
    };
  };
  assert.equal(thread1.title, '测试btw');
  assert.equal(thread1.anchorMessageId, dispatched.userMessage.id);
  assert.equal(thread1.anchorExcerpt, '看看这个项目');
  assert.equal(thread1.startedDuringTask, true);

  await waitForThreadCompleted(thread1.id);
  const settled1 = hub.getBtwState(room.id, thread1.id);
  assert.equal(settled1?.turns.length, 1);
  assert.equal(settled1?.turns[0].reasoning, 'Checking side context...');
  assert.ok((settled1?.turns[0].reasoningDurationMs ?? 0) >= 100);
  assert.match(capturedLiveSnapshots[0] ?? '', /Checklist progress \(1\/2\)/);
  assert.match(capturedLiveSnapshots[0] ?? '', /\[in_progress\] 人工复核时序消解原子/);
  assert.match(capturedLiveSnapshots[0] ?? '', /read_file/);
  assert.match(capturedLiveSnapshots[0] ?? '', /scanning workspace\.\.\./);

  // 2. Follow-up question inside the same Side Question thread
  const followRes = await app.request(`/api/rooms/${room.id}/btw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      question: '再追问一句目录结构',
      targetAgent: 'agy',
      threadId: thread1.id,
    }),
  });
  assert.equal(followRes.status, 201);
  await waitForThreadCompleted(thread1.id);

  assert.deepEqual(capturedPriorTurns[1], [
    { agent: 'agy', question: '测试btw', answer: 'Reply to: 测试btw' },
  ]);
  assert.equal(hub.getBtwState(room.id, thread1.id)?.turns.length, 2);

  // 3. Open a second independent Side Question tab concurrently without overwriting thread1
  const secondRes = await app.request(`/api/rooms/${room.id}/btw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: '第二个旁路标签', targetAgent: 'personal' }),
  });
  assert.equal(secondRes.status, 201);
  const { btw: thread2 } = (await secondRes.json()) as { btw: { id: string } };
  await waitForThreadCompleted(thread2.id);
  assert.equal(hub.listBtwThreads(room.id).length, 2);

  // 4. Promote thread1 into its own standalone Room conversation
  const promoteRes = await app.request(`/api/rooms/${room.id}/btw/${thread1.id}/promote`, {
    method: 'POST',
  });
  assert.equal(promoteRes.status, 201);
  const { room: promotedRoom } = (await promoteRes.json()) as {
    room: { id: string; title: string; workspacePath: string };
  };
  assert.equal(promotedRoom.title, '测试btw');
  assert.equal(promotedRoom.workspacePath, room.workspacePath);

  // Thread 1 was removed from original room while thread 2 remains open
  assert.equal(hub.listBtwThreads(room.id).length, 1);
  assert.equal(hub.listBtwThreads(room.id)[0].id, thread2.id);

  // Promoted room contains main context anchor message + both Q&A turns from thread1
  const promotedMessages = repos.messages.listByRoom(promotedRoom.id);
  assert.equal(promotedMessages.length, 5);
  assert.equal(promotedMessages[0].content, '@codex 看看这个项目');
  assert.equal(promotedMessages[1].content, '测试btw');
  assert.equal(promotedMessages[2].content, 'Reply to: 测试btw');
  assert.equal(promotedMessages[2].reasoning, 'Checking side context...');
  assert.equal(promotedMessages[3].content, '再追问一句目录结构');
  assert.equal(promotedMessages[4].content, 'Reply to: 再追问一句目录结构');

  releaseMainTask();
});

test('promoting a side question copies independent attachments once and rolls back on a missing file', async (t) => {
  const { repos, room, store, adapters, bus, gate } = createHarness(t);
  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async () => {},
    askSideQuestion: async () => 'reply',
  });
  const hub = new RoomHub(repos, bus, gate, store, adapters);
  const data = Buffer.from([0, 255, 3]);
  const upload = store.saveBuffer({
    roomId: room.id, taskId: 'user-upload', producer: 'user', type: 'uploaded_file',
    title: 'photo.png', summary: 'test', mimeType: 'image/png', data,
  });
  const report = store.save({
    roomId: room.id, taskId: 'task', producer: 'personal', type: 'markdown_report',
    title: 'report', summary: 'test', content: '# test',
  });
  repos.messages.create({
    roomId: room.id, senderName: 'user', senderType: 'user',
    content: 'read attachment', artifactIds: [upload.id],
  });
  repos.messages.create({
    roomId: room.id, senderName: 'personal', senderType: 'personal',
    content: 'result', artifactIds: [report.id, upload.id],
  });
  const thread = hub.askBtw(room.id, { question: 'side question' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const root = path.dirname(path.dirname(upload.filePath));
  const initialFolders = fs.readdirSync(root);
  const initialRooms = repos.rooms.list().length;
  fs.renameSync(report.filePath, report.filePath + '.moved');
  assert.throws(() => hub.promoteBtw(room.id, thread.id), /ENOENT/);
  assert.equal(repos.rooms.list().length, initialRooms);
  assert.deepEqual(fs.readdirSync(root), initialFolders);
  assert.ok(hub.getBtwState(room.id, thread.id));

  fs.renameSync(report.filePath + '.moved', report.filePath);
  const destination = hub.promoteBtw(room.id, thread.id);
  const messages = repos.messages.listByRoom(destination.id);
  const copies = repos.artifacts.listByRoom(destination.id);
  assert.equal(copies.length, 2);
  const clonedUpload = copies.find((a) => a.type === 'uploaded_file')!;
  const clonedReport = copies.find((a) => a.type === 'markdown_report')!;
  assert.deepEqual(messages[0].artifactIds, [clonedUpload.id]);
  assert.deepEqual(messages[1].artifactIds, [clonedReport.id, clonedUpload.id]);
  assert.notEqual(clonedUpload.id, upload.id);
  assert.notEqual(clonedReport.id, report.id);
  assert.equal(clonedUpload.mimeType, upload.mimeType);
  assert.equal(clonedUpload.title, upload.title);
  fs.rmSync(path.dirname(upload.filePath), { recursive: true });
  repos.rooms.delete(room.id);
  assert.deepEqual(store.readBuffer(clonedUpload), data);
  assert.equal(store.readContent(clonedReport), '# test');
});
