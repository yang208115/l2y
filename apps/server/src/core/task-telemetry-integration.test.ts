import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import {
  computeLiveSpeedReading,
  createLiveStreamSpeedState,
  resolveRequestSpeed,
  sanitizeTaskTelemetry,
  type TaskTelemetry,
} from '@l2y/shared';
import { clearAgyTelemetryCache, readAgyConversationTelemetry } from './agy-session-telemetry.js';
import { ContextAnalysisService } from './context-analysis.js';
import { TaskTelemetryTracker } from './task-telemetry.js';
import { pbBytes, pbDuration, pbInt, setupDb } from './task-telemetry.test-helpers.js';

test('SQLite telemetry_json persistence and getRoomSessionStats legacy/new task coexistence', (t) => {
  const { repos } = setupDb(t);
  const room = repos.rooms.create(
    {
      title: 'Telemetry Room',
      workspacePath: '/tmp/ws',
      defaultPersonaId: 'default-personal',
      participants: ['personal', 'codex', 'agy'],
    },
    'default-personal',
  );

  // 1. Legacy task only (telemetry omitted -> telemetry_json IS NULL)
  repos.tasks.create({
    id: 't-legacy-1',
    roomId: room.id,
    agent: 'personal',
    workspacePath: '/tmp/ws',
    prompt: 'legacy task',
    inputArtifactIds: [],
    usage: {
      inputTokens: 1000,
      cachedInputTokens: 500,
      outputTokens: 200,
      totalTokens: 1200,
    },
    status: 'completed',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
    finishedAt: 3000,
  });

  const legacyOnlyStats = repos.tasks.getRoomSessionStats(room.id, '/tmp/ws');
  assert.equal(legacyOnlyStats.totals.totalTokens, 1200);
  assert.equal(legacyOnlyStats.totals.performance?.measuredTaskCount, 0);
  assert.equal(legacyOnlyStats.totals.performance?.averageSpeedTokPerSec, undefined);
  assert.equal(legacyOnlyStats.totals.performance?.latestFirstTokenMs, undefined);
  assert.equal(legacyOnlyStats.totals.performance?.apiEquivalentUsd, undefined);
  assert.equal(legacyOnlyStats.totals.performance?.cacheHitPercent, 50.0);

  // 2. New multi-step streamed personal task with persisted telemetry_json
  repos.tasks.create({
    id: 't-new-1',
    roomId: room.id,
    agent: 'personal',
    workspacePath: '/tmp/ws',
    prompt: 'new task',
    inputArtifactIds: [],
    status: 'running',
    round: 2,
    outputArtifactIds: [],
    startedAt: 5000,
  });

  const newTelemetry: TaskTelemetry = {
    model: 'gpt-5.4',
    provider: 'openai',
    stepCount: 2,
    modelTimeMs: 4000,
    decodeTimeMs: 3000,
    toolTimeMs: 1500,
    firstTokenMs: 1000,
    peakSpeedTokPerSec: 155.3,
    latestSpeedTokPerSec: 150.6,
    steps: [
      {
        stepIndex: 1,
        startedAt: 5000,
        finishedAt: 7000,
        modelTimeMs: 2000,
        decodeTimeMs: 1500,
        firstTokenMs: 500,
        inputTokens: 500,
        outputTokens: 233,
        speedTokPerSec: 155.3,
      },
      {
        stepIndex: 2,
        startedAt: 7000,
        finishedAt: 9000,
        modelTimeMs: 2000,
        decodeTimeMs: 1500,
        firstTokenMs: 500,
        inputTokens: 500,
        outputTokens: 226,
        speedTokPerSec: 150.6,
      },
    ],
  };

  repos.tasks.update('t-new-1', {
    status: 'completed',
    usage: {
      inputTokens: 1000,
      cachedInputTokens: 800,
      outputTokens: 459,
      totalTokens: 1459,
    },
    telemetry: newTelemetry,
    finishedAt: 10500,
  });

  const reloaded = repos.tasks.getById('t-new-1');
  assert.deepEqual(reloaded?.telemetry, newTelemetry);

  const combinedStats = repos.tasks.getRoomSessionStats(room.id, '/tmp/ws');
  assert.equal(combinedStats.totals.taskCount, 2);
  assert.equal(combinedStats.totals.totalTokens, 2659);
  assert.equal(combinedStats.totals.performance?.measuredTaskCount, 1);
  assert.equal(combinedStats.totals.performance?.stepCount, 2);
  // Cache hit includes BOTH legacy and new: (500 + 800) / (1000 + 1000) = 65.0%
  assert.equal(combinedStats.totals.performance?.cacheHitPercent, 65.0);
  // Speed aggregates strictly over measured steps: (233 + 226) / 3.0s = 153.0 tok/s
  assert.equal(combinedStats.totals.performance?.averageSpeedTokPerSec, 153.0);
  assert.equal(combinedStats.totals.performance?.peakRequestSpeedTokPerSec, 155.3);
  assert.equal(combinedStats.totals.performance?.latestSpeedTokPerSec, 150.6);
  assert.equal(combinedStats.totals.performance?.modelTimeMs, 4000);
  assert.equal(combinedStats.totals.performance?.toolTimeMs, 1500);
  // Per-step TTFT follows genuine streaming samples (500ms per step)
  assert.equal(combinedStats.totals.performance?.latestFirstTokenMs, 500);
  assert.equal(combinedStats.totals.performance?.averageFirstTokenMs, 500);
  assert.equal(combinedStats.totals.performance?.p50FirstTokenMs, 500);
  assert.equal(combinedStats.totals.performance?.p90FirstTokenMs, 500);
  assert.equal(combinedStats.totals.performance?.pricedTaskCount, 1);
  assert.ok((combinedStats.totals.performance?.apiEquivalentUsd ?? 0) > 0);
});

test('readAgyConversationTelemetry & ContextAnalysisService.getEnrichedRoomStats decode Antigravity SQLite DB ground truth', (t) => {
  clearAgyTelemetryCache();
  const { repos } = setupDb(t);
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-agy-db-test-'));
  t.after(() => {
    clearAgyTelemetryCache();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const sessionId = '11111111-2222-3333-4444-555555555555';
  const convDir = path.join(rootDir, 'antigravity-cli', 'conversations');
  const brainLogsDir = path.join(rootDir, 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(brainLogsDir, { recursive: true });

  // Write transcript with 2 genuine USER_INPUT turns + 1 interrupted turn (ignored)
  fs.writeFileSync(
    path.join(brainLogsDir, 'transcript.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', content: 'first prompt' }),
      JSON.stringify({ type: 'USER_INPUT', content: 'Error: The stream was interrupted' }),
      JSON.stringify({ type: 'USER_INPUT', content: 'second prompt' }),
    ].join('\n'),
  );

  // Create synthetic Antigravity conversation DB with protobuf gen_metadata + steps
  const agyDbPath = path.join(convDir, `${sessionId}.db`);
  const agyDb = new Database(agyDbPath);
  agyDb.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
  `);

  const baseTs = Date.parse('2026-12-10T10:00:00Z');
  const encodeGen = (opts: {
    modelEnum: number;
    uncachedIn: number;
    cacheIn: number;
    out: number;
    thinking: number;
    ttftMs: number;
    streamingMs: number;
    stepIdx: number;
    reqId: string;
  }) => {
    const usage = Buffer.concat([
      pbInt(2, opts.uncachedIn),
      pbInt(3, opts.out),
      pbInt(5, opts.cacheIn),
      pbInt(9, opts.thinking),
      pbInt(10, opts.out - opts.thinking),
    ]);
    const reqEntry = Buffer.concat([pbBytes(1, 'request_id'), pbBytes(2, opts.reqId)]);
    const chat = Buffer.concat([
      pbInt(3, opts.modelEnum),
      pbBytes(4, usage),
      pbBytes(11, pbDuration(opts.ttftMs)),
      pbBytes(12, pbDuration(opts.streamingMs)),
      pbBytes(20, reqEntry),
    ]);
    return Buffer.concat([
      pbBytes(1, chat),
      pbInt(2, opts.stepIdx),
      pbBytes(4, 'exec-1'),
    ]);
  };

  // Generation 0: Gemini 4 Neon (1532), 200k uncached + 800k cached, 600 output over 4000ms -> 150.0 tok/s
  agyDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    0,
    encodeGen({
      modelEnum: 1532,
      uncachedIn: 200_000,
      cacheIn: 800_000,
      out: 600,
      thinking: 100,
      ttftMs: 1200,
      streamingMs: 4000,
      stepIdx: 1,
      reqId: 'req-1',
    }),
  );
  // Generation 1: Gemini 4 Neon (1532), buffered tail flush (1707 tok in 865ms with 17627ms TTFT -> 92.3 tok/s)
  agyDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    1,
    encodeGen({
      modelEnum: 1532,
      uncachedIn: 100_000,
      cacheIn: 900_000,
      out: 1707,
      thinking: 200,
      ttftMs: 17_627,
      streamingMs: 865,
      stepIdx: 4,
      reqId: 'req-2',
    }),
  );

  // Steps: planner steps + overlapping tool steps ([+1000,+4000] and [+2500,+6000] => union 5000ms) + compaction checkpoint (step_type 23)
  const insertStep = agyDb.prepare(
    'INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)',
  );
  insertStep.run(0, 1, 3, pbBytes(1, pbDuration(baseTs)), null);
  insertStep.run(1, 15, 3, pbBytes(1, pbDuration(baseTs + 100)), null);
  insertStep.run(
    2,
    8,
    3,
    Buffer.concat([
      pbBytes(1, pbDuration(baseTs + 1000)),
      pbBytes(4, pbBytes(1, 'call-1')),
      pbBytes(32, pbDuration(baseTs + 1000)),
      pbBytes(8, pbDuration(baseTs + 4000)),
    ]),
    null,
  );
  insertStep.run(
    3,
    8,
    3,
    Buffer.concat([
      pbBytes(1, pbDuration(baseTs + 2500)),
      pbBytes(4, pbBytes(1, 'call-2')),
      pbBytes(32, pbDuration(baseTs + 2500)),
      pbBytes(8, pbDuration(baseTs + 6000)),
    ]),
    null,
  );
  insertStep.run(4, 15, 3, pbBytes(1, pbDuration(baseTs + 7000)), null);
  // Compaction checkpoint step: included in modelTimeMs (2000ms) and cost, excluded from tok/s speed!
  const cpUsage = Buffer.concat([
    pbInt(1, 1532),
    pbInt(2, 50_000),
    pbInt(3, 500),
    pbInt(5, 50_000),
    pbBytes(7, 'req-cp-1'),
  ]);
  insertStep.run(
    5,
    23,
    3,
    Buffer.concat([
      pbBytes(1, pbDuration(baseTs + 28_000)),
      pbBytes(8, pbDuration(baseTs + 30_000)),
      pbBytes(9, cpUsage),
    ]),
    pbBytes(30, pbBytes(5, 'compaction summary')),
  );
  agyDb.close();

  const direct = readAgyConversationTelemetry(rootDir, sessionId);
  assert.ok(direct);
  assert.equal(direct.turnCount, 2);
  assert.equal(direct.stepCount, 6);
  assert.equal(direct.toolTimeMs, 5000); // Union of [1000,4000] and [2500,6000] = 5000, NOT 6500!
  assert.equal(direct.modelTimeMs, 5200 + 18_492 + 2000); // 25692ms
  assert.equal(direct.latestModel, 'Gemini 4 Neon (High)');

  // Now test end-to-end through ContextAnalysisService.getEnrichedRoomStats
  const room = repos.rooms.create(
    {
      title: 'Agy Enriched Room',
      workspacePath: '/tmp/ws',
      defaultPersonaId: 'default-personal',
      participants: ['personal', 'codex', 'agy'],
    },
    'default-personal',
  );
  repos.tasks.create({
    id: 't-agy-db-1',
    roomId: room.id,
    agent: 'agy',
    workspacePath: '/tmp/ws',
    prompt: '@agy test',
    inputArtifactIds: [],
    externalSessionId: sessionId,
    status: 'completed',
    round: 1,
    outputArtifactIds: [],
    startedAt: baseTs,
    finishedAt: baseTs + 30_000,
  });

  const analyzer = new ContextAnalysisService({
    repos,
    agyHomeDir: rootDir,
  });
  const stats = analyzer.getEnrichedRoomStats(room.id);
  const agyPerf = stats.byAgent.find((a) => a.agent === 'agy')?.performance;
  assert.ok(agyPerf);
  assert.equal(agyPerf.telemetrySource, 'agy_db');
  assert.equal(agyPerf.turnCount, 2);
  assert.equal(agyPerf.stepCount, 6);
  assert.equal(agyPerf.toolTimeMs, 5000);
  assert.equal(agyPerf.modelTimeMs, 25_692);
  // Genuine generation 0 (150.0 tok/s) is streamed; gen 1 is buffered tail flush (whole) -> avg & peak follow genuine stream 150.0, latest is 92.3!
  assert.equal(agyPerf.averageSpeedTokPerSec, 150.0);
  assert.equal(agyPerf.peakRequestSpeedTokPerSec, 150.0);
  assert.equal(agyPerf.latestSpeedTokPerSec, 92.3);
  // Genuine TTFT (1200ms) is preferred over buffered flush TTFT (17627ms)
  assert.equal(agyPerf.averageFirstTokenMs, 1200);
  assert.equal(agyPerf.p50FirstTokenMs, 1200);
  assert.equal(agyPerf.p90FirstTokenMs, 1200);
  assert.equal(agyPerf.latestFirstTokenMs, 1200);
  // Total input across 2 gens + compaction: (200k+800k) + (100k+900k) + (50k+50k) = 2.1M; cached = 1.75M -> 83.3%
  assert.equal(agyPerf.cacheHitPercent, 83.3);
  // Neon cache savings = 1.75M * ($3.00 - $0.15)/1M = $4.9875
  assert.equal(Number((agyPerf.cacheSavingsUsd ?? 0).toFixed(4)), 4.9875);
  assert.equal(stats.totals.performance?.telemetrySource, 'agy_db');
  assert.equal(stats.totals.performance?.turnCount, 2);
  assert.equal(stats.totals.performance?.stepCount, 6);
  // recentTasks AGY telemetry is also reconciled with agy_db ground truth (excluding compaction aux step)
  const reconciledTaskTel = stats.recentTasks.find((rt) => rt.taskId === 't-agy-db-1')?.telemetry;
  assert.ok(reconciledTaskTel);
  assert.equal(reconciledTaskTel.stepCount, 2);
  assert.equal(reconciledTaskTel.modelTimeMs, 5200 + 18_492);
  assert.equal(reconciledTaskTel.peakSpeedTokPerSec, 150.0);
  assert.equal(reconciledTaskTel.latestSpeedTokPerSec, 92.3);
  assert.equal(reconciledTaskTel.firstTokenMs, 1200);
});

test('reproduces room 21a16124 74666.7 tok/s spike: guards sub-250ms jitter, concurrent under-tool usage, and sanitizes persisted telemetry on read', (t) => {
  // 1. Sub-250ms inter-event JSON-RPC gap (224 tokens over 3ms) must NOT fabricate 74666.7 tok/s
  const jitterResolved = resolveRequestSpeed({ outputTokens: 224, durationMs: 3 });
  assert.equal(jitterResolved.tps, undefined);
  assert.equal(jitterResolved.wholeTps, undefined);
  assert.equal(jitterResolved.tpsMode, undefined);

  // 2. Concurrent usage_updated arriving while a tool is running (with no main-thread tokens)
  // must NOT use pre-tool idle gap (even >= 250ms) to overwrite latestSpeedTokPerSec
  const tracker = new TaskTelemetryTracker({ model: 'Gemini Carbon', provider: 'google' });
  tracker.markStarted(10_000);
  tracker.markRequestStart(10_000);
  tracker.onEvent({ type: 'reasoning_delta', delta: 'plan' }, 11_000);
  tracker.onEvent({ type: 'text_delta', delta: 'reading' }, 15_000);
  const step1 = tracker.onEvent(
    { type: 'usage_updated', usage: { inputTokens: 26_166, outputTokens: 600, totalTokens: 26_766 } },
    15_000,
  );
  assert.equal(step1?.latestSpeedTokPerSec, 150.0);

  // 400ms serialization gap before long-running tool_start, then background LLM usage arrives mid-tool
  tracker.onEvent({ type: 'tool_start', toolCallId: 'cmd-long', toolName: 'run_command', input: {} }, 15_400);
  const midToolSnap = tracker.onEvent(
    { type: 'usage_updated', usage: { inputTokens: 76_000, outputTokens: 1400, totalTokens: 77_400 } },
    30_000,
  );
  assert.equal(midToolSnap?.latestSpeedTokPerSec, 150.0);
  assert.equal(midToolSnap?.peakSpeedTokPerSec, 150.0);
  assert.equal(midToolSnap?.steps?.[1]?.speedTokPerSec, undefined);
  assert.equal(midToolSnap?.steps?.[1]?.isAuxiliary, true);

  // 3. Previously persisted poisoned task telemetry (74666.7 tok/s from room 21a16124) is sanitized on read
  const poisonedTelemetry: TaskTelemetry = {
    model: 'Gemini Carbon',
    provider: 'google',
    stepCount: 3,
    modelTimeMs: 19_635,
    decodeTimeMs: 12_848,
    toolTimeMs: 1_092_245,
    firstTokenMs: 6787,
    peakSpeedTokPerSec: 74_666.7,
    latestSpeedTokPerSec: 74_666.7,
    steps: [
      {
        stepIndex: 1,
        startedAt: 1000,
        firstTokenAt: 7787,
        finishedAt: 14_653,
        modelTimeMs: 13_653,
        decodeTimeMs: 6866,
        firstTokenMs: 6787,
        streamingMs: 6866,
        inputTokens: 26_166,
        outputTokens: 980,
        speedTokPerSec: 142.7,
        wholeSpeedTokPerSec: 71.8,
        tpsMode: 'stream',
      },
      {
        stepIndex: 2,
        startedAt: 14_653,
        finishedAt: 20_632,
        modelTimeMs: 5979,
        decodeTimeMs: 5979,
        inputTokens: 69_657,
        outputTokens: 315,
        speedTokPerSec: 52.7,
        wholeSpeedTokPerSec: 52.7,
        tpsMode: 'whole',
      },
      {
        stepIndex: 3,
        startedAt: 20_632,
        finishedAt: 27_038,
        modelTimeMs: 3,
        decodeTimeMs: 3,
        inputTokens: 76_004,
        outputTokens: 224,
        speedTokPerSec: 74_666.7,
        wholeSpeedTokPerSec: 74_666.7,
        tpsMode: 'whole',
      },
    ],
  };

  const cleanedTel = sanitizeTaskTelemetry(poisonedTelemetry, { agent: 'agy' });
  assert.equal(cleanedTel.peakSpeedTokPerSec, 142.7);
  assert.equal(cleanedTel.latestSpeedTokPerSec, 52.7);
  assert.equal(cleanedTel.steps?.[2]?.speedTokPerSec, undefined);

  // LiveStreamSpeedState also sanitizes settledLatestSpeed on reconnect or telemetry_updated
  const liveInit = createLiveStreamSpeedState('t-21a16124', 'agy', 30_000, poisonedTelemetry);
  assert.equal(computeLiveSpeedReading(liveInit, 30_100)?.speedTokPerSec, 52.7);

  // End-to-end DB + ContextAnalysisService fallback & recentTasks sanitization
  const { repos } = setupDb(t);
  const room = repos.rooms.create(
    {
      title: 'Room 21a16124 Repro',
      workspacePath: '/tmp/ws',
      defaultPersonaId: 'default-personal',
      participants: ['personal', 'codex', 'agy'],
    },
    'default-personal',
  );
  repos.tasks.create({
    id: '9400e04c-6637-4c31-8dd1-4b5461d452aa',
    roomId: room.id,
    agent: 'agy',
    workspacePath: '/tmp/ws',
    prompt: 'btw应该长这样才对',
    inputArtifactIds: [],
    externalSessionId: '22222222-3333-4444-5555-666666666666',
    usage: {
      inputTokens: 171_827,
      outputTokens: 1519,
      totalTokens: 173_346,
    },
    telemetry: poisonedTelemetry,
    status: 'completed',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
    finishedAt: 30_000,
  });

  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-empty-agy-'));
  t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));
  const analyzer = new ContextAnalysisService({
    repos,
    agyHomeDir: emptyDir,
  });
  const roomStats = analyzer.getEnrichedRoomStats(room.id);
  const agyBucket = roomStats.byAgent.find((a) => a.agent === 'agy')?.performance;
  assert.equal(agyBucket?.peakRequestSpeedTokPerSec, 142.7);
  assert.equal(agyBucket?.latestSpeedTokPerSec, 52.7);
  assert.equal(roomStats.totals.performance?.latestSpeedTokPerSec, 52.7);
  assert.equal(roomStats.recentTasks[0]?.telemetry?.peakSpeedTokPerSec, 142.7);
  assert.equal(roomStats.recentTasks[0]?.telemetry?.latestSpeedTokPerSec, 52.7);
});
