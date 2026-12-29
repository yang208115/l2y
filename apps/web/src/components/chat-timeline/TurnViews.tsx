import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  partitionTurnSegments,
  planTranslationKey,
  reasoningTranslationKey,
  type AgentKind,
  type AskQuestionPrompt,
  type ExecutionProcessSummary,
  type IndexedMessageSegment,
  type MessageSegment,
  type Persona,
  type StreamingDraft,
  type StreamingToolCall,
  type TranslateMessageInput,
} from '@l2y/shared';
import { Check, ChevronRight, Copy, Layers, Loader2 } from 'lucide-react';
import { formatClockTime } from '../../format.js';
import { copyTextToClipboard, nextCopyAnnouncement } from '../../lib/clipboard.js';
import type { ParsedLocalFileUrl } from '../../localFileUrl.js';
import type { TranslationStatusEntry } from '../../useSession.js';
import { AgentAvatar } from '../Avatar.js';
import { MarkdownContent, type LocalFilePreviewOutcome } from '../MarkdownContent.js';
import { PlanEnterBar, PlanExitBar, type ActivePlanLocator } from '../PlanModal.js';
import { QuestionCard, stripFallbackQuestionText } from '../QuestionCard.js';
import { ReasoningTrace, StepsChecklist, ToolsTrace, Trace } from './Traces.js';
import { agentLabel, cleanAgentText, seconds } from './helpers.js';

export function ExecutionProcessTrace({
  processSegments,
  summary,
  translationStatuses,
  children,
}: {
  processSegments: IndexedMessageSegment[];
  summary: ExecutionProcessSummary;
  translationStatuses?: Record<string, TranslationStatusEntry>;
  children: ReactNode;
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
    <details
      data-seg="process"
      className="group/proc my-1.5 mb-3 text-[13px] [&::details-content]:overflow-clip [&::details-content]:[contain:layout] [&::details-content]:[interpolate-size:allow-keywords] [&:not([open])::details-content]:[block-size:0] motion-safe:[&::details-content]:transition-[block-size,content-visibility,display] motion-safe:[&::details-content]:duration-[220ms] motion-safe:[&::details-content]:ease-[ease] motion-safe:[&::details-content]:[transition-behavior:allow-discrete]"
    >
      <summary className="inline-flex list-none flex-wrap items-center gap-[7px] rounded-[9px] border border-border bg-subtle px-[11px] py-[5px] text-[12.5px] font-medium text-ink-secondary transition-[background-color,border-color,color] duration-[140ms] ease-[ease] hover:border-border-strong hover:bg-hover hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand [&::-webkit-details-marker]:hidden">
        <Layers size={14} aria-hidden="true" />
        <span className="font-[550] text-ink-primary">执行过程</span>
        {metaParts.length > 0 && (
          <span className="text-[12px] font-[450] text-ink-muted">{metaParts.join(' · ')}</span>
        )}
        {summary.hasToolError && (
          <span
            className="inline-flex items-center rounded-full px-1.5 py-[1px] text-[11px] font-[550] data-[error=true]:bg-danger-soft data-[error=true]:text-danger"
            data-error="true"
          >
            含出错调用
          </span>
        )}
        {translating && (
          <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-1.5 py-[1px] text-[11px] font-medium text-ink-muted">
            <Loader2 size={11} className="spin" aria-hidden="true" />
            <span>翻译中...</span>
          </span>
        )}
        <ChevronRight
          size={14}
          className="transition-transform duration-[140ms] ease-[ease] group-open/proc:rotate-90"
          aria-hidden="true"
        />
      </summary>
      <div className="mt-2 flex flex-col gap-2 rounded-[10px] border border-border border-l-[2.5px] border-l-border-strong bg-surface px-3.5 py-2.5 [&>*]:!m-0">
        {children}
      </div>
    </details>
  );
}

export function TurnSegments({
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
  onOpenTeamwork,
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
  onOpenTeamwork?: (convId?: string) => void;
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
          onOpenTeamwork={onOpenTeamwork}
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
          onOpenTeamwork={onOpenTeamwork}
        />
      );
    }
    if (seg.type === 'plan_enter') {
      return (
        <PlanEnterBar
          key={`pe-${idx}-${seg.toolCallId}`}
          reason={seg.reason}
          dark={dark}
          workspacePath={workspacePath}
          onPreviewLocalFile={onPreviewLocalFile}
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
        data-seg={opts?.inProcess ? undefined : 'text'}
        className={
          opts?.inProcess
            ? 'm-0 rounded-[7px] border-l-2 border-l-border-strong bg-canvas px-2.5 py-1.5 text-[13px] text-ink-secondary [&_.markdown>*:first-child]:mt-0 [&_.markdown>*:last-child]:mb-0'
            : '[.plan-exit-bar+&]:mt-0.5 [[data-seg=process]+&]:mt-1 [[data-seg=text]+&]:mt-2.5 [[data-seg=trace]+&]:mt-0.5 [&+.plan-exit-bar]:mt-2.5'
        }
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

export function AnswerCopyButton({
  text,
  label = '复制',
  variant = 'header',
}: {
  text: string;
  label?: string;
  variant?: 'header' | 'footer';
}) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [announcement, setAnnouncement] = useState('');
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  async function handleCopy() {
    const ok = await copyTextToClipboard(text);
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
    }
    const message = ok ? '已复制' : '复制失败';
    setStatus(ok ? 'copied' : 'failed');
    setAnnouncement(nextCopyAnnouncement(message));
    timerRef.current = window.setTimeout(() => {
      setStatus('idle');
      setAnnouncement('');
      timerRef.current = undefined;
    }, 1800);
  }

  const iconSize = variant === 'footer' ? 13 : 12;
  const visibleText = status === 'copied' ? '已复制' : status === 'failed' ? '复制失败' : label;
  const buttonClass =
    variant === 'footer'
      ? 'min-h-[26px] min-w-[26px] gap-1.5 rounded-[7px] px-2 text-[12px] font-medium text-ink-muted opacity-[0.78] transition-[opacity,background-color,color] duration-[140ms] ease-[ease] hover:bg-subtle hover:text-ink-primary hover:opacity-100 focus-visible:opacity-100 group-hover/turn:opacity-100 group-focus-within/turn:opacity-100 data-[copied=true]:text-good data-[copied=true]:opacity-100 data-[failed=true]:text-danger data-[failed=true]:opacity-100 [@media(hover:none)]:opacity-100'
      : 'min-h-[26px] min-w-[26px] gap-1.5 rounded-[6px] px-2 text-[11.5px] text-ink-muted opacity-0 transition-[opacity,background-color,color] duration-[140ms] ease-[ease] hover:bg-subtle hover:text-ink-primary group-hover/turn:opacity-100 group-focus-within/turn:opacity-100 data-[copied=true]:text-good data-[copied=true]:opacity-100 data-[failed=true]:text-danger data-[failed=true]:opacity-100 [@media(hover:none)]:inline-flex [@media(hover:none)]:opacity-100';

  return (
    <span className="inline-flex items-center">
      <button
        type="button"
        className={buttonClass}
        data-copied={status === 'copied' ? 'true' : undefined}
        data-failed={status === 'failed' ? 'true' : undefined}
        title={status === 'copied' ? '已复制' : status === 'failed' ? '复制失败' : '复制回复正文'}
        onClick={() => void handleCopy()}
      >
        {status === 'copied' ? (
          <Check size={iconSize} aria-hidden="true" />
        ) : (
          <Copy size={iconSize} aria-hidden="true" />
        )}
        <span>{visibleText}</span>
      </button>
      <span className="sr-only" role="status">
        {announcement}
      </span>
    </span>
  );
}

export function Author({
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
  return (
    <header className="mb-2.5 flex min-w-0 items-center gap-[9px] max-[640px]:mb-1.5">
      <AgentAvatar agent={agent} persona={persona} size={26} />
      <span className="min-w-0 truncate text-[14px] font-[650] text-ink-primary">{name}</span>
      <span className="agent-tag shrink-0" data-agent={agent}>
        {agentLabel(agent)}
      </span>
      <div className="ml-auto inline-flex shrink-0 items-center gap-2">
        {timestamp !== undefined && (
          <span className="text-[11px] tabular-nums text-ink-muted opacity-0 transition-opacity duration-[140ms] ease-[ease] group-hover/msg:opacity-100 group-focus-within/msg:opacity-100 [@media(hover:none)]:inline-flex [@media(hover:none)]:opacity-100">
            {formatClockTime(timestamp)}
          </span>
        )}
        {copyText && <AnswerCopyButton text={copyText} label="复制" variant="header" />}
      </div>
    </header>
  );
}

export function LiveAnswer({
  draft,
  persona,
  dark,
  utilityAiConfigured,
  translationStatuses,
  onOpenPlan,
  onInspectToolCall,
  onOpenTeamwork,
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
  onOpenTeamwork?: (convId?: string) => void;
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
    <article className="group/msg text-[15px] leading-[1.72] [overflow-wrap:anywhere] max-[640px]:text-[14px] max-[640px]:leading-[1.6]">
      <div
        className="group/turn relative border-l-2 border-l-border pl-4 data-[agent=agy]:border-l-[color-mix(in_srgb,var(--agy)_48%,transparent)] data-[agent=codex]:border-l-[color-mix(in_srgb,var(--codex)_45%,transparent)] data-[agent=external]:border-l-[light-dark(color-mix(in_srgb,#1d6f6a_46%,transparent),color-mix(in_srgb,#58bfb7_52%,transparent))] data-[agent=personal]:border-l-[color-mix(in_srgb,var(--accent)_38%,transparent)] max-[640px]:border-l-0 max-[640px]:pl-0"
        data-agent={draft.agent}
      >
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
          onOpenTeamwork={onOpenTeamwork}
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
        <div
          className="mt-3 inline-flex max-w-full min-w-0 items-center gap-2 rounded-full bg-subtle px-[11px] py-[5px] text-[12.5px] tabular-nums text-ink-secondary data-[phase=waiting_approval]:border data-[phase=waiting_approval]:border-warn-border data-[phase=waiting_approval]:bg-warn-soft data-[phase=waiting_approval]:text-warn"
          data-phase={phase}
          role="status"
          aria-live="polite"
        >
          <span
            className="size-[7px] shrink-0 animate-pulse rounded-full bg-brand data-[phase=responding]:bg-good data-[phase=waiting_approval]:bg-warn"
            data-phase={phase}
            aria-hidden="true"
          />
          <span className="shrink-0">{phaseLabel}</span>
          <span className="shrink-0">{seconds(now - draft.startedAt)}</span>
          {liveDetail && <span className="muted min-w-0 max-w-[340px] flex-1 truncate">{liveDetail}</span>}
        </div>
      </div>
    </article>
  );
}
