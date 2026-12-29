import {
  aggregatePerformanceStats,
  estimateApiEquivalentUsd,
  extractTaskPerformanceSamples,
  isAuxiliarySample,
  resolveSampleDuration,
  sanitizeTaskTelemetry,
  summarizePerformanceFromSamples,
  type AgentKind,
  type AgentTokenStats,
  type PerformanceRequestSample,
  type RoomSessionStats,
  type Task,
  type TaskTelemetry,
} from '@l2y/shared';
import type { Repositories } from '../../db/repos.js';
import { readAgyConversationTelemetry, type AgyConversationTelemetry } from '../agy-session-telemetry.js';
import { readCodexRolloutTelemetry } from './codex-analyzer.js';
import { AGY_UUID_RE } from './types.js';

export function computeEnrichedRoomStats(params: {
  repos: Repositories;
  roomId: string;
  agyHome: string;
  codexSessionsDir: string;
  codexPathCache: Map<string, string>;
}): RoomSessionStats {
  const { repos, roomId, agyHome, codexSessionsDir, codexPathCache } = params;
  const room = repos.rooms.getById(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }

  const base = repos.tasks.getRoomSessionStats(room.id, room.workspacePath);
  const allTasks = repos.tasks.listAllByRoom(room.id);

  const byAgentTasks: Record<AgentKind, Task[]> = {
    personal: [],
    codex: [],
    agy: [],
  };
  for (const task of allTasks) {
    byAgentTasks[task.agent].push(task);
  }

  // 1. @personal (native TaskTelemetryTracker)
  const basePersonal = base.byAgent.find((entry) => entry.agent === 'personal')!;
  const personalExtracted = extractTaskPerformanceSamples(byAgentTasks.personal);
  const personalPerf = aggregatePerformanceStats(byAgentTasks.personal);
  const enrichedPersonal: AgentTokenStats = {
    ...basePersonal,
    performance: personalPerf,
  };

  // 2. @codex (task telemetry + rollout model/step enrichment)
  const baseCodex = base.byAgent.find((entry) => entry.agent === 'codex')!;
  const codexRolloutBySid = new Map<string, { model?: string; stepCount: number }>();
  let latestCodexRolloutModel: string | undefined;
  for (const task of byAgentTasks.codex) {
    const sid = task.externalSessionId?.trim();
    if (!sid || codexRolloutBySid.has(sid)) continue;
    const rollout = readCodexRolloutTelemetry(codexSessionsDir, codexPathCache, sid);
    if (rollout) {
      codexRolloutBySid.set(sid, rollout);
      if (rollout.model) latestCodexRolloutModel = rollout.model;
    }
  }

  const codexTasksForExtract: Task[] = [];
  const extraCodexSamples: PerformanceRequestSample[] = [];
  for (const task of byAgentTasks.codex) {
    const sid = task.externalSessionId?.trim();
    const rolloutModel = sid ? codexRolloutBySid.get(sid)?.model : undefined;
    const fallbackModel = rolloutModel || latestCodexRolloutModel;
    if (task.telemetry) {
      codexTasksForExtract.push(
        fallbackModel && !task.telemetry.model
          ? { ...task, telemetry: { ...task.telemetry, model: fallbackModel } }
          : task,
      );
    } else if (task.usage && fallbackModel) {
      const cached = Math.max(0, task.usage.cachedInputTokens ?? 0);
      const cacheWrite = Math.max(0, task.usage.cacheWriteTokens ?? 0);
      const uncached = Math.max(0, task.usage.inputTokens - cached - cacheWrite);
      extraCodexSamples.push({
        timestampMs: task.startedAt,
        turnKey: task.id,
        model: fallbackModel,
        provider: 'openai',
        uncachedInputTokens: uncached,
        cacheReadTokens: cached,
        cacheWriteTokens: cacheWrite,
        outputTokens: Math.max(0, task.usage.outputTokens),
        thinkingTokens: task.usage.reasoningTokens,
      });
    } else {
      codexTasksForExtract.push(task);
    }
  }

  const codexExtracted = extractTaskPerformanceSamples(codexTasksForExtract);
  const codexSamples = [...codexExtracted.samples, ...extraCodexSamples].sort(
    (a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0),
  );
  const codexTurnCount = byAgentTasks.codex.length;
  let totalCodexRolloutSteps = 0;
  for (const rollout of codexRolloutBySid.values()) {
    totalCodexRolloutSteps += rollout.stepCount;
  }
  const codexStepCount = Math.max(codexExtracted.stepCount, totalCodexRolloutSteps);
  const codexPerf = summarizePerformanceFromSamples({
    ...codexExtracted,
    samples: codexSamples,
    turnCount: codexTurnCount,
    stepCount: codexStepCount,
    latestModel: codexExtracted.latestModel ?? latestCodexRolloutModel,
    telemetrySource: totalCodexRolloutSteps > 0 ? 'codex_rollout' : 'task_telemetry',
  });
  const enrichedCodex: AgentTokenStats = {
    ...baseCodex,
    performance: codexPerf,
  };

  // 3. @agy (ground-truth Antigravity local SQLite DB + task telemetry fallback)
  const baseAgy = base.byAgent.find((entry) => entry.agent === 'agy')!;
  const agyDbBySid = new Map<string, AgyConversationTelemetry>();
  const agySidsInOrder: string[] = [];
  for (const task of byAgentTasks.agy) {
    const sid = task.externalSessionId?.trim();
    if (!sid || !AGY_UUID_RE.test(sid) || agyDbBySid.has(sid)) continue;
    const parsed = readAgyConversationTelemetry(agyHome, sid);
    if (parsed && (parsed.samples.length > 0 || parsed.stepCount > 0)) {
      agyDbBySid.set(sid, parsed);
      agySidsInOrder.push(sid);
    }
  }

  let agySamples: PerformanceRequestSample[];
  let agyTurnCount: number;
  let agyStepCount: number;
  let agyMeasuredTaskCount: number;
  let agyModelTimeMs: number;
  let agyToolTimeMs: number;
  let agyLegacyIn = 0;
  let agyLegacyCached = 0;
  let agyLegacyWrite = 0;
  let agyHasLegacyCache = false;
  let agyLatestModel: string | undefined;
  let enrichedAgy: AgentTokenStats;

  if (agyDbBySid.size > 0) {
    const uncoveredTasks = byAgentTasks.agy.filter((t) => {
      const sid = t.externalSessionId?.trim();
      return !sid || !agyDbBySid.has(sid);
    });
    const uncoveredExtracted = extractTaskPerformanceSamples(uncoveredTasks);

    let coveredTurns = 0;
    let coveredSteps = 0;
    let coveredModelMs = 0;
    let coveredToolMs = 0;
    let coveredInput = 0;
    let coveredCached = 0;
    let coveredOutput = 0;
    let coveredReasoning = 0;
    let coveredTotal = 0;
    let coveredRecordedTasks = 0;
    const coveredSamples: PerformanceRequestSample[] = [];

    for (const sid of agySidsInOrder) {
      const db = agyDbBySid.get(sid)!;
      const sidTasks = byAgentTasks.agy.filter((t) => t.externalSessionId?.trim() === sid);
      const sidTurns = db.turnCount > 0 ? db.turnCount : sidTasks.length;
      coveredTurns += sidTurns;
      coveredSteps += db.stepCount;
      coveredModelMs += db.modelTimeMs;
      coveredToolMs += db.toolTimeMs;
      if (db.latestModel) agyLatestModel = db.latestModel;
      coveredSamples.push(...db.samples);

      if (db.totalTokens > 0) {
        coveredInput += db.inputTokens;
        coveredCached += db.cachedInputTokens;
        coveredOutput += db.outputTokens;
        coveredReasoning += db.reasoningTokens;
        coveredTotal += db.totalTokens;
        coveredRecordedTasks += sidTurns;
      } else {
        for (const t of sidTasks) {
          if (!t.usage) continue;
          coveredRecordedTasks += 1;
          coveredInput += t.usage.inputTokens;
          coveredCached += t.usage.cachedInputTokens ?? 0;
          coveredOutput += t.usage.outputTokens;
          coveredReasoning += t.usage.reasoningTokens ?? 0;
          coveredTotal += t.usage.totalTokens;
        }
      }
    }

    let uncoveredInput = 0;
    let uncoveredCached = 0;
    let uncoveredWrite = 0;
    let uncoveredOutput = 0;
    let uncoveredReasoning = 0;
    let uncoveredTotal = 0;
    let uncoveredRecordedTasks = 0;
    for (const t of uncoveredTasks) {
      if (!t.usage) continue;
      uncoveredRecordedTasks += 1;
      uncoveredInput += t.usage.inputTokens;
      uncoveredCached += t.usage.cachedInputTokens ?? 0;
      uncoveredWrite += t.usage.cacheWriteTokens ?? 0;
      uncoveredOutput += t.usage.outputTokens;
      uncoveredReasoning += t.usage.reasoningTokens ?? 0;
      uncoveredTotal += t.usage.totalTokens;
    }

    agySamples = [...uncoveredExtracted.samples, ...coveredSamples].sort(
      (a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0),
    );
    agyTurnCount = coveredTurns + uncoveredTasks.length;
    agyStepCount = coveredSteps + uncoveredExtracted.stepCount;
    agyMeasuredTaskCount = coveredTurns + uncoveredExtracted.measuredTaskCount;
    agyModelTimeMs = coveredModelMs + uncoveredExtracted.modelTimeMs;
    agyToolTimeMs = coveredToolMs + uncoveredExtracted.toolTimeMs;
    agyLegacyIn = uncoveredExtracted.legacyInputTokens;
    agyLegacyCached = uncoveredExtracted.legacyCachedInputTokens;
    agyLegacyWrite = uncoveredExtracted.legacyCacheWriteTokens;
    agyHasLegacyCache = uncoveredExtracted.hasLegacyCache;
    agyLatestModel = agyLatestModel ?? uncoveredExtracted.latestModel;

    const agyPerf = summarizePerformanceFromSamples({
      samples: agySamples,
      turnCount: agyTurnCount,
      stepCount: agyStepCount,
      measuredTaskCount: agyMeasuredTaskCount,
      modelTimeMs: agyModelTimeMs,
      toolTimeMs: agyToolTimeMs,
      legacyInputTokens: agyLegacyIn,
      legacyCachedInputTokens: agyLegacyCached,
      legacyCacheWriteTokens: agyLegacyWrite,
      hasLegacyCache: agyHasLegacyCache,
      latestModel: agyLatestModel,
      telemetrySource: uncoveredTasks.length > 0 ? 'mixed' : 'agy_db',
    });

    enrichedAgy = {
      ...baseAgy,
      taskCount: agyTurnCount,
      recordedTaskCount: coveredRecordedTasks + uncoveredRecordedTasks,
      inputTokens: coveredInput + uncoveredInput,
      outputTokens: coveredOutput + uncoveredOutput,
      totalTokens: coveredTotal + uncoveredTotal,
      cachedInputTokens: coveredCached + uncoveredCached,
      cacheWriteTokens: uncoveredWrite,
      reasoningTokens: coveredReasoning + uncoveredReasoning,
      performance: agyPerf,
    };
  } else {
    const agyExtracted = extractTaskPerformanceSamples(byAgentTasks.agy);
    agySamples = agyExtracted.samples;
    agyTurnCount = agyExtracted.turnCount;
    agyStepCount = agyExtracted.stepCount;
    agyMeasuredTaskCount = agyExtracted.measuredTaskCount;
    agyModelTimeMs = agyExtracted.modelTimeMs;
    agyToolTimeMs = agyExtracted.toolTimeMs;
    agyLegacyIn = agyExtracted.legacyInputTokens;
    agyLegacyCached = agyExtracted.legacyCachedInputTokens;
    agyLegacyWrite = agyExtracted.legacyCacheWriteTokens;
    agyHasLegacyCache = agyExtracted.hasLegacyCache;
    agyLatestModel = agyExtracted.latestModel;
    enrichedAgy = {
      ...baseAgy,
      performance: aggregatePerformanceStats(byAgentTasks.agy),
    };
  }

  const enrichedByAgent: AgentTokenStats[] = [enrichedPersonal, enrichedCodex, enrichedAgy];

  const allSamples = [...personalExtracted.samples, ...codexSamples, ...agySamples].sort(
    (a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0),
  );
  const totalSources = new Set<string>();
  if (personalPerf.measuredTaskCount > 0 && personalPerf.telemetrySource) {
    totalSources.add(personalPerf.telemetrySource);
  }
  if ((codexPerf.measuredTaskCount > 0 || codexPerf.stepCount > 0) && codexPerf.telemetrySource) {
    totalSources.add(codexPerf.telemetrySource);
  }
  if (
    (enrichedAgy.performance?.measuredTaskCount ?? 0) > 0
    && enrichedAgy.performance?.telemetrySource
  ) {
    totalSources.add(enrichedAgy.performance.telemetrySource);
  }
  const combinedSource: 'agy_db' | 'codex_rollout' | 'task_telemetry' | 'mixed' =
    totalSources.size === 1
      ? (Array.from(totalSources)[0] as 'agy_db' | 'codex_rollout' | 'task_telemetry' | 'mixed')
      : totalSources.size > 1
        ? 'mixed'
        : 'task_telemetry';

  const latestSampleModel = [...allSamples].reverse().find((s) => s.model)?.model;
  const totalsPerformance = summarizePerformanceFromSamples({
    samples: allSamples,
    turnCount: personalExtracted.turnCount + codexTurnCount + agyTurnCount,
    stepCount: personalExtracted.stepCount + codexStepCount + agyStepCount,
    measuredTaskCount:
      personalExtracted.measuredTaskCount + codexExtracted.measuredTaskCount + agyMeasuredTaskCount,
    modelTimeMs: personalExtracted.modelTimeMs + codexExtracted.modelTimeMs + agyModelTimeMs,
    toolTimeMs: personalExtracted.toolTimeMs + codexExtracted.toolTimeMs + agyToolTimeMs,
    legacyInputTokens:
      personalExtracted.legacyInputTokens + codexExtracted.legacyInputTokens + agyLegacyIn,
    legacyCachedInputTokens:
      personalExtracted.legacyCachedInputTokens + codexExtracted.legacyCachedInputTokens + agyLegacyCached,
    legacyCacheWriteTokens:
      personalExtracted.legacyCacheWriteTokens + codexExtracted.legacyCacheWriteTokens + agyLegacyWrite,
    hasLegacyCache:
      personalExtracted.hasLegacyCache || codexExtracted.hasLegacyCache || agyHasLegacyCache,
    latestModel:
      latestSampleModel
      ?? agyLatestModel
      ?? codexExtracted.latestModel
      ?? latestCodexRolloutModel
      ?? personalExtracted.latestModel,
    telemetrySource: combinedSource,
  });

  const totals = {
    taskCount: enrichedByAgent.reduce((sum, entry) => sum + entry.taskCount, 0),
    recordedTaskCount: enrichedByAgent.reduce((sum, entry) => sum + entry.recordedTaskCount, 0),
    inputTokens: enrichedByAgent.reduce((sum, entry) => sum + entry.inputTokens, 0),
    outputTokens: enrichedByAgent.reduce((sum, entry) => sum + entry.outputTokens, 0),
    totalTokens: enrichedByAgent.reduce((sum, entry) => sum + entry.totalTokens, 0),
    cachedInputTokens: enrichedByAgent.reduce((sum, entry) => sum + entry.cachedInputTokens, 0),
    cacheWriteTokens: enrichedByAgent.reduce((sum, entry) => sum + entry.cacheWriteTokens, 0),
    reasoningTokens: enrichedByAgent.reduce((sum, entry) => sum + entry.reasoningTokens, 0),
    performance: totalsPerformance,
  };

  const agyTaskWindows = new Map<string, { start: number; end: number }>();
  if (agyDbBySid.size > 0) {
    const tasksBySid = new Map<string, Task[]>();
    for (const task of byAgentTasks.agy) {
      const sid = task.externalSessionId?.trim();
      if (!sid || !agyDbBySid.has(sid)) continue;
      let list = tasksBySid.get(sid);
      if (!list) {
        list = [];
        tasksBySid.set(sid, list);
      }
      list.push(task);
    }
    const now = Date.now();
    for (const list of tasksBySid.values()) {
      list.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
      for (let i = 0; i < list.length; i++) {
        const cur = list[i];
        const prev = list[i - 1];
        const next = list[i + 1];
        const rawStart = cur.startedAt - 500;
        const rawEnd = (cur.finishedAt ?? now) + 500;
        const minStart = prev
          ? prev.finishedAt !== undefined && prev.finishedAt < cur.startedAt
            ? Math.floor((prev.finishedAt + cur.startedAt) / 2)
            : cur.startedAt
          : -Infinity;
        const maxEnd = next
          ? cur.finishedAt !== undefined && cur.finishedAt < next.startedAt
            ? Math.floor((cur.finishedAt + next.startedAt) / 2) - 1
            : next.startedAt - 1
          : Infinity;
        agyTaskWindows.set(cur.id, {
          start: Math.max(rawStart, minStart),
          end: Math.min(rawEnd, maxEnd),
        });
      }
    }
  }

  const recentTasks = base.recentTasks.map((item) => {
    const sid = item.externalSessionId?.trim();
    let resolvedModel = item.model;
    let provider: string | undefined;
    if (item.agent === 'agy' && sid) {
      resolvedModel = resolvedModel ?? agyDbBySid.get(sid)?.latestModel;
      provider = 'google';
    } else if (item.agent === 'codex') {
      resolvedModel =
        resolvedModel
        ?? (sid ? codexRolloutBySid.get(sid)?.model : undefined)
        ?? latestCodexRolloutModel;
      provider = 'openai';
    }

    let normalizedTelemetry = item.telemetry
      ? sanitizeTaskTelemetry(item.telemetry, {
          agent: item.agent,
          usage: item.usage,
          resolvedModel,
        })
      : undefined;

    if (item.agent === 'agy' && sid) {
      const agyDb = agyDbBySid.get(sid);
      const win = agyTaskWindows.get(item.taskId);
      if (agyDb && win && win.end >= win.start) {
        const matchedSamples = agyDb.samples.filter(
          (s) =>
            !isAuxiliarySample(s)
            && s.timestampMs !== undefined
            && s.timestampMs >= win.start
            && s.timestampMs <= win.end,
        );
        if (matchedSamples.length > 0) {
          const matchedModelTimeMs = Math.round(
            matchedSamples.reduce((sum, s) => sum + (resolveSampleDuration(s) ?? 0), 0),
          );
          const taskPerf = summarizePerformanceFromSamples({
            samples: matchedSamples,
            turnCount: 1,
            stepCount: matchedSamples.length,
            measuredTaskCount: 1,
            modelTimeMs: matchedModelTimeMs,
            toolTimeMs: item.telemetry?.toolTimeMs ?? 0,
            latestModel: resolvedModel,
          });
          const firstTokenMs = taskPerf.averageFirstTokenMs ?? taskPerf.latestFirstTokenMs;
          const reconciledTelemetry: TaskTelemetry = {
            ...(taskPerf.latestModel ?? resolvedModel
              ? { model: taskPerf.latestModel ?? resolvedModel }
              : {}),
            provider: 'google',
            stepCount: matchedSamples.length,
            modelTimeMs: taskPerf.modelTimeMs,
            decodeTimeMs: taskPerf.decodeTimeMs,
            toolTimeMs: item.telemetry?.toolTimeMs ?? 0,
            ...(item.telemetry?.approvalWaitMs !== undefined
              ? { approvalWaitMs: item.telemetry.approvalWaitMs }
              : {}),
            ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
            ...(taskPerf.peakRequestSpeedTokPerSec !== undefined
              ? { peakSpeedTokPerSec: taskPerf.peakRequestSpeedTokPerSec }
              : {}),
            ...(taskPerf.latestSpeedTokPerSec !== undefined
              ? { latestSpeedTokPerSec: taskPerf.latestSpeedTokPerSec }
              : {}),
          };
          normalizedTelemetry = reconciledTelemetry;
        }
      }
    }

    const estimatedCostUsd =
      item.estimatedCostUsd
      ?? (resolvedModel
        ? estimateApiEquivalentUsd(item.usage, resolvedModel, provider)
        : undefined);

    return {
      ...item,
      ...(normalizedTelemetry ? { telemetry: normalizedTelemetry } : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
    };
  });

  return {
    ...base,
    totals,
    byAgent: enrichedByAgent,
    recentTasks,
  };
}
