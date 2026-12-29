import path from 'node:path';
import {
  estimateApiEquivalentUsd,
  estimateSampleCostUsd,
  extractTaskPerformanceSamples,
  normalizeModelIdentity,
  summarizePerformanceFromSamples,
  type AgentKind,
  type AgentTokenStats,
  type DailyTokenStatsPoint,
  type GlobalTokenStats,
  type ModelTokenStats,
  type PerformanceRequestSample,
  type RoomTokenLeaderboardItem,
  type WorkspaceTokenStats,
} from '@l2y/shared';
import type { Repositories } from '../../db/repos.js';
import type { TaskStatsRecord } from '../../db/repos/mappers.js';
import {
  readAgyConversationTelemetry,
  type AgyConversationTelemetry,
} from '../agy-session-telemetry.js';
import { readCodexRolloutTelemetry } from './codex-analyzer.js';
import { AGY_UUID_RE } from './types.js';

export interface GlobalTokenStatsQuery {
  sinceMs?: number;
  /**
   * Workspace filter:
   * - `undefined`: all workspaces & independent sessions
   * - `''`: independent sessions only
   * - non-empty path: sessions bound to that workspace
   */
  workspacePath?: string;
  /**
   * Browser `Date.prototype.getTimezoneOffset()` in minutes (e.g. `-480` for UTC+8)
   * used to bucket timestamps into local `YYYY-MM-DD` calendar dates.
   */
  tzOffsetMinutes?: number;
}

const ALL_AGENTS: readonly AgentKind[] = ['personal', 'codex', 'agy'];
const UNRECORDED_MODEL_ID = '__unrecorded__';
const UNRECORDED_MODEL_LABEL = '未记录模型';
const TOP_ROOMS_LIMIT = 50;

function normalizeWorkspacePath(raw: string): string {
  const trimmed = raw.trim();
  return trimmed ? path.resolve(trimmed) : '';
}

function clampTzOffsetMinutes(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return new Date().getTimezoneOffset();
  }
  return Math.max(-840, Math.min(840, Math.trunc(raw)));
}

function formatLocalDateKey(timestampMs: number, tzOffsetMinutes: number): string {
  const localShiftedMs = timestampMs - tzOffsetMinutes * 60_000;
  return new Date(localShiftedMs).toISOString().slice(0, 10);
}

interface AttributedUsageSlice {
  roomId: string;
  roomTitle: string;
  workspacePath: string;
  archived: boolean;
  agent: AgentKind;
  timestampMs: number;
  turnKey: string;
  stepCount: number;
  modelId: string;
  model: string;
  provider?: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd?: number;
  sample?: PerformanceRequestSample;
}

interface UsageCounter {
  workspacePath: string;
  taskCount: number;
  recordedTaskCount: number;
  stepCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number;
  pricedSlices: number;
  lastActiveAt: number;
}

interface RoomTurnCounter extends UsageCounter {
  roomId: string;
  title: string;
  archived: boolean;
  agents: Set<AgentKind>;
}

function resolveModelBucketIdentity(
  rawModel?: string,
  rawProvider?: string,
): { modelId: string; model: string; provider?: string } {
  const trimmed = rawModel?.trim();
  if (!trimmed) {
    return {
      modelId: UNRECORDED_MODEL_ID,
      model: UNRECORDED_MODEL_LABEL,
      ...(rawProvider ? { provider: rawProvider } : {}),
    };
  }
  const identity = normalizeModelIdentity(trimmed);
  const normalizedId = identity.id || trimmed.toLowerCase();
  const inferredProvider =
    rawProvider
    ?? (/claude/i.test(normalizedId)
      ? 'anthropic'
      : /gemini/i.test(normalizedId)
        ? 'google'
        : /^(gpt|o\d|codex)/i.test(normalizedId)
          ? 'openai'
          : undefined);
  return {
    modelId: normalizedId,
    model: trimmed,
    ...(inferredProvider ? { provider: inferredProvider } : {}),
  };
}

interface TaskWindowEntry {
  record: TaskStatsRecord;
  start: number;
  end: number;
}

function buildSidTaskWindows(records: readonly TaskStatsRecord[], nowMs: number): TaskWindowEntry[] {
  const sorted = [...records].sort(
    (a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id),
  );
  const windows: TaskWindowEntry[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    const prev = sorted[i - 1];
    const next = sorted[i + 1];
    const rawStart = cur.startedAt - 500;
    const rawEnd = (cur.finishedAt ?? nowMs) + 500;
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
    windows.push({
      record: cur,
      start: Math.max(rawStart, minStart),
      end: Math.min(rawEnd, maxEnd),
    });
  }
  return windows;
}

function matchTaskForSampleTimestamp(
  windows: readonly TaskWindowEntry[],
  ts: number | undefined,
): TaskStatsRecord {
  const fallback = windows[windows.length - 1].record;
  if (ts === undefined || !Number.isFinite(ts)) {
    return fallback;
  }
  for (const win of windows) {
    if (ts >= win.start && ts <= win.end) {
      return win.record;
    }
  }
  let closest = fallback;
  let bestDist = Infinity;
  for (const win of windows) {
    const anchor = win.record.startedAt;
    const dist = Math.abs(ts - anchor);
    if (dist < bestDist) {
      bestDist = dist;
      closest = win.record;
    }
  }
  return closest;
}

export function computeGlobalTokenStats(params: {
  repos: Repositories;
  agyHome: string;
  codexSessionsDir: string;
  codexPathCache: Map<string, string>;
  query?: GlobalTokenStatsQuery;
  nowMs?: number;
}): GlobalTokenStats {
  const {
    repos,
    agyHome,
    codexSessionsDir,
    codexPathCache,
    query = {},
    nowMs = Date.now(),
  } = params;

  const sinceMs =
    query.sinceMs !== undefined && Number.isFinite(query.sinceMs) && query.sinceMs > 0
      ? Math.trunc(query.sinceMs)
      : undefined;
  const workspaceFilter =
    query.workspacePath !== undefined ? normalizeWorkspacePath(query.workspacePath) : undefined;
  const tzOffsetMinutes = clampTzOffsetMinutes(query.tzOffsetMinutes);

  const allRooms = repos.rooms.list();
  const roomMap = new Map(allRooms.map((r) => [r.id, r]));
  const rawRecords = repos.tasks.listAllStatsRecords().map((rec) => {
    const liveRoom = roomMap.get(rec.roomId);
    return {
      ...rec,
      roomTitle: liveRoom?.title || rec.roomTitle || '未命名会话',
      workspacePath: normalizeWorkspacePath(rec.workspacePath),
      archived: liveRoom ? false : rec.archived,
    };
  });

  const hasAnyGlobalActivity = rawRecords.length > 0;

  const availableWsSet = new Set<string>();
  for (const ws of repos.workspaces.list()) {
    const norm = normalizeWorkspacePath(ws.path);
    if (norm) availableWsSet.add(norm);
  }
  for (const room of allRooms) {
    const norm = normalizeWorkspacePath(room.workspacePath);
    if (norm) availableWsSet.add(norm);
  }
  for (const rec of rawRecords) {
    if (rec.workspacePath) availableWsSet.add(rec.workspacePath);
  }
  const availableWorkspaces = Array.from(availableWsSet).sort((a, b) => a.localeCompare(b));

  const matchesWorkspace = (wsPath: string): boolean =>
    workspaceFilter === undefined || wsPath === workspaceFilter;
  const matchesSince = (ts: number): boolean => sinceMs === undefined || ts >= sinceMs;

  // Pre-resolve Codex rollout metadata once per distinct externalSessionId (and latest per room).
  const codexRolloutBySid = new Map<string, { model?: string; stepCount: number }>();
  const latestCodexModelByRoom = new Map<string, string>();
  const codexTasksBySid = new Map<string, TaskStatsRecord[]>();
  for (const rec of rawRecords) {
    if (rec.agent !== 'codex') continue;
    const sid = rec.externalSessionId?.trim();
    if (!sid) continue;
    let list = codexTasksBySid.get(sid);
    if (!list) {
      list = [];
      codexTasksBySid.set(sid, list);
    }
    list.push(rec);
  }
  // Keep every task of a selected session for step allocation, even outside the filter.
  for (const [sid, tasks] of codexTasksBySid) {
    if (!tasks.some((t) => matchesWorkspace(t.workspacePath) && matchesSince(t.startedAt))) continue;
    const rollout = readCodexRolloutTelemetry(codexSessionsDir, codexPathCache, sid);
    if (rollout) codexRolloutBySid.set(sid, rollout);
  }
  for (const rec of rawRecords) {
    if (rec.agent !== 'codex' || !rec.externalSessionId) continue;
    const model = codexRolloutBySid.get(rec.externalSessionId.trim())?.model;
    if (model) {
      latestCodexModelByRoom.set(rec.roomId, model);
    }
  }

  // Pre-resolve Antigravity ground-truth DBs once per distinct externalSessionId.
  const agyDbBySid = new Map<string, AgyConversationTelemetry>();
  const agyTasksBySid = new Map<string, TaskStatsRecord[]>();
  for (const rec of rawRecords) {
    if (rec.agent !== 'agy') continue;
    const sid = rec.externalSessionId?.trim();
    if (!sid || !AGY_UUID_RE.test(sid)) continue;
    let list = agyTasksBySid.get(sid);
    if (!list) {
      list = [];
      agyTasksBySid.set(sid, list);
    }
    list.push(rec);
  }
  for (const [sid, tasks] of agyTasksBySid) {
    // A task started before sinceMs can still contain samples inside the time window.
    if (!tasks.some((t) => matchesWorkspace(t.workspacePath))) continue;
    const parsed = readAgyConversationTelemetry(agyHome, sid);
    if (parsed && (parsed.samples.length > 0 || parsed.stepCount > 0)) {
      agyDbBySid.set(sid, parsed);
    }
  }

  // Accumulators per agent for `byAgent` and `totals`.
  interface AgentAccumulator {
    samples: PerformanceRequestSample[];
    turnCount: number;
    recordedTaskCount: number;
    stepCount: number;
    measuredTaskCount: number;
    modelTimeMs: number;
    toolTimeMs: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    reasoningTokens: number;
    legacyInputTokens: number;
    legacyCachedInputTokens: number;
    legacyCacheWriteTokens: number;
    hasLegacyCache: boolean;
    latestModel?: string;
    sources: Set<'agy_db' | 'codex_rollout' | 'task_telemetry' | 'mixed'>;
  }

  const agentAcc: Record<AgentKind, AgentAccumulator> = {
    personal: createAgentAcc(),
    codex: createAgentAcc(),
    agy: createAgentAcc(),
  };

  function createAgentAcc(): AgentAccumulator {
    return {
      samples: [],
      turnCount: 0,
      recordedTaskCount: 0,
      stepCount: 0,
      measuredTaskCount: 0,
      modelTimeMs: 0,
      toolTimeMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      legacyInputTokens: 0,
      legacyCachedInputTokens: 0,
      legacyCacheWriteTokens: 0,
      hasLegacyCache: false,
      sources: new Set(),
    };
  }

  const slices: AttributedUsageSlice[] = [];
  const roomWorkspaceCounters = new Map<string, RoomTurnCounter>();
  const dailyTaskCounts = new Map<string, number>();

  function ensureRoomCounter(rec: {
    roomId: string;
    roomTitle: string;
    workspacePath: string;
    archived: boolean;
  }): RoomTurnCounter {
    const key = JSON.stringify([rec.roomId, rec.workspacePath]);
    let counter = roomWorkspaceCounters.get(key);
    if (!counter) {
      counter = {
        roomId: rec.roomId,
        title: rec.roomTitle,
        workspacePath: rec.workspacePath,
        archived: rec.archived,
        agents: new Set(),
        taskCount: 0,
        recordedTaskCount: 0,
        stepCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 0,
        pricedSlices: 0,
        lastActiveAt: 0,
      };
      roomWorkspaceCounters.set(key, counter);
    }
    return counter;
  }

  function addDailyTaskCount(timestampMs: number, count: number): void {
    if (count <= 0) return;
    const key = formatLocalDateKey(timestampMs, tzOffsetMinutes);
    dailyTaskCounts.set(key, (dailyTaskCounts.get(key) ?? 0) + count);
  }

  /**
   * Processes a single task via `extractTaskPerformanceSamples` (used for `@personal`, `@codex`,
   * and uncovered `@agy` tasks without a local Antigravity SQLite conversation DB).
   */
  function processStandardTask(
    rec: TaskStatsRecord,
    options?: {
      fallbackModel?: string;
      fallbackProvider?: string;
      stepCountOverride?: number;
      telemetrySource?: 'codex_rollout' | 'task_telemetry';
    },
  ): void {
    const acc = agentAcc[rec.agent];
    acc.turnCount += 1;
    const roomCounter = ensureRoomCounter(rec);
    roomCounter.taskCount += 1;
    roomCounter.agents.add(rec.agent);
    roomCounter.lastActiveAt = Math.max(
      roomCounter.lastActiveAt,
      rec.finishedAt ?? rec.startedAt,
    );
    addDailyTaskCount(rec.startedAt, 1);

    const fallbackModel = options?.fallbackModel;
    const fallbackProvider = options?.fallbackProvider;

    const taskForExtract =
      rec.telemetry && fallbackModel && !rec.telemetry.model
        ? { ...rec, telemetry: { ...rec.telemetry, model: fallbackModel } }
        : rec;

    let taskSamples: PerformanceRequestSample[] = [];
    let extractedSteps = 0;

    if (!rec.telemetry && rec.usage && fallbackModel) {
      const cached = Math.max(0, rec.usage.cachedInputTokens ?? 0);
      const cacheWrite = Math.max(0, rec.usage.cacheWriteTokens ?? 0);
      const uncached = Math.max(0, rec.usage.inputTokens - cached - cacheWrite);
      taskSamples = [
        {
          timestampMs: rec.startedAt,
          turnKey: rec.id,
          model: fallbackModel,
          provider: fallbackProvider,
          uncachedInputTokens: uncached,
          cacheReadTokens: cached,
          cacheWriteTokens: cacheWrite,
          outputTokens: Math.max(0, rec.usage.outputTokens),
          thinkingTokens: rec.usage.reasoningTokens,
        },
      ];
    } else {
      const extracted = extractTaskPerformanceSamples([taskForExtract]);
      taskSamples = extracted.samples;
      extractedSteps = extracted.stepCount;
      acc.measuredTaskCount += extracted.measuredTaskCount;
      acc.modelTimeMs += extracted.modelTimeMs;
      acc.toolTimeMs += extracted.toolTimeMs;
      acc.legacyInputTokens += extracted.legacyInputTokens;
      acc.legacyCachedInputTokens += extracted.legacyCachedInputTokens;
      acc.legacyCacheWriteTokens += extracted.legacyCacheWriteTokens;
      acc.hasLegacyCache = acc.hasLegacyCache || extracted.hasLegacyCache;
      if (extracted.latestModel) acc.latestModel = extracted.latestModel;
    }

    const effectiveSteps = Math.max(extractedSteps, options?.stepCountOverride ?? 0);
    acc.stepCount += effectiveSteps;
    if (effectiveSteps > 0 || rec.telemetry) {
      acc.sources.add(options?.telemetrySource ?? 'task_telemetry');
    }
    if (fallbackModel && !acc.latestModel) {
      acc.latestModel = fallbackModel;
    }

    acc.samples.push(...taskSamples);

    const usageIn = Math.max(0, rec.usage?.inputTokens ?? 0);
    const usageOut = Math.max(0, rec.usage?.outputTokens ?? 0);
    const usageTotal = Math.max(0, rec.usage?.totalTokens ?? 0);
    const usageCached = Math.max(0, rec.usage?.cachedInputTokens ?? 0);
    const usageWrite = Math.max(0, rec.usage?.cacheWriteTokens ?? 0);
    const usageReason = Math.max(0, rec.usage?.reasoningTokens ?? 0);

    if (rec.usage) {
      acc.recordedTaskCount += 1;
      acc.inputTokens += usageIn;
      acc.outputTokens += usageOut;
      acc.totalTokens += usageTotal;
      acc.cachedInputTokens += usageCached;
      acc.cacheWriteTokens += usageWrite;
      acc.reasoningTokens += usageReason;
      roomCounter.recordedTaskCount += 1;
    }

    if (taskSamples.length > 0) {
      let sumIn = 0;
      let sumOut = 0;
      let sumTotal = 0;
      let sumCached = 0;
      let sumWrite = 0;
      let sumReason = 0;

      const builtSlices: AttributedUsageSlice[] = taskSamples.map((s, idx) => {
        const sIn =
          Math.max(0, s.uncachedInputTokens)
          + Math.max(0, s.cacheReadTokens)
          + Math.max(0, s.cacheWriteTokens);
        const sOut = Math.max(0, s.outputTokens);
        const sTotal = sIn + sOut;
        const sCached = Math.max(0, s.cacheReadTokens);
        const sWrite = Math.max(0, s.cacheWriteTokens);
        const sReason = Math.max(0, s.thinkingTokens ?? 0);
        sumIn += sIn;
        sumOut += sOut;
        sumTotal += sTotal;
        sumCached += sCached;
        sumWrite += sWrite;
        sumReason += sReason;

        const ident = resolveModelBucketIdentity(
          s.model ?? rec.telemetry?.model ?? fallbackModel,
          s.provider ?? rec.telemetry?.provider ?? fallbackProvider,
        );
        const costUsd = estimateSampleCostUsd({
          ...s,
          model: s.model ?? rec.telemetry?.model ?? fallbackModel,
          provider: s.provider ?? rec.telemetry?.provider ?? fallbackProvider,
        });
        const stepShare =
          taskSamples.length === 1
            ? effectiveSteps || 1
            : idx === taskSamples.length - 1
              ? Math.max(1, effectiveSteps - (taskSamples.length - 1))
              : 1;
        return {
          roomId: rec.roomId,
          roomTitle: rec.roomTitle,
          workspacePath: rec.workspacePath,
          archived: rec.archived,
          agent: rec.agent,
          timestampMs: s.timestampMs ?? rec.startedAt,
          turnKey: s.turnKey ?? rec.id,
          stepCount: stepShare,
          modelId: ident.modelId,
          model: ident.model,
          provider: ident.provider,
          inputTokens: sIn,
          outputTokens: sOut,
          totalTokens: sTotal,
          cachedInputTokens: sCached,
          cacheWriteTokens: sWrite,
          reasoningTokens: sReason,
          ...(costUsd !== undefined ? { costUsd } : {}),
          sample: s,
        };
      });

      // Reconcile slice token totals with canonical `rec.usage` when present so breakdowns sum exactly.
      if (rec.usage && builtSlices.length === 1) {
        const only = builtSlices[0];
        only.inputTokens = usageIn;
        only.outputTokens = usageOut;
        only.totalTokens = usageTotal;
        only.cachedInputTokens = usageCached;
        only.cacheWriteTokens = usageWrite;
        only.reasoningTokens = usageReason;
      } else if (rec.usage && builtSlices.length > 1) {
        const last = builtSlices[builtSlices.length - 1];
        if (usageIn > sumIn) last.inputTokens += usageIn - sumIn;
        if (usageOut > sumOut) last.outputTokens += usageOut - sumOut;
        if (usageTotal > sumTotal) last.totalTokens += usageTotal - sumTotal;
        if (usageCached > sumCached) last.cachedInputTokens += usageCached - sumCached;
        if (usageWrite > sumWrite) last.cacheWriteTokens += usageWrite - sumWrite;
        if (usageReason > sumReason) last.reasoningTokens += usageReason - sumReason;
      }

      for (const sl of builtSlices) {
        slices.push(sl);
      }
    } else if (rec.usage) {
      const ident = resolveModelBucketIdentity(
        rec.telemetry?.model ?? fallbackModel,
        rec.telemetry?.provider ?? fallbackProvider,
      );
      const costUsd =
        ident.modelId !== UNRECORDED_MODEL_ID
          ? estimateApiEquivalentUsd(rec.usage, ident.model, ident.provider)
          : undefined;
      slices.push({
        roomId: rec.roomId,
        roomTitle: rec.roomTitle,
        workspacePath: rec.workspacePath,
        archived: rec.archived,
        agent: rec.agent,
        timestampMs: rec.startedAt,
        turnKey: rec.id,
        stepCount: effectiveSteps,
        modelId: ident.modelId,
        model: ident.model,
        provider: ident.provider,
        inputTokens: usageIn,
        outputTokens: usageOut,
        totalTokens: usageTotal,
        cachedInputTokens: usageCached,
        cacheWriteTokens: usageWrite,
        reasoningTokens: usageReason,
        ...(costUsd !== undefined ? { costUsd } : {}),
      });
    } else if (effectiveSteps > 0) {
      roomCounter.stepCount += effectiveSteps;
    }
  }

  // 1. @personal tasks
  for (const rec of rawRecords) {
    if (rec.agent !== 'personal') continue;
    if (!matchesWorkspace(rec.workspacePath) || !matchesSince(rec.startedAt)) continue;
    processStandardTask(rec);
  }

  // 2. @codex tasks (allocate rollout stepCount cleanly across tasks of each sid)
  const allocatedCodexStepsByTask = new Map<string, number>();
  for (const [sid, sidTasks] of codexTasksBySid.entries()) {
    const rollout = codexRolloutBySid.get(sid);
    if (!rollout || rollout.stepCount <= 0 || sidTasks.length === 0) continue;
    const baseShare = Math.floor(rollout.stepCount / sidTasks.length);
    let rem = rollout.stepCount - baseShare * sidTasks.length;
    for (let i = 0; i < sidTasks.length; i++) {
      const add = rem > 0 ? 1 : 0;
      if (rem > 0) rem -= 1;
      allocatedCodexStepsByTask.set(sidTasks[i].id, baseShare + add);
    }
  }

  for (const rec of rawRecords) {
    if (rec.agent !== 'codex') continue;
    if (!matchesWorkspace(rec.workspacePath) || !matchesSince(rec.startedAt)) continue;
    const sid = rec.externalSessionId?.trim();
    const rollout = sid ? codexRolloutBySid.get(sid) : undefined;
    const fallbackModel = rollout?.model ?? latestCodexModelByRoom.get(rec.roomId);
    const stepOverride = allocatedCodexStepsByTask.get(rec.id) ?? 0;
    processStandardTask(rec, {
      fallbackModel,
      fallbackProvider: 'openai',
      stepCountOverride: stepOverride,
      telemetrySource: stepOverride > 0 ? 'codex_rollout' : 'task_telemetry',
    });
  }

  // 3. @agy tasks: split into uncovered tasks and DB-backed external sessions
  for (const rec of rawRecords) {
    if (rec.agent !== 'agy') continue;
    const sid = rec.externalSessionId?.trim();
    if (sid && agyDbBySid.has(sid)) continue;
    if (!matchesWorkspace(rec.workspacePath) || !matchesSince(rec.startedAt)) continue;
    processStandardTask(rec, { fallbackProvider: 'google' });
  }

  for (const [sid, allSidTasks] of agyTasksBySid.entries()) {
    const db = agyDbBySid.get(sid);
    if (!db) continue;

    const windows = buildSidTaskWindows(allSidTasks, nowMs);
    const primaryTask = allSidTasks[allSidTasks.length - 1];
    const singleRoomWorkspace = allSidTasks.every(
      (t) => t.roomId === primaryTask.roomId && t.workspacePath === primaryTask.workspacePath,
    );

    // Check whether the entire session falls cleanly inside the active filters (fast, exact path).
    const allTasksMatchWs = allSidTasks.every((t) => matchesWorkspace(t.workspacePath));
    const allTasksMatchSince =
      sinceMs === undefined
      || (allSidTasks.every((t) => t.startedAt >= sinceMs)
        && db.samples.every((s) => s.timestampMs === undefined || s.timestampMs >= sinceMs));

    if (singleRoomWorkspace && allTasksMatchWs && allTasksMatchSince) {
      if (!matchesWorkspace(primaryTask.workspacePath)) continue;
      const sidTurns = db.turnCount > 0 ? db.turnCount : allSidTasks.length;
      const acc = agentAcc.agy;
      acc.turnCount += sidTurns;
      acc.stepCount += db.stepCount;
      acc.measuredTaskCount += sidTurns;
      acc.modelTimeMs += db.modelTimeMs;
      acc.toolTimeMs += db.toolTimeMs;
      if (db.latestModel) acc.latestModel = db.latestModel;
      acc.sources.add('agy_db');

      const roomCounter = ensureRoomCounter(primaryTask);
      roomCounter.taskCount += sidTurns;
      roomCounter.agents.add('agy');
      for (const t of allSidTasks) {
        roomCounter.lastActiveAt = Math.max(
          roomCounter.lastActiveAt,
          t.finishedAt ?? t.startedAt,
        );
      }

      // Distribute turn counts across local days based on task start timestamps.
      if (allSidTasks.length > 0) {
        for (const t of allSidTasks) {
          addDailyTaskCount(t.startedAt, 1);
        }
        if (sidTurns > allSidTasks.length) {
          addDailyTaskCount(primaryTask.startedAt, sidTurns - allSidTasks.length);
        }
      }

      if (db.totalTokens > 0 && db.samples.length > 0) {
        acc.recordedTaskCount += sidTurns;
        acc.inputTokens += db.inputTokens;
        acc.outputTokens += db.outputTokens;
        acc.totalTokens += db.totalTokens;
        acc.cachedInputTokens += db.cachedInputTokens;
        acc.reasoningTokens += db.reasoningTokens;
        roomCounter.recordedTaskCount += sidTurns;

        const extraSteps = Math.max(0, db.stepCount - db.samples.length);
        for (let i = 0; i < db.samples.length; i++) {
          const sample = db.samples[i];
          const matchedTask = matchTaskForSampleTimestamp(windows, sample.timestampMs);
          const s = { ...sample, turnKey: matchedTask.id };
          acc.samples.push(s);
          const sIn =
            Math.max(0, s.uncachedInputTokens)
            + Math.max(0, s.cacheReadTokens)
            + Math.max(0, s.cacheWriteTokens);
          const sOut = Math.max(0, s.outputTokens);
          const ident = resolveModelBucketIdentity(
            s.model ?? db.latestModel,
            s.provider ?? 'google',
          );
          const costUsd = estimateSampleCostUsd({
            ...s,
            model: s.model ?? db.latestModel,
            provider: s.provider ?? 'google',
          });
          slices.push({
            roomId: primaryTask.roomId,
            roomTitle: primaryTask.roomTitle,
            workspacePath: primaryTask.workspacePath,
            archived: primaryTask.archived,
            agent: 'agy',
            timestampMs: s.timestampMs ?? matchedTask.startedAt,
            turnKey: s.turnKey,
            stepCount: i === db.samples.length - 1 ? 1 + extraSteps : 1,
            modelId: ident.modelId,
            model: ident.model,
            provider: ident.provider,
            inputTokens: sIn,
            outputTokens: sOut,
            totalTokens: sIn + sOut,
            cachedInputTokens: Math.max(0, s.cacheReadTokens),
            cacheWriteTokens: Math.max(0, s.cacheWriteTokens),
            reasoningTokens: Math.max(0, s.thinkingTokens ?? 0),
            ...(costUsd !== undefined ? { costUsd } : {}),
            sample: s,
          });
        }
      } else {
        // Fallback for older Agy DBs with steps but 0 generation token records
        acc.samples.push(...db.samples);
        if (db.stepCount > 0 && allSidTasks.every((t) => !t.usage)) {
          roomCounter.stepCount += db.stepCount;
        }
        for (const t of allSidTasks) {
          if (!t.usage) continue;
          acc.recordedTaskCount += 1;
          acc.inputTokens += t.usage.inputTokens;
          acc.outputTokens += t.usage.outputTokens;
          acc.totalTokens += t.usage.totalTokens;
          acc.cachedInputTokens += t.usage.cachedInputTokens ?? 0;
          acc.cacheWriteTokens += t.usage.cacheWriteTokens ?? 0;
          acc.reasoningTokens += t.usage.reasoningTokens ?? 0;
          roomCounter.recordedTaskCount += 1;

          const ident = resolveModelBucketIdentity(db.latestModel, 'google');
          const costUsd =
            ident.modelId !== UNRECORDED_MODEL_ID
              ? estimateApiEquivalentUsd(t.usage, ident.model, 'google')
              : undefined;
          slices.push({
            roomId: t.roomId,
            roomTitle: t.roomTitle,
            workspacePath: t.workspacePath,
            archived: t.archived,
            agent: 'agy',
            timestampMs: t.startedAt,
            turnKey: t.id,
            stepCount: 0,
            modelId: ident.modelId,
            model: ident.model,
            provider: ident.provider,
            inputTokens: t.usage.inputTokens,
            outputTokens: t.usage.outputTokens,
            totalTokens: t.usage.totalTokens,
            cachedInputTokens: t.usage.cachedInputTokens ?? 0,
            cacheWriteTokens: t.usage.cacheWriteTokens ?? 0,
            reasoningTokens: t.usage.reasoningTokens ?? 0,
            ...(costUsd !== undefined ? { costUsd } : {}),
          });
        }
      }
      continue;
    }

    // Filtered or multi-room session path: attribute each task & sample individually by timestamp window.
    const matchingTasks = allSidTasks.filter(
      (t) => matchesWorkspace(t.workspacePath) && matchesSince(t.startedAt),
    );
    const acc = agentAcc.agy;
    for (const t of matchingTasks) {
      acc.turnCount += 1;
      acc.measuredTaskCount += 1;
      const rc = ensureRoomCounter(t);
      rc.taskCount += 1;
      rc.agents.add('agy');
      rc.lastActiveAt = Math.max(rc.lastActiveAt, t.finishedAt ?? t.startedAt);
      addDailyTaskCount(t.startedAt, 1);
    }

    if (db.totalTokens > 0 && db.samples.length > 0) {
      const recordedRooms = new Set<string>();
      for (const sample of db.samples) {
        const ownerTask = matchTaskForSampleTimestamp(windows, sample.timestampMs);
        const s = { ...sample, turnKey: ownerTask.id };
        const effTs = s.timestampMs ?? ownerTask.startedAt;
        if (!matchesWorkspace(ownerTask.workspacePath) || !matchesSince(effTs)) {
          continue;
        }
        const rc = ensureRoomCounter(ownerTask);
        rc.agents.add('agy');
        rc.lastActiveAt = Math.max(rc.lastActiveAt, effTs);
        recordedRooms.add(ownerTask.id);

        const sIn =
          Math.max(0, s.uncachedInputTokens)
          + Math.max(0, s.cacheReadTokens)
          + Math.max(0, s.cacheWriteTokens);
        const sOut = Math.max(0, s.outputTokens);
        acc.stepCount += 1;
        acc.modelTimeMs += s.durationMs ?? 0;
        acc.inputTokens += sIn;
        acc.outputTokens += sOut;
        acc.totalTokens += sIn + sOut;
        acc.cachedInputTokens += Math.max(0, s.cacheReadTokens);
        acc.cacheWriteTokens += Math.max(0, s.cacheWriteTokens);
        acc.reasoningTokens += Math.max(0, s.thinkingTokens ?? 0);
        if (s.model) acc.latestModel = s.model;
        acc.sources.add('agy_db');
        acc.samples.push(s);

        const ident = resolveModelBucketIdentity(
          s.model ?? db.latestModel,
          s.provider ?? 'google',
        );
        const costUsd = estimateSampleCostUsd({
          ...s,
          model: s.model ?? db.latestModel,
          provider: s.provider ?? 'google',
        });
        slices.push({
          roomId: ownerTask.roomId,
          roomTitle: ownerTask.roomTitle,
          workspacePath: ownerTask.workspacePath,
          archived: ownerTask.archived,
          agent: 'agy',
          timestampMs: effTs,
          turnKey: s.turnKey,
          stepCount: 1,
          modelId: ident.modelId,
          model: ident.model,
          provider: ident.provider,
          inputTokens: sIn,
          outputTokens: sOut,
          totalTokens: sIn + sOut,
          cachedInputTokens: Math.max(0, s.cacheReadTokens),
          cacheWriteTokens: Math.max(0, s.cacheWriteTokens),
          reasoningTokens: Math.max(0, s.thinkingTokens ?? 0),
          ...(costUsd !== undefined ? { costUsd } : {}),
          sample: s,
        });
      }
      if (matchingTasks.length > 0 && recordedRooms.size > 0) {
        acc.recordedTaskCount += matchingTasks.length;
        for (const t of matchingTasks) {
          ensureRoomCounter(t).recordedTaskCount += 1;
        }
      } else if (matchingTasks.length === 0 && recordedRooms.size > 0) {
        // Samples occurred today inside a task that started before `sinceMs`
        acc.turnCount += recordedRooms.size;
        acc.measuredTaskCount += recordedRooms.size;
        acc.recordedTaskCount += recordedRooms.size;
      }
      if (allSidTasks.length > 0 && matchingTasks.length > 0) {
        acc.toolTimeMs += Math.round((db.toolTimeMs * matchingTasks.length) / allSidTasks.length);
      }
    } else {
      for (const t of matchingTasks) {
        if (!t.usage) continue;
        acc.recordedTaskCount += 1;
        acc.inputTokens += t.usage.inputTokens;
        acc.outputTokens += t.usage.outputTokens;
        acc.totalTokens += t.usage.totalTokens;
        acc.cachedInputTokens += t.usage.cachedInputTokens ?? 0;
        acc.cacheWriteTokens += t.usage.cacheWriteTokens ?? 0;
        acc.reasoningTokens += t.usage.reasoningTokens ?? 0;
        ensureRoomCounter(t).recordedTaskCount += 1;

        const ident = resolveModelBucketIdentity(db.latestModel, 'google');
        const costUsd =
          ident.modelId !== UNRECORDED_MODEL_ID
            ? estimateApiEquivalentUsd(t.usage, ident.model, 'google')
            : undefined;
        slices.push({
          roomId: t.roomId,
          roomTitle: t.roomTitle,
          workspacePath: t.workspacePath,
          archived: t.archived,
          agent: 'agy',
          timestampMs: t.startedAt,
          turnKey: t.id,
          stepCount: 0,
          modelId: ident.modelId,
          model: ident.model,
          provider: ident.provider,
          inputTokens: t.usage.inputTokens,
          outputTokens: t.usage.outputTokens,
          totalTokens: t.usage.totalTokens,
          cachedInputTokens: t.usage.cachedInputTokens ?? 0,
          cacheWriteTokens: t.usage.cacheWriteTokens ?? 0,
          reasoningTokens: t.usage.reasoningTokens ?? 0,
          ...(costUsd !== undefined ? { costUsd } : {}),
        });
      }
    }
  }

  // Build `byAgent`
  const byAgent: AgentTokenStats[] = ALL_AGENTS.map((agent) => {
    const acc = agentAcc[agent];
    const sortedSamples = [...acc.samples].sort(
      (a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0),
    );
    const source: 'agy_db' | 'codex_rollout' | 'task_telemetry' | 'mixed' =
      acc.sources.size === 1
        ? Array.from(acc.sources)[0]
        : acc.sources.size > 1
          ? 'mixed'
          : 'task_telemetry';
    const perf = summarizePerformanceFromSamples({
      samples: sortedSamples,
      turnCount: acc.turnCount,
      stepCount: acc.stepCount,
      measuredTaskCount: acc.measuredTaskCount,
      modelTimeMs: acc.modelTimeMs,
      toolTimeMs: acc.toolTimeMs,
      legacyInputTokens: acc.legacyInputTokens,
      legacyCachedInputTokens: acc.legacyCachedInputTokens,
      legacyCacheWriteTokens: acc.legacyCacheWriteTokens,
      hasLegacyCache: acc.hasLegacyCache,
      latestModel: acc.latestModel,
      telemetrySource: source,
    });
    return {
      agent,
      taskCount: acc.turnCount,
      recordedTaskCount: acc.recordedTaskCount,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      totalTokens: acc.totalTokens,
      cachedInputTokens: acc.cachedInputTokens,
      cacheWriteTokens: acc.cacheWriteTokens,
      reasoningTokens: acc.reasoningTokens,
      performance: perf,
    };
  });

  // Build `totals.performance` across all combined samples
  const allSamples = [
    ...agentAcc.personal.samples,
    ...agentAcc.codex.samples,
    ...agentAcc.agy.samples,
  ].sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0));

  const combinedSources = new Set<'agy_db' | 'codex_rollout' | 'task_telemetry' | 'mixed'>();
  for (const agent of ALL_AGENTS) {
    for (const src of agentAcc[agent].sources) {
      combinedSources.add(src);
    }
  }
  const totalSource: 'agy_db' | 'codex_rollout' | 'task_telemetry' | 'mixed' =
    combinedSources.size === 1
      ? Array.from(combinedSources)[0]
      : combinedSources.size > 1
        ? 'mixed'
        : 'task_telemetry';
  const latestSampleModel = [...allSamples].reverse().find((s) => s.model)?.model;

  const totalsPerformance = summarizePerformanceFromSamples({
    samples: allSamples,
    turnCount:
      agentAcc.personal.turnCount + agentAcc.codex.turnCount + agentAcc.agy.turnCount,
    stepCount:
      agentAcc.personal.stepCount + agentAcc.codex.stepCount + agentAcc.agy.stepCount,
    measuredTaskCount:
      agentAcc.personal.measuredTaskCount
      + agentAcc.codex.measuredTaskCount
      + agentAcc.agy.measuredTaskCount,
    modelTimeMs:
      agentAcc.personal.modelTimeMs + agentAcc.codex.modelTimeMs + agentAcc.agy.modelTimeMs,
    toolTimeMs:
      agentAcc.personal.toolTimeMs + agentAcc.codex.toolTimeMs + agentAcc.agy.toolTimeMs,
    legacyInputTokens:
      agentAcc.personal.legacyInputTokens
      + agentAcc.codex.legacyInputTokens
      + agentAcc.agy.legacyInputTokens,
    legacyCachedInputTokens:
      agentAcc.personal.legacyCachedInputTokens
      + agentAcc.codex.legacyCachedInputTokens
      + agentAcc.agy.legacyCachedInputTokens,
    legacyCacheWriteTokens:
      agentAcc.personal.legacyCacheWriteTokens
      + agentAcc.codex.legacyCacheWriteTokens
      + agentAcc.agy.legacyCacheWriteTokens,
    hasLegacyCache:
      agentAcc.personal.hasLegacyCache
      || agentAcc.codex.hasLegacyCache
      || agentAcc.agy.hasLegacyCache,
    latestModel:
      latestSampleModel
      ?? agentAcc.agy.latestModel
      ?? agentAcc.codex.latestModel
      ?? agentAcc.personal.latestModel,
    telemetrySource: totalSource,
  });

  // Aggregate slices by room and workspace, model, and day.
  interface ModelAcc {
    modelId: string;
    model: string;
    provider?: string;
    agents: Set<AgentKind>;
    turnKeys: Set<string>;
    stepCount: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    reasoningTokens: number;
    samples: PerformanceRequestSample[];
    legacyCostUsd: number;
    pricedLegacyCount: number;
  }

  const modelMap = new Map<string, ModelAcc>();

  interface DailyAcc {
    date: string;
    stepCount: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cachedInputTokens: number;
    reasoningTokens: number;
    costUsd: number;
    pricedSlices: number;
    byAgentTokens: Record<AgentKind, number>;
  }

  const dailyMap = new Map<string, DailyAcc>();

  function ensureDaily(dateKey: string): DailyAcc {
    let d = dailyMap.get(dateKey);
    if (!d) {
      d = {
        date: dateKey,
        stepCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        costUsd: 0,
        pricedSlices: 0,
        byAgentTokens: { personal: 0, codex: 0, agy: 0 },
      };
      dailyMap.set(dateKey, d);
    }
    return d;
  }

  for (const [dateKey] of dailyTaskCounts) {
    ensureDaily(dateKey);
  }

  for (const sl of slices) {
    // 1. Room rollup
    const rc = ensureRoomCounter({
      roomId: sl.roomId,
      roomTitle: sl.roomTitle,
      workspacePath: sl.workspacePath,
      archived: sl.archived,
    });
    rc.agents.add(sl.agent);
    rc.stepCount += sl.stepCount;
    rc.inputTokens += sl.inputTokens;
    rc.outputTokens += sl.outputTokens;
    rc.totalTokens += sl.totalTokens;
    rc.cachedInputTokens += sl.cachedInputTokens;
    rc.cacheWriteTokens += sl.cacheWriteTokens;
    rc.reasoningTokens += sl.reasoningTokens;
    rc.lastActiveAt = Math.max(rc.lastActiveAt, sl.timestampMs);
    if (sl.costUsd !== undefined) {
      rc.costUsd += sl.costUsd;
      rc.pricedSlices += 1;
    }

    // 2. Model rollup
    let m = modelMap.get(sl.modelId);
    if (!m) {
      m = {
        modelId: sl.modelId,
        model: sl.model,
        provider: sl.provider,
        agents: new Set(),
        turnKeys: new Set(),
        stepCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        samples: [],
        legacyCostUsd: 0,
        pricedLegacyCount: 0,
      };
      modelMap.set(sl.modelId, m);
    } else if (sl.model.length > m.model.length && m.modelId !== UNRECORDED_MODEL_ID) {
      // Prefer richer display label (e.g. "Gemini 4 Carbon (High)" over lowercase slug)
      m.model = sl.model;
    }
    if (!m.provider && sl.provider) m.provider = sl.provider;
    m.agents.add(sl.agent);
    m.turnKeys.add(sl.turnKey);
    m.stepCount += sl.stepCount;
    m.inputTokens += sl.inputTokens;
    m.outputTokens += sl.outputTokens;
    m.totalTokens += sl.totalTokens;
    m.cachedInputTokens += sl.cachedInputTokens;
    m.cacheWriteTokens += sl.cacheWriteTokens;
    m.reasoningTokens += sl.reasoningTokens;
    if (sl.sample) {
      m.samples.push(sl.sample);
    } else if (sl.costUsd !== undefined) {
      m.legacyCostUsd += sl.costUsd;
      m.pricedLegacyCount += 1;
    }

    // 3. Daily rollup
    const dateKey = formatLocalDateKey(sl.timestampMs, tzOffsetMinutes);
    const day = ensureDaily(dateKey);
    day.stepCount += sl.stepCount;
    day.inputTokens += sl.inputTokens;
    day.outputTokens += sl.outputTokens;
    day.totalTokens += sl.totalTokens;
    day.cachedInputTokens += sl.cachedInputTokens;
    day.reasoningTokens += sl.reasoningTokens;
    day.byAgentTokens[sl.agent] += sl.totalTokens;
    if (sl.costUsd !== undefined) {
      day.costUsd += sl.costUsd;
      day.pricedSlices += 1;
    }
  }

  const byModel: ModelTokenStats[] = Array.from(modelMap.values())
    .map((m): ModelTokenStats => {
      const sortedModelSamples = [...m.samples].sort(
        (a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0),
      );
      const perf =
        sortedModelSamples.length > 0
          ? summarizePerformanceFromSamples({
              samples: sortedModelSamples,
              turnCount: m.turnKeys.size,
              stepCount: m.stepCount,
              measuredTaskCount: m.turnKeys.size,
              modelTimeMs: 0,
              toolTimeMs: 0,
              latestModel: m.modelId !== UNRECORDED_MODEL_ID ? m.model : undefined,
            })
          : undefined;
      const cacheHitPercent =
        m.inputTokens > 0 && (m.cachedInputTokens > 0 || sortedModelSamples.length > 0)
          ? Math.min(100, Number(((m.cachedInputTokens / m.inputTokens) * 100).toFixed(1)))
          : undefined;
      const sampleCost = perf?.apiEquivalentUsd ?? 0;
      const hasCost = (perf?.pricedTaskCount ?? 0) > 0 || m.pricedLegacyCount > 0;
      const totalModelCost = sampleCost + m.legacyCostUsd;
      const agents = ALL_AGENTS.filter((a) => m.agents.has(a));
      return {
        modelId: m.modelId,
        model: m.model,
        ...(m.provider ? { provider: m.provider } : {}),
        agents,
        turnCount: m.turnKeys.size,
        stepCount: m.stepCount,
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        totalTokens: m.totalTokens,
        cachedInputTokens: m.cachedInputTokens,
        cacheWriteTokens: m.cacheWriteTokens,
        reasoningTokens: m.reasoningTokens,
        ...(cacheHitPercent !== undefined ? { cacheHitPercent } : {}),
        ...(perf?.averageSpeedTokPerSec !== undefined
          ? { averageSpeedTokPerSec: perf.averageSpeedTokPerSec }
          : {}),
        ...(perf?.peakRequestSpeedTokPerSec !== undefined
          ? { peakSpeedTokPerSec: perf.peakRequestSpeedTokPerSec }
          : {}),
        ...(perf?.averageFirstTokenMs !== undefined
          ? { averageFirstTokenMs: perf.averageFirstTokenMs }
          : {}),
        ...(hasCost ? { apiEquivalentUsd: totalModelCost } : {}),
        ...(perf?.cacheSavingsUsd !== undefined && perf.cacheSavingsUsd > 0
          ? { cacheSavingsUsd: perf.cacheSavingsUsd }
          : {}),
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.stepCount - a.stepCount);

  // A room can contribute to several workspaces, but appears only once in the leaderboard.
  type WsAcc = UsageCounter & { roomCount: number };

  function addUsage(target: UsageCounter, rc: RoomTurnCounter): void {
    target.taskCount += rc.taskCount;
    target.stepCount += rc.stepCount;
    target.inputTokens += rc.inputTokens;
    target.outputTokens += rc.outputTokens;
    target.totalTokens += rc.totalTokens;
    target.cachedInputTokens += rc.cachedInputTokens;
    target.cacheWriteTokens += rc.cacheWriteTokens;
    target.reasoningTokens += rc.reasoningTokens;
    target.lastActiveAt = Math.max(target.lastActiveAt, rc.lastActiveAt);
    target.costUsd += rc.costUsd;
    target.pricedSlices += rc.pricedSlices;
    target.recordedTaskCount += rc.recordedTaskCount;
  }

  const wsMap = new Map<string, WsAcc>();
  const roomCounters = new Map<string, RoomTurnCounter>();
  for (const rc of roomWorkspaceCounters.values()) {
    const room = roomCounters.get(rc.roomId);
    if (!room) {
      roomCounters.set(rc.roomId, { ...rc, agents: new Set(rc.agents) });
    } else {
      if (rc.lastActiveAt > room.lastActiveAt) room.workspacePath = rc.workspacePath;
      for (const agent of rc.agents) room.agents.add(agent);
      addUsage(room, rc);
    }

    let ws = wsMap.get(rc.workspacePath);
    if (!ws) {
      ws = {
        workspacePath: rc.workspacePath,
        roomCount: 0,
        taskCount: 0,
        stepCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 0,
        pricedSlices: 0,
        recordedTaskCount: 0,
        lastActiveAt: 0,
      };
      wsMap.set(rc.workspacePath, ws);
    }
    ws.roomCount += 1;
    addUsage(ws, rc);
  }

  let activeRoomCount = 0;
  let archivedRoomCount = 0;
  const allRoomItems: RoomTokenLeaderboardItem[] = [];
  for (const rc of roomCounters.values()) {
    if (rc.archived) archivedRoomCount += 1;
    else activeRoomCount += 1;

    const cacheHitPercent =
      rc.inputTokens > 0 && rc.cachedInputTokens > 0
        ? Math.min(100, Number(((rc.cachedInputTokens / rc.inputTokens) * 100).toFixed(1)))
        : undefined;
    allRoomItems.push({
      roomId: rc.roomId,
      title: rc.title,
      workspacePath: rc.workspacePath,
      archived: rc.archived,
      agents: ALL_AGENTS.filter((a) => rc.agents.has(a)),
      taskCount: rc.taskCount,
      stepCount: rc.stepCount,
      inputTokens: rc.inputTokens,
      outputTokens: rc.outputTokens,
      totalTokens: rc.totalTokens,
      cachedInputTokens: rc.cachedInputTokens,
      reasoningTokens: rc.reasoningTokens,
      ...(cacheHitPercent !== undefined ? { cacheHitPercent } : {}),
      ...(rc.pricedSlices > 0 ? { apiEquivalentUsd: rc.costUsd } : {}),
      lastActiveAt: rc.lastActiveAt,
    });
  }

  const byWorkspace: WorkspaceTokenStats[] = Array.from(wsMap.values())
    .map((ws): WorkspaceTokenStats => {
      const cacheHitPercent =
        ws.inputTokens > 0 && ws.cachedInputTokens > 0
          ? Math.min(100, Number(((ws.cachedInputTokens / ws.inputTokens) * 100).toFixed(1)))
          : undefined;
      return {
        workspacePath: ws.workspacePath,
        roomCount: ws.roomCount,
        taskCount: ws.taskCount,
        stepCount: ws.stepCount,
        inputTokens: ws.inputTokens,
        outputTokens: ws.outputTokens,
        totalTokens: ws.totalTokens,
        cachedInputTokens: ws.cachedInputTokens,
        cacheWriteTokens: ws.cacheWriteTokens,
        reasoningTokens: ws.reasoningTokens,
        ...(cacheHitPercent !== undefined ? { cacheHitPercent } : {}),
        ...(ws.pricedSlices > 0 ? { apiEquivalentUsd: ws.costUsd } : {}),
        lastActiveAt: ws.lastActiveAt,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.lastActiveAt - a.lastActiveAt);

  const topRooms = allRoomItems
    .sort((a, b) => b.totalTokens - a.totalTokens || b.lastActiveAt - a.lastActiveAt)
    .slice(0, TOP_ROOMS_LIMIT);

  const daily: DailyTokenStatsPoint[] = Array.from(dailyMap.values())
    .map((d): DailyTokenStatsPoint => ({
      date: d.date,
      taskCount: dailyTaskCounts.get(d.date) ?? 0,
      stepCount: d.stepCount,
      inputTokens: d.inputTokens,
      outputTokens: d.outputTokens,
      totalTokens: d.totalTokens,
      cachedInputTokens: d.cachedInputTokens,
      reasoningTokens: d.reasoningTokens,
      ...(d.pricedSlices > 0 ? { apiEquivalentUsd: d.costUsd } : {}),
      byAgentTokens: d.byAgentTokens,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const nonEmptyWorkspaceCount = Array.from(wsMap.keys()).filter((k) => k !== '').length;

  return {
    generatedAt: nowMs,
    ...(sinceMs !== undefined ? { sinceMs } : {}),
    ...(workspaceFilter !== undefined ? { workspaceFilter } : {}),
    availableWorkspaces,
    hasAnyGlobalActivity,
    totals: {
      roomCount: roomCounters.size,
      activeRoomCount,
      archivedRoomCount,
      workspaceCount: nonEmptyWorkspaceCount,
      taskCount: byAgent.reduce((sum, entry) => sum + entry.taskCount, 0),
      recordedTaskCount: byAgent.reduce((sum, entry) => sum + entry.recordedTaskCount, 0),
      inputTokens: byAgent.reduce((sum, entry) => sum + entry.inputTokens, 0),
      outputTokens: byAgent.reduce((sum, entry) => sum + entry.outputTokens, 0),
      totalTokens: byAgent.reduce((sum, entry) => sum + entry.totalTokens, 0),
      cachedInputTokens: byAgent.reduce((sum, entry) => sum + entry.cachedInputTokens, 0),
      cacheWriteTokens: byAgent.reduce((sum, entry) => sum + entry.cacheWriteTokens, 0),
      reasoningTokens: byAgent.reduce((sum, entry) => sum + entry.reasoningTokens, 0),
      performance: totalsPerformance,
    },
    byAgent,
    byModel,
    byWorkspace,
    topRooms,
    daily,
  };
}
