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
    <div className="subagent-activity-bar" data-running={isRunning ? 'true' : undefined}>
      <div className="subagent-activity-head">
        <button
          type="button"
          className="subagent-activity-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {isRunning ? (
            <Loader2 size={13.5} className="spin shrink-0 text-[var(--accent)]" aria-hidden="true" />
          ) : (
            <Users size={13.5} className="shrink-0" aria-hidden="true" />
          )}
          <span className="subagent-activity-title">
            {isRunning ? 'Teamwork 后台执行中' : 'Teamwork 团队活动'}
          </span>
          <span className="subagent-activity-meta">
            {groups.length} 个成员 · {calls.length} 次调用
          </span>
          {latestCall && latestInfo && (
            <span className="subagent-activity-latest" title={latestCall.inputSummary || latestCall.toolName}>
              最近：{latestInfo.label} · {latestCall.toolName}
            </span>
          )}
          <ChevronRight
            size={13.5}
            className="subagent-activity-chevron"
            data-open={expanded ? 'true' : undefined}
            aria-hidden="true"
          />
        </button>

        {onOpenTeamwork && (
          <button
            type="button"
            className="subagent-activity-link"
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
        <div className="subagent-live-preview">
          {livePreviewCalls.map((call) => {
            const info = resolveSubagentDisplayLabel(call);
            return (
              <div key={call.toolCallId} className="subagent-live-preview-row">
                <span className="subagent-badge is-compact" title={info.typeName || info.conversationId}>
                  {info.label}
                </span>
                <code className="shrink-0">{call.toolName}</code>
                {call.inputSummary && (
                  <span className="truncate text-[var(--ink-muted)]">{call.inputSummary}</span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {expanded && (
        <div className="subagent-activity-groups">
          {groups.map((group) => {
            const isOpen = openGroups[group.conversationId] ?? false;
            const anyHasOutput = group.calls.some((call) => Boolean(call.outputSummary));
            return (
              <div key={group.conversationId} className="subagent-group">
                <div className="subagent-group-head">
                  <button
                    type="button"
                    className="subagent-group-toggle"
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
                      className="subagent-activity-chevron"
                      data-open={isOpen ? 'true' : undefined}
                      aria-hidden="true"
                    />
                    <span className="subagent-badge" title={group.typeName || group.conversationId}>
                      {group.label}
                    </span>
                    <span className="subagent-group-count">{group.calls.length} 次</span>
                    {group.runningCount > 0 && (
                      <span className="subagent-group-status is-running">
                        {group.runningCount} 运行中
                      </span>
                    )}
                    {group.errorCount > 0 && (
                      <span className="subagent-group-status is-error">
                        {group.errorCount} 出错
                      </span>
                    )}
                  </button>
                  {onOpenTeamwork && (
                    <button
                      type="button"
                      className="subagent-group-jump"
                      title={`在 Teamwork 面板中定位 ${group.label}`}
                      onClick={() => onOpenTeamwork(group.conversationId)}
                    >
                      查看成员
                    </button>
                  )}
                </div>

                {isOpen && (
                  <div className="subagent-group-calls">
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
