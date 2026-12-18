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

  const barAriaLabel = analysis?.hasData
    ? usedPercent !== undefined
      ? `上下文已使用 ${formatContextPercent(usedPercent)}，共 ${formatExactNumber(usedTokens)} / ${formatExactNumber(contextWindow!)} tokens`
      : `上下文已使用 ${formatExactNumber(usedTokens)} tokens`
    : '暂无上下文占用数据';

  return (
    <div className={compact ? 'context-card context-card-compact' : 'context-card'}>
      <div className="context-card-head">
        <div className="context-card-title-group">
          <span className="context-card-title">Context</span>
          {analysis?.model && (
            <span className="context-model-badge" title={analysis.model}>
              {analysis.model}
            </span>
          )}
          {analysis?.isEstimate && analysis.hasData && (
            <span className="context-estimate-badge">估算</span>
          )}
        </div>
        {onRefresh && (
          <button
            type="button"
            className="context-icon-btn"
            title="刷新上下文占用分析"
            aria-label="刷新上下文占用分析"
            disabled={loading}
            onClick={onRefresh}
          >
            <RefreshCw size={12.5} className={loading ? 'animate-spin' : ''} />
          </button>
        )}
      </div>

      {showTabs && allAgents && onSelectAgent && (
        <div className="context-agent-tabs" role="tablist" aria-label="切换智能体上下文">
          {agentTabs.map((kind) => {
            const entry = allAgents[kind];
            const active = kind === selectedAgent;
            return (
              <button
                key={kind}
                type="button"
                role="tab"
                aria-selected={active}
                className="context-agent-tab"
                data-agent={kind}
                data-active={active ? 'true' : undefined}
                onClick={() => onSelectAgent(kind)}
              >
                <span
                  className="context-agent-tab-dot"
                  data-has-data={entry?.hasData ? 'true' : undefined}
                  aria-hidden="true"
                />
                <span>{AGENT_SHORT_LABELS[kind]}</span>
                {entry?.hasData && entry.usedPercent !== undefined && (
                  <span className="context-agent-tab-pct">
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
        <div className="py-4 text-center text-[12px] text-[var(--ink-muted)]">
          正在分析上下文占用...
        </div>
      ) : !analysis || !analysis.hasData ? (
        <div className="context-empty-state">
          <p className="m-0 text-[12px] text-[var(--ink-muted)]">
            {analysis?.note || `当前会话尚未产生 ${AGENT_SHORT_LABELS[selectedAgent]} 上下文占用记录`}
          </p>
        </div>
      ) : (
        <>
          <div className="context-summary-row">
            <span className="context-used-pct">
              {usedPercent !== undefined
                ? `${formatContextPercent(usedPercent)} used`
                : `${formatContextTokens(usedTokens)} used`}
            </span>
            <span
              className="context-used-tokens"
              title={
                contextWindow
                  ? `${formatExactNumber(usedTokens)} / ${formatExactNumber(contextWindow)} tokens`
                  : `${formatExactNumber(usedTokens)} tokens`
              }
            >
              {contextWindow
                ? `${formatContextTokens(usedTokens)} / ${formatContextTokens(contextWindow)}`
                : `${formatContextTokens(usedTokens)} tokens`}
            </span>
          </div>

          <div
            className="context-bar"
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
                  className="context-bar-seg"
                  data-category={item.key}
                  data-dimmed={dimmed ? 'true' : undefined}
                  style={{ width: `${widthPct}%` }}
                  title={`${item.label}: ${formatExactNumber(item.tokens)} tokens`}
                  onMouseEnter={() => setHoveredKey(item.key)}
                />
              );
            })}
          </div>

          <div className="context-rows" onMouseLeave={() => setHoveredKey(null)}>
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
                  className="context-row"
                  data-highlighted={isHighlighted ? 'true' : undefined}
                  data-dimmed={isDimmed ? 'true' : undefined}
                  title={rowTitle}
                  onMouseEnter={() => setHoveredKey(item.key)}
                >
                  <span className="context-swatch" data-category={item.key} aria-hidden="true" />
                  <span className="context-row-label">
                    <span className="truncate">{item.label}</span>
                    {item.detail && <span className="context-row-detail">{item.detail}</span>}
                  </span>
                  <span className="context-row-tokens">{formatContextTokens(item.tokens)}</span>
                  <span className="context-row-pct">{formatContextPercent(pct)}</span>
                </div>
              );
            })}

            {contextWindow !== undefined && freeTokens !== undefined && freePercent !== undefined && (
              <div
                className="context-row"
                data-highlighted={hoveredKey === 'free' ? 'true' : undefined}
                data-dimmed={hoveredKey !== null && hoveredKey !== 'free' ? 'true' : undefined}
                title={`${formatExactNumber(freeTokens)} tokens 可用`}
                onMouseEnter={() => setHoveredKey('free')}
              >
                <span className="context-swatch-free" aria-hidden="true" />
                <span className="context-row-label">Free space</span>
                <span className="context-row-tokens">{formatContextTokens(freeTokens)}</span>
                <span className="context-row-pct">{formatContextPercent(freePercent)}</span>
              </div>
            )}
          </div>

          {analysis.cache && (
            <div className="context-cache">
              <div
                className="context-row"
                title={`缓存读取 ${formatExactNumber(analysis.cache.cachedTokens)} tokens`}
              >
                <span className="context-dot" data-kind="cached" aria-hidden="true" />
                <span className="context-row-label">Cached context</span>
                <span className="context-row-tokens">
                  {formatContextTokens(analysis.cache.cachedTokens)}
                </span>
                <span className="context-row-pct">
                  {formatContextPercent(analysis.cache.cachedPercent)}
                </span>
              </div>
              <div
                className="context-row"
                title={`本步新增输入 ${formatExactNumber(analysis.cache.newInputTokens)} tokens`}
              >
                <span className="context-dot" data-kind="new" aria-hidden="true" />
                <span className="context-row-label">New input</span>
                <span className="context-row-tokens">
                  {formatContextTokens(analysis.cache.newInputTokens)}
                </span>
                <span className="context-row-pct">
                  {formatContextPercent(analysis.cache.newInputPercent)}
                </span>
              </div>
            </div>
          )}

          {(analysis.note || onOpenSessionStats) && (
            <div className="context-card-footer">
              <span className="context-card-note">
                {analysis.note}
                {analysis.updatedAt ? ` (${formatRelativeTime(analysis.updatedAt)})` : ''}
              </span>
              {onOpenSessionStats && (
                <button
                  type="button"
                  className="context-stats-link"
                  onClick={onOpenSessionStats}
                >
                  Token 统计
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
