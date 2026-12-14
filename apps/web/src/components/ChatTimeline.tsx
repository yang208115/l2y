import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentKind,
  Artifact,
  ArtifactType,
  AskQuestionPrompt,
  ChatMessage,
  MessageSegment,
  Persona,
  PlanStep,
  StreamingDraft,
} from '@l2y/shared';
import {
  ArrowDown,
  Brain,
  Check,
  CheckCircle2,
  ChevronRight,
  Circle,
  Copy,
  Download,
  FileCode2,
  FileDiff,
  FileJson,
  FileText,
  Image as ImageIcon,
  Loader2,
  MinusCircle,
  Pencil,
  TerminalSquare,
  Undo2,
  Wrench,
  XCircle,
} from 'lucide-react';
import { formatBytes, formatClockTime, formatRelativeTime } from '../format.js';
import { AgentAvatar } from './Avatar.js';
import { MarkdownContent } from './MarkdownContent.js';
import { QuestionCard, stripFallbackQuestionText } from './QuestionCard.js';
import { groupMessagesIntoTurns, TurnJumpRail } from './TurnJumpRail.js';

function seconds(ms: number) {
  return `${Math.max(0, ms / 1000).toFixed(1)}s`;
}

const SAFE_INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function isInlineImageArtifact(artifact?: Artifact): boolean {
  const mime = artifact?.mimeType?.split(';')[0]?.trim().toLowerCase();
  return Boolean(mime && SAFE_INLINE_IMAGE_MIMES.has(mime));
}

function artifactIcon(type: ArtifactType, mimeType?: string) {
  switch (type) {
    case 'git_diff':
      return FileDiff;
    case 'command_log':
      return TerminalSquare;
    case 'structured_json':
      return FileJson;
    case 'file_snapshot':
      return FileCode2;
    case 'uploaded_file':
      return mimeType?.startsWith('image/') ? ImageIcon : FileText;
    case 'generated_image':
      return ImageIcon;
    case 'markdown_report':
    default:
      return FileText;
  }
}

function agentLabel(agent: string): string {
  if (agent === 'codex') return 'Codex';
  if (agent === 'agy') return 'Agy';
  return '个人助手';
}

function toolStatusLabel(status: string): string {
  if (status === 'running') return '运行中';
  if (status === 'completed') return '已完成';
  if (status === 'error') return '出错';
  return status;
}

function ReasoningTrace({
  reasoning,
  durationMs,
  active = false,
}: {
  reasoning: string;
  durationMs: number;
  active?: boolean;
}) {
  if (!reasoning) return null;
  return (
    <details className="trace">
      <summary>
        <Brain size={14} />
        <span>
          {active ? '思考中' : '思考了'} {seconds(durationMs)}
        </span>
        <ChevronRight size={14} className="chevron" />
      </summary>
      <div className="trace-body whitespace-pre-wrap leading-relaxed text-[var(--ink-secondary)]">
        {reasoning}
      </div>
    </details>
  );
}

function ToolOutputPreview({ text, running }: { text: string; running: boolean }) {
  const preRef = useRef<HTMLPreElement>(null);
  const followRef = useRef(true);

  useLayoutEffect(() => {
    const el = preRef.current;
    if (el && running && followRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [text, running]);

  return (
    <pre
      ref={preRef}
      className="preview tool-output-preview"
      onScroll={({ currentTarget: el }) => {
        followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
    >
      {text}
    </pre>
  );
}

function StepsChecklist({ steps }: { steps?: PlanStep[] }) {
  if (!steps?.length) return null;
  const doneCount = steps.filter((step) => step.status === 'done').length;

  return (
    <div className="steps-card">
      <div className="steps-card-head">
        <span>
          执行进度 · {doneCount}/{steps.length}
        </span>
      </div>
      <ul className="steps-list">
        {steps.map((step, idx) => (
          <li key={`${idx}-${step.title}`} className="step-item" data-status={step.status}>
            <span className="step-icon" aria-hidden="true">
              {step.status === 'done' ? (
                <CheckCircle2 size={14} />
              ) : step.status === 'in_progress' ? (
                <Loader2 size={14} className="spin" />
              ) : step.status === 'failed' ? (
                <XCircle size={14} />
              ) : step.status === 'skipped' ? (
                <MinusCircle size={14} />
              ) : (
                <Circle size={14} />
              )}
            </span>
            <span className="step-title">{step.title}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ToolsTrace({
  toolCalls,
  liveNow,
  agent,
}: {
  toolCalls?: StreamingDraft['toolCalls'];
  liveNow?: number;
  agent?: AgentKind;
}) {
  if (!toolCalls?.length) return null;
  return (
    <details className="trace">
      <summary>
        <Wrench size={14} />
        <span>{toolCalls.length} 次工具调用</span>
        <ChevronRight size={14} className="chevron" />
      </summary>
      <div className="trace-body">
        {toolCalls.map((call) => {
          const isRunning = call.status === 'running';
          const elapsedMs =
            call.startedAt !== undefined
              ? call.finishedAt !== undefined
                ? Math.max(0, call.finishedAt - call.startedAt)
                : liveNow !== undefined
                  ? Math.max(0, liveNow - call.startedAt)
                  : undefined
              : undefined;
          const showWaitingHint = isRunning && !call.outputSummary && (elapsedMs ?? 0) >= 2000;
          const waitingHint =
            agent === 'agy' && call.toolName === 'run_command'
              ? '命令正在 Agy 中执行，Agy ACP 协议将在命令完成后返回完整输出…'
              : '正在执行，等待输出…';

          return (
            <div
              key={call.toolCallId}
              className="tool-call-row"
              data-running={isRunning ? 'true' : undefined}
            >
              <div className="tool-call-head">
                <code>{call.toolName}</code>
                {call.inputSummary && (
                  <span className="tool-call-input" title={call.inputSummary}>
                    {call.inputSummary}
                  </span>
                )}
                <span className={`tool-status ${call.status}`}>
                  {toolStatusLabel(call.status)}
                  {elapsedMs !== undefined ? ` ${seconds(elapsedMs)}` : ''}
                </span>
              </div>
              {call.outputSummary ? (
                <ToolOutputPreview text={call.outputSummary} running={isRunning} />
              ) : (
                showWaitingHint && <div className="tool-waiting-hint">{waitingHint}</div>
              )}
            </div>
          );
        })}
      </div>
    </details>
  );
}

function Trace({
  reasoning,
  reasoningDurationMs = 0,
  toolCalls,
  liveNow,
  agent,
}: {
  reasoning?: string;
  reasoningDurationMs?: number;
  toolCalls?: StreamingDraft['toolCalls'];
  liveNow?: number;
  agent?: AgentKind;
}) {
  if (!reasoning && !toolCalls?.length) return null;
  return (
    <>
      {reasoning && <ReasoningTrace reasoning={reasoning} durationMs={reasoningDurationMs} />}
      <ToolsTrace
        toolCalls={toolCalls}
        liveNow={liveNow}
        agent={agent}
      />
    </>
  );
}

function TurnSegments({
  segments,
  reasoning,
  reasoningDurationMs = 0,
  toolCalls,
  content,
  questions,
  dark,
  liveNow,
  agent,
}: {
  segments?: MessageSegment[];
  reasoning?: string;
  reasoningDurationMs?: number;
  toolCalls?: StreamingDraft['toolCalls'];
  content: string;
  questions?: AskQuestionPrompt;
  dark: boolean;
  liveNow?: number;
  agent?: AgentKind;
}) {
  const displayContent = questions ? stripFallbackQuestionText(content, questions) : content;

  if (!segments?.length) {
    return (
      <>
        <Trace
          reasoning={reasoning}
          reasoningDurationMs={reasoningDurationMs}
          toolCalls={toolCalls}
          liveNow={liveNow}
          agent={agent}
        />
        {displayContent && <MarkdownContent content={displayContent} dark={dark} />}
      </>
    );
  }

  let renderedTextCount = 0;
  const nodes = segments.map((seg, idx) => {
    if (seg.type === 'reasoning') {
      const durationMs =
        seg.durationMs +
        (seg.startedAt !== undefined && liveNow !== undefined
          ? Math.max(0, liveNow - seg.startedAt)
          : 0);
      return (
        <ReasoningTrace
          key={`r-${idx}`}
          reasoning={seg.content}
          durationMs={durationMs}
          active={seg.startedAt !== undefined && liveNow !== undefined}
        />
      );
    }
    if (seg.type === 'tools') {
      return (
        <ToolsTrace
          key={`t-${idx}`}
          toolCalls={seg.calls}
          liveNow={liveNow}
          agent={agent}
        />
      );
    }
    const cleaned = questions ? stripFallbackQuestionText(seg.content, questions) : seg.content;
    if (!cleaned.trim()) return null;
    renderedTextCount++;
    return (
      <div key={`m-${idx}`} className="turn-text-segment">
        <MarkdownContent content={cleaned} dark={dark} />
      </div>
    );
  });

  return (
    <>
      {nodes}
      {renderedTextCount === 0 && displayContent.trim().length > 0 && (
        <MarkdownContent content={displayContent} dark={dark} />
      )}
    </>
  );
}

function Author({
  agent,
  name,
  persona,
  timestamp,
  copyText,
}: {
  agent: string;
  name: string;
  persona?: Persona;
  timestamp?: number;
  copyText?: string;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <header className="author-bar">
      <AgentAvatar agent={agent} persona={persona} size={28} />
      <span className="author-name">{name}</span>
      <span className="agent-tag" data-agent={agent}>
        {agentLabel(agent)}
      </span>
      <div className="author-actions">
        {timestamp !== undefined && <span className="msg-time">{formatClockTime(timestamp)}</span>}
        {copyText && (
          <button
            type="button"
            className="copy-msg-btn"
            data-copied={copied ? 'true' : 'false'}
            aria-label="复制消息"
            onClick={() => {
              void navigator.clipboard.writeText(copyText).then(() => setCopied(true)).catch(() => {});
            }}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        )}
      </div>
    </header>
  );
}

function LiveAnswer({
  draft,
  persona,
  dark,
}: {
  draft: StreamingDraft;
  persona?: Persona;
  dark: boolean;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 200);
    return () => window.clearInterval(timer);
  }, []);

  const displayContent = draft.questions
    ? stripFallbackQuestionText(draft.content, draft.questions)
    : draft.content;
  const runningTool = [...draft.toolCalls].reverse().find((call) => call.status === 'running');
  const lastSeg = draft.segments?.at(-1);
  const latestRunningTool =
    lastSeg?.type === 'tools'
      ? [...lastSeg.calls].reverse().find((call) => call.status === 'running')
      : undefined;
  const activeStepIdx = draft.steps?.findIndex((step) => step.status === 'in_progress') ?? -1;
  const activeStep = activeStepIdx >= 0 ? draft.steps?.[activeStepIdx] : undefined;

  let phase: 'waiting_approval' | 'tool' | 'thinking' | 'responding' | 'running';
  let phaseLabel: string;
  let liveDetail: string | undefined;

  if (draft.status === 'waiting_approval') {
    phase = 'waiting_approval';
    phaseLabel = '等待审批';
    liveDetail =
      draft.statusDetail ||
      (runningTool ? `等待批准 ${runningTool.toolName}` : '请在下方确认工具权限');
  } else if (draft.reasoningStart !== undefined) {
    phase = 'thinking';
    phaseLabel = '思考中';
    liveDetail = draft.statusDetail;
  } else if (latestRunningTool) {
    phase = 'tool';
    phaseLabel = '执行工具';
    liveDetail =
      draft.statusDetail ||
      `正在调用 ${latestRunningTool.toolName}${latestRunningTool.inputSummary ? ` · ${latestRunningTool.inputSummary}` : ''}`;
  } else if (activeStep) {
    phase = 'running';
    phaseLabel = '执行中';
    liveDetail =
      draft.statusDetail ||
      `步骤 ${activeStepIdx + 1}/${draft.steps!.length} · ${activeStep.title}`;
  } else if (runningTool) {
    phase = 'tool';
    phaseLabel = '后台执行中';
    liveDetail =
      draft.statusDetail ||
      `${runningTool.toolName}${runningTool.inputSummary ? ` · ${runningTool.inputSummary}` : ''}`;
  } else if (lastSeg?.type === 'text' && displayContent.trim().length > 0) {
    phase = 'responding';
    phaseLabel = '回复中';
    liveDetail = draft.statusDetail;
  } else {
    phase = 'running';
    phaseLabel = '处理中';
    liveDetail =
      draft.statusDetail ||
      (draft.toolCalls.length > 0 ? '正在整理结果...' : '正在连接模型...');
  }

  return (
    <article className="msg-row">
      <div className="agent-turn" data-agent={draft.agent}>
        <Author
          agent={draft.agent}
          name={draft.agent === 'personal' ? persona?.name ?? '个人助手' : agentLabel(draft.agent)}
          persona={persona}
        />
        <TurnSegments
          segments={draft.segments}
          reasoning={draft.reasoning}
          toolCalls={draft.toolCalls}
          reasoningDurationMs={
            draft.reasoningDurationMs +
            (draft.reasoningStart ? Math.max(0, now - draft.reasoningStart) : 0)
          }
          content={draft.content}
          questions={draft.questions}
          dark={dark}
          liveNow={now}
          agent={draft.agent}
        />
        {draft.questions && (
          <QuestionCard prompt={draft.questions} answered={false} disabled />
        )}
        <StepsChecklist steps={draft.steps} />
        <div className="elapsed-strip" data-phase={phase} role="status" aria-live="polite">
          <span className="elapsed-pulse" data-phase={phase} aria-hidden="true" />
          <span>{phaseLabel}</span>
          <span>{seconds(now - draft.startedAt)}</span>
          {liveDetail && <span className="muted truncate max-w-[340px]">{liveDetail}</span>}
        </div>
      </div>
    </article>
  );
}

interface Props {
  messages: ChatMessage[];
  streaming: StreamingDraft | null;
  artifacts: Artifact[];
  busy?: boolean;
  onSelectArtifact: (artifact: Artifact) => void;
  onAnswerQuestions?: (content: string, targetAgent?: AgentKind) => Promise<void>;
  onRollbackMessage?: (message: ChatMessage) => Promise<void>;
  onEditMessage?: (message: ChatMessage, content: string) => Promise<void>;
  persona?: Persona;
  dark: boolean;
}

function checkScrollTargetGroupSupport(): boolean {
  return (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('scroll-target-group: auto')
  );
}

export function ChatTimeline({
  messages,
  streaming,
  artifacts,
  busy = false,
  onSelectArtifact,
  onAnswerQuestions,
  onRollbackMessage,
  onEditMessage,
  persona,
  dark,
}: Props) {
  const timelineRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const [away, setAway] = useState(false);
  const [clockNow, setClockNow] = useState(Date.now);
  const [copiedUserId, setCopiedUserId] = useState<string>();
  const [editingId, setEditingId] = useState<string>();
  const [editDraft, setEditDraft] = useState('');
  const [actingId, setActingId] = useState<string>();
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    const timer = window.setInterval(() => setClockNow(Date.now()), 30_000);
    return () => {
      window.clearInterval(timer);
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyUserMessage = useCallback((msg: ChatMessage) => {
    if (!msg.content.trim()) return;
    void navigator.clipboard
      .writeText(msg.content)
      .then(() => {
        setCopiedUserId(msg.id);
        if (copyTimerRef.current !== undefined) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedUserId(undefined);
          copyTimerRef.current = undefined;
        }, 1600);
      })
      .catch(() => {});
  }, []);

  const handleRollback = useCallback(
    async (msg: ChatMessage) => {
      if (!onRollbackMessage || busy || actingId) return;
      setActingId(msg.id);
      try {
        await onRollbackMessage(msg);
      } finally {
        setActingId(undefined);
      }
    },
    [onRollbackMessage, busy, actingId],
  );

  const handleCommitEdit = useCallback(
    async (msg: ChatMessage) => {
      if (!onEditMessage || busy || actingId) return;
      const trimmed = editDraft.trim();
      if (!trimmed && msg.artifactIds.length === 0) return;
      setActingId(msg.id);
      try {
        await onEditMessage(msg, trimmed);
        setEditingId(undefined);
        setEditDraft('');
      } catch {
        // Error surfaced by parent; keep inline editor open so user doesn't lose draft.
      } finally {
        setActingId(undefined);
      }
    },
    [onEditMessage, busy, actingId, editDraft],
  );

  const supportsScrollTargetGroup = useMemo(checkScrollTargetGroupSupport, []);
  const turns = useMemo(() => groupMessagesIntoTurns(messages), [messages]);
  const [visibleTurnIds, setVisibleTurnIds] = useState<Set<string>>(() => new Set());
  const [activeTurnId, setActiveTurnId] = useState<string | undefined>(() => turns[turns.length - 1]?.id);
  const [highlightedTurnId, setHighlightedTurnId] = useState<string | undefined>(undefined);
  const sectionRefs = useRef<Map<string, HTMLElement>>(new Map());
  const highlightTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== undefined) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (turns.length === 0) {
      setVisibleTurnIds(new Set());
      setActiveTurnId(undefined);
      return;
    }
    setActiveTurnId((prev) => (prev && turns.some((t) => t.id === prev) ? prev : turns[turns.length - 1].id));
  }, [turns]);

  useEffect(() => {
    const el = timelineRef.current;
    if (!el || turns.length === 0) return;

    const getNativeCurrentId = (): string | undefined => {
      if (!supportsScrollTargetGroup) return undefined;
      const wrap = el.closest('.timeline-wrap');
      return wrap?.querySelector<HTMLElement>('.turn-rail-ticks a:target-current')?.dataset.turnId;
    };

    const visibleMap = new Map<string, boolean>();
    const syncVisibility = () => {
      const nextVisible = new Set<string>();
      for (const turn of turns) {
        if (visibleMap.get(turn.id)) nextVisible.add(turn.id);
      }
      setVisibleTurnIds(nextVisible);

      const nativeId = getNativeCurrentId();
      if (nativeId) {
        setActiveTurnId(nativeId);
        return;
      }

      const firstVisible = turns.find((t) => nextVisible.has(t.id));
      if (firstVisible) {
        setActiveTurnId(firstVisible.id);
        return;
      }

      const rootTop = el.getBoundingClientRect().top;
      let closestId: string | undefined;
      let closestDist = Infinity;
      for (const turn of turns) {
        const node = sectionRefs.current.get(turn.id);
        if (!node) continue;
        const dist = Math.abs(node.getBoundingClientRect().top - rootTop);
        if (dist < closestDist) {
          closestDist = dist;
          closestId = turn.id;
        }
      }
      if (closestId) setActiveTurnId(closestId);
    };

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.turnId;
          if (id) visibleMap.set(id, entry.isIntersecting);
        }
        syncVisibility();
      },
      { root: el, threshold: [0, 0.1, 0.5] },
    );

    for (const turn of turns) {
      const node = sectionRefs.current.get(turn.id);
      if (node) observer.observe(node);
    }

    const handleScrollEnd = () => {
      const nativeId = getNativeCurrentId();
      if (nativeId) {
        setActiveTurnId(nativeId);
      }
    };

    let rafId: number | undefined;
    if (supportsScrollTargetGroup) {
      el.addEventListener('scrollend', handleScrollEnd);
      rafId = window.requestAnimationFrame(handleScrollEnd);
    }

    return () => {
      observer.disconnect();
      if (rafId !== undefined) {
        window.cancelAnimationFrame(rafId);
      }
      if (supportsScrollTargetGroup) {
        el.removeEventListener('scrollend', handleScrollEnd);
      }
    };
  }, [supportsScrollTargetGroup, turns]);

  useLayoutEffect(() => {
    const el = timelineRef.current;
    if (el && followRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, streaming]);

  function jumpToLatest() {
    const el = timelineRef.current;
    if (!el) return;
    followRef.current = true;
    setAway(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }

  const jumpToTurn = useCallback((turnId: string, anchorId: string) => {
    const el = timelineRef.current;
    const target = sectionRefs.current.get(turnId) ?? document.getElementById(anchorId);
    if (!el || !target) return;

    followRef.current = false;
    const targetTop = Math.max(
      0,
      target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 20,
    );
    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    setAway(maxScrollTop - targetTop >= 64);

    const reducedMotion =
      typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ top: targetTop, behavior: reducedMotion ? 'auto' : 'smooth' });

    setActiveTurnId(turnId);
    target.focus({ preventScroll: true });

    if (highlightTimerRef.current !== undefined) {
      window.clearTimeout(highlightTimerRef.current);
    }
    setHighlightedTurnId(turnId);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedTurnId(undefined);
      highlightTimerRef.current = undefined;
    }, 1200);
  }, []);

  return (
    <div className="timeline-wrap" data-has-rail={turns.length > 0 ? 'true' : undefined}>
      <div
        ref={timelineRef}
        className="timeline"
        data-has-rail={turns.length > 0 ? 'true' : undefined}
        role="region"
        aria-label="会话消息记录"
        tabIndex={0}
        onScroll={({ currentTarget: el }) => {
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
          followRef.current = atBottom;
          setAway(!atBottom);
        }}
      >
        <div className="timeline-inner">
          {turns.map((turn, turnIdx) => (
            <section
              key={turn.id}
              id={turn.anchorId}
              data-turn-id={turn.id}
              tabIndex={-1}
              className="turn-section"
              data-highlighted={highlightedTurnId === turn.id ? 'true' : undefined}
              ref={(node) => {
                if (node) sectionRefs.current.set(turn.id, node);
                else sectionRefs.current.delete(turn.id);
              }}
            >
              {turn.items.map(({ message: msg, flatIndex }) => {
                const displayContent = msg.questions
                  ? stripFallbackQuestionText(msg.content, msg.questions)
                  : msg.content;
                const answered = msg.questions
                  ? messages.slice(flatIndex + 1).some((m) => m.senderType === 'user')
                  : false;
                const replyTarget: AgentKind | undefined =
                  msg.senderType === 'agy' || msg.senderType === 'codex' || msg.senderType === 'personal'
                    ? msg.senderType
                    : undefined;

                return (
                  <article key={msg.id} className={`msg-row ${msg.senderType === 'system' ? 'system-msg' : msg.senderType}`}>
                    {msg.senderType === 'user' ? (
                      <>
                        {editingId === msg.id ? (
                          <div className="user-edit-box">
                            <textarea
                              className="user-edit-textarea"
                              value={editDraft}
                              autoFocus
                              disabled={actingId === msg.id}
                              rows={Math.min(10, Math.max(2, editDraft.split('\n').length))}
                              onChange={(e) => setEditDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.nativeEvent.isComposing) return;
                                if (e.key === 'Escape') {
                                  e.preventDefault();
                                  setEditingId(undefined);
                                  setEditDraft('');
                                } else if (
                                  e.key === 'Enter' &&
                                  (!e.shiftKey || e.metaKey || e.ctrlKey)
                                ) {
                                  e.preventDefault();
                                  void handleCommitEdit(msg);
                                }
                              }}
                            />
                            <div className="user-edit-actions">
                              <button
                                type="button"
                                className="btn-secondary text-[12.5px] h-7 px-2.5"
                                disabled={actingId === msg.id}
                                onClick={() => {
                                  setEditingId(undefined);
                                  setEditDraft('');
                                }}
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                className="btn-primary text-[12.5px] h-7 px-3"
                                disabled={
                                  actingId === msg.id ||
                                  busy ||
                                  (!editDraft.trim() && msg.artifactIds.length === 0)
                                }
                                onClick={() => void handleCommitEdit(msg)}
                              >
                                {actingId === msg.id ? '发送中...' : '保存并重发'}
                              </button>
                            </div>
                          </div>
                        ) : (
                          msg.content.trim() && <div className="user-bubble">{msg.content}</div>
                        )}
                        {msg.artifactIds.length > 0 && (
                          <div className="user-attachments">
                            {msg.artifactIds.map((id) => {
                              const artifact = artifacts.find((item) => item.id === id);
                              if (!artifact) {
                                return (
                                  <span key={id} className="artifact-chip">
                                    <FileText size={14} />
                                    <span>{id}</span>
                                  </span>
                                );
                              }
                              const Icon = artifactIcon(artifact.type, artifact.mimeType);
                              return isInlineImageArtifact(artifact) ? (
                                <button
                                  type="button"
                                  key={id}
                                  className="user-image-card"
                                  title={artifact.title}
                                  onClick={() => onSelectArtifact(artifact)}
                                >
                                  <img
                                    src={`/api/artifacts/${artifact.id}/raw`}
                                    alt={artifact.title}
                                    className="user-image-thumb"
                                  />
                                  <span className="truncate px-1.5 py-1 text-[11.5px] text-[var(--ink-secondary)]">
                                    {artifact.title}
                                  </span>
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  key={id}
                                  className="artifact-chip"
                                  onClick={() => onSelectArtifact(artifact)}
                                >
                                  <Icon size={14} />
                                  <span>{artifact.title}</span>
                                  <span className="artifact-chip-size">{formatBytes(artifact.byteSize)}</span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                        {editingId !== msg.id && (
                          <div
                            className="user-msg-footer"
                            data-active={copiedUserId === msg.id || actingId === msg.id ? 'true' : undefined}
                          >
                            <span
                              className="user-msg-time"
                              title={new Date(msg.createdAt).toLocaleString('zh-CN')}
                            >
                              {formatRelativeTime(msg.createdAt, clockNow)}
                            </span>
                            <div className="user-msg-actions">
                              {msg.content.trim() && (
                                <button
                                  type="button"
                                  className="user-action-btn"
                                  data-copied={copiedUserId === msg.id ? 'true' : undefined}
                                  title={copiedUserId === msg.id ? '已复制' : '复制消息'}
                                  aria-label="复制消息"
                                  onClick={() => handleCopyUserMessage(msg)}
                                >
                                  {copiedUserId === msg.id ? <Check size={13} /> : <Copy size={13} />}
                                </button>
                              )}
                              {onRollbackMessage && (
                                <button
                                  type="button"
                                  className="user-action-btn"
                                  title="撤回到输入框（移除此轮及后续回复）"
                                  aria-label="撤回到输入框"
                                  disabled={busy || actingId !== undefined}
                                  onClick={() => void handleRollback(msg)}
                                >
                                  <Undo2 size={13} />
                                </button>
                              )}
                              {onEditMessage && (
                                <button
                                  type="button"
                                  className="user-action-btn"
                                  title="编辑并重发（从此消息重新开始）"
                                  aria-label="编辑并重发"
                                  disabled={busy || actingId !== undefined}
                                  onClick={() => {
                                    setEditingId(msg.id);
                                    setEditDraft(msg.content);
                                  }}
                                >
                                  <Pencil size={13} />
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                      </>
                    ) : msg.senderType === 'system' ? (
                      <div role="alert">{msg.content}</div>
                    ) : (
                      <div className="agent-turn" data-agent={msg.senderType}>
                        <Author
                          agent={msg.senderType}
                          name={msg.senderName}
                          persona={persona}
                          timestamp={msg.createdAt}
                          copyText={msg.content}
                        />
                        <TurnSegments
                          segments={msg.segments}
                          reasoning={msg.reasoning}
                          reasoningDurationMs={msg.reasoningDurationMs}
                          toolCalls={msg.toolCalls}
                          content={msg.content}
                          questions={msg.questions}
                          dark={dark}
                        />
                        {msg.questions && (
                          <QuestionCard
                            prompt={msg.questions}
                            answered={answered}
                            disabled={busy}
                            onSubmit={
                              onAnswerQuestions
                                ? (text) => onAnswerQuestions(text, replyTarget)
                                : undefined
                            }
                          />
                        )}
                        {msg.artifactIds.length > 0 && (() => {
                          const resolvedArtifacts = msg.artifactIds
                            .map((id) => artifacts.find((item) => item.id === id))
                            .filter((item): item is Artifact => item !== undefined);
                          const imageArtifacts = resolvedArtifacts.filter((item) =>
                            isInlineImageArtifact(item),
                          );
                          const fileArtifacts = resolvedArtifacts.filter(
                            (item) => !isInlineImageArtifact(item),
                          );
                          return (
                            <>
                              {imageArtifacts.length > 0 && (
                                <div className="assistant-image-gallery">
                                  {imageArtifacts.map((artifact) => (
                                    <div key={artifact.id} className="assistant-image-card">
                                      <button
                                        type="button"
                                        className="assistant-image-thumb-btn"
                                        title={`点击查看原图：${artifact.title}`}
                                        onClick={() => onSelectArtifact(artifact)}
                                      >
                                        <img
                                          src={`/api/artifacts/${artifact.id}/raw`}
                                          alt={artifact.summary || artifact.title}
                                          className="assistant-image-img"
                                        />
                                      </button>
                                      <div className="assistant-image-meta">
                                        <span
                                          className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--ink-secondary)]"
                                          title={artifact.summary || artifact.title}
                                        >
                                          {artifact.summary || artifact.title}
                                        </span>
                                        <a
                                          href={`/api/artifacts/${artifact.id}/raw`}
                                          download={artifact.title}
                                          className="btn-secondary !h-6 shrink-0 px-2 text-[11px] no-underline"
                                          title={`下载 ${artifact.title}`}
                                        >
                                          <Download size={11} />
                                          <span>下载</span>
                                        </a>
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                              {fileArtifacts.length > 0 && (
                                <div className="artifact-chips">
                                  {fileArtifacts.map((artifact) => {
                                    const Icon = artifactIcon(artifact.type, artifact.mimeType);
                                    return (
                                      <button
                                        type="button"
                                        key={artifact.id}
                                        className="artifact-chip"
                                        onClick={() => onSelectArtifact(artifact)}
                                      >
                                        <Icon size={14} />
                                        <span>{artifact.title}</span>
                                        <span className="artifact-chip-size">
                                          {formatBytes(artifact.byteSize)}
                                        </span>
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </>
                          );
                        })()}
                      </div>
                    )}
                  </article>
                );
              })}
              {streaming && turnIdx === turns.length - 1 && (
                <LiveAnswer key={streaming.taskId} draft={streaming} persona={persona} dark={dark} />
              )}
            </section>
          ))}
          {turns.length === 0 && streaming && (
            <LiveAnswer key={streaming.taskId} draft={streaming} persona={persona} dark={dark} />
          )}
        </div>
      </div>

      <TurnJumpRail
        turns={turns}
        visibleTurnIds={visibleTurnIds}
        activeTurnId={activeTurnId}
        useFallbackActiveClass={!supportsScrollTargetGroup}
        onJump={jumpToTurn}
      />

      {away && (
        <button type="button" className="jump-latest" onClick={jumpToLatest}>
          <ArrowDown size={14} />
          <span>回到底部</span>
        </button>
      )}
    </div>
  );
}
