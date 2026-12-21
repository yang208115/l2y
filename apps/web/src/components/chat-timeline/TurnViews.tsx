import { useEffect, useState, type ReactNode } from 'react';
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
import type { ParsedLocalFileUrl } from '../../localFileUrl.js';
import type { TranslationStatusEntry } from '../../useSession.js';
import { AgentAvatar } from '../Avatar.js';
import { MarkdownContent, type LocalFilePreviewOutcome } from '../MarkdownContent.js';
import { PlanExitBar, type ActivePlanLocator } from '../PlanModal.js';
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
