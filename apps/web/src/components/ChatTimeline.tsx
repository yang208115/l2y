import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  isShellToolName,
  partitionTurnSegments,
  planTranslationKey,
  reasoningTranslationKey,
  stripCodexDirectives,
  type AgentKind,
  type Artifact,
  type ArtifactType,
  type AskQuestionPrompt,
  type ChatMessage,
  type ExecutionProcessSummary,
  type IndexedMessageSegment,
  type MessageSegment,
  type Persona,
  type PlanStep,
  type StreamingDraft,
  type StreamingToolCall,
  type TranslateDraftInput,
  type TranslateMessageInput,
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
  Languages,
  Layers,
  Loader2,
  MinusCircle,
  Pencil,
  RefreshCw,
  TerminalSquare,
  Undo2,
  Wrench,
  XCircle,
} from 'lucide-react';
import { formatBytes, formatClockTime, formatRelativeTime } from '../format.js';
import type { ParsedLocalFileUrl } from '../localFileUrl.js';
import type { TranslationStatusEntry } from '../useSession.js';
import { AgentAvatar } from './Avatar.js';
import { MarkdownContent, type LocalFilePreviewOutcome } from './MarkdownContent.js';
import { PlanExitBar, PlanModal, type ActivePlanLocator } from './PlanModal.js';
import { QuestionCard, stripFallbackQuestionText } from './QuestionCard.js';
import { ToolCallModal, type ActiveToolCallLocator } from './ToolCallModal.js';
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
  if (agent === 'external') return '外部 AI';
  return '个人助手';
}

function toolStatusLabel(status: string): string {
  if (status === 'running') return '运行中';
  if (status === 'completed') return '已完成';
  if (status === 'error') return '出错';
  return status;
}

type TraceViewMode = 'translated' | 'original' | 'bilingual';

function ReasoningTrace({
  reasoning,
  translatedReasoning,
  durationMs,
  active = false,
  translating = false,
  translationError,
  canTranslate = false,
  onTranslate,
}: {
  reasoning: string;
  translatedReasoning?: string;
  durationMs: number;
  active?: boolean;
  translating?: boolean;
  translationError?: string;
  canTranslate?: boolean;
  onTranslate?: () => Promise<void>;
}) {
  const [mode, setMode] = useState<TraceViewMode>(() =>
    translatedReasoning ? 'translated' : 'original',
  );
  const [localError, setLocalError] = useState('');
  const [manualTranslating, setManualTranslating] = useState(false);
  const userPickedModeRef = useRef(false);
  const prevHasTranslationRef = useRef(Boolean(translatedReasoning));

  useEffect(() => {
    const hasTranslation = Boolean(translatedReasoning);
    if (!prevHasTranslationRef.current && hasTranslation && !userPickedModeRef.current) {
      setMode('translated');
    } else if (!hasTranslation && mode !== 'original') {
      setMode('original');
    }
    prevHasTranslationRef.current = hasTranslation;
  }, [translatedReasoning, mode]);

  if (!reasoning) return null;

  const isBusy = translating || manualTranslating;
  const effectiveMode: TraceViewMode = translatedReasoning ? mode : 'original';
  const combinedError = localError || translationError;
  const showToolbar = Boolean(
    translatedReasoning || (canTranslate && onTranslate) || isBusy || combinedError,
  );

  async function handleTranslate() {
    if (!onTranslate || isBusy) return;
    setLocalError('');
    setManualTranslating(true);
    try {
      await onTranslate();
      userPickedModeRef.current = false;
      setMode('translated');
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : '翻译思考失败');
    } finally {
      setManualTranslating(false);
    }
  }

  return (
    <details className="trace">
      <summary>
        <Brain size={14} />
        <span>
          {active ? '思考中' : '思考了'} {seconds(durationMs)}
        </span>
        {isBusy && (
          <span className="trace-status-badge">
            <Loader2 size={11} className="spin" aria-hidden="true" />
            <span>翻译中...</span>
          </span>
        )}
        {!isBusy && translatedReasoning && (
          <span className="trace-status-badge" data-done="true">
            <Languages size={11} aria-hidden="true" />
            <span>已译</span>
          </span>
        )}
        <ChevronRight size={14} className="chevron" />
      </summary>
      <div className="trace-body">
        {showToolbar && (
          <div className="trace-toolbar">
            {translatedReasoning && (
              <div className="trace-mode-group" role="group" aria-label="思考显示语言">
                {(
                  [
                    ['translated', '译文'],
                    ['original', '原文'],
                    ['bilingual', '双语'],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    className="trace-mode-btn"
                    aria-pressed={effectiveMode === value}
                    onClick={() => {
                      userPickedModeRef.current = true;
                      setMode(value);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            {canTranslate && onTranslate && (
              <button
                type="button"
                className="trace-action-btn"
                disabled={isBusy}
                onClick={() => void handleTranslate()}
              >
                {isBusy ? (
                  <Loader2 size={12} className="spin" />
                ) : translatedReasoning ? (
                  <RefreshCw size={11} />
                ) : (
                  <Languages size={12} />
                )}
                <span>{isBusy ? '翻译中...' : translatedReasoning ? '重新翻译' : '翻译思考'}</span>
              </button>
            )}
          </div>
        )}

        {combinedError && (
          <div role="alert" className="trace-error">
            {combinedError}
          </div>
        )}

        {effectiveMode === 'bilingual' && translatedReasoning ? (
          <div className="trace-bilingual">
            <div className="trace-bilingual-block">
              <div className="trace-bilingual-label">译文</div>
              <div className="whitespace-pre-wrap leading-relaxed text-[var(--ink-secondary)]">
                {translatedReasoning}
              </div>
            </div>
            <div className="trace-bilingual-block">
              <div className="trace-bilingual-label">原文</div>
              <div className="whitespace-pre-wrap leading-relaxed text-[var(--ink-secondary)]">
                {reasoning}
              </div>
            </div>
          </div>
        ) : (
          <div className="whitespace-pre-wrap leading-relaxed text-[var(--ink-secondary)]">
            {effectiveMode === 'translated' && translatedReasoning ? translatedReasoning : reasoning}
          </div>
        )}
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
      tabIndex={0}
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

function ToolCallRow({
  call,
  liveNow,
  agent,
  anyHasOutput,
  onInspect,
}: {
  call: StreamingToolCall;
  liveNow?: number;
  agent?: AgentKind;
  anyHasOutput: boolean;
  onInspect?: (call: StreamingToolCall) => void;
}) {
  const [open, setOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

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
  const hasOutput = Boolean(call.outputSummary);
  const hasInspectableInput = Boolean(call.inputDetail?.trim() || call.inputSummary?.trim());
  const isCommand = isShellToolName(call.toolName);

  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el || !hasOutput) return;
    if (open) {
      el.removeAttribute('hidden');
      if (isRunning) {
        const raf = window.requestAnimationFrame(() => {
          const pre = el.querySelector<HTMLPreElement>('.tool-output-preview');
          if (pre) pre.scrollTop = pre.scrollHeight;
        });
        return () => window.cancelAnimationFrame(raf);
      }
    } else {
      el.setAttribute('hidden', 'until-found');
    }
  }, [open, hasOutput, isRunning]);

  useEffect(() => {
    const el = panelRef.current;
    if (!el || !hasOutput) return;
    const onBeforeMatch = () => setOpen(true);
    el.addEventListener('beforematch', onBeforeMatch);
    return () => el.removeEventListener('beforematch', onBeforeMatch);
  }, [hasOutput]);

  const inlineHeader = (
    <>
      <code>{call.toolName}</code>
      {call.inputSummary && (
        <span className="tool-call-input" title={call.inputSummary}>
          {call.inputSummary}
        </span>
      )}
    </>
  );

  return (
    <div className="tool-call-row" data-running={isRunning ? 'true' : undefined}>
      <div className="tool-call-head">
        {hasOutput ? (
          <button
            type="button"
            className="tool-call-toggle"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            <ChevronRight size={13} className="tool-call-chevron" aria-hidden="true" />
            {inlineHeader}
          </button>
        ) : (
          <div className="tool-call-main">
            {anyHasOutput && <span className="tool-call-chevron-spacer" aria-hidden="true" />}
            {inlineHeader}
          </div>
        )}

        {hasInspectableInput && onInspect && (
          <button
            type="button"
            className="tool-call-inspect-btn"
            title={isCommand ? '在单独窗口查看完整命令' : '在单独窗口查看完整参数'}
            aria-label={
              isCommand ? `查看 ${call.toolName} 完整命令` : `查看 ${call.toolName} 完整参数`
            }
            onClick={() => onInspect(call)}
          >
            {isCommand ? (
              <TerminalSquare size={12} aria-hidden="true" />
            ) : (
              <FileCode2 size={12} aria-hidden="true" />
            )}
            <span>{isCommand ? '命令' : '参数'}</span>
          </button>
        )}

        <span className={`tool-status ${call.status}`}>
          {toolStatusLabel(call.status)}
          {elapsedMs !== undefined ? ` ${seconds(elapsedMs)}` : ''}
        </span>
      </div>

      {hasOutput ? (
        <div ref={panelRef} className="tool-call-output-panel">
          <div className="tool-call-output-wrap">
            <ToolOutputPreview text={call.outputSummary!} running={isRunning} />
          </div>
        </div>
      ) : (
        showWaitingHint && <div className="tool-waiting-hint">{waitingHint}</div>
      )}
    </div>
  );
}

function ToolsTrace({
  toolCalls,
  liveNow,
  agent,
  onInspectToolCall,
}: {
  toolCalls?: StreamingDraft['toolCalls'];
  liveNow?: number;
  agent?: AgentKind;
  onInspectToolCall?: (call: StreamingToolCall) => void;
}) {
  const visibleCalls = toolCalls?.filter((call) => call.toolName !== 'exit_plan_mode') ?? [];
  if (!visibleCalls.length) return null;
  const anyHasOutput = visibleCalls.some((call) => Boolean(call.outputSummary));

  return (
    <details className="trace">
      <summary>
        <Wrench size={14} aria-hidden="true" />
        <span>{visibleCalls.length} 次工具调用</span>
        <ChevronRight size={14} className="chevron" aria-hidden="true" />
      </summary>
      <div className="trace-body tool-calls-body">
        {visibleCalls.map((call) => (
          <ToolCallRow
            key={call.toolCallId}
            call={call}
            liveNow={liveNow}
            agent={agent}
            anyHasOutput={anyHasOutput}
            onInspect={onInspectToolCall}
          />
        ))}
      </div>
    </details>
  );
}

function Trace({
  reasoning,
  translatedReasoning,
  reasoningDurationMs = 0,
  toolCalls,
  liveNow,
  agent,
  translationStatuses,
  canTranslate,
  onTranslateReasoning,
  onInspectToolCall,
}: {
  reasoning?: string;
  translatedReasoning?: string;
  reasoningDurationMs?: number;
  toolCalls?: StreamingDraft['toolCalls'];
  liveNow?: number;
  agent?: AgentKind;
  translationStatuses?: Record<string, TranslationStatusEntry>;
  canTranslate?: boolean;
  onTranslateReasoning?: () => Promise<void>;
  onInspectToolCall?: (call: StreamingToolCall) => void;
}) {
  const hasVisibleTools = Boolean(toolCalls?.some((call) => call.toolName !== 'exit_plan_mode'));
  if (!reasoning && !hasVisibleTools) return null;
  const statusEntry = reasoning
    ? translationStatuses?.[reasoningTranslationKey(reasoning)]
    : undefined;
  return (
    <>
      {reasoning && (
        <ReasoningTrace
          reasoning={reasoning}
          translatedReasoning={translatedReasoning}
          durationMs={reasoningDurationMs}
          translating={statusEntry?.status === 'running'}
          translationError={statusEntry?.status === 'error' ? statusEntry.error : undefined}
          canTranslate={canTranslate}
          onTranslate={onTranslateReasoning}
        />
      )}
      <ToolsTrace
        toolCalls={toolCalls}
        liveNow={liveNow}
        agent={agent}
        onInspectToolCall={onInspectToolCall}
      />
    </>
  );
}

function cleanAgentText(content: string, agent?: AgentKind, questions?: AskQuestionPrompt): string {
  const withoutDirectives = agent === 'codex' ? stripCodexDirectives(content) : content;
  return questions ? stripFallbackQuestionText(withoutDirectives, questions) : withoutDirectives;
}

function resolveCopyableAnswerText(msg: ChatMessage, replyTarget?: AgentKind): string {
  const rawFallback = replyTarget === 'codex' ? stripCodexDirectives(msg.content) : msg.content;
  if (!msg.segments?.length) return rawFallback;
  const partitioned = partitionTurnSegments(msg.segments, {
    collapseProcess: true,
    cleanText: (text) => cleanAgentText(text, replyTarget, msg.questions),
  });
  if (partitioned.processSegments.length > 0 && partitioned.finalText) {
    return partitioned.finalText;
  }
  return rawFallback;
}

function ExecutionProcessTrace({
  processSegments,
  summary,
  translationStatuses,
  children,
}: {
  processSegments: IndexedMessageSegment[];
  summary: ExecutionProcessSummary;
  translationStatuses?: Record<string, TranslationStatusEntry>;
  children: React.ReactNode;
}) {
  const metaParts: string[] = [];
  if (summary.reportCount > 0) {
    metaParts.push(`${summary.reportCount} 条过程汇报`);
  }
  if (summary.toolCallCount > 0) {
    metaParts.push(`${summary.toolCallCount} 次工具调用`);
  }
  if (summary.planCount > 0) {
    metaParts.push(`${summary.planCount} 份计划`);
  }
  if (summary.reasoningCount > 0) {
    metaParts.push(
      summary.reasoningDurationMs > 0
        ? `思考 ${seconds(summary.reasoningDurationMs)}`
        : `${summary.reasoningCount} 次思考`,
    );
  }

  const translating = processSegments.some(({ segment }) => {
    if (segment.type === 'reasoning' && segment.content) {
      return translationStatuses?.[reasoningTranslationKey(segment.content)]?.status === 'running';
    }
    if (segment.type === 'plan_exit') {
      return translationStatuses?.[planTranslationKey(segment.toolCallId)]?.status === 'running';
    }
    return false;
  });

  return (
    <details className="execution-process">
      <summary>
        <Layers size={14} aria-hidden="true" />
        <span className="execution-process-title">执行过程</span>
        {metaParts.length > 0 && (
          <span className="execution-process-meta">{metaParts.join(' · ')}</span>
        )}
        {summary.hasToolError && (
          <span className="execution-process-badge" data-error="true">
            含出错调用
          </span>
        )}
        {translating && (
          <span className="trace-status-badge">
            <Loader2 size={11} className="spin" aria-hidden="true" />
            <span>翻译中...</span>
          </span>
        )}
        <ChevronRight size={14} className="chevron" aria-hidden="true" />
      </summary>
      <div className="execution-process-body">{children}</div>
    </details>
  );
}

function TurnSegments({
  messageId,
  taskId,
  segments,
  reasoning,
  translatedReasoning,
  reasoningDurationMs = 0,
  toolCalls,
  content,
  questions,
  dark,
  workspacePath,
  liveNow,
  agent,
  collapseProcess = false,
  utilityAiConfigured,
  translationStatuses,
  onTranslateMessage,
  onOpenPlan,
  onInspectToolCall,
  onPreviewLocalFile,
}: {
  messageId?: string;
  taskId?: string;
  segments?: MessageSegment[];
  reasoning?: string;
  translatedReasoning?: string;
  reasoningDurationMs?: number;
  toolCalls?: StreamingDraft['toolCalls'];
  content: string;
  questions?: AskQuestionPrompt;
  dark: boolean;
  workspacePath?: string;
  liveNow?: number;
  agent?: AgentKind;
  collapseProcess?: boolean;
  utilityAiConfigured?: boolean;
  translationStatuses?: Record<string, TranslationStatusEntry>;
  onTranslateMessage?: (messageId: string, input: TranslateMessageInput) => Promise<void>;
  onOpenPlan?: (locator: ActivePlanLocator) => void;
  onInspectToolCall?: (call: StreamingToolCall) => void;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
}) {
  const displayContent = cleanAgentText(content, agent, questions);
  const canTranslateMessage = Boolean(utilityAiConfigured && messageId && onTranslateMessage);

  if (!segments?.length) {
    return (
      <>
        <Trace
          reasoning={reasoning}
          translatedReasoning={translatedReasoning}
          reasoningDurationMs={reasoningDurationMs}
          toolCalls={toolCalls}
          liveNow={liveNow}
          agent={agent}
          translationStatuses={translationStatuses}
          canTranslate={canTranslateMessage}
          onTranslateReasoning={
            messageId && onTranslateMessage
              ? () => onTranslateMessage(messageId, { target: 'reasoning', force: true })
              : undefined
          }
          onInspectToolCall={onInspectToolCall}
        />
        {displayContent && (
          <MarkdownContent
            content={displayContent}
            dark={dark}
            workspacePath={workspacePath}
            onPreviewLocalFile={onPreviewLocalFile}
          />
        )}
      </>
    );
  }

  const partitioned = partitionTurnSegments(segments, {
    collapseProcess,
    cleanText: (text) => cleanAgentText(text, agent, questions),
  });

  let renderedTextCount = 0;
  const renderSegment = (
    { segment: seg, index: idx }: IndexedMessageSegment,
    opts?: { inProcess?: boolean },
  ) => {
    if (seg.type === 'reasoning') {
      const durationMs =
        seg.durationMs +
        (seg.startedAt !== undefined && liveNow !== undefined
          ? Math.max(0, liveNow - seg.startedAt)
          : 0);
      const statusEntry = seg.content
        ? translationStatuses?.[reasoningTranslationKey(seg.content)]
        : undefined;
      return (
        <ReasoningTrace
          key={`r-${idx}`}
          reasoning={seg.content}
          translatedReasoning={seg.translatedContent}
          durationMs={durationMs}
          active={seg.startedAt !== undefined && liveNow !== undefined}
          translating={statusEntry?.status === 'running'}
          translationError={statusEntry?.status === 'error' ? statusEntry.error : undefined}
          canTranslate={canTranslateMessage}
          onTranslate={
            messageId && onTranslateMessage
              ? () =>
                  onTranslateMessage(messageId, {
                    target: 'reasoning',
                    segmentIndex: idx,
                    force: true,
                  })
              : undefined
          }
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
          onInspectToolCall={onInspectToolCall}
        />
      );
    }
    if (seg.type === 'plan_exit') {
      const statusEntry = translationStatuses?.[planTranslationKey(seg.toolCallId)];
      return (
        <PlanExitBar
          key={`p-${idx}-${seg.toolCallId}`}
          plan={seg.plan}
          translatedPlan={seg.translatedPlan}
          translating={statusEntry?.status === 'running'}
          onOpenPlan={() =>
            onOpenPlan?.({
              toolCallId: seg.toolCallId,
              messageId,
              taskId,
              fallbackPlan: seg.plan,
              fallbackTranslatedPlan: seg.translatedPlan,
            })
          }
        />
      );
    }
    const cleaned = cleanAgentText(seg.content, agent, questions);
    if (!cleaned.trim()) return null;
    if (!opts?.inProcess) {
      renderedTextCount++;
    }
    return (
      <div
        key={`m-${idx}`}
        className={opts?.inProcess ? 'turn-text-segment is-process-report' : 'turn-text-segment'}
      >
        <MarkdownContent
          content={cleaned}
          dark={dark}
          workspacePath={workspacePath}
          onPreviewLocalFile={onPreviewLocalFile}
        />
      </div>
    );
  };

  return (
    <>
      {partitioned.processSegments.length > 0 && partitioned.processSummary && (
        <ExecutionProcessTrace
          processSegments={partitioned.processSegments}
          summary={partitioned.processSummary}
          translationStatuses={translationStatuses}
        >
          {partitioned.processSegments.map((item) => renderSegment(item, { inProcess: true }))}
        </ExecutionProcessTrace>
      )}
      {partitioned.visibleSegments.map((item) => renderSegment(item))}
      {renderedTextCount === 0 && displayContent.trim().length > 0 && (
        <MarkdownContent
          content={displayContent}
          dark={dark}
          workspacePath={workspacePath}
          onPreviewLocalFile={onPreviewLocalFile}
        />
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
  utilityAiConfigured,
  translationStatuses,
  onOpenPlan,
  onInspectToolCall,
  onPreviewLocalFile,
  onAnswerLiveQuestions,
  workspacePath,
}: {
  draft: StreamingDraft;
  persona?: Persona;
  dark: boolean;
  workspacePath?: string;
  utilityAiConfigured?: boolean;
  translationStatuses?: Record<string, TranslationStatusEntry>;
  onOpenPlan: (locator: ActivePlanLocator) => void;
  onInspectToolCall: (call: StreamingToolCall) => void;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
  onAnswerLiveQuestions?: (content: string, targetAgent?: AgentKind) => Promise<void>;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 200);
    return () => window.clearInterval(timer);
  }, []);

  const displayContent = draft.questions
    ? stripFallbackQuestionText(draft.content, draft.questions)
    : draft.content;
  const canAnswerLive = draft.agent === 'codex' && Boolean(onAnswerLiveQuestions);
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
  } else if (draft.questions && draft.agent === 'codex') {
    phase = 'waiting_approval';
    phaseLabel = '等待回答';
    liveDetail = draft.statusDetail || 'Codex 正在提问，可直接作答并即时引导当前任务';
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
          taskId={draft.taskId}
          segments={draft.segments}
          reasoning={draft.reasoning}
          translatedReasoning={draft.reasoningTranslated}
          toolCalls={draft.toolCalls}
          reasoningDurationMs={
            draft.reasoningDurationMs +
            (draft.reasoningStart ? Math.max(0, now - draft.reasoningStart) : 0)
          }
          content={draft.content}
          questions={draft.questions}
          dark={dark}
          workspacePath={workspacePath}
          liveNow={now}
          agent={draft.agent}
          utilityAiConfigured={utilityAiConfigured}
          translationStatuses={translationStatuses}
          onOpenPlan={onOpenPlan}
          onInspectToolCall={onInspectToolCall}
          onPreviewLocalFile={onPreviewLocalFile}
        />
        {draft.questions && (
          <QuestionCard
            prompt={draft.questions}
            answered={false}
            disabled={!canAnswerLive}
            onSubmit={
              canAnswerLive && onAnswerLiveQuestions
                ? (text) => onAnswerLiveQuestions(text, draft.agent)
                : undefined
            }
          />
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
  utilityAiConfigured?: boolean;
  translationStatuses?: Record<string, TranslationStatusEntry>;
  onTranslateMessage?: (messageId: string, input: TranslateMessageInput) => Promise<void>;
  onTranslateDraft?: (input: TranslateDraftInput) => Promise<void>;
  onSelectArtifact: (artifact: Artifact) => void;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
  onAnswerQuestions?: (content: string, targetAgent?: AgentKind) => Promise<void>;
  onAnswerLiveQuestions?: (content: string, targetAgent?: AgentKind) => Promise<void>;
  onRollbackMessage?: (message: ChatMessage) => Promise<void>;
  onEditMessage?: (message: ChatMessage, content: string) => Promise<void>;
  jumpToTurnRequest?: { turnId: string; seq: number };
  workspacePath?: string;
  persona?: Persona;
  dark: boolean;
}

function scrollContainerToAsync(
  scroller: HTMLElement,
  options: ScrollToOptions,
): Promise<void> {
  const result = scroller.scrollTo(options) as unknown;
  if (result instanceof Promise) {
    return result as Promise<void>;
  }
  if (options.behavior !== 'smooth') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let timeoutId: number | undefined;
    const finish = () => {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      scroller.removeEventListener('scrollend', finish);
      scroller.removeEventListener('scroll', onScroll);
      resolve();
    };
    const onScroll = () => {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId);
      timeoutId = window.setTimeout(finish, 100);
    };
    scroller.addEventListener('scrollend', finish, { once: true });
    scroller.addEventListener('scroll', onScroll, { passive: true });
    timeoutId = window.setTimeout(finish, 100);
  });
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
  utilityAiConfigured = false,
  translationStatuses,
  onTranslateMessage,
  onTranslateDraft,
  onSelectArtifact,
  onPreviewLocalFile,
  onAnswerQuestions,
  onAnswerLiveQuestions,
  onRollbackMessage,
  onEditMessage,
  jumpToTurnRequest,
  workspacePath,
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
  const [activePlan, setActivePlan] = useState<ActivePlanLocator | null>(null);
  const [activeToolCall, setActiveToolCall] = useState<ActiveToolCallLocator | null>(null);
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

  const handlePlanPreviewLocalFile = useCallback(
    async (file: ParsedLocalFileUrl): Promise<LocalFilePreviewOutcome> => {
      if (!onPreviewLocalFile) {
        return { status: 'error', message: '预览不可用' };
      }
      const outcome = await onPreviewLocalFile(file);
      if (outcome.status === 'previewed') {
        setActivePlan(null);
      }
      return outcome;
    },
    [onPreviewLocalFile],
  );

  const supportsScrollTargetGroup = useMemo(checkScrollTargetGroupSupport, []);
  const turns = useMemo(() => groupMessagesIntoTurns(messages), [messages]);
  const [visibleTurnIds, setVisibleTurnIds] = useState<Set<string>>(() => new Set());
  const [activeTurnId, setActiveTurnId] = useState<string | undefined>(() => turns[turns.length - 1]?.id);
  const [highlightedTurnId, setHighlightedTurnId] = useState<string | undefined>(undefined);
  const sectionRefs = useRef<Map<string, HTMLElement>>(new Map());
  const highlightTimerRef = useRef<number | undefined>(undefined);
  const scrollOpIdRef = useRef(0);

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

  const jumpToTurn = useCallback(async (turnId: string, anchorId: string) => {
    const el = timelineRef.current;
    const target = sectionRefs.current.get(turnId) ?? document.getElementById(anchorId);
    if (!el || !target) return;

    const opId = ++scrollOpIdRef.current;
    followRef.current = false;
    setHighlightedTurnId(undefined);
    const targetTop = Math.max(
      0,
      target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 20,
    );
    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    setAway(maxScrollTop - targetTop >= 64);
    setActiveTurnId(turnId);

    const reducedMotion =
      typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    await scrollContainerToAsync(el, {
      top: targetTop,
      behavior: reducedMotion ? 'auto' : 'smooth',
    });
    if (opId !== scrollOpIdRef.current) return;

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

  useEffect(() => {
    if (!jumpToTurnRequest) return;
    const found = turns.find((t) => t.id === jumpToTurnRequest.turnId);
    if (found) {
      void jumpToTurn(found.id, found.anchorId);
    }
  }, [jumpToTurnRequest?.seq, jumpToTurnRequest?.turnId, turns, jumpToTurn]);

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
                          copyText={resolveCopyableAnswerText(msg, replyTarget)}
                        />
                        <TurnSegments
                          messageId={msg.id}
                          taskId={msg.taskId}
                          segments={msg.segments}
                          reasoning={msg.reasoning}
                          translatedReasoning={msg.reasoningTranslated}
                          reasoningDurationMs={msg.reasoningDurationMs}
                          toolCalls={msg.toolCalls}
                          content={msg.content}
                          questions={msg.questions}
                          dark={dark}
                          workspacePath={workspacePath}
                          agent={replyTarget}
                          collapseProcess
                          utilityAiConfigured={utilityAiConfigured}
                          translationStatuses={translationStatuses}
                          onTranslateMessage={onTranslateMessage}
                          onOpenPlan={setActivePlan}
                          onInspectToolCall={(call) =>
                            setActiveToolCall({
                              toolCallId: call.toolCallId,
                              messageId: msg.id,
                              taskId: msg.taskId,
                              fallback: call,
                            })
                          }
                          onPreviewLocalFile={onPreviewLocalFile}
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
                <LiveAnswer
                  key={streaming.taskId}
                  draft={streaming}
                  persona={persona}
                  dark={dark}
                  workspacePath={workspacePath}
                  utilityAiConfigured={utilityAiConfigured}
                  translationStatuses={translationStatuses}
                  onOpenPlan={setActivePlan}
                  onInspectToolCall={(call) =>
                    setActiveToolCall({
                      toolCallId: call.toolCallId,
                      taskId: streaming.taskId,
                      fallback: call,
                    })
                  }
                  onPreviewLocalFile={onPreviewLocalFile}
                  onAnswerLiveQuestions={onAnswerLiveQuestions}
                />
              )}
            </section>
          ))}
          {turns.length === 0 && streaming && (
            <LiveAnswer
              key={streaming.taskId}
              draft={streaming}
              persona={persona}
              dark={dark}
              workspacePath={workspacePath}
              utilityAiConfigured={utilityAiConfigured}
              translationStatuses={translationStatuses}
              onOpenPlan={setActivePlan}
              onInspectToolCall={(call) =>
                setActiveToolCall({
                  toolCallId: call.toolCallId,
                  taskId: streaming.taskId,
                  fallback: call,
                })
              }
              onPreviewLocalFile={onPreviewLocalFile}
              onAnswerLiveQuestions={onAnswerLiveQuestions}
            />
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

      {activePlan && (() => {
        let resolvedMsgId = activePlan.messageId;
        let resolvedPlan = activePlan.fallbackPlan;
        let resolvedTranslated = activePlan.fallbackTranslatedPlan;

        if (resolvedMsgId) {
          const msg = messages.find((m) => m.id === resolvedMsgId);
          const seg = msg?.segments?.find(
            (s): s is Extract<MessageSegment, { type: 'plan_exit' }> =>
              s.type === 'plan_exit' && s.toolCallId === activePlan.toolCallId,
          );
          if (seg) {
            resolvedPlan = seg.plan;
            resolvedTranslated = seg.translatedPlan;
          }
        } else {
          const draftSeg =
            (!activePlan.taskId || streaming?.taskId === activePlan.taskId)
              ? streaming?.segments?.find(
                  (s): s is Extract<MessageSegment, { type: 'plan_exit' }> =>
                    s.type === 'plan_exit' && s.toolCallId === activePlan.toolCallId,
                )
              : undefined;
          if (draftSeg) {
            resolvedPlan = draftSeg.plan;
            resolvedTranslated = draftSeg.translatedPlan;
          } else {
            // Task may have finished while modal remained open; match persisted message.
            for (let i = messages.length - 1; i >= 0; i--) {
              const msg = messages[i];
              if (activePlan.taskId && msg.taskId && msg.taskId !== activePlan.taskId) continue;
              const seg = msg.segments?.find(
                (s): s is Extract<MessageSegment, { type: 'plan_exit' }> =>
                  s.type === 'plan_exit' && s.toolCallId === activePlan.toolCallId,
              );
              if (seg) {
                resolvedMsgId = msg.id;
                resolvedPlan = seg.plan;
                resolvedTranslated = seg.translatedPlan;
                break;
              }
            }
          }
        }

        const planStatus = translationStatuses?.[planTranslationKey(activePlan.toolCallId)];
        const onModalTranslate = resolvedMsgId && onTranslateMessage
          ? () =>
              onTranslateMessage(resolvedMsgId!, {
                target: 'plan',
                toolCallId: activePlan.toolCallId,
                force: true,
              })
          : onTranslateDraft
            ? () =>
                onTranslateDraft({
                  target: 'plan',
                  toolCallId: activePlan.toolCallId,
                  force: true,
                })
            : undefined;

        return (
          <PlanModal
            plan={resolvedPlan}
            translatedPlan={resolvedTranslated}
            translating={planStatus?.status === 'running'}
            translationError={planStatus?.status === 'error' ? planStatus.error : undefined}
            canTranslate={utilityAiConfigured && Boolean(onModalTranslate)}
            onTranslate={onModalTranslate}
            onPreviewLocalFile={onPreviewLocalFile ? handlePlanPreviewLocalFile : undefined}
            workspacePath={workspacePath}
            dark={dark}
            onClose={() => setActivePlan(null)}
          />
        );
      })()}

      {activeToolCall && (() => {
        const findToolCallInMsg = (msg: ChatMessage): StreamingToolCall | undefined => {
          for (const seg of msg.segments ?? []) {
            if (seg.type !== 'tools') continue;
            const found = seg.calls.find((c) => c.toolCallId === activeToolCall.toolCallId);
            if (found) return found;
          }
          return msg.toolCalls?.find((c) => c.toolCallId === activeToolCall.toolCallId);
        };

        let resolvedCall: StreamingToolCall = activeToolCall.fallback;

        if (activeToolCall.messageId) {
          const msg = messages.find((m) => m.id === activeToolCall.messageId);
          const found = msg ? findToolCallInMsg(msg) : undefined;
          if (found) resolvedCall = found;
        } else {
          let foundInDraft: StreamingToolCall | undefined;
          if (!activeToolCall.taskId || streaming?.taskId === activeToolCall.taskId) {
            for (const seg of streaming?.segments ?? []) {
              if (seg.type !== 'tools') continue;
              const match = seg.calls.find((c) => c.toolCallId === activeToolCall.toolCallId);
              if (match) {
                foundInDraft = match;
                break;
              }
            }
            if (!foundInDraft) {
              foundInDraft = streaming?.toolCalls.find(
                (c) => c.toolCallId === activeToolCall.toolCallId,
              );
            }
          }
          if (foundInDraft) {
            resolvedCall = foundInDraft;
          } else {
            // Task may have finished while modal remained open; match persisted message.
            for (let i = messages.length - 1; i >= 0; i--) {
              const msg = messages[i];
              if (activeToolCall.taskId && msg.taskId && msg.taskId !== activeToolCall.taskId) continue;
              const found = findToolCallInMsg(msg);
              if (found) {
                resolvedCall = found;
                break;
              }
            }
          }
        }

        return (
          <ToolCallModal
            call={resolvedCall}
            onClose={() => setActiveToolCall(null)}
          />
        );
      })()}
    </div>
  );
}
