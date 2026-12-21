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
      className="tw-msg-card"
      data-kind={msg.kind}
      data-undelivered={msg.delivered ? undefined : 'true'}
    >
      <header className="tw-msg-head">
        <span className="tw-msg-route">
          <span className="tw-role-pill" data-root={msg.sender.isRoot ? 'true' : undefined}>
            {msg.sender.label}
          </span>
          <span className="tw-arrow" aria-hidden="true">→</span>
          <span className="tw-role-pill" data-root={msg.recipient.isRoot ? 'true' : undefined}>
            {msg.recipient.label}
          </span>
        </span>
        <span className="tw-msg-meta">
          {isBg && <span className="tw-kind-tag">后台任务</span>}
          {isSys && <span className="tw-kind-tag is-system">系统</span>}
          {!msg.delivered && <span className="tw-kind-tag is-pending">待送达</span>}
          {msg.readByRecipient && msg.kind === 'agent_message' && (
            <CheckCheck size={12} className="tw-read-icon" aria-label="对方已读" />
          )}
          <span className="tw-msg-time">{formatClockTime(msg.timestampMs)}</span>
        </span>
      </header>

      {msg.title && <div className="tw-msg-title">{msg.title}</div>}

      <div className="tw-msg-body">
        {isBg || isSys ? (
          <pre className="tw-msg-pre">{displayBody}</pre>
        ) : (
          <MarkdownContent content={displayBody} dark={dark} />
        )}
      </div>

      {msg.truncated && (
        <button
          type="button"
          className="tw-expand-btn"
          disabled={loadingFull}
          onClick={() => void handleExpand()}
        >
          {loadingFull ? (
            <Loader2 size={12} className="spin" />
          ) : (
            <ChevronRight
              size={12}
              className="tw-expand-chevron"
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
      <div className="tw-pane">
        <div className="tw-empty-state">
          <Users size={24} className="opacity-50" />
          <div className="tw-empty-title">暂无 AGY Teamwork 活动</div>
          <p className="tw-empty-desc">
            当当前会话使用 <code>/teamwork</code> 启动多智能体协作时，子智能体拓扑、内部消息交流流与共享产物会自动出现在这里。
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="tw-pane">
      <div className="tw-status-bar">
        <div className="tw-status-left">
          <span className="tw-keepalive-pill" data-tone={keepAlive.tone}>
            <span className="tw-keepalive-dot" aria-hidden="true" />
            <span>{keepAlive.text}</span>
          </span>
          <span className="tw-status-summary">
            {aliveCount}/{subagentTotal} 成员活跃
          </span>
        </div>
        <div className="tw-status-actions">
          <button
            type="button"
            className="tw-icon-btn"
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
              className="tw-stop-btn"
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
        <div className="tw-tree" role="region" aria-label="Teamwork 成员拓扑">
          <div className="tw-tree-head">
            <span>成员拓扑</span>
            {selectedAgentId && (
              <button
                type="button"
                className="tw-clear-filter-btn"
                onClick={() => setSelectedAgentId(undefined)}
              >
                全部成员
              </button>
            )}
          </div>
          <div className="tw-tree-list">
            {agents.map((node) => {
              const selected = selectedAgentId === node.conversationId;
              return (
                <button
                  key={node.conversationId}
                  type="button"
                  className="tw-node-btn"
                  data-selected={selected ? 'true' : undefined}
                  style={{ paddingLeft: `${8 + Math.min(node.depth, 5) * 14}px` }}
                  title={`${node.typeName ? `${node.typeName} · ` : ''}${node.conversationId}`}
                  onClick={() =>
                    setSelectedAgentId((prev) =>
                      prev === node.conversationId ? undefined : node.conversationId,
                    )
                  }
                >
                  <span className="tw-node-dot" data-state={node.state} aria-hidden="true" />
                  <span className="tw-node-role">{node.role}</span>
                  {node.messageCount > 0 && (
                    <span className="tw-node-count">{node.messageCount}</span>
                  )}
                  {node.lastActivityAt && (
                    <span className="tw-node-time">
                      {formatRelativeTime(node.lastActivityAt, clockNow)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="tw-subtabs" role="tablist" aria-label="Teamwork 内容视图">
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'feed'}
          className="tw-subtab"
          onClick={() => setSubTab('feed')}
        >
          <MessageSquare size={12.5} />
          <span>交流流</span>
          <span className="tw-subtab-count">{filteredMessages.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'transcript'}
          className="tw-subtab"
          onClick={() => setSubTab('transcript')}
        >
          <TerminalSquare size={12.5} />
          <span>成员轨迹</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={subTab === 'files'}
          className="tw-subtab"
          onClick={() => setSubTab('files')}
        >
          <FileText size={12.5} />
          <span>共享文档</span>
          <span className="tw-subtab-count">{files.length}</span>
        </button>
      </div>

      {subTab === 'feed' && (
        <div className="tw-feed-panel">
          <div className="tw-feed-toolbar">
            <div className="tw-filter-pills">
              <button
                type="button"
                className="tw-pill"
                aria-pressed={showAgentMsgs}
                onClick={() => setShowAgentMsgs((v) => !v)}
              >
                核心交流
              </button>
              <button
                type="button"
                className="tw-pill"
                aria-pressed={showBgTasks}
                onClick={() => setShowBgTasks((v) => !v)}
              >
                后台任务
              </button>
              <button
                type="button"
                className="tw-pill"
                aria-pressed={showSystemNotices}
                onClick={() => setShowSystemNotices((v) => !v)}
              >
                系统通知
              </button>
            </div>
            <label className="tw-search-wrap">
              <Search size={12.5} className="shrink-0 opacity-60" aria-hidden="true" />
              <input
                type="search"
                value={query}
                placeholder="搜索角色或内容..."
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
          </div>

          <div className="tw-feed-list">
            {filteredMessages.length === 0 ? (
              <div className="tw-inline-empty">当前筛选条件下暂无消息记录。</div>
            ) : (
              filteredMessages.map((msg) => (
                <MessageCard key={msg.id} roomId={roomId} msg={msg} dark={dark} />
              ))
            )}
          </div>
        </div>
      )}

      {subTab === 'transcript' && (
        <div className="tw-transcript-panel">
          <div className="tw-transcript-head">
            <span className="truncate font-medium">
              {transcript?.role || agents.find((a) => a.conversationId === selectedAgentId)?.role || '选择成员'}
            </span>
            {selectedAgentId && (
              <button
                type="button"
                className="tw-icon-btn"
                disabled={transcriptLoading}
                onClick={() => void loadTranscript(selectedAgentId)}
                title="重新加载轨迹"
              >
                <RefreshCw size={12.5} className={transcriptLoading ? 'spin' : undefined} />
              </button>
            )}
          </div>
          {transcriptError && <div className="tw-inline-error">{transcriptError}</div>}
          {transcriptLoading && !transcript && (
            <div className="tw-inline-empty">
              <Loader2 size={14} className="spin" />
              <span>正在读取轨迹...</span>
            </div>
          )}
          <div className="tw-transcript-list">
            {(transcript?.steps ?? []).map((step) => (
              <div key={step.stepIndex} className="tw-step-card" data-type={step.type}>
                <div className="tw-step-head">
                  <span className="tw-step-idx">#{step.stepIndex}</span>
                  <span className="tw-step-type">{step.type}</span>
                  {step.model && <span className="tw-step-model">{step.model}</span>}
                  {(step.inputTokens || step.outputTokens) ? (
                    <span className="tw-step-tokens">
                      {step.inputTokens ?? 0}↑ / {step.outputTokens ?? 0}↓
                    </span>
                  ) : null}
                  {step.exitCode !== undefined && (
                    <span className="tw-step-exit" data-err={step.exitCode !== 0 ? 'true' : undefined}>
                      exit {step.exitCode}
                    </span>
                  )}
                </div>
                {step.thinking && (
                  <details className="tw-step-thinking">
                    <summary>思考内容</summary>
                    <pre>{step.thinking}</pre>
                  </details>
                )}
                {step.toolCalls && step.toolCalls.length > 0 && (
                  <div className="tw-step-tools">
                    {step.toolCalls.map((tc, i) => (
                      <div key={`${tc.name}-${i}`} className="tw-step-tool-chip" title={tc.argsPreview}>
                        <code>{tc.name}</code>
                        {tc.argsPreview && <span className="truncate">{tc.argsPreview}</span>}
                      </div>
                    ))}
                  </div>
                )}
                {step.content && <pre className="tw-step-content">{step.content}</pre>}
                {step.hasTruncatedFields && selectedAgentId && (
                  <button
                    type="button"
                    className="tw-expand-btn"
                    onClick={() => void loadTranscript(selectedAgentId, step.stepIndex)}
                  >
                    从 transcript_full.jsonl 加载完整字段
                  </button>
                )}
              </div>
            ))}
            {!transcriptLoading && transcript && transcript.steps.length === 0 && (
              <div className="tw-inline-empty">该成员暂无可展示的轨迹记录。</div>
            )}
          </div>
        </div>
      )}

      {subTab === 'files' && (
        <div className="tw-files-panel">
          {files.length === 0 ? (
            <div className="tw-inline-empty">暂无 Teamwork 共享产物文档。</div>
          ) : (
            <>
              <div className="tw-file-list">
                {files.map((file) => (
                  <button
                    key={`${file.ownerConversationId}:${file.relativePath}`}
                    type="button"
                    className="tw-file-item"
                    data-selected={selectedFilePath === file.relativePath ? 'true' : undefined}
                    onClick={() => void loadFile(file.relativePath)}
                  >
                    <FileText size={12.5} className="shrink-0 opacity-70" />
                    <span className="truncate">{file.relativePath}</span>
                    <span className="tw-file-size">{formatBytes(file.byteSize)}</span>
                  </button>
                ))}
              </div>
              <div className="tw-file-preview">
                {fileLoading && (
                  <div className="tw-inline-empty">
                    <Loader2 size={14} className="spin" />
                    <span>加载文档中...</span>
                  </div>
                )}
                {fileError && <div className="tw-inline-error">{fileError}</div>}
                {!fileLoading && filePreview && (
                  <>
                    <div className="tw-file-preview-head">
                      <code className="truncate">{filePreview.relativePath}</code>
                      <span>{formatBytes(filePreview.byteSize)}</span>
                    </div>
                    <div className="tw-file-preview-body">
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
