import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomStreamEvent } from '@l2y/shared';
import { setup } from './session.test-helpers.js';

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
