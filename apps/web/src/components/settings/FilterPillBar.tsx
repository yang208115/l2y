import type { ReactNode } from 'react';
import { Search, X } from 'lucide-react';

export interface FilterPillOption<T extends string> {
  value: T;
  label: string;
  count: number;
  disabled?: boolean;
  title?: string;
}

interface FilterPillBarProps<T extends string> {
  query: string;
  onQueryChange: (value: string) => void;
  searchPlaceholder: string;
  searchAriaLabel: string;
  clearAriaLabel: string;
  filterAriaLabel: string;
  pills: ReadonlyArray<FilterPillOption<T>>;
  activeFilter: T;
  onFilterChange: (value: T) => void;
  actions?: ReactNode;
}

/**
 * Shared toolbar for list-based settings panels: search box, filter pills with counts, and actions.
 */
export function FilterPillBar<T extends string>({
  query,
  onQueryChange,
  searchPlaceholder,
  searchAriaLabel,
  clearAriaLabel,
  filterAriaLabel,
  pills,
  activeFilter,
  onFilterChange,
  actions,
}: FilterPillBarProps<T>) {
  return (
    <div className="flex flex-col gap-[9px]">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex h-[34px] flex-1 items-center gap-2 rounded-[9px] border border-border-strong bg-canvas px-2.5">
          <Search size={14} className="shrink-0 text-ink-muted" />
          <input
            type="search"
            aria-label={searchAriaLabel}
            placeholder={searchPlaceholder}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            className="!m-0 min-w-0 flex-1 !border-0 !bg-transparent !p-0 text-[13px] text-ink-primary focus:outline-none [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-cancel-button]:appearance-none"
          />
          {query && (
            <button
              type="button"
              className="icon-btn !h-6 !w-6"
              aria-label={clearAriaLabel}
              onClick={() => onQueryChange('')}
            >
              <X size={13} />
            </button>
          )}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-1.5">{actions}</div>}
      </div>

      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={filterAriaLabel}>
        {pills.map((pill) => (
          <button
            key={pill.value}
            type="button"
            className="h-7 gap-1.5 rounded-full border border-border bg-canvas px-2.5 text-[12px] font-[550] text-ink-secondary hover:enabled:border-border-strong hover:enabled:text-ink-primary aria-pressed:border-[color-mix(in_srgb,var(--accent)_45%,transparent)] aria-pressed:bg-brand-soft aria-pressed:text-brand-ink"
            aria-pressed={activeFilter === pill.value}
            disabled={pill.disabled}
            title={pill.title}
            onClick={() => onFilterChange(pill.value)}
          >
            <span>{pill.label}</span>
            <span className="text-[11px] tabular-nums opacity-78">{pill.count}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
