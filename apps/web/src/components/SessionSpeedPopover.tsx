import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import type {
  AgentKind,
  LiveSpeedReading,
  RoomSessionStats,
  SessionPerformanceStats,
} from '@l2y/shared';
import { BarChart3, ChevronRight, Gauge, RefreshCw } from 'lucide-react';
import { getRoomStats } from '../api/client.js';
import {
  formatContextTokens,
  formatDurationCompact,
  formatExactNumber,
  formatLatencyMs,
  formatPercentOneDecimal,
  formatSpeedTokPerSec,
  formatUsdCost,
} from '../format.js';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Separator } from '@/components/ui/separator';

interface SessionSpeedPopoverProps {
  roomId?: string;
  activeAgent: AgentKind;
  runningAgent?: AgentKind;
  participants: readonly AgentKind[];
  refreshSeq: number;
  liveSpeed?: LiveSpeedReading | null;
  onOpenMoreStats?: () => void;
  onOpenGlobalStats?: () => void;
}

type StatsScope = 'all' | AgentKind;

const SCOPE_LABELS: Record<StatsScope, string> = {
  all: '全部',
  personal: '@personal',
  codex: '@codex',
  agy: '@agy',
};

function formatTurnsAndSteps(turns: number, perf?: SessionPerformanceStats): string {
  if (turns <= 0 && (!perf || perf.stepCount <= 0)) return '0 / 0';
  if (perf && (perf.measuredTaskCount > 0 || perf.stepCount > 0)) {
    return `${turns} / ${perf.stepCount}`;
  }
  return `${turns} / —`;
}

function buildTtftTooltip(perf?: SessionPerformanceStats): string | undefined {
  if (!perf) return undefined;
  const parts: string[] = [];
  if (perf.latestFirstTokenMs !== undefined) {
    parts.push(`最近 ${formatLatencyMs(perf.latestFirstTokenMs)}`);
  }
  if (perf.p50FirstTokenMs !== undefined) {
    parts.push(`P50 ${formatLatencyMs(perf.p50FirstTokenMs)}`);
  }
  if (perf.p90FirstTokenMs !== undefined) {
    parts.push(`P90 ${formatLatencyMs(perf.p90FirstTokenMs)}`);
  }
  if (perf.averageFirstTokenMs !== undefined) {
    parts.push(`均值 ${formatLatencyMs(perf.averageFirstTokenMs)}`);
  }
  return parts.length > 0 ? parts.join(' | ') : undefined;
}

export function SessionSpeedPopover({
  roomId,
  activeAgent,
  runningAgent,
  participants,
  refreshSeq,
  liveSpeed = null,
  onOpenMoreStats,
  onOpenGlobalStats,
}: SessionSpeedPopoverProps) {
  const tabRefs = useRef<Partial<Record<StatsScope, HTMLButtonElement | null>>>({});
  const reqSeqRef = useRef(0);
  const lastFetchAtRef = useRef(0);
  const prevRunningAgentRef = useRef<AgentKind | undefined>(runningAgent);
  const lastSettledRef = useRef<{ roomId?: string; agent: AgentKind; speed: number } | null>(null);

  const followAgent = runningAgent ?? activeAgent;
  const [open, setOpen] = useState(false);
  const [viewScope, setViewScope] = useState<StatsScope>(followAgent);
  const [stats, setStats] = useState<RoomSessionStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (liveSpeed?.speedTokPerSec !== undefined && !liveSpeed.isEstimate) {
      lastSettledRef.current = {
        roomId,
        agent: liveSpeed.agent,
        speed: liveSpeed.speedTokPerSec,
      };
    }
  }, [liveSpeed, roomId]);

  useEffect(() => {
    setStats(null);
    setError('');
    lastSettledRef.current = null;
  }, [roomId]);

  useEffect(() => {
    if (!open) {
      setViewScope(followAgent);
    }
  }, [followAgent, open]);

  const fetchStats = useCallback(async () => {
    if (!roomId) {
      setStats(null);
      setError('');
      setLoading(false);
      return;
    }
    const reqId = ++reqSeqRef.current;
    lastFetchAtRef.current = Date.now();
    setLoading(true);
    setError('');
    try {
      const next = await getRoomStats(roomId);
      if (reqId === reqSeqRef.current) {
        setStats(next);
        lastSettledRef.current = null;
      }
    } catch (err) {
      if (reqId === reqSeqRef.current) {
        setError(err instanceof Error ? err.message : '读取会话统计失败');
      }
    } finally {
      if (reqId === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [roomId]);

  useEffect(() => {
    void fetchStats();
  }, [fetchStats]);

  // Fetch immediately when a running task finishes so settled stats replace live speed seamlessly
  useEffect(() => {
    const prev = prevRunningAgentRef.current;
    prevRunningAgentRef.current = runningAgent;
    if (prev && !runningAgent && roomId) {
      void fetchStats();
    }
  }, [runningAgent, roomId, fetchStats]);

  // Throttled live refresh while streaming / when usage or tasks update
  useEffect(() => {
    if (refreshSeq === 0 || !roomId) return;
    const elapsed = Date.now() - lastFetchAtRef.current;
    const waitMs = elapsed >= 1200 ? 120 : 1200 - elapsed;
    const timer = window.setTimeout(() => {
      void fetchStats();
    }, waitMs);
    return () => window.clearTimeout(timer);
  }, [refreshSeq, roomId, fetchStats]);

  const scopeTabs: StatsScope[] =
    participants.length > 1 ? ['all', ...participants] : [participants[0] ?? followAgent];

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (scopeTabs.length <= 1) return;
    const currentIdx = scopeTabs.indexOf(viewScope);
    if (currentIdx < 0) return;

    let nextIdx: number | undefined;
    if (event.key === 'ArrowRight') {
      nextIdx = (currentIdx + 1) % scopeTabs.length;
    } else if (event.key === 'ArrowLeft') {
      nextIdx = (currentIdx - 1 + scopeTabs.length) % scopeTabs.length;
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = scopeTabs.length - 1;
    }
    if (nextIdx === undefined) return;

    event.preventDefault();
    const nextScope = scopeTabs[nextIdx];
    setViewScope(nextScope);
    const targetBtn = tabRefs.current[nextScope];
    targetBtn?.focus();
    targetBtn?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };

  // Trigger pill reading always follows `runningAgent ?? activeAgent`
  const liveForTrigger =
    liveSpeed && liveSpeed.agent === followAgent && liveSpeed.speedTokPerSec !== undefined
      ? liveSpeed
      : null;
  const triggerPersistedSpeed = stats?.byAgent.find((a) => a.agent === followAgent)?.performance
    ?.latestSpeedTokPerSec;
  const lastSettled = lastSettledRef.current;
  const recentSettledFallback =
    lastSettled && lastSettled.roomId === roomId && lastSettled.agent === followAgent
      ? lastSettled.speed
      : undefined;

  const triggerSpeed = liveForTrigger?.speedTokPerSec ?? triggerPersistedSpeed ?? recentSettledFallback;
  const triggerIsEstimate = Boolean(liveForTrigger?.isEstimate);
  const triggerHasData = triggerSpeed !== undefined;
  const triggerText = triggerHasData
    ? formatSpeedTokPerSec(triggerSpeed, { approximate: triggerIsEstimate })
    : '-- tok/s';
  const triggerTitle = triggerHasData
    ? triggerIsEstimate
      ? `@${followAgent} 流式实时估算速度 ${triggerText}（点击查看会话统计）`
      : `@${followAgent} 最新生成速度 ${triggerText}（点击查看会话统计）`
    : `查看 @${followAgent} 会话统计与生成速度`;

  // Scoped metrics inside popover card
  const scopedBucket =
    viewScope === 'all'
      ? stats?.totals
      : stats?.byAgent.find((entry) => entry.agent === viewScope);
  const scopedPerf = scopedBucket?.performance;
  const turns = scopedPerf?.turnCount ?? scopedBucket?.taskCount ?? 0;
  const totalTokens = scopedBucket?.totalTokens ?? 0;
  const hasMeasured = Boolean(
    scopedPerf && (scopedPerf.measuredTaskCount > 0 || scopedPerf.modelTimeMs > 0 || scopedPerf.toolTimeMs > 0),
  );
  const ttftTooltip = buildTtftTooltip(scopedPerf);
  const primaryTtftMs = scopedPerf?.averageFirstTokenMs ?? scopedPerf?.latestFirstTokenMs;
  const cacheSavingsTip =
    scopedPerf?.cacheSavingsUsd !== undefined && scopedPerf.cacheSavingsUsd > 0
      ? `缓存读取预估节省 ${formatUsdCost(scopedPerf.cacheSavingsUsd)}`
      : undefined;

  const liveMatchesScope = Boolean(
    liveSpeed
      && liveSpeed.speedTokPerSec !== undefined
      && (viewScope === 'all' || viewScope === liveSpeed.agent),
  );
  const cardLatestSpeed = liveMatchesScope
    ? liveSpeed!.speedTokPerSec
    : scopedPerf?.latestSpeedTokPerSec;
  const cardLatestIsEstimate = liveMatchesScope ? Boolean(liveSpeed?.isEstimate) : false;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) void fetchStats();
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cn(
              'inline-flex h-7 items-center gap-[5px] rounded-full border border-transparent bg-transparent px-2.5 text-[12px] font-[550] whitespace-nowrap tabular-nums text-ink-muted transition-[background-color,border-color,color] duration-150',
              !triggerHasData && '@max-[540px]/chatcol:px-1.5',
              'hover:bg-subtle hover:text-ink-primary data-[open=true]:bg-subtle data-[open=true]:text-ink-primary',
              triggerHasData && [
                'border-[light-dark(rgba(61,122,90,0.34),rgba(52,211,153,0.32))] bg-[light-dark(rgba(61,122,90,0.13),rgba(52,211,153,0.12))] text-[light-dark(#256442,#6ee7b7)]',
                'hover:border-[light-dark(rgba(61,122,90,0.5),rgba(52,211,153,0.48))] hover:bg-[light-dark(rgba(61,122,90,0.2),rgba(52,211,153,0.2))] hover:text-[light-dark(#1d5336,#a7f3d0)]',
                'data-[open=true]:border-[light-dark(rgba(61,122,90,0.5),rgba(52,211,153,0.48))] data-[open=true]:bg-[light-dark(rgba(61,122,90,0.2),rgba(52,211,153,0.2))] data-[open=true]:text-[light-dark(#1d5336,#a7f3d0)]',
              ],
            )}
            data-has-data={triggerHasData ? 'true' : 'false'}
            data-estimating={triggerIsEstimate ? 'true' : undefined}
            data-open={open ? 'true' : undefined}
            aria-label={triggerTitle}
            title={triggerTitle}
          />
        }
      >
        <Gauge size={13.5} className="shrink-0" aria-hidden="true" />
        <span
          className={cn(
            'leading-none',
            triggerIsEstimate && 'opacity-85 motion-safe:animate-pulse',
            !triggerHasData && '@max-[540px]/chatcol:hidden',
          )}
        >
          {triggerText}
        </span>
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="end"
        sideOffset={10}
        aria-label="会话性能与速度统计"
        className="w-auto max-w-[calc(100vw-24px)] gap-0 rounded-none border-0 bg-transparent p-0 text-ink-primary shadow-none ring-0"
      >
        <div className="flex w-[288px] max-w-[calc(100vw-24px)] flex-col gap-2.5 rounded-[14px] border border-[light-dark(rgba(43,35,25,0.12),rgba(255,255,255,0.1))] bg-[light-dark(#fffdf9,#1d1e22)] px-3.5 pt-3 pb-[13px] shadow-l2y-dialog">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="text-[12.5px] font-medium text-ink-muted">会话统计</span>
              {scopedPerf?.latestModel && (
                <span
                  className="max-w-[165px] truncate rounded-[5px] bg-[light-dark(rgba(43,35,25,0.06),rgba(255,255,255,0.08))] px-1.5 py-[1px] font-mono text-[11px] text-ink-secondary"
                  title={scopedPerf.latestModel}
                >
                  {scopedPerf.latestModel}
                </span>
              )}
            </div>
            {roomId && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="shrink-0 rounded-[6px] text-ink-muted hover:bg-subtle hover:text-ink-primary"
                title="刷新会话统计"
                aria-label="刷新会话统计"
                disabled={loading}
                onClick={() => void fetchStats()}
              >
                <RefreshCw className={loading ? 'animate-spin' : undefined} />
              </Button>
            )}
          </div>

          {scopeTabs.length > 1 && (
            <div
              className="flex flex-nowrap items-center gap-0.5 overflow-x-auto border-b border-border [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              role="tablist"
              aria-label="切换统计范围"
              onKeyDown={handleTabKeyDown}
            >
              {scopeTabs.map((scope) => {
                const active = scope === viewScope;
                return (
                  <button
                    key={scope}
                    ref={(el) => {
                      tabRefs.current[scope] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    tabIndex={active ? 0 : -1}
                    className={cn(
                      'relative flex-none rounded-t-[6px] rounded-b-none bg-transparent px-[9px] pt-[5px] pb-[7px] text-[11.5px] font-medium whitespace-nowrap text-ink-muted transition-[color,background-color] duration-150',
                      'hover:bg-[light-dark(rgba(43,35,25,0.04),rgba(255,255,255,0.05))] hover:text-ink-primary',
                      'aria-selected:text-ink-primary aria-selected:after:absolute aria-selected:after:inset-x-1 aria-selected:after:bottom-0 aria-selected:after:border-b-2 aria-selected:after:border-good aria-selected:after:content-[""]',
                    )}
                    data-scope={scope}
                    onClick={() => setViewScope(scope)}
                  >
                    <span>{SCOPE_LABELS[scope]}</span>
                  </button>
                );
              })}
            </div>
          )}

          {error ? (
            <p role="alert" className="m-0 py-2 text-[12px]">
              {error}
            </p>
          ) : (
            <>
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-3 text-[12.5px] leading-[1.35]">
                  <span className="min-w-0 whitespace-nowrap text-ink-muted">轮次 / 步数</span>
                  <span className="text-right font-[550] whitespace-nowrap tabular-nums text-ink-primary">
                    {formatTurnsAndSteps(turns, scopedPerf)}
                  </span>
                </div>

                <div
                  className="flex items-center justify-between gap-3 text-[12.5px] leading-[1.35]"
                  title={`会话累计消耗 ${formatExactNumber(totalTokens)} tokens（多步请求叠加，含缓存读取）`}
                >
                  <span className="min-w-0 whitespace-nowrap text-ink-muted">总 Token</span>
                  <span className="text-right font-[550] whitespace-nowrap tabular-nums text-ink-primary">
                    {formatContextTokens(totalTokens)}
                  </span>
                </div>

                <div
                  className="flex items-center justify-between gap-3 text-[12.5px] leading-[1.35]"
                  title={
                    scopedPerf && scopedPerf.pricedTaskCount > 0
                      ? [
                          `按内置模型单价估算（含缓存折扣），已统计 ${scopedPerf.pricedTaskCount} 项`,
                          cacheSavingsTip,
                        ]
                          .filter(Boolean)
                          .join(' · ')
                      : '当前模型暂无内置 API 单价或尚无记录'
                  }
                >
                  <span className="min-w-0 whitespace-nowrap text-ink-muted">等效 API 费用</span>
                  <span className="text-right font-[550] whitespace-nowrap tabular-nums text-ink-primary">
                    {formatUsdCost(scopedPerf?.apiEquivalentUsd)}
                  </span>
                </div>

                <div
                  className="flex items-center justify-between gap-3 text-[12.5px] leading-[1.35]"
                  title="已结算请求优先按持续流式窗口（并剔除尾包脉冲与异常值）加权平均"
                >
                  <span className="min-w-0 whitespace-nowrap text-ink-muted">平均速度</span>
                  <span className="text-right font-[550] whitespace-nowrap tabular-nums text-ink-primary">
                    {formatSpeedTokPerSec(scopedPerf?.averageSpeedTokPerSec)}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-3 text-[12.5px] leading-[1.35]">
                  <span className="min-w-0 whitespace-nowrap text-ink-muted">峰值速度</span>
                  <span className="text-right font-[550] whitespace-nowrap tabular-nums text-ink-primary">
                    {formatSpeedTokPerSec(scopedPerf?.peakRequestSpeedTokPerSec)}
                  </span>
                </div>

                <div
                  className="flex items-center justify-between gap-3 text-[12.5px] leading-[1.35]"
                  title={
                    cardLatestIsEstimate
                      ? '流式输出中实时估算速度，当前步结算后将校准为实测值'
                      : '最新已完成步骤/轮次的纯生成速度'
                  }
                >
                  <span className="min-w-0 whitespace-nowrap text-ink-muted">最新速度</span>
                  <span
                    className={cn(
                      'text-right font-[550] whitespace-nowrap tabular-nums text-ink-primary',
                      cardLatestIsEstimate && 'opacity-85',
                    )}
                    data-estimating={cardLatestIsEstimate ? 'true' : undefined}
                  >
                    {formatSpeedTokPerSec(cardLatestSpeed, { approximate: cardLatestIsEstimate })}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-3 text-[12.5px] leading-[1.35]" title={cacheSavingsTip}>
                  <span className="min-w-0 whitespace-nowrap text-ink-muted">缓存命中率</span>
                  <span className="text-right font-[550] whitespace-nowrap tabular-nums text-ink-primary">
                    {formatPercentOneDecimal(scopedPerf?.cacheHitPercent)}
                  </span>
                </div>
              </div>

              {(onOpenMoreStats || onOpenGlobalStats) && (
                <div className="flex items-center gap-1.5">
                  {onOpenMoreStats && (
                    <Button
                      type="button"
                      variant="outline"
                      className="h-auto min-w-0 flex-1 justify-between rounded-[9px] border-[light-dark(rgba(43,35,25,0.14),rgba(255,255,255,0.14))] bg-[light-dark(rgba(43,35,25,0.03),rgba(255,255,255,0.03))] px-2.5 py-[7px] text-[12.5px] font-[550] text-ink-primary transition-[border-color,background-color] duration-150 hover:border-[light-dark(#3b82f6,#60a5fa)] hover:bg-[light-dark(rgba(59,130,246,0.07),rgba(96,165,250,0.1))] focus-visible:border-[light-dark(#3b82f6,#60a5fa)]"
                      onClick={() => {
                        setOpen(false);
                        onOpenMoreStats();
                      }}
                    >
                      <span>更多统计</span>
                      <ChevronRight data-icon="inline-end" aria-hidden="true" />
                    </Button>
                  )}
                  {onOpenGlobalStats && (
                    <Button
                      type="button"
                      variant="outline"
                      className="h-auto shrink-0 gap-1 rounded-[9px] border-[light-dark(rgba(43,35,25,0.14),rgba(255,255,255,0.14))] bg-[light-dark(rgba(43,35,25,0.03),rgba(255,255,255,0.03))] px-2.5 py-[7px] text-[12.5px] font-[550] text-ink-primary transition-[border-color,background-color] duration-150 hover:border-brand hover:bg-brand-soft/60"
                      onClick={() => {
                        setOpen(false);
                        onOpenGlobalStats();
                      }}
                    >
                      <BarChart3 size={13} aria-hidden="true" />
                      <span>全局</span>
                    </Button>
                  )}
                </div>
              )}

              <Separator className="bg-[light-dark(rgba(43,35,25,0.1),rgba(255,255,255,0.08))]" />

              <div className="flex flex-col gap-2">
                <div
                  className="flex items-center justify-between gap-3 text-[12.5px] leading-[1.35]"
                  title={
                    hasMeasured
                      ? `纯吐字耗时 ${formatDurationCompact(scopedPerf?.decodeTimeMs)}`
                      : undefined
                  }
                >
                  <span className="min-w-0 whitespace-nowrap text-ink-muted">模型耗时</span>
                  <span className="text-right font-[550] whitespace-nowrap tabular-nums text-ink-primary">
                    {hasMeasured ? formatDurationCompact(scopedPerf?.modelTimeMs) : '—'}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-3 text-[12.5px] leading-[1.35]">
                  <span className="min-w-0 whitespace-nowrap text-ink-muted">工具耗时</span>
                  <span className="text-right font-[550] whitespace-nowrap tabular-nums text-ink-primary">
                    {hasMeasured ? formatDurationCompact(scopedPerf?.toolTimeMs) : '—'}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-3 text-[12.5px] leading-[1.35]" title={ttftTooltip}>
                  <span className="min-w-0 whitespace-nowrap text-ink-muted">首字延迟</span>
                  <span className="text-right font-[550] whitespace-nowrap tabular-nums text-ink-primary">
                    {formatLatencyMs(primaryTtftMs)}
                  </span>
                </div>
              </div>
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
