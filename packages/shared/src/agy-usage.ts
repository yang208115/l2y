import type { AgyQuotaBucket, AgyQuotaGroup, AgyUsageSnapshot } from './types.js';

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

export interface Agy5hQuotaEvaluation {
  breached: boolean;
  thresholdPercent: number;
  matchedGroup?: AgyQuotaGroup;
  bucket?: AgyQuotaBucket;
  remainingPercent?: number;
  resetsAt?: number;
}

export function evaluateAgy5hQuotaBreach(
  usage: AgyUsageSnapshot | null | undefined,
  options: {
    thresholdPercent: number;
    modelName?: string;
    modelValue?: string;
  },
): Agy5hQuotaEvaluation {
  if (!usage?.available || usage.groups.length === 0) {
    return { breached: false, thresholdPercent: options.thresholdPercent };
  }

  const matchedGroup = matchAgyGroupForModel(usage.groups, options.modelName, options.modelValue);
  const candidateGroups = matchedGroup ? [matchedGroup] : usage.groups;
  const fiveHourEntries: Array<{ group: AgyQuotaGroup; bucket: AgyQuotaBucket }> = [];

  for (const group of candidateGroups) {
    for (const bucket of group.buckets) {
      if (bucket.window === '5h' && Number.isFinite(bucket.remainingPercent)) {
        fiveHourEntries.push({ group, bucket });
      }
    }
  }

  if (fiveHourEntries.length === 0) {
    return {
      breached: false,
      thresholdPercent: options.thresholdPercent,
      ...(matchedGroup ? { matchedGroup } : {}),
    };
  }

  let lowest = fiveHourEntries[0];
  for (let i = 1; i < fiveHourEntries.length; i++) {
    if (fiveHourEntries[i].bucket.remainingPercent < lowest.bucket.remainingPercent) {
      lowest = fiveHourEntries[i];
    }
  }

  return {
    breached: lowest.bucket.remainingPercent < options.thresholdPercent,
    thresholdPercent: options.thresholdPercent,
    matchedGroup: lowest.group,
    bucket: lowest.bucket,
    remainingPercent: lowest.bucket.remainingPercent,
    resetsAt: lowest.bucket.resetsAt,
  };
}
