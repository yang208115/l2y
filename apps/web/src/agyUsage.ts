import type { AgyQuotaBucket, AgyQuotaGroup, AgyUsageSnapshot } from '@l2y/shared';

export type AgyQuotaLevel = 'ok' | 'warn' | 'danger';

export function getAgyQuotaLevel(remainingPercent: number): AgyQuotaLevel {
  if (remainingPercent <= 5) return 'danger';
  if (remainingPercent <= 20) return 'warn';
  return 'ok';
}

export function formatAgyBucketLabel(bucket: Pick<AgyQuotaBucket, 'window' | 'name'>): string {
  if (bucket.window === 'weekly') return '周限额';
  if (bucket.window === '5h') return '5 小时限额';
  return bucket.name;
}

export function formatAgyResetCountdown(resetsAt?: number, nowMs = Date.now()): string {
  if (resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt <= 0) return '';
  const diffMs = resetsAt - nowMs;
  if (diffMs <= 0) return '即将重置';
  if (diffMs < 60_000) return '1分钟内重置';

  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) {
    return hours > 0 ? `${days}天 ${hours}小时后重置` : `${days}天后重置`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}小时 ${minutes}分后重置` : `${hours}小时后重置`;
  }
  return `${minutes}分钟后重置`;
}

export function formatAgyResetAbsolute(resetsAt?: number): string {
  if (resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt <= 0) return '';
  return new Date(resetsAt).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function normalizeModelLabel(raw: string): string {
  return raw
    .trim()
    .replace(/\s*\((?:low|medium|high|xhigh|max|extra)\)\s*$/i, '')
    .replace(/\s+(?:low|medium|high|xhigh|max|extra)\s*$/i, '')
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function matchAgyGroupForModel(
  groups: readonly AgyQuotaGroup[],
  modelName?: string,
  modelValue?: string,
): AgyQuotaGroup | undefined {
  if (groups.length === 0) return undefined;
  const candidates = [modelName, modelValue]
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map(normalizeModelLabel);

  if (candidates.length === 0) return undefined;

  for (const group of groups) {
    const normalizedModels = group.models.map(normalizeModelLabel).filter(Boolean);
    for (const candidate of candidates) {
      if (normalizedModels.some((m) => m === candidate)) {
        return group;
      }
    }
  }

  for (const group of groups) {
    const normalizedModels = group.models.map(normalizeModelLabel).filter(Boolean);
    for (const candidate of candidates) {
      if (
        normalizedModels.some(
          (m) => m.length >= 4 && candidate.length >= 4 && (candidate.includes(m) || m.includes(candidate)),
        )
      ) {
        return group;
      }
    }
  }

  const combined = candidates.join(' ');
  if (/gemini|orchestrator/.test(combined)) {
    return groups.find((group) => /gemini/i.test(group.name));
  }
  if (/claude|gpt|opus|sonnet/.test(combined)) {
    return groups.find((group) => /claude|gpt|3p/i.test(group.name));
  }

  return undefined;
}

export interface AgyQuotaSummary {
  activeGroup?: AgyQuotaGroup;
  minRemainingPercent: number;
  level: AgyQuotaLevel;
  tooltip: string;
}

export function summarizeAgyQuota(
  usage: AgyUsageSnapshot | null | undefined,
  modelName?: string,
  modelValue?: string,
): AgyQuotaSummary | null {
  if (!usage?.available || usage.groups.length === 0) return null;

  const activeGroup = matchAgyGroupForModel(usage.groups, modelName, modelValue);
  const targetGroups = activeGroup ? [activeGroup] : usage.groups;
  const targetBuckets = targetGroups.flatMap((group) => group.buckets);
  if (targetBuckets.length === 0) return null;

  const minRemainingPercent = Math.min(...targetBuckets.map((bucket) => bucket.remainingPercent));
  const level = getAgyQuotaLevel(minRemainingPercent);
  const parts = targetBuckets.map(
    (bucket) => `${formatAgyBucketLabel(bucket)}剩余 ${Math.round(bucket.remainingPercent)}%`,
  );
  const prefix = activeGroup ? `${activeGroup.name}：` : 'Antigravity 额度：';

  return {
    activeGroup,
    minRemainingPercent,
    level,
    tooltip: `${prefix}${parts.join(' · ')}`,
  };
}
