import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import type {
  AgentKind,
  AgyCapabilities,
  BtwState,
  BtwTurn,
  ChatMessage,
  CodexCapabilities,
  LiveSpeedReading,
  Persona,
  Room,
  StreamingDraft,
} from '@l2y/shared';
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  CornerDownLeft,
  MessageSquarePlus,
  Plus,
  Square,
  Trash2,
} from 'lucide-react';
import { formatSpeedTokPerSec } from '../../format.js';
import type { ParsedLocalFileUrl } from '../../localFileUrl.js';
import { parseBtwSubmission } from '../../slashCommands.js';
import { MarkdownContent, type LocalFilePreviewOutcome } from '../MarkdownContent.js';

interface Props {
  thread?: BtwState;
  room?: Room;
  messages?: readonly ChatMessage[];
  streaming?: StreamingDraft | null;
  workspacePath: string;
  dark: boolean;
  visible: boolean;
  selectedAgent: AgentKind;
  persona?: Persona;
  agyCaps?: AgyCapabilities;
  codexCaps?: CodexCapabilities;
  liveSpeed?: LiveSpeedReading | null;
  onAsk?: (question: string, targetAgent: AgentKind, threadId?: string) => Promise<BtwState>;
  onBindThread?: (created: BtwState) => void;
  onCancel?: (threadId: string) => Promise<void>;
  onDelete: () => Promise<void> | void;
  onPromote?: (threadId: string) => Promise<void>;
  onShowAnchor?: (messageId: string) => void;
  onInsertToMainChat?: (text: string, agent: AgentKind) => void;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
}

/** Speech-bubble with upward arrow icon matching Antigravity's Promote to Conversation action. */
function PromoteConversationIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      <path d="M12 13V7" />
      <path d="m9.2 9.8 2.8-2.8 2.8 2.8" />
    </svg>
  );
}

/** Diverging split-branch icon matching "Started during '...' Show". */
function BranchSplitIcon({ size = 12 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M16 3h5v5" />
      <path d="M8 3H3v5" />
      <path d="M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3" />
      <path d="m15 9 6-6" />
    </svg>
  );
}

export function resolveBtwThreadTitle(
  thread: Pick<BtwState, 'question'> & { title?: string },
): string {
  const explicit = typeof thread.title === 'string' ? thread.title.trim() : '';
  if (explicit) return explicit;
  const fallback = (thread.question ?? '')
    .replace(/^@(?:personal|codex|agy)\s+/i, '')
    .replace(/^\/btw\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!fallback) return 'Side Question';
  return fallback.length > 36 ? `${fallback.slice(0, 36)}…` : fallback;
}

function summarizeAnchorText(raw: string): string {
  const collapsed = raw
    .replace(/^@[a-z0-9_-]+\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';
  return collapsed.length > 32 ? `${collapsed.slice(0, 32)}…` : collapsed;
}

function estimateSideStreamTokPerSec(turn: BtwTurn | undefined, now: number): number | undefined {
  if (!turn || turn.status !== 'running') return undefined;
  const combined = `${turn.reasoning ?? ''}${turn.answer ?? ''}`;
  if (!combined) return undefined;
  let cjkChars = 0;
  for (let i = 0; i < combined.length; i++) {
    const code = combined.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) cjkChars++;
  }
  const nonCjkChars = Math.max(0, combined.length - cjkChars);
  const approxTokens = cjkChars * 1.05 + nonCjkChars * 0.28;
  if (approxTokens < 6) return undefined;
  const elapsedSec = Math.max(0.5, (now - turn.startedAt) / 1000);
  return approxTokens / elapsedSec;
}

function formatThoughtDuration(
  durationMs: number | undefined,
  startedAt: number,
  activeThinking: boolean,
  now: number,
): string {
  const effectiveMs = activeThinking
    ? Math.max(durationMs ?? 0, now - startedAt)
    : (durationMs ?? 0);
  const secs = Math.max(1, Math.round(effectiveMs / 1000));
  return `${secs}s`;
}

function formatSideRelativeTime(ts: number, now: number): string {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

function resolveAgentModelLabel(
  agent: AgentKind,
  persona?: Persona,
  agyCaps?: AgyCapabilities,
  codexCaps?: CodexCapabilities,
): string {
  if (agent === 'agy') {
    const modelId = agyCaps?.selectedModel || agyCaps?.defaultModel;
    const found = agyCaps?.models.find((m) => m.value === modelId);
    const baseName = found?.name || modelId || 'Antigravity';
    const thoughtVal = agyCaps?.selectedThoughtLevel || agyCaps?.defaultThoughtLevel;
    const thoughtName = found?.thoughtLevels.find((t) => t.value === thoughtVal)?.name;
    return thoughtName ? `${baseName} ${thoughtName}` : baseName;
  }
  if (agent === 'codex') {
    const modelId = codexCaps?.selectedModel || codexCaps?.model;
    const found = codexCaps?.models.find((m) => m.value === modelId);
    return found?.name || modelId || 'Codex';
  }
  return persona?.model ? `${persona.name || 'Personal'} · ${persona.model}` : (persona?.name || 'Personal');
}

function extractInlineQuestionInput(
  raw: string,
  fallbackAgent: AgentKind,
  bound: boolean,
): { question: string; agent: AgentKind } {
  const trimmed = raw.trim();
  const parsedBtw = parseBtwSubmission(trimmed, fallbackAgent, bound);
  if (parsedBtw) {
    return {
      question: parsedBtw.question,
      agent: parsedBtw.agent,
    };
  }
  const mentionMatch = /^@(personal|codex|agy)\s+([\s\S]*)$/i.exec(trimmed);
  if (mentionMatch) {
    const mentioned = mentionMatch[1].toLowerCase() as AgentKind;
    const resolvedAgent = !bound && mentioned !== 'personal' ? 'personal' : mentioned;
    return {
      question: mentionMatch[2].trim(),
      agent: resolvedAgent,
    };
  }
  return {
    question: trimmed,
    agent: !bound && fallbackAgent !== 'personal' ? 'personal' : fallbackAgent,
  };
}

function TurnCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    if (!text.trim()) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      /* Ignore clipboard errors. */
    }
  }

  return (
    <button
      type="button"
      className="sq-turn-action-btn"
      title={copied ? '已复制' : '复制回答'}
      aria-label={copied ? '已复制回答' : '复制回答'}
      onClick={() => void handleCopy()}
    >
      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
    </button>
  );
}

export function SideQuestionPane({
  thread,
  room,
  messages = [],
  streaming,
  workspacePath,
  dark,
  visible,
  selectedAgent,
  persona,
  agyCaps,
  codexCaps,
  onAsk,
  onBindThread,
  onCancel,
  onDelete,
  onPromote,
  onShowAnchor,
  onInsertToMainChat,
  onPreviewLocalFile,
}: Props) {
  const inputId = useId();
  const bound = Boolean(workspacePath);
  const participants: AgentKind[] = useMemo(() => {
    if (!bound) return ['personal'];
    return room?.participants?.length ? room.participants : ['personal', 'codex', 'agy'];
  }, [bound, room?.participants]);

  const [draft, setDraft] = useState('');
  const [localAgent, setLocalAgent] = useState<AgentKind>(() =>
    bound ? (thread?.agent ?? selectedAgent) : 'personal',
  );
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [hint, setHint] = useState('');
  const [now, setNow] = useState(() => Date.now());

  const scrollRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const agentMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (thread?.agent && (bound || thread.agent === 'personal')) {
      setLocalAgent(thread.agent);
    } else if (!bound) {
      setLocalAgent('personal');
    }
  }, [thread?.id, thread?.agent, bound]);

  const effectiveAgent: AgentKind =
    bound && participants.includes(localAgent) ? localAgent : (participants[0] ?? 'personal');

  const fallbackAnchor = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.senderType === 'user') {
        const excerpt = summarizeAnchorText(m.content);
        if (excerpt) {
          return {
            anchorMessageId: m.id,
            anchorExcerpt: excerpt,
            startedDuringTask: Boolean(streaming),
          };
        }
        break;
      }
    }
    return undefined;
  }, [messages, streaming]);

  const turns: BtwTurn[] = useMemo(() => {
    if (!thread) return [];
    if (thread.turns && thread.turns.length > 0) return thread.turns;
    return [
      {
        id: thread.id,
        agent: thread.agent,
        question: thread.question,
        answer: thread.answer,
        reasoning: thread.reasoning,
        reasoningDurationMs: thread.reasoningDurationMs,
        activeToolLabel: thread.activeToolLabel,
        status: thread.status,
        error: thread.error,
        anchorMessageId: thread.anchorMessageId ?? fallbackAnchor?.anchorMessageId,
        anchorExcerpt: thread.anchorExcerpt ?? fallbackAnchor?.anchorExcerpt,
        startedDuringTask: thread.startedDuringTask ?? fallbackAnchor?.startedDuringTask,
        startedAt: thread.startedAt,
        finishedAt: thread.finishedAt,
      },
    ];
  }, [thread, fallbackAnchor]);

  const isRunning = thread?.status === 'running';

  useEffect(() => {
    const intervalMs = isRunning ? 500 : 30_000;
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [isRunning]);

  useEffect(() => {
    if (!visible) return;
    if (!thread) {
      textareaRef.current?.focus();
    }
  }, [visible, thread]);

  useEffect(() => {
    if (!agentMenuOpen) return;
    const handleOutside = (ev: PointerEvent) => {
      if (agentMenuRef.current && !agentMenuRef.current.contains(ev.target as Node)) {
        setAgentMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', handleOutside);
    return () => window.removeEventListener('pointerdown', handleOutside);
  }, [agentMenuOpen]);

  // Auto-resize textarea height cleanly.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = '0px';
    const nextHeight = Math.min(148, Math.max(24, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [draft, visible]);

  // Follow streaming content unless user scrolled up.
  const latestTurn = turns[turns.length - 1];
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !followRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [turns.length, latestTurn?.answer, latestTurn?.reasoning, latestTurn?.status]);

  async function handleSubmit(e?: FormEvent) {
    e?.preventDefault();
    if (submitting || isRunning) return;
    const { question, agent } = extractInlineQuestionInput(draft, effectiveAgent, bound);
    if (!question) {
      setHint('请输入想顺带提问的内容');
      return;
    }
    if (!onAsk) {
      setHint('当前会话尚未就绪，暂无法发起侧边提问');
      return;
    }
    setSubmitting(true);
    setHint('');
    followRef.current = true;
    try {
      const created = await onAsk(question, agent, thread?.id);
      setDraft('');
      setLocalAgent(agent);
      if (!thread && onBindThread) {
        onBindThread(created);
      }
    } catch {
      /* Error banner is reported by parent session handler; preserve draft for retry. */
    } finally {
      setSubmitting(false);
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSubmit();
    }
  }

  async function handlePromote() {
    if (!thread || isRunning || promoting || !onPromote) return;
    setPromoting(true);
    try {
      await onPromote(thread.id);
    } finally {
      setPromoting(false);
    }
  }

  async function handleDelete() {
    if (deleting) return;
    setDeleting(true);
    try {
      await onDelete();
    } finally {
      setDeleting(false);
    }
  }

  const activeModelLabel = resolveAgentModelLabel(effectiveAgent, persona, agyCaps, codexCaps);
  const sideTokPerSec = estimateSideStreamTokPerSec(latestTurn, now);
  const speedText =
    isRunning && sideTokPerSec
      ? formatSpeedTokPerSec(sideTokPerSec, { approximate: true, empty: '' })
      : '';

  const resolvedTitle = thread ? resolveBtwThreadTitle(thread) : '';

  return (
    <div className="sq-pane">
      <header className="sq-subheader">
        <div className="sq-subheader-title" title={thread ? `Side Question: ${resolvedTitle}` : 'New Side Question'}>
          <span>{thread ? `Side Question: ${resolvedTitle}` : 'New Side Question'}</span>
        </div>

        <div className="sq-subheader-actions">
          <button
            type="button"
            className="wb-icon-btn"
            disabled={!thread || isRunning || promoting || !onPromote}
            title={
              !thread
                ? '发送问题后可转为独立会话'
                : isRunning
                  ? 'Cannot promote while side question is running'
                  : 'Promote to Conversation（转为独立会话）'
            }
            aria-label={
              isRunning
                ? 'Cannot promote while side question is running'
                : 'Promote to Conversation'
            }
            onClick={() => void handlePromote()}
          >
            <PromoteConversationIcon size={14.5} />
          </button>

          <button
            type="button"
            className="wb-icon-btn"
            disabled={deleting}
            title="删除侧边对话"
            aria-label="删除侧边对话"
            onClick={() => void handleDelete()}
          >
            <Trash2 size={14} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div
        ref={scrollRef}
        className="sq-scroll"
        onScroll={({ currentTarget }) => {
          const atBottom =
            currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 56;
          followRef.current = atBottom;
        }}
      >
        <div className="sq-thread">
          {turns.length === 0 ? (
            <div className="sq-empty">
              <div className="sq-empty-icon" aria-hidden="true">
                <MessageSquarePlus size={22} />
              </div>
              <p className="sq-empty-title">Side Question (/btw)</p>
              <p className="sq-empty-desc">
                在这里随时追问顺带的小问题，不会打断左侧主对话的任务进度，也不会污染主对话上下文。
              </p>
            </div>
          ) : (
            turns.map((turn) => {
              const activeThinking = turn.status === 'running' && !turn.answer.trim();
              const hasReasoning = Boolean(turn.reasoning?.trim());
              const showFooter = turn.status !== 'running';

              return (
                <div key={turn.id} className="sq-turn-group">
                  <div className="sq-user-row">
                    <div className="sq-user-card">
                      {turn.anchorExcerpt && (
                        <div className="sq-anchor-meta">
                          <BranchSplitIcon size={11.5} />
                          <span className="sq-anchor-label" title={turn.anchorExcerpt}>
                            <span className="sq-anchor-prefix">
                              {turn.startedDuringTask ? 'Started during' : 'Context from'} “
                            </span>
                            <span className="sq-anchor-excerpt">{turn.anchorExcerpt}</span>
                            <span className="sq-anchor-suffix">”</span>
                          </span>
                          {turn.anchorMessageId && onShowAnchor && (
                            <button
                              type="button"
                              className="sq-anchor-show"
                              onClick={() => onShowAnchor(turn.anchorMessageId!)}
                            >
                              Show
                            </button>
                          )}
                        </div>
                      )}
                      <div className="sq-user-text">{turn.question}</div>
                    </div>
                  </div>

                  <div className="sq-assistant-row">
                    {hasReasoning && (
                      <details className="sq-thought">
                        <summary className="sq-thought-summary">
                          <span>
                            Thought for{' '}
                            {formatThoughtDuration(
                              turn.reasoningDurationMs,
                              turn.startedAt,
                              activeThinking,
                              now,
                            )}
                          </span>
                          <ChevronRight size={13} className="sq-thought-chevron" aria-hidden="true" />
                        </summary>
                        <div className="sq-thought-body">{turn.reasoning}</div>
                      </details>
                    )}

                    <div className="sq-answer">
                      {turn.error ? (
                        <p className="sq-error">{turn.error}</p>
                      ) : turn.answer.trim() ? (
                        <MarkdownContent
                          content={turn.answer}
                          dark={dark}
                          workspacePath={workspacePath}
                          onPreviewLocalFile={onPreviewLocalFile}
                        />
                      ) : turn.status === 'running' ? (
                        !hasReasoning && !turn.activeToolLabel && (
                          <div className="sq-thinking-placeholder">
                            <span className="sq-thinking-dot" aria-hidden="true" />
                            <span>Thinking...</span>
                          </div>
                        )
                      ) : turn.status === 'cancelled' ? (
                        <p className="sq-muted-note">已停止生成</p>
                      ) : (
                        <p className="sq-muted-note">（无输出内容）</p>
                      )}
                    </div>

                    {turn.status === 'running' && (turn.activeToolLabel || turn.answer.trim()) && (
                      <div className="sq-thinking-placeholder">
                        <span className="sq-thinking-dot" aria-hidden="true" />
                        <span>
                          {turn.activeToolLabel
                            ? `只读检查中 (${turn.activeToolLabel})...`
                            : '生成回答中...'}
                        </span>
                      </div>
                    )}

                    {showFooter && (
                      <div className="sq-turn-footer">
                        {turn.answer.trim() && (
                          <>
                            <TurnCopyButton text={turn.answer} />
                            {onInsertToMainChat && (
                              <button
                                type="button"
                                className="sq-turn-action-btn"
                                title="引用到主对话输入框"
                                aria-label="引用回答到主对话输入框"
                                onClick={() => onInsertToMainChat(turn.answer, turn.agent)}
                              >
                                <CornerDownLeft size={13} aria-hidden="true" />
                              </button>
                            )}
                          </>
                        )}
                        <span className="sq-turn-time">
                          {formatSideRelativeTime(turn.finishedAt ?? turn.startedAt, now)}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      <div className="sq-composer-area">
        <form
          className="sq-composer-deck"
          data-running={isRunning ? 'true' : undefined}
          onSubmit={(e) => void handleSubmit(e)}
        >
          <label htmlFor={inputId} className="sr-only">
            Side question message
          </label>
          <textarea
            id={inputId}
            ref={textareaRef}
            className="sq-composer-textarea"
            rows={1}
            value={draft}
            readOnly={submitting}
            placeholder="Ask anything, @ to mention, / for actions"
            onChange={(e) => {
              setDraft(e.target.value);
              if (hint) setHint('');
            }}
            onKeyDown={handleKeyDown}
          />

          {hint && <div className="sq-composer-hint" role="status">{hint}</div>}

          <div className="sq-composer-toolbar">
            <div className="sq-composer-left">
              <button
                type="button"
                className="sq-plus-btn"
                title="提及智能体 (@)"
                aria-label="插入 @ 提及智能体"
                onClick={() => {
                  setDraft((prev) => (prev.startsWith('@') ? prev : `@${effectiveAgent} ${prev}`));
                  textareaRef.current?.focus();
                }}
              >
                <Plus size={14} aria-hidden="true" />
              </button>

              <div className="sq-model-picker-wrap" ref={agentMenuRef}>
                <button
                  type="button"
                  className="sq-model-trigger"
                  aria-expanded={participants.length > 1 ? agentMenuOpen : undefined}
                  aria-haspopup={participants.length > 1 ? 'menu' : undefined}
                  disabled={participants.length <= 1}
                  title={`当前旁路回答智能体：@${effectiveAgent} (${activeModelLabel})`}
                  onClick={() => {
                    if (participants.length > 1) {
                      setAgentMenuOpen((prev) => !prev);
                    }
                  }}
                >
                  <span className="sq-model-agent-badge" data-agent={effectiveAgent}>
                    @{effectiveAgent}
                  </span>
                  <span className="sq-model-label">{activeModelLabel}</span>
                  {participants.length > 1 && (
                    <ChevronDown size={12} className="shrink-0 opacity-70" aria-hidden="true" />
                  )}
                </button>

                {agentMenuOpen && participants.length > 1 && (
                  <div className="sq-agent-menu" role="menu" aria-label="选择侧边对话智能体">
                    {participants.map((kind) => {
                      const label = resolveAgentModelLabel(kind, persona, agyCaps, codexCaps);
                      const active = kind === effectiveAgent;
                      return (
                        <button
                          key={kind}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          className="sq-agent-menu-item"
                          data-active={active ? 'true' : undefined}
                          onClick={() => {
                            setLocalAgent(kind);
                            setAgentMenuOpen(false);
                            textareaRef.current?.focus();
                          }}
                        >
                          <span className="sq-model-agent-badge" data-agent={kind}>
                            @{kind}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-left">{label}</span>
                          {active && <Check size={13} className="shrink-0" aria-hidden="true" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {speedText && (
                <span className="sq-speed-pill" title="实时生成速度">
                  {speedText}
                </span>
              )}
            </div>

            <div className="sq-composer-right">
              {isRunning && thread && onCancel ? (
                <button
                  type="button"
                  className="sq-stop-btn"
                  title="Stop side question"
                  aria-label="Stop side question"
                  onClick={() => void onCancel(thread.id)}
                >
                  <Square size={11} fill="currentColor" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  className="sq-send-btn"
                  disabled={!draft.trim() || submitting || isRunning}
                  title="发送侧边提问 (Enter)"
                  aria-label="发送侧边提问"
                >
                  <ArrowUp size={15} strokeWidth={2.3} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
