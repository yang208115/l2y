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
    <div className="filter-bar">
      <div className="filter-bar-top">
        <div className="memory-search-bar flex-1">
          <Search size={14} className="shrink-0 text-[var(--ink-muted)]" />
          <input
            type="search"
            aria-label={searchAriaLabel}
            placeholder={searchPlaceholder}
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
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

      <div className="filter-pills" role="group" aria-label={filterAriaLabel}>
        {pills.map((pill) => (
          <button
            key={pill.value}
            type="button"
            className="filter-pill"
            aria-pressed={activeFilter === pill.value}
            disabled={pill.disabled}
            title={pill.title}
            onClick={() => onFilterChange(pill.value)}
          >
            <span>{pill.label}</span>
            <span className="filter-pill-count">{pill.count}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
