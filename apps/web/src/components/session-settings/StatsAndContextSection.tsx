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
        {error && stats && (
          <span role="alert" className="text-[12px]">
            {error}
          </span>
        )}
      </div>

      {!room ? (
        <p className="m-0 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-3 text-[12.5px] text-[var(--ink-muted)]">
          暂无 Token 消耗记录，开始对话后会按轮次实时累计。
        </p>
      ) : !stats && loading ? (
        <p className="m-0 py-3 text-[12.5px] text-[var(--ink-muted)]">正在统计 Token 用量...</p>
      ) : stats && totals ? (
        <>
          <div className="token-kpi-grid">
            <div className="token-kpi-card">
              <span className="token-kpi-label">总计 Token</span>
              <strong className="token-kpi-value" title={formatExactNumber(totals.totalTokens)}>
                {formatTokenCount(totals.totalTokens)}
              </strong>
              <span className="token-kpi-sub">{formatExactNumber(totals.totalTokens)} tokens</span>
            </div>

            <div className="token-kpi-card">
              <span className="token-kpi-label">输入 Token</span>
              <strong className="token-kpi-value" title={formatExactNumber(totals.inputTokens)}>
                {formatTokenCount(totals.inputTokens)}
              </strong>
              <span className="token-kpi-sub">
                {perf?.cacheHitPercent !== undefined
                  ? `缓存命中 ${formatPercentOneDecimal(perf.cacheHitPercent)} · 读取 ${formatTokenCount(totals.cachedInputTokens)}`
                  : cacheHitPct > 0
                    ? `缓存命中 ${cacheHitPct}% · 读取 ${formatTokenCount(totals.cachedInputTokens)}`
                    : `含缓存读取 ${formatTokenCount(totals.cachedInputTokens)}`}
              </span>
            </div>

            <div className="token-kpi-card">
              <span className="token-kpi-label">输出 Token</span>
              <strong className="token-kpi-value" title={formatExactNumber(totals.outputTokens)}>
                {formatTokenCount(totals.outputTokens)}
              </strong>
              <span className="token-kpi-sub">
                {totals.reasoningTokens > 0
                  ? `含思考 ${formatTokenCount(totals.reasoningTokens)}`
                  : '文本与工具输出'}
              </span>
            </div>

            <div className="token-kpi-card">
              <span className="token-kpi-label">轮次 / 步数</span>
              <strong className="token-kpi-value">
                {perf && (hasMeasuredPerf || perf.stepCount > 0)
                  ? `${perf.turnCount} / ${perf.stepCount}`
                  : `${totals.taskCount} / —`}
              </strong>
              <span className="token-kpi-sub">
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

            <div className="token-kpi-card">
              <span className="token-kpi-label">平均速度</span>
              <strong className="token-kpi-value">
                {formatSpeedTokPerSec(perf?.averageSpeedTokPerSec)}
              </strong>
              <span className="token-kpi-sub">
                {perf?.peakRequestSpeedTokPerSec !== undefined
                  ? `峰值 ${formatSpeedTokPerSec(perf.peakRequestSpeedTokPerSec)} · 最新 ${formatSpeedTokPerSec(perf.latestSpeedTokPerSec)}`
                  : '完成新任务后显示实测速率'}
              </span>
            </div>

            <div className="token-kpi-card">
              <span className="token-kpi-label">等效 API 费用</span>
              <strong className="token-kpi-value">
                {formatUsdCost(perf?.apiEquivalentUsd)}
              </strong>
              <span className="token-kpi-sub">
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

            <div className="token-kpi-card">
              <span className="token-kpi-label">模型耗时</span>
              <strong className="token-kpi-value">
                {hasMeasuredPerf ? formatDurationCompact(perf!.modelTimeMs) : '—'}
              </strong>
              <span className="token-kpi-sub">
                {hasMeasuredPerf
                  ? `纯吐字 ${formatDurationCompact(perf!.decodeTimeMs)} · 工具 ${formatDurationCompact(perf!.toolTimeMs)}`
                  : '暂无耗时记录'}
              </span>
            </div>

            <div className="token-kpi-card">
              <span className="token-kpi-label">首字延迟</span>
              <strong className="token-kpi-value">
                {formatLatencyMs(perf?.averageFirstTokenMs ?? perf?.latestFirstTokenMs)}
              </strong>
              <span className="token-kpi-sub">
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
            <div className="session-context-panel">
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
            className="token-table-wrap"
          >
            <table className="token-table">
              <caption id={tableCaptionId} className="sr-only">
                按智能体统计的 Token 消耗与生成性能明细
              </caption>
              <thead>
                <tr>
                  <th scope="col">智能体</th>
                  <th scope="col">轮次 / 步</th>
                  <th scope="col">总 Token</th>
                  <th scope="col">缓存命中</th>
                  <th scope="col">平均速度</th>
                  <th scope="col">峰值速度</th>
                  <th scope="col">模型 / 工具耗时</th>
                  <th scope="col">等效费用</th>
                </tr>
              </thead>
              <tbody>
                {stats.byAgent.map((entry) => {
                  const agentPerf = entry.performance;
                  const agentHasMeasured = Boolean(
                    agentPerf && (agentPerf.measuredTaskCount > 0 || agentPerf.modelTimeMs > 0 || agentPerf.toolTimeMs > 0),
                  );
                  const agentHasSteps = Boolean(
                    agentPerf && (agentHasMeasured || agentPerf.stepCount > 0),
                  );
                  return (
                    <tr key={entry.agent}>
                      <th scope="row">
                        <div className="flex items-center gap-2">
                          <span className="agent-tag" data-agent={entry.agent}>
                            @{entry.agent}
                          </span>
                          <span className="text-[12.5px] font-medium text-[var(--ink-primary)]">
                            {AGENT_LABELS[entry.agent]}
                          </span>
                        </div>
                      </th>
                      <td>
                        {agentHasSteps
                          ? `${agentPerf!.turnCount} / ${agentPerf!.stepCount}`
                          : `${entry.recordedTaskCount}/${entry.taskCount}`}
                      </td>
                      <td
                        className="font-semibold text-[var(--ink-primary)]"
                        title={`输入 ${formatExactNumber(entry.inputTokens)} · 缓存 ${formatExactNumber(entry.cachedInputTokens)} · 输出 ${formatExactNumber(entry.outputTokens)} · 总计 ${formatExactNumber(entry.totalTokens)}`}
                      >
                        {formatTokenCount(entry.totalTokens)}
                      </td>
                      <td>{formatPercentOneDecimal(agentPerf?.cacheHitPercent)}</td>
                      <td>{formatSpeedTokPerSec(agentPerf?.averageSpeedTokPerSec)}</td>
                      <td>{formatSpeedTokPerSec(agentPerf?.peakRequestSpeedTokPerSec)}</td>
                      <td>
                        {agentHasMeasured
                          ? `${formatDurationCompact(agentPerf!.modelTimeMs)} / ${formatDurationCompact(agentPerf!.toolTimeMs)}`
                          : '—'}
                      </td>
                      <td>{formatUsdCost(agentPerf?.apiEquivalentUsd)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {stats.recentTasks.length > 0 && (
            <details className="settings-disclosure">
              <summary className="flex items-center justify-between text-[12.5px] font-semibold text-[var(--ink-primary)]">
                <span>最近任务明细</span>
                <span className="text-[11.5px] font-normal text-[var(--ink-muted)]">
                  最近 {stats.recentTasks.length} 轮
                </span>
              </summary>
              <div className="settings-list-box">
                {stats.recentTasks.map((task) => (
                  <div key={task.taskId} className="settings-list-item">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="font-mono text-[11.5px] text-[var(--ink-muted)]">
                          #{task.round}
                        </span>
                        <span className="agent-tag" data-agent={task.agent}>
                          @{task.agent}
                        </span>
                        <span className="text-[11.5px] text-[var(--ink-secondary)]">
                          {TASK_STATUS_LABELS[task.status] ?? task.status}
                        </span>
                        <span className="text-[11px] text-[var(--ink-muted)]">
                          {formatClockTime(task.startedAt)}
                        </span>
                        {task.model && (
                          <span className="context-model-badge" title={task.model}>
                            {task.model}
                          </span>
                        )}
                      </div>
                      {task.telemetry && (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px] text-[var(--ink-muted)] tabular-nums">
                          <span className="text-[var(--good)] font-medium">
                            {formatSpeedTokPerSec(task.telemetry.latestSpeedTokPerSec)}
                          </span>
                          <span>{task.telemetry.stepCount} 步</span>
                          <span>模型 {formatDurationCompact(task.telemetry.modelTimeMs)}</span>
                          <span>工具 {formatDurationCompact(task.telemetry.toolTimeMs)}</span>
                          <span>首字 {formatLatencyMs(task.telemetry.firstTokenMs)}</span>
                          {task.estimatedCostUsd !== undefined && (
                            <span>{formatUsdCost(task.estimatedCostUsd)}</span>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="shrink-0 font-mono text-[11.5px] text-[var(--ink-primary)] tabular-nums">
                      {task.usage ? (
                        <span
                          title={`输入 ${formatExactNumber(task.usage.inputTokens)} · 输出 ${formatExactNumber(task.usage.outputTokens)} · 总计 ${formatExactNumber(task.usage.totalTokens)}`}
                        >
                          {formatTokenCount(task.usage.inputTokens)} /{' '}
                          {formatTokenCount(task.usage.outputTokens)} ·{' '}
                          <strong>{formatTokenCount(task.usage.totalTokens)}</strong>
                        </span>
                      ) : (
                        <span className="text-[var(--ink-muted)]">无记录</span>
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
