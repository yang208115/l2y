import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  planTranslationKey,
  type AgentKind,
  type ChatMessage,
} from '@l2y/shared';
import { ArrowDown } from 'lucide-react';
import { cn } from '@/lib/utils';
import { copyTextToClipboard } from '../lib/clipboard.js';
import type { ParsedLocalFileUrl } from '../localFileUrl.js';
import type { LocalFilePreviewOutcome } from './MarkdownContent.js';
import { PlanModal, type ActivePlanLocator } from './PlanModal.js';
import { QuestionCard } from './QuestionCard.js';
import { ToolCallModal, type ActiveToolCallLocator } from './ToolCallModal.js';
import { TurnJumpRail } from './TurnJumpRail.js';
import {
  AnswerCopyButton,
  Author,
  LiveAnswer,
  TurnSegments,
} from './chat-timeline/TurnViews.js';
import { AssistantArtifactGallery, UserMessageRow } from './chat-timeline/UserMessageRow.js';
import {
  resolveActivePlanData,
  resolveActiveToolCallData,
  resolveCopyableAnswerText,
  type ChatTimelineProps,
} from './chat-timeline/helpers.js';
import { buildPrimaryQuestionOwnerMap } from './chat-timeline/questionDedup.js';
import { useTimelineScroll } from './chat-timeline/useTimelineScroll.js';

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
  onOpenTeamwork,
  onPreviewLocalFile,
  onAnswerQuestions,
  onAnswerLiveQuestions,
  onRollbackMessage,
  onEditMessage,
  jumpToTurnRequest,
  workspacePath,
  persona,
  dark,
}: ChatTimelineProps) {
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
    void copyTextToClipboard(msg.content).then((ok) => {
      if (!ok) return;
      setCopiedUserId(msg.id);
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedUserId(undefined);
        copyTimerRef.current = undefined;
      }, 1600);
    });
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

  const questionOwners = useMemo(() => buildPrimaryQuestionOwnerMap(messages), [messages]);
  const effectiveStreaming = useMemo(
    () => (streaming ? questionOwners.forDraft(streaming) : null),
    [streaming, questionOwners],
  );

  const {
    timelineRef,
    sectionRefs,
    turns,
    visibleTurnIds,
    activeTurnId,
    highlightedTurnId,
    supportsScrollTargetGroup,
    away,
    handleScroll,
    jumpToLatest,
    jumpToTurn,
  } = useTimelineScroll({
    messages,
    streaming: effectiveStreaming,
    jumpToTurnRequest,
  });

  return (
    <div
      className="timeline-wrap @container/timeline relative flex min-h-0 flex-1 flex-col"
      data-has-rail={turns.length > 0 ? 'true' : undefined}
    >
      <div
        ref={timelineRef}
        className="flex-1 overflow-y-auto overscroll-contain px-7 pb-6 pt-[26px] max-[780px]:px-3.5 max-[780px]:py-3 max-[640px]:px-3 max-[640px]:py-2.5 @max-[680px]/chatcol:px-3.5 @max-[680px]/chatcol:py-3.5 @min-[640px]/timeline:@max-[880px]/timeline:data-[has-rail=true]:pl-12 @max-[639px]/timeline:data-[has-rail=true]:pl-3"
        data-has-rail={turns.length > 0 ? 'true' : undefined}
        role="region"
        aria-label="会话消息记录"
        tabIndex={0}
        onScroll={({ currentTarget }) => handleScroll(currentTarget)}
      >
        <div className="mx-auto flex max-w-[780px] flex-col gap-[26px] max-[640px]:gap-4">
          {turns.map((turn, turnIdx) => (
            <section
              key={turn.id}
              id={turn.anchorId}
              data-turn-id={turn.id}
              tabIndex={-1}
              className="flex scroll-mt-5 flex-col gap-[26px] rounded-[14px] focus:outline-none data-[highlighted=true]:bg-[color-mix(in_srgb,var(--accent-soft)_55%,transparent)] data-[highlighted=true]:shadow-[0_0_0_6px_color-mix(in_srgb,var(--accent-soft)_55%,transparent)] motion-safe:transition-[background-color,box-shadow] motion-safe:duration-[350ms] motion-safe:ease-[ease] max-[640px]:gap-4"
              data-highlighted={highlightedTurnId === turn.id ? 'true' : undefined}
              ref={(node) => {
                if (node) sectionRefs.current.set(turn.id, node);
                else sectionRefs.current.delete(turn.id);
              }}
            >
              {turn.items.map(({ message: msg, flatIndex }) => {
                const effectiveQuestions = questionOwners.forMessage(msg);
                const answered = effectiveQuestions
                  ? messages.slice(flatIndex + 1).some((m) => m.senderType === 'user')
                  : false;
                const replyTarget: AgentKind | undefined =
                  msg.senderType === 'agy' || msg.senderType === 'codex' || msg.senderType === 'personal'
                    ? msg.senderType
                    : undefined;
                const copyText =
                  msg.senderType !== 'user' && msg.senderType !== 'system'
                    ? resolveCopyableAnswerText(msg, replyTarget, effectiveQuestions)
                    : '';

                return (
                  <article
                    key={msg.id}
                    className={cn(
                      'group/msg text-[15px] leading-[1.72] [overflow-wrap:anywhere] max-[640px]:text-[14px] max-[640px]:leading-[1.6]',
                      msg.senderType === 'user' && 'flex flex-col items-end gap-1',
                      msg.senderType === 'system' &&
                        'rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_24%,transparent)] bg-danger-soft px-3.5 py-2.5 text-[13.5px] text-danger',
                    )}
                  >
                    {msg.senderType === 'user' ? (
                      <UserMessageRow
                        msg={msg}
                        artifacts={artifacts}
                        clockNow={clockNow}
                        busy={busy}
                        editingId={editingId}
                        editDraft={editDraft}
                        actingId={actingId}
                        copiedUserId={copiedUserId}
                        hasRollback={Boolean(onRollbackMessage)}
                        hasEdit={Boolean(onEditMessage)}
                        onSelectArtifact={onSelectArtifact}
                        onCopy={handleCopyUserMessage}
                        onRollback={(m) => void handleRollback(m)}
                        onStartEdit={(m) => {
                          setEditingId(m.id);
                          setEditDraft(m.content);
                        }}
                        onCancelEdit={() => {
                          setEditingId(undefined);
                          setEditDraft('');
                        }}
                        onChangeEditDraft={setEditDraft}
                        onCommitEdit={(m) => void handleCommitEdit(m)}
                      />
                    ) : msg.senderType === 'system' ? (
                      <div role="alert">{msg.content}</div>
                    ) : (
                      <div
                        className="group/turn relative border-l-2 border-l-border pl-4 data-[agent=agy]:border-l-[color-mix(in_srgb,var(--agy)_48%,transparent)] data-[agent=codex]:border-l-[color-mix(in_srgb,var(--codex)_45%,transparent)] data-[agent=external]:border-l-[light-dark(color-mix(in_srgb,#1d6f6a_46%,transparent),color-mix(in_srgb,#58bfb7_52%,transparent))] data-[agent=personal]:border-l-[color-mix(in_srgb,var(--accent)_38%,transparent)] max-[640px]:border-l-0 max-[640px]:pl-0"
                        data-agent={msg.senderType}
                      >
                        <Author
                          agent={msg.senderType}
                          name={msg.senderName}
                          persona={persona}
                          timestamp={msg.createdAt}
                          copyText={copyText}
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
                          questions={effectiveQuestions}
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
                          onOpenTeamwork={onOpenTeamwork}
                          onPreviewLocalFile={onPreviewLocalFile}
                        />
                        {effectiveQuestions && (
                          <QuestionCard
                            prompt={effectiveQuestions}
                            answered={answered}
                            disabled={busy}
                            onSubmit={
                              onAnswerQuestions
                                ? (text) => onAnswerQuestions(text, replyTarget)
                                : undefined
                            }
                          />
                        )}
                        <AssistantArtifactGallery
                          artifactIds={msg.artifactIds}
                          artifacts={artifacts}
                          onSelectArtifact={onSelectArtifact}
                        />
                        {copyText && (
                          <div className="mt-2.5 flex items-center gap-1.5 max-[640px]:mt-1.5">
                            <AnswerCopyButton text={copyText} label="复制正文" variant="footer" />
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
              {effectiveStreaming && turnIdx === turns.length - 1 && (
                <LiveAnswer
                  key={effectiveStreaming.taskId}
                  draft={effectiveStreaming}
                  persona={persona}
                  dark={dark}
                  workspacePath={workspacePath}
                  utilityAiConfigured={utilityAiConfigured}
                  translationStatuses={translationStatuses}
                  onOpenPlan={setActivePlan}
                  onInspectToolCall={(call) =>
                    setActiveToolCall({
                      toolCallId: call.toolCallId,
                      taskId: effectiveStreaming.taskId,
                      fallback: call,
                    })
                  }
                  onPreviewLocalFile={onPreviewLocalFile}
                  onAnswerLiveQuestions={onAnswerLiveQuestions}
                />
              )}
            </section>
          ))}
          {turns.length === 0 && effectiveStreaming && (
            <LiveAnswer
              key={effectiveStreaming.taskId}
              draft={effectiveStreaming}
              persona={persona}
              dark={dark}
              workspacePath={workspacePath}
              utilityAiConfigured={utilityAiConfigured}
              translationStatuses={translationStatuses}
              onOpenPlan={setActivePlan}
              onInspectToolCall={(call) =>
                setActiveToolCall({
                  toolCallId: call.toolCallId,
                  taskId: effectiveStreaming.taskId,
                  fallback: call,
                })
              }
              onOpenTeamwork={onOpenTeamwork}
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
        <button
          type="button"
          className="absolute bottom-3.5 left-1/2 z-[2] h-8 -translate-x-1/2 rounded-full border border-border-strong bg-surface px-3.5 text-[12.5px] font-semibold text-ink-primary shadow-l2y-composer hover:border-brand hover:text-brand-ink"
          onClick={jumpToLatest}
        >
          <ArrowDown size={14} />
          <span>回到底部</span>
        </button>
      )}

      {activePlan && (() => {
        const { resolvedMsgId, resolvedPlan, resolvedTranslated } = resolveActivePlanData(
          activePlan,
          messages,
          streaming,
        );
        const planStatus = translationStatuses?.[planTranslationKey(activePlan.toolCallId)];
        const onModalTranslate = resolvedMsgId && onTranslateMessage
          ? () =>
              onTranslateMessage(resolvedMsgId, {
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

      {activeToolCall && (
        <ToolCallModal
          call={resolveActiveToolCallData(activeToolCall, messages, streaming)}
          onClose={() => setActiveToolCall(null)}
        />
      )}
    </div>
  );
}
