import { useState } from 'react';
import type {
  AgentContextAnalysis,
  AgentKind,
  ContextCategoryKey,
  RoomContextAnalysis,
} from '@l2y/shared';
import { RefreshCw } from 'lucide-react';
import {
  formatContextPercent,
  formatContextTokens,
  formatExactNumber,
  formatRelativeTime,
} from '../format.js';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';

interface ContextBreakdownCardProps {
  analysis?: AgentContextAnalysis | null;
  allAgents?: RoomContextAnalysis['agents'];
  participants?: readonly AgentKind[];
  selectedAgent: AgentKind;
  onSelectAgent?: (agent: AgentKind) => void;
  loading?: boolean;
  error?: string;
  onRefresh?: () => void;
  onOpenSessionStats?: () => void;
  compact?: boolean;
}

const AGENT_SHORT_LABELS: Record<AgentKind, string> = {
  personal: '@personal',
  codex: '@codex',
  agy: '@agy',
};

const CANONICAL_ORDER: readonly ContextCategoryKey[] = [
  'messages',
  'system_prompt',
  'system_tools',
  'skills',
  'subagents',
  'plugins',
  'memories',
  'rules',
  'mcp_tools',
  'other',
];

const CATEGORY_COLORS: Record<ContextCategoryKey, string> = {
  messages: 'bg-[#2563eb]',
  system_prompt: 'bg-[#ea580c]',
  system_tools: 'bg-[#0d9488]',
  skills: 'bg-[#78716c]',
  subagents: 'bg-[#6366f1]',
  plugins: 'bg-[#9333ea]',
  memories: 'bg-[#a855f7]',
  rules: 'bg-[#94a3b8]',
  mcp_tools: 'bg-[#9ca3af]',
  other: 'bg-[#cbd5e1]',
};

export function ContextBreakdownCard({
  analysis,
  allAgents,
  participants,
  selectedAgent,
  onSelectAgent,
  loading = false,
  error = '',
  onRefresh,
  onOpenSessionStats,
  compact = false,
}: ContextBreakdownCardProps) {
  const [hoveredKey, setHoveredKey] = useState<ContextCategoryKey | 'free' | null>(null);

  const agentTabs: AgentKind[] = participants && participants.length > 0
    ? [...participants]
    : ['personal', 'codex', 'agy'];

  const showTabs = Boolean(allAgents && onSelectAgent && agentTabs.length > 1);
  const categories = analysis
    ? CANONICAL_ORDER
        .map((key) => analysis.categories.find((item) => item.key === key))
        .filter((item): item is NonNullable<typeof item> => Boolean(item && item.tokens > 0))
    : [];

  const contextWindow = analysis?.contextWindow;
  const usedTokens = analysis?.usedTokens ?? 0;
  const freeTokens = analysis?.freeTokens ?? (contextWindow ? Math.max(0, contextWindow - usedTokens) : undefined);
  const usedPercent = analysis?.usedPercent ?? (contextWindow && contextWindow > 0
    ? Math.min(100, (usedTokens / contextWindow) * 100)
    : undefined);
  const freePercent = usedPercent !== undefined ? Math.max(0, 100 - usedPercent) : undefined;
  const barDenominator = Math.max(contextWindow && contextWindow > 0 ? contextWindow : 0, usedTokens, 1);

  const isOverWindow = Boolean(contextWindow && contextWindow > 0 && usedTokens > contextWindow);
  const barAriaLabel = analysis?.hasData
    ? usedPercent !== undefined
      ? `上下文已使用 ${formatContextPercent(usedPercent)}，共 ${formatExactNumber(usedTokens)} / ${formatExactNumber(contextWindow!)} tokens${isOverWindow ? '（已超出有效窗口上限，即将触发自动压缩）' : ''}`
      : `上下文已使用 ${formatExactNumber(usedTokens)} tokens`
    : '暂无上下文占用数据';

  return (
    <div
      className={cn(
        'flex flex-col gap-2.5 border px-3.5 pt-3 pb-[13px]',
        compact
          ? 'w-full max-w-full rounded-xl border-border bg-canvas shadow-none'
          : 'w-[318px] max-w-[calc(100vw-24px)] rounded-[14px] border-[light-dark(rgba(43,35,25,0.12),rgba(255,255,255,0.1))] bg-[light-dark(#fffdf9,#1d1e22)] shadow-l2y-dialog',
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="text-[12.5px] font-medium text-ink-muted">Context</span>
          {analysis?.model && (
            <span
              className="max-w-[165px] truncate rounded-[5px] bg-[light-dark(rgba(43,35,25,0.06),rgba(255,255,255,0.08))] px-1.5 py-[1px] font-mono text-[11px] text-ink-secondary"
              title={analysis.model}
            >
              {analysis.model}
            </span>
          )}
          {analysis?.isEstimate && analysis.hasData && (
            <span className="shrink-0 rounded-[5px] bg-warn-soft px-[5px] py-[1px] text-[10.5px] font-[550] text-warn">
              估算
            </span>
          )}
          {isOverWindow && analysis?.hasData && (
            <span
              className="shrink-0 rounded-[5px] bg-warn-soft px-[5px] py-[1px] text-[10.5px] font-[550] text-warn"
              title="已超出有效窗口上限，即将触发自动压缩"
            >
              即将压缩
            </span>
          )}
        </div>
        {onRefresh && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="shrink-0 rounded-[6px] text-ink-muted hover:bg-subtle hover:text-ink-primary"
            title="刷新上下文占用分析"
            aria-label="刷新上下文占用分析"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw className={loading ? 'animate-spin' : undefined} />
          </Button>
        )}
      </div>

      {showTabs && allAgents && onSelectAgent && (
        <div
          className="flex items-center gap-1 rounded-[8px] bg-[light-dark(rgba(43,35,25,0.05),rgba(255,255,255,0.05))] p-[3px]"
          role="tablist"
          aria-label="切换智能体上下文"
        >
          {agentTabs.map((kind) => {
            const entry = allAgents[kind];
            const active = kind === selectedAgent;
            return (
              <button
                key={kind}
                type="button"
                role="tab"
                aria-selected={active}
                className={cn(
                  'inline-flex h-6 min-w-0 flex-1 items-center justify-center gap-1 rounded-[6px] px-1.5 text-[11px] font-medium text-ink-muted hover:text-ink-primary',
                  active && 'bg-[light-dark(#ffffff,#2c2e34)] text-ink-primary shadow-[0_1px_2px_rgba(0,0,0,0.14)]',
                )}
                data-agent={kind}
                data-active={active ? 'true' : undefined}
                onClick={() => onSelectAgent(kind)}
              >
                <span
                  className={cn(
                    'size-[5px] shrink-0 rounded-full',
                    entry?.hasData ? 'bg-good' : 'bg-border-strong',
                  )}
                  aria-hidden="true"
                />
                <span>{AGENT_SHORT_LABELS[kind]}</span>
                {entry?.hasData && entry.usedPercent !== undefined && (
                  <span className="font-mono text-[10px] opacity-78">
                    {formatContextPercent(entry.usedPercent)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {error ? (
        <p role="alert" className="m-0 py-2 text-[12px]">
          {error}
        </p>
      ) : !analysis && loading ? (
        <div className="py-4 text-center text-[12px] text-ink-muted">
          正在分析上下文占用...
        </div>
      ) : !analysis || !analysis.hasData ? (
        <div className="pt-2.5 pb-1 text-center">
          <p className="m-0 text-[12px] text-ink-muted">
            {analysis?.note || `当前会话尚未产生 ${AGENT_SHORT_LABELS[selectedAgent]} 上下文占用记录`}
          </p>
        </div>
      ) : (
        <>
          <div className="flex items-baseline justify-between gap-2.5">
            <span className="text-[13.5px] font-[650] tabular-nums text-ink-primary">
              {usedPercent !== undefined
                ? `${formatContextPercent(usedPercent)} used`
                : `${formatContextTokens(usedTokens)} used`}
            </span>
            <span
              className="font-mono text-[12.5px] tabular-nums text-ink-muted"
              title={
                contextWindow
                  ? `${formatExactNumber(usedTokens)} / ${formatExactNumber(contextWindow)} tokens${isOverWindow ? '（已超出有效窗口上限，即将触发自动压缩）' : ''}`
                  : `${formatExactNumber(usedTokens)} tokens`
              }
            >
              {contextWindow
                ? `${formatContextTokens(usedTokens)} / ${formatContextTokens(contextWindow)}`
                : `${formatContextTokens(usedTokens)} tokens`}
            </span>
          </div>

          <div
            className="flex h-1.5 w-full items-stretch gap-px overflow-hidden rounded-full bg-[light-dark(#e8e2d6,#32343b)]"
            role="img"
            aria-label={barAriaLabel}
            onMouseLeave={() => setHoveredKey(null)}
          >
            {categories.map((item) => {
              const widthPct = Math.max(0.4, (item.tokens / barDenominator) * 100);
              const dimmed = hoveredKey !== null && hoveredKey !== item.key;
              return (
                <div
                  key={item.key}
                  className={cn(
                    'h-full min-w-[2px] transition-[opacity,filter] duration-150',
                    CATEGORY_COLORS[item.key],
                    dimmed && 'opacity-35',
                  )}
                  style={{ width: `${widthPct}%` }}
                  title={`${item.label}: ${formatExactNumber(item.tokens)} tokens`}
                  onMouseEnter={() => setHoveredKey(item.key)}
                />
              );
            })}
          </div>

          <div className="flex flex-col gap-[7px] pt-0.5" onMouseLeave={() => setHoveredKey(null)}>
            {categories.map((item) => {
              const pct =
                contextWindow && contextWindow > 0
                  ? (item.tokens / contextWindow) * 100
                  : usedTokens > 0
                    ? (item.tokens / usedTokens) * 100
                    : 0;
              const isHighlighted = hoveredKey === item.key;
              const isDimmed = hoveredKey !== null && hoveredKey !== item.key;
              const rowTitle = item.detail
                ? `${formatExactNumber(item.tokens)} tokens (${item.detail})`
                : `${formatExactNumber(item.tokens)} tokens`;

              return (
                <div
                  key={item.key}
                  className={cn(
                    'grid grid-cols-[12px_minmax(0,1fr)_auto_46px] items-center gap-2 text-[12.5px] leading-[1.3] transition-opacity duration-150',
                    isDimmed && 'opacity-45',
                  )}
                  title={rowTitle}
                  onMouseEnter={() => setHoveredKey(item.key)}
                >
                  <span
                    className={cn('size-2.5 justify-self-center rounded-[3px]', CATEGORY_COLORS[item.key])}
                    aria-hidden="true"
                  />
                  <span
                    className={cn(
                      'inline-flex min-w-0 items-baseline gap-1.5',
                      isHighlighted ? 'text-ink-primary' : 'text-ink-secondary',
                    )}
                  >
                    <span className="truncate">{item.label}</span>
                    {item.detail && (
                      <span className="min-w-0 truncate text-[10.5px] text-ink-muted">
                        {item.detail}
                      </span>
                    )}
                  </span>
                  <span className="text-right font-mono text-[12.5px] tabular-nums text-ink-muted">
                    {formatContextTokens(item.tokens)}
                  </span>
                  <span className="text-right font-mono text-[12.5px] font-semibold tabular-nums text-ink-primary">
                    {formatContextPercent(pct)}
                  </span>
                </div>
              );
            })}

            {contextWindow !== undefined && freeTokens !== undefined && freePercent !== undefined && (
              <div
                className={cn(
                  'grid grid-cols-[12px_minmax(0,1fr)_auto_46px] items-center gap-2 text-[12.5px] leading-[1.3] transition-opacity duration-150',
                  hoveredKey !== null && hoveredKey !== 'free' && 'opacity-45',
                )}
                title={`${formatExactNumber(freeTokens)} tokens 可用`}
                onMouseEnter={() => setHoveredKey('free')}
              >
                <span
                  className="size-2.5 justify-self-center rounded-[3px] border-[1.5px] border-[light-dark(rgba(43,35,25,0.25),rgba(255,255,255,0.22))] bg-transparent"
                  aria-hidden="true"
                />
                <span
                  className={cn(
                    'inline-flex min-w-0 items-baseline gap-1.5',
                    hoveredKey === 'free' ? 'text-ink-primary' : 'text-ink-secondary',
                  )}
                >
                  Free space
                </span>
                <span className="text-right font-mono text-[12.5px] tabular-nums text-ink-muted">
                  {formatContextTokens(freeTokens)}
                </span>
                <span className="text-right font-mono text-[12.5px] font-semibold tabular-nums text-ink-primary">
                  {formatContextPercent(freePercent)}
                </span>
              </div>
            )}
          </div>

          {analysis.cache && (
            <div className="flex flex-col gap-[7px]">
              <Separator className="mb-[3px] bg-[light-dark(rgba(43,35,25,0.1),rgba(255,255,255,0.08))]" />
              <div
                className="grid grid-cols-[12px_minmax(0,1fr)_auto_46px] items-center gap-2 text-[12.5px] leading-[1.3]"
                title={`缓存读取 ${formatExactNumber(analysis.cache.cachedTokens)} tokens`}
              >
                <span className="size-2 justify-self-center rounded-full bg-[#2563eb]" aria-hidden="true" />
                <span className="inline-flex min-w-0 items-baseline gap-1.5 text-ink-secondary">
                  Cached context
                </span>
                <span className="text-right font-mono text-[12.5px] tabular-nums text-ink-muted">
                  {formatContextTokens(analysis.cache.cachedTokens)}
                </span>
                <span className="text-right font-mono text-[12.5px] font-semibold tabular-nums text-ink-primary">
                  {formatContextPercent(analysis.cache.cachedPercent)}
                </span>
              </div>
              <div
                className="grid grid-cols-[12px_minmax(0,1fr)_auto_46px] items-center gap-2 text-[12.5px] leading-[1.3]"
                title={`本步新增输入 ${formatExactNumber(analysis.cache.newInputTokens)} tokens`}
              >
                <span className="size-2 justify-self-center rounded-full bg-[#38bdf8]" aria-hidden="true" />
                <span className="inline-flex min-w-0 items-baseline gap-1.5 text-ink-secondary">
                  New input
                </span>
                <span className="text-right font-mono text-[12.5px] tabular-nums text-ink-muted">
                  {formatContextTokens(analysis.cache.newInputTokens)}
                </span>
                <span className="text-right font-mono text-[12.5px] font-semibold tabular-nums text-ink-primary">
                  {formatContextPercent(analysis.cache.newInputPercent)}
                </span>
              </div>
            </div>
          )}

          {(analysis.note || onOpenSessionStats) && (
            <div className="flex items-center justify-between gap-2 pt-0.5">
              <span className="min-w-0 text-[10.5px] leading-[1.35] text-ink-muted">
                {analysis.note}
                {analysis.updatedAt ? ` (${formatRelativeTime(analysis.updatedAt)})` : ''}
              </span>
              {onOpenSessionStats && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="h-auto shrink-0 rounded-[5px] px-1.5 py-0.5 text-[11px] font-[550] text-brand-ink hover:bg-brand-soft hover:text-brand-ink"
                  onClick={onOpenSessionStats}
                >
                  Token 统计
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
