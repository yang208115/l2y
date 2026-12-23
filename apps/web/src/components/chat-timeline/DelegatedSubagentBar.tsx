import { useState } from 'react';
import type { AgentKind, StreamingToolCall } from '@l2y/shared';
import { ChevronRight, Loader2, GitFork } from 'lucide-react';
import { seconds } from './helpers.js';
import { ToolCallRow } from './Traces.js';

function parseDelegatedLabel(call: StreamingToolCall): string {
  const summary = call.inputSummary?.trim();
  if (summary) {
    const bracketMatch = /^\[([^\]]+)\]/.exec(summary);
    if (bracketMatch) return bracketMatch[1];
    const mentionMatch = /^(@[a-z0-9][a-z0-9_-]*)\b/i.exec(summary);
    if (mentionMatch) return mentionMatch[1];
  }
  return '临时子智能体';
}

function extractLatestProgressLine(outputSummary?: string): string {
  if (!outputSummary) return '';
  const lines = outputSummary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) ?? '';
}

function formatCallElapsed(call: StreamingToolCall, liveNow?: number): string | undefined {
  if (call.startedAt === undefined) return undefined;
  const end = call.finishedAt ?? liveNow;
  if (end === undefined) return undefined;
  return seconds(Math.max(0, end - call.startedAt));
}

export function DelegatedSubagentBar({
  calls,
  liveNow,
  agent,
  onInspectToolCall,
  onOpenTeamwork,
}: {
  calls: StreamingToolCall[];
  liveNow?: number;
  agent?: AgentKind;
  onInspectToolCall?: (call: StreamingToolCall) => void;
  onOpenTeamwork?: (convId?: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  if (calls.length === 0) return null;

  const runningCalls = calls.filter((c) => c.status === 'running');
  const completedCount = calls.filter((c) => c.status === 'completed').length;
  const errorCount = calls.filter((c) => c.status === 'error').length;
  const isRunning = runningCalls.length > 0;
  const anyHasOutput = calls.some((c) => Boolean(c.outputSummary));

  const title = isRunning
    ? calls.length > 1
      ? '子智能体并行执行中'
      : '子智能体执行中'
    : '子智能体委派';

  return (
    <div
      className="my-1.5 overflow-hidden rounded-[10px] border border-border bg-surface/80 data-[running=true]:border-[color-mix(in_srgb,var(--accent)_32%,var(--border-subtle))]"
      data-running={isRunning ? 'true' : undefined}
    >
      <div className="flex items-center gap-1.5 px-2.5 py-1.5">
        <button
          type="button"
          className="flex min-w-0 flex-1 cursor-pointer items-center justify-start gap-[7px] rounded-none border-0 bg-transparent p-0 text-left text-[12.5px] text-ink-secondary"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {isRunning ? (
            <Loader2 size={13.5} className="spin shrink-0 text-brand" aria-hidden="true" />
          ) : (
            <GitFork size={13.5} className="shrink-0" aria-hidden="true" />
          )}
          <span className="whitespace-nowrap font-semibold text-ink-primary">
            {title}
          </span>
          <span className="whitespace-nowrap text-ink-muted">
            {calls.length} 个子任务
          </span>
          {runningCalls.length > 0 && (
            <span className="rounded-full bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-[6px] text-[11px] font-medium text-brand-ink">
              {runningCalls.length} 运行中
            </span>
          )}
          {completedCount > 0 && (
            <span className="rounded-full bg-good-soft px-[6px] text-[11px] font-medium text-good">
              {completedCount} 已完成
            </span>
          )}
          {errorCount > 0 && (
            <span className="rounded-full bg-danger-soft px-[6px] text-[11px] font-medium text-danger">
              {errorCount} 出错
            </span>
          )}
          <ChevronRight
            size={13.5}
            className="ml-auto shrink-0 text-ink-muted transition-transform duration-140 ease-out data-[open=true]:rotate-90"
            data-open={expanded ? 'true' : undefined}
            aria-hidden="true"
          />
        </button>
      </div>

      {!expanded && runningCalls.length > 0 && (
        <div className="flex flex-col gap-[3px] pr-2.5 pb-[7px] pl-[30px]">
          {runningCalls.map((call) => {
            const label = parseDelegatedLabel(call);
            const latestLine = extractLatestProgressLine(call.outputSummary);
            const elapsed = formatCallElapsed(call, liveNow);
            return (
              <div
                key={call.toolCallId}
                className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-ink-secondary"
              >
                <span className="inline-flex max-w-[160px] shrink-0 items-center truncate rounded-full border border-[color-mix(in_srgb,var(--accent)_26%,transparent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-[6px] py-0 text-[10.5px] leading-[1.45] font-[550] whitespace-nowrap text-brand-ink">
                  {label}
                </span>
                <span className="min-w-0 flex-1 truncate text-ink-muted">
                  {latestLine || call.inputSummary || '等待子智能体输出…'}
                </span>
                {elapsed && (
                  <span className="shrink-0 tabular-nums text-[11px] text-ink-muted">
                    {elapsed}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {expanded && (
        <div className="flex flex-col gap-1 border-t border-border px-2 pt-1 pb-2">
          {calls.map((call) => (
            <ToolCallRow
              key={call.toolCallId}
              call={call}
              liveNow={liveNow}
              agent={agent}
              anyHasOutput={anyHasOutput}
              showSubagentBadge={false}
              onInspect={onInspectToolCall}
              onOpenTeamwork={onOpenTeamwork}
            />
          ))}
        </div>
      )}
    </div>
  );
}
