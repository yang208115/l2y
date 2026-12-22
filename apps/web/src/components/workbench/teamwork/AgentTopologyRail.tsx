import { useState } from 'react';
import type { TeamworkAgentNode } from '@l2y/shared';
import { ChevronRight, Users } from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatRelativeTime } from '../../../format.js';

export type TeamworkSubTab = 'feed' | 'transcript' | 'files';

interface AgentTopologyRailProps {
  agents: TeamworkAgentNode[];
  selectedAgentId?: string;
  activeTranscriptAgentId?: string;
  subTab: TeamworkSubTab;
  clockNow: number;
  showWideRail: boolean;
  onSelectAgent: (conversationId: string) => void;
  onClearFilter: () => void;
}

function agentStateMeta(state: TeamworkAgentNode['state']): {
  label: string;
  dotClass: string;
  textClass: string;
} {
  switch (state) {
    case 'alive':
      return {
        label: '运行中',
        dotClass:
          'bg-good shadow-[0_0_0_2.5px_color-mix(in_srgb,var(--good)_18%,transparent)]',
        textClass: 'text-good',
      };
    case 'idle':
      return {
        label: '待命',
        dotClass: 'bg-warn/85',
        textClass: 'text-warn',
      };
    case 'stopped':
      return {
        label: '已停止',
        dotClass: 'bg-[var(--wb-muted)]/45',
        textClass: 'text-[var(--wb-muted)]',
      };
    case 'killed':
      return {
        label: '已销毁',
        dotClass: 'bg-[var(--wb-muted)]/45',
        textClass: 'text-[var(--wb-muted)]',
      };
    default:
      return {
        label: '未知',
        dotClass: 'bg-[var(--wb-muted)]/45',
        textClass: 'text-[var(--wb-muted)]',
      };
  }
}

function AgentRowButton({
  node,
  selected,
  clockNow,
  onSelect,
}: {
  node: TeamworkAgentNode;
  selected: boolean;
  clockNow: number;
  onSelect: () => void;
}) {
  const indentPx = node.depth > 0 ? 10 + Math.min(node.depth - 1, 4) * 12 : 0;
  const meta = agentStateMeta(node.state);
  const showTypeName = Boolean(node.typeName && node.typeName !== 'self');
  return (
    <button
      type="button"
      className={cn(
        'group/node relative flex w-full cursor-pointer flex-col items-stretch justify-center gap-0.5 rounded-[8px] border-0 px-2.5 py-2 text-left transition-[background-color,color,box-shadow] duration-150 ease-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset',
        selected
          ? 'bg-[var(--wb-surface)] text-[var(--wb-ink)] shadow-xs ring-1 ring-[var(--wb-border-strong)]'
          : 'bg-transparent text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)]/70 hover:text-[var(--wb-ink)]',
      )}
      style={indentPx > 0 ? { paddingLeft: `${10 + indentPx}px` } : undefined}
      aria-pressed={selected}
      title={`${node.typeName ? `${node.typeName} · ` : ''}${node.conversationId}`}
      onClick={onSelect}
    >
      {selected && (
        <span
          className="absolute inset-y-2 start-0 w-[2.5px] rounded-full bg-brand"
          aria-hidden="true"
        />
      )}
      {node.depth > 0 && (
        <span
          className="pointer-events-none absolute inset-y-1.5 w-px bg-[var(--wb-border)]"
          style={{ left: `${indentPx}px` }}
          aria-hidden="true"
        />
      )}
      <div className="flex min-w-0 items-center gap-1.5">
        <span
          className={cn('size-1.5 shrink-0 rounded-full', meta.dotClass)}
          aria-hidden="true"
        />
        <span className={cn('min-w-0 flex-1 truncate text-[12px] leading-snug', selected ? 'font-semibold' : 'font-medium')}>
          {node.role}
        </span>
        {node.messageCount > 0 && (
          <span
            className={cn(
              'shrink-0 rounded-full px-1.5 py-px text-[10.5px] font-medium tabular-nums leading-tight',
              selected
                ? 'bg-[var(--wb-elevated)] text-[var(--wb-ink)]'
                : 'bg-[var(--wb-elevated)]/80 text-[var(--wb-muted)]',
            )}
          >
            {node.messageCount}
          </span>
        )}
      </div>
      <div className="flex min-w-0 items-center gap-1.5 ps-3 text-[10.5px] text-[var(--wb-muted)]">
        {node.depth === 0 ? (
          <>
            <span className="shrink-0 rounded-[4px] bg-[var(--wb-elevated)] px-1 py-px font-mono text-[10px] font-medium text-[var(--wb-ink-secondary)]">
              Root
            </span>
            <span className={cn('shrink-0 font-medium', meta.textClass)}>{meta.label}</span>
          </>
        ) : (
          <span className="flex min-w-0 items-center gap-1">
            <span className={cn('shrink-0 font-medium', meta.textClass)}>{meta.label}</span>
            {showTypeName && (
              <span className="min-w-0 truncate text-[var(--wb-muted)]">· {node.typeName}</span>
            )}
          </span>
        )}
        {node.lastActivityAt && (
          <span className="ms-auto shrink-0 whitespace-nowrap tabular-nums">
            {formatRelativeTime(node.lastActivityAt, clockNow)}
          </span>
        )}
      </div>
    </button>
  );
}

export function AgentTopologyRail({
  agents,
  selectedAgentId,
  activeTranscriptAgentId,
  subTab,
  clockNow,
  showWideRail,
  onSelectAgent,
  onClearFilter,
}: AgentTopologyRailProps) {
  const [narrowOpen, setNarrowOpen] = useState(() => agents.length <= 6);
  if (agents.length === 0) return null;

  const isSelected = (node: TeamworkAgentNode) =>
    selectedAgentId === node.conversationId
    || (subTab === 'transcript' && activeTranscriptAgentId === node.conversationId);

  const activeNode =
    agents.find((node) => isSelected(node))
    ?? agents[0];

  const showClearFilter = Boolean(selectedAgentId && subTab === 'feed');

  return (
    <>
      {showWideRail && (
        <aside
          className="hidden w-[252px] shrink-0 flex-col border-e border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-chrome)_52%,var(--wb-bg))] @[720px]/workbench:flex @[1080px]/workbench:w-[280px]"
          aria-label="团队成员拓扑"
        >
          <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--wb-border)] px-3">
            <div className="flex min-w-0 items-center gap-1.5">
              <Users size={13} className="shrink-0 text-[var(--wb-muted)]" aria-hidden="true" />
              <span className="truncate text-[12px] font-semibold text-[var(--wb-ink)]">团队成员</span>
              <span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--wb-elevated)] px-[5px] text-[10.5px] font-semibold tabular-nums text-[var(--wb-ink-secondary)]">
                {agents.length}
              </span>
            </div>
            {showClearFilter && (
              <button
                type="button"
                className="shrink-0 cursor-pointer rounded-[6px] border-0 bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-brand-ink hover:bg-[var(--wb-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                onClick={onClearFilter}
              >
                全部成员
              </button>
            )}
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain p-2 [scrollbar-gutter:stable]">
            {agents.map((node) => (
              <AgentRowButton
                key={node.conversationId}
                node={node}
                selected={isSelected(node)}
                clockNow={clockNow}
                onSelect={() => onSelectAgent(node.conversationId)}
              />
            ))}
          </div>
        </aside>
      )}

      <div
        className="flex shrink-0 flex-col border-b border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-chrome)_45%,var(--wb-bg))] @[720px]/workbench:hidden"
        role="region"
        aria-label="团队成员拓扑"
      >
        <div className="flex h-8 items-center gap-1.5 px-2.5">
          <button
            type="button"
            className="flex min-w-0 flex-1 cursor-pointer items-center justify-start gap-1.5 rounded-[6px] border-0 bg-transparent px-1 py-0.5 text-left text-[11.5px] text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)]/70 hover:text-[var(--wb-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            aria-expanded={narrowOpen}
            onClick={() => setNarrowOpen((prev) => !prev)}
          >
            <ChevronRight
              size={12.5}
              className={cn(
                'shrink-0 text-[var(--wb-muted)] motion-safe:transition-transform motion-safe:duration-150',
                narrowOpen && 'rotate-90',
              )}
              aria-hidden="true"
            />
            <span className="shrink-0 font-semibold text-[var(--wb-ink)]">
              团队成员 ({agents.length})
            </span>
            {!narrowOpen && activeNode && (
              <span className="min-w-0 flex-1 truncate text-[var(--wb-muted)]">
                {activeNode.role}
              </span>
            )}
          </button>
          {showClearFilter && (
            <button
              type="button"
              className="shrink-0 cursor-pointer rounded-[6px] border-0 bg-transparent px-1.5 py-0.5 text-[11px] font-medium text-brand-ink hover:bg-[var(--wb-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              onClick={onClearFilter}
            >
              全部成员
            </button>
          )}
        </div>
        {narrowOpen && (
          <div className="flex max-h-[148px] flex-col gap-0.5 overflow-y-auto overscroll-contain border-t border-[var(--wb-border)]/70 p-1.5">
            {agents.map((node) => (
              <AgentRowButton
                key={node.conversationId}
                node={node}
                selected={isSelected(node)}
                clockNow={clockNow}
                onSelect={() => onSelectAgent(node.conversationId)}
              />
            ))}
          </div>
        )}
      </div>
    </>
  );
}
