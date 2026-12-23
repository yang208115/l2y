import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';
import { AgyTeamworkMonitor, resolveBrainRoot } from '../core/agy-teamwork/index.js';
import { RoomEventBus } from '../core/events.js';
import { createRepositories, hydrateSubagentToolCallOrigins } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createRoomRoutes } from './rooms.js';
import { createTeamworkRoutes } from './teamwork.js';

const ROOT_ID = '55555555-5555-4555-8555-555555555555';
const SUB_ID = '66666666-6666-4666-8666-666666666666';

function setupEnv(t: test.TestContext, allowLocalFilesystem = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-teamwork-route-'));
  const agyHome = path.join(dir, 'agy-home');
  const db = initDatabase({
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbPath: ':memory:',
    artifactsDir: path.join(dir, 'artifacts'),
    defaultModel: 'test',
    defaultProvider: 'openai',
  });
  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  let stoppedRoomId: string | undefined;
  const monitor = new AgyTeamworkMonitor({ repos, bus, agyHomeDir: agyHome });
  const app = new Hono();
  app.route(
    '/api/rooms',
    createTeamworkRoutes({
      repos,
      monitor,
      agyAdapter: {
        closeRoomSession: async (roomId) => {
          stoppedRoomId = roomId;
        },
      },
      allowLocalFilesystem,
    }),
  );
  app.route(
    '/api/rooms',
    createRoomRoutes(
      repos,
      bus,
      {
        getDraft: () => null,
        getBtwState: () => null,
        listBtwThreads: () => [],
      } as never,
      undefined,
      undefined,
      { teamworkMonitor: monitor },
    ),
  );

  t.after(() => {
    monitor.closeAll();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const brain = resolveBrainRoot(agyHome);
  fs.mkdirSync(path.join(brain, ROOT_ID, '.system_generated', 'subagents'), { recursive: true });
  fs.writeFileSync(
    path.join(brain, ROOT_ID, '.system_generated', 'subagents', `${SUB_ID}.json`),
    JSON.stringify({
      conversationId: SUB_ID,
      state: 'SUBAGENT_STATE_ALIVE',
      subagentDescriptor: { typeName: 'teamwork_reviewer', role: 'Spec Reviewer' },
    }),
  );
  fs.mkdirSync(path.join(brain, SUB_ID, '.system_generated', 'messages'), { recursive: true });
  fs.writeFileSync(
    path.join(brain, SUB_ID, '.system_generated', 'messages', 'm1.json'),
    JSON.stringify({
      id: 'm1',
      sender: ROOT_ID,
      recipient: SUB_ID,
      timestamp: '2026-12-21T08:10:00Z',
      content: 'Please review spec.',
    }),
  );
  fs.mkdirSync(path.join(brain, SUB_ID, 'scratch', '.agents', 'teamwork'), { recursive: true });
  fs.writeFileSync(
    path.join(brain, SUB_ID, 'scratch', '.agents', 'teamwork', 'REVIEW.md'),
    '# Review OK',
  );

  const room = repos.rooms.create({ title: 'tw', workspacePath: '', participants: ['agy'] }, 'default-personal');
  const task = repos.tasks.create({
    id: 'task-tw-1',
    roomId: room.id,
    agent: 'agy',
    workspacePath: '',
    prompt: '/teamwork check',
    inputArtifactIds: [],
    externalSessionId: ROOT_ID,
    status: 'completed',
    round: 1,
    outputArtifactIds: [],
    startedAt: Date.now(),
  });
  repos.messages.create({
    roomId: room.id,
    senderType: 'agy',
    senderName: 'agy',
    content: 'started',
    taskId: task.id,
    toolCalls: [
      {
        toolCallId: `${SUB_ID}:call_1`,
        toolName: 'run_command',
        status: 'completed',
        inputSummary: 'pnpm test',
      },
    ],
    artifactIds: [],
  });

  return { app, room, bus, monitor, repos, agyHome, getStoppedRoomId: () => stoppedRoomId };
}

test('teamwork REST routes return snapshot, full message, file, stop-session, and hydrate messages', async (t) => {
  const { app, room, getStoppedRoomId } = setupEnv(t, true);

  const snapRes = await app.request(`/api/rooms/${room.id}/teamwork`);
  assert.equal(snapRes.status, 200);
  const snapBody = (await snapRes.json()) as { teamwork: { hasTeamwork: boolean; aliveSubagentCount: number; messages: Array<{ id: string }>; files: Array<{ relativePath: string }> } };
  assert.equal(snapBody.teamwork.hasTeamwork, true);
  assert.equal(snapBody.teamwork.aliveSubagentCount, 1);
  assert.equal(snapBody.teamwork.messages[0].id, 'm1');
  assert.equal(snapBody.teamwork.files[0].relativePath, 'REVIEW.md');

  const msgRes = await app.request(`/api/rooms/${room.id}/teamwork/messages/m1`);
  assert.equal(msgRes.status, 200);
  const msgBody = (await msgRes.json()) as { message: { content: string } };
  assert.equal(msgBody.message.content, 'Please review spec.');

  const fileRes = await app.request(`/api/rooms/${room.id}/teamwork/files?path=REVIEW.md`);
  assert.equal(fileRes.status, 200);
  const fileBody = (await fileRes.json()) as { file: { content: string } };
  assert.equal(fileBody.file.content, '# Review OK');

  const stopRes = await app.request(`/api/rooms/${room.id}/teamwork/stop-session`, { method: 'POST' });
  assert.equal(stopRes.status, 200);
  assert.equal(getStoppedRoomId(), room.id);

  // Verify legacy subagent tool call origin hydration on GET /api/rooms/:id/messages
  const listRes = await app.request(`/api/rooms/${room.id}/messages`);
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as {
    messages: Array<{ toolCalls?: Array<{ subagent?: { role?: string; conversationId: string } }> }>;
  };
  assert.deepEqual(listBody.messages[0].toolCalls?.[0].subagent, {
    conversationId: SUB_ID,
    role: 'Spec Reviewer',
    typeName: 'teamwork_reviewer',
  });
});

test('teamwork REST routes return 403 when allowLocalFilesystem is false', async (t) => {
  const { app, room } = setupEnv(t, false);
  const res = await app.request(`/api/rooms/${room.id}/teamwork`);
  assert.equal(res.status, 403);
});

test('SSE /api/rooms/:id/events sends async teamwork snapshot, streams updates, and cleans up on abort', async (t) => {
  const { app, room, monitor } = setupEnv(t, true);
  const controller = new AbortController();
  const res = await app.request(`/api/rooms/${room.id}/events`, { signal: controller.signal });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();

  let buffer = '';
  const readUntil = async (needle: string, timeoutMs = 3000) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        (async () => {
          while (!buffer.includes(needle)) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
          }
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Timed out waiting for ${needle}. Buffer so far:\n${buffer}`)),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  await readUntil('"type":"connected"');
  assert.match(buffer, /"hasTeamwork":true/);
  assert.match(buffer, /"aliveSubagentCount":1/);

  // Trigger a live update by creating a new file in the coordinator scratch dir.
  const { agyHome } = setupReadOnlyHint(monitor);
  const newFile = path.join(resolveBrainRoot(agyHome), SUB_ID, 'scratch', '.agents', 'teamwork', 'NOTES.md');
  fs.writeFileSync(newFile, 'updated');
  monitor.notifyActivity(room.id, ROOT_ID);

  await readUntil('NOTES.md');
  assert.match(buffer, /"type":"teamwork_updated"/);

  controller.abort();
  await reader.cancel().catch(() => {});

  // Also verify aborting while initial getSnapshot is pending does not reject or leak watchers.
  let releasePending!: () => void;
  const pendingGate = new Promise<void>((resolve) => {
    releasePending = resolve;
  });
  let acquireCount = 0;
  let releaseCount = 0;
  const originalGetSnapshot = monitor.getSnapshot.bind(monitor);
  const originalAcquireWatch = monitor.acquireWatch.bind(monitor);
  monitor.getSnapshot = async (id) => {
    await pendingGate;
    return originalGetSnapshot(id);
  };
  monitor.acquireWatch = (id, snap) => {
    acquireCount += 1;
    const stop = originalAcquireWatch(id, snap);
    return () => {
      releaseCount += 1;
      stop();
    };
  };

  const pendingController = new AbortController();
  const pendingRes = await app.request(`/api/rooms/${room.id}/events`, {
    signal: pendingController.signal,
  });
  const pendingReader = pendingRes.body!.getReader();
  pendingController.abort();
  await pendingReader.cancel().catch(() => {});
  releasePending();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(acquireCount, releaseCount);
});

function setupReadOnlyHint(monitor: AgyTeamworkMonitor): { agyHome: string } {
  return { agyHome: monitor.getAgyHomeDir() };
}

test('hydrateSubagentToolCallOrigins deduplicates async origin lookups across toolCalls and segments', async () => {
  const calls: string[] = [];
  const messages = [
    {
      id: 'm1',
      roomId: 'r1',
      senderType: 'agy' as const,
      senderName: 'agy',
      content: 'hi',
      createdAt: Date.now(),
      artifactIds: [],
      toolCalls: [
        {
          toolCallId: `${SUB_ID}:call_1`,
          toolName: 'run_command',
          status: 'completed' as const,
          inputSummary: 'ls',
        },
        {
          toolCallId: `${SUB_ID.toUpperCase()}:call_2`,
          toolName: 'read_file',
          status: 'completed' as const,
          inputSummary: 'a.ts',
        },
      ],
      segments: [
        {
          type: 'tools' as const,
          calls: [
            {
              toolCallId: `${SUB_ID}:call_3`,
              toolName: 'run_command',
              status: 'completed' as const,
              inputSummary: 'pwd',
            },
          ],
        },
      ],
    },
  ];

  const hydrated = await hydrateSubagentToolCallOrigins(messages, async (subId) => {
    calls.push(subId.toLowerCase());
    await new Promise((r) => setTimeout(r, 10));
    return { conversationId: SUB_ID, role: 'Spec Reviewer', typeName: 'teamwork_reviewer' };
  });

  assert.deepEqual(calls, [SUB_ID.toLowerCase()]);
  assert.equal(hydrated[0].toolCalls?.[0].subagent?.role, 'Spec Reviewer');
  assert.equal(hydrated[0].toolCalls?.[1].subagent?.role, 'Spec Reviewer');
  const seg = hydrated[0].segments?.[0];
  assert.ok(seg && seg.type === 'tools');
  assert.equal(seg.calls[0].subagent?.role, 'Spec Reviewer');
});
