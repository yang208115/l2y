import assert from 'node:assert/strict';
import test from 'node:test';
import {
  advanceLiveStreamSpeedState,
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
  summarizeRequestSpeed,
  summarizeTtftValues,
  type PerformanceRequestSample,
  type TaskTelemetry,
} from '@l2y/shared';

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
  let cjkState = createLiveStreamSpeedState('t-cjk', 'personal', 1000);
  for (const ch of '这是一个流式速度测试文本内容呀') {
    cjkState = advanceLiveStreamSpeedState(cjkState, { type: 'reasoning_delta', delta: ch }, 1000);
  }
  const cjkReading = computeLiveSpeedReading(cjkState, 2000);
  assert.equal(cjkReading?.isEstimate, true);
  // 14 CJK chars * 0.65 = 9.1 -> ceil = 10 tokens / 1s = 10.0 tok/s
  assert.equal(cjkReading?.speedTokPerSec, 10.0);

  // AGY suppresses char-count live estimates during thought/text deltas and surfaces settled speed only
  let agyLive = createLiveStreamSpeedState('t-agy-live', 'agy', 1000);
  agyLive = advanceLiveStreamSpeedState(agyLive, { type: 'reasoning_delta', delta: 'thinking burst' }, 1010);
  agyLive = advanceLiveStreamSpeedState(agyLive, { type: 'text_delta', delta: 'partial answer' }, 2000);
  const agyMidReading = computeLiveSpeedReading(agyLive, 2500);
  assert.equal(agyMidReading?.isEstimate, false);
  assert.equal(agyMidReading?.speedTokPerSec, undefined);
  agyLive = advanceLiveStreamSpeedState(agyLive, { type: 'telemetry_updated', telemetry: settledTelemetry }, 2600);
  const agySettledReading = computeLiveSpeedReading(agyLive, 4000);
  assert.equal(agySettledReading?.isEstimate, false);
  assert.equal(agySettledReading?.speedTokPerSec, 150.6);
});

test('isBufferedTailFlush, resolveRequestSpeed, summarizeRequestSpeed (IQR fence), and summarizeTtftValues match agy-powertools', async () => {
  // Buffered tail flush regression from agy-powertools dashboard.test.mjs
  assert.equal(isBufferedTailFlush(1707, 865, 18_492), true);
  // Short burst flushes observed on real AGY/Orchestrator sessions
  assert.equal(isBufferedTailFlush(805, 1394, 8866), true);
  assert.equal(isBufferedTailFlush(944, 566, 8707), true);
  // Sustained fast models and normal high-ratio short streams are NOT flagged
  assert.equal(isBufferedTailFlush(2000, 4500, 8000), false);
  assert.equal(isBufferedTailFlush(300, 700, 2200), false);
  // Pre-TTFT buffered thinking / tool-call flush (gen:58: 722.2 tok/s stream vs 263.8 whole)
  assert.equal(isBufferedTailFlush(8271, 11_453, 31_350), true);
  // Genuine fast low-TTFT sustained stream is preserved
  assert.equal(isBufferedTailFlush(1800, 3000, 4000), false);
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
  assert.ok(speedSummary.upperFence !== undefined && speedSummary.upperFence > 120);

  // summarizePerformanceFromSamples clamps an IQR-outlier final stream spike to wholeTps
  const { summarizePerformanceFromSamples } = await import('@l2y/shared');
  const clampedPerf = summarizePerformanceFromSamples({
    samples: [
      makeSample(500, 5000),
      makeSample(525, 5000),
      makeSample(550, 5000),
      makeSample(575, 5000),
      makeSample(600, 5000),
      makeSample(3200, 4000, 40_000), // tps=800, wholeTps=72.7 -> must clamp latest to 72.7
    ],
    turnCount: 1,
    stepCount: 6,
    measuredTaskCount: 1,
    modelTimeMs: 70_000,
    toolTimeMs: 0,
  });
  assert.equal(clampedPerf.peakRequestSpeedTokPerSec, 120.0);
  assert.equal(clampedPerf.latestSpeedTokPerSec, 72.7);

  // Non-sustained final short stream (< 3000ms) cannot exceed sustained peak (30eb2aa9: 445.4 > 344.1)
  const shortLatestPerf = summarizePerformanceFromSamples({
    samples: [
      makeSample(9810, 31_348, 5629, { model: 'Gemini Helium (Orchestrator)' }),   // 312.9
      makeSample(13_673, 39_733, 22_715, { model: 'Gemini Helium (Orchestrator)' }), // 344.1
      makeSample(10_701, 31_450, 2965, { model: 'Gemini Helium (Orchestrator)' }),   // 340.3
      makeSample(1123, 2522, 3355, { model: 'Gemini Helium (Orchestrator)' }),       // 445.4, whole=191.1
    ],
    turnCount: 1,
    stepCount: 4,
    measuredTaskCount: 1,
    modelTimeMs: 139_717,
    toolTimeMs: 0,
  });
  assert.equal(shortLatestPerf.peakRequestSpeedTokPerSec, 344.1);
  assert.equal(shortLatestPerf.latestSpeedTokPerSec, 191.1);

  // TTFT summary prefers genuine samples over buffered tail flushes
  const ttftStats = summarizeTtftValues([1000, 1200, 1500, 2000, 3000], [18_000], 2000);
  assert.equal(ttftStats.avgTtftMs, 1740);
  assert.equal(ttftStats.p50TtftMs, 1500);
  assert.equal(ttftStats.p90TtftMs, 2600);
  assert.equal(ttftStats.lastTtftMs, 2000);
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
