import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import type {
  AgentKind,
  LiveSpeedReading,
  RoomSessionStats,
  SessionPerformanceStats,
} from '@l2y/shared';
import { ChevronRight, Gauge, RefreshCw } from 'lucide-react';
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

interface SessionSpeedPopoverProps {
  roomId?: string;
  activeAgent: AgentKind;
  runningAgent?: AgentKind;
  participants: readonly AgentKind[];
  refreshSeq: number;
  liveSpeed?: LiveSpeedReading | null;
  onOpenMoreStats?: () => void;
}

type StatsScope = 'all' | AgentKind;

const SUPPORTS_POPOVER =
  typeof HTMLElement !== 'undefined' && Object.hasOwn(HTMLElement.prototype, 'popover');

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
}: SessionSpeedPopoverProps) {
  const rawId = useId();
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const popoverId = `speed-popover-${safeId}`;
  const anchorName = `--speed-trigger-${safeId}`;

  const wrapRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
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

  // Sync open state with native Popover API toggle events
  useEffect(() => {
    if (!SUPPORTS_POPOVER) return;
    const el = popoverRef.current;
    if (!el) return;
    const onToggle = (event: Event) => {
      const toggleEvent = event as ToggleEvent;
      const isNowOpen = toggleEvent.newState === 'open';
      setOpen(isNowOpen);
      if (isNowOpen) {
        void fetchStats();
      }
    };
    el.addEventListener('toggle', onToggle);
    return () => el.removeEventListener('toggle', onToggle);
  }, [fetchStats]);

  // Fallback outside click / Escape close when native popover is unsupported
  useEffect(() => {
    if (SUPPORTS_POPOVER || !open) return;
    const handlePointerDown = (event: globalThis.PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  function closePopover() {
    if (SUPPORTS_POPOVER) {
      const el = popoverRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
      el?.hidePopover?.();
    } else {
      setOpen(false);
    }
  }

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

  const nativeTriggerAttrs = SUPPORTS_POPOVER
    ? ({ popoverTarget: popoverId } as ButtonHTMLAttributes<HTMLButtonElement>)
    : {};
  const triggerStyle = SUPPORTS_POPOVER ? ({ anchorName } as CSSProperties) : undefined;
  const popoverStyle = SUPPORTS_POPOVER ? ({ positionAnchor: anchorName } as CSSProperties) : undefined;

  const cardNode = (
    <div className="speed-card">
      <div className="context-card-head">
        <div className="context-card-title-group">
          <span className="context-card-title">会话统计</span>
          {scopedPerf?.latestModel && (
            <span className="context-model-badge" title={scopedPerf.latestModel}>
              {scopedPerf.latestModel}
            </span>
          )}
        </div>
        {roomId && (
          <button
            type="button"
            className="context-icon-btn"
            title="刷新会话统计"
            aria-label="刷新会话统计"
            disabled={loading}
            onClick={() => void fetchStats()}
          >
            <RefreshCw size={12.5} className={loading ? 'animate-spin' : ''} />
          </button>
        )}
      </div>

      {scopeTabs.length > 1 && (
        <div
          className="speed-tabs"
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
                className="speed-tab"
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
          <div className="speed-rows">
            <div className="speed-row">
              <span className="speed-row-label">轮次 / 步数</span>
              <span className="speed-row-value">{formatTurnsAndSteps(turns, scopedPerf)}</span>
            </div>

            <div className="speed-row" title={`${formatExactNumber(totalTokens)} tokens`}>
              <span className="speed-row-label">总 Token</span>
              <span className="speed-row-value">{formatContextTokens(totalTokens)}</span>
            </div>

            <div
              className="speed-row"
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
              <span className="speed-row-label">等效 API 费用</span>
              <span className="speed-row-value">{formatUsdCost(scopedPerf?.apiEquivalentUsd)}</span>
            </div>

            <div className="speed-row" title="已结算请求优先按持续流式窗口（并剔除尾包脉冲与异常值）加权平均">
              <span className="speed-row-label">平均速度</span>
              <span className="speed-row-value">
                {formatSpeedTokPerSec(scopedPerf?.averageSpeedTokPerSec)}
              </span>
            </div>

            <div className="speed-row">
              <span className="speed-row-label">峰值速度</span>
              <span className="speed-row-value">
                {formatSpeedTokPerSec(scopedPerf?.peakRequestSpeedTokPerSec)}
              </span>
            </div>

            <div
              className="speed-row"
              title={
                cardLatestIsEstimate
                  ? '流式输出中实时估算速度，当前步结算后将校准为实测值'
                  : '最新已完成步骤/轮次的纯生成速度'
              }
            >
              <span className="speed-row-label">最新速度</span>
              <span
                className="speed-row-value"
                data-estimating={cardLatestIsEstimate ? 'true' : undefined}
              >
                {formatSpeedTokPerSec(cardLatestSpeed, { approximate: cardLatestIsEstimate })}
              </span>
            </div>

            <div className="speed-row" title={cacheSavingsTip}>
              <span className="speed-row-label">缓存命中率</span>
              <span className="speed-row-value">
                {formatPercentOneDecimal(scopedPerf?.cacheHitPercent)}
              </span>
            </div>
          </div>

          {onOpenMoreStats && (
            <button
              type="button"
              className="speed-more-btn"
              onClick={() => {
                closePopover();
                onOpenMoreStats();
              }}
            >
              <span>更多统计</span>
              <ChevronRight size={14} aria-hidden="true" />
            </button>
          )}

          <div className="speed-divider" role="separator" />

          <div className="speed-rows">
            <div
              className="speed-row"
              title={
                hasMeasured
                  ? `纯吐字耗时 ${formatDurationCompact(scopedPerf?.decodeTimeMs)}`
                  : undefined
              }
            >
              <span className="speed-row-label">模型耗时</span>
              <span className="speed-row-value">
                {hasMeasured ? formatDurationCompact(scopedPerf?.modelTimeMs) : '—'}
              </span>
            </div>

            <div className="speed-row">
              <span className="speed-row-label">工具耗时</span>
              <span className="speed-row-value">
                {hasMeasured ? formatDurationCompact(scopedPerf?.toolTimeMs) : '—'}
              </span>
            </div>

            <div
              className="speed-row"
              title={ttftTooltip}
            >
              <span className="speed-row-label">首字延迟</span>
              <span className="speed-row-value">
                {formatLatencyMs(primaryTtftMs)}
              </span>
            </div>
          </div>
        </>
      )}
    </div>
  );

  return (
    <div ref={wrapRef} className="speed-popover-wrap">
      {SUPPORTS_POPOVER ? (
        <div
          ref={popoverRef}
          id={popoverId}
          {...({ popover: 'auto' } as Record<string, string>)}
          className="speed-popover"
          style={popoverStyle}
          aria-label="会话性能与速度统计"
        >
          {cardNode}
        </div>
      ) : (
        open && (
          <div
            className="speed-popover speed-popover-fallback"
            role="region"
            aria-label="会话性能与速度统计"
          >
            {cardNode}
          </div>
        )
      )}

      <button
        type="button"
        className="speed-trigger-btn"
        data-has-data={triggerHasData ? 'true' : 'false'}
        data-estimating={triggerIsEstimate ? 'true' : undefined}
        data-open={open ? 'true' : undefined}
        aria-expanded={open}
        aria-controls={SUPPORTS_POPOVER ? popoverId : undefined}
        aria-label={triggerTitle}
        title={triggerTitle}
        style={triggerStyle}
        onClick={
          SUPPORTS_POPOVER
            ? undefined
            : () => {
                setOpen((prev) => {
                  const next = !prev;
                  if (next) void fetchStats();
                  return next;
                });
              }
        }
        {...nativeTriggerAttrs}
      >
        <Gauge size={13.5} className="speed-trigger-icon" aria-hidden="true" />
        <span className="speed-trigger-text">{triggerText}</span>
      </button>
    </div>
  );
}
