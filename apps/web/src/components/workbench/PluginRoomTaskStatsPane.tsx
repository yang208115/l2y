import { useCallback, useEffect, useState } from 'react';
import type {
  PluginRoomTaskStatsSnapshot,
  ResolvedPluginPanel,
  TaskStatus,
} from '@l2y/shared';
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Clock,
  Loader2,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import {
  getPluginPanelSnapshot,
  subscribePluginPanelEvents,
} from '../../api/client.js';
import { formatDurationCompact, formatLatencyMs, formatTokenCount } from '../../format.js';
import { applyPluginRoomEvent } from './registry.js';

function statusMeta(status: TaskStatus): { label: string; className: string } {
  switch (status) {
    case 'running':
      return { label: '运行中', className: 'text-[var(--accent-ink)] bg-[var(--accent-soft)]' };
    case 'waiting_approval':
      return { label: '待审批', className: 'text-amber-600 dark:text-amber-400 bg-amber-500/10' };
    case 'queued':
      return { label: '排队中', className: 'text-[var(--ink-secondary)] bg-[var(--bg-subtle)]' };
    case 'completed':
      return { label: '已完成', className: 'text-emerald-600 dark:text-emerald-400 bg-emerald-500/10' };
    case 'failed':
      return { label: '失败', className: 'text-[var(--danger)] bg-[var(--danger)]/10' };
    case 'cancelled':
    default:
      return { label: '已取消', className: 'text-[var(--ink-muted)] bg-[var(--bg-subtle)]' };
  }
}

interface Props {
  panel: ResolvedPluginPanel;
  roomId?: string;
  workspacePath: string;
  visible: boolean;
  onOpenPluginSettings?: () => void;
}

export function PluginRoomTaskStatsPane({
  panel,
  roomId,
  workspacePath,
  visible,
  onOpenPluginSettings,
}: Props) {
  const [snapshot, setSnapshot] = useState<PluginRoomTaskStatsSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState('');
  const [overflowNotice, setOverflowNotice] = useState(0);
  const [refreshSeq, setRefreshSeq] = useState(0);

  const grantedKey = panel.grantedEvents.slice().sort().join(',');
  const hasLifecycle = panel.grantedEvents.includes('task_lifecycle');
  const hasUsage = panel.grantedEvents.includes('task_usage');

  const resyncSnapshot = useCallback(async () => {
    if (!roomId || !workspacePath.trim() || panel.grantedEvents.length === 0) return;
    setLoading(true);
    setError('');
    try {
      const res = await getPluginPanelSnapshot(panel.pluginId, panel.panelId, roomId);
      setSnapshot(res.snapshot);
      setOverflowNotice(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : '刷新任务统计失败');
    } finally {
      setLoading(false);
    }
  }, [roomId, workspacePath, panel.pluginId, panel.panelId, panel.grantedEvents.length]);

  useEffect(() => {
    setSnapshot(null);
    setConnected(false);
    setError('');
    setOverflowNotice(0);

    if (!roomId || !workspacePath.trim() || panel.grantedEvents.length === 0) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    let disposeStream: (() => void) | undefined;

    setLoading(true);
    void getPluginPanelSnapshot(panel.pluginId, panel.panelId, roomId)
      .then((res) => {
        if (cancelled) return;
        setSnapshot(res.snapshot);
        setLoading(false);
        setConnected(true);

        disposeStream = subscribePluginPanelEvents(
          panel.pluginId,
          panel.panelId,
          roomId,
          (event) => {
            if (cancelled) return;
            if (event.type === 'overflow') {
              setOverflowNotice((prev) => prev + event.droppedCount);
              void getPluginPanelSnapshot(panel.pluginId, panel.panelId, roomId)
                .then((fresh) => {
                  if (!cancelled) setSnapshot(fresh.snapshot);
                })
                .catch(() => {});
              return;
            }
            setSnapshot((prev) => applyPluginRoomEvent(prev, event).snapshot);
          },
          () => {
            if (cancelled) return;
            setConnected(false);
          },
        );
      })
      .catch((err) => {
        if (cancelled) return;
        setLoading(false);
        setConnected(false);
        setError(err instanceof Error ? err.message : '读取插件面板数据失败');
      });

    return () => {
      cancelled = true;
      setConnected(false);
      disposeStream?.();
    };
  }, [roomId, workspacePath, panel.pluginId, panel.panelId, grantedKey, refreshSeq]);

  if (!roomId || !workspacePath.trim()) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-7 text-center">
        <BarChart3 size={26} className="text-[var(--wb-muted)]" />
        <div className="text-[13.5px] font-semibold text-[var(--wb-ink)]">请先进入已绑定工作区的房间</div>
        <p className="m-0 max-w-[320px] text-[12.5px] leading-[1.55] text-[var(--wb-muted)]">
          宿主渲染的「{panel.title}」仅展示当前房间的任务摘要，切换房间时会自动释放订阅。
        </p>
      </div>
    );
  }

  if (panel.grantedEvents.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-7 text-center">
        <ShieldAlert size={26} className="text-[var(--wb-muted)]" />
        <div className="text-[13.5px] font-semibold text-[var(--wb-ink)]">尚未授予事件订阅权限</div>
        <p className="m-0 max-w-[320px] text-[12.5px] leading-[1.55] text-[var(--wb-muted)]">
          插件「{panel.pluginName}」未获当前工作区的房间事件摘要授权，不会拉取或订阅任何数据。
        </p>
        {onOpenPluginSettings && (
          <button type="button" className="btn-secondary" onClick={onOpenPluginSettings}>
            前往插件设置授权
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-visible={visible ? 'true' : 'false'}>
      <header className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-surface)_55%,var(--wb-bg))] px-3">
        <div className="flex min-w-0 items-center gap-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--ink-primary)]">
            <BarChart3 size={13.5} />
            <span>{panel.title}</span>
          </span>
          <span className="status-pill">插件 · {panel.pluginName}</span>
          <span className="status-pill" title="实时事件摘要连接状态">
            <Activity size={10} className={connected ? 'text-emerald-500' : 'text-[var(--ink-muted)]'} />
            <span>{connected ? '实时订阅' : '未连接'}</span>
          </span>
          {hasLifecycle && <span className="status-pill">状态与耗时</span>}
          {hasUsage && <span className="status-pill">Token 用量</span>}
        </div>
        <div className="inline-flex shrink-0 items-center gap-1">
          <button
            type="button"
            className="wb-icon-btn"
            title="重新同步统计"
            aria-label="重新同步统计"
            disabled={loading}
            onClick={() => {
              if (connected) void resyncSnapshot();
              else setRefreshSeq((n) => n + 1);
            }}
          >
            <RefreshCw size={14} className={loading ? 'spin' : undefined} />
          </button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-auto p-3.5">
        {overflowNotice > 0 && (
          <div className="mb-3 flex items-center gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[12px] text-[var(--ink-primary)]">
            <AlertTriangle size={13} className="shrink-0 text-amber-500" />
            <span>慢消费者保护触发，已丢弃 {overflowNotice} 条中间摘要并自动重新同步。</span>
          </div>
        )}

        {error && (
          <div className="mb-3 rounded-lg border border-[var(--danger)]/35 bg-[var(--danger)]/10 px-3 py-2 text-[12px] text-[var(--danger)]">
            {error}
          </div>
        )}

        {loading && !snapshot ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-7 text-center">
            <Loader2 size={20} className="spin text-[var(--wb-muted)]" />
            <div className="m-0 max-w-[320px] text-[12.5px] leading-[1.55] text-[var(--wb-muted)]">正在加载本房间任务摘要...</div>
          </div>
        ) : snapshot ? (
          <div className="grid gap-3.5">
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] p-2.5">
                <div className="text-[11px] text-[var(--ink-muted)]">任务总数</div>
                <div className="mt-1 text-[16px] font-semibold text-[var(--ink-primary)]">
                  {snapshot.totals.taskCount}
                </div>
              </div>

              {hasLifecycle && (
                <>
                  <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] p-2.5">
                    <div className="text-[11px] text-[var(--ink-muted)]">完成 / 失败 / 进行中</div>
                    <div className="mt-1 text-[14px] font-semibold text-[var(--ink-primary)]">
                      {snapshot.totals.completedCount ?? 0} / {snapshot.totals.failedCount ?? 0} /{' '}
                      {snapshot.totals.activeCount ?? 0}
                    </div>
                  </div>
                  <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] p-2.5">
                    <div className="text-[11px] text-[var(--ink-muted)]">累计总耗时</div>
                    <div className="mt-1 text-[15px] font-semibold text-[var(--ink-primary)]">
                      {formatDurationCompact(snapshot.totals.totalDurationMs ?? 0)}
                    </div>
                  </div>
                </>
              )}

              {hasUsage && (
                <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] p-2.5">
                  <div className="text-[11px] text-[var(--ink-muted)]">累计 Token</div>
                  <div className="mt-1 text-[15px] font-semibold text-[var(--ink-primary)]">
                    {formatTokenCount(snapshot.totals.totalTokens ?? 0)}
                  </div>
                </div>
              )}
            </div>

            {hasLifecycle && (
              <div className="flex flex-wrap gap-2 text-[11.5px] text-[var(--ink-secondary)]">
                <span className="status-pill">
                  <Clock size={11} />
                  <span>模型：{formatDurationCompact(snapshot.totals.totalModelTimeMs ?? 0)}</span>
                </span>
                <span className="status-pill">
                  <span>工具：{formatDurationCompact(snapshot.totals.totalToolTimeMs ?? 0)}</span>
                </span>
                {(snapshot.totals.totalApprovalWaitMs ?? 0) > 0 && (
                  <span className="status-pill">
                    <span>审批等待：{formatDurationCompact(snapshot.totals.totalApprovalWaitMs ?? 0)}</span>
                  </span>
                )}
              </div>
            )}

            {hasUsage && (
              <div className="flex flex-wrap gap-2 text-[11.5px] text-[var(--ink-secondary)]">
                <span className="status-pill">
                  输入：{formatTokenCount(snapshot.totals.inputTokens ?? 0)}
                </span>
                <span className="status-pill">
                  输出：{formatTokenCount(snapshot.totals.outputTokens ?? 0)}
                </span>
                {(snapshot.totals.cachedInputTokens ?? 0) > 0 && (
                  <span className="status-pill">
                    缓存命中：{formatTokenCount(snapshot.totals.cachedInputTokens ?? 0)}
                  </span>
                )}
              </div>
            )}

            <div className="grid gap-1.5">
              <div className="text-[11.5px] font-medium text-[var(--ink-muted)]">
                最近任务摘要（最多 100 条，不含消息正文、提示词与工具参数）
              </div>
              {snapshot.tasks.length === 0 ? (
                <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-subtle)] px-3 py-4 text-center text-[12px] text-[var(--ink-muted)]">
                  当前房间暂无任务记录
                </div>
              ) : (
                <div className="grid gap-2">
                  {snapshot.tasks.map((task) => {
                    const st = task.lifecycle ? statusMeta(task.lifecycle.status) : undefined;
                    return (
                      <div
                        key={task.taskId}
                        className="rounded-xl border border-[var(--border)] bg-[var(--bg-elevated)] px-3 py-2 text-[12px]"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-[11px] text-[var(--ink-muted)]">
                              #{task.round}
                            </span>
                            <span className="status-pill">@{task.agent}</span>
                            {st && (
                              <span
                                className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${st.className}`}
                              >
                                {st.label}
                              </span>
                            )}
                          </div>
                          {task.lifecycle && (
                            <span className="font-mono text-[11.5px] text-[var(--ink-secondary)]">
                              {formatDurationCompact(task.lifecycle.durationMs)}
                            </span>
                          )}
                        </div>

                        {task.lifecycle && (
                          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-[var(--ink-muted)]">
                            {task.lifecycle.stepCount !== undefined && (
                              <span>{task.lifecycle.stepCount} 步</span>
                            )}
                            {task.lifecycle.modelTimeMs !== undefined && (
                              <span>模型 {formatDurationCompact(task.lifecycle.modelTimeMs)}</span>
                            )}
                            {task.lifecycle.toolTimeMs !== undefined && (
                              <span>工具 {formatDurationCompact(task.lifecycle.toolTimeMs)}</span>
                            )}
                            {task.lifecycle.firstTokenMs !== undefined && (
                              <span>TTFT {formatLatencyMs(task.lifecycle.firstTokenMs)}</span>
                            )}
                          </div>
                        )}

                        {task.usage && (
                          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-[var(--ink-muted)]">
                            <span>总 {formatTokenCount(task.usage.totalTokens)} tok</span>
                            <span>
                              入 {formatTokenCount(task.usage.inputTokens)} / 出{' '}
                              {formatTokenCount(task.usage.outputTokens)}
                            </span>
                            {task.usage.latestSpeedTokPerSec !== undefined && (
                              <span>{task.usage.latestSpeedTokPerSec.toFixed(1)} tok/s</span>
                            )}
                            {task.usage.model && (
                              <span className="font-mono text-[10.5px]">{task.usage.model}</span>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
