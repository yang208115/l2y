import { useState } from 'react';
import {
  parseSubagentToolCallId,
  type AgentKind,
  type StreamingToolCall,
} from '@l2y/shared';
import { ChevronRight, Loader2, Users } from 'lucide-react';
import { ToolCallRow } from './Traces.js';

interface SubagentGroup {
  conversationId: string;
  label: string;
  typeName?: string;
  calls: StreamingToolCall[];
  runningCount: number;
  errorCount: number;
}

export function resolveSubagentDisplayLabel(call: StreamingToolCall): {
  conversationId: string;
  label: string;
  typeName?: string;
} {
  const parsed = parseSubagentToolCallId(call.toolCallId);
  const conversationId = call.subagent?.conversationId ?? parsed?.subagentConversationId ?? 'unknown';
  const label =
    call.subagent?.role
    || call.subagent?.typeName
    || `子智能体 ${conversationId.slice(0, 8)}`;
  return {
    conversationId,
    label,
    typeName: call.subagent?.typeName,
  };
}

export function SubagentActivityBar({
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
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});

  if (calls.length === 0) return null;

  const groupMap = new Map<string, SubagentGroup>();
  const runningCalls: StreamingToolCall[] = [];
  for (const call of calls) {
    const info = resolveSubagentDisplayLabel(call);
    let group = groupMap.get(info.conversationId);
    if (!group) {
      group = {
        conversationId: info.conversationId,
        label: info.label,
        typeName: info.typeName,
        calls: [],
        runningCount: 0,
        errorCount: 0,
      };
      groupMap.set(info.conversationId, group);
    }
    group.calls.push(call);
    if (call.status === 'running') {
      group.runningCount += 1;
      runningCalls.push(call);
    } else if (call.status === 'error') {
      group.errorCount += 1;
    }
  }

  const groups = [...groupMap.values()];
  const latestCall = runningCalls.at(-1) ?? calls.at(-1);
  const latestInfo = latestCall ? resolveSubagentDisplayLabel(latestCall) : undefined;
  const isRunning = runningCalls.length > 0;
  const livePreviewCalls = runningCalls.slice(-2);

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
            <Users size={13.5} className="shrink-0" aria-hidden="true" />
          )}
          <span className="whitespace-nowrap font-semibold text-ink-primary">
            {isRunning ? 'Teamwork 后台执行中' : 'Teamwork 团队活动'}
          </span>
          <span className="whitespace-nowrap text-ink-muted">
            {groups.length} 个成员 · {calls.length} 次调用
          </span>
          {latestCall && latestInfo && (
            <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink-muted" title={latestCall.inputSummary || latestCall.toolName}>
              最近：{latestInfo.label} · {latestCall.toolName}
            </span>
          )}
          <ChevronRight
            size={13.5}
            className="shrink-0 text-ink-muted transition-transform duration-140 ease-out data-[open=true]:rotate-90"
            data-open={expanded ? 'true' : undefined}
            aria-hidden="true"
          />
        </button>

        {onOpenTeamwork && (
          <button
            type="button"
            className="shrink-0 cursor-pointer rounded-full border border-[color-mix(in_srgb,var(--accent)_34%,transparent)] bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] px-2 py-0.5 text-[11.5px] font-medium text-brand-ink hover:bg-[color-mix(in_srgb,var(--accent)_18%,transparent)]"
            onClick={(e) => {
              e.stopPropagation();
              onOpenTeamwork(latestInfo?.conversationId);
            }}
          >
            查看交流
          </button>
        )}
      </div>

      {!expanded && livePreviewCalls.length > 0 && (
        <div className="flex flex-col gap-[3px] pr-2.5 pb-[7px] pl-[30px]">
          {livePreviewCalls.map((call) => {
            const info = resolveSubagentDisplayLabel(call);
            return (
              <div key={call.toolCallId} className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-ink-secondary">
                <span
                  className="inline-flex max-w-[140px] items-center gap-1 truncate rounded-full border border-[color-mix(in_srgb,var(--accent)_26%,transparent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-[5px] py-0 text-[10.5px] leading-[1.45] font-[550] whitespace-nowrap text-brand-ink"
                  title={info.typeName || info.conversationId}
                >
                  {info.label}
                </span>
                <code className="shrink-0">{call.toolName}</code>
                {call.inputSummary && (
                  <span className="truncate text-ink-muted">{call.inputSummary}</span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {expanded && (
        <div className="flex flex-col gap-1 border-t border-border px-2 pt-1 pb-2">
          {groups.map((group) => {
            const isOpen = openGroups[group.conversationId] ?? false;
            const anyHasOutput = group.calls.some((call) => Boolean(call.outputSummary));
            return (
              <div key={group.conversationId} className="rounded-lg border border-border/70 bg-canvas/60">
                <div className="flex items-center gap-1.5 px-2 py-[5px]">
                  <button
                    type="button"
                    className="flex min-w-0 flex-1 cursor-pointer items-center justify-start gap-1.5 rounded-none border-0 bg-transparent p-0 text-[12px] text-ink-secondary"
                    aria-expanded={isOpen}
                    onClick={() =>
                      setOpenGroups((prev) => ({
                        ...prev,
                        [group.conversationId]: !isOpen,
                      }))
                    }
                  >
                    <ChevronRight
                      size={12.5}
                      className="shrink-0 text-ink-muted transition-transform duration-140 ease-out data-[open=true]:rotate-90"
                      data-open={isOpen ? 'true' : undefined}
                      aria-hidden="true"
                    />
                    <span
                      className="inline-flex max-w-[180px] items-center gap-1 truncate rounded-full border border-[color-mix(in_srgb,var(--accent)_26%,transparent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-1.5 py-px text-[11px] leading-[1.45] font-[550] whitespace-nowrap text-brand-ink"
                      title={group.typeName || group.conversationId}
                    >
                      {group.label}
                    </span>
                    <span className="text-[11.5px] text-ink-muted">{group.calls.length} 次</span>
                    {group.runningCount > 0 && (
                      <span className="rounded-full bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-[5px] text-[11px] text-brand-ink">
                        {group.runningCount} 运行中
                      </span>
                    )}
                    {group.errorCount > 0 && (
                      <span className="rounded-full bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] px-[5px] text-[11px] text-danger">
                        {group.errorCount} 出错
                      </span>
                    )}
                  </button>
                  {onOpenTeamwork && (
                    <button
                      type="button"
                      className="shrink-0 cursor-pointer rounded-none border-0 bg-transparent px-[5px] py-0.5 text-[11px] text-ink-muted hover:text-ink-primary hover:underline"
                      title={`在 Teamwork 面板中定位 ${group.label}`}
                      onClick={() => onOpenTeamwork(group.conversationId)}
                    >
                      查看成员
                    </button>
                  )}
                </div>

                {isOpen && (
                  <div className="border-t border-dashed border-border/70 px-2 pt-0.5 pb-1.5 pl-5">
                    {group.calls.map((call) => (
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
          })}
        </div>
      )}
    </div>
  );
}
