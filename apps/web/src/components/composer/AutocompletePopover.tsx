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
    <div
      className="absolute bottom-[calc(100%+6px)] left-2.5 right-2.5 z-30 flex flex-col overflow-hidden rounded-[12px] border border-border bg-surface shadow-l2y-composer"
      aria-label="快捷指令补全"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-2.5 py-1.5 text-[11.5px]">
        <span className="truncate font-medium text-ink-secondary">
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
            <span className="font-mono text-[11px] text-ink-muted">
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
          className="flex max-h-[260px] flex-col gap-[1px] overflow-y-auto overscroll-contain p-1 max-[600px]:max-h-[min(220px,42dvh)]"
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
                className="flex w-full items-center justify-start gap-3 rounded-[7px] px-2 py-[5px] text-left text-[12.5px] text-ink-primary hover:bg-subtle data-[active=true]:bg-subtle max-[600px]:flex-col max-[600px]:items-start max-[600px]:gap-0.5 max-[600px]:py-2"
                data-active={active ? 'true' : undefined}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onSelect(item.value)}
              >
                <span className="flex min-w-[168px] max-w-[48%] shrink-0 items-center gap-1.5 max-[600px]:w-full max-[600px]:max-w-full max-[600px]:min-w-0">
                  <span
                    className="w-2.5 shrink-0 text-center font-mono font-bold text-brand-ink"
                    aria-hidden="true"
                  >
                    {active ? '>' : ''}
                  </span>
                  <code className="truncate font-semibold text-brand-ink">
                    {item.title}
                  </code>
                  {item.hint && (
                    <span className="truncate font-mono text-[11px] text-ink-muted opacity-75">
                      {item.hint}
                    </span>
                  )}
                  {item.category && item.category !== 'skill' && (
                    <span
                      className="shrink-0 rounded-full border border-border bg-canvas px-[5px] py-[1px] text-[10px] leading-[1.35] text-ink-muted data-[category=builtin]:border-[color-mix(in_srgb,var(--accent)_30%,var(--border-subtle))] data-[category=builtin]:text-brand-ink data-[category=prompt]:text-codex"
                      data-category={item.category}
                    >
                      {categoryBadgeLabel(item.category, item.source)}
                    </span>
                  )}
                  {item.category === 'skill' && item.source?.startsWith('plugin') && (
                    <span
                      className="shrink-0 rounded-full border border-border bg-canvas px-[5px] py-[1px] text-[10px] leading-[1.35] text-ink-muted"
                      data-category="skill"
                    >
                      插件
                    </span>
                  )}
                </span>
                <span
                  className="min-w-0 flex-1 truncate text-[12px] text-ink-muted max-[600px]:w-full max-[600px]:pl-4"
                  title={item.subtitle}
                >
                  {item.subtitle || ''}
                </span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="px-3.5 py-3 text-center">
          {acCommandLoading ? (
            <span className="text-[12px] text-ink-muted">
              正在读取 @{acContext?.kind === 'command' ? acContext.agent : ''} 可用指令与技能...
            </span>
          ) : acCommandError ? (
            <span className="text-[12px] text-danger">{acCommandError}</span>
          ) : (
            <span className="text-[12px] text-ink-muted">暂无匹配的指令</span>
          )}
        </div>
      )}

      <div className="flex items-center justify-between gap-3 border-t border-border bg-[color-mix(in_srgb,var(--bg-canvas)_65%,var(--bg-surface))] px-2.5 py-[5px]">
        <span className="font-mono text-[11px] text-ink-muted">
          {acBelowCount > 0 ? `↓ 还有 ${acBelowCount} 项` : `共 ${acItems.length} 项`}
        </span>
        <span className="text-[11px] text-ink-muted max-[560px]:hidden">
          ↑↓ 选择 · Tab / Enter 补全 · Esc 关闭
        </span>
      </div>
    </div>
  );
}
