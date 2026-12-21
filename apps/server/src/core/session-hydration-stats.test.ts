import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { advanceDraft, startDraft, type ChatMessage } from '@l2y/shared';
import Database from 'better-sqlite3';
import {
  createRepositories,
  hydrateLegacyPlanExitMessages,
  hydrateLegacyToolCallDetails,
} from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { setup } from './session.test-helpers.js';

test('GET /api/rooms/:id/messages hydrates legacy exit_plan_mode tool calls from acp_messages', async (t) => {
  const { repos, app, workspacePath } = setup(t);
  const room = repos.rooms.create({ title: 'LegacyPlanHydration', workspacePath, participants: ['personal', 'agy'] }, 'default-personal');

  repos.acpMessages.append({
    roomId: room.id,
    taskId: 't-legacy-1',
    direction: 'in',
    method: 'session/update',
    sessionUpdate: 'tool_call',
    payload: {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_legacy_solo',
          name: 'exit_plan_mode',
          status: 'in_progress',
          rawInput: { plan: '# Plan: Legacy Solo\n\nFull markdown body' },
        },
      },
    },
  });
  repos.acpMessages.append({
    roomId: room.id,
    taskId: 't-legacy-2',
    direction: 'in',
    method: 'session/update',
    sessionUpdate: 'tool_call_update',
    payload: {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_legacy_mixed',
          name: 'exit_plan_mode',
          status: 'completed',
          args: { plan: '# Plan: Legacy Mixed\n\nStep A' },
        },
      },
    },
  });

  // 1. Solo exit_plan_mode in segments
  repos.messages.create({
    roomId: room.id,
    senderType: 'agy',
    senderName: 'Agy',
    content: 'Implemented!',
    toolCalls: [
      {
        toolCallId: 'call_legacy_solo',
        toolName: 'exit_plan_mode',
        status: 'completed',
        inputSummary: 'plan="# Plan: Legacy Solo…"',
        outputSummary: 'Run exit_plan_mode',
      },
    ],
    segments: [
      {
        type: 'tools',
        calls: [
          {
            toolCallId: 'call_legacy_solo',
            toolName: 'exit_plan_mode',
            status: 'completed',
            inputSummary: 'plan="# Plan: Legacy Solo…"',
            outputSummary: 'Run exit_plan_mode',
          },
        ],
      },
      { type: 'text', content: 'Implemented!' },
    ],
    taskId: 't-legacy-1',
    artifactIds: [],
  });

  // 2. Mixed read_file -> exit_plan_mode -> edit_file in one tools segment
  repos.messages.create({
    roomId: room.id,
    senderType: 'agy',
    senderName: 'Agy',
    content: 'Done',
    toolCalls: [
      { toolCallId: 'call_r1', toolName: 'read_file', status: 'completed' },
      { toolCallId: 'call_legacy_mixed', toolName: 'exit_plan_mode', status: 'completed' },
      { toolCallId: 'call_e1', toolName: 'edit_file', status: 'completed' },
    ],
    segments: [
      {
        type: 'tools',
        calls: [
          { toolCallId: 'call_r1', toolName: 'read_file', status: 'completed' },
          { toolCallId: 'call_legacy_mixed', toolName: 'exit_plan_mode', status: 'completed' },
          { toolCallId: 'call_e1', toolName: 'edit_file', status: 'completed' },
        ],
      },
      { type: 'text', content: 'Done' },
    ],
    taskId: 't-legacy-2',
    artifactIds: [],
  });

  // 3. Unsegmented legacy message with reasoning + exit_plan_mode
  repos.messages.create({
    roomId: room.id,
    senderType: 'agy',
    senderName: 'Agy',
    content: 'Old msg',
    reasoning: 'Old thinking',
    reasoningDurationMs: 500,
    toolCalls: [{ toolCallId: 'call_legacy_solo', toolName: 'exit_plan_mode', status: 'completed' }],
    taskId: 't-legacy-1',
    artifactIds: [],
  });

  const res = await app.request(`/api/rooms/${room.id}/messages`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { messages: ChatMessage[] };
  assert.equal(body.messages.length, 3);

  const [m1, m2, m3] = body.messages;
  assert.equal(m1.toolCalls, undefined);
  assert.deepEqual(m1.segments, [
    { type: 'plan_exit', toolCallId: 'call_legacy_solo', plan: '# Plan: Legacy Solo\n\nFull markdown body' },
    { type: 'text', content: 'Implemented!' },
  ]);

  assert.deepEqual(
    m2.toolCalls?.map((c) => c.toolCallId),
    ['call_r1', 'call_e1'],
  );
  assert.deepEqual(
    m2.segments?.map((s) => s.type),
    ['tools', 'plan_exit', 'tools', 'text'],
  );
  assert.deepEqual(m2.segments?.[1], {
    type: 'plan_exit',
    toolCallId: 'call_legacy_mixed',
    plan: '# Plan: Legacy Mixed\n\nStep A',
  });

  assert.equal(m3.toolCalls, undefined);
  assert.deepEqual(m3.segments, [
    { type: 'reasoning', content: 'Old thinking', durationMs: 500 },
    { type: 'plan_exit', toolCallId: 'call_legacy_solo', plan: '# Plan: Legacy Solo\n\nFull markdown body' },
    { type: 'text', content: 'Old msg' },
  ]);

  // Fast path skips getPlans when no legacy exit_plan_mode exists
  let called = false;
  const untouched = hydrateLegacyPlanExitMessages([m1], () => {
    called = true;
    return new Map();
  });
  assert.equal(called, false);
  assert.equal(untouched[0], m1);
});

test('tasks migration adds usage_json, backfills historical Agy usage from acp_messages once, and GET /api/rooms/:id/stats aggregates sessions and tokens', async (t) => {
  const { config, workspacePath } = setup(t);
  const otherWs = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-stats-other-ws-'));
  t.after(() => fs.rmSync(otherWs, { recursive: true, force: true }));

  // 1. Legacy database migration + Agy backfill from acp_messages
  config.dbPath = path.join(workspacePath, 'legacy-usage.db');
  const legacy = new Database(config.dbPath);
  legacy.exec(`
    CREATE TABLE rooms (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      default_persona_id TEXT NOT NULL,
      participants_json TEXT NOT NULL,
      auto_approve INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      prompt TEXT NOT NULL,
      input_artifact_ids_json TEXT NOT NULL,
      external_session_id TEXT,
      status TEXT NOT NULL,
      round INTEGER NOT NULL,
      summary TEXT,
      error TEXT,
      output_artifact_ids_json TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE TABLE acp_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT,
      task_id TEXT,
      external_session_id TEXT,
      direction TEXT NOT NULL,
      method TEXT,
      session_update TEXT,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    INSERT INTO rooms VALUES ('r-legacy', 'Legacy Room', '${workspacePath.replaceAll("'", "''")}', 'default-personal', '["personal","codex","agy"]', 0, 100, 100);
    INSERT INTO tasks VALUES ('t-agy-legacy', 'r-legacy', 'agy', '${workspacePath.replaceAll("'", "''")}', 'hi', '[]', 'agy-ext-legacy', 'completed', 1, 'ok', NULL, '[]', 100, 200);
    INSERT INTO acp_messages (room_id, task_id, external_session_id, direction, method, session_update, payload_json, created_at)
    VALUES
      ('r-legacy', 't-agy-legacy', 'agy-ext-legacy', 'in', 'session/update', 'usage_update', '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-ext-legacy","update":{"sessionUpdate":"usage_update","used":25861,"size":1048576,"_meta":{"antigravity":{"turnUsage":{"inputTokens":3019,"outputTokens":599,"cachedReadTokens":22243,"cachedWriteTokens":0,"thoughtTokens":458,"totalTokens":25861}}}}}}', 150),
      ('r-legacy', 't-agy-legacy', 'agy-ext-legacy', 'in', NULL, NULL, '{"jsonrpc":"2.0","result":{"stopReason":"end_turn","usage":{"inputTokens":3019,"outputTokens":599,"cachedReadTokens":22243,"cachedWriteTokens":0,"thoughtTokens":458,"totalTokens":25861}},"id":5}', 190);
  `);
  legacy.close();

  const migratedDb = initDatabase(config);
  const migratedRepos = createRepositories(migratedDb);
  const backfilledTask = migratedRepos.tasks.getById('t-agy-legacy');
  assert.deepEqual(backfilledTask?.usage, {
    inputTokens: 25262,
    outputTokens: 599,
    totalTokens: 25861,
    cachedInputTokens: 22243,
    cacheWriteTokens: 0,
    reasoningTokens: 458,
    contextUsed: 25861,
    contextSize: 1048576,
  });
  migratedDb.close();

  // Re-opening must be idempotent and skip backfill cleanly
  const reopenedDb = initDatabase(config);
  const reopenedRepos = createRepositories(reopenedDb);
  assert.equal(reopenedRepos.settings.get('task_usage_backfilled_v1'), '1');
  assert.deepEqual(reopenedRepos.tasks.getById('t-agy-legacy')?.usage, backfilledTask?.usage);
  reopenedDb.close();

  // 2. Live RoomHub usage_updated persistence + GET /api/rooms/:id/stats
  const env = setup(t);
  assert.equal((await env.app.request('/api/rooms/missing-room/stats')).status, 404);

  const room = env.repos.rooms.create(
    { title: 'Stats Room', workspacePath: env.workspacePath, participants: ['personal', 'codex', 'agy'] },
    'default-personal',
  );

  // Older unrecorded personal task + older codex session in another workspace
  env.repos.tasks.create({
    id: 't-unrecorded',
    roomId: room.id,
    agent: 'personal',
    workspacePath: env.workspacePath,
    prompt: 'early',
    inputArtifactIds: [],
    status: 'completed',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
    finishedAt: 1100,
  });
  env.repos.tasks.create({
    id: 't-codex-old-ws',
    roomId: room.id,
    agent: 'codex',
    workspacePath: otherWs,
    prompt: 'old ws',
    inputArtifactIds: [],
    externalSessionId: 'codex-other-ws-1',
    usage: {
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 125,
      cachedInputTokens: 40,
      reasoningTokens: 5,
    },
    status: 'completed',
    round: 2,
    outputArtifactIds: [],
    startedAt: 2000,
    finishedAt: 2100,
  });

  env.adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'session_bound', externalSessionId: 'codex-curr-ws-1' });
      emit({
        type: 'usage_updated',
        usage: {
          inputTokens: 500,
          outputTokens: 100,
          totalTokens: 600,
          cachedInputTokens: 200,
          cacheWriteTokens: 10,
          reasoningTokens: 30,
        },
      });
      emit({ type: 'completed', finalText: 'codex done' });
    },
  });
  env.adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({ type: 'session_bound', externalSessionId: 'agy-curr-ws-1' });
      emit({
        type: 'usage_updated',
        usage: {
          inputTokens: 1000,
          outputTokens: 200,
          totalTokens: 1200,
          cachedInputTokens: 700,
          cacheWriteTokens: 0,
          reasoningTokens: 50,
          contextUsed: 1200,
          contextSize: 1048576,
        },
      });
      emit({ type: 'completed', finalText: 'agy done' });
    },
  });

  env.hub.dispatchMessage(room.id, { content: '@codex check', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!env.hub.isRoomBusy(room.id)));

  env.hub.dispatchMessage(room.id, { content: '@agy check', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!env.hub.isRoomBusy(room.id)));

  const statsRes = await env.app.request(`/api/rooms/${room.id}/stats`);
  assert.equal(statsRes.status, 200);
  const { stats } = (await statsRes.json()) as {
    stats: import('@l2y/shared').RoomSessionStats;
  };

  assert.equal(stats.roomId, room.id);
  assert.equal(stats.externalSessions.codex?.sessionId, 'codex-curr-ws-1');
  assert.equal(stats.externalSessions.codex?.workspacePath, env.workspacePath);
  assert.equal(stats.externalSessions.agy?.sessionId, 'agy-curr-ws-1');
  assert.equal(stats.externalSessionHistory.length, 3);

  const { performance: totalsPerf, ...totalsCounts } = stats.totals;
  assert.deepEqual(totalsCounts, {
    taskCount: 4,
    recordedTaskCount: 3,
    inputTokens: 1600,
    outputTokens: 325,
    totalTokens: 1925,
    cachedInputTokens: 940,
    cacheWriteTokens: 10,
    reasoningTokens: 85,
  });
  assert.equal(totalsPerf?.turnCount, 4);
  assert.equal(totalsPerf?.measuredTaskCount, 2);
  assert.equal(totalsPerf?.stepCount, 2);
  assert.equal(totalsPerf?.cacheHitPercent, 58.8);

  const personalStats = stats.byAgent.find((a) => a.agent === 'personal')!;
  assert.equal(personalStats.taskCount, 1);
  assert.equal(personalStats.recordedTaskCount, 0);
  assert.equal(personalStats.totalTokens, 0);

  const codexStats = stats.byAgent.find((a) => a.agent === 'codex')!;
  assert.equal(codexStats.taskCount, 2);
  assert.equal(codexStats.recordedTaskCount, 2);
  assert.equal(codexStats.inputTokens, 600);
  assert.equal(codexStats.outputTokens, 125);
  assert.equal(codexStats.totalTokens, 725);

  const agyStats = stats.byAgent.find((a) => a.agent === 'agy')!;
  assert.equal(agyStats.taskCount, 1);
  assert.equal(agyStats.recordedTaskCount, 1);
  assert.equal(agyStats.latestContextUsed, 1200);
  assert.equal(agyStats.latestContextSize, 1048576);

  assert.equal(stats.recentTasks.length, 4);
  assert.equal(stats.recentTasks[0].agent, 'agy');
});

test('advanceDraft preserves untruncated command inputDetail, persists via RoomHub, and hydrates legacy Agy commands', async (t) => {
  const { repos, adapters, hub, app, workspacePath } = setup(t);

  // 1. advanceDraft keeps full multi-line command in inputDetail while truncating inputSummary at 240 chars,
  //    and omits inputDetail when identical to inputSummary.
  const longCommand = [
    'python3 - <<\'EOF\'',
    'import json, pathlib',
    `items = [${Array.from({ length: 20 }, (_, i) => `"item_${i}"`).join(', ')}]`,
    'print(json.dumps({"count": len(items), "cwd": str(pathlib.Path.cwd())}, indent=2))',
    'EOF',
  ].join('\n');

  let draft = startDraft({
    id: 'task-detail-1',
    roomId: 'room-1',
    agent: 'agy',
    workspacePath: '/tmp',
    prompt: 'hi',
    inputArtifactIds: [],
    status: 'running',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
  });

  draft = advanceDraft(
    draft,
    {
      type: 'tool_start',
      toolCallId: 'cmd_long',
      toolName: 'run_command',
      input: {
        CommandLine: longCommand,
        WaitMsBeforeAsync: 10000,
        toolSummary: 'Audit noise categories, short text, long dumps, and secret patterns',
      },
    },
    1010,
  );
  draft = advanceDraft(
    draft,
    {
      type: 'tool_start',
      toolCallId: 'cmd_short',
      toolName: 'run_command',
      input: { CommandLine: 'ls -la' },
    },
    1020,
  );
  draft = advanceDraft(
    draft,
    {
      type: 'tool_end',
      toolCallId: 'cmd_long',
      toolName: 'run_command',
      outputSummary: 'ok',
      isError: false,
    },
    1030,
  );
  draft = advanceDraft(
    draft,
    {
      type: 'tool_end',
      toolCallId: 'cmd_short',
      toolName: 'run_command',
      outputSummary: 'ok',
      isError: false,
    },
    1040,
  );

  assert.ok((draft.toolCalls[0].inputSummary?.length ?? 0) <= 240);
  assert.ok(draft.toolCalls[0].inputSummary?.endsWith('…'));
  assert.equal(draft.toolCalls[0].inputDetail, longCommand);
  assert.equal(draft.toolCalls[1].inputSummary, 'ls -la');
  assert.equal(draft.toolCalls[1].inputDetail, undefined);

  // 2. RoomHub persists inputDetail on ChatMessage.toolCalls and segments.
  const room = repos.rooms.create(
    { title: 'CommandDetail', workspacePath, participants: ['agy'] },
    'default-personal',
  );
  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    cancel: async () => {},
    run: async ({ emit }) => {
      emit({
        type: 'tool_start',
        toolCallId: 'live_cmd',
        toolName: 'run_command',
        input: {
          CommandLine: longCommand,
          toolSummary: 'Run audit script',
        },
      });
      emit({
        type: 'tool_end',
        toolCallId: 'live_cmd',
        toolName: 'run_command',
        outputSummary: 'done',
        isError: false,
      });
      emit({ type: 'completed', finalText: 'All checked.' });
    },
  });

  hub.dispatchMessage(room.id, { content: '@agy run', inputArtifactIds: [] });
  await t.waitFor(() => assert.ok(!hub.isRoomBusy(room.id)));

  const persisted = repos.messages.listByRoom(room.id).at(-1)!;
  assert.equal(persisted.toolCalls?.[0].inputDetail, longCommand);
  const toolsSeg = persisted.segments?.find((s) => s.type === 'tools');
  assert.equal(toolsSeg?.type === 'tools' ? toolsSeg.calls[0].inputDetail : undefined, longCommand);

  // 3. GET /api/rooms/:id/messages hydrates legacy Agy tool calls from acp_messages.
  const legacyRoom = repos.rooms.create(
    { title: 'LegacyCommandHydration', workspacePath, participants: ['agy'] },
    'default-personal',
  );
  const legacyCmd = `${'echo hello && '.repeat(25)}echo done`;
  repos.acpMessages.append({
    roomId: legacyRoom.id,
    taskId: 'legacy-task-1',
    direction: 'in',
    method: 'session/update',
    sessionUpdate: 'tool_call',
    payload: {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'legacy_cmd_1',
          name: 'run_command',
          status: 'in_progress',
          rawInput: {
            CommandLine: legacyCmd,
            toolSummary: 'Long legacy command',
          },
        },
      },
    },
  });

  repos.messages.create({
    roomId: legacyRoom.id,
    senderType: 'agy',
    senderName: 'Agy',
    content: 'Finished',
    artifactIds: [],
    toolCalls: [
      {
        toolCallId: 'legacy_cmd_1',
        toolName: 'run_command',
        status: 'completed',
        inputSummary: `Long legacy command · ${legacyCmd}`.slice(0, 239) + '…',
        outputSummary: 'done',
      },
    ],
    segments: [
      {
        type: 'tools',
        calls: [
          {
            toolCallId: 'legacy_cmd_1',
            toolName: 'run_command',
            status: 'completed',
            inputSummary: `Long legacy command · ${legacyCmd}`.slice(0, 239) + '…',
            outputSummary: 'done',
          },
        ],
      },
      { type: 'text', content: 'Finished' },
    ],
  });

  const res = await app.request(`/api/rooms/${legacyRoom.id}/messages`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { messages: ChatMessage[] };
  assert.equal(body.messages[0].toolCalls?.[0].inputDetail, legacyCmd);
  const legacyToolsSeg = body.messages[0].segments?.[0];
  assert.equal(legacyToolsSeg?.type === 'tools' ? legacyToolsSeg.calls[0].inputDetail : undefined, legacyCmd);

  // Fast path skips getDetails when all Agy tool calls already have inputDetail or sender is not agy.
  let queried = false;
  const skipped = hydrateLegacyToolCallDetails(body.messages, () => {
    queried = true;
    return new Map();
  });
  assert.equal(queried, false);
  assert.equal(skipped, body.messages);
});
