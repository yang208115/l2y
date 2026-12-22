import {
  Brain,
  ChevronRight,
  ClipboardList,
  FileCode2,
  Info,
  Loader2,
  MessageSquare,
  TerminalSquare,
  User,
  Users,
  Wrench,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatClockTime } from '../../../format.js';
import type { ParsedLocalFileUrl } from '../../../localFileUrl.js';
import { MarkdownContent, type LocalFilePreviewOutcome } from '../../MarkdownContent.js';
import {
  formatToolArgsForDisplay,
  summarizeToolCallGroup,
  type TranscriptTimelineItem,
} from '../teamwork-transcript.js';

const DISCLOSURE_SLIDE_CLASS =
  '[&::details-content]:overflow-clip [&::details-content]:[contain:layout] [&::details-content]:[interpolate-size:allow-keywords] [&:not([open])::details-content]:[block-size:0] motion-safe:[&::details-content]:transition-[block-size,content-visibility,display] motion-safe:[&::details-content]:duration-[200ms] motion-safe:[&::details-content]:ease-out motion-safe:[&::details-content]:[transition-behavior:allow-discrete]';

function formatCompactTokens(value: number): string {
  if (value >= 1000) {
    return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}k`;
  }
  return String(value);
}

function parseIsoClock(iso?: string): string | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  return formatClockTime(ms);
}

function ToolCategoryIcon({ toolName }: { toolName: string }) {
  const lower = toolName.toLowerCase();
  if (
    lower.includes('read')
    || lower.includes('edit')
    || lower.includes('write')
    || lower.includes('view_file')
    || lower.includes('replace')
  ) {
    return <FileCode2 size={12} className="shrink-0 text-[var(--wb-muted)]" aria-hidden="true" />;
  }
  if (
    lower === 'run_command'
    || lower === 'bash'
    || lower === 'shell'
    || lower === 'exec_command'
  ) {
    return <TerminalSquare size={12} className="shrink-0 text-[var(--wb-muted)]" aria-hidden="true" />;
  }
  if (lower === 'send_message') {
    return <MessageSquare size={12} className="shrink-0 text-[var(--wb-muted)]" aria-hidden="true" />;
  }
  if (lower.includes('subagent') || lower.includes('swarm')) {
    return <Users size={12} className="shrink-0 text-[var(--wb-muted)]" aria-hidden="true" />;
  }
  return <Wrench size={12} className="shrink-0 text-[var(--wb-muted)]" aria-hidden="true" />;
}

function PairedToolDrawer({
  toolCalls,
  workspacePath,
  loadingFullStepIndex,
  onLoadFullStep,
}: {
  toolCalls: Extract<TranscriptTimelineItem, { kind: 'agent_turn' }>['toolCalls'];
  workspacePath?: string;
  loadingFullStepIndex: number | null;
  onLoadFullStep?: (stepIndex: number) => void;
}) {
  const toolSummary = summarizeToolCallGroup(toolCalls);
  const hasErrorExit = toolCalls.some((tc) => tc.exitCode !== undefined && tc.exitCode !== 0);

  return (
    <details
      className={cn(
        'group/tools rounded-[9px] border border-[var(--wb-border)] bg-[var(--wb-bg)]/65 text-[11.5px]',
        DISCLOSURE_SLIDE_CLASS,
      )}
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-[9px] px-2.5 py-1.5 text-[var(--wb-ink-secondary)] select-none hover:bg-[var(--wb-hover)]/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={12}
          className="shrink-0 text-[var(--wb-muted)] group-open/tools:rotate-90 motion-safe:transition-transform motion-safe:duration-150"
          aria-hidden="true"
        />
        <Wrench size={12} className="shrink-0 text-[var(--wb-muted)]" aria-hidden="true" />
        <span className="shrink-0 font-semibold text-[var(--wb-ink)]">
          {toolCalls.length} 次工具调用
        </span>
        {toolSummary && (
          <span className="min-w-0 flex-1 truncate text-[var(--wb-muted)]">{toolSummary}</span>
        )}
        {hasErrorExit && (
          <span className="shrink-0 rounded-full bg-danger-soft px-1.5 py-px text-[10.5px] font-medium text-danger">
            含非零退出
          </span>
        )}
      </summary>
      <div className="flex flex-col divide-y divide-[var(--wb-border)]/50 border-t border-[var(--wb-border)]/70 px-1.5 py-1">
        {toolCalls.map((tc, idx) => {
          const displayArgs = formatToolArgsForDisplay(tc.name, tc.argsPreview, workspacePath);
          const hasOutput = Boolean(tc.output);
          const isLoadingFull =
            tc.outputStepIndex !== undefined && loadingFullStepIndex === tc.outputStepIndex;

          const rowContent = (
            <>
              {hasOutput ? (
                <ChevronRight
                  size={11}
                  className="shrink-0 text-[var(--wb-muted)] group-open/tc:rotate-90 motion-safe:transition-transform motion-safe:duration-150"
                  aria-hidden="true"
                />
              ) : (
                <span className="w-[11px] shrink-0" aria-hidden="true" />
              )}
              <ToolCategoryIcon toolName={tc.name} />
              <code className="shrink-0 font-mono text-[11px] font-medium text-[var(--wb-ink)]">
                {tc.name}
              </code>
              {displayArgs && (
                <span
                  className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--wb-muted)]"
                  title={displayArgs}
                >
                  {displayArgs}
                </span>
              )}
              {tc.exitCode !== undefined ? (
                <span
                  className={cn(
                    'shrink-0 rounded-[4px] px-1.5 py-px font-mono text-[10px] font-medium tabular-nums',
                    tc.exitCode !== 0 ? 'bg-danger-soft text-danger' : 'bg-good-soft text-good',
                  )}
                >
                  exit {tc.exitCode}
                </span>
              ) : tc.outputSummary ? (
                <span className="hidden shrink-0 text-[10.5px] text-[var(--wb-muted)] @[460px]/workbench:inline">
                  {tc.outputSummary}
                </span>
              ) : null}
            </>
          );

          if (!hasOutput) {
            return (
              <div
                key={`${tc.name}-${idx}`}
                className="flex min-w-0 items-center gap-1.5 rounded-[6px] px-2 py-1.5"
              >
                {rowContent}
              </div>
            );
          }

          return (
            <details
              key={`${tc.name}-${idx}`}
              className={cn('group/tc rounded-[6px]', DISCLOSURE_SLIDE_CLASS)}
            >
              <summary className="flex min-w-0 cursor-pointer list-none items-center gap-1.5 rounded-[6px] px-2 py-1.5 select-none hover:bg-[var(--wb-surface)]/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset [&::-webkit-details-marker]:hidden">
                {rowContent}
              </summary>
              <div className="px-2 pb-2 pt-1">
                <pre className="m-0 max-h-[260px] overflow-auto whitespace-pre-wrap break-words rounded-[6px] border border-[var(--wb-border)]/70 bg-[var(--wb-bg)] p-2.5 font-mono text-[11px] leading-[1.5] text-[var(--wb-ink-secondary)]">
                  {tc.output}
                </pre>
                {tc.outputTruncated && tc.outputStepIndex !== undefined && onLoadFullStep && (
                  <button
                    type="button"
                    className="mt-1.5 inline-flex cursor-pointer items-center gap-1 rounded-[5px] border-0 bg-transparent px-1 py-0.5 text-[11px] font-medium text-brand-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60"
                    disabled={isLoadingFull}
                    onClick={() => onLoadFullStep(tc.outputStepIndex!)}
                  >
                    {isLoadingFull && <Loader2 size={11} className="spin" aria-hidden="true" />}
                    <span>{isLoadingFull ? '正在加载完整输出...' : '加载完整输出'}</span>
                  </button>
                )}
              </div>
            </details>
          );
        })}
      </div>
    </details>
  );
}

function ThinkingDisclosure({
  thinking,
  hasTruncatedFields,
  isLoadingFull,
  onLoadFull,
}: {
  thinking: string;
  hasTruncatedFields?: boolean;
  isLoadingFull: boolean;
  onLoadFull?: () => void;
}) {
  return (
    <details className={cn('group/think text-[12px]', DISCLOSURE_SLIDE_CLASS)}>
      <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-[8px] bg-subtle px-2.5 py-1 text-[11.5px] font-medium text-ink-secondary select-none hover:bg-hover hover:text-ink-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={12}
          className="shrink-0 text-ink-muted group-open/think:rotate-90 motion-safe:transition-transform motion-safe:duration-150"
          aria-hidden="true"
        />
        <Brain size={12.5} className="shrink-0 text-ink-muted" aria-hidden="true" />
        <span>思考过程</span>
      </summary>
      <div className="mt-2 rounded-[9px] border border-[var(--wb-border)] bg-[var(--wb-bg)]/80 px-3 py-2.5 leading-relaxed text-[var(--wb-ink-secondary)] whitespace-pre-wrap break-words">
        {thinking}
        {hasTruncatedFields && onLoadFull && (
          <div className="mt-2">
            <button
              type="button"
              className="inline-flex cursor-pointer items-center gap-1 rounded-[5px] border-0 bg-transparent p-0 text-[11px] font-medium text-brand-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60"
              disabled={isLoadingFull}
              onClick={onLoadFull}
            >
              {isLoadingFull && <Loader2 size={11} className="spin" aria-hidden="true" />}
              <span>{isLoadingFull ? '正在加载完整思考...' : '加载完整思考'}</span>
            </button>
          </div>
        )}
      </div>
    </details>
  );
}

interface TranscriptTimelineProps {
  items: TranscriptTimelineItem[];
  dark: boolean;
  workspacePath?: string;
  loadingFullStepIndex: number | null;
  onLoadFullStep?: (stepIndex: number) => void;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
}

export function TranscriptTimeline({
  items,
  dark,
  workspacePath,
  loadingFullStepIndex,
  onLoadFullStep,
  onPreviewLocalFile,
}: TranscriptTimelineProps) {
  return (
    <div className="mx-auto flex w-full max-w-[820px] flex-col gap-3 px-4 py-4">
      {items.map((item) => {
        if (item.kind === 'system_message') {
          const clock = parseIsoClock(item.createdAt);
          const isLoadingFull = loadingFullStepIndex === item.stepIndex;

          if (item.isNotice) {
            return (
              <div key={`${item.kind}-${item.stepIndex}`} className="flex justify-center">
                <details
                  className={cn(
                    'group/notice max-w-full rounded-[14px] border border-[var(--wb-border)]/70 bg-[var(--wb-elevated)]/65 text-[11.5px]',
                    DISCLOSURE_SLIDE_CLASS,
                  )}
                >
                  <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-[14px] px-3 py-1 text-[var(--wb-ink-secondary)] select-none hover:bg-[var(--wb-hover)]/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset [&::-webkit-details-marker]:hidden">
                    <ChevronRight
                      size={11.5}
                      className="shrink-0 text-[var(--wb-muted)] group-open/notice:rotate-90 motion-safe:transition-transform motion-safe:duration-150"
                      aria-hidden="true"
                    />
                    <Info size={12} className="shrink-0 text-[var(--wb-muted)]" aria-hidden="true" />
                    <span className="shrink-0 font-medium">{item.label}</span>
                    {clock && <span className="shrink-0 tabular-nums text-[10.5px] text-[var(--wb-muted)]">{clock}</span>}
                  </summary>
                  <div className="border-t border-[var(--wb-border)]/60 px-3 py-2 text-[12px] leading-relaxed wrap-anywhere">
                    <MarkdownContent
                      content={item.body}
                      dark={dark}
                      workspacePath={workspacePath}
                      onPreviewLocalFile={onPreviewLocalFile}
                    />
                  </div>
                </details>
              </div>
            );
          }

          const isPeerMessage = !item.isInitialPrompt;
          const Icon = isPeerMessage ? MessageSquare : ClipboardList;
          return (
            <details
              key={`${item.kind}-${item.stepIndex}`}
              className={cn(
                'group/sys rounded-xl border text-[12px]',
                isPeerMessage
                  ? 'border-[color-mix(in_srgb,var(--accent)_24%,var(--wb-border))] bg-[color-mix(in_srgb,var(--accent)_5%,var(--wb-surface))]'
                  : 'border-[var(--wb-border)] bg-[var(--wb-surface)]/75',
                DISCLOSURE_SLIDE_CLASS,
              )}
            >
              <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-xl px-3 py-2 text-[var(--wb-ink-secondary)] select-none hover:bg-[var(--wb-hover)]/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset [&::-webkit-details-marker]:hidden">
                <ChevronRight
                  size={12.5}
                  className="shrink-0 text-[var(--wb-muted)] group-open/sys:rotate-90 motion-safe:transition-transform motion-safe:duration-150"
                  aria-hidden="true"
                />
                <Icon
                  size={12.5}
                  className={cn('shrink-0', isPeerMessage ? 'text-brand-ink' : 'text-[var(--wb-muted)]')}
                  aria-hidden="true"
                />
                <span className="shrink-0 font-semibold text-[var(--wb-ink)]">{item.label}</span>
                {item.snippet && (
                  <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--wb-muted)]">
                    {item.snippet}
                  </span>
                )}
                {clock && (
                  <span className="shrink-0 tabular-nums text-[10.5px] text-[var(--wb-muted)]">
                    {clock}
                  </span>
                )}
              </summary>
              <div className="border-t border-[var(--wb-border)]/70 px-3.5 py-2.5 text-[12.5px] leading-relaxed wrap-anywhere">
                <MarkdownContent
                  content={item.body}
                  dark={dark}
                  workspacePath={workspacePath}
                  onPreviewLocalFile={onPreviewLocalFile}
                />
                {item.hasTruncatedFields && onLoadFullStep && (
                  <button
                    type="button"
                    className="mt-2 inline-flex cursor-pointer items-center gap-1 rounded-[5px] border-0 bg-transparent p-0 text-[11.5px] font-medium text-brand-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60"
                    disabled={isLoadingFull}
                    onClick={() => onLoadFullStep(item.stepIndex)}
                  >
                    {isLoadingFull && <Loader2 size={11.5} className="spin" aria-hidden="true" />}
                    <span>{isLoadingFull ? '正在加载完整内容...' : '加载完整指令内容'}</span>
                  </button>
                )}
              </div>
            </details>
          );
        }

        if (item.kind === 'user_input') {
          const clock = parseIsoClock(item.createdAt);
          return (
            <div
              key={`${item.kind}-${item.stepIndex}`}
              className="rounded-2xl border border-[var(--wb-border)] bg-user-surface px-3.5 py-2.5 text-[12.5px]"
            >
              <div className="mb-1 flex items-center gap-1.5 text-[11px] text-[var(--wb-muted)]">
                <User size={11.5} aria-hidden="true" />
                <span className="font-semibold text-[var(--wb-ink-secondary)]">用户消息</span>
                {clock && <span className="ms-auto tabular-nums">{clock}</span>}
              </div>
              <div className="leading-[1.6] wrap-anywhere">
                <MarkdownContent
                  content={item.body}
                  dark={dark}
                  workspacePath={workspacePath}
                  onPreviewLocalFile={onPreviewLocalFile}
                />
              </div>
            </div>
          );
        }

        if (item.kind === 'standalone_tool_output') {
          const clock = parseIsoClock(item.createdAt);
          const isLoadingFull = loadingFullStepIndex === item.stepIndex;
          return (
            <details
              key={`${item.kind}-${item.stepIndex}`}
              className={cn(
                'group/out rounded-[9px] border border-[var(--wb-border)] bg-[var(--wb-surface)]/55 text-[11.5px]',
                DISCLOSURE_SLIDE_CLASS,
              )}
            >
              <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-[9px] px-2.5 py-1.5 text-[var(--wb-ink-secondary)] select-none hover:bg-[var(--wb-hover)]/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset [&::-webkit-details-marker]:hidden">
                <ChevronRight
                  size={12}
                  className="shrink-0 text-[var(--wb-muted)] group-open/out:rotate-90 motion-safe:transition-transform motion-safe:duration-150"
                  aria-hidden="true"
                />
                <TerminalSquare size={12} className="shrink-0 text-[var(--wb-muted)]" aria-hidden="true" />
                <span className="shrink-0 font-semibold text-[var(--wb-ink)]">工具输出</span>
                <span className="min-w-0 flex-1 truncate text-[var(--wb-muted)]">{item.summary}</span>
                {item.exitCode !== undefined && (
                  <span
                    className={cn(
                      'shrink-0 rounded-[4px] px-1.5 py-px font-mono text-[10px] font-medium tabular-nums',
                      item.exitCode !== 0 ? 'bg-danger-soft text-danger' : 'bg-good-soft text-good',
                    )}
                  >
                    exit {item.exitCode}
                  </span>
                )}
                {clock && <span className="shrink-0 tabular-nums text-[10.5px] text-[var(--wb-muted)]">{clock}</span>}
              </summary>
              {item.output && (
                <div className="border-t border-[var(--wb-border)]/60 px-2.5 py-2">
                  <pre className="m-0 max-h-[260px] overflow-auto whitespace-pre-wrap break-words rounded-[6px] border border-[var(--wb-border)]/70 bg-[var(--wb-bg)] p-2.5 font-mono text-[11px] leading-[1.5] text-[var(--wb-ink-secondary)]">
                    {item.output}
                  </pre>
                  {item.hasTruncatedFields && onLoadFullStep && (
                    <button
                      type="button"
                      className="mt-1.5 inline-flex cursor-pointer items-center gap-1 rounded-[5px] border-0 bg-transparent p-0 text-[11px] font-medium text-brand-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60"
                      disabled={isLoadingFull}
                      onClick={() => onLoadFullStep(item.stepIndex)}
                    >
                      {isLoadingFull && <Loader2 size={11} className="spin" aria-hidden="true" />}
                      <span>{isLoadingFull ? '正在加载完整输出...' : '加载完整输出'}</span>
                    </button>
                  )}
                </div>
              )}
            </details>
          );
        }

        // agent_turn: separate rich prose card vs quiet silent tool/thinking timeline entry
        const clock = parseIsoClock(item.createdAt);
        const hasProse = Boolean(item.content);
        const hasMeta = Boolean(clock || item.model || item.inputTokens || item.outputTokens);
        const isLoadingFull = loadingFullStepIndex === item.stepIndex;

        if (!hasProse && (item.thinking || item.toolCalls.length > 0)) {
          return (
            <div
              key={`${item.kind}-${item.stepIndex}`}
              className="flex flex-col gap-1.5 border-s-2 border-[var(--wb-border)] py-0.5 ps-3"
            >
              {hasMeta && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--wb-muted)]">
                  {clock && <span className="tabular-nums">{clock}</span>}
                  {item.model && (
                    <span className="rounded-full bg-[var(--wb-elevated)] px-1.5 py-px text-[10px] font-medium text-[var(--wb-ink-secondary)]">
                      {item.model}
                    </span>
                  )}
                  {(item.inputTokens || item.outputTokens) ? (
                    <span className="ms-auto font-mono text-[10.5px] tabular-nums">
                      {formatCompactTokens(item.inputTokens ?? 0)}↑ · {formatCompactTokens(item.outputTokens ?? 0)}↓
                    </span>
                  ) : null}
                </div>
              )}
              {item.thinking && (
                <ThinkingDisclosure
                  thinking={item.thinking}
                  hasTruncatedFields={item.hasTruncatedFields}
                  isLoadingFull={isLoadingFull}
                  onLoadFull={onLoadFullStep ? () => onLoadFullStep(item.stepIndex) : undefined}
                />
              )}
              {item.toolCalls.length > 0 && (
                <PairedToolDrawer
                  toolCalls={item.toolCalls}
                  workspacePath={workspacePath}
                  loadingFullStepIndex={loadingFullStepIndex}
                  onLoadFullStep={onLoadFullStep}
                />
              )}
            </div>
          );
        }

        return (
          <article
            key={`${item.kind}-${item.stepIndex}`}
            className="flex flex-col gap-2.5 rounded-xl border border-[var(--wb-border)] bg-[var(--wb-surface)] px-4 py-3 shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
          >
            {hasMeta && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--wb-muted)]">
                <span className="size-1.5 shrink-0 rounded-full bg-agy" aria-hidden="true" />
                {clock && <span className="tabular-nums">{clock}</span>}
                {item.model && (
                  <span className="rounded-full bg-[var(--wb-elevated)] px-1.5 py-px text-[10.5px] font-medium text-[var(--wb-ink-secondary)]">
                    {item.model}
                  </span>
                )}
                {(item.inputTokens || item.outputTokens) ? (
                  <span className="ms-auto font-mono text-[10.5px] tabular-nums">
                    {formatCompactTokens(item.inputTokens ?? 0)}↑ · {formatCompactTokens(item.outputTokens ?? 0)}↓
                  </span>
                ) : null}
              </div>
            )}

            {item.thinking && (
              <ThinkingDisclosure
                thinking={item.thinking}
                hasTruncatedFields={item.hasTruncatedFields}
                isLoadingFull={isLoadingFull}
                onLoadFull={onLoadFullStep ? () => onLoadFullStep(item.stepIndex) : undefined}
              />
            )}

            {item.content && (
              <div className="text-[13px] leading-[1.65] wrap-anywhere">
                <MarkdownContent
                  content={item.content}
                  dark={dark}
                  workspacePath={workspacePath}
                  onPreviewLocalFile={onPreviewLocalFile}
                />
              </div>
            )}

            {item.toolCalls.length > 0 && (
              <PairedToolDrawer
                toolCalls={item.toolCalls}
                workspacePath={workspacePath}
                loadingFullStepIndex={loadingFullStepIndex}
                onLoadFullStep={onLoadFullStep}
              />
            )}

            {!item.content && !item.thinking && item.toolCalls.length === 0 && (
              <div className="text-[11.5px] text-[var(--wb-muted)]">（空步骤）</div>
            )}
          </article>
        );
      })}
    </div>
  );
}
