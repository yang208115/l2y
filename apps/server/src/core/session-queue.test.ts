import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { RoomStreamEvent } from '@l2y/shared';
import { setup } from './session.test-helpers.js';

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
