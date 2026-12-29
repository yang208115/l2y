import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { serve } from '@hono/node-server';
import type { CatalogStreamEvent, Room } from '@l2y/shared';
import { Hono } from 'hono';
import { AdapterRegistry } from '../adapters/types.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createRoomRoutes } from '../routes/rooms.js';
import { createWorkspaceRoutes } from '../routes/workspaces.js';
import { ApprovalGate } from './approvals.js';
import { ArtifactStore } from './artifacts.js';
import { RoomEventBus } from './events.js';
import { RoomHub } from './hub.js';

function makeDummyRoom(id = 'room-1'): Room {
  return {
    id,
    title: 'Dummy',
    workspacePath: '',
    defaultPersonaId: 'default-personal',
    participants: ['personal'],
    approvalMode: 'manual',
    autoApprove: false,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

test('RoomEventBus fans out room_updated to catalog listeners without leaking per-room stream noise', () => {
  const bus = new RoomEventBus();
  const received: CatalogStreamEvent[] = [];
  const unsubscribe = bus.subscribeCatalog((event) => {
    received.push(event);
  });
  assert.equal(bus.catalogListenerCount(), 1);

  const room = makeDummyRoom('r-1');
  bus.emit('r-1', { type: 'room_updated', room });
  bus.emit('r-1', {
    type: 'agent_event',
    roomId: 'r-1',
    taskId: 't-1',
    agent: 'personal',
    event: { type: 'text_delta', delta: 'noisy' },
  });
  bus.emitCatalog({ type: 'room_created', room });
  bus.emitCatalog({ type: 'room_deleted', roomId: 'r-1' });
  bus.emitCatalog({
    type: 'workspace_upserted',
    workspace: { path: '/repo/a', createdAt: 1000, updatedAt: 1000 },
  });
  bus.emitCatalog({ type: 'workspace_deleted', path: '/repo/a' });

  assert.deepEqual(received.map((e) => e.type), [
    'room_updated',
    'room_created',
    'room_deleted',
    'workspace_upserted',
    'workspace_deleted',
  ]);

  unsubscribe();
  assert.equal(bus.catalogListenerCount(), 0);
  bus.emitCatalog({ type: 'room_deleted', roomId: 'r-2' });
  assert.equal(received.length, 5);
});

test('GET /api/rooms/events streams real-time room and workspace catalog mutations and cleans up on abort', async (t: TestContext) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-catalog-sse-'));
  const wsDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });

  const cfg = {
    dataDir: tmpDir,
    artifactsDir: path.join(tmpDir, 'artifacts'),
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 0,
    defaultProvider: 'openai' as const,
    defaultModel: 'test',
  };
  const db = initDatabase(cfg);
  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const approvals = new ApprovalGate(repos.approvals, bus);
  const artifacts = new ArtifactStore(cfg, repos.artifacts, bus);
  const hub = new RoomHub(repos, bus, approvals, artifacts, new AdapterRegistry());

  const app = new Hono();
  app.route('/api/rooms', createRoomRoutes(repos, bus, hub, artifacts));
  app.route('/api/workspaces', createWorkspaceRoutes(repos, bus));

  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const abortController = new AbortController();
  t.after(async () => {
    abortController.abort();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const sseRes = await fetch(`${baseUrl}/api/rooms/events`, {
    signal: abortController.signal,
  });
  assert.equal(sseRes.status, 200);
  assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.ok(sseRes.body);

  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events: CatalogStreamEvent[] = [];

  const nextEvent = async (): Promise<CatalogStreamEvent> => {
    while (events.length === 0) {
      const { value, done } = await reader.read();
      if (done) throw new Error('SSE stream ended unexpectedly');
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const dataLine = frame
          .split('\n')
          .find((line) => line.startsWith('data:'));
        if (!dataLine) continue;
        const json = dataLine.slice(5).trim();
        if (json && json !== '{}') {
          events.push(JSON.parse(json) as CatalogStreamEvent);
        }
      }
    }
    return events.shift()!;
  };

  // 1. Initial connected event
  const connected = await nextEvent();
  assert.equal(connected.type, 'connected');
  assert.equal(bus.catalogListenerCount(), 1);

  // 2. Create room
  const createRoomRes = await fetch(`${baseUrl}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Remote Session', workspacePath: '' }),
  });
  assert.equal(createRoomRes.status, 201);
  const createdRoom = ((await createRoomRes.json()) as { room: Room }).room;
  const createdEvt = await nextEvent();
  assert.equal(createdEvt.type, 'room_created');
  if (createdEvt.type === 'room_created') {
    assert.equal(createdEvt.room.id, createdRoom.id);
  }

  // 3. Update room title
  const patchRoomRes = await fetch(`${baseUrl}/api/rooms/${createdRoom.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Renamed Session' }),
  });
  assert.equal(patchRoomRes.status, 200);
  const updatedEvt = await nextEvent();
  assert.equal(updatedEvt.type, 'room_updated');
  if (updatedEvt.type === 'room_updated') {
    assert.equal(updatedEvt.room.title, 'Renamed Session');
  }

  // 4. Delete room
  const deleteRoomRes = await fetch(`${baseUrl}/api/rooms/${createdRoom.id}`, {
    method: 'DELETE',
  });
  assert.equal(deleteRoomRes.status, 200);
  const deletedEvt = await nextEvent();
  assert.deepEqual(deletedEvt, { type: 'room_deleted', roomId: createdRoom.id });

  // 5. Add workspace
  const addWsRes = await fetch(`${baseUrl}/api/workspaces`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: wsDir }),
  });
  assert.equal(addWsRes.status, 201);
  const wsUpsertEvt = await nextEvent();
  assert.equal(wsUpsertEvt.type, 'workspace_upserted');
  if (wsUpsertEvt.type === 'workspace_upserted') {
    assert.equal(wsUpsertEvt.workspace.path, wsDir);
  }

  // 6. Delete workspace
  const delWsRes = await fetch(`${baseUrl}/api/workspaces?path=${encodeURIComponent(wsDir)}`, {
    method: 'DELETE',
  });
  assert.equal(delWsRes.status, 200);
  const wsDeleteEvt = await nextEvent();
  assert.deepEqual(wsDeleteEvt, { type: 'workspace_deleted', path: wsDir });

  // 7. Aborting SSE client cleans up listener
  abortController.abort();
  await reader.cancel().catch(() => {});
  const deadline = Date.now() + 1000;
  while (bus.catalogListenerCount() > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(bus.catalogListenerCount(), 0);
});
