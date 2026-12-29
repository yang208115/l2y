import type { RefObject } from 'react';
import type {
  AgentKind,
  Room,
  RoomContextAnalysis,
  RoomSessionStats,
} from '@l2y/shared';
import {
  formatClockTime,
  formatDurationCompact,
  formatExactNumber,
  formatLatencyMs,
  formatPercentOneDecimal,
  formatSpeedTokPerSec,
  formatTokenCount,
  formatUsdCost,
} from '../../format.js';
import { BarChart3 } from 'lucide-react';
import { ContextBreakdownCard } from '../ContextBreakdownCard.js';
import { AGENT_LABELS, TASK_STATUS_LABELS } from './helpers.js';

export function StatsAndContextSection({
  statsSectionRef,
  room,
  stats,
  contextData,
  contextAgent,
  onSelectContextAgent,
  activeParticipants,
  loading,
  error,
  tableCaptionId,
  onOpenGlobalStats,
}: {
  statsSectionRef: RefObject<HTMLElement | null>;
  room?: Room;
  stats: RoomSessionStats | null;
  contextData: RoomContextAnalysis | null;
  contextAgent: AgentKind;
  onSelectContextAgent: (agent: AgentKind) => void;
  activeParticipants: AgentKind[];
  loading: boolean;
  error: string;
  tableCaptionId: string;
  onOpenGlobalStats?: () => void;
}) {
  const totals = stats?.totals;
  const perf = totals?.performance;
  const hasMeasuredPerf = Boolean(
    perf && (perf.measuredTaskCount > 0 || perf.modelTimeMs > 0 || perf.toolTimeMs > 0),
  );
  const cacheHitPct =
    totals && totals.inputTokens > 0 && totals.cachedInputTokens > 0
      ? Math.round((totals.cachedInputTokens / totals.inputTokens) * 100)
      : 0;
  const unrecordedCount = totals ? Math.max(0, totals.taskCount - totals.recordedTaskCount) : 0;

  return (
    <section ref={statsSectionRef} className="settings-row">
      <div className="settings-row-head">
        <div>
          <h2 className="settings-row-title">Token 与性能统计</h2>
          <p className="settings-row-desc">
            汇总当前会话内个人助手、Codex 与 Antigravity 的消耗、纯生成速度、耗时、首字延迟与等效费用。
          </p>
        </div>
        <div className="flex items-center gap-2">
          {error && stats && (
            <span role="alert" className="text-[12px]">
              {error}
            </span>
          )}
          {onOpenGlobalStats && (
            <button
              type="button"
              className="btn-secondary shrink-0 px-2.5 py-1 text-[12px]"
              onClick={onOpenGlobalStats}
            >
              <BarChart3 size={13} aria-hidden="true" />
              <span>查看全局统计</span>
            </button>
          )}
        </div>
      </div>

      {!room ? (
        <p className="m-0 rounded-[10px] border border-border bg-canvas px-3.5 py-3 text-[12.5px] text-ink-muted">
          暂无 Token 消耗记录，开始对话后会按轮次实时累计。
        </p>
      ) : !stats && loading ? (
        <p className="m-0 py-3 text-[12.5px] text-ink-muted">正在统计 Token 用量...</p>
      ) : stats && totals ? (
        <>
          <div className="grid grid-cols-4 gap-[10px] max-[639px]:grid-cols-2">
            <div
              className="flex min-w-0 flex-col gap-[3px] rounded-[10px] border border-border bg-canvas px-3 py-[11px]"
              title="多步模型请求累计消耗（含缓存读取），并非当前上下文窗口大小"
            >
              <span className="text-[11.5px] font-[550] text-ink-muted">总计 Token</span>
              <strong
                className="text-[19px] font-bold tracking-[-0.02em] tabular-nums text-ink-primary"
                title={`累计消耗 ${formatExactNumber(totals.totalTokens)} tokens（多步请求叠加，含缓存读取）`}
              >
                {formatTokenCount(totals.totalTokens)}
              </strong>
              <span className="truncate text-[11px] tabular-nums text-ink-muted">
                累计 {formatExactNumber(totals.totalTokens)} tokens
              </span>
            </div>

            <div className="flex min-w-0 flex-col gap-[3px] rounded-[10px] border border-border bg-canvas px-3 py-[11px]">
              <span className="text-[11.5px] font-[550] text-ink-muted">输入 Token</span>
              <strong
                className="text-[19px] font-bold tracking-[-0.02em] tabular-nums text-ink-primary"
                title={formatExactNumber(totals.inputTokens)}
              >
                {formatTokenCount(totals.inputTokens)}
              </strong>
              <span className="truncate text-[11px] tabular-nums text-ink-muted">
                {perf?.cacheHitPercent !== undefined
                  ? `缓存命中 ${formatPercentOneDecimal(perf.cacheHitPercent)} · 读取 ${formatTokenCount(totals.cachedInputTokens)}`
                  : cacheHitPct > 0
                    ? `缓存命中 ${cacheHitPct}% · 读取 ${formatTokenCount(totals.cachedInputTokens)}`
                    : `含缓存读取 ${formatTokenCount(totals.cachedInputTokens)}`}
              </span>
            </div>

            <div className="flex min-w-0 flex-col gap-[3px] rounded-[10px] border border-border bg-canvas px-3 py-[11px]">
              <span className="text-[11.5px] font-[550] text-ink-muted">输出 Token</span>
              <strong
                className="text-[19px] font-bold tracking-[-0.02em] tabular-nums text-ink-primary"
                title={formatExactNumber(totals.outputTokens)}
              >
                {formatTokenCount(totals.outputTokens)}
              </strong>
              <span className="truncate text-[11px] tabular-nums text-ink-muted">
                {totals.reasoningTokens > 0
                  ? `含思考 ${formatTokenCount(totals.reasoningTokens)}`
                  : '文本与工具输出'}
              </span>
            </div>

            <div className="flex min-w-0 flex-col gap-[3px] rounded-[10px] border border-border bg-canvas px-3 py-[11px]">
              <span className="text-[11.5px] font-[550] text-ink-muted">轮次 / 步数</span>
              <strong className="text-[19px] font-bold tracking-[-0.02em] tabular-nums text-ink-primary">
                {perf && (hasMeasuredPerf || perf.stepCount > 0)
                  ? `${perf.turnCount} / ${perf.stepCount}`
                  : `${totals.taskCount} / —`}
              </strong>
              <span className="truncate text-[11px] tabular-nums text-ink-muted">
                {totals.taskCount === 0
                  ? '暂无任务记录'
                  : hasMeasuredPerf
                    ? `已记录 ${perf!.measuredTaskCount} 轮耗时明细`
                    : perf && perf.stepCount > 0
                      ? `已解析 ${perf.stepCount} 步模型调用`
                      : unrecordedCount > 0
                        ? `${unrecordedCount} 轮早期任务无记录`
                        : '早期任务无步数明细'}
              </span>
            </div>

            <div className="flex min-w-0 flex-col gap-[3px] rounded-[10px] border border-border bg-canvas px-3 py-[11px]">
              <span className="text-[11.5px] font-[550] text-ink-muted">平均速度</span>
              <strong className="text-[19px] font-bold tracking-[-0.02em] tabular-nums text-ink-primary">
                {formatSpeedTokPerSec(perf?.averageSpeedTokPerSec)}
              </strong>
              <span className="truncate text-[11px] tabular-nums text-ink-muted">
                {perf?.peakRequestSpeedTokPerSec !== undefined
                  ? `峰值 ${formatSpeedTokPerSec(perf.peakRequestSpeedTokPerSec)} · 最新 ${formatSpeedTokPerSec(perf.latestSpeedTokPerSec)}`
                  : '完成新任务后显示实测速率'}
              </span>
            </div>

            <div className="flex min-w-0 flex-col gap-[3px] rounded-[10px] border border-border bg-canvas px-3 py-[11px]">
              <span className="text-[11.5px] font-[550] text-ink-muted">等效 API 费用</span>
              <strong className="text-[19px] font-bold tracking-[-0.02em] tabular-nums text-ink-primary">
                {formatUsdCost(perf?.apiEquivalentUsd)}
              </strong>
              <span className="truncate text-[11px] tabular-nums text-ink-muted">
                {perf && perf.pricedTaskCount > 0
                  ? [
                      `按内置费率估算 ${perf.pricedTaskCount} 项`,
                      perf.cacheSavingsUsd && perf.cacheSavingsUsd > 0
                        ? `缓存节省 ${formatUsdCost(perf.cacheSavingsUsd)}`
                        : undefined,
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : '未知模型费率'}
              </span>
            </div>

            <div className="flex min-w-0 flex-col gap-[3px] rounded-[10px] border border-border bg-canvas px-3 py-[11px]">
              <span className="text-[11.5px] font-[550] text-ink-muted">模型耗时</span>
              <strong className="text-[19px] font-bold tracking-[-0.02em] tabular-nums text-ink-primary">
                {hasMeasuredPerf ? formatDurationCompact(perf!.modelTimeMs) : '—'}
              </strong>
              <span className="truncate text-[11px] tabular-nums text-ink-muted">
                {hasMeasuredPerf
                  ? `纯吐字 ${formatDurationCompact(perf!.decodeTimeMs)} · 工具 ${formatDurationCompact(perf!.toolTimeMs)}`
                  : '暂无耗时记录'}
              </span>
            </div>

            <div className="flex min-w-0 flex-col gap-[3px] rounded-[10px] border border-border bg-canvas px-3 py-[11px]">
              <span className="text-[11.5px] font-[550] text-ink-muted">首字延迟</span>
              <strong className="text-[19px] font-bold tracking-[-0.02em] tabular-nums text-ink-primary">
                {formatLatencyMs(perf?.averageFirstTokenMs ?? perf?.latestFirstTokenMs)}
              </strong>
              <span className="truncate text-[11px] tabular-nums text-ink-muted">
                {perf?.p50FirstTokenMs !== undefined || perf?.p90FirstTokenMs !== undefined
                  ? [
                      perf.p50FirstTokenMs !== undefined ? `P50 ${formatLatencyMs(perf.p50FirstTokenMs)}` : undefined,
                      perf.p90FirstTokenMs !== undefined ? `P90 ${formatLatencyMs(perf.p90FirstTokenMs)}` : undefined,
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : perf?.latestFirstTokenMs !== undefined
                    ? `最近 ${formatLatencyMs(perf.latestFirstTokenMs)}`
                    : '等待首 Token 延迟数据'}
              </span>
            </div>
          </div>

          {contextData && (
            <div className="w-full">
              <ContextBreakdownCard
                analysis={contextData.agents[contextAgent]}
                allAgents={contextData.agents}
                participants={activeParticipants}
                selectedAgent={contextAgent}
                onSelectAgent={onSelectContextAgent}
                loading={loading}
                compact
              />
            </div>
          )}

          <div
            tabIndex={0}
            role="region"
            aria-labelledby={tableCaptionId}
            className="max-h-[min(360px,60dvh)] max-w-full overflow-auto rounded-[10px] border border-border bg-canvas @container/tokentbl"
          >
            <table className="w-full border-separate border-spacing-0 text-[12.5px] tabular-nums @max-[560px]/tokentbl:block">
              <caption id={tableCaptionId} className="sr-only">
                按智能体统计的 Token 消耗与生成性能明细
              </caption>
              <thead className="sticky top-0 z-[2] @max-[560px]/tokentbl:hidden">
                <tr>
                  <th
                    scope="col"
                    className="border-b border-border bg-subtle px-3 py-[9px] text-left text-[11.5px] font-semibold whitespace-nowrap text-ink-muted"
                  >
                    智能体
                  </th>
                  <th
                    scope="col"
                    className="border-b border-border bg-subtle px-3 py-[9px] text-right text-[11.5px] font-semibold whitespace-nowrap text-ink-muted"
                  >
                    轮次 / 步
                  </th>
                  <th
                    scope="col"
                    className="border-b border-border bg-subtle px-3 py-[9px] text-right text-[11.5px] font-semibold whitespace-nowrap text-ink-muted"
                  >
                    总 Token
                  </th>
                  <th
                    scope="col"
                    className="border-b border-border bg-subtle px-3 py-[9px] text-right text-[11.5px] font-semibold whitespace-nowrap text-ink-muted"
                  >
                    缓存命中
                  </th>
                  <th
                    scope="col"
                    className="border-b border-border bg-subtle px-3 py-[9px] text-right text-[11.5px] font-semibold whitespace-nowrap text-ink-muted"
                  >
                    平均速度
                  </th>
                  <th
                    scope="col"
                    className="border-b border-border bg-subtle px-3 py-[9px] text-right text-[11.5px] font-semibold whitespace-nowrap text-ink-muted"
                  >
                    峰值速度
                  </th>
                  <th
                    scope="col"
                    className="border-b border-border bg-subtle px-3 py-[9px] text-right text-[11.5px] font-semibold whitespace-nowrap text-ink-muted"
                  >
                    模型 / 工具耗时
                  </th>
                  <th
                    scope="col"
                    className="border-b border-border bg-subtle px-3 py-[9px] text-right text-[11.5px] font-semibold whitespace-nowrap text-ink-muted"
                  >
                    等效费用
                  </th>
                </tr>
              </thead>
              <tbody className="@max-[560px]/tokentbl:flex @max-[560px]/tokentbl:flex-col @max-[560px]/tokentbl:gap-2 @max-[560px]/tokentbl:p-2">
                {stats.byAgent.map((entry) => {
                  const agentPerf = entry.performance;
                  const agentHasMeasured = Boolean(
                    agentPerf && (agentPerf.measuredTaskCount > 0 || agentPerf.modelTimeMs > 0 || agentPerf.toolTimeMs > 0),
                  );
                  const agentHasSteps = Boolean(
                    agentPerf && (agentHasMeasured || agentPerf.stepCount > 0),
                  );
                  const cellCls =
                    'border-b border-border px-3 py-[9px] text-right whitespace-nowrap group-last/tr:border-b-0 @max-[560px]/tokentbl:flex @max-[560px]/tokentbl:items-center @max-[560px]/tokentbl:justify-between @max-[560px]/tokentbl:gap-3 @max-[560px]/tokentbl:px-[11px] @max-[560px]/tokentbl:py-[7px] @max-[560px]/tokentbl:text-right @max-[560px]/tokentbl:before:font-medium @max-[560px]/tokentbl:before:text-ink-muted @max-[560px]/tokentbl:before:content-[attr(data-label)]';
                  return (
                    <tr
                      key={entry.agent}
                      className="group/tr @max-[560px]/tokentbl:block @max-[560px]/tokentbl:overflow-hidden @max-[560px]/tokentbl:rounded-[9px] @max-[560px]/tokentbl:border @max-[560px]/tokentbl:border-border @max-[560px]/tokentbl:bg-surface"
                    >
                      <th
                        scope="row"
                        className="sticky left-0 z-[1] border-b border-border bg-canvas px-3 py-[9px] text-left font-medium whitespace-nowrap group-last/tr:border-b-0 @max-[560px]/tokentbl:top-0 @max-[560px]/tokentbl:left-auto @max-[560px]/tokentbl:z-[2] @max-[560px]/tokentbl:block @max-[560px]/tokentbl:border-b @max-[560px]/tokentbl:border-border @max-[560px]/tokentbl:bg-subtle @max-[560px]/tokentbl:px-[11px] @max-[560px]/tokentbl:py-2"
                      >
                        <div className="flex items-center gap-2">
                          <span className="agent-tag" data-agent={entry.agent}>
                            @{entry.agent}
                          </span>
                          <span className="text-[12.5px] font-medium text-ink-primary">
                            {AGENT_LABELS[entry.agent]}
                          </span>
                        </div>
                      </th>
                      <td data-label="轮次 / 步：" className={cellCls}>
                        {agentHasSteps
                          ? `${agentPerf!.turnCount} / ${agentPerf!.stepCount}`
                          : `${entry.recordedTaskCount}/${entry.taskCount}`}
                      </td>
                      <td
                        data-label="总 Token："
                        className={`${cellCls} font-semibold text-ink-primary`}
                        title={`输入 ${formatExactNumber(entry.inputTokens)} · 缓存 ${formatExactNumber(entry.cachedInputTokens)} · 输出 ${formatExactNumber(entry.outputTokens)} · 总计 ${formatExactNumber(entry.totalTokens)}`}
                      >
                        {formatTokenCount(entry.totalTokens)}
                      </td>
                      <td data-label="缓存命中：" className={cellCls}>
                        {formatPercentOneDecimal(agentPerf?.cacheHitPercent)}
                      </td>
                      <td data-label="平均速度：" className={cellCls}>
                        {formatSpeedTokPerSec(agentPerf?.averageSpeedTokPerSec)}
                      </td>
                      <td data-label="峰值速度：" className={cellCls}>
                        {formatSpeedTokPerSec(agentPerf?.peakRequestSpeedTokPerSec)}
                      </td>
                      <td data-label="模型 / 工具耗时：" className={cellCls}>
                        {agentHasMeasured
                          ? `${formatDurationCompact(agentPerf!.modelTimeMs)} / ${formatDurationCompact(agentPerf!.toolTimeMs)}`
                          : '—'}
                      </td>
                      <td data-label="等效费用：" className={cellCls}>
                        {formatUsdCost(agentPerf?.apiEquivalentUsd)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {stats.recentTasks.length > 0 && (
            <details className="settings-disclosure">
              <summary className="flex items-center justify-between text-[12.5px] font-semibold text-ink-primary">
                <span>最近任务明细</span>
                <span className="text-[11.5px] font-normal text-ink-muted">
                  最近 {stats.recentTasks.length} 轮
                </span>
              </summary>
              <div className="settings-list-box">
                {stats.recentTasks.map((task) => (
                  <div key={task.taskId} className="settings-list-item">
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="font-mono text-[11.5px] text-ink-muted">
                          #{task.round}
                        </span>
                        <span className="agent-tag" data-agent={task.agent}>
                          @{task.agent}
                        </span>
                        <span className="text-[11.5px] text-ink-secondary">
                          {TASK_STATUS_LABELS[task.status] ?? task.status}
                        </span>
                        <span className="text-[11px] text-ink-muted">
                          {formatClockTime(task.startedAt)}
                        </span>
                        {task.model && (
                          <span
                            className="max-w-[165px] truncate rounded-[5px] bg-[light-dark(rgba(43,35,25,0.06),rgba(255,255,255,0.08))] px-1.5 py-[1px] font-mono text-[11px] text-ink-secondary"
                            title={task.model}
                          >
                            {task.model}
                          </span>
                        )}
                      </div>
                      {task.telemetry && (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] tabular-nums text-ink-muted">
                          <span className="font-medium text-good">
                            {formatSpeedTokPerSec(task.telemetry.latestSpeedTokPerSec)}
                          </span>
                          <span>{task.telemetry.stepCount} 步</span>
                          <span>模型 {formatDurationCompact(task.telemetry.modelTimeMs)}</span>
                          <span>工具 {formatDurationCompact(task.telemetry.toolTimeMs)}</span>
                          <span>首字 {formatLatencyMs(task.telemetry.firstTokenMs)}</span>
                          {task.usage?.cachedInputTokens !== undefined && task.usage.cachedInputTokens > 0 && task.usage.inputTokens > 0 && (
                            <span>缓存 {Math.round((task.usage.cachedInputTokens / task.usage.inputTokens) * 100)}%</span>
                          )}
                          {task.usage?.contextUsed !== undefined && task.usage.contextUsed > 0 && (
                            <span>上下文 {formatTokenCount(task.usage.contextUsed)}</span>
                          )}
                          {task.estimatedCostUsd !== undefined && (
                            <span>{formatUsdCost(task.estimatedCostUsd)}</span>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="shrink-0 font-mono text-[11.5px] tabular-nums text-ink-primary">
                      {task.usage ? (
                        <span
                          title={`累计输入 ${formatExactNumber(task.usage.inputTokens)}（缓存读 ${formatExactNumber(task.usage.cachedInputTokens ?? 0)}）| 累计输出 ${formatExactNumber(task.usage.outputTokens)} | 累计总计 ${formatExactNumber(task.usage.totalTokens)}`}
                        >
                          {formatTokenCount(task.usage.inputTokens)} /{' '}
                          {formatTokenCount(task.usage.outputTokens)} ·{' '}
                          <strong>{formatTokenCount(task.usage.totalTokens)}</strong>
                        </span>
                      ) : (
                        <span className="text-ink-muted">无记录</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </details>
          )}
        </>
      ) : null}
    </section>
  );
}
