import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { copyTextToClipboard } from '../../lib/clipboard.js';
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
    if (await copyTextToClipboard(text)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  }

  return (
    <button
      type="button"
      className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent p-0 text-[var(--wb-muted)] transition-[color,background-color] duration-120 ease-out hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--wb-focus-blue)]"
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
    if (!thread && !window.matchMedia('(pointer: coarse)').matches) {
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
    if (
      e.key === 'Enter' &&
      !e.shiftKey &&
      (!window.matchMedia('(pointer: coarse)').matches || e.ctrlKey || e.metaKey)
    ) {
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
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--wb-bg)] text-[var(--wb-ink)]">
      <header className="flex h-[38px] shrink-0 items-center justify-between gap-2.5 border-b border-[var(--wb-border)] pr-2.5 pl-4">
        <div className="min-w-0 truncate text-[12.5px] font-medium text-[var(--wb-ink)]" title={thread ? `Side Question: ${resolvedTitle}` : 'New Side Question'}>
          <span>{thread ? `Side Question: ${resolvedTitle}` : 'New Side Question'}</span>
        </div>

        <div className="inline-flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            className="wb-icon-btn disabled:cursor-not-allowed disabled:opacity-[0.36]"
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
            className="wb-icon-btn disabled:cursor-not-allowed disabled:opacity-[0.36]"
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
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        onScroll={({ currentTarget }) => {
          const atBottom =
            currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 56;
          followRef.current = atBottom;
        }}
      >
        <div className="mx-auto flex w-full max-w-[740px] flex-col gap-[26px] px-7 pt-6 pb-5 max-[640px]:gap-5 max-[640px]:px-3.5 max-[640px]:pt-4 max-[640px]:pb-4">
          {turns.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 px-5 pt-16 pb-8 text-center">
              <div className="mb-1 inline-flex size-[42px] items-center justify-center rounded-xl border border-[var(--wb-border)] bg-[var(--wb-surface)] text-[var(--wb-ink-secondary)]" aria-hidden="true">
                <MessageSquarePlus size={22} />
              </div>
              <p className="m-0 text-[14px] font-semibold text-[var(--wb-ink)]">Side Question (/btw)</p>
              <p className="m-0 max-w-[360px] text-[12.5px] leading-[1.55] text-[var(--wb-muted)]">
                在这里随时追问顺带的小问题，不会打断左侧主对话的任务进度，也不会污染主对话上下文。
              </p>
            </div>
          ) : (
            turns.map((turn) => {
              const activeThinking = turn.status === 'running' && !turn.answer.trim();
              const hasReasoning = Boolean(turn.reasoning?.trim());
              const showFooter = turn.status !== 'running';

              return (
                <div key={turn.id} className="flex flex-col gap-5">
                  <div className="flex justify-end">
                    <div className="max-w-[min(86%,460px)] rounded-2xl border border-[var(--wb-border-strong)] bg-[var(--wb-surface)] px-[15px] pt-2.5 pb-[11px] text-[var(--wb-ink)] shadow-[0_2px_10px_rgba(0,0,0,0.08)] forced-colors:border forced-colors:border-[CanvasText]">
                      {turn.anchorExcerpt && (
                        <div className="mb-1.5 flex min-w-0 items-center gap-[5px] text-[11.5px] leading-[1.35] text-[var(--wb-muted)]">
                          <BranchSplitIcon size={11.5} />
                          <span className="inline-flex min-w-0 max-w-[290px] items-center" title={turn.anchorExcerpt}>
                            <span className="shrink-0 whitespace-pre">
                              {turn.startedDuringTask ? 'Started during' : 'Context from'} “
                            </span>
                            <span className="min-w-0 truncate">{turn.anchorExcerpt}</span>
                            <span className="shrink-0 whitespace-pre">”</span>
                          </span>
                          {turn.anchorMessageId && onShowAnchor && (
                            <button
                              type="button"
                              className="shrink-0 cursor-pointer rounded-[4px] border-0 bg-transparent px-1 py-px text-[11.5px] font-medium text-[var(--wb-ink-secondary)] transition-[color,background-color] duration-120 ease-out hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--wb-focus-blue)]"
                              onClick={() => onShowAnchor(turn.anchorMessageId!)}
                            >
                              Show
                            </button>
                          )}
                        </div>
                      )}
                      <div className="whitespace-pre-wrap break-words text-[13.5px] leading-[1.52]">{turn.question}</div>
                    </div>
                  </div>

                  <div className="flex min-w-0 flex-col gap-2">
                    {hasReasoning && (
                      <details className="group m-0">
                        <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-[4px] py-0.5 text-[12.5px] text-[var(--wb-muted)] select-none transition-colors duration-120 ease-out hover:text-[var(--wb-ink-secondary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--wb-focus-blue)] [&::-webkit-details-marker]:hidden">
                          <span>
                            Thought for{' '}
                            {formatThoughtDuration(
                              turn.reasoningDurationMs,
                              turn.startedAt,
                              activeThinking,
                              now,
                            )}
                          </span>
                          <ChevronRight size={13} className="transition-transform duration-140 ease-out group-open:rotate-90" aria-hidden="true" />
                        </summary>
                        <div className="my-1.5 mb-2 border-l-2 border-[var(--wb-border-strong)] pl-3 whitespace-pre-wrap break-words text-[12.5px] leading-[1.58] text-[var(--wb-ink-secondary)]">{turn.reasoning}</div>
                      </details>
                    )}

                    <div className="min-w-0 text-[13.8px] leading-[1.65] text-[var(--wb-ink)]">
                      {turn.error ? (
                        <p className="m-0 text-[13px] text-danger">{turn.error}</p>
                      ) : turn.answer.trim() ? (
                        <MarkdownContent
                          content={turn.answer}
                          dark={dark}
                          workspacePath={workspacePath}
                          onPreviewLocalFile={onPreviewLocalFile}
                        />
                      ) : turn.status === 'running' ? (
                        !hasReasoning && !turn.activeToolLabel && (
                          <div className="inline-flex items-center gap-[7px] text-[12.5px] text-[var(--wb-muted)]">
                            <span className="size-1.5 animate-[pulse_1.2s_ease-in-out_infinite] rounded-full bg-brand" aria-hidden="true" />
                            <span>Thinking...</span>
                          </div>
                        )
                      ) : turn.status === 'cancelled' ? (
                        <p className="m-0 text-[12.5px] text-[var(--wb-muted)]">已停止生成</p>
                      ) : (
                        <p className="m-0 text-[12.5px] text-[var(--wb-muted)]">（无输出内容）</p>
                      )}
                    </div>

                    {turn.status === 'running' && (turn.activeToolLabel || turn.answer.trim()) && (
                      <div className="inline-flex items-center gap-[7px] text-[12.5px] text-[var(--wb-muted)]">
                        <span className="size-1.5 animate-[pulse_1.2s_ease-in-out_infinite] rounded-full bg-brand" aria-hidden="true" />
                        <span>
                          {turn.activeToolLabel
                            ? `只读检查中 (${turn.activeToolLabel})...`
                            : '生成回答中...'}
                        </span>
                      </div>
                    )}

                    {showFooter && (
                      <div className="mt-0.5 flex items-center gap-1 text-[var(--wb-muted)]">
                        {turn.answer.trim() && (
                          <>
                            <TurnCopyButton text={turn.answer} />
                            {onInsertToMainChat && (
                              <button
                                type="button"
                                className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent p-0 text-[var(--wb-muted)] transition-[color,background-color] duration-120 ease-out hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--wb-focus-blue)]"
                                title="引用到主对话输入框"
                                aria-label="引用回答到主对话输入框"
                                onClick={() => onInsertToMainChat(turn.answer, turn.agent)}
                              >
                                <CornerDownLeft size={13} aria-hidden="true" />
                              </button>
                            )}
                          </>
                        )}
                        <span className="ml-1 text-[11.5px] text-[var(--wb-muted)]">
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

      <div className="shrink-0 px-5 pt-2 pb-4 max-[640px]:px-3 max-[640px]:pb-3">
        <form
          className="relative mx-auto flex w-full max-w-[740px] flex-col gap-2 rounded-[18px] border border-[var(--wb-border-strong)] bg-[var(--wb-surface)] px-3.5 pt-3 pb-2.5 shadow-[0_4px_20px_rgba(0,0,0,0.12)] transition-[border-color,box-shadow] duration-160 ease-out focus-within:border-[color-mix(in_srgb,#f59e0b_48%,var(--wb-border-strong))] focus-within:shadow-[0_-1px_12px_color-mix(in_srgb,#f59e0b_14%,transparent),0_6px_24px_rgba(0,0,0,0.16)] data-[running=true]:border-[color-mix(in_srgb,#fb7185_52%,var(--wb-border-strong))] data-[running=true]:shadow-[0_-2px_16px_color-mix(in_srgb,#f59e0b_20%,transparent),0_2px_16px_color-mix(in_srgb,#ec4899_16%,transparent)] forced-colors:border forced-colors:border-[CanvasText]"
          data-running={isRunning ? 'true' : undefined}
          onSubmit={(e) => void handleSubmit(e)}
        >
          <label htmlFor={inputId} className="sr-only">
            Side question message
          </label>
          <textarea
            id={inputId}
            ref={textareaRef}
            className="min-h-6 max-h-[148px] w-full resize-none border-0 bg-transparent p-0 font-[inherit] text-[13.5px] leading-normal text-[var(--wb-ink)] outline-none placeholder:text-[var(--wb-muted)] max-[780px]:text-[16px]"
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

          {hint && <div className="text-[11.5px] text-warn" role="status">{hint}</div>}

          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent p-0 text-[var(--wb-muted)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--wb-focus-blue)]"
                title="提及智能体 (@)"
                aria-label="插入 @ 提及智能体"
                onClick={() => {
                  setDraft((prev) => (prev.startsWith('@') ? prev : `@${effectiveAgent} ${prev}`));
                  textareaRef.current?.focus();
                }}
              >
                <Plus size={14} aria-hidden="true" />
              </button>

              <div className="relative min-w-0" ref={agentMenuRef}>
                <button
                  type="button"
                  className="inline-flex h-6 max-w-[260px] cursor-pointer items-center justify-start gap-1.5 rounded-[6px] border-0 bg-transparent pr-2 pl-1.5 text-[12px] text-[var(--wb-ink-secondary)] transition-[background-color,color] duration-120 ease-out hover:not-disabled:bg-[var(--wb-hover)] hover:not-disabled:text-[var(--wb-ink)] disabled:cursor-default focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--wb-focus-blue)]"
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
                  <span className="shrink-0 font-mono text-[11px] font-semibold text-brand-ink" data-agent={effectiveAgent}>
                    @{effectiveAgent}
                  </span>
                  <span className="min-w-0 truncate">{activeModelLabel}</span>
                  {participants.length > 1 && (
                    <ChevronDown size={12} className="shrink-0 opacity-70" aria-hidden="true" />
                  )}
                </button>

                {agentMenuOpen && participants.length > 1 && (
                  <div className="absolute bottom-[calc(100%+6px)] left-0 z-[35] flex min-w-[230px] max-w-[300px] flex-col gap-0.5 rounded-[10px] border border-[var(--wb-border-strong)] bg-[var(--wb-surface)] p-1 shadow-[0_10px_28px_rgba(0,0,0,0.28)]" role="menu" aria-label="选择侧边对话智能体">
                    {participants.map((kind) => {
                      const label = resolveAgentModelLabel(kind, persona, agyCaps, codexCaps);
                      const active = kind === effectiveAgent;
                      return (
                        <button
                          key={kind}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          className="flex w-full cursor-pointer items-center justify-start gap-2 rounded-[7px] border-0 bg-transparent px-2 py-1.5 text-[12px] text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)] data-[active=true]:bg-[var(--wb-hover)] data-[active=true]:text-[var(--wb-ink)]"
                          data-active={active ? 'true' : undefined}
                          onClick={() => {
                            setLocalAgent(kind);
                            setAgentMenuOpen(false);
                            textareaRef.current?.focus();
                          }}
                        >
                          <span className="shrink-0 font-mono text-[11px] font-semibold text-brand-ink" data-agent={kind}>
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
                <span className="inline-flex shrink-0 items-center rounded-full px-1.5 py-px font-mono text-[11px] text-[light-dark(#059669,#34d399)]" title="实时生成速度">
                  {speedText}
                </span>
              )}
            </div>

            <div className="inline-flex shrink-0 items-center gap-1.5">
              {isRunning && thread && onCancel ? (
                <button
                  type="button"
                  className="inline-flex size-7 cursor-pointer items-center justify-center rounded-[9px] border-0 bg-[color-mix(in_srgb,#ef4444_20%,var(--wb-elevated))] p-0 text-[light-dark(#dc2626,#f87171)] transition-[background-color] duration-120 ease-out hover:bg-[color-mix(in_srgb,#ef4444_32%,var(--wb-elevated))] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--wb-focus-blue)] forced-colors:border forced-colors:border-[ButtonText]"
                  title="Stop side question"
                  aria-label="Stop side question"
                  onClick={() => void onCancel(thread.id)}
                >
                  <Square size={11} fill="currentColor" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  className="inline-flex size-7 cursor-pointer items-center justify-center rounded-full border-0 bg-[var(--wb-ink)] p-0 text-[var(--wb-bg)] transition-[opacity,transform] duration-140 ease-out hover:not-disabled:opacity-90 disabled:cursor-not-allowed disabled:opacity-[0.28] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--wb-focus-blue)] forced-colors:border forced-colors:border-[ButtonText]"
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
