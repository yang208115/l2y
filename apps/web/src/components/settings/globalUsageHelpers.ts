import type { DailyTokenStatsPoint } from '@l2y/shared';

export type UsageTimeRange = 'today' | '7d' | '30d' | 'all';
export type UsageBreakdownTab = 'agents' | 'models' | 'workspaces' | 'rooms';

export const INDEPENDENT_SENTINEL = '__independent__';
export const MAX_TIMELINE_BARS = 30;

export const TIME_RANGE_OPTIONS: ReadonlyArray<{ id: UsageTimeRange; label: string }> = [
  { id: 'today', label: '今日' },
  { id: '7d', label: '近 7 天' },
  { id: '30d', label: '近 30 天' },
  { id: 'all', label: '全部时间' },
];

export function resolveTimeRangeSinceMs(
  range: UsageTimeRange,
  now = new Date(),
): number | undefined {
  if (range === 'all') return undefined;
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  if (range === 'today') return startOfToday.getTime();
  const daysBack = range === '7d' ? 6 : 29;
  const target = new Date(startOfToday);
  target.setDate(target.getDate() - daysBack);
  return target.getTime();
}

export function formatLocalDateString(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatShortDateLabel(dateStr: string): string {
  const parts = dateStr.split('-');
  if (parts.length !== 3) return dateStr;
  return `${Number(parts[1])}/${Number(parts[2])}`;
}

/**
 * Computes a human-friendly Y-axis ceiling (1 / 2 / 2.5 / 4 / 5 / 8 / 10 * 10^n)
 * so chart gridlines land on clean round numbers (e.g. 83.2M -> 100M, mid -> 50M).
 */
export function computeNiceAxisMax(maxValue: number): number {
  if (!Number.isFinite(maxValue) || maxValue <= 0) return 0;
  if (maxValue <= 10) return 10;
  const exponent = Math.floor(Math.log10(maxValue));
  const magnitude = 10 ** exponent;
  const fraction = maxValue / magnitude;
  const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  const niceFraction = steps.find((s) => s >= fraction) ?? 10;
  return Math.round(niceFraction * magnitude);
}

function makeEmptyDay(date: string): DailyTokenStatsPoint {
  return {
    date,
    taskCount: 0,
    stepCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    byAgentTokens: { personal: 0, codex: 0, agy: 0 },
  };
}

/**
 * Builds a continuous local-calendar daily timeline for the active range so zero-usage
 * days preserve true temporal spacing rather than collapsing gaps.
 */
export function buildTimelineDays(
  daily: readonly DailyTokenStatsPoint[],
  range: UsageTimeRange,
  now = new Date(),
): DailyTokenStatsPoint[] {
  const byDate = new Map(daily.map((d) => [d.date, d]));
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);

  if (range === 'today') {
    const key = formatLocalDateString(today);
    return [byDate.get(key) ?? makeEmptyDay(key)];
  }

  if (range === '7d' || range === '30d') {
    const count = range === '7d' ? 7 : 30;
    const out: DailyTokenStatsPoint[] = [];
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      const key = formatLocalDateString(d);
      out.push(byDate.get(key) ?? makeEmptyDay(key));
    }
    return out;
  }

  if (daily.length === 0) return [];
  const sorted = [...daily].sort((a, b) => a.date.localeCompare(b.date));
  const earliestParts = sorted[0].date.split('-').map(Number);
  const latestParts = sorted[sorted.length - 1].date.split('-').map(Number);
  const startDate = new Date(earliestParts[0], earliestParts[1] - 1, earliestParts[2], 0, 0, 0, 0);
  const endDate = new Date(
    Math.max(
      today.getTime(),
      new Date(latestParts[0], latestParts[1] - 1, latestParts[2]).getTime(),
    ),
  );
  endDate.setHours(0, 0, 0, 0);

  const spanDays = Math.round((endDate.getTime() - startDate.getTime()) / 86_400_000) + 1;
  if (spanDays <= MAX_TIMELINE_BARS) {
    const out: DailyTokenStatsPoint[] = [];
    for (let i = 0; i < spanDays; i++) {
      const d = new Date(startDate);
      d.setDate(d.getDate() + i);
      const key = formatLocalDateString(d);
      out.push(byDate.get(key) ?? makeEmptyDay(key));
    }
    return out;
  }

  const out: DailyTokenStatsPoint[] = [];
  for (let i = MAX_TIMELINE_BARS - 1; i >= 0; i--) {
    const d = new Date(endDate);
    d.setDate(d.getDate() - i);
    const key = formatLocalDateString(d);
    out.push(byDate.get(key) ?? makeEmptyDay(key));
  }
  return out;
}
