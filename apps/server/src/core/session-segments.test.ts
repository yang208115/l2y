import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  advanceDraft,
  finalizeDraftSegments,
  partitionTurnSegments,
  resolveCompletedText,
  splitDraftAtSteer,
  startDraft,
  stripCodexDirectives,
  type MessageSegment,
  type RoomStreamEvent,
} from '@l2y/shared';
import { AdapterRegistry } from '../adapters/types.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { ApprovalGate } from './approvals.js';
import { ArtifactStore } from './artifacts.js';
import { RoomEventBus } from './events.js';
import { RoomHub } from './hub.js';
import { setup } from './session.test-helpers.js';

test('RoomHub tracks interleaved segments across streaming & DB persistence and emits approval status', async (t) => {
  const { repos, adapters, bus, hub, workspacePath, config } = setup(t);
  config.dbPath = path.join(workspacePath, 'interleaved.db');
  const db2 = initDatabase(config);
  const repos2 = createRepositories(db2);
  const bus2 = new RoomEventBus();
  const store2 = new ArtifactStore(config, repos2.artifacts, bus2);
  const gate2 = new ApprovalGate(repos2.approvals, bus2, 5000);
  const adapters2 = new AdapterRegistry();
  const hub2 = new RoomHub(repos2, bus2, gate2, store2, adapters2);

  const room = repos2.rooms.create({ title: 'Interleaved', workspacePath, participants: ['agy'] }, 'default-personal');
  const events: RoomStreamEvent[] = [];
  bus2.subscribe(room.id, (evt) => events.push(evt));

  let liveDraftSnapshot: ReturnType<typeof hub2.getDraft>;
  let approvalDraftSnapshot: ReturnType<typeof hub2.getDraft>;

  adapters2.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit, requestApproval }) => {
      emit({ type: 'reasoning_delta', delta: 'First thought' });
      await delay(10);
      emit({ type: 'text_delta', delta: 'Checking files...' });
      emit({ type: 'tool_start', toolCallId: 't1', toolName: 'run_command', input: { CommandLine: 'ls' } });
      const approvalPromise = requestApproval({
        roomId: room.id,
        taskId: repos2.tasks.listByRoom(room.id, 1)[0].id,
        agent: 'agy',
        toolName: 'run_command',
        description: 'ls',
        payload: { command: 'ls' },
      });
      await t.waitFor(() => {
        const pending = repos2.approvals.listPending(room.id);
        assert.equal(pending.length, 1);
      });
      approvalDraftSnapshot = hub2.getDraft(room.id);
      const [pendingApproval] = repos2.approvals.listPending(room.id);
      gate2.resolve(pendingApproval.id, true);
      assert.equal(await approvalPromise, true);
      emit({ type: 'tool_end', toolCallId: 't1', toolName: 'run_command', outputSummary: 'ok', isError: false });
      liveDraftSnapshot = hub2.getDraft(room.id);
      emit({ type: 'reasoning_delta', delta: 'Second thought' });
      await delay(10);
      emit({ type: 'text_delta', delta: 'All done.' });
      emit({ type: 'completed', finalText: 'Checking files...All done.' });
    },
  });

  hub2.dispatchMessage(room.id, { content: '@agy check', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub2.isRoomBusy(room.id)));

  assert.equal(approvalDraftSnapshot?.status, 'waiting_approval');
  assert.match(approvalDraftSnapshot?.statusDetail ?? '', /等待审批 run_command/);
  assert.equal(liveDraftSnapshot?.status, 'running');
  assert.equal(liveDraftSnapshot?.statusDetail, undefined);
  assert.deepEqual(
    liveDraftSnapshot?.segments?.map((s) => s.type),
    ['reasoning', 'text', 'tools'],
  );

  const statusEvents = events.filter((e) => e.type === 'agent_event' && e.event.type === 'status');
  assert.equal(statusEvents.length, 2);

  db2.close();

  const reopened = initDatabase(config);
  t.after(() => reopened.close());
  const persisted = createRepositories(reopened).messages.listByRoom(room.id).at(-1)!;
  assert.equal(persisted.content, 'Checking files...\n\nAll done.');
  assert.equal(persisted.reasoning, 'First thought\n\nSecond thought');
  assert.equal(persisted.segments?.length, 5);
  assert.deepEqual(
    persisted.segments?.map((s) => s.type),
    ['reasoning', 'text', 'tools', 'reasoning', 'text'],
  );
  assert.equal(persisted.segments?.[0].type === 'reasoning' && persisted.segments[0].startedAt, undefined);
  assert.ok(persisted.segments?.[0].type === 'reasoning' && persisted.segments[0].durationMs >= 5);
  assert.equal(persisted.segments?.[1].type === 'text' && persisted.segments[1].content, 'Checking files...');
  assert.equal(persisted.segments?.[2].type === 'tools' && persisted.segments[2].calls[0].status, 'completed');
  assert.equal(persisted.segments?.[4].type === 'text' && persisted.segments[4].content, 'All done.');

  void repos;
  void adapters;
  void bus;
  void hub;
});

test('advanceDraft handles tool_output append/replace/tail-truncation, steps_updated, and clean persisted toolCalls', async (t) => {
  const { advanceDraft, MAX_TOOL_OUTPUT_CHARS, startDraft } = await import('@l2y/shared');
  const { repos, adapters, hub, workspacePath } = setup(t);

  const initial = startDraft({
    id: 't-draft',
    roomId: 'r-draft',
    agent: 'agy',
    workspacePath,
    prompt: 'build',
    inputArtifactIds: [],
    status: 'running',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
  });

  let draft = advanceDraft(initial, {
    type: 'steps_updated',
    steps: [
      { title: 'Edit file', status: 'done' },
      { title: 'Run build', status: 'in_progress' },
    ],
  }, 1050);
  assert.deepEqual(draft.steps, [
    { title: 'Edit file', status: 'done' },
    { title: 'Run build', status: 'in_progress' },
  ]);

  draft = advanceDraft(draft, {
    type: 'tool_start',
    toolCallId: 'c1',
    toolName: 'run_command',
    input: { CommandLine: 'makepkg -f', WaitMsBeforeAsync: 10000, toolSummary: 'Build package' },
  }, 1100);
  assert.equal(draft.toolCalls[0].startedAt, 1100);
  assert.equal(draft.toolCalls[0].inputSummary, 'Build package · makepkg -f');

  draft = advanceDraft(draft, {
    type: 'tool_output',
    toolCallId: 'c1',
    toolName: 'run_command',
    output: 'part-1\r\n',
    mode: 'append',
  }, 1200);
  assert.equal(draft.toolCalls[0].outputSummary, 'part-1\n');

  const bigTail = `${'A'.repeat(MAX_TOOL_OUTPUT_CHARS)}TAIL_OK`;
  draft = advanceDraft(draft, {
    type: 'tool_output',
    toolCallId: 'c1',
    toolName: 'run_command',
    output: bigTail,
    mode: 'replace',
  }, 1300);
  assert.match(draft.toolCalls[0].outputSummary ?? '', /^\.\.\. \(前 7 字符已省略\)\n/);
  assert.ok(draft.toolCalls[0].outputSummary?.endsWith('TAIL_OK'));

  draft = advanceDraft(draft, {
    type: 'tool_end',
    toolCallId: 'c1',
    toolName: 'run_command',
    outputSummary: '',
    isError: false,
  }, 1500);
  assert.equal(draft.toolCalls[0].startedAt, 1100);
  assert.equal(draft.toolCalls[0].finishedAt, 1500);
  assert.ok(draft.toolCalls[0].outputSummary?.endsWith('TAIL_OK'));

  // RoomHub persistence strips streaming timestamps from ChatMessage.toolCalls
  const room = repos.rooms.create({ title: 'PersistClean', workspacePath, participants: ['agy'] }, 'default-personal');
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'tool_start', toolCallId: 'k1', toolName: 'run_command', input: { CommandLine: 'echo hi' } });
      emit({ type: 'tool_output', toolCallId: 'k1', toolName: 'run_command', output: 'hi\n', mode: 'append' });
      emit({ type: 'tool_end', toolCallId: 'k1', toolName: 'run_command', outputSummary: 'hi', isError: false });
      emit({ type: 'completed', finalText: 'done' });
    },
  });
  hub.dispatchMessage(room.id, { content: '@agy run', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  const persisted = repos.messages.listByRoom(room.id).at(-1)!;
  assert.deepEqual(persisted.toolCalls, [
    { toolCallId: 'k1', toolName: 'run_command', status: 'completed', inputSummary: 'echo hi', outputSummary: 'hi' },
  ]);
});

test('stream draft reducer and Hub handle plan_exited upserts, ordering, trace preservation, and steer splitting', async (t) => {
  let draft = startDraft({
    id: 'task-plan',
    roomId: 'room-plan',
    agent: 'agy',
    workspacePath: '/tmp',
    prompt: 'make plan',
    inputArtifactIds: [],
    status: 'running',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
  });

  draft = advanceDraft(draft, { type: 'tool_start', toolCallId: 'c1', toolName: 'read_file', input: { Path: 'a.ts' } }, 1010);
  draft = advanceDraft(draft, { type: 'tool_end', toolCallId: 'c1', toolName: 'read_file', outputSummary: 'ok' }, 1020);
  draft = advanceDraft(draft, { type: 'plan_exited', toolCallId: 'p1', plan: '' }, 1030);
  draft = advanceDraft(draft, { type: 'plan_exited', toolCallId: 'p1', plan: '# Plan: Updated\n\nDetails' }, 1040);
  draft = advanceDraft(draft, { type: 'tool_start', toolCallId: 'c2', toolName: 'edit_file', input: { Path: 'a.ts' } }, 1050);
  draft = advanceDraft(draft, { type: 'tool_end', toolCallId: 'c2', toolName: 'edit_file', outputSummary: 'diff' }, 1060);

  assert.deepEqual(
    draft.toolCalls.map((c) => c.toolName),
    ['read_file', 'edit_file'],
  );
  assert.deepEqual(
    draft.segments?.map((s) => s.type),
    ['tools', 'plan_exit', 'tools'],
  );
  assert.deepEqual(draft.segments?.[1], {
    type: 'plan_exit',
    toolCallId: 'p1',
    plan: '# Plan: Updated\n\nDetails',
  });

  const finalized = finalizeDraftSegments(draft, 'All set', 1070);
  assert.deepEqual(
    finalized?.map((s) => s.type),
    ['tools', 'plan_exit', 'tools', 'text'],
  );

  // Plan-only trace before finalText should still preserve finalText via hasTrace
  let soloDraft = startDraft({
    id: 'task-plan-solo',
    roomId: 'room-plan',
    agent: 'agy',
    workspacePath: '/tmp',
    prompt: 'plan only',
    inputArtifactIds: [],
    status: 'running',
    round: 1,
    outputArtifactIds: [],
    startedAt: 2000,
  });
  soloDraft = advanceDraft(soloDraft, { type: 'plan_exited', toolCallId: 'p2', plan: '# Plan: Solo' }, 2010);
  const soloSegments = finalizeDraftSegments(soloDraft, 'Summary text', 2020);
  assert.deepEqual(soloSegments, [
    { type: 'plan_exit', toolCallId: 'p2', plan: '# Plan: Solo' },
    { type: 'text', content: 'Summary text' },
  ]);

  const split = splitDraftAtSteer(soloDraft, 2030);
  assert.deepEqual(split.flushed?.segments, [{ type: 'plan_exit', toolCallId: 'p2', plan: '# Plan: Solo' }]);
  assert.deepEqual(split.nextDraft.segments, []);

  // Hub end-to-end: turn that completes immediately after plan_exited does not emit empty-response placeholder
  const { repos, adapters, hub, workspacePath } = setup(t);
  const room = repos.rooms.create({ title: 'PlanOnlyTurn', workspacePath, participants: ['personal', 'agy'] }, 'default-personal');
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'plan_exited', toolCallId: 'call_hub_plan', plan: '# Plan: Hub\n\nBody' });
      emit({ type: 'completed', finalText: '' });
    },
  });

  hub.dispatchMessage(room.id, { content: '@agy plan', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));
  const persisted = repos.messages.listByRoom(room.id).at(-1)!;
  assert.equal(persisted.content, '');
  assert.equal(persisted.toolCalls, undefined);
  assert.deepEqual(persisted.segments, [
    { type: 'plan_exit', toolCallId: 'call_hub_plan', plan: '# Plan: Hub\n\nBody' },
  ]);
});

test('advanceDraft splits consecutive text deltas when newSegment is true', () => {
  const baseTask = {
    id: 'task-split',
    roomId: 'room-1',
    agent: 'agy' as const,
    workspacePath: '/tmp',
    prompt: 'hi',
    inputArtifactIds: [],
    status: 'running' as const,
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
  };
  let draft = startDraft(baseTask);
  draft = advanceDraft(draft, { type: 'text_delta', delta: '进度汇报' }, 1010);
  draft = advanceDraft(draft, { type: 'text_delta', delta: '中…' }, 1020);
  draft = advanceDraft(draft, { type: 'text_delta', delta: '最终结论', newSegment: true }, 1030);
  draft = advanceDraft(draft, { type: 'text_delta', delta: '完成！' }, 1040);

  assert.deepEqual(draft.segments, [
    { type: 'text', content: '进度汇报中…' },
    { type: 'text', content: '最终结论完成！' },
  ]);
  assert.equal(draft.content, '进度汇报中…\n\n最终结论完成！');
  assert.equal(resolveCompletedText(draft, '进度汇报中…最终结论完成！'), '进度汇报中…\n\n最终结论完成！');
});

test('partitionTurnSegments collapses completed execution process and preserves segment indices', () => {
  // 1. Live streaming draft never collapses.
  const screenshotShape: MessageSegment[] = [
    { type: 'reasoning', content: 'Checking config', durationMs: 3200 },
    { type: 'text', content: '主人~ 嘻阳先确认一下配置喵！' },
    {
      type: 'tools',
      calls: [
        { toolCallId: 't1', toolName: 'read_file', status: 'completed' },
        { toolCallId: 't2', toolName: 'read_file', status: 'completed' },
      ],
    },
    { type: 'reasoning', content: 'Draft answer', durationMs: 5000 },
    { type: 'text', content: '\n\n可以关掉喵！结论是直接在 vite.config.ts 里把 server.hmr 设为 false 就行。' },
    { type: 'reasoning', content: 'Refining final answer', durationMs: 5700 },
    { type: 'text', content: '\n\n**可以关掉喵！** 三个方案供选择：' },
  ];

  const livePartition = partitionTurnSegments(screenshotShape, { collapseProcess: false });
  assert.equal(livePartition.processSegments.length, 0);
  assert.equal(livePartition.visibleSegments.length, 7);

  // 2. Completed multi-step turn collapses everything before the final text and keeps original indices.
  const completedPartition = partitionTurnSegments(screenshotShape, { collapseProcess: true });
  assert.deepEqual(
    completedPartition.processSegments.map((entry) => entry.index),
    [0, 1, 2, 3, 4, 5],
  );
  assert.deepEqual(
    completedPartition.visibleSegments.map((entry) => entry.index),
    [6],
  );
  assert.deepEqual(completedPartition.processSummary, {
    reportCount: 2,
    toolCallCount: 2,
    reasoningCount: 3,
    reasoningDurationMs: 13900,
    planCount: 0,
    hasToolError: false,
  });
  assert.equal(completedPartition.finalText, '**可以关掉喵！** 三个方案供选择：');

  // 3. Consecutive progress + final report shape (09:18 fix) also collapses cleanly.
  const consecutiveShape: MessageSegment[] = [
    { type: 'reasoning', content: 'Planning', durationMs: 4800 },
    { type: 'plan_exit', toolCallId: 'p1', plan: '# Plan' },
    { type: 'text', content: '正在修改配置喵！' },
    {
      type: 'tools',
      calls: [{ toolCallId: 't1', toolName: 'edit_file', status: 'completed' }],
    },
    { type: 'text', content: '正在运行验证喵~' },
    { type: 'text', content: '好啦主人~ 已经全部改完啦！' },
  ];
  const consecutivePartition = partitionTurnSegments(consecutiveShape, { collapseProcess: true });
  assert.deepEqual(
    consecutivePartition.processSegments.map((entry) => entry.index),
    [0, 1, 2, 3, 4],
  );
  assert.equal(consecutivePartition.processSummary?.reportCount, 2);
  assert.equal(consecutivePartition.processSummary?.planCount, 1);
  assert.equal(consecutivePartition.processSummary?.toolCallCount, 1);
  assert.equal(consecutivePartition.finalText, '好啦主人~ 已经全部改完啦！');

  // 4. Compact 1-2 trace prefixes without intermediate text stay uncollapsed.
  for (const compact of [
    [
      { type: 'reasoning', content: 'Thinking', durationMs: 1200 },
      { type: 'text', content: 'Direct answer' },
    ],
    [
      { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }] },
      { type: 'text', content: 'Direct answer' },
    ],
    [
      { type: 'reasoning', content: 'Thinking', durationMs: 1200 },
      { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }] },
      { type: 'text', content: 'Direct answer' },
    ],
  ] satisfies MessageSegment[][]) {
    const res = partitionTurnSegments(compact, { collapseProcess: true });
    assert.equal(res.processSegments.length, 0);
    assert.equal(res.visibleSegments.length, compact.length);
  }

  // 5. Deep tool-only stack (>= 3 meaningful blocks with tools/plans) collapses even without intermediate text.
  const deepToolsOnly: MessageSegment[] = [
    { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }] },
    { type: 'reasoning', content: 'Step 2', durationMs: 1000 },
    { type: 'tools', calls: [{ toolCallId: 't2', toolName: 'run_command', status: 'error' }] },
    { type: 'reasoning', content: 'Step 3', durationMs: 500 },
    { type: 'text', content: 'Done with diagnostics.' },
  ];
  const deepRes = partitionTurnSegments(deepToolsOnly, { collapseProcess: true });
  assert.equal(deepRes.processSegments.length, 4);
  assert.equal(deepRes.processSummary?.hasToolError, true);
  assert.equal(deepRes.processSummary?.reportCount, 0);
  assert.equal(deepRes.finalText, 'Done with diagnostics.');

  // 6. Interrupted / trailing-execution messages do NOT collapse.
  for (const trailing of [
    [
      { type: 'reasoning', content: 'Start', durationMs: 500 },
      { type: 'text', content: '先看看配置文件。' },
      { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }] },
    ],
    [
      { type: 'text', content: '执行中...' },
      { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'run_command', status: 'completed' }] },
      { type: 'reasoning', content: 'Interrupted before final text', durationMs: 500 },
    ],
  ] satisfies MessageSegment[][]) {
    const res = partitionTurnSegments(trailing, { collapseProcess: true });
    assert.equal(res.processSegments.length, 0);
  }

  // 7. Whitespace-only or cleaned-empty text (e.g. Codex directives) is ignored in reportCount and finalText.
  const cleanedEmptyShape: MessageSegment[] = [
    { type: 'text', content: '   \n\n  ' },
    { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }] },
    { type: 'text', content: '::browser-complete{title="Check"}' },
    { type: 'tools', calls: [{ toolCallId: 't2', toolName: 'edit_file', status: 'completed' }] },
    { type: 'text', content: '最终结果在这里' },
  ];
  const cleanedNoReportRes = partitionTurnSegments(cleanedEmptyShape, {
    collapseProcess: true,
    cleanText: (text) => stripCodexDirectives(text),
  });
  assert.equal(cleanedNoReportRes.processSegments.length, 0);

  const directiveFilteredShape: MessageSegment[] = [
    { type: 'text', content: '先查一下' },
    { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'read_file', status: 'completed' }] },
    { type: 'text', content: '::browser-complete{title="Check"}' },
    { type: 'text', content: '最终结果在这里' },
    { type: 'text', content: '::browser-complete{title="Tail"}' },
  ];
  const cleanedRes = partitionTurnSegments(directiveFilteredShape, {
    collapseProcess: true,
    cleanText: (text) => stripCodexDirectives(text),
  });
  assert.equal(cleanedRes.processSegments.length, 3);
  assert.equal(cleanedRes.processSummary?.reportCount, 1);
  assert.equal(cleanedRes.processSummary?.toolCallCount, 1);
  assert.equal(cleanedRes.finalText, '最终结果在这里');

  // 8. Substantial final report followed by a short closing tail (e.g. post-update_steps wrap-up) stays visible.
  const fullFinalReport = `主人~修好啦！${'根因与改动明细。'.repeat(60)}`;
  const shortClosingTail = '全部步骤已完成并标记为 done 喵，主人重启服务端后就可以实测啦！';
  const waitProgress = '测试 13/13 全绿，类型检查也过了，正在完成 build 和 diff 统计，等后台通知完成。';
  const wrapUpShape: MessageSegment[] = [
    { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'run_command', status: 'completed' }] },
    { type: 'text', content: waitProgress },
    { type: 'text', content: fullFinalReport },
    { type: 'text', content: shortClosingTail },
  ];
  const wrapUpRes = partitionTurnSegments(wrapUpShape, { collapseProcess: true });
  assert.deepEqual(
    wrapUpRes.processSegments.map((entry) => entry.index),
    [0, 1],
  );
  assert.deepEqual(
    wrapUpRes.visibleSegments.map((entry) => entry.index),
    [2, 3],
  );
  assert.equal(wrapUpRes.finalText, `${fullFinalReport}\n\n${shortClosingTail}`);

  // 9. Medium final report (~180 chars) followed by a tiny closing tail (~25 chars) after collapsible trace keeps both visible.
  const mediumReport = `已完成全部检查并修正了两处边界条件，${'详细验证均通过。'.repeat(20)}`;
  const tinyTail = '全部步骤均已标记完成喵，主人随时可以查收~';
  const mediumWrapShape: MessageSegment[] = [
    { type: 'reasoning', content: 'Inspect files', durationMs: 500 },
    { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'edit_file', status: 'completed' }] },
    { type: 'reasoning', content: 'Verify result', durationMs: 400 },
    { type: 'text', content: mediumReport },
    { type: 'text', content: tinyTail },
  ];
  const mediumWrapRes = partitionTurnSegments(mediumWrapShape, { collapseProcess: true });
  assert.deepEqual(
    mediumWrapRes.processSegments.map((entry) => entry.index),
    [0, 1, 2],
  );
  assert.deepEqual(
    mediumWrapRes.visibleSegments.map((entry) => entry.index),
    [3, 4],
  );
  assert.equal(mediumWrapRes.finalText, `${mediumReport}\n\n${tinyTail}`);

  // 10. Short progress update (~150 chars) followed by a long final report (~1200 chars) still collapses the progress update.
  const shortProgress = `正在运行验证并检查剩余改动，${'进度正常。'.repeat(28)}`;
  const longFinalReport = `全部验证通过！${'完整总结内容。'.repeat(180)}`;
  const progressBeforeLongShape: MessageSegment[] = [
    { type: 'tools', calls: [{ toolCallId: 't1', toolName: 'run_command', status: 'completed' }] },
    { type: 'text', content: shortProgress },
    { type: 'text', content: longFinalReport },
  ];
  const progressBeforeLongRes = partitionTurnSegments(progressBeforeLongShape, { collapseProcess: true });
  assert.deepEqual(
    progressBeforeLongRes.processSegments.map((entry) => entry.index),
    [0, 1],
  );
  assert.deepEqual(
    progressBeforeLongRes.visibleSegments.map((entry) => entry.index),
    [2],
  );
  assert.equal(progressBeforeLongRes.finalText, longFinalReport);

  // 11. Consecutive substantial + tiny text segments with no preceding trace remain uncollapsed.
  const noTraceShape: MessageSegment[] = [
    { type: 'text', content: '完整正文内容。'.repeat(75) },
    { type: 'text', content: '收尾一句喵~'.repeat(5) },
  ];
  const noTraceRes = partitionTurnSegments(noTraceShape, { collapseProcess: true });
  assert.equal(noTraceRes.processSegments.length, 0);
  assert.deepEqual(
    noTraceRes.visibleSegments.map((entry) => entry.index),
    [0, 1],
  );
});
