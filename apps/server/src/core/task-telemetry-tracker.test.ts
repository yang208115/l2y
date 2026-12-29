import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { aggregatePerformanceStats, type Task } from '@l2y/shared';
import { CodexStream } from '../adapters/codex-stream.js';
import { ContextAnalysisService } from './context-analysis.js';
import { TaskTelemetryTracker } from './task-telemetry.js';
import { setupDb } from './task-telemetry.test-helpers.js';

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

test('TaskTelemetryTracker keeps AGY step 2+ in stream mode and drops overlapping background-tool spikes', () => {
  // 1. AGY emits usage_updated BEFORE tool_start/tool_end for that step
  const agy = new TaskTelemetryTracker({ model: 'Claude Opus 5.5', provider: 'google' });
  agy.markStarted(1000);
  agy.markRequestStart(1000);
  agy.onEvent({ type: 'reasoning_delta', delta: 'step1' }, 2000);
  agy.onEvent({ type: 'text_delta', delta: 'call' }, 4000);
  const s1 = agy.onEvent(
    { type: 'usage_updated', usage: { inputTokens: 1000, outputTokens: 300, totalTokens: 1300 } },
    4000,
  );
  assert.equal(s1?.steps?.[0]?.tpsMode, 'stream');
  assert.equal(s1?.steps?.[0]?.firstTokenMs, 1000);
  assert.equal(s1?.steps?.[0]?.speedTokPerSec, 150.0);

  agy.onEvent({ type: 'tool_start', toolCallId: 't1', toolName: 'read_file', input: {} }, 4010);
  agy.onEvent({ type: 'tool_end', toolCallId: 't1', toolName: 'read_file', outputSummary: 'ok' }, 6000);

  agy.onEvent({ type: 'reasoning_delta', delta: 'step2' }, 7000);
  agy.onEvent({ type: 'text_delta', delta: 'call2' }, 9000);
  const s2 = agy.onEvent(
    { type: 'usage_updated', usage: { inputTokens: 2000, outputTokens: 600, totalTokens: 2600 } },
    9000,
  );
  assert.equal(s2?.steps?.[1]?.tpsMode, 'stream');
  assert.equal(s2?.steps?.[1]?.firstTokenMs, 1000);
  assert.equal(s2?.steps?.[1]?.speedTokPerSec, 150.0);

  agy.onEvent({ type: 'tool_start', toolCallId: 't2', toolName: 'grep', input: {} }, 9020);
  agy.onEvent({ type: 'tool_end', toolCallId: 't2', toolName: 'grep', outputSummary: 'ok' }, 12_000);

  agy.onEvent({ type: 'text_delta', delta: 'final' }, 13_500);
  agy.onEvent({ type: 'text_delta', delta: ' answer' }, 15_500);
  const s3 = agy.onEvent(
    { type: 'usage_updated', usage: { inputTokens: 3000, outputTokens: 800, totalTokens: 3800 } },
    15_500,
  );
  assert.equal(s3?.steps?.[2]?.tpsMode, 'stream');
  assert.equal(s3?.steps?.[2]?.firstTokenMs, 1500);
  assert.equal(s3?.steps?.[2]?.speedTokPerSec, 100.0);

  // 2. Reproduce task 2726254a overlapping background tool spikes (479.9 and 392.4 tok/s)
  const bg = new TaskTelemetryTracker({ model: 'Claude Opus 5.5', provider: 'google' });
  bg.markStarted(10_000);
  bg.markRequestStart(10_000);
  bg.onEvent({ type: 'reasoning_delta', delta: 'start' }, 11_000);
  bg.onEvent({ type: 'text_delta', delta: 'cmd' }, 13_000);
  const clean1 = bg.onEvent(
    { type: 'usage_updated', usage: { inputTokens: 5000, outputTokens: 200, totalTokens: 5200 } },
    13_000,
  );
  assert.equal(clean1?.latestSpeedTokPerSec, 100.0);

  // Long background tool opens
  bg.onEvent({ type: 'tool_start', toolCallId: 'bg-cmd', toolName: 'run_command', input: {} }, 13_020);
  // Case A: usage settles mid-tool, tool ends, next usage arrives 423ms later (would be 479.9 tok/s)
  const midA = bg.onEvent(
    { type: 'usage_updated', usage: { inputTokens: 6000, outputTokens: 350, totalTokens: 6350 } },
    18_000,
  );
  assert.equal(midA?.steps?.[1]?.isAuxiliary, true);
  assert.equal(midA?.latestSpeedTokPerSec, 100.0);
  bg.onEvent({ type: 'tool_end', toolCallId: 'bg-cmd', toolName: 'run_command', outputSummary: 'ok' }, 20_000);
  const postA = bg.onEvent(
    { type: 'usage_updated', usage: { inputTokens: 7000, outputTokens: 553, totalTokens: 7553 } },
    20_423,
  );
  assert.equal(postA?.steps?.[2]?.isAuxiliary, true);
  assert.equal(postA?.steps?.[2]?.speedTokPerSec, undefined);
  assert.equal(postA?.latestSpeedTokPerSec, 100.0);

  // Case B: reasoning_delta arrives while another background tool is running, tool ends, usage arrives 1450ms later
  bg.onEvent({ type: 'tool_start', toolCallId: 'bg-cmd-2', toolName: 'run_command', input: {} }, 20_440);
  bg.onEvent({ type: 'reasoning_delta', delta: 'thinking during tool' }, 25_000);
  bg.onEvent({ type: 'tool_end', toolCallId: 'bg-cmd-2', toolName: 'run_command', outputSummary: 'ok' }, 26_000);
  const postB = bg.onEvent(
    { type: 'usage_updated', usage: { inputTokens: 8000, outputTokens: 1122, totalTokens: 9122 } },
    27_450,
  );
  assert.equal(postB?.steps?.[3]?.isAuxiliary, true);
  assert.equal(postB?.steps?.[3]?.speedTokPerSec, undefined);
  assert.equal(postB?.peakSpeedTokPerSec, 100.0);

  // Case C: next clean step after all tools end settles normally in stream mode
  bg.onEvent({ type: 'reasoning_delta', delta: 'clean' }, 28_500);
  bg.onEvent({ type: 'text_delta', delta: 'done' }, 30_500);
  const cleanC = bg.onEvent(
    { type: 'usage_updated', usage: { inputTokens: 9000, outputTokens: 1422, totalTokens: 10_422 } },
    30_500,
  );
  assert.equal(cleanC?.steps?.[4]?.isAuxiliary, undefined);
  assert.equal(cleanC?.steps?.[4]?.tpsMode, 'stream');
  assert.equal(cleanC?.steps?.[4]?.speedTokPerSec, 150.0);
  assert.equal(cleanC?.latestSpeedTokPerSec, 150.0);
});
