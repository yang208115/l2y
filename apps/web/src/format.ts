/**
 * Formats an epoch millisecond timestamp as a compact relative time label.
 */
export function formatRelativeTime(ts: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}天前`;
  return new Date(ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

/**
 * Formats an epoch millisecond timestamp as a short 24h clock time.
 */
export function formatClockTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

/**
 * Formats byte sizes in human-readable units.
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Formats token counts in compact readable units (e.g., 12.4K, 1.25M).
 */
export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count < 1000) return String(Math.round(count));
  if (count < 1_000_000) {
    const k = count / 1000;
    return `${k >= 100 ? k.toFixed(0) : k.toFixed(1).replace(/\.0$/, '')}K`;
  }
  const m = count / 1_000_000;
  return `${m >= 100 ? m.toFixed(0) : m.toFixed(2).replace(/\.?0+$/, '')}M`;
}

/**
 * Formats token counts for the context breakdown panel (e.g., 240, 12.6k, 47.0k, 1.05M).
 */
export function formatContextTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  const safe = Math.round(count);
  if (safe < 1000) return String(safe);
  if (safe < 1_000_000) {
    return `${(safe / 1000).toFixed(1)}k`;
  }
  return `${(safe / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
}

/**
 * Formats a context percentage with one decimal place (e.g., 9.2%, 0.0%).
 */
export function formatContextPercent(pct: number): string {
  if (!Number.isFinite(pct) || pct <= 0) return '0.0%';
  return `${Math.min(100, Math.max(0, pct)).toFixed(1)}%`;
}

/**
 * Formats an integer with thousand separators for exact token inspection.
 */
export function formatExactNumber(count: number): string {
  if (!Number.isFinite(count)) return '0';
  return Math.round(count).toLocaleString('en-US');
}

/**
 * Formats a decode speed in tokens per second (e.g., 150.6 tok/s, ~142.3 tok/s).
 */
export function formatSpeedTokPerSec(
  speed?: number,
  options?: { approximate?: boolean; empty?: string },
): string {
  if (speed === undefined || !Number.isFinite(speed) || speed <= 0) {
    return options?.empty ?? '—';
  }
  const prefix = options?.approximate ? '~' : '';
  return `${prefix}${speed.toFixed(1)} tok/s`;
}

/**
 * Formats a millisecond duration compactly (e.g., 0s, 5s, 1m 15s, 1h 5m).
 */
export function formatDurationCompact(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  const rounded = Math.round(ms);
  if (rounded === 0) return '0s';
  if (rounded < 100) return '<0.1s';
  if (rounded < 1000) return `${(rounded / 1000).toFixed(1)}s`;
  const totalSec = Math.round(rounded / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) {
    return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  }
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

/**
 * Formats a latency measurement (e.g. TTFT) matching `agy-powertools`:
 * `< 1000ms` -> `XXXms`, `< 10s` -> `X.Xs` (stripping `.0`), `>= 10s` -> compact duration.
 */
export function formatLatencyMs(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  const num = Math.max(0, ms);
  if (num < 1000) return `${Math.round(num)}ms`;
  if (num < 10_000) {
    return `${(num / 1000).toFixed(1).replace(/\.0$/, '')}s`;
  }
  return formatDurationCompact(num);
}

/**
 * Formats an equivalent API USD cost (e.g., $0.36, <$0.01, or — when unknown).
 */
export function formatUsdCost(usd?: number): string {
  if (usd === undefined || !Number.isFinite(usd) || usd < 0) return '—';
  if (usd === 0) return '$0.00';
  if (usd < 0.005) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}

/**
 * Formats a percentage with one decimal place or — when unavailable.
 */
export function formatPercentOneDecimal(pct?: number): string {
  if (pct === undefined || !Number.isFinite(pct) || pct < 0) return '—';
  return `${Math.min(100, Math.max(0, pct)).toFixed(1)}%`;
}

/**
 * Extracts the leaf folder name from a POSIX or Windows workspace path.
 */
export function folderName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '');
  if (!trimmed) return path;
  return trimmed.split(/[\\/]/).pop() || trimmed;
}

/**
 * Generates compact, disambiguated display labels for workspace paths.
 * Uses the leaf folder name when unique, adding parent segments on collisions.
 */
export function workspaceDisplayLabels(paths: string[]): Map<string, string> {
  const labels = new Map<string, string>();
  const uniquePaths = Array.from(new Set(paths.filter(Boolean)));
  const split = new Map<string, { parts: string[]; sep: string }>();

  for (const p of uniquePaths) {
    const trimmed = p.replace(/[\\/]+$/, '') || p;
    const sep = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/';
    const parts = trimmed.split(/[\\/]+/).filter(Boolean);
    split.set(p, { parts: parts.length ? parts : [trimmed], sep });
  }

  let unresolved = uniquePaths;
  let depth = 1;

  while (unresolved.length > 0) {
    const buckets = new Map<string, string[]>();
    for (const p of unresolved) {
      const info = split.get(p)!;
      const tail = info.parts.slice(-depth).join(info.sep);
      const list = buckets.get(tail) ?? [];
      list.push(p);
      buckets.set(tail, list);
    }

    const nextUnresolved: string[] = [];
    for (const [label, group] of buckets) {
      if (group.length === 1) {
        labels.set(group[0], label);
      } else {
        let progressed = false;
        for (const p of group) {
          if (split.get(p)!.parts.length > depth) {
            progressed = true;
          }
        }
        if (!progressed) {
          for (const p of group) labels.set(p, p);
        } else {
          nextUnresolved.push(...group);
        }
      }
    }

    unresolved = nextUnresolved;
    depth += 1;
  }

  return labels;
}
