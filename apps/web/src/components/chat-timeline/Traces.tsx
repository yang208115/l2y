import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  isShellToolName,
  isSubagentToolCall,
  reasoningTranslationKey,
  type AgentKind,
  type PlanStep,
  type StreamingDraft,
  type StreamingToolCall,
} from '@l2y/shared';
import {
  Brain,
  CheckCircle2,
  ChevronRight,
  Circle,
  FileCode2,
  Languages,
  Loader2,
  MinusCircle,
  RefreshCw,
  TerminalSquare,
  Wrench,
  XCircle,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import type { TranslationStatusEntry } from '../../useSession.js';
import { DelegatedSubagentBar } from './DelegatedSubagentBar.js';
import { SubagentActivityBar, resolveSubagentDisplayLabel } from './SubagentActivityBar.js';
import { seconds, toolStatusLabel, type TraceViewMode } from './helpers.js';

export function ReasoningTrace({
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
    <details
      data-seg="trace"
      className="group/trace my-1.5 mb-3 text-[13px] text-ink-muted [[data-seg=text]+&]:mt-2.5"
    >
      <summary className="inline-flex list-none items-center gap-[7px] rounded-[8px] bg-subtle px-2.5 py-1 text-[12.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink-primary [&::-webkit-details-marker]:hidden">
        <Brain size={14} />
        <span>
          {active ? '思考中' : '思考了'} {seconds(durationMs)}
        </span>
        {isBusy && (
          <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-1.5 py-[1px] text-[11px] font-medium text-ink-muted">
            <Loader2 size={11} className="spin" aria-hidden="true" />
            <span>翻译中...</span>
          </span>
        )}
        {!isBusy && translatedReasoning && (
          <span
            className="inline-flex items-center gap-1 rounded-full bg-subtle px-1.5 py-[1px] text-[11px] font-medium text-ink-muted data-[done=true]:bg-brand-soft data-[done=true]:text-brand-ink"
            data-done="true"
          >
            <Languages size={11} aria-hidden="true" />
            <span>已译</span>
          </span>
        )}
        <ChevronRight
          size={14}
          className="transition-transform duration-[140ms] ease-[ease] group-open/trace:rotate-90"
        />
      </summary>
      <div className="mt-2 flex flex-col gap-2.5 rounded-[10px] border border-border bg-surface px-3.5 py-2.5">
        {showToolbar && (
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
            {translatedReasoning && (
              <div
                className="inline-flex items-center rounded-[7px] border border-border bg-subtle p-0.5"
                role="group"
                aria-label="思考显示语言"
              >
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
                    className="rounded-[5px] px-2 py-0.5 text-[11.5px] font-medium text-ink-muted transition-[background-color,color] duration-[140ms] ease-[ease] aria-pressed:bg-surface aria-pressed:text-ink-primary aria-pressed:shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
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
                className="inline-flex items-center gap-[5px] rounded-[7px] border border-border bg-canvas px-[9px] py-[3px] text-[11.5px] font-medium text-ink-secondary transition-[background-color,border-color,color] duration-[140ms] ease-[ease] hover:not-disabled:border-border-strong hover:not-disabled:bg-hover hover:not-disabled:text-ink-primary disabled:cursor-wait disabled:opacity-65"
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
          <div
            role="alert"
            className="mb-2 rounded-[7px] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-2.5 py-1.5 text-[12px] text-danger"
          >
            {combinedError}
          </div>
        )}

        {effectiveMode === 'bilingual' && translatedReasoning ? (
          <div className="grid grid-cols-1 gap-3">
            <div className="rounded-[8px] border border-border bg-canvas px-2.5 py-2">
              <div className="mb-1 text-[11px] font-semibold text-ink-muted">译文</div>
              <div className="whitespace-pre-wrap leading-relaxed text-ink-secondary">
                {translatedReasoning}
              </div>
            </div>
            <div className="rounded-[8px] border border-border bg-canvas px-2.5 py-2">
              <div className="mb-1 text-[11px] font-semibold text-ink-muted">原文</div>
              <div className="whitespace-pre-wrap leading-relaxed text-ink-secondary">
                {reasoning}
              </div>
            </div>
          </div>
        ) : (
          <div className="whitespace-pre-wrap leading-relaxed text-ink-secondary">
            {effectiveMode === 'translated' && translatedReasoning ? translatedReasoning : reasoning}
          </div>
        )}
      </div>
    </details>
  );
}

export function ToolOutputPreview({ text, running }: { text: string; running: boolean }) {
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
      className="preview max-h-[240px] whitespace-pre-wrap break-words text-[12px] leading-[1.5]"
      tabIndex={0}
      onScroll={({ currentTarget: el }) => {
        followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
    >
      {text}
    </pre>
  );
}

export function StepsChecklist({ steps }: { steps?: PlanStep[] }) {
  if (!steps?.length) return null;
  const doneCount = steps.filter((step) => step.status === 'done').length;

  return (
    <div className="mt-2.5 rounded-[10px] border border-border bg-surface px-3 py-2.5">
      <div className="mb-1.5 text-[12px] font-semibold text-ink-secondary">
        <span>
          执行进度 · {doneCount}/{steps.length}
        </span>
      </div>
      <ul className="m-0 flex list-none flex-col gap-[5px] p-0">
        {steps.map((step, idx) => (
          <li
            key={`${idx}-${step.title}`}
            className="group/step flex items-center gap-[7px] text-[12.5px] text-ink-secondary data-[status=done]:text-ink-muted data-[status=failed]:text-danger data-[status=in_progress]:font-medium data-[status=in_progress]:text-ink-primary data-[status=skipped]:text-ink-muted data-[status=skipped]:line-through"
            data-status={step.status}
          >
            <span
              className="inline-flex shrink-0 items-center justify-center group-data-[status=done]/step:text-good group-data-[status=in_progress]/step:text-brand"
              aria-hidden="true"
            >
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
            <span>{step.title}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ToolCallRow({
  call,
  liveNow,
  agent,
  anyHasOutput,
  showSubagentBadge = true,
  onInspect,
  onOpenTeamwork,
}: {
  call: StreamingToolCall;
  liveNow?: number;
  agent?: AgentKind;
  anyHasOutput: boolean;
  showSubagentBadge?: boolean;
  onInspect?: (call: StreamingToolCall) => void;
  onOpenTeamwork?: (convId?: string) => void;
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
          const pre = el.querySelector<HTMLPreElement>('pre');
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

  const subagentInfo =
    showSubagentBadge && isSubagentToolCall(call) ? resolveSubagentDisplayLabel(call) : undefined;

  const inlineHeader = (
    <>
      {subagentInfo && (
        onOpenTeamwork ? (
          <button
            type="button"
            className="inline-flex max-w-[180px] cursor-pointer items-center gap-1 overflow-hidden text-ellipsis whitespace-nowrap rounded-full border border-[color-mix(in_srgb,var(--accent)_26%,transparent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-1.5 py-[1px] text-[11px] font-[550] leading-[1.45] text-brand-ink transition-[background-color,border-color] duration-[120ms] ease-[ease] hover:border-[color-mix(in_srgb,var(--accent)_42%,transparent)] hover:bg-[color-mix(in_srgb,var(--accent)_20%,transparent)]"
            title={subagentInfo.typeName || subagentInfo.conversationId}
            onClick={(e) => {
              e.stopPropagation();
              onOpenTeamwork(subagentInfo.conversationId);
            }}
          >
            {subagentInfo.label}
          </button>
        ) : (
          <span
            className="inline-flex max-w-[180px] items-center gap-1 overflow-hidden text-ellipsis whitespace-nowrap rounded-full border border-[color-mix(in_srgb,var(--accent)_26%,transparent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-1.5 py-[1px] text-[11px] font-[550] leading-[1.45] text-brand-ink"
            title={subagentInfo.typeName || subagentInfo.conversationId}
          >
            {subagentInfo.label}
          </span>
        )
      )}
      <code className="shrink-0 font-medium text-ink-primary">{call.toolName}</code>
      {call.inputSummary && (
        <span
          className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap font-mono text-[11.5px] text-ink-muted"
          title={call.inputSummary}
        >
          {call.inputSummary}
        </span>
      )}
    </>
  );

  return (
    <div
      className="flex flex-col gap-1 data-[running=true]:border-l-2 data-[running=true]:border-l-brand data-[running=true]:pl-2"
      data-running={isRunning ? 'true' : undefined}
    >
      <div className="flex min-w-0 items-center gap-1.5 text-[12.5px]">
        {hasOutput ? (
          <button
            type="button"
            className="group/tc-toggle flex min-w-0 flex-1 items-center justify-start gap-2 rounded-[7px] px-1.5 py-1 text-left transition-colors duration-[140ms] ease-[ease] hover:bg-subtle focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            <ChevronRight
              size={13}
              className="shrink-0 rotate-0 text-ink-muted group-hover/tc-toggle:text-ink-primary group-aria-expanded/tc-toggle:rotate-90 motion-safe:transition-[rotate,color] motion-safe:ease-[ease] motion-safe:[transition-duration:160ms,140ms]"
              aria-hidden="true"
            />
            {inlineHeader}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2 rounded-[7px] px-1.5 py-1 text-left">
            {anyHasOutput && <span className="size-[13px] shrink-0" aria-hidden="true" />}
            {inlineHeader}
          </div>
        )}

        {hasInspectableInput && onInspect && (
          <button
            type="button"
            className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-[6px] border border-border bg-canvas px-[7px] text-[11px] font-medium text-ink-secondary hover:border-border-strong hover:bg-subtle hover:text-ink-primary"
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

        <span
          className={cn(
            'shrink-0 rounded-[5px] px-1.5 py-[1px] text-[11.5px] font-[550]',
            call.status === 'running' && 'bg-brand-soft text-brand-ink',
            call.status === 'completed' && 'bg-good-soft text-good',
            call.status === 'error' && 'bg-danger-soft text-danger',
          )}
        >
          {toolStatusLabel(call.status)}
          {elapsedMs !== undefined ? ` ${seconds(elapsedMs)}` : ''}
        </span>
      </div>

      {hasOutput ? (
        <div ref={panelRef}>
          <div className="px-1.5 py-0.5">
            <ToolOutputPreview text={call.outputSummary!} running={isRunning} />
          </div>
        </div>
      ) : (
        showWaitingHint && (
          <div className="px-1.5 pb-1 text-[12px] italic text-ink-muted">{waitingHint}</div>
        )
      )}
    </div>
  );
}

export function ToolsTrace({
  toolCalls,
  liveNow,
  agent,
  onInspectToolCall,
  onOpenTeamwork,
}: {
  toolCalls?: StreamingDraft['toolCalls'];
  liveNow?: number;
  agent?: AgentKind;
  onInspectToolCall?: (call: StreamingToolCall) => void;
  onOpenTeamwork?: (convId?: string) => void;
}) {
  const visibleCalls = toolCalls?.filter((call) => call.toolName !== 'exit_plan_mode') ?? [];
  if (!visibleCalls.length) return null;
  const rootCalls = visibleCalls.filter((call) => !isSubagentToolCall(call));
  const delegatedCalls = rootCalls.filter((call) => call.toolName === 'delegate_agent');
  const standardCalls = rootCalls.filter((call) => call.toolName !== 'delegate_agent');
  const subagentCalls = visibleCalls.filter((call) => isSubagentToolCall(call));
  const anyHasOutput = standardCalls.some((call) => Boolean(call.outputSummary));

  return (
    <>
      {standardCalls.length > 0 && (
        <details
          data-seg="trace"
          className="group/trace my-1.5 mb-3 text-[13px] text-ink-muted [[data-seg=text]+&]:mt-2.5"
        >
          <summary className="inline-flex list-none items-center gap-[7px] rounded-[8px] bg-subtle px-2.5 py-1 text-[12.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink-primary [&::-webkit-details-marker]:hidden">
            <Wrench size={14} aria-hidden="true" />
            <span>{standardCalls.length} 次工具调用</span>
            <ChevronRight
              size={14}
              className="transition-transform duration-[140ms] ease-[ease] group-open/trace:rotate-90"
              aria-hidden="true"
            />
          </summary>
          <div className="mt-2 flex flex-col gap-1 rounded-[10px] border border-border bg-surface px-2.5 py-2">
            {standardCalls.map((call) => (
              <ToolCallRow
                key={call.toolCallId}
                call={call}
                liveNow={liveNow}
                agent={agent}
                anyHasOutput={anyHasOutput}
                onInspect={onInspectToolCall}
                onOpenTeamwork={onOpenTeamwork}
              />
            ))}
          </div>
        </details>
      )}
      {delegatedCalls.length > 0 && (
        <DelegatedSubagentBar
          calls={delegatedCalls}
          liveNow={liveNow}
          agent={agent}
          onInspectToolCall={onInspectToolCall}
          onOpenTeamwork={onOpenTeamwork}
        />
      )}
      {subagentCalls.length > 0 && (
        <SubagentActivityBar
          calls={subagentCalls}
          liveNow={liveNow}
          agent={agent}
          onInspectToolCall={onInspectToolCall}
          onOpenTeamwork={onOpenTeamwork}
        />
      )}
    </>
  );
}

export function Trace({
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
  onOpenTeamwork,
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
  onOpenTeamwork?: (convId?: string) => void;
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
        onOpenTeamwork={onOpenTeamwork}
      />
    </>
  );
}
