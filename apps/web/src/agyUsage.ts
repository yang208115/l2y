import {
  formatAgyResetCountdown,
  matchAgyGroupForModel,
  type AgyQuotaBucket,
  type AgyQuotaGroup,
  type AgyUsageSnapshot,
} from '@l2y/shared';

export { formatAgyResetCountdown, matchAgyGroupForModel };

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
