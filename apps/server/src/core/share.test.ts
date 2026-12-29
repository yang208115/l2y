import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { MAX_SHARE_MESSAGE_CHARS } from '@l2y/shared';
import { Hono } from 'hono';
import { AdapterRegistry, type AgentAdapter, type AdapterRunContext } from '../adapters/types.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createArtifactRoutes } from '../routes/artifacts.js';
import { createSettingsRoutes } from '../routes/settings.js';
import { createPublicShareRoutes } from '../routes/share-public.js';
import { createRoomShareRoutes } from '../routes/shares.js';
import { ApprovalGate } from './approvals.js';
import { ArtifactStore } from './artifacts.js';
import { RoomEventBus } from './events.js';
import { RoomHub } from './hub.js';
import { createShareBoundaryMiddleware, ShareService } from './share-service.js';

interface RecordedRun {
  prompt: string;
  inputArtifactIds: string[];
  artifactTypes: string[];
  isTextFlags: boolean[];
  historySenderTypes: string[];
}

function createShareTestApp(
  t: TestContext,
  options?: {
    onRun?: (ctx: AdapterRunContext) => Promise<void>;
  },
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-share-test-'));
  const workspacePath = path.join(root, 'workspace');
  const dataDir = path.join(root, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(workspacePath, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });

  const cfg = {
    dataDir,
    artifactsDir,
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test-model',
    defaultProvider: 'openai' as const,
  };
  const db = initDatabase(cfg);
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const approvals = new ApprovalGate(repos.approvals, bus);
  const store = new ArtifactStore(cfg, repos.artifacts, bus);
  const runs: RecordedRun[] = [];

  const mockPersonal: AgentAdapter = {
    kind: 'personal',
    async healthCheck() {
      return { kind: 'personal', ok: true };
    },
    async run(ctx) {
      runs.push({
        prompt: ctx.task.prompt,
        inputArtifactIds: [...ctx.task.inputArtifactIds],
        artifactTypes: ctx.inputArtifacts.map((a) => a.type),
        isTextFlags: ctx.inputArtifacts.map((a) => store.isTextArtifact(a)),
        historySenderTypes: ctx.history.map((m) => m.senderType),
      });
      if (options?.onRun) {
        await options.onRun(ctx);
      } else {
        ctx.emit({ type: 'completed', finalText: '已收到外部模型，检查通过。' });
      }
    },
    async cancel() {},
  };

  const adapters = new AdapterRegistry();
  adapters.register(mockPersonal);
  const hub = new RoomHub(repos, bus, approvals, store, adapters);
  const shareService = new ShareService(repos, bus, hub, store);

  const app = new Hono();
  app.use('*', createShareBoundaryMiddleware(repos.settings));
  app.get('/api/fs/list', (c) => c.json({ ok: true }));
  app.get('/api/workbench/tree', (c) => c.json({ ok: true }));
  app.route('/api/settings', createSettingsRoutes(repos.settings));
  app.route('/api/rooms', createRoomShareRoutes(repos, bus, shareService));
  app.route(
    '/api/artifacts',
    createArtifactRoutes(repos.artifacts, store, {
      rooms: repos.rooms,
      allowLocalFilesystem: true,
    }),
  );
  app.route('/s', createPublicShareRoutes(shareService));

  const room = repos.rooms.create(
    {
      title: '3D 建模协作室',
      workspacePath,
      participants: ['personal'],
    },
    'default-personal',
  );
  const otherRoom = repos.rooms.create(
    {
      title: '隔离房间',
      workspacePath,
      participants: ['personal'],
    },
    'default-personal',
  );

  return { root, workspacePath, db, repos, bus, store, hub, shareService, app, room, otherRoom, runs };
}

async function waitUntil(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

test('reverse proxy boundary middleware allows /s/* and blocks /api/* from proxied/share hosts', async (t) => {
  const { app } = createShareTestApp(t);

  // Configure share public base URL on local loopback
  const patchRes = await app.request('/api/settings/share', {
    method: 'PATCH',
    headers: { Host: '127.0.0.1:4321', 'Content-Type': 'application/json' },
    body: JSON.stringify({ sharePublicBaseUrl: 'https://share.example.com' }),
  });
  assert.equal(patchRes.status, 200);

  // Localhost request to /api/* remains allowed
  const localApi = await app.request('/api/settings/share', {
    headers: { Host: '127.0.0.1:4321' },
  });
  assert.equal(localApi.status, 200);

  // Proxied request targeting configured share host to /api/* is blocked (404)
  for (const blockedPath of ['/api/settings/share', '/api/fs/list', '/api/workbench/tree']) {
    const res = await app.request(blockedPath, {
      headers: {
        Host: 'share.example.com',
        'X-Forwarded-Host': 'share.example.com',
        'X-Forwarded-For': '203.0.113.10',
      },
    });
    assert.equal(res.status, 404, `expected 404 for ${blockedPath} on share host`);
  }

  // Proxied request from any non-loopback host to /api/* is blocked (403)
  const genericProxy = await app.request('/api/fs/list', {
    headers: {
      Host: '127.0.0.1:4321',
      'X-Forwarded-Host': 'evil.example.org',
      'X-Forwarded-For': '198.51.100.5',
    },
  });
  assert.equal(genericProxy.status, 403);

  // /s/* remains reachable from proxied host (404 only for unknown token, not middleware block)
  const sharePathRes = await app.request('/s/nonexistent/agent', {
    headers: {
      Host: 'share.example.com',
      'X-Forwarded-Host': 'share.example.com',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-For': '203.0.113.10',
    },
  });
  assert.equal(sharePathRes.status, 404);
  const body = await sharePathRes.text();
  assert.match(body, /L2Y-STATUS: error/);
});

test('reverse proxy boundary middleware allows trusted origins while blocking proto mismatch, untrusted hosts, and share host', async (t) => {
  const { app } = createShareTestApp(t);
  const prev = process.env.L2Y_TRUSTED_ORIGINS;
  process.env.L2Y_TRUSTED_ORIGINS = 'http://100.64.0.2:5173,http://arch.hs.internal,https://share.example.com';
  try {
    const patchRes = await app.request('/api/settings/share', {
      method: 'PATCH',
      headers: { Host: '127.0.0.1:4321', 'Content-Type': 'application/json' },
      body: JSON.stringify({ sharePublicBaseUrl: 'https://share.example.com' }),
    });
    assert.equal(patchRes.status, 200);

    // Trusted proxy host + matching proto allowed for /api/*
    const ipRes = await app.request('/api/workbench/tree', {
      headers: {
        Host: '127.0.0.1:4321',
        'X-Forwarded-Host': '100.64.0.2:5173',
        'X-Forwarded-Proto': 'http',
        'X-Forwarded-For': '100.64.0.9',
      },
    });
    assert.equal(ipRes.status, 200);

    const dnsRes = await app.request('/api/fs/list', {
      headers: {
        Host: 'arch.hs.internal',
        'X-Forwarded-Host': 'arch.hs.internal',
        'X-Forwarded-Proto': 'http',
      },
    });
    assert.equal(dnsRes.status, 200);

    // Protocol mismatch still blocked (403)
    const protoMismatch = await app.request('/api/fs/list', {
      headers: {
        Host: 'arch.hs.internal',
        'X-Forwarded-Host': 'arch.hs.internal',
        'X-Forwarded-Proto': 'https',
      },
    });
    assert.equal(protoMismatch.status, 403);

    // Untrusted proxy host still blocked (403)
    const evilRes = await app.request('/api/fs/list', {
      headers: {
        Host: 'evil.example.org',
        'X-Forwarded-Host': 'evil.example.org',
        'X-Forwarded-Proto': 'http',
      },
    });
    assert.equal(evilRes.status, 403);

    // Public share host ALWAYS blocked (404) even if also listed in L2Y_TRUSTED_ORIGINS
    const shareHostRes = await app.request('/api/settings/share', {
      headers: {
        Host: 'share.example.com',
        'X-Forwarded-Host': 'share.example.com',
        'X-Forwarded-Proto': 'https',
      },
    });
    assert.equal(shareHostRes.status, 404);
  } finally {
    if (prev === undefined) {
      delete process.env.L2Y_TRUSTED_ORIGINS;
    } else {
      process.env.L2Y_TRUSTED_ORIGINS = prev;
    }
  }
});

test('read-only and paused shares keep history readable but block joining and guest writes', async (t) => {
  const { app, room, repos } = createShareTestApp(t);
  repos.messages.create({
    roomId: room.id, senderType: 'user', senderName: 'owner', content: 'before-sharing', artifactIds: [],
  });
  const share = repos.roomShares.create(room.id, {}, room.title);
  const guest = repos.roomShares.addGuest(share.id, room.id, { name: 'Reader', kind: 'human' });

  for (const [patch, expected] of [
    [{ permission: 'view' }, 403],
    [{ permission: 'collaborate', status: 'paused' }, 409],
  ] as const) {
    repos.roomShares.update(share.id, patch);
    for (const token of [share.token, guest.token]) {
      const history = await app.request(`/s/${token}/api/messages`);
      assert.equal(history.status, 200);
      assert.match(await history.text(), /before-sharing/);
    }
    const upload = new FormData();
    upload.append('file', new Blob(['test']), 'test.txt');
    for (const [path, body] of [
      [`${share.token}/api/join`, JSON.stringify({ name: 'NewGuest' })],
      [`${guest.token}/api/messages`, JSON.stringify({ text: 'blocked' })],
      [`${guest.token}/api/files`, upload],
    ] as const) {
      const headers = typeof body === 'string' ? { 'Content-Type': 'application/json' } : undefined;
      const res = await app.request(`/s/${path}`, { method: 'POST', headers, body });
      assert.equal(res.status, expected, path);
    }
  }
});

test('share and guest links expire together at the seven-day default deadline', async (t) => {
  const { app, room, repos } = createShareTestApp(t);
  const share = repos.roomShares.create(room.id, {}, room.title);
  const guest = repos.roomShares.addGuest(share.id, room.id, { name: 'Reader', kind: 'human' });
  const deadline = share.createdAt + 7 * 24 * 60 * 60 * 1000;
  assert.equal(share.expiresAt, deadline);
  t.mock.method(Date, 'now', () => deadline);
  for (const token of [share.token, guest.token]) {
    const res = await app.request(`/s/${token}/api/messages`);
    assert.equal(res.status, 410);
  }
});

test('external AI protocol end-to-end: guide, join, .glb upload, @ wake, long-poll, validation, and revoke', async (t) => {
  const { app, room, otherRoom, repos, store, runs } = createShareTestApp(t);

  // Create share
  const createRes = await app.request(`/api/rooms/${room.id}/shares`, {
    method: 'POST',
    headers: { Host: '127.0.0.1:4321', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: '飞船建模协作',
      background: '生成低多边形飞船 GLB 后 @personal',
      allowWakeAgents: true,
      maxConsecutiveAiTurns: 3,
      expiresInDays: 7,
    }),
  });
  assert.equal(createRes.status, 201);
  const { share } = (await createRes.json()) as { share: { id: string; token: string } };

  // Copy-for-AI brief
  const copyRes = await app.request(`/api/rooms/${room.id}/shares/${share.id}/copy-for-ai`, {
    headers: { Host: '127.0.0.1:4321' },
  });
  assert.equal(copyRes.status, 200);
  const copyData = (await copyRes.json()) as { text: string; agentUrl: string; guestUrl: string };
  assert.ok(copyData.text.includes(`/s/${share.token}/agent`));

  // Agent guide contains participants and instructions
  const guideRes = await app.request(`/s/${share.token}/agent`);
  assert.equal(guideRes.status, 200);
  const guideText = await guideRes.text();
  assert.match(guideText, /@personal/);
  assert.match(guideText, /POST ".*\/join"/);
  assert.match(guideText, /飞船建模协作/);

  // Join issues guest token; duplicate name rejected
  const joinRes = await app.request(`/s/${share.token}/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Gemini-3D', kind: 'ai', tool: 'Gemini', model: 'gemini-task' }),
  });
  assert.equal(joinRes.status, 201);
  const joinText = await joinRes.text();
  assert.match(joinText, /^L2Y-STATUS: joined/m);
  const tokenMatch = /\/s\/(l2yg_[a-f0-9]+)/.exec(joinText);
  assert.ok(tokenMatch, 'expected guest token in join response');
  const guestToken = tokenMatch[1];

  const dupJoinRes = await app.request(`/s/${share.token}/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Gemini-3D', kind: 'ai' }),
  });
  assert.equal(dupJoinRes.status, 409);
  assert.match(await dupJoinRes.text(), /Gemini-3D-2/);

  // Upload binary .glb file
  const glbBytes = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04]);
  const fd = new FormData();
  fd.append('file', new Blob([glbBytes], { type: 'application/octet-stream' }), 'ship.glb');
  const uploadRes = await app.request(`/s/${guestToken}/files`, {
    method: 'POST',
    body: fd,
    headers: { Accept: 'application/json' },
  });
  assert.equal(uploadRes.status, 201);
  const uploadJson = (await uploadRes.json()) as { artifact: { id: string; mimeType: string; title: string } };
  assert.equal(uploadJson.artifact.mimeType, 'model/gltf-binary');
  assert.equal(uploadJson.artifact.title, 'ship.glb');
  const savedArt = repos.artifacts.getById(uploadJson.artifact.id)!;
  assert.equal(savedArt.producer, 'external');
  assert.equal(savedArt.type, 'uploaded_file');
  assert.equal(store.isTextArtifact(savedArt), false);

  // Reject wrong attachment field name
  const badFieldRes = await app.request(`/s/${guestToken}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'test', attachments: [savedArt.id] }),
  });
  assert.equal(badFieldRes.status, 400);
  assert.match(await badFieldRes.text(), /files/);

  // Reject cross-room artifact ID
  const otherArt = store.saveBuffer({
    roomId: otherRoom.id,
    taskId: 'other',
    producer: 'user',
    type: 'uploaded_file',
    title: 'secret.txt',
    summary: 'other room',
    mimeType: 'text/plain',
    data: Buffer.from('secret'),
  });
  const crossRoomRes = await app.request(`/s/${guestToken}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'peek', files: [otherArt.id] }),
  });
  assert.equal(crossRoomRes.status, 404);

  // Reject > MAX_SHARE_MESSAGE_CHARS without truncation
  const tooLongRes = await app.request(`/s/${guestToken}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'x'.repeat(MAX_SHARE_MESSAGE_CHARS + 1) }),
  });
  assert.equal(tooLongRes.status, 422);
  assert.match(await tooLongRes.text(), /不会静默截断/);

  // Post valid message with .glb and @personal -> wakes personal directly without duplicate user message
  const postRes = await app.request(`/s/${guestToken}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '@personal 请检查这个飞船模型', files: [savedArt.id] }),
  });
  assert.equal(postRes.status, 201);
  const postText = await postRes.text();
  assert.match(postText, /L2Y-STATUS: sent/);
  assert.match(postText, /已直接唤醒 @personal/);

  await waitUntil(() => runs.length === 1);
  assert.equal(runs[0].inputArtifactIds[0], savedArt.id);
  assert.equal(runs[0].isTextFlags[0], false);
  assert.match(runs[0].prompt, /External contributor "Gemini-3D"/);

  const roomMsgs = repos.messages.listByRoom(room.id);
  assert.equal(roomMsgs.filter((m) => m.senderType === 'user').length, 0);
  assert.equal(roomMsgs.filter((m) => m.senderType === 'external').length, 1);

  // Wait for personal reply to finish and verify guest receives it via /messages
  await waitUntil(() => repos.messages.listByRoom(room.id).some((m) => m.senderType === 'personal'));
  const pollRes = await app.request(`/s/${guestToken}/messages?after=1&for=me&wait=2`);
  assert.equal(pollRes.status, 200);
  const pollText = await pollRes.text();
  assert.match(pollText, /L2Y-STATUS: new/);
  assert.match(pollText, /已收到外部模型，检查通过。/);

  // Timeout when no new messages
  const latestSeq = repos.messages.getLatestSeq(room.id);
  const timeoutRes = await app.request(`/s/${guestToken}/messages?after=${latestSeq}&for=me&wait=1`);
  assert.equal(timeoutRes.status, 200);
  assert.match(await timeoutRes.text(), /L2Y-STATUS: timeout/);

  // Revoke returns 410 Gone
  const revokeRes = await app.request(`/api/rooms/${room.id}/shares/${share.id}`, {
    method: 'DELETE',
    headers: { Host: '127.0.0.1:4321' },
  });
  assert.equal(revokeRes.status, 200);
  const afterRevoke = await app.request(`/s/${guestToken}/messages?after=0`);
  assert.equal(afterRevoke.status, 410);
  assert.match(await afterRevoke.text(), /L2Y-STATUS: ended/);
});

test('consecutive external wake limit pauses auto-wake until owner sends a message', async (t) => {
  const { app, room, hub, runs } = createShareTestApp(t);

  const createRes = await app.request(`/api/rooms/${room.id}/shares`, {
    method: 'POST',
    headers: { Host: '127.0.0.1:4321', 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxConsecutiveAiTurns: 2, allowWakeAgents: true }),
  });
  const { share } = (await createRes.json()) as { share: { id: string; token: string } };
  const joinRes = await app.request(`/s/${share.token}/api/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'BotA', kind: 'ai' }),
  });
  const { guestToken } = (await joinRes.json()) as { guestToken: string };

  for (let i = 1; i <= 2; i++) {
    const res = await app.request(`/s/${guestToken}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: `@personal turn ${i}` }),
    });
    assert.equal(res.status, 201);
    const data = (await res.json()) as { wakeStatus: string };
    assert.equal(data.wakeStatus, 'dispatched');
    await waitUntil(() => runs.length === i && !hub.isRoomBusy(room.id));
  }

  // Third consecutive external @ should hit limit
  const pausedRes = await app.request(`/s/${guestToken}/api/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '@personal turn 3' }),
  });
  assert.equal(pausedRes.status, 201);
  assert.equal(((await pausedRes.json()) as { wakeStatus: string }).wakeStatus, 'paused_limit');
  assert.equal(runs.length, 2);

  // Owner message resets counter and unpauses
  hub.dispatchMessage(room.id, { content: '继续处理', targetAgent: 'personal', inputArtifactIds: [] });
  await waitUntil(() => runs.length === 3 && !hub.isRoomBusy(room.id));

  const resumedRes = await app.request(`/s/${guestToken}/api/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '@personal turn after reset' }),
  });
  assert.equal(resumedRes.status, 201);
  assert.equal(((await resumedRes.json()) as { wakeStatus: string }).wakeStatus, 'dispatched');
  await waitUntil(() => runs.length === 4);
});

test('external @ wake queues cleanly while room is busy and dispatches after active task finishes', async (t) => {
  let releaseFirst!: () => void;
  let callIndex = 0;
  const { app, room, hub, runs } = createShareTestApp(t, {
    async onRun(ctx) {
      callIndex += 1;
      if (callIndex === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      ctx.emit({ type: 'completed', finalText: `done-${callIndex}` });
    },
  });

  const createRes = await app.request(`/api/rooms/${room.id}/shares`, {
    method: 'POST',
    headers: { Host: '127.0.0.1:4321', 'Content-Type': 'application/json' },
    body: JSON.stringify({ allowWakeAgents: true }),
  });
  const { share } = (await createRes.json()) as { share: { token: string } };
  const joinRes = await app.request(`/s/${share.token}/api/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'WorkerB', kind: 'ai' }),
  });
  const { guestToken } = (await joinRes.json()) as { guestToken: string };

  // Start first owner task and hold it open
  hub.dispatchMessage(room.id, { content: 'first task', targetAgent: 'personal', inputArtifactIds: [] });
  await waitUntil(() => runs.length === 1);

  // External @ arrives while busy -> queued
  const qRes = await app.request(`/s/${guestToken}/api/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '@personal follow-up from external' }),
  });
  assert.equal(qRes.status, 201);
  assert.equal(((await qRes.json()) as { wakeStatus: string }).wakeStatus, 'queued');
  assert.equal(runs.length, 1);

  // Release first task -> external wake dispatches automatically
  releaseFirst();
  await waitUntil(() => runs.length === 2);
  assert.match(runs[1].prompt, /follow-up from external/);
});

test('guest HTML page renders with CSP and artifact workspace import enforces safety rules', async (t) => {
  const { app, room, workspacePath, store } = createShareTestApp(t);

  const createRes = await app.request(`/api/rooms/${room.id}/shares`, {
    method: 'POST',
    headers: { Host: '127.0.0.1:4321', 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '访客测试' }),
  });
  const { share } = (await createRes.json()) as { share: { token: string } };

  const htmlRes = await app.request(`/s/${share.token}`);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-security-policy') ?? '', /default-src 'self'/);
  const html = await htmlRes.text();
  assert.match(html, /访客测试/);
  assert.match(html, /复制给你的 AI/);

  const glbBytes = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00, 0xaa, 0xbb]);
  const art = store.saveBuffer({
    roomId: room.id,
    taskId: 'external-upload',
    producer: 'external',
    type: 'uploaded_file',
    title: 'hero.glb',
    summary: 'model/gltf-binary',
    mimeType: 'model/gltf-binary',
    originalFilename: 'hero.glb',
    data: glbBytes,
  });

  // Import into nested workspace path
  const impRes = await app.request(`/api/artifacts/${art.id}/import-to-workspace`, {
    method: 'POST',
    headers: { Host: '127.0.0.1:4321', 'Content-Type': 'application/json' },
    body: JSON.stringify({ relativePath: 'assets/models/hero.glb' }),
  });
  assert.equal(impRes.status, 200);
  assert.deepEqual(fs.readFileSync(path.join(workspacePath, 'assets/models/hero.glb')), glbBytes);

  // Duplicate without overwrite -> 409
  const dupRes = await app.request(`/api/artifacts/${art.id}/import-to-workspace`, {
    method: 'POST',
    headers: { Host: '127.0.0.1:4321', 'Content-Type': 'application/json' },
    body: JSON.stringify({ relativePath: 'assets/models/hero.glb', overwrite: false }),
  });
  assert.equal(dupRes.status, 409);

  // Overwrite -> 200
  const owRes = await app.request(`/api/artifacts/${art.id}/import-to-workspace`, {
    method: 'POST',
    headers: { Host: '127.0.0.1:4321', 'Content-Type': 'application/json' },
    body: JSON.stringify({ relativePath: 'assets/models/hero.glb', overwrite: true }),
  });
  assert.equal(owRes.status, 200);

  // Path traversal, .git, and .env are blocked
  for (const badPath of ['../escape.glb', '.git/config', '.env', 'sub/.env.local']) {
    const res = await app.request(`/api/artifacts/${art.id}/import-to-workspace`, {
      method: 'POST',
      headers: { Host: '127.0.0.1:4321', 'Content-Type': 'application/json' },
      body: JSON.stringify({ relativePath: badPath, overwrite: true }),
    });
    assert.equal(res.status, 400, `expected 400 for bad path ${badPath}`);
  }
});

test('queued wakes recheck access per guest and keep the last reserved wake', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { app, room, hub, repos, runs } = createShareTestApp(t, {
    async onRun(ctx) {
      await gate;
      ctx.emit({ type: 'completed', finalText: 'done' });
    },
  });
  hub.dispatchMessage(room.id, { content: 'owner', targetAgent: 'personal', inputArtifactIds: [] });
  await waitUntil(() => runs.length === 1);

  const queue = async (shareId: string, name: string) => {
    const { guest, token } = repos.roomShares.addGuest(shareId, room.id, { name, kind: 'ai' });
    const res = await app.request(`/s/${token}/api/messages`, {
      method: 'POST',
      body: JSON.stringify({ text: `@personal ${name}` }),
    });
    assert.equal(res.status, 201);
    assert.equal((await res.json() as { wakeStatus: string }).wakeStatus, 'queued');
    return guest;
  };

  try {
    const revoked = repos.roomShares.create(room.id, {}, room.title);
    await queue(revoked.id, 'Revoked');
    const result = await app.request(`/api/rooms/${room.id}/shares/${revoked.id}`, { method: 'DELETE' });
    assert.equal(result.status, 200);

    for (const patch of [{ permission: 'view' }, { status: 'paused' }, { allowWakeAgents: false }] as const) {
      const share = repos.roomShares.create(room.id, {}, room.title);
      await queue(share.id, 'Disabled');
      repos.roomShares.update(share.id, patch);
    }

    const live = repos.roomShares.create(room.id, { maxConsecutiveAiTurns: 2 }, room.title);
    const removed = await queue(live.id, 'Removed');
    await queue(live.id, 'Allowed');
    repos.roomShares.removeGuest(removed.id);
    assert.equal(repos.roomShares.getById(live.id)?.wakePaused, true);
  } finally {
    release();
    await waitUntil(() => !hub.isRoomBusy(room.id));
  }
  assert.equal(runs.length, 2);
  assert.match(runs[1].prompt, /@personal Allowed/);
});

test('guest removal terminates pending polls without delivering messages or advancing readSeq', async (t) => {
  const { app, room, repos, bus } = createShareTestApp(t);
  const share = repos.roomShares.create(room.id, {}, room.title);
  const { guest, token } = repos.roomShares.addGuest(share.id, room.id, { name: 'Reader', kind: 'human' });
  const subscriptions = t.mock.method(bus, 'subscribe');
  const json = app.request(`/s/${token}/api/messages?wait=2`);
  const plain = app.request(`/s/${token}/messages?wait=2&for=me`);
  await waitUntil(() => subscriptions.mock.callCount() === 2);

  const removed = await app.request(`/api/rooms/${room.id}/shares/${share.id}/guests/${guest.id}`, {
    method: 'DELETE',
  });
  assert.equal(removed.status, 200);
  const message = repos.messages.create({
    roomId: room.id, senderType: 'user', senderName: 'owner', content: 'after-removal', artifactIds: [],
  });
  bus.emit(room.id, { type: 'message_created', message });

  for (const response of await Promise.all([json, plain])) {
    assert.equal(response.status, 410);
    const body = await response.text();
    assert.match(body, /ended/);
    assert.doesNotMatch(body, /after-removal/);
  }
  assert.equal(repos.roomShares.getGuestById(guest.id)?.readSeq, 0);
});

test('guest page polls gaps before displaying its own acknowledged message', async (t) => {
  const { app, room, repos } = createShareTestApp(t);
  const share = repos.roomShares.create(room.id, { permission: 'collaborate' }, room.title);
  const { token } = repos.roomShares.addGuest(share.id, room.id, { name: 'Writer', kind: 'human' });
  const html = await (await app.request(`/s/${share.token}`)).text();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);

  const displayed: string[] = [];
  const elements = new Map<string, ReturnType<typeof element>>();
  let poll!: () => void;
  function element() {
    const callbacks = new Map<string, () => void>();
    return {
      value: '', className: '', textContent: '', callbacks,
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener: (key: string, callback: () => void) => callbacks.set(key, callback),
      appendChild(child: { className: string; textContent: string }) {
        if (child.className === 'msg-body') displayed.push(child.textContent);
      },
    };
  }
  runInNewContext(script, {
    AbortController,
    window: element(),
    document: {
      createElement: element,
      getElementById(id: string) {
        const item = element();
        elements.set(id, item);
        return item;
      },
    },
    localStorage: { getItem: () => token },
    fetch: (url: string, init: RequestInit) => app.request(url.replace('wait=25', 'wait=0'), init),
    setTimeout: (fn: () => void, ms: number) => { if (ms === 200) poll = fn; },
    clearTimeout() {},
  });
  await waitUntil(() => Boolean(poll));
  repos.messages.create({
    roomId: room.id, senderType: 'user', senderName: 'owner', content: 'concurrent', artifactIds: [],
  });
  const input = elements.get('msgInput')!;
  input.value = 'mine';
  elements.get('sendBtn')!.callbacks.get('click')!();
  await waitUntil(() => input.value === '');
  poll();
  await waitUntil(() => displayed.length === 2);
  assert.deepEqual(displayed, ['concurrent', 'mine']);
});

test('rollback keeps the guest cursor valid for replacement messages', async (t) => {
  const { app, room, hub, repos } = createShareTestApp(t);
  const share = repos.roomShares.create(room.id, {}, room.title);
  const { token } = repos.roomShares.addGuest(share.id, room.id, { name: 'Reader', kind: 'ai' });
  const input = { roomId: room.id, senderType: 'user' as const, senderName: 'owner', artifactIds: [] };
  const original = repos.messages.create({ ...input, content: 'first' });
  repos.messages.create({ ...input, content: 'second' });
  const url = `/s/${token}/api/messages`;
  const { cursor } = await (await app.request(url)).json() as { cursor: number };
  assert.equal(cursor, 2);
  hub.rollbackMessage(room.id, original.id);
  const replacement = repos.messages.create({ ...input, content: 'replacement' });
  assert.equal(replacement.seq, cursor + 1);
  const result = await (await app.request(`${url}?after=${cursor}`)).json() as { messages: { id: string }[] };
  assert.deepEqual(result.messages.map((msg) => msg.id), [replacement.id]);
});

test('a full 200-message share page reports its remaining row', async (t) => {
  const { app, room, repos } = createShareTestApp(t);
  const share = repos.roomShares.create(room.id, {}, room.title);
  for (let i = 0; i < 201; i++) {
    repos.messages.create({
      roomId: room.id, senderType: 'user', senderName: 'owner', content: String(i), artifactIds: [],
    });
  }
  const page = async (after: number) => {
    const res = await app.request(`/s/${share.token}/api/messages?limit=200&after=${after}`);
    return await res.json() as { messages: unknown[]; cursor: number; hasMore: boolean };
  };
  const first = await page(0);
  assert.equal(first.messages.length, 200);
  assert.equal(first.hasMore, true);
  const last = await page(first.cursor);
  assert.equal(last.messages.length, 1);
  assert.equal(last.hasMore, false);
});

test('share history includes older attachments but never artifacts from another room', async (t) => {
  const { app, room, otherRoom, repos, store } = createShareTestApp(t);
  const share = repos.roomShares.create(room.id, {}, room.title);
  const old = store.save({
    roomId: room.id, taskId: 'test', producer: 'user', type: 'markdown_report',
    title: 'old.md', summary: 'old', content: 'old',
  });
  const foreign = repos.artifacts.create({ ...old, id: 'foreign', roomId: otherRoom.id, title: 'private.md' });
  for (let i = 1; i <= 100; i++) {
    repos.artifacts.create({ ...old, id: `new-${i}`, createdAt: old.createdAt + i });
  }
  repos.messages.create({
    roomId: room.id, senderType: 'user', senderName: 'owner', content: 'report', artifactIds: [old.id, foreign.id],
  });
  const res = await app.request(`/s/${share.token}/api/messages`);
  const data = await res.json() as { messages: { files: { id: string }[] }[] };
  assert.deepEqual(data.messages[0].files.map((file) => file.id), [old.id]);
  const plain = await (await app.request(`/s/${share.token}/messages`)).text();
  assert.ok(plain.includes(`/files/${old.id}`));
  assert.doesNotMatch(plain, /private\.md/);
});

test('migration preserves guest cursors and the room counter survives restart after rollback', (t) => {
  const { root } = createShareTestApp(t);
  const config = {
    dbPath: path.join(root, 'legacy.db'), dataDir: root, artifactsDir: root,
    host: '127.0.0.1', port: 4321, defaultProvider: 'openai' as const, defaultModel: 'test',
  };
  const legacy = initDatabase(config);
  const { rooms, roomShares, messages } = createRepositories(legacy);
  const room = rooms.create({ title: 'Legacy' }, 'default-personal');
  const share = roomShares.create(room.id, {}, room.title);
  const { guest } = roomShares.addGuest(share.id, room.id, { name: 'Reader', kind: 'human' });
  const input = {
    roomId: room.id, senderType: 'user' as const, senderName: 'owner', content: 'test', artifactIds: [],
  };
  messages.create(input);
  roomShares.updateGuestReadSeq(guest.id, 5);
  legacy.exec('ALTER TABLE rooms DROP COLUMN last_message_seq');
  legacy.close();

  const migrated = initDatabase(config);
  try {
    const repo = createRepositories(migrated).messages;
    const next = repo.create(input);
    assert.equal(next.seq, 6);
    repo.deleteFromMessage(room.id, next.id);
  } finally {
    migrated.close();
  }

  const reopened = initDatabase(config);
  try {
    assert.equal(createRepositories(reopened).messages.create(input).seq, 7);
  } finally {
    reopened.close();
  }
});
