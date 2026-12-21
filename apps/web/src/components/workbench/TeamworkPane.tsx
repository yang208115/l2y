import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  TeamworkFilePreview,
  TeamworkMessage,
  TeamworkSnapshot,
  TeamworkTranscriptResponse,
} from '@l2y/shared';
import {
  CheckCheck,
  ChevronRight,
  FileText,
  Loader2,
  MessageSquare,
  RefreshCw,
  Search,
  Square,
  TerminalSquare,
  Users,
} from 'lucide-react';
import {
  getTeamworkAgentTranscript,
  getTeamworkFile,
  getTeamworkMessageFull,
} from '../../api/client.js';
import { formatBytes, formatClockTime, formatRelativeTime } from '../../format.js';
import { MarkdownContent } from '../MarkdownContent.js';

type TeamworkSubTab = 'feed' | 'transcript' | 'files';

interface Props {
  roomId?: string;
  teamwork: TeamworkSnapshot | null;
  dark: boolean;
  selectRequest?: { agentId?: string; seq: number };
  onRefresh?: () => Promise<void>;
  onStopSession?: () => Promise<void>;
}

function keepAliveLabel(snapshot: TeamworkSnapshot | null): { text: string; tone: string } {
  const state = snapshot?.keepAlive.state ?? 'none';
  if (state === 'background_teamwork') return { text: '后台保活中', tone: 'live' };
  if (state === 'active_turn') return { text: '回合执行中', tone: 'active' };
  if (state === 'idle_warm') return { text: '热连接', tone: 'warm' };
  return { text: '未保活', tone: 'idle' };
}

function MessageCard({
  roomId,
  msg,
  dark,
}: {
  roomId: string;
  msg: TeamworkMessage;
  dark: boolean;
}) {
  const [expandedText, setExpandedText] = useState<string | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);

  const displayBody = expandedText ?? msg.preview;
  const isBg = msg.kind === 'background_task';
  const isSys = msg.kind === 'system_notice';

  async function handleExpand() {
    if (expandedText !== null) {
      setExpandedText(null);
      return;
    }
    setLoadingFull(true);
    try {
      const full = await getTeamworkMessageFull(roomId, msg.id);
      setExpandedText(full.content);
    } catch {
      // Keep preview visible on failure.
    } finally {
      setLoadingFull(false);
    }
  }

  return (
    <article
      className="flex flex-col gap-1.5 rounded-[9px] border border-border bg-surface px-2.5 py-2 data-[kind=background_task]:bg-subtle/60 data-[kind=system_notice]:bg-subtle/60"
      data-kind={msg.kind}
      data-undelivered={msg.delivered ? undefined : 'true'}
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex min-w-0 flex-wrap items-center gap-[5px]">
          <span
            className="rounded-full bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] px-1.5 py-px text-[11px] font-[550] text-ink-primary data-[root=true]:bg-subtle"
            data-root={msg.sender.isRoot ? 'true' : undefined}
          >
            {msg.sender.label}
          </span>
          <span className="text-[11px] text-ink-muted" aria-hidden="true">→</span>
          <span
            className="rounded-full bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] px-1.5 py-px text-[11px] font-[550] text-ink-primary data-[root=true]:bg-subtle"
            data-root={msg.recipient.isRoot ? 'true' : undefined}
          >
            {msg.recipient.label}
          </span>
        </span>
        <span className="inline-flex items-center gap-[5px] text-[11px] text-ink-muted">
          {isBg && <span className="rounded-[4px] bg-subtle px-[5px] text-[10.5px]">后台任务</span>}
          {isSys && <span className="rounded-[4px] bg-subtle px-[5px] text-[10.5px]">系统</span>}
          {!msg.delivered && <span className="rounded-[4px] bg-subtle px-[5px] text-[10.5px] text-warn">待送达</span>}
          {msg.readByRecipient && msg.kind === 'agent_message' && (
            <CheckCheck size={12} className="text-good" aria-label="对方已读" />
          )}
          <span>{formatClockTime(msg.timestampMs)}</span>
        </span>
      </header>

      {msg.title && <div className="text-[11.5px] font-semibold text-ink-secondary">{msg.title}</div>}

      <div className="text-[12px] leading-normal wrap-anywhere">
        {isBg || isSys ? (
          <pre className="m-0 whitespace-pre-wrap break-words font-mono text-[11.5px] leading-[1.45] text-ink-secondary">{displayBody}</pre>
        ) : (
          <MarkdownContent content={displayBody} dark={dark} />
        )}
      </div>

      {msg.truncated && (
        <button
          type="button"
          className="inline-flex cursor-pointer items-center gap-1 self-start rounded-none border-0 bg-transparent px-0 py-0.5 text-[11.5px] text-brand-ink"
          disabled={loadingFull}
          onClick={() => void handleExpand()}
        >
          {loadingFull ? (
            <Loader2 size={12} className="spin" />
          ) : (
            <ChevronRight
              size={12}
              className="transition-transform duration-120 ease-out data-[open=true]:rotate-90"
              data-open={expandedText !== null ? 'true' : undefined}
            />
          )}
          <span>
            {expandedText !== null
              ? '收起全文'
              : `查看全文（${msg.fullLength.toLocaleString()} 字符）`}
          </span>
        </button>
      )}
    </article>
  );
}

export function TeamworkPane({
  roomId,
  teamwork,
  dark,
  selectRequest,
  onRefresh,
  onStopSession,
}: Props) {
  const [subTab, setSubTab] = useState<TeamworkSubTab>('feed');
  const [selectedAgentId, setSelectedAgentId] = useState<string | undefined>();
  const [showAgentMsgs, setShowAgentMsgs] = useState(true);
  const [showBgTasks, setShowBgTasks] = useState(false);
  const [showSystemNotices, setShowSystemNotices] = useState(false);
  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [stopping, setStopping] = useState(false);

  const [transcript, setTranscript] = useState<TeamworkTranscriptResponse | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptError, setTranscriptError] = useState('');

  const [selectedFilePath, setSelectedFilePath] = useState<string | undefined>();
  const [filePreview, setFilePreview] = useState<TeamworkFilePreview | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState('');

  const [clockNow, setClockNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setClockNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!selectRequest?.agentId) return;
    setSelectedAgentId(selectRequest.agentId);
  }, [selectRequest?.seq, selectRequest?.agentId]);

  useEffect(() => {
    setSelectedAgentId(undefined);
    setTranscript(null);
    setSelectedFilePath(undefined);
    setFilePreview(null);
    setQuery('');
  }, [roomId]);

  const loadTranscript = useCallback(
    async (convId: string, fullStep?: number) => {
      if (!roomId) return;
      setTranscriptLoading(true);
      setTranscriptError('');
      try {
        const res = await getTeamworkAgentTranscript(roomId, convId, {
          limit: 80,
          ...(fullStep !== undefined ? { fullStep } : {}),
        });
        setTranscript(res);
      } catch (err) {
        setTranscriptError(err instanceof Error ? err.message : '读取成员轨迹失败');
      } finally {
        setTranscriptLoading(false);
      }
    },
    [roomId],
  );

  useEffect(() => {
    if (subTab !== 'transcript' || !roomId) return;
    const targetId = selectedAgentId ?? teamwork?.agents[0]?.conversationId;
    if (!targetId) return;
    if (selectedAgentId !== targetId) setSelectedAgentId(targetId);
    void loadTranscript(targetId);
  }, [subTab, roomId, selectedAgentId, teamwork?.agents, loadTranscript]);

  const loadFile = useCallback(
    async (relPath: string) => {
      if (!roomId) return;
      setSelectedFilePath(relPath);
      setFileLoading(true);
      setFileError('');
      try {
        const res = await getTeamworkFile(roomId, relPath);
        setFilePreview(res);
      } catch (err) {
        setFileError(err instanceof Error ? err.message : '读取共享文档失败');
        setFilePreview(null);
      } finally {
        setFileLoading(false);
      }
    },
    [roomId],
  );

  useEffect(() => {
    if (subTab !== 'files' || !teamwork?.files.length) return;
    if (!selectedFilePath || !teamwork.files.some((f) => f.relativePath === selectedFilePath)) {
      void loadFile(teamwork.files[0].relativePath);
    }
  }, [subTab, teamwork?.files, selectedFilePath, loadFile]);

  const filteredMessages = useMemo(() => {
    const all = teamwork?.messages ?? [];
    const q = query.trim().toLowerCase();
    return all.filter((msg) => {
      if (msg.kind === 'agent_message' && !showAgentMsgs) return false;
      if (msg.kind === 'background_task' && !showBgTasks) return false;
      if (msg.kind === 'system_notice' && !showSystemNotices) return false;
      if (selectedAgentId) {
        const target = selectedAgentId.toLowerCase();
        const senderMatch = msg.sender.id.toLowerCase().startsWith(target);
        const recipMatch = msg.recipient.id.toLowerCase().startsWith(target);
        if (!senderMatch && !recipMatch) return false;
      }
      if (q) {
        const haystack = [
          msg.sender.label,
          msg.recipient.label,
          msg.title ?? '',
          msg.preview,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [teamwork?.messages, showAgentMsgs, showBgTasks, showSystemNotices, selectedAgentId, query]);

  const agents = teamwork?.agents ?? [];
  const files = teamwork?.files ?? [];
  const aliveCount = teamwork?.aliveSubagentCount ?? 0;
  const subagentTotal = Math.max(0, agents.length - 1);
  const keepAlive = keepAliveLabel(teamwork);
  const canStopSession = Boolean(
    onStopSession
    && (teamwork?.keepAlive.state === 'background_teamwork' || teamwork?.keepAlive.state === 'idle_warm'),
  );

  async function handleRefresh() {
    if (!onRefresh || refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh();
      if (subTab === 'transcript' && selectedAgentId) {
        await loadTranscript(selectedAgentId);
      } else if (subTab === 'files' && selectedFilePath) {
        await loadFile(selectedFilePath);
      }
    } finally {
      setRefreshing(false);
    }
  }

  async function handleStop() {
    if (!onStopSession || stopping) return;
    setStopping(true);
    try {
      await onStopSession();
    } finally {
      setStopping(false);
    }
  }

  if (!roomId || !teamwork || (!teamwork.hasTeamwork && teamwork.keepAlive.state === 'none')) {
    return (
      <div className="flex h-full min-h-0 flex-col text-[12.5px]">
        <div className="m-auto flex max-w-[280px] flex-col items-center gap-2 p-6 text-center text-ink-muted">
          <Users size={24} className="opacity-50" />
          <div className="text-[13.5px] font-semibold text-ink-primary">暂无 AGY Teamwork 活动</div>
          <p className="m-0 text-[12px] leading-[1.55]">
            当当前会话使用 <code>/teamwork</code> 启动多智能体协作时，子智能体拓扑、内部消息交流流与共享产物会自动出现在这里。
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col text-[12.5px]">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="group inline-flex items-center gap-[5px] rounded-full bg-subtle px-2 py-0.5 text-[11px] font-semibold text-ink-secondary"
            data-tone={keepAlive.tone}
          >
            <span
              className="size-1.5 rounded-full bg-ink-muted group-data-[tone=active]:bg-good group-data-[tone=active]:shadow-[0_0_0_3px_color-mix(in_srgb,var(--good)_22%,transparent)] group-data-[tone=live]:bg-good group-data-[tone=live]:shadow-[0_0_0_3px_color-mix(in_srgb,var(--good)_22%,transparent)] group-data-[tone=warm]:bg-warn"
              aria-hidden="true"
            />
            <span>{keepAlive.text}</span>
          </span>
          <span className="whitespace-nowrap text-[11.5px] text-ink-muted">
            {aliveCount}/{subagentTotal} 成员活跃
          </span>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[6px] border border-border bg-transparent p-0 text-ink-secondary hover:bg-hover"
            disabled={refreshing}
            title="刷新 Teamwork 数据"
            aria-label="刷新 Teamwork 数据"
            onClick={() => void handleRefresh()}
          >
            <RefreshCw size={13.5} className={refreshing ? 'spin' : undefined} />
          </button>
          {canStopSession && (
            <button
              type="button"
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] border border-[color-mix(in_srgb,var(--danger)_36%,transparent)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-2 text-[11.5px] font-medium whitespace-nowrap text-danger hover:bg-[color-mix(in_srgb,var(--danger)_18%,transparent)]"
              disabled={stopping}
              title="关闭后台保活的 AGY ACP 会话进程"
              onClick={() => void handleStop()}
            >
              {stopping ? <Loader2 size={12} className="spin" /> : <Square size={11} />}
              <span>停止后台团队</span>
            </button>
          )}
        </div>
      </div>

      {agents.length > 0 && (
        <div className="flex max-h-[168px] flex-col border-b border-border" role="region" aria-label="Teamwork 成员拓扑">
          <div className="flex items-center justify-between px-3 pt-[5px] pb-[3px] text-[11px] font-semibold tracking-[0.03em] text-ink-muted uppercase">
            <span>成员拓扑</span>
            {selectedAgentId && (
              <button
                type="button"
                className="cursor-pointer rounded-none border-0 bg-transparent p-0 text-[11px] text-brand-ink"
                onClick={() => setSelectedAgentId(undefined)}
              >
                全部成员
              </button>
            )}
          </div>
          <div className="flex flex-col gap-px overflow-y-auto px-1.5 pt-0.5 pb-1.5">
            {agents.map((node) => {
              const selected = selectedAgentId === node.conversationId;
              return (
                <button
                  key={node.conversationId}
                  type="button"
                  className="flex w-full cursor-pointer items-center justify-start gap-1.5 rounded-[6px] border-0 bg-transparent px-2 py-1 text-left text-[12px] text-ink-secondary hover:bg-hover data-[selected=true]:bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] data-[selected=true]:font-[550] data-[selected=true]:text-ink-primary"
                  data-selected={selected ? 'true' : undefined}
                  style={{ paddingLeft: `${8 + Math.min(node.depth, 5) * 14}px` }}
                  title={`${node.typeName ? `${node.typeName} · ` : ''}${node.conversationId}`}
                  onClick={() =>
                    setSelectedAgentId((prev) =>
                      prev === node.conversationId ? undefined : node.conversationId,
                    )
                  }
                >
                  <span className="size-1.5 shrink-0 rounded-full bg-ink-muted data-[state=alive]:bg-good data-[state=killed]:bg-[#9ca3af]" data-state={node.state} aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{node.role}</span>
                  {node.messageCount > 0 && (
                    <span className="rounded-full bg-subtle px-[5px] text-[10.5px] text-ink-secondary">{node.messageCount}</span>
                  )}
                  {node.lastActivityAt && (
                    <span className="whitespace-nowrap text-[10.5px] text-ink-muted">
                      {formatRelativeTime(node.lastActivityAt, clockNow)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="flex items-center gap-1 border-b border-border px-2.5 py-1.5" role="tablist" aria-label="Teamwork 内容视图">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'feed'}
          className="inline-flex cursor-pointer items-center gap-[5px] rounded-[7px] border-0 bg-transparent px-[9px] py-1 text-[12px] font-medium text-ink-muted aria-selected:bg-subtle aria-selected:text-ink-primary"
          onClick={() => setSubTab('feed')}
        >
          <MessageSquare size={12.5} />
          <span>交流流</span>
          <span className="text-[10.5px] text-ink-muted">{filteredMessages.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'transcript'}
          className="inline-flex cursor-pointer items-center gap-[5px] rounded-[7px] border-0 bg-transparent px-[9px] py-1 text-[12px] font-medium text-ink-muted aria-selected:bg-subtle aria-selected:text-ink-primary"
          onClick={() => setSubTab('transcript')}
        >
          <TerminalSquare size={12.5} />
          <span>成员轨迹</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'files'}
          className="inline-flex cursor-pointer items-center gap-[5px] rounded-[7px] border-0 bg-transparent px-[9px] py-1 text-[12px] font-medium text-ink-muted aria-selected:bg-subtle aria-selected:text-ink-primary"
          onClick={() => setSubTab('files')}
        >
          <FileText size={12.5} />
          <span>共享文档</span>
          <span className="text-[10.5px] text-ink-muted">{files.length}</span>
        </button>
      </div>

      {subTab === 'feed' && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex flex-col gap-1.5 border-b border-border px-2.5 py-2">
            <div className="flex flex-wrap items-center gap-[5px]">
              <button
                type="button"
                className="cursor-pointer rounded-full border border-border bg-transparent px-2 py-0.5 text-[11px] text-ink-muted aria-pressed:border-[color-mix(in_srgb,var(--accent)_40%,transparent)] aria-pressed:bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] aria-pressed:text-brand-ink"
                aria-pressed={showAgentMsgs}
                onClick={() => setShowAgentMsgs((v) => !v)}
              >
                核心交流
              </button>
              <button
                type="button"
                className="cursor-pointer rounded-full border border-border bg-transparent px-2 py-0.5 text-[11px] text-ink-muted aria-pressed:border-[color-mix(in_srgb,var(--accent)_40%,transparent)] aria-pressed:bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] aria-pressed:text-brand-ink"
                aria-pressed={showBgTasks}
                onClick={() => setShowBgTasks((v) => !v)}
              >
                后台任务
              </button>
              <button
                type="button"
                className="cursor-pointer rounded-full border border-border bg-transparent px-2 py-0.5 text-[11px] text-ink-muted aria-pressed:border-[color-mix(in_srgb,var(--accent)_40%,transparent)] aria-pressed:bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] aria-pressed:text-brand-ink"
                aria-pressed={showSystemNotices}
                onClick={() => setShowSystemNotices((v) => !v)}
              >
                系统通知
              </button>
            </div>
            <label className="flex h-7 items-center gap-1.5 rounded-[7px] border border-border bg-canvas px-2">
              <Search size={12.5} className="shrink-0 opacity-60" aria-hidden="true" />
              <input
                type="search"
                className="min-w-0 flex-1 border-0 bg-transparent text-[12px] text-ink-primary outline-none"
                value={query}
                placeholder="搜索角色或内容..."
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
          </div>

          <div className="flex flex-1 flex-col gap-2 overflow-y-auto p-2.5">
            {filteredMessages.length === 0 ? (
              <div className="flex items-center justify-center gap-1.5 px-3 py-5 text-[12px] text-ink-muted">当前筛选条件下暂无消息记录。</div>
            ) : (
              filteredMessages.map((msg) => (
                <MessageCard key={msg.id} roomId={roomId} msg={msg} dark={dark} />
              ))
            )}
          </div>
        </div>
      )}

      {subTab === 'transcript' && (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-between gap-2 border-b border-border px-2.5 py-1.5 text-[12px]">
            <span className="truncate font-medium">
              {transcript?.role || agents.find((a) => a.conversationId === selectedAgentId)?.role || '选择成员'}
            </span>
            {selectedAgentId && (
              <button
                type="button"
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[6px] border border-border bg-transparent p-0 text-ink-secondary hover:bg-hover"
                disabled={transcriptLoading}
                onClick={() => void loadTranscript(selectedAgentId)}
                title="重新加载轨迹"
              >
                <RefreshCw size={12.5} className={transcriptLoading ? 'spin' : undefined} />
              </button>
            )}
          </div>
          {transcriptError && <div className="px-3 py-2 text-[12px] text-danger">{transcriptError}</div>}
          {transcriptLoading && !transcript && (
            <div className="flex items-center justify-center gap-1.5 px-3 py-5 text-[12px] text-ink-muted">
              <Loader2 size={14} className="spin" />
              <span>正在读取轨迹...</span>
            </div>
          )}
          <div className="flex flex-1 flex-col gap-2 overflow-y-auto p-2.5">
            {(transcript?.steps ?? []).map((step) => (
              <div key={step.stepIndex} className="flex flex-col gap-[5px] rounded-lg border border-border bg-surface px-[9px] py-[7px]" data-type={step.type}>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-ink-muted">
                  <span className="font-mono">#{step.stepIndex}</span>
                  <span className="font-semibold text-ink-secondary">{step.type}</span>
                  {step.model && <span>{step.model}</span>}
                  {(step.inputTokens || step.outputTokens) ? (
                    <span>
                      {step.inputTokens ?? 0}↑ / {step.outputTokens ?? 0}↓
                    </span>
                  ) : null}
                  {step.exitCode !== undefined && (
                    <span className="data-[err=true]:text-danger" data-err={step.exitCode !== 0 ? 'true' : undefined}>
                      exit {step.exitCode}
                    </span>
                  )}
                </div>
                {step.thinking && (
                  <details>
                    <summary className="cursor-pointer text-[11px] text-ink-muted">思考内容</summary>
                    <pre className="m-0 whitespace-pre-wrap break-words font-mono text-[11.5px] leading-[1.45] text-ink-secondary">{step.thinking}</pre>
                  </details>
                )}
                {step.toolCalls && step.toolCalls.length > 0 && (
                  <div className="flex flex-col gap-[3px]">
                    {step.toolCalls.map((tc, i) => (
                      <div key={`${tc.name}-${i}`} className="flex min-w-0 items-center gap-1.5 rounded-[5px] bg-subtle px-1.5 py-0.5 text-[11px] text-ink-secondary" title={tc.argsPreview}>
                        <code>{tc.name}</code>
                        {tc.argsPreview && <span className="truncate">{tc.argsPreview}</span>}
                      </div>
                    ))}
                  </div>
                )}
                {step.content && <pre className="m-0 whitespace-pre-wrap break-words font-mono text-[11.5px] leading-[1.45] text-ink-secondary">{step.content}</pre>}
                {step.hasTruncatedFields && selectedAgentId && (
                  <button
                    type="button"
                    className="inline-flex cursor-pointer items-center gap-1 self-start rounded-none border-0 bg-transparent px-0 py-0.5 text-[11.5px] text-brand-ink"
                    onClick={() => void loadTranscript(selectedAgentId, step.stepIndex)}
                  >
                    从 transcript_full.jsonl 加载完整字段
                  </button>
                )}
              </div>
            ))}
            {!transcriptLoading && transcript && transcript.steps.length === 0 && (
              <div className="flex items-center justify-center gap-1.5 px-3 py-5 text-[12px] text-ink-muted">该成员暂无可展示的轨迹记录。</div>
            )}
          </div>
        </div>
      )}

      {subTab === 'files' && (
        <div className="flex min-h-0 flex-1 flex-col">
          {files.length === 0 ? (
            <div className="flex items-center justify-center gap-1.5 px-3 py-5 text-[12px] text-ink-muted">暂无 Teamwork 共享产物文档。</div>
          ) : (
            <>
              <div className="flex max-h-[150px] flex-col gap-0.5 overflow-y-auto border-b border-border px-1.5 py-1">
                {files.map((file) => (
                  <button
                    key={`${file.ownerConversationId}:${file.relativePath}`}
                    type="button"
                    className="flex w-full cursor-pointer items-center justify-start gap-1.5 rounded-[6px] border-0 bg-transparent px-2 py-1 text-left text-[12px] text-ink-secondary hover:bg-hover data-[selected=true]:bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] data-[selected=true]:text-ink-primary"
                    data-selected={selectedFilePath === file.relativePath ? 'true' : undefined}
                    onClick={() => void loadFile(file.relativePath)}
                  >
                    <FileText size={12.5} className="shrink-0 opacity-70" />
                    <span className="truncate">{file.relativePath}</span>
                    <span className="ml-auto whitespace-nowrap text-[10.5px] text-ink-muted">{formatBytes(file.byteSize)}</span>
                  </button>
                ))}
              </div>
              <div className="flex min-h-0 flex-1 flex-col">
                {fileLoading && (
                  <div className="flex items-center justify-center gap-1.5 px-3 py-5 text-[12px] text-ink-muted">
                    <Loader2 size={14} className="spin" />
                    <span>加载文档中...</span>
                  </div>
                )}
                {fileError && <div className="px-3 py-2 text-[12px] text-danger">{fileError}</div>}
                {!fileLoading && filePreview && (
                  <>
                    <div className="flex items-center justify-between gap-2 border-b border-border px-2.5 py-1.5 text-[11.5px] text-ink-muted">
                      <code className="truncate">{filePreview.relativePath}</code>
                      <span>{formatBytes(filePreview.byteSize)}</span>
                    </div>
                    <div className="flex-1 overflow-y-auto px-3 py-2.5">
                      <MarkdownContent content={filePreview.content} dark={dark} />
                    </div>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
