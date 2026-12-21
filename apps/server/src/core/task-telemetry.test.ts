import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import {
  advanceLiveStreamSpeedState,
  aggregatePerformanceStats,
  computeLiveSpeedReading,
  computeSpeedTokPerSec,
  computeStepDecodeMs,
  createLiveStreamSpeedState,
  estimateApiEquivalentUsd,
  estimateCacheSavingsUsd,
  isBufferedTailFlush,
  normalizeModelIdentity,
  resolveModelPricing,
  resolveRequestSpeed,
  sanitizeTaskTelemetry,
  summarizeRequestSpeed,
  summarizeTtftValues,
  type PerformanceRequestSample,
  type Task,
  type TaskTelemetry,
} from '@l2y/shared';
import { CodexStream } from '../adapters/codex-stream.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { clearAgyTelemetryCache, readAgyConversationTelemetry } from './agy-session-telemetry.js';
import { ContextAnalysisService } from './context-analysis.js';
import { TaskTelemetryTracker } from './task-telemetry.js';

function setupDb(t: TestContext) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-telemetry-test-'));
  const dataDir = path.join(rootDir, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const db = initDatabase({
    dataDir,
    artifactsDir,
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4329,
    defaultModel: 'gpt-5',
    defaultProvider: 'openai',
  });
  t.after(() => db.close());

  return { db, repos: createRepositories(db) };
}

test('resolveModelPricing & estimateApiEquivalentUsd price major models and return undefined for unknown', () => {
  // OpenAI GPT-5.4: $2.50 uncached, $0.25 cached read, $15.00 output
  assert.ok(resolveModelPricing('gpt-5.4'));
  const gpt54Cost = estimateApiEquivalentUsd(
    {
      inputTokens: 1_000_000,
      cachedInputTokens: 800_000,
      outputTokens: 100_000,
      totalTokens: 1_100_000,
    },
    'openai/gpt-5.4',
    'openai',
  );
  // 200k * 2.50/1M + 800k * 0.25/1M + 100k * 15.00/1M = 0.50 + 0.20 + 1.50 = 2.20
  assert.equal(Number(gpt54Cost?.toFixed(4)), 2.2);

  // OpenAI gpt-4o-mini: $0.15 in, $0.075 cached, $0.60 out
  const miniCost = estimateApiEquivalentUsd(
    {
      inputTokens: 1_000_000,
      cachedInputTokens: 0,
      outputTokens: 500_000,
      totalTokens: 1_500_000,
    },
    'gpt-4o-mini',
  );
  assert.equal(Number(miniCost?.toFixed(4)), 0.45);

  // Anthropic Claude Sonnet 4.5: $3.00 in, $0.30 cached read, $3.75 cache write, $15.00 out
  const claudeCost = estimateApiEquivalentUsd(
    {
      inputTokens: 1_000_000,
      cachedInputTokens: 600_000,
      cacheWriteTokens: 200_000,
      outputTokens: 100_000,
      totalTokens: 1_100_000,
    },
    'claude-sonnet-4-5',
    'anthropic',
  );
  // 200k*3 + 600k*0.3 + 200k*3.75 + 100k*15 = 0.6 + 0.18 + 0.75 + 1.5 = 3.03
  assert.equal(Number(claudeCost?.toFixed(4)), 3.03);

  // Google Gemini & Agy codenames (Neon $3/$0.15/$15 vs Gemini 2.5 Pro $1.25/$0.3125/$10)
  const geminiPro = estimateApiEquivalentUsd(
    { inputTokens: 1_000_000, outputTokens: 100_000, totalTokens: 1_100_000 },
    'gemini-2.5-pro',
    'google',
  );
  assert.equal(Number(geminiPro?.toFixed(4)), 2.25);
  assert.deepEqual(resolveModelPricing('Gemini 4 Neon (High)', 'google'), {
    input: 3.0,
    cachedRead: 0.15,
    cacheWrite: 3.0,
    output: 15.0,
  });
  assert.deepEqual(resolveModelPricing('Gemini Neon (Extra)', 'google'), {
    input: 3.0,
    cachedRead: 0.15,
    cacheWrite: 3.0,
    output: 15.0,
  });

  // Agy Gemini Carbon/Argon (with or without "4") promo vs post-2026-12-01 standard pricing + Helium/Hydrogen + Claude 5.5 + Orchestrator
  assert.deepEqual(
    resolveModelPricing('Gemini 4 Carbon (High)', 'google', { timestampMs: Date.parse('2026-11-20T00:00:00Z') }),
    { input: 2.0, cachedRead: 0.1, cacheWrite: 2.0, output: 10.0 },
  );
  assert.deepEqual(
    resolveModelPricing('Gemini Carbon (High)', 'google', { timestampMs: Date.parse('2026-12-20T00:00:00Z') }),
    { input: 4.0, cachedRead: 0.2, cacheWrite: 4.0, output: 20.0 },
  );
  assert.deepEqual(
    resolveModelPricing('Gemini Carbon', 'google', { timestampMs: Date.parse('2026-12-20T00:00:00Z') }),
    { input: 4.0, cachedRead: 0.2, cacheWrite: 4.0, output: 20.0 },
  );
  assert.deepEqual(
    resolveModelPricing('Gemini 4 Argon (High)', 'google', { timestampMs: Date.parse('2026-12-05T00:00:00Z') }),
    { input: 4.0, cachedRead: 0.2, cacheWrite: 4.0, output: 20.0 },
  );
  assert.deepEqual(resolveModelPricing('Gemini 4 Hydrogen (High)', 'google'), {
    input: 1.5,
    cachedRead: 0.075,
    cacheWrite: 1.5,
    output: 7.5,
  });
  assert.deepEqual(resolveModelPricing('Gemini Hydrogen (Extra)', 'google'), {
    input: 1.5,
    cachedRead: 0.075,
    cacheWrite: 1.5,
    output: 7.5,
  });
  assert.deepEqual(resolveModelPricing('Gemini Helium (High)', 'google'), {
    input: 1.5,
    cachedRead: 0.075,
    cacheWrite: 1.5,
    output: 7.5,
  });
  assert.deepEqual(resolveModelPricing('Gemini Helium (Orchestrator)', 'google'), {
    input: 1.5,
    cachedRead: 0.075,
    cacheWrite: 1.5,
    output: 7.5,
  });
  assert.deepEqual(
    resolveModelPricing('Gemini 3.8 Flash (High)', 'google', { timestampMs: Date.parse('2026-12-20T00:00:00Z') }),
    { input: 0.75, cachedRead: 0.075, cacheWrite: 0.75, output: 3.75 },
  );
  assert.deepEqual(resolveModelPricing('Claude Opus 5.5 (High)', 'anthropic'), {
    input: 4.0,
    cachedRead: 0.2,
    cacheWrite: 5.0,
    output: 20.0,
  });
  assert.deepEqual(resolveModelPricing('Claude Sonnet 5.5', 'anthropic'), {
    input: 2.0,
    cachedRead: 0.1,
    cacheWrite: 2.5,
    output: 10.0,
  });
  assert.deepEqual(resolveModelPricing('Orchestrator (Carbon)', 'google', { role: 'execution' }), {
    input: 1.5,
    cachedRead: 0.075,
    cacheWrite: 1.5,
    output: 7.5,
  });
  assert.deepEqual(
    resolveModelPricing('Orchestrator (Carbon)', 'google', {
      role: 'planner',
      timestampMs: Date.parse('2026-12-10T00:00:00Z'),
    }),
    { input: 4.0, cachedRead: 0.2, cacheWrite: 4.0, output: 20.0 },
  );

  // Cache savings calculation: 1M cache reads on Gemini 4 Neon saves ($3.00 - $0.15) = $2.85
  const cacheSavings = estimateCacheSavingsUsd([
    {
      model: 'Gemini 4 Neon (High)',
      uncachedInputTokens: 100_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 0,
      outputTokens: 50_000,
    },
  ]);
  assert.equal(Number(cacheSavings.toFixed(4)), 2.85);

  // DeepSeek chat: $0.27 in, $0.07 cached, $1.10 out
  const deepseekCost = estimateApiEquivalentUsd(
    { inputTokens: 1_000_000, cachedInputTokens: 500_000, outputTokens: 1_000_000, totalTokens: 2_000_000 },
    'deepseek-chat',
    'openai-compatible',
  );
  // 500k*0.27 + 500k*0.07 + 1M*1.10 = 0.135 + 0.035 + 1.10 = 1.27
  assert.equal(Number(deepseekCost?.toFixed(4)), 1.27);

  // Unknown model never fabricates a rate
  assert.equal(resolveModelPricing('custom-local-7b', 'openai-compatible'), undefined);
  assert.equal(
    estimateApiEquivalentUsd(
      { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 },
      'custom-local-7b',
      'openai-compatible',
    ),
    undefined,
  );
});

test('computeStepDecodeMs and computeSpeedTokPerSec guard TTFT subtraction and burst edge cases', () => {
  assert.equal(computeStepDecodeMs(9000, 5000), 4000);
  assert.equal(computeSpeedTokPerSec(600, 4000), 150.0);

  // Fallback to modelTimeMs when TTFT is missing
  assert.equal(computeStepDecodeMs(4000, undefined), 4000);

  // Fallback to modelTimeMs when buffered burst decode window is tiny (<100ms or <5% of modelTime)
  assert.equal(computeStepDecodeMs(5000, 4950, 50), 5000);
  assert.equal(computeStepDecodeMs(10_000, 9700, 300), 10_000); // 300 < 10000*0.05 (500)

  // Guard tiny decode windows and zero output
  assert.equal(computeSpeedTokPerSec(0, 1000), undefined);
  assert.equal(computeSpeedTokPerSec(50, 49), undefined);
});

test('TaskTelemetryTracker handles multi-step personal flow, tool subtraction, and approval pauses', () => {
  const tracker = new TaskTelemetryTracker({ model: 'gpt-5.4', provider: 'openai' });
  const t0 = 10_000;
  tracker.markStarted(t0);

  // Step 1: 1000ms TTFT, 2000ms streaming deltas, 3000ms tool call (with 2000ms approval wait inside!)
  tracker.onEvent({ type: 'reasoning_delta', delta: 'think' }, t0 + 1000);
  tracker.onEvent({ type: 'text_delta', delta: 'call tool' }, t0 + 3000);
  tracker.onEvent({ type: 'tool_start', toolCallId: 'c1', toolName: 'read_file', input: {} }, t0 + 3000);
  tracker.onApprovalStart(t0 + 4000);
  tracker.onApprovalEnd(t0 + 6000); // 2000ms approval wait excluded from BOTH model & tool time
  tracker.onEvent(
    { type: 'tool_end', toolCallId: 'c1', toolName: 'read_file', outputSummary: 'ok' },
    t0 + 7000,
  ); // 1000ms + 1000ms = 2000ms tool time

  // AI SDK finish-step emits usage_updated right after tool_end (plus 500ms model wrap-up -> not really, or at t0+7000)
  const step1Telemetry = tracker.onEvent(
    {
      type: 'usage_updated',
      usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, cachedInputTokens: 600 },
    },
    t0 + 7000,
  );
  assert.ok(step1Telemetry);
  assert.equal(step1Telemetry.stepCount, 1);
  assert.equal(step1Telemetry.firstTokenMs, 1000);
  assert.equal(step1Telemetry.modelTimeMs, 3000);
  assert.equal(step1Telemetry.decodeTimeMs, 2000);
  assert.equal(step1Telemetry.toolTimeMs, 2000);
  assert.equal(step1Telemetry.approvalWaitMs, 2000);
  assert.equal(step1Telemetry.latestSpeedTokPerSec, 100.0);

  // Step 2: 500ms TTFT, 1000ms streaming, 300 output tokens -> 300.0 tok/s
  tracker.onEvent({ type: 'text_delta', delta: 'final' }, t0 + 7500);
  tracker.onEvent({ type: 'text_delta', delta: ' answer' }, t0 + 8500);
  const step2Telemetry = tracker.onEvent(
    {
      type: 'usage_updated',
      usage: { inputTokens: 2200, outputTokens: 500, totalTokens: 2700, cachedInputTokens: 1400 },
    },
    t0 + 8500,
  );
  assert.ok(step2Telemetry);
  assert.equal(step2Telemetry.stepCount, 2);
  assert.equal(step2Telemetry.peakSpeedTokPerSec, 300.0);
  assert.equal(step2Telemetry.latestSpeedTokPerSec, 300.0);

  const finalTelemetry = tracker.finalize(t0 + 8600);
  assert.equal(finalTelemetry.stepCount, 2);
  assert.equal(finalTelemetry.firstTokenMs, 1000);
  assert.equal(finalTelemetry.modelTimeMs, 4500);
  assert.equal(finalTelemetry.decodeTimeMs, 3000);
  assert.equal(finalTelemetry.toolTimeMs, 2000);
  assert.equal(finalTelemetry.approvalWaitMs, 2000);
  assert.equal(finalTelemetry.steps?.length, 2);
  assert.equal(finalTelemetry.steps?.[1].inputTokens, 1200);
  assert.equal(finalTelemetry.steps?.[1].outputTokens, 300);
  assert.equal(finalTelemetry.steps?.[1].cachedInputTokens, 800);
});

test('TaskTelemetryTracker supports Agy cumulative usage_updated, Codex single turn, and pre-usage cancel', () => {
  // Agy cumulative usage_updated
  const agy = new TaskTelemetryTracker({ model: 'Gemini 4 Neon', provider: 'google' });
  agy.markStarted(1000);
  agy.onEvent({ type: 'reasoning_delta', delta: 'plan' }, 1500);
  agy.onEvent({ type: 'tool_start', toolCallId: 'a1', toolName: 'grep', input: {} }, 2500);
  agy.onEvent({ type: 'tool_end', toolCallId: 'a1', toolName: 'grep', outputSummary: 'ok' }, 4500);
  const agy1 = agy.onEvent(
    { type: 'usage_updated', usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600 } },
    4500,
  );
  assert.equal(agy1?.stepCount, 1);
  assert.equal(agy1?.latestSpeedTokPerSec, 100.0);

  // Second cumulative usage_updated emits only delta (150 output over 500ms -> 300 tok/s)
  agy.onEvent({ type: 'text_delta', delta: 'answer' }, 4700);
  const agy2 = agy.onEvent(
    { type: 'usage_updated', usage: { inputTokens: 900, outputTokens: 250, totalTokens: 1150 } },
    5200,
  );
  assert.equal(agy2?.stepCount, 2);
  assert.equal(agy2?.latestSpeedTokPerSec, 300.0);

  // Codex single turn.completed uses whole-turn timing (no delta-stream TTFT split)
  const codex = new TaskTelemetryTracker({
    model: 'gpt-5.3-codex',
    provider: 'openai',
    timingMode: 'whole_turn',
  });
  codex.markStarted(2000);
  codex.onEvent({ type: 'text_delta', delta: 'hi' }, 3000);
  const codexSnap = codex.onEvent(
    { type: 'usage_updated', usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 } },
    5000,
  );
  assert.equal(codexSnap?.stepCount, 1);
  assert.equal(codexSnap?.modelTimeMs, 3000);
  assert.equal(codexSnap?.decodeTimeMs, 3000);
  assert.equal(codexSnap?.latestSpeedTokPerSec, 66.7);
  assert.equal(codexSnap?.firstTokenMs, undefined);
  assert.equal(codexSnap?.steps?.[0]?.tpsMode, 'whole');

  // Cancelled mid-stream before any usage_updated
  const cancelled = new TaskTelemetryTracker({ model: 'gpt-5.4', provider: 'openai' });
  cancelled.markStarted(10_000);
  cancelled.onEvent({ type: 'text_delta', delta: 'partial' }, 11_200); // 1200ms TTFT
  cancelled.onEvent({ type: 'tool_start', toolCallId: 'c2', toolName: 'bash', input: {} }, 12_200);
  const cancelFinal = cancelled.finalize(14_000);
  assert.equal(cancelFinal.stepCount, 0);
  assert.equal(cancelFinal.latestSpeedTokPerSec, undefined);
  assert.equal(cancelFinal.firstTokenMs, 1200);
  assert.equal(cancelFinal.modelTimeMs, 2200);
  assert.equal(cancelFinal.decodeTimeMs, 1000);
  assert.equal(cancelFinal.toolTimeMs, 1800);
});

test('LiveStreamSpeedState accumulates chars accurately, pauses during tools/approval, and snaps on telemetry_updated', () => {
  let state = createLiveStreamSpeedState('t-live', 'personal', 1000);
  // First 1-char deltas: 40 single ASCII chars over 1000ms (0.263 tok/char -> ceil(40/3.8) = 11 tokens, NOT 40)
  for (let i = 0; i < 40; i++) {
    state = advanceLiveStreamSpeedState(state, { type: 'text_delta', delta: 'a' }, 1000 + i * 25);
  }
  const reading1 = computeLiveSpeedReading(state, 2000);
  assert.equal(reading1?.isEstimate, true);
  assert.equal(reading1?.speedTokPerSec, 11.0);

  // Pause during tool execution & approval wait
  state = advanceLiveStreamSpeedState(
    state,
    { type: 'tool_start', toolCallId: 'tc1', toolName: 'read_file', input: {} },
    2000,
  );
  state = advanceLiveStreamSpeedState(
    state,
    { type: 'status', status: 'waiting_approval' },
    3000,
  );
  state = advanceLiveStreamSpeedState(
    state,
    { type: 'status', status: 'running' },
    5000,
  );
  state = advanceLiveStreamSpeedState(
    state,
    { type: 'tool_end', toolCallId: 'tc1', toolName: 'read_file', outputSummary: 'ok' },
    6000,
  );

  // Decode timer remained frozen at 1000ms throughout [2000, 6000]
  const readingPaused = computeLiveSpeedReading(state, 6000);
  assert.equal(readingPaused?.speedTokPerSec, 11.0);

  // Settle step 1 via telemetry_updated -> snaps immediately to exact settled value
  const settledTelemetry: TaskTelemetry = {
    stepCount: 1,
    modelTimeMs: 2000,
    decodeTimeMs: 1000,
    toolTimeMs: 2000,
    firstTokenMs: 1000,
    peakSpeedTokPerSec: 150.6,
    latestSpeedTokPerSec: 150.6,
  };
  state = advanceLiveStreamSpeedState(
    state,
    { type: 'telemetry_updated', telemetry: settledTelemetry },
    6000,
  );
  const settledReading = computeLiveSpeedReading(state, 6100);
  assert.equal(settledReading?.isEstimate, false);
  assert.equal(settledReading?.speedTokPerSec, 150.6);

  // CJK streaming deltas also avoid per-char ceil amplification
  let cjkState = createLiveStreamSpeedState('t-cjk', 'agy', 1000);
  for (const ch of '这是一个流式速度测试文本内容呀') {
    cjkState = advanceLiveStreamSpeedState(cjkState, { type: 'reasoning_delta', delta: ch }, 1000);
  }
  const cjkReading = computeLiveSpeedReading(cjkState, 2000);
  assert.equal(cjkReading?.isEstimate, true);
  // 14 CJK chars * 0.65 = 9.1 -> ceil = 10 tokens / 1s = 10.0 tok/s
  assert.equal(cjkReading?.speedTokPerSec, 10.0);
});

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

function pbVarint(value: number | bigint): Buffer {
  let n = BigInt(value);
  const bytes: number[] = [];
  while (n >= 0x80n) {
    bytes.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function pbTag(fieldNo: number, wireType: number): Buffer {
  return pbVarint((fieldNo << 3) | wireType);
}

function pbInt(fieldNo: number, value: number): Buffer {
  return Buffer.concat([pbTag(fieldNo, 0), pbVarint(value)]);
}

function pbBytes(fieldNo: number, payload: Buffer | string): Buffer {
  const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  return Buffer.concat([pbTag(fieldNo, 2), pbVarint(buf.length), buf]);
}

function pbDuration(ms: number): Buffer {
  const seconds = Math.floor(ms / 1000);
  const nanos = Math.round((ms - seconds * 1000) * 1_000_000);
  return Buffer.concat([pbInt(1, seconds), pbInt(2, nanos)]);
}

test('isBufferedTailFlush, resolveRequestSpeed, summarizeRequestSpeed (IQR fence), and summarizeTtftValues match agy-powertools', () => {
  // Buffered tail flush regression from agy-powertools dashboard.test.mjs
  assert.equal(isBufferedTailFlush(1707, 865, 18_492), true);
  assert.deepEqual(
    resolveRequestSpeed({ outputTokens: 1707, ttftMs: 17_627, streamingMs: 865 }),
    {
      durationMs: 18_492,
      tpsDurationMs: 18_492,
      tps: 92.3,
      wholeTps: 92.3,
      tpsMode: 'whole',
      isStreamed: false,
      bufferedTail: true,
    },
  );

  // Short burst < 500ms or < 20 tokens falls back to whole request speed
  const shortResp = resolveRequestSpeed({ outputTokens: 15, ttftMs: 1000, streamingMs: 600 });
  assert.equal(shortResp.tpsMode, 'whole');
  assert.equal(shortResp.tps, 9.4);

  // Genuine stream uses streamingMs
  const genuine = resolveRequestSpeed({ outputTokens: 600, ttftMs: 1200, streamingMs: 4000 });
  assert.equal(genuine.tpsMode, 'stream');
  assert.equal(genuine.tps, 150.0);

  // Model identity keeps effort grouping aligned across legacy "Gemini 4 *" and current "Gemini *" labels
  assert.equal(normalizeModelIdentity('Gemini 4 Neon (High)').id, 'gemini-4-neon');
  assert.equal(normalizeModelIdentity('Gemini Neon (Extra)').id, 'gemini-4-neon');
  assert.equal(normalizeModelIdentity('Gemini Neon (Extra)').effort, 'xhigh');
  assert.equal(normalizeModelIdentity('Gemini Carbon (High)').id, 'gemini-4-carbon');
  assert.equal(normalizeModelIdentity('Gemini Helium (High)').id, 'gemini-helium');
  assert.equal(normalizeModelIdentity('Gemini Helium (Orchestrator)').id, 'gemini-helium');
  assert.equal(normalizeModelIdentity('Orchestrator (Carbon)').id, 'gemini-pro-orchestrator');

  // Sustained stream preference + IQR outlier rejection + compaction exclusion
  const makeSample = (outputTokens: number, streamingMs: number, ttftMs = 1000, overrides?: Partial<PerformanceRequestSample>): PerformanceRequestSample => ({
    model: 'Gemini 4 Neon (High)',
    uncachedInputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens,
    ttftMs,
    streamingMs,
    durationMs: ttftMs + streamingMs,
    tpsDurationMs: streamingMs,
    tpsMode: 'stream',
    ...overrides,
  });
  const rows: PerformanceRequestSample[] = [
    makeSample(500, 5000),  // 100 tok/s (sustained)
    makeSample(525, 5000),  // 105 tok/s (sustained)
    makeSample(550, 5000),  // 110 tok/s (sustained)
    makeSample(575, 5000),  // 115 tok/s (sustained)
    makeSample(600, 5000),  // 120 tok/s (sustained)
    // Artificial fast spike where wholeTps is far below tps -> rejected by IQR fence!
    makeSample(3200, 4000, 40_000), // tps=800, wholeTps=72.7 (< 400) -> rejected!
    // Compaction auxiliary request -> excluded from speed
    makeSample(2000, 4000, 1000, { isAuxiliary: true, role: 'compaction' }),
  ];
  const speedSummary = summarizeRequestSpeed(rows);
  assert.equal(speedSummary.avgTps, 110.0);
  assert.equal(speedSummary.peakTps, 120.0);

  // TTFT summary prefers genuine samples over buffered tail flushes
  const ttftStats = summarizeTtftValues([1000, 1200, 1500, 2000, 3000], [18_000], 2000);
  assert.equal(ttftStats.avgTtftMs, 1740);
  assert.equal(ttftStats.p50TtftMs, 1500);
  assert.equal(ttftStats.p90TtftMs, 2600);
  assert.equal(ttftStats.lastTtftMs, 2000);
});

test('TaskTelemetryTracker excludes startup wait, enforces whole-turn fallback for lumped tool loops & Codex, and reproduces room 5ef7a2fc', (t) => {
  const tracker = new TaskTelemetryTracker({ model: 'gpt-5.4', provider: 'openai' });
  const t0 = 50_000;
  tracker.markStarted(t0);
  // 4000ms of CLI/MCP startup before markRequestStart must be discarded completely
  tracker.markRequestStart(t0 + 4000);
  tracker.onEvent({ type: 'text_delta', delta: 'first' }, t0 + 4800);
  tracker.onEvent({ type: 'tool_start', toolCallId: 'tool-1', toolName: 'bash', input: {} }, t0 + 5800);
  tracker.onEvent({ type: 'tool_end', toolCallId: 'tool-1', toolName: 'bash', outputSummary: 'ok' }, t0 + 7000);

  // Per-step usage_updated before next step preserves pure decode speed (1000ms decode)
  const step1Snap = tracker.onEvent(
    {
      type: 'usage_updated',
      usage: { inputTokens: 600, outputTokens: 100, totalTokens: 700 },
    },
    t0 + 7000,
  );
  assert.equal(step1Snap?.firstTokenMs, 800);
  assert.equal(step1Snap?.decodeTimeMs, 1000);
  assert.equal(step1Snap?.latestSpeedTokPerSec, 100.0);
  assert.equal(step1Snap?.steps?.[0]?.tpsMode, 'stream');
  assert.equal(step1Snap?.toolTimeMs, 1200);

  // Defense-in-depth: a multi-step tool loop with NO intermediate usage_updated falls back to whole-turn speed
  const lumpedTracker = new TaskTelemetryTracker({ model: 'gpt-5.4', provider: 'openai' });
  lumpedTracker.markStarted(1000);
  lumpedTracker.markRequestStart(1000);
  lumpedTracker.onEvent({ type: 'text_delta', delta: 'intro' }, 2000);
  lumpedTracker.onEvent({ type: 'tool_start', toolCallId: 'lt-1', toolName: 'bash', input: {} }, 3000);
  lumpedTracker.onEvent({ type: 'tool_end', toolCallId: 'lt-1', toolName: 'bash', outputSummary: 'ok' }, 5000);
  lumpedTracker.onEvent({ type: 'text_delta', delta: 'outro' }, 8000);
  const lumpedSnap = lumpedTracker.onEvent(
    { type: 'usage_updated', usage: { inputTokens: 1000, outputTokens: 300, totalTokens: 1300 } },
    10_000,
  );
  // Model time across step1 (2000) + post-tool step2 (5000) = 7000ms -> 300 / 7s = 42.9 tok/s ('whole')
  assert.equal(lumpedSnap?.steps?.[0]?.tpsMode, 'whole');
  assert.equal(lumpedSnap?.decodeTimeMs, 7000);
  assert.equal(lumpedSnap?.latestSpeedTokPerSec, 42.9);

  // Reproduce room 5ef7a2fc: Codex emits item.completed + turn.completed lump-sum after multi-tool execution
  const modelCalls: string[] = [];
  const codexTracker = new TaskTelemetryTracker({
    model: 'gpt-6.3-astra',
    provider: 'openai',
    timingMode: 'whole_turn',
  });
  codexTracker.markStarted(1000);
  const stream = new CodexStream(() => {}, {
    markRequestStart: () => {
      modelCalls.push('start');
      codexTracker.markRequestStart(3000);
    },
    markModelActivity: () => {
      modelCalls.push('delta');
      codexTracker.markModelActivity(4000);
    },
    setModel: () => {},
  });
  stream.accept({ type: 'turn.started' });
  // Non-streamed item.completed reasoning MUST NOT trigger markModelActivity
  stream.accept({ type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'thought' } });
  assert.deepEqual(modelCalls, ['start']);

  // Simulate 122,576ms total model generation + 93,662ms tool execution across 27 internal steps
  codexTracker.onEvent({ type: 'tool_start', toolCallId: 'c-tool', toolName: 'command_execution', input: {} }, 3000 + 105_017);
  codexTracker.onEvent({ type: 'tool_end', toolCallId: 'c-tool', toolName: 'command_execution', outputSummary: 'ok' }, 3000 + 105_017 + 93_662);
  codexTracker.onEvent({ type: 'text_delta', delta: 'final answer' }, 3000 + 122_576 + 93_662);
  const codexFinal = codexTracker.onEvent(
    {
      type: 'usage_updated',
      usage: { inputTokens: 1_836_092, outputTokens: 5358, totalTokens: 1_841_450, cachedInputTokens: 1_728_440 },
    },
    3000 + 122_576 + 93_662,
  );
  assert.equal(codexFinal?.modelTimeMs, 122_576);
  assert.equal(codexFinal?.decodeTimeMs, 122_576);
  assert.equal(codexFinal?.toolTimeMs, 93_662);
  assert.equal(codexFinal?.latestSpeedTokPerSec, 43.7);
  assert.equal(codexFinal?.firstTokenMs, undefined);
  assert.equal(codexFinal?.steps?.[0]?.tpsMode, 'whole');

  // Verify previously-persisted inflated Codex row (305.1 tok/s) is sanitized on read in both aggregatePerformanceStats and ContextAnalysisService
  const inflatedCodexTask: Task = {
    id: 't-inflated-codex',
    roomId: 'r-codex',
    agent: 'codex',
    workspacePath: '/tmp/ws',
    prompt: 'check',
    inputArtifactIds: [],
    externalSessionId: 'nonexistent-codex-sid',
    usage: {
      inputTokens: 1_836_092,
      outputTokens: 5358,
      totalTokens: 1_841_450,
      cachedInputTokens: 1_728_440,
      reasoningTokens: 439,
    },
    telemetry: {
      stepCount: 1,
      modelTimeMs: 122_576,
      decodeTimeMs: 17_559,
      toolTimeMs: 93_662,
      firstTokenMs: 6862,
      peakSpeedTokPerSec: 305.1,
      latestSpeedTokPerSec: 305.1,
      steps: [
        {
          stepIndex: 1,
          startedAt: 1000,
          firstTokenAt: 7862,
          finishedAt: 217_238,
          modelTimeMs: 122_576,
          decodeTimeMs: 17_559,
          firstTokenMs: 6862,
          streamingMs: 17_559,
          inputTokens: 1_836_092,
          outputTokens: 5358,
          cachedInputTokens: 1_728_440,
          speedTokPerSec: 305.1,
          wholeSpeedTokPerSec: 43.7,
          tpsMode: 'stream',
        },
      ],
    },
    status: 'completed',
    round: 1,
    outputArtifactIds: [],
    startedAt: 1000,
    finishedAt: 224_617,
  };
  const sanitized = aggregatePerformanceStats([inflatedCodexTask]);
  assert.equal(sanitized.averageSpeedTokPerSec, 43.7);
  assert.equal(sanitized.peakRequestSpeedTokPerSec, 43.7);
  assert.equal(sanitized.latestSpeedTokPerSec, 43.7);
  assert.equal(sanitized.decodeTimeMs, 122_576);
  assert.equal(sanitized.latestFirstTokenMs, undefined);
  assert.equal(sanitized.averageFirstTokenMs, undefined);

  // Also verify via SQLite + ContextAnalysisService.getEnrichedRoomStats (including recentTasks normalization)
  const { repos } = setupDb(t);
  const codexRoom = repos.rooms.create(
    {
      title: 'Sanitize Codex Room',
      workspacePath: '/tmp/ws',
      defaultPersonaId: 'default-personal',
      participants: ['personal', 'codex', 'agy'],
    },
    'default-personal',
  );
  repos.tasks.create({ ...inflatedCodexTask, roomId: codexRoom.id });
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-empty-codex-'));
  t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));
  const analyzer = new ContextAnalysisService({
    repos,
    codexSessionsDir: emptyDir,
    agyHomeDir: emptyDir,
  });
  const roomStats = analyzer.getEnrichedRoomStats(codexRoom.id);
  const codexBucketPerf = roomStats.byAgent.find((a) => a.agent === 'codex')?.performance;
  assert.equal(codexBucketPerf?.averageSpeedTokPerSec, 43.7);
  assert.equal(codexBucketPerf?.latestSpeedTokPerSec, 43.7);
  assert.equal(codexBucketPerf?.averageFirstTokenMs, undefined);
  assert.equal(roomStats.totals.performance?.latestSpeedTokPerSec, 43.7);
  assert.equal(roomStats.recentTasks[0]?.telemetry?.latestSpeedTokPerSec, 43.7);
  assert.equal(roomStats.recentTasks[0]?.telemetry?.decodeTimeMs, 122_576);
  assert.equal(roomStats.recentTasks[0]?.telemetry?.firstTokenMs, undefined);
});

test('LiveStreamSpeedState pauses decode timer after tool_end until next text_delta arrives and suppresses fake Codex live bursts', () => {
  // Codex never emits token deltas; mid-turn completed messages must not flash fake ~tok/s bursts
  let codexLive = createLiveStreamSpeedState('t-codex-live', 'codex', 1000);
  codexLive = advanceLiveStreamSpeedState(
    codexLive,
    { type: 'text_delta', delta: 'A'.repeat(400) },
    2000,
  );
  const codexReading = computeLiveSpeedReading(codexLive, 2500);
  assert.equal(codexReading?.isEstimate, false);
  assert.equal(codexReading?.speedTokPerSec, undefined);
  let state = createLiveStreamSpeedState('t-post-tool', 'personal', 1000);
  for (let i = 0; i < 40; i++) {
    state = advanceLiveStreamSpeedState(state, { type: 'text_delta', delta: 'a' }, 1000 + i * 25);
  }
  state = advanceLiveStreamSpeedState(
    state,
    { type: 'tool_start', toolCallId: 'tc-1', toolName: 'read_file', input: {} },
    2000,
  );
  state = advanceLiveStreamSpeedState(
    state,
    { type: 'tool_end', toolCallId: 'tc-1', toolName: 'read_file', outputSummary: 'done' },
    3000,
  );

  // 10 seconds pass waiting for model response after tool_end (no usage_updated yet)
  const duringWait = computeLiveSpeedReading(state, 13_000);
  assert.equal(duringWait?.isEstimate, true);
  // Decode time must remain frozen at 1000ms (11.0 tok/s), NOT decay to 1.0 tok/s!
  assert.equal(duringWait?.speedTokPerSec, 11.0);

  // Resume streaming once next text_delta arrives
  state = advanceLiveStreamSpeedState(state, { type: 'text_delta', delta: 'b' }, 13_000);
  const resumed = computeLiveSpeedReading(state, 14_000);
  assert.equal(resumed?.isEstimate, true);
  // Now 2000ms total active decode across ~11 tokens -> 5.5 tok/s
  assert.equal(resumed?.speedTokPerSec, 5.5);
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
