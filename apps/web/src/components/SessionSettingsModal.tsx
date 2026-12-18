import { useEffect, useId, useRef, useState } from 'react';
import type {
  AgentKind,
  ApprovalMode,
  ExternalSessionBinding,
  Persona,
  Room,
  RoomContextAnalysis,
  RoomSessionStats,
  TaskStatus,
} from '@l2y/shared';
import {
  FolderOpen,
  FolderPlus,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { getRoomContext, getRoomStats } from '../api/client.js';
import {
  folderName,
  formatClockTime,
  formatDurationCompact,
  formatExactNumber,
  formatLatencyMs,
  formatPercentOneDecimal,
  formatRelativeTime,
  formatSpeedTokPerSec,
  formatTokenCount,
  formatUsdCost,
} from '../format.js';
import { AgentAvatar } from './Avatar.js';
import { ContextBreakdownCard } from './ContextBreakdownCard.js';
import { CopyButton } from './CopyButton.js';
import { Modal } from './Modal.js';

interface SessionSettingsModalProps {
  room?: Room;
  workspacePath: string;
  persona?: Persona;
  personas: Persona[];
  defaultPersonaId: string;
  approvalMode: ApprovalMode;
  refreshKey?: number;
  initialSection?: 'sessions' | 'stats' | 'config';
  onClose: () => void;
  onBind: () => void;
  onRename: (title: string) => Promise<void>;
  onSelectPersona: (personaId: string) => Promise<void> | void;
  onUpdateParticipants: (participants: AgentKind[]) => Promise<void>;
  onChangeApprovalMode: (next: ApprovalMode) => Promise<void> | void;
}

const ALL_AGENTS: readonly AgentKind[] = ['personal', 'codex', 'agy'];

const AGENT_LABELS: Record<AgentKind, string> = {
  personal: '个人助手',
  codex: 'Codex',
  agy: 'Antigravity',
};

const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  queued: '排队中',
  running: '运行中',
  waiting_approval: '待审批',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

function normalizePathForCompare(p: string): string {
  return p.trim().replace(/[\\/]+$/, '');
}

function ExternalSessionCard({
  agent,
  binding,
  currentWorkspacePath,
  codeDomId,
}: {
  agent: 'codex' | 'agy';
  binding: ExternalSessionBinding | null;
  currentWorkspacePath: string;
  codeDomId: string;
}) {
  const label = AGENT_LABELS[agent];
  const fromDifferentWorkspace =
    Boolean(binding)
    && normalizePathForCompare(binding!.workspacePath) !== normalizePathForCompare(currentWorkspacePath);

  return (
    <div className="session-id-card" data-agent={agent}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <AgentAvatar agent={agent} size={26} />
          <div className="min-w-0">
            <div className="text-[13px] font-semibold text-[var(--ink-primary)] truncate">{label}</div>
            <div className="text-[11px] font-mono text-[var(--ink-muted)]">@{agent}</div>
          </div>
        </div>
        <span className={binding ? 'status-pill good shrink-0' : 'status-pill shrink-0'}>
          <span
            className={binding ? 'presence-dot online' : 'presence-dot'}
            aria-hidden="true"
          />
          <span>{binding ? '已绑定' : '未使用'}</span>
        </span>
      </div>

      {binding ? (
        <>
          <div className="session-id-value-row">
            <code id={codeDomId} className="session-id-code" title={binding.sessionId}>
              {binding.sessionId}
            </code>
            <CopyButton targetId={codeDomId} ariaLabel={`复制 ${label} 会话 ID`} />
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-[var(--ink-muted)]">
            <span>执行 {binding.taskCount} 轮</span>
            <span title={formatClockTime(binding.lastUsedAt)}>
              最近使用 {formatRelativeTime(binding.lastUsedAt)}
            </span>
            {fromDifferentWorkspace && (
              <span
                className="session-ws-mismatch-badge"
                title={`绑定于工作区：${binding.workspacePath || '未绑定'}`}
              >
                {binding.workspacePath
                  ? `来自工作区 ${folderName(binding.workspacePath)}`
                  : '来自未绑定工作区'}
              </span>
            )}
          </div>
        </>
      ) : (
        <p className="m-0 text-[12px] leading-relaxed text-[var(--ink-muted)]">
          尚未绑定外部会话 ID，在当前会话中调用 @{agent} 后会自动记录并跨轮次续接。
        </p>
      )}
    </div>
  );
}

export function SessionSettingsModal({
  room,
  workspacePath,
  persona,
  personas,
  defaultPersonaId,
  approvalMode,
  refreshKey = 0,
  initialSection,
  onClose,
  onBind,
  onRename,
  onSelectPersona,
  onUpdateParticipants,
  onChangeApprovalMode,
}: SessionSettingsModalProps) {
  const baseId = useId();
  const codexIdDom = `${baseId}-codex-sid`;
  const agyIdDom = `${baseId}-agy-sid`;
  const roomIdDom = `${baseId}-room-id`;
  const titleInputId = `${baseId}-title`;
  const personaSelectId = `${baseId}-persona`;
  const tableCaptionId = `${baseId}-token-table`;
  const statsSectionRef = useRef<HTMLElement>(null);

  const [stats, setStats] = useState<RoomSessionStats | null>(null);
  const [contextData, setContextData] = useState<RoomContextAnalysis | null>(null);
  const [contextAgent, setContextAgent] = useState<AgentKind>('personal');
  const [loading, setLoading] = useState(Boolean(room?.id));
  const [error, setError] = useState('');
  const [manualTick, setManualTick] = useState(0);

  const [titleDraft, setTitleDraft] = useState(room?.title ?? '');
  const [savingTitle, setSavingTitle] = useState(false);
  const [savingParticipants, setSavingParticipants] = useState(false);
  const [togglingAuto, setTogglingAuto] = useState(false);
  const [configError, setConfigError] = useState('');

  useEffect(() => {
    setTitleDraft(room?.title ?? '');
  }, [room?.id, room?.title]);

  useEffect(() => {
    if (initialSection !== 'stats') return;
    const frame = window.requestAnimationFrame(() => {
      statsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [initialSection]);

  useEffect(() => {
    if (!room?.id) {
      setStats(null);
      setContextData(null);
      setLoading(false);
      setError('');
      return;
    }

    let disposed = false;
    setLoading(true);
    setError('');
    void Promise.allSettled([getRoomStats(room.id), getRoomContext(room.id)])
      .then(([statsRes, ctxRes]) => {
        if (disposed) return;
        if (statsRes.status === 'fulfilled') {
          setStats(statsRes.value);
        } else {
          setError(
            statsRes.reason instanceof Error
              ? statsRes.reason.message
              : '加载会话统计失败',
          );
        }
        if (ctxRes.status === 'fulfilled') {
          const nextCtx = ctxRes.value;
          setContextData(nextCtx);
          setContextAgent((curr) => {
            if (nextCtx.agents[curr]?.hasData) return curr;
            const firstWithData = (['agy', 'codex', 'personal'] as const).find(
              (kind) => nextCtx.agents[kind].hasData,
            );
            return firstWithData ?? curr;
          });
        }
      })
      .finally(() => {
        if (!disposed) {
          setLoading(false);
        }
      });

    return () => {
      disposed = true;
    };
  }, [room?.id, refreshKey, manualTick]);

  const activeParticipants: AgentKind[] = room?.participants?.length
    ? room.participants
    : ['personal', 'codex', 'agy'];

  const activeCodexKey = stats?.externalSessions.codex
    ? `codex:${stats.externalSessions.codex.sessionId}`
    : '';
  const activeAgyKey = stats?.externalSessions.agy
    ? `agy:${stats.externalSessions.agy.sessionId}`
    : '';
  const extraHistory = (stats?.externalSessionHistory ?? []).filter((item) => {
    const key = `${item.agent}:${item.sessionId}`;
    return key !== activeCodexKey && key !== activeAgyKey;
  });

  async function handleSaveTitle(event: React.FormEvent) {
    event.preventDefault();
    if (!room || savingTitle) return;
    const next = titleDraft.trim();
    if (!next || next === room.title) return;
    setSavingTitle(true);
    setConfigError('');
    try {
      await onRename(next);
    } catch (err) {
      setConfigError(err instanceof Error ? err.message : '重命名失败');
    } finally {
      setSavingTitle(false);
    }
  }

  async function handleToggleParticipant(agent: AgentKind) {
    if (!room || savingParticipants) return;
    const exists = activeParticipants.includes(agent);
    if (exists && activeParticipants.length <= 1) return;
    const nextSet = new Set(activeParticipants);
    if (exists) {
      nextSet.delete(agent);
    } else {
      nextSet.add(agent);
    }
    const next = ALL_AGENTS.filter((item) => nextSet.has(item));
    setSavingParticipants(true);
    setConfigError('');
    try {
      await onUpdateParticipants(next);
    } catch (err) {
      setConfigError(err instanceof Error ? err.message : '更新协作者失败');
    } finally {
      setSavingParticipants(false);
    }
  }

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
    <Modal
      title="会话设置"
      subtitle={room ? room.title : workspacePath ? `新会话 · ${folderName(workspacePath)}` : '新对话草稿'}
      className="session-settings-modal"
      onClose={onClose}
      headerExtra={
        room ? (
          <button
            type="button"
            className="btn-secondary"
            disabled={loading}
            onClick={() => setManualTick((n) => n + 1)}
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            <span>刷新</span>
          </button>
        ) : undefined
      }
    >
      <div className="session-settings-body">
        <div className="settings-section-list">
          {/* Section 1: External Session IDs */}
          <section className="settings-row">
            <div className="settings-row-head">
              <div>
                <h2 className="settings-row-title">外部会话 ID（Codex / Antigravity）</h2>
                <p className="settings-row-desc">
                  展示当前会话中 @codex 与 @agy 绑定并持续复用的底层 CLI/ACP 会话标识。
                </p>
              </div>
            </div>

            {!room ? (
              <p className="m-0 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-3 text-[12.5px] text-[var(--ink-muted)]">
                当前为草稿会话。发送消息并调用 @codex 或 @agy 后，会在此处显示绑定的外部会话 ID。
              </p>
            ) : !stats && loading ? (
              <p className="m-0 py-3 text-[12.5px] text-[var(--ink-muted)]">正在读取外部会话信息...</p>
            ) : error && !stats ? (
              <p role="alert" className="m-0 text-[12.5px]">
                {error}
              </p>
            ) : stats ? (
              <>
                <div className="session-id-grid">
                  <ExternalSessionCard
                    agent="codex"
                    binding={stats.externalSessions.codex}
                    currentWorkspacePath={workspacePath}
                    codeDomId={codexIdDom}
                  />
                  <ExternalSessionCard
                    agent="agy"
                    binding={stats.externalSessions.agy}
                    currentWorkspacePath={workspacePath}
                    codeDomId={agyIdDom}
                  />
                </div>

                {extraHistory.length > 0 && (
                  <details className="settings-disclosure">
                    <summary className="flex items-center justify-between text-[12.5px] font-semibold text-[var(--ink-primary)]">
                      <span>历史外部会话记录</span>
                      <span className="text-[11.5px] font-normal text-[var(--ink-muted)]">
                        共 {stats.externalSessionHistory.length} 条
                      </span>
                    </summary>
                    <div className="settings-list-box">
                      {stats.externalSessionHistory.map((item, idx) => {
                        const histId = `${baseId}-hist-${idx}`;
                        return (
                          <div key={`${item.agent}:${item.sessionId}`} className="settings-list-item">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="agent-tag" data-agent={item.agent}>
                                  @{item.agent}
                                </span>
                                <code id={histId} className="session-id-inline">
                                  {item.sessionId}
                                </code>
                              </div>
                              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[var(--ink-muted)]">
                                <span>{item.taskCount} 轮</span>
                                <span>最近：{formatRelativeTime(item.lastUsedAt)}</span>
                                <span className="truncate" title={item.workspacePath || '未绑定'}>
                                  工作区：{item.workspacePath ? folderName(item.workspacePath) : '未绑定'}
                                </span>
                              </div>
                            </div>
                            <CopyButton
                              targetId={histId}
                              ariaLabel={`复制历史 ${AGENT_LABELS[item.agent]} 会话 ID`}
                            />
                          </div>
                        );
                      })}
                    </div>
                  </details>
                )}
              </>
            ) : null}
          </section>

          {/* Section 2: Token Usage Statistics */}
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
                      onSelectAgent={setContextAgent}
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

          {/* Section 3: Session Configuration */}
          <section className="settings-row">
            <div className="settings-row-head">
              <div>
                <h2 className="settings-row-title">会话配置</h2>
                <p className="settings-row-desc">
                  调整当前会话的标题、绑定工作区、默认人设、参与协作者和工具审批策略。
                </p>
              </div>
            </div>

            {configError && (
              <p role="alert" className="m-0 text-[12.5px]">
                {configError}
              </p>
            )}

            <div className="session-config-list">
              <form className="session-config-item" onSubmit={(e) => void handleSaveTitle(e)}>
                <label htmlFor={titleInputId} className="session-config-label">
                  会话标题
                </label>
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <input
                    id={titleInputId}
                    className="settings-text-input"
                    maxLength={120}
                    disabled={!room || savingTitle}
                    placeholder={room ? '输入会话标题' : '发送首条消息后自动命名'}
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                  />
                  {room && (
                    <button
                      type="submit"
                      className="btn-secondary shrink-0"
                      disabled={savingTitle || !titleDraft.trim() || titleDraft.trim() === room.title}
                    >
                      {savingTitle ? '保存中...' : '保存'}
                    </button>
                  )}
                </div>
              </form>

              <div className="session-config-item">
                <span className="session-config-label">工作区目录</span>
                <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                  <span
                    className="min-w-0 truncate font-mono text-[12.5px] text-[var(--ink-secondary)]"
                    title={workspacePath || '未绑定'}
                  >
                    {workspacePath || '未绑定（纯对话模式）'}
                  </span>
                  <button
                    type="button"
                    className="btn-secondary shrink-0"
                    onClick={() => {
                      onClose();
                      onBind();
                    }}
                  >
                    {workspacePath ? <FolderOpen size={14} /> : <FolderPlus size={14} />}
                    <span>{workspacePath ? '切换目录' : '绑定工作区'}</span>
                  </button>
                </div>
              </div>

              <div className="session-config-item">
                <label htmlFor={personaSelectId} className="session-config-label">
                  默认人设
                </label>
                <div className="min-w-0 flex-1">
                  <select
                    id={personaSelectId}
                    className="settings-inline-select"
                    value={room?.defaultPersonaId ?? persona?.id ?? defaultPersonaId}
                    onChange={(e) => void onSelectPersona(e.target.value)}
                  >
                    {personas.map((item) => (
                      <option key={item.id} value={item.id}>
                        {item.name} ({item.provider} · {item.model})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="session-config-item">
                <span className="session-config-label">启用协作者</span>
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {ALL_AGENTS.map((agent) => {
                      const enabled = activeParticipants.includes(agent);
                      const isLast = enabled && activeParticipants.length <= 1;
                      return (
                        <button
                          key={agent}
                          type="button"
                          className="session-participant-pill"
                          aria-pressed={enabled}
                          disabled={!room || savingParticipants || isLast}
                          title={
                            !room
                              ? '发送首条消息创建会话后可调整'
                              : isLast
                                ? '至少保留一位协作者'
                                : enabled
                                  ? `点击停用 @${agent}`
                                  : `点击启用 @${agent}`
                          }
                          onClick={() => void handleToggleParticipant(agent)}
                        >
                          <span className="collab-dot" data-agent={agent} aria-hidden="true" />
                          <span>{AGENT_LABELS[agent]}</span>
                        </button>
                      );
                    })}
                  </div>
                  {!room && (
                    <span className="text-[11.5px] text-[var(--ink-muted)]">
                      发送首条消息创建会话后可自定义启用哪些协作者。
                    </span>
                  )}
                </div>
              </div>

              <div className="session-config-item">
                <span className="session-config-label">工具审批策略</span>
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <span className="text-[12.5px] text-[var(--ink-muted)]">
                    {workspacePath
                      ? approvalMode === 'auto'
                        ? '自动批准：当前会话的所有工具调用将直接放行'
                        : approvalMode === 'ai_guard'
                          ? 'AI 安全风控：先经千问决策模型评估（复用辅助 AI 密钥），低危放行、高危拦截、可疑转人工'
                          : '手动审批：写文件或执行命令前会请求你的确认'
                      : '绑定工作区后可配置当前会话的工具审批策略'}
                  </span>
                  <div className="flex flex-wrap gap-1.5" role="group" aria-label="工具审批策略">
                    {(
                      [
                        { value: 'manual', label: '手动审批', Icon: Shield },
                        { value: 'ai_guard', label: 'AI 安全风控', Icon: ShieldAlert },
                        { value: 'auto', label: '自动批准', Icon: ShieldCheck },
                      ] as const
                    ).map(({ value, label, Icon }) => {
                      const active = approvalMode === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          className="auto-approve-chip approval-mode-segment shrink-0"
                          data-mode={value}
                          aria-pressed={active}
                          disabled={!workspacePath || togglingAuto}
                          onClick={() => {
                            if (togglingAuto || approvalMode === value) return;
                            setTogglingAuto(true);
                            void Promise.resolve(onChangeApprovalMode(value)).finally(() => {
                              setTogglingAuto(false);
                            });
                          }}
                        >
                          <Icon size={14} />
                          <span>{label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {room && (
                <div className="session-config-item">
                  <span className="session-config-label">内部房间 ID</span>
                  <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
                    <code id={roomIdDom} className="session-id-inline">
                      {room.id}
                    </code>
                    <CopyButton targetId={roomIdDom} ariaLabel="复制内部房间 ID" />
                  </div>
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </Modal>
  );
}
