import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  advanceDraft,
  finalizePartialDraft,
  startDraft,
  type RoomStreamEvent,
} from '@l2y/shared';
import { MockLanguageModelV4 } from 'ai/test';
import { PersonalAgentAdapter } from '../adapters/personal.js';
import { formatTaskError } from './hub.js';
import { setup } from './session.test-helpers.js';

test('failed edits and rollbacks preserve history, tasks, room state and the event stream', async (t) => {
  const { db, repos, adapters, bus, hub, request, workspacePath } = setup(t);
  const folder = path.join(workspacePath, 'moved');
  fs.mkdirSync(folder);
  const room = repos.rooms.create({ workspacePath: folder }, 'default-personal');
  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => emit({ type: 'completed', finalText: 'response' }),
  });
  for (const content of ['first', 'second']) {
    hub.dispatchMessage(room.id, { content, inputArtifactIds: [] });
    await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  }
  const messages = repos.messages.listByRoom(room.id);
  const tasks = repos.tasks.listByRoom(room.id);
  const before = repos.rooms.getById(room.id);
  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (e) => events.push(e));
  const edit = () => request(`rooms/${room.id}/messages/${messages[0].id}/edit`, { content: 'edited' });
  const unchanged = () => {
    assert.deepEqual(repos.messages.listByRoom(room.id), messages);
    assert.deepEqual(repos.tasks.listByRoom(room.id), tasks);
    assert.deepEqual(repos.rooms.getById(room.id), before);
    assert.equal(hub.isRoomBusy(room.id), false);
    assert.deepEqual(events, []);
  };
  fs.rmdirSync(folder);
  assert.equal((await edit()).status, 400);
  unchanged();
  fs.mkdirSync(folder);
  db.exec("CREATE TRIGGER reject_task BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'insert failed'); END");
  assert.equal((await edit()).status, 400);
  unchanged();
  db.exec("CREATE TRIGGER reject_delete BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT, 'delete failed'); END");
  assert.throws(() => hub.rollbackMessage(room.id, messages[0].id), /delete failed/);
  unchanged();
});

test('task setup failure while saving overflow leaves the room usable', async (t) => {
  const { repos, hub, store, adapters } = setup(t);
  const room = repos.rooms.create({}, 'default-personal');
  repos.messages.create({
    roomId: room.id, senderType: 'user', senderName: 'u', content: 'x'.repeat(17000), artifactIds: [],
  });
  const save = t.mock.method(store, 'save', () => { throw new Error('overflow save failed'); });
  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => emit({ type: 'completed', finalText: 'ok' }),
  });
  const send = () => hub.dispatchMessage(room.id, { content: 'hello', inputArtifactIds: [] }).task;
  const failed = send();
  await t.waitFor(() => assert.equal(hub.hasActiveTasks(), false));
  assert.equal(repos.tasks.getById(failed.id)?.status, 'failed');
  assert.match(repos.tasks.getById(failed.id)?.error ?? '', /overflow save failed/);
  save.mock.restore();
  const retry = send();
  await t.waitFor(() => assert.equal(hub.hasActiveTasks(), false));
  assert.equal(repos.tasks.getById(retry.id)?.status, 'completed');
});

for (const fault of ['message', 'task', 'sdk abort']) {
  test(`failed completion (${fault}) never publishes success or starts the next turn`, async (t) => {
    const { db, repos, hub, adapters, bus } = setup(t);
    const room = repos.rooms.create({}, 'default-personal');
    const events: RoomStreamEvent[] = [];
    bus.subscribe(room.id, (e) => events.push(e));
    if (fault === 'message') {
      db.exec(`CREATE TRIGGER fail_message BEFORE INSERT ON messages WHEN NEW.sender_type = 'personal'
        BEGIN SELECT RAISE(ABORT, 'message failed'); END`);
    } else if (fault === 'task') {
      db.exec(`CREATE TRIGGER fail_completion BEFORE UPDATE ON tasks WHEN NEW.status = 'completed'
        BEGIN SELECT RAISE(ABORT, 'status failed'); END`);
    }
    adapters.register(new PersonalAgentAdapter({
      resolveModel: () => new MockLanguageModelV4(),
      streamText: () => ({
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'answer', text: 'partial' } as never;
          if (fault === 'sdk abort') yield { type: 'abort' } as never;
        })(),
      }),
    }));
    const { task } = hub.dispatchMessage(room.id, { content: 'first', inputArtifactIds: [] });
    hub.enqueueMessage(room.id, { content: 'second', inputArtifactIds: [] });
    await t.waitFor(() => assert.equal(hub.hasActiveTasks(), false));
    assert.equal(repos.tasks.getById(task.id)?.status, 'failed');
    assert.equal(repos.tasks.listByRoom(room.id).length, 1);
    assert.equal(hub.listQueuedMessages(room.id).length, 1);
    assert.equal(events.some((e) => e.type === 'agent_event' && e.event.type === 'completed'), false);
    assert.equal(events.some((e) => e.type === 'task_updated' && e.task.status === 'completed'), false);
    const replies = repos.messages.listByRoom(room.id).filter((m) => m.senderType === 'personal');
    assert.deepEqual(replies.map((m) => m.content), fault === 'message' ? [] : ['partial']);
  });
}

test('POST rollback and edit truncate subsequent turns, preserve artifacts/session, and guard active/invalid runs', async (t) => {
  const { repos, adapters, bus, hub, app, store, workspacePath } = setup(t);
  const room = repos.rooms.create({ title: 'RollbackEdit', workspacePath, participants: ['personal', 'agy'] }, 'default-personal');

  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  let holdRun: (() => void) | undefined;
  let seenInputs: string[][] = [];

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ task, inputArtifacts, emit }) => {
      emit({ type: 'session_bound', externalSessionId: 'agy-sess-1' });
      seenInputs.push(inputArtifacts.map((a) => a.id));
      if (task.prompt === 'hold') {
        await new Promise<void>((resolve) => {
          holdRun = resolve;
        });
      }
      if (task.prompt === 'fail-turn') {
        throw new Error('boom');
      }
      emit({ type: 'completed', finalText: `reply:${task.prompt}` });
    },
  });

  const attachment = store.saveBuffer({
    roomId: room.id,
    taskId: 'user-upload',
    producer: 'user',
    type: 'uploaded_file',
    title: 'note.txt',
    summary: 'text/plain · 2 B',
    mimeType: 'text/plain',
    originalFilename: 'note.txt',
    data: Buffer.from('hi'),
  });

  // Turn 1 (preserved)
  const t1Res = await app.request(`/api/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'turn1', targetAgent: 'agy', inputArtifactIds: [] }),
  });
  assert.equal(t1Res.status, 201);
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  // Turn 2 (with attachment, fails)
  const t2Res = await app.request(`/api/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'fail-turn', targetAgent: 'agy', inputArtifactIds: [attachment.id] }),
  });
  assert.equal(t2Res.status, 201);
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  const beforeMsgs = repos.messages.listByRoom(room.id);
  assert.equal(beforeMsgs.length, 4);
  const [, t1Assistant, t2User, t2Err] = beforeMsgs;

  // Non-user message cannot be rolled back
  const nonUserRes = await app.request(`/api/rooms/${room.id}/messages/${t1Assistant.id}/rollback`, {
    method: 'POST',
  });
  assert.equal(nonUserRes.status, 400);

  // Invalid empty edit when target has no attachments must pre-validate without deleting messages
  const t1User = beforeMsgs[0];
  const badEditRes = await app.request(`/api/rooms/${room.id}/messages/${t1User.id}/edit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: '   ' }),
  });
  assert.equal(badEditRes.status, 400);
  assert.equal(repos.messages.listByRoom(room.id).length, 4);

  // Edit Turn 2 user message: preserves attachment and targetAgent, rolls back Turn 2 & system error, resends
  const editRes = await app.request(`/api/rooms/${room.id}/messages/${t2User.id}/edit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'edited-turn2' }),
  });
  assert.equal(editRes.status, 201);
  const editBody = (await editRes.json()) as {
    removedIds: string[];
    userMessage: { id: string; content: string; targetAgent?: string; artifactIds: string[] };
  };
  assert.deepEqual(editBody.removedIds, [t2User.id, t2Err.id]);
  assert.equal(editBody.userMessage.content, 'edited-turn2');
  assert.equal(editBody.userMessage.targetAgent, 'agy');
  assert.deepEqual(editBody.userMessage.artifactIds, [attachment.id]);
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  const afterEditMsgs = repos.messages.listByRoom(room.id);
  assert.equal(afterEditMsgs.length, 4);
  assert.equal(afterEditMsgs[0].id, t1User.id);
  assert.equal(afterEditMsgs[3].content, 'reply:edited-turn2');
  assert.deepEqual(seenInputs.at(-1), [attachment.id]);
  assert.equal(
    repos.tasks.getLatestExternalSessionId(room.id, 'agy', workspacePath),
    'agy-sess-1',
  );

  // Busy guard returns 409
  await app.request(`/api/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'hold', targetAgent: 'agy', inputArtifactIds: [] }),
  });
  await t.waitFor(() => assert.ok(holdRun !== undefined));
  const busyRes = await app.request(`/api/rooms/${room.id}/messages/${editBody.userMessage.id}/rollback`, {
    method: 'POST',
  });
  assert.equal(busyRes.status, 409);
  holdRun!();
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  // Rollback Turn 2 returns original message + attachments and truncates Turn 2 & Turn 3
  const rollbackRes = await app.request(`/api/rooms/${room.id}/messages/${editBody.userMessage.id}/rollback`, {
    method: 'POST',
  });
  assert.equal(rollbackRes.status, 200);
  const rollbackBody = (await rollbackRes.json()) as {
    message: { id: string; content: string; artifactIds: string[] };
    removedIds: string[];
  };
  assert.equal(rollbackBody.message.id, editBody.userMessage.id);
  assert.equal(rollbackBody.message.content, 'edited-turn2');
  assert.deepEqual(rollbackBody.message.artifactIds, [attachment.id]);
  assert.equal(rollbackBody.removedIds.length, 4);
  assert.deepEqual(
    repos.messages.listByRoom(room.id).map((m) => m.id),
    [t1User.id, t1Assistant.id],
  );
  assert.equal(events.filter((e) => e.type === 'messages_truncated').length, 2);
});

test('finalizePartialDraft closes reasoning, settles running tools, and returns null when empty', () => {
  const emptyDraft = startDraft({
    id: 't-empty',
    roomId: 'r1',
    agent: 'personal',
    workspacePath: '',
    prompt: 'hi',
    inputArtifactIds: [],
    status: 'running',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
  });
  assert.equal(finalizePartialDraft(emptyDraft, 1500), null);

  let draft = startDraft({
    id: 't-partial',
    roomId: 'r1',
    agent: 'personal',
    workspacePath: '/tmp/ws',
    prompt: 'check',
    inputArtifactIds: [],
    status: 'running',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
  });
  draft = advanceDraft(draft, { type: 'reasoning_delta', delta: 'Thinking step' }, 1100);
  draft = advanceDraft(
    draft,
    { type: 'tool_start', toolCallId: 'c1', toolName: 'read_file', input: { Path: 'a.ts' } },
    1200,
  );
  draft = advanceDraft(
    draft,
    { type: 'tool_end', toolCallId: 'c1', toolName: 'read_file', outputSummary: 'file body' },
    1250,
  );
  draft = advanceDraft(draft, { type: 'text_delta', delta: 'Partial answer' }, 1300);
  draft = advanceDraft(
    draft,
    { type: 'tool_start', toolCallId: 'c2', toolName: 'run_command', input: { CommandLine: 'pnpm test' } },
    1350,
  );
  draft = advanceDraft(
    draft,
    { type: 'tool_start', toolCallId: 'c3', toolName: 'search_text', input: { Query: 'foo' } },
    1360,
  );
  draft = advanceDraft(
    draft,
    { type: 'tool_output', toolCallId: 'c3', toolName: 'search_text', output: 'line 1', mode: 'replace' },
    1370,
  );
  // Active trailing reasoning stays open until finalizePartialDraft closes it
  draft = advanceDraft(draft, { type: 'reasoning_delta', delta: 'Wait' }, 1400);

  const partial = finalizePartialDraft(draft, 1600, {
    interruptedToolNote: '任务异常中断，工具未完成',
  });
  assert.ok(partial);
  assert.equal(partial.content, 'Partial answer');
  assert.equal(partial.reasoning, 'Thinking step\n\nWait');
  assert.equal(partial.reasoningDurationMs, 300);
  assert.equal(partial.toolCalls?.length, 3);
  assert.deepEqual(
    partial.toolCalls?.map((c) => [c.toolCallId, c.status, c.outputSummary]),
    [
      ['c1', 'completed', 'file body'],
      ['c2', 'error', '任务异常中断，工具未完成'],
      ['c3', 'error', 'line 1'],
    ],
  );
  assert.deepEqual(
    partial.segments?.map((s) => s.type),
    ['reasoning', 'tools', 'text', 'tools', 'reasoning'],
  );
  const lastSeg = partial.segments?.at(-1);
  assert.equal(lastSeg?.type, 'reasoning');
  if (lastSeg?.type === 'reasoning') {
    assert.equal(lastSeg.durationMs, 200);
    assert.equal(lastSeg.startedAt, undefined);
  }
});

test('formatTaskError preserves plain errors, unwraps nested causes/statusCode, and guards cycles', () => {
  assert.equal(formatTaskError(new Error('boom')), 'boom');

  const rootCause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
  const midCause = new TypeError('terminated', { cause: rootCause });
  const apiError = Object.assign(
    new Error('Failed to process successful response', { cause: midCause }),
    { statusCode: 200 },
  );
  const formatted = formatTaskError(apiError);
  assert.match(formatted, /^Failed to process successful response \(/);
  assert.match(formatted, /HTTP 200/);
  assert.match(formatted, /terminated/);
  assert.match(formatted, /UND_ERR_SOCKET: other side closed/);

  // Cyclic cause must terminate cleanly
  const a: Error & { cause?: unknown } = new Error('outer');
  const b: Error & { cause?: unknown } = new Error('inner', { cause: a });
  a.cause = b;
  assert.equal(formatTaskError(a), 'outer (inner)');
});

test('RoomHub persists partial assistant output before Task error and skips empty assistant messages on early failure', async (t) => {
  const { repos, adapters, bus, hub, store, workspacePath } = setup(t);
  const room = repos.rooms.create(
    { title: 'PartialOnError', workspacePath, participants: ['personal'] },
    'default-personal',
  );

  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  let failImmediately = false;
  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    cancel: async () => {},
    run: async ({ task, emit }) => {
      if (failImmediately) {
        throw new Error('preflight failed');
      }
      emit({ type: 'reasoning_delta', delta: '梳理方案中' });
      await delay(5);
      emit({
        type: 'tool_start',
        toolCallId: 't1',
        toolName: 'read_file',
        input: { Path: 'README.md' },
      });
      emit({
        type: 'tool_end',
        toolCallId: 't1',
        toolName: 'read_file',
        outputSummary: 'readme content',
      });
      emit({ type: 'text_delta', delta: '建议先拆分步骤：' });
      emit({
        type: 'tool_start',
        toolCallId: 't2',
        toolName: 'search_text',
        input: { Query: 'hub' },
      });
      const art = store.save({
        roomId: task.roomId,
        taskId: task.id,
        producer: 'personal',
        type: 'markdown_report',
        title: 'Partial Draft Artifact',
        summary: 'draft',
        content: 'partial artifact body',
      });
      emit({ type: 'artifact_created', artifact: art });

      const root = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
      const apiErr = Object.assign(
        new Error('Failed to process successful response', {
          cause: new TypeError('terminated', { cause: root }),
        }),
        { statusCode: 200 },
      );
      throw apiErr;
    },
  });

  const { task } = hub.dispatchMessage(room.id, { content: '给出协同开发思路', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  const messages = repos.messages.listByRoom(room.id);
  // user -> partial personal -> system error
  assert.equal(messages.length, 3);
  assert.equal(messages[0].senderType, 'user');
  assert.equal(messages[1].senderType, 'personal');
  assert.equal(messages[1].content, '建议先拆分步骤：');
  assert.equal(messages[1].reasoning, '梳理方案中');
  assert.ok((messages[1].reasoningDurationMs ?? -1) >= 0);
  assert.equal(messages[1].toolCalls?.length, 2);
  assert.equal(messages[1].toolCalls?.[0].status, 'completed');
  assert.equal(messages[1].toolCalls?.[1].status, 'error');
  assert.equal(messages[1].toolCalls?.[1].outputSummary, '任务异常中断，工具未完成');
  assert.deepEqual(
    messages[1].segments?.map((s) => s.type),
    ['reasoning', 'tools', 'text', 'tools'],
  );
  assert.equal(messages[1].artifactIds.length, 1);

  assert.equal(messages[2].senderType, 'system');
  assert.deepEqual(messages[2].artifactIds, []);
  assert.match(messages[2].content, /Failed to process successful response/);
  assert.match(messages[2].content, /UND_ERR_SOCKET: other side closed/);

  const createdOrder = events
    .filter((e): e is Extract<RoomStreamEvent, { type: 'message_created' }> => e.type === 'message_created')
    .map((e) => e.message.senderType);
  assert.deepEqual(createdOrder, ['user', 'personal', 'system']);

  const failedTask = repos.tasks.getById(task.id)!;
  assert.equal(failedTask.status, 'failed');
  assert.equal(failedTask.summary, '建议先拆分步骤：');
  assert.match(failedTask.error ?? '', /UND_ERR_SOCKET: other side closed/);
  assert.equal(failedTask.outputArtifactIds.length, 1);

  // Early failure with zero output creates only the system error message
  failImmediately = true;
  hub.dispatchMessage(room.id, { content: '立刻失败', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  const afterEarlyFail = repos.messages.listByRoom(room.id);
  assert.equal(afterEarlyFail.length, 5);
  assert.equal(afterEarlyFail[3].senderType, 'user');
  assert.equal(afterEarlyFail[4].senderType, 'system');
  assert.equal(afterEarlyFail[4].content, 'Task error (personal): preflight failed');
});

test('RoomHub persists partial assistant output on adapter failed event and on mid-turn cancellation', async (t) => {
  const { repos, adapters, bus, hub, workspacePath } = setup(t);
  const room = repos.rooms.create(
    { title: 'PartialOnFailAndCancel', workspacePath, participants: ['agy'] },
    'default-personal',
  );

  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  let mode: 'emit-failed' | 'cancel-with-output' | 'cancel-empty' = 'emit-failed';
  let releaseHold!: () => void;
  let readyHold!: () => void;

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {
      releaseHold?.();
    },
    run: async ({ signal, emit }) => {
      if (mode === 'emit-failed') {
        emit({ type: 'text_delta', delta: '执行到一半出错了' });
        emit({ type: 'failed', error: 'adapter reported failure' });
        return;
      }
      if (mode === 'cancel-with-output') {
        emit({ type: 'reasoning_delta', delta: '准备分析文件' });
        emit({ type: 'text_delta', delta: '已读完配置文件，正在继续' });
        emit({
          type: 'tool_start',
          toolCallId: 'c_hold',
          toolName: 'run_command',
          input: { CommandLine: 'sleep 10' },
        });
      }
      readyHold();
      await new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
      if (signal.aborted) return;
    },
  });

  // 1. Adapter emits `failed` event mid-turn
  hub.dispatchMessage(room.id, { content: '@agy fail event', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  let msgs = repos.messages.listByRoom(room.id);
  assert.deepEqual(
    msgs.map((m) => [m.senderType, m.content]),
    [
      ['user', '@agy fail event'],
      ['agy', '执行到一半出错了'],
      ['system', 'Task failed (agy): adapter reported failure'],
    ],
  );

  // 2. Mid-turn cancelTask preserves partial output BEFORE task_updated(cancelled)
  mode = 'cancel-with-output';
  const waitReady1 = new Promise<void>((resolve) => {
    readyHold = resolve;
  });
  const startEventIdx = events.length;
  const { task: cancelledWithOutput } = hub.dispatchMessage(room.id, {
    content: '@agy cancel me',
    inputArtifactIds: [],
  });
  await waitReady1;

  const cancelledTask = await hub.cancelTask(cancelledWithOutput.id);
  assert.equal(cancelledTask?.status, 'cancelled');
  assert.equal(cancelledTask?.summary, '已读完配置文件，正在继续');

  msgs = repos.messages.listByRoom(room.id);
  assert.equal(msgs.length, 5);
  assert.equal(msgs[3].senderType, 'user');
  assert.equal(msgs[4].senderType, 'agy');
  assert.equal(msgs[4].content, '已读完配置文件，正在继续');
  assert.equal(msgs[4].reasoning, '准备分析文件');
  assert.equal(msgs[4].toolCalls?.[0].status, 'error');
  assert.equal(msgs[4].toolCalls?.[0].outputSummary, '任务已停止，工具未完成');

  const cancelEvents = events.slice(startEventIdx);
  const partialCreatedIdx = cancelEvents.findIndex(
    (e) => e.type === 'message_created' && e.message.id === msgs[4].id,
  );
  const cancelledStatusIdx = cancelEvents.findIndex(
    (e) => e.type === 'task_updated' && e.task.id === cancelledWithOutput.id && e.task.status === 'cancelled',
  );
  assert.ok(partialCreatedIdx >= 0);
  assert.ok(cancelledStatusIdx > partialCreatedIdx);

  // 3. Cancel with zero output creates no assistant message
  mode = 'cancel-empty';
  const waitReady2 = new Promise<void>((resolve) => {
    readyHold = resolve;
  });
  const { task: emptyCancelTask } = hub.dispatchMessage(room.id, {
    content: '@agy cancel empty',
    inputArtifactIds: [],
  });
  await waitReady2;
  await hub.cancelTask(emptyCancelTask.id);
  msgs = repos.messages.listByRoom(room.id);
  assert.equal(msgs.length, 6);
  assert.equal(msgs[5].senderType, 'user');
  assert.equal(msgs[5].content, '@agy cancel empty');
});
