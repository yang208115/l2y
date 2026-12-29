import {
  evaluateAgy5hQuotaBreach,
  formatAgyResetCountdown,
  type Agy5hQuotaEvaluation,
  type AgyUsageSnapshot,
} from '@l2y/shared';
import type { AgyUsageService } from '../adapters/agy-usage.js';
import type { SettingsRepo } from '../db/repos.js';
import {
  resolveAgyQuotaCircuitBreakerEnabled,
  resolveAgyQuotaCircuitBreakerMin5hPercent,
} from './provider-settings.js';

export type AgyQuotaTripPhase = 'preflight' | 'mid_task';

export interface AgyQuotaTripInfo {
  phase: AgyQuotaTripPhase;
  reason: string;
  message: string;
  groupName?: string;
  remainingPercent: number;
  thresholdPercent: number;
  resetsAt?: number;
  snapshot: AgyUsageSnapshot;
}

export interface AgyQuotaGuardOptions {
  usageService: AgyUsageService;
  settings?: SettingsRepo;
  now?: () => number;
  pollMs?: (remaining5hPercent: number | undefined, thresholdPercent: number) => number;
}

export function defaultAgyQuotaPollMs(
  remaining5hPercent: number | undefined,
  thresholdPercent: number,
): number {
  if (remaining5hPercent !== undefined && remaining5hPercent <= thresholdPercent + 5) {
    return 15_000;
  }
  if (remaining5hPercent !== undefined && remaining5hPercent <= Math.max(20, thresholdPercent + 15)) {
    return 30_000;
  }
  return 60_000;
}

function formatQuotaPercent(value: number): string {
  return String(Number(value.toFixed(1)));
}

function formatAgyQuotaTripInfo(
  evaluation: Agy5hQuotaEvaluation,
  nowMs: number,
  phase: AgyQuotaTripPhase,
  snapshot: AgyUsageSnapshot,
): AgyQuotaTripInfo {
  const remainingPercent = evaluation.remainingPercent ?? 0;
  const pctLabel = formatQuotaPercent(remainingPercent);
  const groupLabel = evaluation.matchedGroup?.name || 'Antigravity';
  const countdown = formatAgyResetCountdown(evaluation.resetsAt, nowMs);
  const resetSuffix = countdown
    ? (countdown === '即将重置' ? `（${countdown}）` : `（预计${countdown}）`)
    : '';
  const actionText = phase === 'preflight' ? '已自动拦截当前任务' : '已自动掐断当前任务';

  return {
    phase,
    reason: `Antigravity 5h quota circuit breaker triggered (${groupLabel}: ${pctLabel}% < ${evaluation.thresholdPercent}%)`,
    message: `已触发 Antigravity 5 小时额度熔断，${actionText}：${groupLabel} 5 小时剩余额度 ${pctLabel}%（低于阈值 ${evaluation.thresholdPercent}%）${resetSuffix}。`,
    ...(evaluation.matchedGroup?.name ? { groupName: evaluation.matchedGroup.name } : {}),
    remainingPercent,
    thresholdPercent: evaluation.thresholdPercent,
    ...(evaluation.resetsAt !== undefined ? { resetsAt: evaluation.resetsAt } : {}),
    snapshot,
  };
}

export class AgyQuotaGuard {
  private readonly usageService: AgyUsageService;
  private readonly settings?: SettingsRepo;
  private readonly now: () => number;
  private readonly pollMs: (remaining5hPercent: number | undefined, thresholdPercent: number) => number;

  constructor(options: AgyQuotaGuardOptions) {
    this.usageService = options.usageService;
    this.settings = options.settings;
    this.now = options.now ?? (() => Date.now());
    this.pollMs = options.pollMs ?? defaultAgyQuotaPollMs;
  }

  isEnabled(): boolean {
    return resolveAgyQuotaCircuitBreakerEnabled(this.settings);
  }

  getThresholdPercent(): number {
    return resolveAgyQuotaCircuitBreakerMin5hPercent(this.settings);
  }

  async checkPreflight(params: {
    modelName?: string;
    modelValue?: string;
    signal?: AbortSignal;
  }): Promise<AgyQuotaTripInfo | null> {
    if (!this.isEnabled() || params.signal?.aborted) return null;

    const cached = this.usageService.peekCache();
    if (!cached) return null;

    const thresholdPercent = this.getThresholdPercent();
    const evalCached = evaluateAgy5hQuotaBreach(cached.snapshot, {
      thresholdPercent,
      modelName: params.modelName,
      modelValue: params.modelValue,
    });
    if (!evalCached.breached) return null;

    const resetPassed = evalCached.resetsAt !== undefined && this.now() >= evalCached.resetsAt;
    if (cached.fresh && !resetPassed) {
      return formatAgyQuotaTripInfo(evalCached, this.now(), 'preflight', cached.snapshot);
    }

    const freshSnapshot = await this.usageService.read({ refresh: true });
    if (params.signal?.aborted || !this.isEnabled()) return null;

    const latestThreshold = this.getThresholdPercent();
    const evalFresh = evaluateAgy5hQuotaBreach(freshSnapshot, {
      thresholdPercent: latestThreshold,
      modelName: params.modelName,
      modelValue: params.modelValue,
    });
    if (!evalFresh.breached) return null;

    return formatAgyQuotaTripInfo(evalFresh, this.now(), 'preflight', freshSnapshot);
  }

  startTaskMonitor(params: {
    getModel: () => { modelName?: string; modelValue?: string };
    signal: AbortSignal;
    onTripped: (trip: AgyQuotaTripInfo) => void;
  }): () => void {
    let stopped = false;
    let tripped = false;
    let timer: NodeJS.Timeout | undefined;
    let hasCompletedCheck = false;
    let lastIntervalMs: number | undefined;

    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimer();
      params.signal.removeEventListener('abort', stop);
    };

    const schedule = (delayMs: number) => {
      if (stopped || tripped || params.signal.aborted) return;
      clearTimer();
      timer = setTimeout(() => {
        timer = undefined;
        void runCheck();
      }, Math.max(0, delayMs));
      timer.unref?.();
    };

    const runCheck = async (): Promise<void> => {
      if (stopped || tripped || params.signal.aborted) return;

      if (!this.isEnabled()) {
        schedule(this.pollMs(undefined, this.getThresholdPercent()));
        return;
      }

      const readOptions =
        hasCompletedCheck && lastIntervalMs !== undefined
          ? { refresh: false, maxAgeMs: Math.max(1, Math.floor(lastIntervalMs * 0.8)) }
          : { refresh: false };

      let snapshot: AgyUsageSnapshot;
      try {
        snapshot = await this.usageService.read(readOptions);
      } catch {
        if (stopped || tripped || params.signal.aborted) return;
        const fallbackInterval = this.pollMs(undefined, this.getThresholdPercent());
        lastIntervalMs = fallbackInterval;
        schedule(fallbackInterval);
        return;
      }
      hasCompletedCheck = true;

      if (stopped || tripped || params.signal.aborted) return;
      if (!this.isEnabled()) {
        schedule(this.pollMs(undefined, this.getThresholdPercent()));
        return;
      }

      const latestThreshold = this.getThresholdPercent();
      const { modelName, modelValue } = params.getModel();
      const evaluation = evaluateAgy5hQuotaBreach(snapshot, {
        thresholdPercent: latestThreshold,
        modelName,
        modelValue,
      });

      if (evaluation.breached) {
        tripped = true;
        stop();
        params.onTripped(formatAgyQuotaTripInfo(evaluation, this.now(), 'mid_task', snapshot));
        return;
      }

      const nextInterval = this.pollMs(evaluation.remainingPercent, latestThreshold);
      lastIntervalMs = nextInterval;

      let nextDelay = nextInterval;
      if (snapshot.available) {
        const age = Math.max(0, this.now() - snapshot.fetchedAt);
        nextDelay = age < nextInterval ? Math.max(1, nextInterval - age) : nextInterval;
      }
      schedule(nextDelay);
    };

    params.signal.addEventListener('abort', stop, { once: true });

    let initialDelay = 0;
    if (!this.isEnabled()) {
      initialDelay = this.pollMs(undefined, this.getThresholdPercent());
    } else {
      const cached = this.usageService.peekCache();
      if (cached && cached.fresh) {
        const thresholdPercent = this.getThresholdPercent();
        const { modelName, modelValue } = params.getModel();
        const evalCached = evaluateAgy5hQuotaBreach(cached.snapshot, {
          thresholdPercent,
          modelName,
          modelValue,
        });
        if (!evalCached.breached) {
          const interval = this.pollMs(evalCached.remainingPercent, thresholdPercent);
          lastIntervalMs = interval;
          initialDelay = Math.max(0, interval - Math.max(0, this.now() - cached.snapshot.fetchedAt));
        }
      }
    }

    schedule(initialDelay);
    return stop;
  }
}
