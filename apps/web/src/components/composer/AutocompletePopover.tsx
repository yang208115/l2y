import type { MutableRefObject, RefObject } from 'react';
import { RefreshCw } from 'lucide-react';
import type { ComposerAutocompleteContext } from '../../slashCommands.js';
import { categoryBadgeLabel, type AutocompleteItem } from './helpers.js';

interface AutocompletePopoverProps {
  acContext: ComposerAutocompleteContext | null;
  acItems: AutocompleteItem[];
  acTotalCount: number;
  safeAcIndex: number;
  acBelowCount: number;
  acCommandLoading: boolean;
  acCommandError?: string;
  agyLoading?: boolean;
  codexLoading?: boolean;
  onLoadAgyModels?: (refresh?: boolean) => Promise<void>;
  onLoadCodexCapabilities?: (refresh?: boolean) => Promise<void>;
  acListRef: RefObject<HTMLDivElement | null>;
  acActiveRef: MutableRefObject<HTMLButtonElement | null>;
  onScrollList: () => void;
  onSelect: (value: string) => void;
}

export function AutocompletePopover({
  acContext,
  acItems,
  acTotalCount,
  safeAcIndex,
  acBelowCount,
  acCommandLoading,
  acCommandError,
  agyLoading,
  codexLoading,
  onLoadAgyModels,
  onLoadCodexCapabilities,
  acListRef,
  acActiveRef,
  onScrollList,
  onSelect,
}: AutocompletePopoverProps) {
  return (
    <div className="composer-autocomplete" aria-label="快捷指令补全">
      <div className="composer-autocomplete-header">
        <span className="truncate font-medium text-[var(--ink-secondary)]">
          {acContext?.kind === 'agent'
            ? '提及智能体'
            : acContext?.agent === 'personal'
              ? '@personal 技能'
              : acContext?.trigger === '$'
                ? '@codex 技能 ($)'
                : `@${acContext?.agent} ${acContext?.query ? '斜杠命令与技能' : '斜杠命令'}`}
        </span>
        <div className="flex items-center gap-2">
          {acTotalCount > 0 && (
            <span className="font-mono text-[11px] text-[var(--ink-muted)]">
              {acItems.length === acTotalCount ? `${acTotalCount} 项` : `${acItems.length} / ${acTotalCount}`}
            </span>
          )}
          {acContext?.kind === 'command' && acContext.agent === 'agy' && onLoadAgyModels && (
            <button
              type="button"
              className="icon-btn !h-5 !w-5"
              title="刷新 @agy 命令列表"
              aria-label="刷新 @agy 命令列表"
              disabled={Boolean(agyLoading)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void onLoadAgyModels(true)}
            >
              <RefreshCw size={11} className={agyLoading ? 'animate-spin' : ''} />
            </button>
          )}
          {acContext?.kind === 'command' && acContext.agent === 'codex' && onLoadCodexCapabilities && (
            <button
              type="button"
              className="icon-btn !h-5 !w-5"
              title="刷新 @codex 命令与技能列表"
              aria-label="刷新 @codex 命令与技能列表"
              disabled={Boolean(codexLoading)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void onLoadCodexCapabilities(true)}
            >
              <RefreshCw size={11} className={codexLoading ? 'animate-spin' : ''} />
            </button>
          )}
        </div>
      </div>

      {acItems.length > 0 ? (
        <div
          ref={acListRef}
          className="composer-autocomplete-list"
          role="listbox"
          aria-label="可用命令列表"
          onScroll={onScrollList}
        >
          {acItems.map((item, idx) => {
            const active = idx === safeAcIndex;
            return (
              <button
                key={item.key}
                ref={active ? (el) => { acActiveRef.current = el; } : undefined}
                type="button"
                role="option"
                aria-selected={active}
                className="composer-autocomplete-item"
                data-active={active ? 'true' : undefined}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onSelect(item.value);
                }}
              >
                <span className="composer-autocomplete-cmd-col">
                  <span className="composer-autocomplete-caret" aria-hidden="true">
                    {active ? '>' : ''}
                  </span>
                  <code className="truncate font-semibold text-[var(--accent-ink)]">
                    {item.title}
                  </code>
                  {item.hint && (
                    <span className="truncate font-mono text-[11px] text-[var(--ink-muted)] opacity-75">
                      {item.hint}
                    </span>
                  )}
                  {item.category && item.category !== 'skill' && (
                    <span className="composer-autocomplete-badge" data-category={item.category}>
                      {categoryBadgeLabel(item.category, item.source)}
                    </span>
                  )}
                  {item.category === 'skill' && item.source?.startsWith('plugin') && (
                    <span className="composer-autocomplete-badge" data-category="skill">
                      插件
                    </span>
                  )}
                </span>
                <span
                  className="min-w-0 flex-1 truncate text-[12px] text-[var(--ink-muted)]"
                  title={item.subtitle}
                >
                  {item.subtitle || ''}
                </span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="composer-autocomplete-empty">
          {acCommandLoading ? (
            <span className="text-[12px] text-[var(--ink-muted)]">
              正在读取 @{acContext?.kind === 'command' ? acContext.agent : ''} 可用指令与技能...
            </span>
          ) : acCommandError ? (
            <span className="text-[12px] text-[var(--danger)]">{acCommandError}</span>
          ) : (
            <span className="text-[12px] text-[var(--ink-muted)]">暂无匹配的指令</span>
          )}
        </div>
      )}

      <div className="composer-autocomplete-footer">
        <span className="font-mono text-[11px] text-[var(--ink-muted)]">
          {acBelowCount > 0 ? `↓ 还有 ${acBelowCount} 项` : `共 ${acItems.length} 项`}
        </span>
        <span className="text-[11px] text-[var(--ink-muted)]">
          ↑↓ 选择 · Tab / Enter 补全 · Esc 关闭
        </span>
      </div>
    </div>
  );
}
