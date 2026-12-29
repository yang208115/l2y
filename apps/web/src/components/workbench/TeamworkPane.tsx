import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  TeamworkFilePreview,
  TeamworkSnapshot,
  TeamworkTranscriptResponse,
  TeamworkTranscriptStep,
} from '@l2y/shared';
import {
  ArrowDown,
  FileText,
  Loader2,
  MessageSquare,
  PanelLeft,
  RefreshCw,
  Square,
  TerminalSquare,
  Users,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  getTeamworkAgentTranscript,
  getTeamworkFile,
} from '../../api/client.js';
import { formatBytes } from '../../format.js';
import type { ParsedLocalFileUrl } from '../../localFileUrl.js';
import { MarkdownContent, type LocalFilePreviewOutcome } from '../MarkdownContent.js';
import { groupTranscriptSteps } from './teamwork-transcript.js';
import { AgentTopologyRail, type TeamworkSubTab } from './teamwork/AgentTopologyRail.js';
import { MessageFeed } from './teamwork/MessageFeed.js';
import { TranscriptTimeline } from './teamwork/TranscriptTimeline.js';

interface Props {
  roomId?: string;
  teamwork: TeamworkSnapshot | null;
  dark: boolean;
  workspacePath?: string;
  selectRequest?: { agentId?: string; seq: number };
  onRefresh?: () => Promise<void>;
  onStopSession?: () => Promise<void>;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
}

function keepAliveLabel(snapshot: TeamworkSnapshot | null): { text: string; tone: string } {
  const state = snapshot?.keepAlive.state ?? 'none';
  if (state === 'background_teamwork') return { text: '后台保活中', tone: 'live' };
  if (state === 'active_turn') return { text: '回合执行中', tone: 'active' };
  if (state === 'idle_warm') return { text: '热连接', tone: 'warm' };
  return { text: '未保活', tone: 'idle' };
}

export function TeamworkPane({
  roomId,
  teamwork,
  dark,
  workspacePath,
  selectRequest,
  onRefresh,
  onStopSession,
  onPreviewLocalFile,
}: Props) {
  const [subTab, setSubTab] = useState<TeamworkSubTab>('feed');
  const [selectedAgentId, setSelectedAgentId] = useState<string | undefined>();
  const [showWideRail, setShowWideRail] = useState(true);
  const [showAgentMsgs, setShowAgentMsgs] = useState(true);
  const [showBgTasks, setShowBgTasks] = useState(false);
  const [showSystemNotices, setShowSystemNotices] = useState(false);
  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [stopping, setStopping] = useState(false);

  const [transcript, setTranscript] = useState<TeamworkTranscriptResponse | null>(null);
  const [transcriptLoading, setTranscriptLoading] = useState(false);
  const [transcriptError, setTranscriptError] = useState('');
  const [fullStepOverrides, setFullStepOverrides] = useState<Record<number, TeamworkTranscriptStep>>({});
  const [loadingFullStepIndex, setLoadingFullStepIndex] = useState<number | null>(null);

  const [selectedFilePath, setSelectedFilePath] = useState<string | undefined>();
  const [filePreview, setFilePreview] = useState<TeamworkFilePreview | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState('');

  const transcriptListRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const loadedTranscriptKeyRef = useRef<string>('');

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
    setTranscriptError('');
    setFullStepOverrides({});
    setLoadingFullStepIndex(null);
    setSelectedFilePath(undefined);
    setFilePreview(null);
    setQuery('');
    loadedTranscriptKeyRef.current = '';
    stickToBottomRef.current = true;
  }, [roomId]);

  const loadTranscript = useCallback(
    async (convId: string, options?: { fullStep?: number; silent?: boolean }) => {
      if (!roomId) return;
      const fullStep = options?.fullStep;
      if (fullStep !== undefined) {
        setLoadingFullStepIndex(fullStep);
      } else if (!options?.silent) {
        setTranscriptLoading(true);
        setTranscriptError('');
      }
      try {
        const res = await getTeamworkAgentTranscript(roomId, convId, {
          limit: 120,
          ...(fullStep !== undefined ? { fullStep } : {}),
        });
        if (fullStep !== undefined) {
          const fullRecord = res.steps.find((step) => step.stepIndex === fullStep);
          if (fullRecord) {
            setFullStepOverrides((prev) => ({
              ...prev,
              [fullStep]: fullRecord,
            }));
          }
          setTranscript((prev) => prev ?? res);
        } else {
          setTranscript(res);
        }
      } catch (err) {
        if (!options?.silent && fullStep === undefined) {
          setTranscriptError(err instanceof Error ? err.message : '读取成员轨迹失败');
        }
      } finally {
        if (fullStep !== undefined) {
          setLoadingFullStepIndex((prev) => (prev === fullStep ? null : prev));
        } else if (!options?.silent) {
          setTranscriptLoading(false);
        }
      }
    },
    [roomId],
  );

  // Load selected agent transcript (and silently refresh when teamwork.revision updates).
  const activeTranscriptAgentId = selectedAgentId ?? teamwork?.agents[0]?.conversationId;
  useEffect(() => {
    if (subTab !== 'transcript' || !roomId || !activeTranscriptAgentId) return;
    if (selectedAgentId !== activeTranscriptAgentId) {
      setSelectedAgentId(activeTranscriptAgentId);
      return;
    }
    const key = `${roomId}:${activeTranscriptAgentId}`;
    const isSwitch = loadedTranscriptKeyRef.current !== key;
    if (isSwitch) {
      loadedTranscriptKeyRef.current = key;
      stickToBottomRef.current = true;
      setTranscript(null);
      setFullStepOverrides({});
      setLoadingFullStepIndex(null);
      void loadTranscript(activeTranscriptAgentId);
    } else {
      void loadTranscript(activeTranscriptAgentId, { silent: true });
    }
  }, [subTab, roomId, activeTranscriptAgentId, selectedAgentId, teamwork?.revision, loadTranscript]);

  const mergedTranscriptSteps = useMemo(() => {
    const rawSteps = transcript?.steps ?? [];
    if (Object.keys(fullStepOverrides).length === 0) return rawSteps;
    return rawSteps.map((step) => fullStepOverrides[step.stepIndex] ?? step);
  }, [transcript?.steps, fullStepOverrides]);

  const groupedTranscript = useMemo(
    () => groupTranscriptSteps(mergedTranscriptSteps, teamwork?.agents ?? []),
    [mergedTranscriptSteps, teamwork?.agents],
  );

  const transcriptStats = useMemo(() => {
    let turns = 0;
    let tools = 0;
    for (const item of groupedTranscript) {
      if (item.kind === 'agent_turn') {
        turns += 1;
        tools += item.toolCalls.length;
      }
    }
    return { turns, tools };
  }, [groupedTranscript]);

  // Keep transcript scrolled to the latest activity on agent load or while following bottom.
  useEffect(() => {
    if (subTab !== 'transcript' || !transcript) return;
    if (!stickToBottomRef.current) return;
    const el = transcriptListRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [subTab, transcript?.conversationId, transcript?.totalSteps]);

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

  const knownAgentIds = useMemo(
    () => new Set((teamwork?.agents ?? []).map((a) => a.conversationId.toLowerCase())),
    [teamwork?.agents],
  );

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
  const idleCount = agents.filter((a) => a.depth > 0 && a.state === 'idle').length;
  const subagentTotal = Math.max(0, agents.length - 1);
  const statusSummaryText =
    idleCount > 0
      ? `${aliveCount}/${subagentTotal} 运行中 · ${idleCount} 待命`
      : `${aliveCount}/${subagentTotal} 运行中`;
  const keepAlive = keepAliveLabel(teamwork);
  const canStopSession = Boolean(
    onStopSession
    && (teamwork?.keepAlive.state === 'background_teamwork' || teamwork?.keepAlive.state === 'idle_warm'),
  );
  const stopButtonLabel =
    teamwork?.keepAlive.state === 'background_teamwork' ? '停止后台团队' : '释放热连接';

  const activeAgentRole =
    transcript?.role
    || agents.find((a) => a.conversationId === activeTranscriptAgentId)?.role
    || '选择成员';

  async function handleRefresh() {
    if (!onRefresh || refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh();
      if (subTab === 'transcript' && activeTranscriptAgentId) {
        await loadTranscript(activeTranscriptAgentId);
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
      <div className="flex h-full min-h-0 flex-col bg-[var(--wb-bg)] text-[12.5px]">
        <div className="m-auto flex max-w-[300px] flex-col items-center gap-2 p-6 text-center text-[var(--wb-muted)]">
          <Users size={24} className="opacity-50" aria-hidden="true" />
          <div className="text-[13.5px] font-semibold text-[var(--wb-ink)]">暂无 AGY Teamwork 活动</div>
          <p className="m-0 text-[12px] leading-[1.55]">
            当当前会话使用 <code>/teamwork</code> 启动多智能体协作时，子智能体拓扑、内部消息交流流与共享产物会自动出现在这里。
          </p>
        </div>
      </div>
    );
  }

  const subTabButtonClass =
    'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-[6px] border-0 bg-transparent px-2.5 text-[11.5px] font-medium whitespace-nowrap text-[var(--wb-muted)] transition-[background-color,color,box-shadow] duration-150 hover:text-[var(--wb-ink)] aria-selected:bg-[var(--wb-surface)] aria-selected:text-[var(--wb-ink)] aria-selected:shadow-[0_1px_2px_rgba(0,0,0,0.08)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50';

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--wb-bg)] text-[12.5px]">
      <header className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-surface)_55%,var(--wb-bg))] px-3">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--wb-elevated)] px-2 py-0.5 text-[11px] font-semibold text-[var(--wb-ink-secondary)]"
          >
            <span
              className={cn(
                'size-1.5 rounded-full bg-[var(--wb-muted)]',
                (keepAlive.tone === 'active' || keepAlive.tone === 'live') &&
                  'bg-good shadow-[0_0_0_3px_color-mix(in_srgb,var(--good)_22%,transparent)]',
                keepAlive.tone === 'warm' && 'bg-warn',
              )}
              aria-hidden="true"
            />
            <span>{keepAlive.text}</span>
          </span>
          <span className="truncate whitespace-nowrap text-[11.5px] tabular-nums text-[var(--wb-muted)]">
            {statusSummaryText}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {agents.length > 0 && (
            <button
              type="button"
              className="wb-icon-btn hidden @[720px]/workbench:inline-flex"
              aria-pressed={showWideRail}
              title={showWideRail ? '隐藏成员侧栏' : '显示成员侧栏'}
              aria-label={showWideRail ? '隐藏成员侧栏' : '显示成员侧栏'}
              onClick={() => setShowWideRail((prev) => !prev)}
            >
              <PanelLeft size={14} />
            </button>
          )}
          <button
            type="button"
            className="wb-icon-btn"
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
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[6px] border border-[color-mix(in_srgb,var(--danger)_36%,transparent)] bg-danger-soft px-2 text-[11.5px] font-medium whitespace-nowrap text-danger hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              disabled={stopping}
              title="关闭后台保活的 AGY ACP 会话进程"
              onClick={() => void handleStop()}
            >
              {stopping ? <Loader2 size={12} className="spin" /> : <Square size={11} />}
              <span>{stopButtonLabel}</span>
            </button>
          )}
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col @[720px]/workbench:flex-row">
        <AgentTopologyRail
          agents={agents}
          selectedAgentId={selectedAgentId}
          activeTranscriptAgentId={activeTranscriptAgentId}
          subTab={subTab}
          clockNow={clockNow}
          showWideRail={showWideRail}
          onSelectAgent={(convId) =>
            setSelectedAgentId((prev) =>
              subTab === 'transcript'
                ? convId
                : prev === convId
                  ? undefined
                  : convId,
            )
          }
          onClearFilter={() => setSelectedAgentId(undefined)}
        />

        <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--wb-bg)]">
          <div className="flex h-10 shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-[var(--wb-border)] bg-[var(--wb-bg)] px-3.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <div
              className="inline-flex shrink-0 items-center gap-0.5 rounded-[8px] bg-[var(--wb-elevated)] p-0.5"
              role="tablist"
              aria-label="Teamwork 内容视图"
            >
              <button
                type="button"
                role="tab"
                aria-selected={subTab === 'feed'}
                className={subTabButtonClass}
                onClick={() => setSubTab('feed')}
              >
                <MessageSquare size={12.5} aria-hidden="true" />
                <span>交流流</span>
                <span className="text-[10.5px] tabular-nums text-[var(--wb-muted)]">
                  {filteredMessages.length}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={subTab === 'transcript'}
                className={subTabButtonClass}
                onClick={() => setSubTab('transcript')}
              >
                <TerminalSquare size={12.5} aria-hidden="true" />
                <span>成员轨迹</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={subTab === 'files'}
                className={subTabButtonClass}
                onClick={() => setSubTab('files')}
              >
                <FileText size={12.5} aria-hidden="true" />
                <span>共享文档</span>
                <span className="text-[10.5px] tabular-nums text-[var(--wb-muted)]">
                  {files.length}
                </span>
              </button>
            </div>

            {subTab === 'transcript' && (
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className="hidden min-w-0 truncate text-[12px] font-medium text-[var(--wb-ink)] @[520px]/workbench:inline"
                  title={activeAgentRole}
                >
                  {activeAgentRole}
                </span>
                {transcript && transcriptStats.turns > 0 && (
                  <span className="hidden shrink-0 rounded-full bg-[var(--wb-elevated)] px-2 py-0.5 text-[10.5px] tabular-nums text-[var(--wb-muted)] @[420px]/workbench:inline-flex">
                    {transcriptStats.turns} 轮
                    {transcriptStats.tools > 0 ? ` · ${transcriptStats.tools} 工具` : ''}
                  </span>
                )}
                {groupedTranscript.length > 0 && (
                  <button
                    type="button"
                    className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] border border-[var(--wb-border)] bg-[var(--wb-surface)] px-2 text-[11px] font-medium text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)]/70 hover:text-[var(--wb-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                    title="滚动到最新进展"
                    onClick={() => {
                      stickToBottomRef.current = true;
                      const el = transcriptListRef.current;
                      if (el) el.scrollTop = el.scrollHeight;
                    }}
                  >
                    <ArrowDown size={11.5} aria-hidden="true" />
                    <span>最新</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {subTab === 'feed' && (
            <MessageFeed
              roomId={roomId}
              messages={filteredMessages}
              dark={dark}
              knownAgentIds={knownAgentIds}
              workspacePath={workspacePath}
              showAgentMsgs={showAgentMsgs}
              showBgTasks={showBgTasks}
              showSystemNotices={showSystemNotices}
              query={query}
              onToggleAgentMsgs={() => setShowAgentMsgs((v) => !v)}
              onToggleBgTasks={() => setShowBgTasks((v) => !v)}
              onToggleSystemNotices={() => setShowSystemNotices((v) => !v)}
              onQueryChange={setQuery}
              onSelectAgent={(convId) => setSelectedAgentId(convId)}
              onPreviewLocalFile={onPreviewLocalFile}
            />
          )}

          {subTab === 'transcript' && (
            <div className="flex min-h-0 flex-1 flex-col">
              {transcriptError && (
                <div role="alert" className="mx-4 mt-3 rounded-[8px] bg-danger-soft px-3 py-2 text-[12px] text-danger">
                  {transcriptError}
                </div>
              )}
              {transcriptLoading && !transcript && (
                <div className="flex items-center justify-center gap-1.5 px-4 py-10 text-[12px] text-[var(--wb-muted)]">
                  <Loader2 size={14} className="spin" aria-hidden="true" />
                  <span>正在读取轨迹...</span>
                </div>
              )}

              <div
                ref={transcriptListRef}
                className="flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
                onScroll={({ currentTarget: el }) => {
                  stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
                }}
              >
                {transcript?.hasMore && (
                  <div className="pt-3 text-center text-[11px] tabular-nums text-[var(--wb-muted)]">
                    已显示最近 {transcript.steps.length} / {transcript.totalSteps} 条原始步骤
                  </div>
                )}
                {groupedTranscript.length > 0 && (
                  <TranscriptTimeline
                    items={groupedTranscript}
                    dark={dark}
                    workspacePath={workspacePath}
                    loadingFullStepIndex={loadingFullStepIndex}
                    onLoadFullStep={
                      activeTranscriptAgentId
                        ? (stepIndex) => void loadTranscript(activeTranscriptAgentId, { fullStep: stepIndex })
                        : undefined
                    }
                    onPreviewLocalFile={onPreviewLocalFile}
                  />
                )}
                {!transcriptLoading && transcript && groupedTranscript.length === 0 && (
                  <div className="flex items-center justify-center gap-1.5 px-4 py-10 text-[12px] text-[var(--wb-muted)]">
                    该成员暂无可展示的轨迹记录。
                  </div>
                )}
              </div>
            </div>
          )}

          {subTab === 'files' && (
            <div className="flex min-h-0 flex-1 flex-col @[900px]/workbench:flex-row">
              {files.length === 0 ? (
                <div className="m-auto flex items-center justify-center gap-1.5 px-4 py-10 text-[12px] text-[var(--wb-muted)]">
                  暂无 Teamwork 共享产物文档。
                </div>
              ) : (
                <>
                  <div className="flex max-h-[150px] shrink-0 flex-col gap-0.5 overflow-y-auto border-b border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-chrome)_38%,var(--wb-bg))] p-1.5 @[900px]/workbench:max-h-none @[900px]/workbench:w-[220px] @[900px]/workbench:border-e @[900px]/workbench:border-b-0">
                    {files.map((file) => {
                      const selected = selectedFilePath === file.relativePath;
                      return (
                        <button
                          key={`${file.ownerConversationId}:${file.relativePath}`}
                          type="button"
                          className={cn(
                            'flex w-full cursor-pointer items-center justify-start gap-1.5 rounded-[7px] border-0 px-2 py-1.5 text-left text-[12px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset',
                            selected
                              ? 'bg-[var(--wb-surface)] font-medium text-[var(--wb-ink)] shadow-xs ring-1 ring-[var(--wb-border-strong)]'
                              : 'bg-transparent text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)]/70 hover:text-[var(--wb-ink)]',
                          )}
                          aria-pressed={selected}
                          onClick={() => void loadFile(file.relativePath)}
                        >
                          <FileText size={12.5} className="shrink-0 opacity-70" aria-hidden="true" />
                          <span className="min-w-0 flex-1 truncate">{file.relativePath}</span>
                          <span className="shrink-0 whitespace-nowrap text-[10.5px] tabular-nums text-[var(--wb-muted)]">
                            {formatBytes(file.byteSize)}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                    {fileLoading && (
                      <div className="flex items-center justify-center gap-1.5 px-4 py-10 text-[12px] text-[var(--wb-muted)]">
                        <Loader2 size={14} className="spin" aria-hidden="true" />
                        <span>加载文档中...</span>
                      </div>
                    )}
                    {fileError && (
                      <div role="alert" className="mx-4 mt-3 rounded-[8px] bg-danger-soft px-3 py-2 text-[12px] text-danger">
                        {fileError}
                      </div>
                    )}
                    {!fileLoading && filePreview && (
                      <>
                        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--wb-border)] px-3.5 py-1.5 text-[11.5px] text-[var(--wb-muted)]">
                          <code className="truncate">{filePreview.relativePath}</code>
                          <span className="shrink-0 tabular-nums">{formatBytes(filePreview.byteSize)}</span>
                        </div>
                        <div className="flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
                          <div className="mx-auto w-full max-w-[820px] px-4 py-4">
                            <MarkdownContent
                              content={filePreview.content}
                              dark={dark}
                              workspacePath={workspacePath}
                              onPreviewLocalFile={onPreviewLocalFile}
                            />
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
