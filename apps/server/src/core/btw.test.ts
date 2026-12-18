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
