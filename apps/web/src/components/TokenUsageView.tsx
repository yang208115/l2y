import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  AgentKind,
  DailyTokenStatsPoint,
  GlobalTokenStats,
} from '@l2y/shared';
import {
  ArrowLeft,
  ArrowUpRight,
  BarChart3,
  FilterX,
  Folder,
  MessageSquare,
  PanelLeftOpen,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { getGlobalStats } from '../api/client.js';
import {
  formatDurationCompact,
  formatExactNumber,
  formatLatencyMs,
  formatPercentOneDecimal,
  formatRelativeTime,
  formatSpeedTokPerSec,
  formatTokenCount,
  formatUsdCost,
  workspaceDisplayLabels,
} from '../format.js';
import { AGENT_LABELS } from './session-settings/helpers.js';
import {
  buildTimelineDays,
  computeNiceAxisMax,
  formatShortDateLabel,
  INDEPENDENT_SENTINEL,
  MAX_TIMELINE_BARS,
  resolveTimeRangeSinceMs,
  TIME_RANGE_OPTIONS,
  type UsageTimeRange,
} from './settings/globalUsageHelpers.js';

type RoomSortMode = 'tokens' | 'recent';

const AGENT_FILL_CLASSES: Record<AgentKind, string> = {
  personal: 'bg-brand',
  codex: 'bg-[var(--codex)]',
  agy: 'bg-[var(--agy)]',
};

const AGENT_DOT_CLASSES: Record<AgentKind, string> = {
  personal: 'bg-brand',
  codex: 'bg-[var(--codex)]',
  agy: 'bg-[var(--agy)]',
};

interface TokenUsageViewProps {
  collapsed: boolean;
  onExpandSidebar: () => void;
  onBackToChat: () => void;
  onOpenRoom: (roomId: string) => void;
}

export function TokenUsageView({
  collapsed,
  onExpandSidebar,
  onBackToChat,
  onOpenRoom,
}: TokenUsageViewProps) {
  const baseId = useId();
  const wsSelectId = `${baseId}-ws-filter`;
  const roomSearchId = `${baseId}-room-search`;
  const modelCaptionId = `${baseId}-models-caption`;
  const wsCaptionId = `${baseId}-workspaces-caption`;
  const roomCaptionId = `${baseId}-rooms-caption`;

  const [timeRange, setTimeRange] = useState<UsageTimeRange>('all');
  const [workspaceFilter, setWorkspaceFilter] = useState<string>('');
  const [roomSort, setRoomSort] = useState<RoomSortMode>('tokens');
  const [roomQuery, setRoomQuery] = useState('');
  const [selectedDay, setSelectedDay] = useState<string | null>(null);

  const [stats, setStats] = useState<GlobalTokenStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const reqSeqRef = useRef(0);

  const fetchStats = useCallback(async () => {
    const reqId = ++reqSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const sinceMs = resolveTimeRangeSinceMs(timeRange);
      const next = await getGlobalStats({
        sinceMs,
        workspace: workspaceFilter || undefined,
      });
      if (reqId === reqSeqRef.current) {
        setStats(next);
      }
    } catch (err) {
      if (reqId === reqSeqRef.current) {
        setError(err instanceof Error ? err.message : '加载全局 Token 统计失败');
      }
    } finally {
      if (reqId === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [timeRange, workspaceFilter]);

  useEffect(() => {
    void fetchStats();
  }, [fetchStats]);

  const wsLabels = useMemo(() => {
    const paths = new Set<string>(stats?.availableWorkspaces ?? []);
    for (const ws of stats?.byWorkspace ?? []) {
      if (ws.workspacePath) paths.add(ws.workspacePath);
    }
    for (const r of stats?.topRooms ?? []) {
      if (r.workspacePath) paths.add(r.workspacePath);
    }
    return workspaceDisplayLabels(Array.from(paths));
  }, [stats]);

  const formatWsLabel = useCallback(
    (wsPath: string): string => {
      if (!wsPath) return '独立对话';
      return wsLabels.get(wsPath) ?? wsPath;
    },
    [wsLabels],
  );

  const timelineDays = useMemo(
    () => (stats ? buildTimelineDays(stats.daily, timeRange) : []),
    [stats, timeRange],
  );

  const rawMaxDayTokens = useMemo(
    () => timelineDays.reduce((max, d) => Math.max(max, d.totalTokens), 0),
    [timelineDays],
  );
  const axisMaxTokens = useMemo(() => computeNiceAxisMax(rawMaxDayTokens), [rawMaxDayTokens]);

  const inspectedDay: DailyTokenStatsPoint | undefined = useMemo(() => {
    if (timelineDays.length === 0) return undefined;
    if (selectedDay) {
      const found = timelineDays.find((d) => d.date === selectedDay);
      if (found) return found;
    }
    for (let i = timelineDays.length - 1; i >= 0; i--) {
      if (timelineDays[i].totalTokens > 0 || timelineDays[i].taskCount > 0) {
        return timelineDays[i];
      }
    }
    return timelineDays[timelineDays.length - 1];
  }, [timelineDays, selectedDay]);

  const sortedAgents = useMemo(() => {
    if (!stats) return [];
    return [...stats.byAgent].sort((a, b) => b.totalTokens - a.totalTokens);
  }, [stats]);

  const filteredRooms = useMemo(() => {
    if (!stats) return [];
    const q = roomQuery.trim().toLowerCase();
    const list = q
      ? stats.topRooms.filter(
          (r) =>
            r.title.toLowerCase().includes(q)
            || formatWsLabel(r.workspacePath).toLowerCase().includes(q)
            || r.workspacePath.toLowerCase().includes(q),
        )
      : [...stats.topRooms];
    if (roomSort === 'recent') {
      list.sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.totalTokens - a.totalTokens);
    } else {
      list.sort((a, b) => b.totalTokens - a.totalTokens || b.lastActiveAt - a.lastActiveAt);
    }
    return list;
  }, [stats, roomQuery, roomSort, formatWsLabel]);

  const maxRoomTokens = useMemo(
    () => (stats?.topRooms ?? []).reduce((m, r) => Math.max(m, r.totalTokens), 0),
    [stats],
  );
  const maxModelTokens = useMemo(
    () => (stats?.byModel ?? []).reduce((m, item) => Math.max(m, item.totalTokens), 0),
    [stats],
  );
  const maxWsTokens = useMemo(
    () => (stats?.byWorkspace ?? []).reduce((m, item) => Math.max(m, item.totalTokens), 0),
    [stats],
  );

  const hasFilters = timeRange !== 'all' || workspaceFilter !== '';
  const totals = stats?.totals;
  const perf = totals?.performance;
  const hasMeasuredPerf = Boolean(
    perf && (perf.measuredTaskCount > 0 || perf.modelTimeMs > 0 || perf.toolTimeMs > 0),
  );
  const cacheHitPct =
    perf?.cacheHitPercent !== undefined
      ? perf.cacheHitPercent
      : totals && totals.inputTokens > 0 && totals.cachedInputTokens > 0
        ? Number(((totals.cachedInputTokens / totals.inputTokens) * 100).toFixed(1))
        : undefined;

  const cachedReadTokens = totals?.cachedInputTokens ?? 0;
  const freshInputTokens = totals ? Math.max(0, totals.inputTokens - cachedReadTokens) : 0;
  const outputTokens = totals?.outputTokens ?? 0;
  const anatomySum = cachedReadTokens + freshInputTokens + outputTokens;

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas @container/usagepage">
      {/* Top Studio Header Bar (matches PluginConsoleView chrome) */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border bg-surface px-5 pt-[max(10px,env(safe-area-inset-top))] pb-2.5 max-md:px-3.5">
        <div className="flex min-w-0 items-center gap-2.5">
          {collapsed && (
            <button
              type="button"
              className="icon-btn"
              title="展开侧边栏"
              aria-label="展开侧边栏"
              onClick={onExpandSidebar}
            >
              <PanelLeftOpen size={17} />
            </button>
          )}
          <div className="flex items-center gap-2">
            <BarChart3 size={16} className="shrink-0 text-brand-ink" aria-hidden="true" />
            <h1 className="m-0 text-[14.5px] font-semibold tracking-[-0.01em] text-ink-primary">
              Token 用量统计
            </h1>
          </div>
          {totals && totals.roomCount > 0 && (
            <span className="hidden rounded-full bg-subtle px-2.5 py-0.5 text-[11.5px] font-medium tabular-nums text-ink-secondary sm:inline-flex">
              {totals.roomCount} 个会话
              {totals.workspaceCount > 0 ? ` / ${totals.workspaceCount} 个工作区` : ''}
              {totals.archivedRoomCount > 0 ? `（含 ${totals.archivedRoomCount} 已归档）` : ''}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 max-sm:w-full">
          <div
            role="group"
            aria-label="统计时间范围"
            className="inline-flex h-8 items-center rounded-[9px] border border-border bg-canvas p-[3px]"
          >
            {TIME_RANGE_OPTIONS.map((opt) => {
              const active = timeRange === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTimeRange(opt.id)}
                  className={cn(
                    'h-[24px] rounded-[6px] px-2.5 text-[12px] font-medium whitespace-nowrap text-ink-secondary max-sm:px-2',
                    active
                      ? 'bg-surface font-semibold text-ink-primary shadow-[0_1px_2px_rgba(0,0,0,0.06)]'
                      : 'hover:text-ink-primary',
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <div className="flex min-w-0 items-center max-sm:flex-1">
            <label htmlFor={wsSelectId} className="sr-only">
              按工作区筛选统计范围
            </label>
            <select
              id={wsSelectId}
              className="settings-inline-select h-8 w-auto min-w-[140px] max-w-[240px] rounded-[9px] text-[12px] max-[780px]:text-[16px] max-sm:w-full max-sm:max-w-none max-sm:min-w-0"
              value={workspaceFilter}
              onChange={(e) => setWorkspaceFilter(e.target.value)}
            >
              <option value="">全部工作区与独立对话</option>
              <option value={INDEPENDENT_SENTINEL}>仅独立对话</option>
              {(stats?.availableWorkspaces ?? []).map((wsPath) => (
                <option key={wsPath} value={wsPath}>
                  {formatWsLabel(wsPath)}
                </option>
              ))}
            </select>
          </div>

          {hasFilters && (
            <button
              type="button"
              className="btn-secondary h-8 px-2.5 py-0 text-[12px]"
              onClick={() => {
                setTimeRange('all');
                setWorkspaceFilter('');
              }}
            >
              <FilterX size={13} aria-hidden="true" />
              <span>重置</span>
            </button>
          )}

          <button
            type="button"
            className="btn-secondary h-8 px-2.5 py-0 text-[12px]"
            disabled={loading}
            onClick={() => void fetchStats()}
          >
            <RefreshCw size={13} className={loading ? 'spin' : undefined} aria-hidden="true" />
            <span>刷新</span>
          </button>

          <button
            type="button"
            className="btn-secondary h-8 px-2.5 py-0 text-[12px]"
            onClick={onBackToChat}
          >
            <ArrowLeft size={13} aria-hidden="true" />
            <span>返回对话</span>
          </button>
        </div>
      </header>

      {error && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-danger-soft px-5 py-2 text-[12.5px] text-danger"
        >
          <span>{error}</span>
          <button
            type="button"
            className="btn-secondary px-2.5 py-1 text-[11.5px]"
            onClick={() => void fetchStats()}
          >
            重新加载
          </button>
        </div>
      )}

      {/* Main Single-Scroll Full-Page Canvas */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="mx-auto flex w-full max-w-[1360px] flex-col gap-4 px-6 py-5 max-md:px-3.5 max-md:pt-4 max-md:pb-[max(20px,env(safe-area-inset-bottom))]">
          {!stats && loading ? (
            <div className="flex min-h-[320px] flex-col items-center justify-center gap-2 rounded-[14px] border border-border bg-surface p-8 text-center">
              <RefreshCw size={20} className="spin text-ink-muted" aria-hidden="true" />
              <p className="m-0 text-[13px] text-ink-muted">正在汇总全局 Token 与性能遥测数据...</p>
            </div>
          ) : stats && totals ? (
            totals.taskCount === 0 && totals.totalTokens === 0 ? (
              <div className="flex min-h-[320px] flex-col items-center justify-center gap-2.5 rounded-[14px] border border-border bg-surface px-6 py-12 text-center">
                <BarChart3 size={28} className="text-ink-muted" aria-hidden="true" />
                <h2 className="m-0 text-[15px] font-semibold text-ink-primary">
                  {stats.hasAnyGlobalActivity ? '当前筛选范围内暂无消耗记录' : '尚未产生 Token 消耗记录'}
                </h2>
                <p className="m-0 max-w-md text-[13px] leading-relaxed text-ink-muted">
                  {stats.hasAnyGlobalActivity
                    ? '其他时间段或工作区已有历史对话记录，重置筛选条件即可查看完整统计。'
                    : '在对话中调用 @personal、@codex 或 @agy 后，这里会自动汇总跨会话的 Token 消耗、缓存命中率、吐字速度与等效费用。'}
                </p>
                <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                  {stats.hasAnyGlobalActivity && hasFilters && (
                    <button
                      type="button"
                      className="btn-primary px-3.5 py-1.5 text-[12.5px]"
                      onClick={() => {
                        setTimeRange('all');
                        setWorkspaceFilter('');
                      }}
                    >
                      查看全部历史数据
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-secondary px-3.5 py-1.5 text-[12.5px]"
                    onClick={onBackToChat}
                  >
                    前往对话
                  </button>
                </div>
              </div>
            ) : (
              <>
                {/* Row 1: 3-Panel Studio Ledger Hero */}
                <section
                  aria-label="全局核心账本总览"
                  className="grid grid-cols-1 gap-4 lg:grid-cols-12"
                >
                  {/* Card 1: Total Token & Cache/Input/Output Anatomy */}
                  <div className="flex flex-col justify-between gap-4 rounded-[14px] border border-border bg-surface p-5 lg:col-span-5">
                    <div className="flex flex-col gap-1">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-[12.5px] font-medium text-ink-muted">
                          累计消耗总 Token
                        </span>
                        <span className="font-mono text-[11.5px] tabular-nums text-ink-muted">
                          {formatExactNumber(totals.totalTokens)}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-baseline gap-3">
                        <strong className="text-[34px] leading-[1.08] font-bold tracking-[-0.03em] tabular-nums text-ink-primary">
                          {formatTokenCount(totals.totalTokens)}
                        </strong>
                        {cacheHitPct !== undefined && (
                          <span className="rounded-full bg-good-soft px-2.5 py-0.5 text-[11.5px] font-semibold tabular-nums text-good">
                            缓存命中 {formatPercentOneDecimal(cacheHitPct)}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-col gap-2.5">
                      {anatomySum > 0 && (
                        <div
                          className="flex h-[8px] w-full gap-[2px] overflow-hidden rounded-full bg-subtle"
                          aria-hidden="true"
                        >
                          {cachedReadTokens > 0 && (
                            <span
                              className="h-full bg-good"
                              style={{ width: `${Math.max(1.5, (cachedReadTokens / anatomySum) * 100)}%` }}
                            />
                          )}
                          {freshInputTokens > 0 && (
                            <span
                              className="h-full bg-brand"
                              style={{ width: `${Math.max(1.5, (freshInputTokens / anatomySum) * 100)}%` }}
                            />
                          )}
                          {outputTokens > 0 && (
                            <span
                              className="h-full bg-[var(--codex)]"
                              style={{ width: `${Math.max(1.5, (outputTokens / anatomySum) * 100)}%` }}
                            />
                          )}
                        </div>
                      )}

                      <div className="grid grid-cols-3 gap-2 text-[11.5px] tabular-nums">
                        <div className="flex flex-col gap-0.5">
                          <span className="inline-flex items-center gap-1.5 text-ink-muted">
                            <span className="size-2 rounded-full bg-good" aria-hidden="true" />
                            <span>缓存读取</span>
                          </span>
                          <strong className="text-[13.5px] font-semibold text-ink-primary">
                            {formatTokenCount(cachedReadTokens)}
                          </strong>
                        </div>

                        <div className="flex flex-col gap-0.5">
                          <span className="inline-flex items-center gap-1.5 text-ink-muted">
                            <span className="size-2 rounded-full bg-brand" aria-hidden="true" />
                            <span>新输入</span>
                          </span>
                          <strong className="text-[13.5px] font-semibold text-ink-primary">
                            {formatTokenCount(freshInputTokens)}
                          </strong>
                        </div>

                        <div className="flex flex-col gap-0.5">
                          <span className="inline-flex items-center gap-1.5 text-ink-muted">
                            <span className="size-2 rounded-full bg-[var(--codex)]" aria-hidden="true" />
                            <span>输出{totals.reasoningTokens > 0 ? ' (含思考)' : ''}</span>
                          </span>
                          <strong className="text-[13.5px] font-semibold text-ink-primary">
                            {formatTokenCount(outputTokens)}
                          </strong>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Card 2: Equivalent API Cost & Cache Savings */}
                  <div className="flex flex-col justify-between gap-4 rounded-[14px] border border-border bg-surface p-5 lg:col-span-3">
                    <div className="flex flex-col gap-1">
                      <span className="text-[12.5px] font-medium text-ink-muted">
                        等效 API 费用估算
                      </span>
                      <strong className="text-[32px] leading-[1.1] font-bold tracking-[-0.025em] tabular-nums text-ink-primary">
                        {formatUsdCost(perf?.apiEquivalentUsd)}
                      </strong>
                    </div>

                    <div className="flex flex-col gap-1.5 rounded-[10px] border border-border bg-canvas px-3.5 py-2.5">
                      <div className="flex items-center justify-between gap-2 text-[12px]">
                        <span className="text-ink-secondary">缓存读取节省</span>
                        <strong className="font-semibold tabular-nums text-good">
                          {perf?.cacheSavingsUsd && perf.cacheSavingsUsd > 0
                            ? formatUsdCost(perf.cacheSavingsUsd)
                            : '$0.00'}
                        </strong>
                      </div>
                      <span className="text-[11px] tabular-nums text-ink-muted">
                        {perf && perf.pricedTaskCount > 0
                          ? `已按内置模型费率核算 ${perf.pricedTaskCount} 项`
                          : '当前任务未匹配内置模型单价'}
                      </span>
                    </div>
                  </div>

                  {/* Card 3: 2x2 Hairline Throughput & Timing Ledger */}
                  <div className="grid grid-cols-2 divide-x divide-y divide-border overflow-hidden rounded-[14px] border border-border bg-surface lg:col-span-4">
                    <div className="flex flex-col justify-between gap-1 p-4">
                      <span className="text-[12px] font-medium text-ink-muted">平均生成速度</span>
                      <strong className="text-[20px] leading-tight font-bold tabular-nums text-ink-primary">
                        {formatSpeedTokPerSec(perf?.averageSpeedTokPerSec)}
                      </strong>
                      <span className="truncate text-[11px] tabular-nums text-ink-muted">
                        {perf?.peakRequestSpeedTokPerSec !== undefined
                          ? `峰值 ${formatSpeedTokPerSec(perf.peakRequestSpeedTokPerSec)}`
                          : '等待流式输出采样'}
                      </span>
                    </div>

                    <div className="flex flex-col justify-between gap-1 p-4">
                      <span className="text-[12px] font-medium text-ink-muted">首字延迟均值</span>
                      <strong className="text-[20px] leading-tight font-bold tabular-nums text-ink-primary">
                        {formatLatencyMs(perf?.averageFirstTokenMs ?? perf?.latestFirstTokenMs)}
                      </strong>
                      <span className="truncate text-[11px] tabular-nums text-ink-muted">
                        {perf?.p50FirstTokenMs !== undefined || perf?.p90FirstTokenMs !== undefined
                          ? [
                              perf.p50FirstTokenMs !== undefined
                                ? `P50 ${formatLatencyMs(perf.p50FirstTokenMs)}`
                                : undefined,
                              perf.p90FirstTokenMs !== undefined
                                ? `P90 ${formatLatencyMs(perf.p90FirstTokenMs)}`
                                : undefined,
                            ]
                              .filter(Boolean)
                              .join(' / ')
                          : '等待首字延迟采样'}
                      </span>
                    </div>

                    <div className="flex flex-col justify-between gap-1 p-4">
                      <span className="text-[12px] font-medium text-ink-muted">模型推理耗时</span>
                      <strong className="text-[20px] leading-tight font-bold tabular-nums text-ink-primary">
                        {hasMeasuredPerf ? formatDurationCompact(perf!.modelTimeMs) : '—'}
                      </strong>
                      <span className="truncate text-[11px] tabular-nums text-ink-muted">
                        {hasMeasuredPerf
                          ? `纯吐字 ${formatDurationCompact(perf!.decodeTimeMs)}`
                          : '暂无耗时明细'}
                      </span>
                    </div>

                    <div className="flex flex-col justify-between gap-1 border-b-0 p-4">
                      <span className="text-[12px] font-medium text-ink-muted">执行轮次 / 步数</span>
                      <strong className="text-[20px] leading-tight font-bold tabular-nums text-ink-primary">
                        {perf && (hasMeasuredPerf || perf.stepCount > 0)
                          ? `${formatExactNumber(perf.turnCount)} / ${formatExactNumber(perf.stepCount)}`
                          : `${formatExactNumber(totals.taskCount)} / —`}
                      </strong>
                      <span className="truncate text-[11px] tabular-nums text-ink-muted">
                        {hasMeasuredPerf
                          ? `工具调用耗时 ${formatDurationCompact(perf!.toolTimeMs)}`
                          : `已记录用量 ${totals.recordedTaskCount} 轮`}
                      </span>
                    </div>
                  </div>
                </section>

                {/* Row 2: Daily Stacked Chart (8 cols) + Agent Share Breakdown (4 cols) */}
                <section
                  aria-label="每日消耗趋势与智能体构成"
                  className="grid grid-cols-1 gap-4 xl:grid-cols-12"
                >
                  {/* Daily Trend Chart with Y-Axis Scale & Dashed Reference Lines */}
                  <div className="flex flex-col justify-between gap-4 rounded-[14px] border border-border bg-surface p-5 max-sm:p-3.5 xl:col-span-8">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-3">
                        <h2 className="m-0 text-[14.5px] font-semibold text-ink-primary">
                          每日消耗趋势
                        </h2>
                        <div className="inline-flex items-center gap-3 text-[11.5px] text-ink-secondary">
                          {(['agy', 'codex', 'personal'] as const).map((ag) => (
                            <span key={ag} className="inline-flex items-center gap-1.5">
                              <span
                                className={cn('size-2 rounded-full', AGENT_DOT_CLASSES[ag])}
                                aria-hidden="true"
                              />
                              <span>@{ag}</span>
                            </span>
                          ))}
                        </div>
                        {timeRange === 'all' && stats.daily.length > MAX_TIMELINE_BARS && (
                          <span className="text-[11.5px] text-ink-muted">展示最近 30 天</span>
                        )}
                      </div>

                      {inspectedDay && (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[9px] border border-border bg-canvas px-3 py-1.5 text-[12px] tabular-nums">
                          <strong className="font-semibold text-ink-primary">
                            {inspectedDay.date}
                          </strong>
                          <span className="text-ink-primary">
                            总 <strong>{formatTokenCount(inspectedDay.totalTokens)}</strong>
                          </span>
                          <span className="text-ink-secondary">
                            入 {formatTokenCount(inspectedDay.inputTokens)} / 出{' '}
                            {formatTokenCount(inspectedDay.outputTokens)}
                          </span>
                          <span className="text-ink-muted">
                            {inspectedDay.taskCount} 轮 / {inspectedDay.stepCount} 步
                          </span>
                          {inspectedDay.apiEquivalentUsd !== undefined && (
                            <span className="font-medium text-brand-ink">
                              {formatUsdCost(inspectedDay.apiEquivalentUsd)}
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    {timelineDays.length > 0 && (
                      <div className="flex gap-3 pt-1 max-sm:gap-1.5">
                        {/* Y-Axis Scale */}
                        <div
                          className="flex h-[180px] w-[46px] shrink-0 flex-col justify-between text-right text-[11px] leading-none tabular-nums text-ink-muted select-none max-sm:w-[34px] max-sm:text-[10px]"
                          aria-hidden="true"
                        >
                          <span>{formatTokenCount(axisMaxTokens)}</span>
                          <span>{formatTokenCount(Math.round(axisMaxTokens / 2))}</span>
                          <span>0</span>
                        </div>

                        {/* Plot Area + X-Axis */}
                        <div className="flex min-w-0 flex-1 flex-col">
                          <div className="relative h-[180px] w-full">
                            {/* Horizontal Reference Gridlines */}
                            <div
                              className="pointer-events-none absolute inset-x-0 top-0 border-t border-dashed border-border"
                              aria-hidden="true"
                            />
                            <div
                              className="pointer-events-none absolute inset-x-0 top-1/2 border-t border-dashed border-border"
                              aria-hidden="true"
                            />
                            <div
                              className="pointer-events-none absolute inset-x-0 bottom-0 border-b border-border-strong"
                              aria-hidden="true"
                            />

                            {/* Interactive Stacked Columns */}
                            <div
                              role="group"
                              aria-label="按日期查看每日 Token 用量"
                              className="group/chart relative z-[1] flex h-full items-end gap-[4px] px-1 max-sm:gap-[2px] max-sm:px-0.5"
                            >
                              {timelineDays.map((day) => {
                                const isSelected = inspectedDay?.date === day.date;
                                const heightPct =
                                  axisMaxTokens > 0 && day.totalTokens > 0
                                    ? Math.min(100, Math.max(2.5, (day.totalTokens / axisMaxTokens) * 100))
                                    : 0;
                                const agyShare =
                                  day.totalTokens > 0
                                    ? (day.byAgentTokens.agy / day.totalTokens) * 100
                                    : 0;
                                const codexShare =
                                  day.totalTokens > 0
                                    ? (day.byAgentTokens.codex / day.totalTokens) * 100
                                    : 0;
                                const personalShare =
                                  day.totalTokens > 0
                                    ? (day.byAgentTokens.personal / day.totalTokens) * 100
                                    : 0;

                                return (
                                  <button
                                    key={day.date}
                                    type="button"
                                    aria-label={`${day.date} 消耗 ${formatTokenCount(day.totalTokens)} tokens，${day.taskCount} 轮`}
                                    aria-pressed={isSelected}
                                    onMouseEnter={() => setSelectedDay(day.date)}
                                    onFocus={() => setSelectedDay(day.date)}
                                    onClick={() => setSelectedDay(day.date)}
                                    className="relative flex h-full min-w-0 flex-1 items-end justify-center rounded-none p-0 focus-visible:outline-offset-0"
                                  >
                                    {/* Subtle hairline cursor guide on active/selected day */}
                                    {isSelected && (
                                      <span
                                        className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-brand/45"
                                        aria-hidden="true"
                                      />
                                    )}

                                    {day.totalTokens > 0 ? (
                                      <span
                                        className={cn(
                                          'relative z-[1] flex w-full max-w-[20px] flex-col gap-[1px] overflow-hidden rounded-t-[4px] transition-[height,opacity] duration-150',
                                          isSelected
                                            ? 'opacity-100 ring-1 ring-ink-primary/18'
                                            : 'opacity-88 group-hover/chart:opacity-65 hover:!opacity-100',
                                        )}
                                        style={{ height: `${heightPct}%` }}
                                        aria-hidden="true"
                                      >
                                        {agyShare > 0 && (
                                          <span
                                            className="w-full bg-[var(--agy)]"
                                            style={{ height: `${agyShare}%` }}
                                          />
                                        )}
                                        {codexShare > 0 && (
                                          <span
                                            className="w-full bg-[var(--codex)]"
                                            style={{ height: `${codexShare}%` }}
                                          />
                                        )}
                                        {personalShare > 0 && (
                                          <span
                                            className="w-full bg-brand"
                                            style={{ height: `${personalShare}%` }}
                                          />
                                        )}
                                      </span>
                                    ) : (
                                      <span
                                        className={cn(
                                          'relative z-[1] mb-[1px] h-[2px] w-full max-w-[14px] rounded-full',
                                          isSelected ? 'bg-brand' : 'bg-border-strong/50',
                                        )}
                                        aria-hidden="true"
                                      />
                                    )}
                                  </button>
                                );
                              })}
                            </div>
                          </div>

                          {/* X-Axis Labels */}
                          <div className="flex h-6 items-center gap-[4px] px-1 pt-1.5" aria-hidden="true">
                            {timelineDays.map((day, idx) => {
                              const isSelected = inspectedDay?.date === day.date;
                              const step =
                                timelineDays.length <= 14
                                  ? 1
                                  : timelineDays.length <= 21
                                    ? 2
                                    : 3;
                              const showLabel =
                                isSelected
                                || idx === 0
                                || idx === timelineDays.length - 1
                                || idx % step === 0;
                              return (
                                <div
                                  key={day.date}
                                  className="flex min-w-0 flex-1 justify-center overflow-visible"
                                >
                                  {showLabel && (
                                    <span
                                      className={cn(
                                        'text-[10.5px] leading-none whitespace-nowrap tabular-nums',
                                        isSelected
                                          ? 'font-semibold text-brand-ink'
                                          : 'text-ink-muted',
                                      )}
                                    >
                                      {formatShortDateLabel(day.date)}
                                    </span>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Agent Composition Panel */}
                  <div className="flex flex-col justify-between gap-3 rounded-[14px] border border-border bg-surface p-5 xl:col-span-4">
                    <div className="flex items-baseline justify-between gap-2">
                      <h2 className="m-0 text-[14.5px] font-semibold text-ink-primary">
                        智能体消耗构成
                      </h2>
                      <span className="text-[11.5px] text-ink-muted">按总 Token 占比</span>
                    </div>

                    <div className="flex flex-1 flex-col justify-center gap-3">
                      {sortedAgents.map((entry) => {
                        const ap = entry.performance;
                        const sharePct =
                          totals.totalTokens > 0
                            ? (entry.totalTokens / totals.totalTokens) * 100
                            : 0;
                        const measured = Boolean(
                          ap && (ap.measuredTaskCount > 0 || ap.modelTimeMs > 0 || ap.toolTimeMs > 0),
                        );
                        const turns = ap && (measured || ap.stepCount > 0) ? ap.turnCount : entry.taskCount;
                        const steps = ap && (measured || ap.stepCount > 0) ? ap.stepCount : undefined;

                        return (
                          <div
                            key={entry.agent}
                            className="flex flex-col gap-2 rounded-[11px] border border-border bg-canvas px-3.5 py-3"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span className="agent-tag" data-agent={entry.agent}>
                                  @{entry.agent}
                                </span>
                                <span className="text-[13px] font-semibold text-ink-primary">
                                  {AGENT_LABELS[entry.agent]}
                                </span>
                              </div>
                              <div className="flex items-baseline gap-1.5 tabular-nums">
                                <strong className="text-[14px] font-bold text-ink-primary">
                                  {formatTokenCount(entry.totalTokens)}
                                </strong>
                                <span className="text-[11.5px] text-ink-muted">
                                  {sharePct.toFixed(1)}%
                                </span>
                              </div>
                            </div>

                            <div
                              className="h-[6px] w-full overflow-hidden rounded-full bg-subtle"
                              aria-hidden="true"
                            >
                              <div
                                className={cn('h-full rounded-full', AGENT_FILL_CLASSES[entry.agent])}
                                style={{ width: `${entry.totalTokens > 0 ? Math.max(2, sharePct) : 0}%` }}
                              />
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[11.5px] tabular-nums text-ink-muted">
                              <span>
                                {turns} 轮{steps !== undefined ? ` / ${steps} 步` : ''}
                              </span>
                              <span>缓存 {formatPercentOneDecimal(ap?.cacheHitPercent)}</span>
                              <span>{formatSpeedTokPerSec(ap?.averageSpeedTokPerSec)}</span>
                              <span className="font-medium text-ink-secondary">
                                {formatUsdCost(ap?.apiEquivalentUsd)}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </section>

                {/* Row 3: Model Breakdown (7 cols) & Workspace Breakdown (5 cols) */}
                <section
                  aria-label="模型与工作区消耗分布"
                  className="grid grid-cols-1 gap-4 xl:grid-cols-12"
                >
                  {/* Models Table */}
                  <div className="flex flex-col overflow-hidden rounded-[14px] border border-border bg-surface xl:col-span-7">
                    <div className="flex items-center justify-between gap-2 border-b border-border px-5 py-3.5">
                      <h2 className="m-0 text-[14.5px] font-semibold text-ink-primary">
                        模型消耗明细
                      </h2>
                      <span className="text-[12px] tabular-nums text-ink-muted">
                        共 {stats.byModel.length} 个模型
                      </span>
                    </div>

                    <div
                      tabIndex={0}
                      role="region"
                      aria-labelledby={modelCaptionId}
                      className="overflow-x-auto @container/modeltbl"
                    >
                      <table className="w-full border-collapse text-[12.5px] tabular-nums">
                        <caption id={modelCaptionId} className="sr-only">
                          按模型统计的全局 Token 消耗、缓存命中率、速度与等效费用
                        </caption>
                        <thead>
                          <tr className="border-b border-border bg-canvas/70 text-[11.5px] font-semibold text-ink-muted">
                            <th scope="col" className="px-4 py-2.5 text-left whitespace-nowrap">
                              模型
                            </th>
                            <th scope="col" className="px-3 py-2.5 text-right whitespace-nowrap">
                              轮次 / 步
                            </th>
                            <th scope="col" className="px-3 py-2.5 text-right whitespace-nowrap">
                              总 Token
                            </th>
                            <th scope="col" className="px-3 py-2.5 text-right whitespace-nowrap">
                              缓存命中
                            </th>
                            <th scope="col" className="px-3 py-2.5 text-right whitespace-nowrap">
                              平均速度
                            </th>
                            <th scope="col" className="px-4 py-2.5 text-right whitespace-nowrap">
                              等效费用
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border">
                          {stats.byModel.map((m) => {
                            const barPct =
                              maxModelTokens > 0
                                ? Math.max(2, (m.totalTokens / maxModelTokens) * 100)
                                : 0;
                            return (
                              <tr key={m.modelId} className="hover:bg-canvas/55">
                                <th scope="row" className="px-4 py-2.5 text-left font-medium">
                                  <div className="flex flex-col gap-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="font-mono text-[12px] font-medium text-ink-primary">
                                        {m.model}
                                      </span>
                                      {m.agents.map((ag) => (
                                        <span key={ag} className="agent-tag" data-agent={ag}>
                                          @{ag}
                                        </span>
                                      ))}
                                    </div>
                                    <span
                                      className="block h-[3px] w-full max-w-[180px] overflow-hidden rounded-full bg-subtle"
                                      aria-hidden="true"
                                    >
                                      <span
                                        className="block h-full rounded-full bg-brand/75"
                                        style={{ width: `${barPct}%` }}
                                      />
                                    </span>
                                  </div>
                                </th>
                                <td className="px-3 py-2.5 text-right whitespace-nowrap text-ink-secondary">
                                  {m.turnCount} / {m.stepCount > 0 ? m.stepCount : '—'}
                                </td>
                                <td className="px-3 py-2.5 text-right font-semibold whitespace-nowrap text-ink-primary">
                                  {formatTokenCount(m.totalTokens)}
                                </td>
                                <td className="px-3 py-2.5 text-right whitespace-nowrap text-ink-secondary">
                                  {formatPercentOneDecimal(m.cacheHitPercent)}
                                </td>
                                <td className="px-3 py-2.5 text-right whitespace-nowrap text-ink-secondary">
                                  {formatSpeedTokPerSec(m.averageSpeedTokPerSec)}
                                </td>
                                <td className="px-4 py-2.5 text-right font-medium whitespace-nowrap text-ink-primary">
                                  {formatUsdCost(m.apiEquivalentUsd)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Workspaces Table */}
                  <div className="flex flex-col overflow-hidden rounded-[14px] border border-border bg-surface xl:col-span-5">
                    <div className="flex items-center justify-between gap-2 border-b border-border px-5 py-3.5">
                      <h2 className="m-0 text-[14.5px] font-semibold text-ink-primary">
                        工作区消耗分布
                      </h2>
                      <span className="text-[11.5px] text-ink-muted">点击工作区可筛选</span>
                    </div>

                    <div
                      tabIndex={0}
                      role="region"
                      aria-labelledby={wsCaptionId}
                      className="overflow-x-auto"
                    >
                      <table className="w-full border-collapse text-[12.5px] tabular-nums">
                        <caption id={wsCaptionId} className="sr-only">
                          按工作区统计的全局 Token 消耗与会话分布
                        </caption>
                        <thead>
                          <tr className="border-b border-border bg-canvas/70 text-[11.5px] font-semibold text-ink-muted">
                            <th scope="col" className="px-4 py-2.5 text-left whitespace-nowrap">
                              工作区
                            </th>
                            <th scope="col" className="px-2.5 py-2.5 text-right whitespace-nowrap">
                              会话
                            </th>
                            <th scope="col" className="px-3 py-2.5 text-right whitespace-nowrap">
                              总 Token
                            </th>
                            <th scope="col" className="px-4 py-2.5 text-right whitespace-nowrap">
                              等效费用
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border">
                          {stats.byWorkspace.map((ws) => {
                            const filterVal = ws.workspacePath || INDEPENDENT_SENTINEL;
                            const isFilteredHere = workspaceFilter === filterVal;
                            const label = formatWsLabel(ws.workspacePath);
                            const barPct =
                              maxWsTokens > 0
                                ? Math.max(2, (ws.totalTokens / maxWsTokens) * 100)
                                : 0;
                            return (
                              <tr
                                key={filterVal}
                                className={cn(
                                  'hover:bg-canvas/55',
                                  isFilteredHere && 'bg-brand-soft/45',
                                )}
                              >
                                <th scope="row" className="px-4 py-2.5 text-left font-medium">
                                  <div className="flex flex-col gap-1">
                                    <button
                                      type="button"
                                      aria-pressed={isFilteredHere}
                                      onClick={() =>
                                        setWorkspaceFilter(isFilteredHere ? '' : filterVal)
                                      }
                                      className="inline-flex max-w-[230px] items-center justify-start gap-1.5 rounded-[6px] p-0 text-left font-medium text-ink-primary hover:text-brand-ink"
                                    >
                                      {ws.workspacePath ? (
                                        <Folder
                                          size={13.5}
                                          className="shrink-0 text-brand-ink"
                                          aria-hidden="true"
                                        />
                                      ) : (
                                        <MessageSquare
                                          size={13.5}
                                          className="shrink-0 text-ink-muted"
                                          aria-hidden="true"
                                        />
                                      )}
                                      <span className="truncate">{label}</span>
                                    </button>
                                    <span
                                      className="block h-[3px] w-full max-w-[160px] overflow-hidden rounded-full bg-subtle"
                                      aria-hidden="true"
                                    >
                                      <span
                                        className="block h-full rounded-full bg-[var(--agy)]/80"
                                        style={{ width: `${barPct}%` }}
                                      />
                                    </span>
                                  </div>
                                </th>
                                <td className="px-2.5 py-2.5 text-right whitespace-nowrap text-ink-secondary">
                                  {ws.roomCount}
                                </td>
                                <td className="px-3 py-2.5 text-right font-semibold whitespace-nowrap text-ink-primary">
                                  {formatTokenCount(ws.totalTokens)}
                                </td>
                                <td className="px-4 py-2.5 text-right font-medium whitespace-nowrap text-ink-primary">
                                  {formatUsdCost(ws.apiEquivalentUsd)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </section>

                {/* Row 4: Full-Width Collision-Free Session Leaderboard */}
                <section
                  aria-label="会话消耗排行"
                  className="flex flex-col overflow-hidden rounded-[14px] border border-border bg-surface"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3.5">
                    <div className="flex items-baseline gap-2.5">
                      <h2 className="m-0 text-[14.5px] font-semibold text-ink-primary">
                        会话消耗排行
                      </h2>
                      <span className="text-[12px] tabular-nums text-ink-muted">
                        共展示 {filteredRooms.length} 个会话
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 max-sm:w-full">
                      <div className="relative flex items-center max-sm:flex-1">
                        <label htmlFor={roomSearchId} className="sr-only">
                          搜索排行中的会话或工作区
                        </label>
                        <Search
                          size={13.5}
                          className="pointer-events-none absolute left-2.5 text-ink-muted"
                          aria-hidden="true"
                        />
                        <input
                          id={roomSearchId}
                          type="search"
                          value={roomQuery}
                          onChange={(e) => setRoomQuery(e.target.value)}
                          placeholder="筛选会话或工作区..."
                          className="h-7 w-[200px] rounded-[8px] border border-border bg-canvas pr-6 pl-7 text-[12px] text-ink-primary placeholder:text-ink-muted focus:border-brand focus:bg-surface focus:outline-none max-[780px]:h-8 max-[780px]:text-[16px] max-sm:w-full [&::-webkit-search-cancel-button]:hidden"
                        />
                        {roomQuery && (
                          <button
                            type="button"
                            aria-label="清空会话筛选"
                            onClick={() => setRoomQuery('')}
                            className="absolute right-1 size-5 rounded-[5px] text-ink-muted hover:bg-hover hover:text-ink-primary"
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        )}
                      </div>

                      <div
                        role="group"
                        aria-label="会话排行排序方式"
                        className="inline-flex h-7 items-center rounded-[8px] border border-border bg-canvas p-[2px]"
                      >
                        <button
                          type="button"
                          aria-pressed={roomSort === 'tokens'}
                          onClick={() => setRoomSort('tokens')}
                          className={cn(
                            'h-[22px] rounded-[6px] px-2.5 text-[11.5px] font-medium text-ink-secondary',
                            roomSort === 'tokens' && 'bg-surface font-semibold text-ink-primary',
                          )}
                        >
                          按总 Token
                        </button>
                        <button
                          type="button"
                          aria-pressed={roomSort === 'recent'}
                          onClick={() => setRoomSort('recent')}
                          className={cn(
                            'h-[22px] rounded-[6px] px-2.5 text-[11.5px] font-medium text-ink-secondary',
                            roomSort === 'recent' && 'bg-surface font-semibold text-ink-primary',
                          )}
                        >
                          按最近活跃
                        </button>
                      </div>
                    </div>
                  </div>

                  {filteredRooms.length === 0 ? (
                    <p className="m-0 px-5 py-8 text-center text-[13px] text-ink-muted">
                      没有匹配「{roomQuery.trim()}」的会话记录。
                    </p>
                  ) : (
                    <div
                      tabIndex={0}
                      role="region"
                      aria-labelledby={roomCaptionId}
                      className="overflow-x-auto @container/roomtbl"
                    >
                      <table className="w-full border-collapse text-[12.5px] tabular-nums @max-[640px]/roomtbl:block">
                        <caption id={roomCaptionId} className="sr-only">
                          会话 Token 消耗排行榜与明细
                        </caption>
                        <thead className="@max-[640px]/roomtbl:hidden">
                          <tr className="border-b border-border bg-canvas/70 text-[11.5px] font-semibold text-ink-muted">
                            <th scope="col" className="w-11 px-3 py-2.5 text-center whitespace-nowrap">
                              #
                            </th>
                            <th scope="col" className="px-3 py-2.5 text-left whitespace-nowrap">
                              会话名称
                            </th>
                            <th scope="col" className="px-3 py-2.5 text-left whitespace-nowrap">
                              智能体
                            </th>
                            <th scope="col" className="px-3 py-2.5 text-left whitespace-nowrap">
                              工作区
                            </th>
                            <th scope="col" className="px-3 py-2.5 text-right whitespace-nowrap">
                              轮次 / 步
                            </th>
                            <th scope="col" className="px-3 py-2.5 text-right whitespace-nowrap">
                              输入 / 输出
                            </th>
                            <th scope="col" className="px-3 py-2.5 text-right whitespace-nowrap">
                              总 Token
                            </th>
                            <th scope="col" className="px-3 py-2.5 text-right whitespace-nowrap">
                              缓存命中
                            </th>
                            <th scope="col" className="px-3 py-2.5 text-right whitespace-nowrap">
                              等效费用
                            </th>
                            <th scope="col" className="px-4 py-2.5 text-right whitespace-nowrap">
                              最近活跃
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border @max-[640px]/roomtbl:flex @max-[640px]/roomtbl:flex-col @max-[640px]/roomtbl:gap-2.5 @max-[640px]/roomtbl:divide-y-0 @max-[640px]/roomtbl:p-3">
                          {filteredRooms.map((item, index) => {
                            const barPct =
                              maxRoomTokens > 0
                                ? Math.max(2, (item.totalTokens / maxRoomTokens) * 100)
                                : 0;
                            const mobileRowCell =
                              '@max-[640px]/roomtbl:flex @max-[640px]/roomtbl:items-center @max-[640px]/roomtbl:justify-between @max-[640px]/roomtbl:px-3 @max-[640px]/roomtbl:py-1.5 @max-[640px]/roomtbl:before:font-medium @max-[640px]/roomtbl:before:text-ink-muted @max-[640px]/roomtbl:before:content-[attr(data-label)]';
                            return (
                              <tr
                                key={item.roomId}
                                className="hover:bg-canvas/55 @max-[640px]/roomtbl:block @max-[640px]/roomtbl:rounded-[10px] @max-[640px]/roomtbl:border @max-[640px]/roomtbl:border-border @max-[640px]/roomtbl:bg-canvas/40"
                              >
                                <td className="px-3 py-2.5 text-center text-[11.5px] text-ink-muted @max-[640px]/roomtbl:hidden">
                                  {index + 1}
                                </td>

                                <th
                                  scope="row"
                                  className="max-w-[300px] px-3 py-2.5 text-left font-medium @max-[640px]/roomtbl:block @max-[640px]/roomtbl:max-w-none @max-[640px]/roomtbl:border-b @max-[640px]/roomtbl:border-border @max-[640px]/roomtbl:bg-canvas @max-[640px]/roomtbl:py-2"
                                >
                                  <div className="flex items-center gap-2">
                                    {!item.archived ? (
                                      <button
                                        type="button"
                                        onClick={() => onOpenRoom(item.roomId)}
                                        className="group/link inline-flex min-w-0 items-center justify-start gap-1 rounded-[6px] p-0 text-left font-medium text-ink-primary hover:text-brand-ink"
                                      >
                                        <span className="truncate">{item.title}</span>
                                        <ArrowUpRight
                                          size={13}
                                          className="shrink-0 opacity-45 transition-opacity group-hover/link:opacity-100"
                                          aria-hidden="true"
                                        />
                                      </button>
                                    ) : (
                                      <span className="truncate text-ink-secondary">{item.title}</span>
                                    )}
                                    {item.archived && (
                                      <span className="shrink-0 rounded-full bg-subtle px-1.5 py-[1px] text-[10.5px] font-medium text-ink-muted">
                                        已归档
                                      </span>
                                    )}
                                  </div>
                                </th>

                                <td
                                  data-label="智能体："
                                  className={cn('px-3 py-2.5 whitespace-nowrap', mobileRowCell)}
                                >
                                  <div className="inline-flex items-center gap-1">
                                    {item.agents.map((ag) => (
                                      <span key={ag} className="agent-tag" data-agent={ag}>
                                        @{ag}
                                      </span>
                                    ))}
                                  </div>
                                </td>

                                <td
                                  data-label="工作区："
                                  className={cn(
                                    'max-w-[160px] truncate px-3 py-2.5 text-ink-secondary',
                                    mobileRowCell,
                                  )}
                                >
                                  {formatWsLabel(item.workspacePath)}
                                </td>

                                <td
                                  data-label="轮次 / 步："
                                  className={cn(
                                    'px-3 py-2.5 text-right whitespace-nowrap text-ink-secondary',
                                    mobileRowCell,
                                  )}
                                >
                                  {item.taskCount} / {item.stepCount > 0 ? item.stepCount : '—'}
                                </td>

                                <td
                                  data-label="输入 / 输出："
                                  className={cn(
                                    'px-3 py-2.5 text-right whitespace-nowrap text-ink-secondary',
                                    mobileRowCell,
                                  )}
                                >
                                  {formatTokenCount(item.inputTokens)} /{' '}
                                  {formatTokenCount(item.outputTokens)}
                                </td>

                                <td
                                  data-label="总 Token："
                                  className={cn(
                                    'px-3 py-2.5 text-right whitespace-nowrap',
                                    mobileRowCell,
                                  )}
                                >
                                  <div className="inline-flex flex-col items-end gap-1">
                                    <strong className="font-semibold text-ink-primary">
                                      {formatTokenCount(item.totalTokens)}
                                    </strong>
                                    <span
                                      className="block h-[3px] w-[64px] overflow-hidden rounded-full bg-subtle @max-[640px]/roomtbl:hidden"
                                      aria-hidden="true"
                                    >
                                      <span
                                        className="ml-auto block h-full rounded-full bg-brand"
                                        style={{ width: `${barPct}%` }}
                                      />
                                    </span>
                                  </div>
                                </td>

                                <td
                                  data-label="缓存命中："
                                  className={cn(
                                    'px-3 py-2.5 text-right whitespace-nowrap text-ink-secondary',
                                    mobileRowCell,
                                  )}
                                >
                                  {formatPercentOneDecimal(item.cacheHitPercent)}
                                </td>

                                <td
                                  data-label="等效费用："
                                  className={cn(
                                    'px-3 py-2.5 text-right font-medium whitespace-nowrap text-ink-primary',
                                    mobileRowCell,
                                  )}
                                >
                                  {formatUsdCost(item.apiEquivalentUsd)}
                                </td>

                                <td
                                  data-label="最近活跃："
                                  className={cn(
                                    'px-4 py-2.5 text-right whitespace-nowrap text-ink-muted',
                                    mobileRowCell,
                                  )}
                                >
                                  {item.lastActiveAt > 0
                                    ? formatRelativeTime(item.lastActiveAt)
                                    : '—'}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              </>
            )
          ) : null}
        </div>
      </div>
    </div>
  );
}
