import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChatMessage, RoomStreamEvent } from '@l2y/shared';
import {
  collectIncrementalRoomHistory,
  parseHandoffDirective,
} from '../adapters/prompt-builder.js';
import { ApprovalGate } from './approvals.js';
import { RoomHub } from './hub.js';
import { setup } from './session.test-helpers.js';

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
