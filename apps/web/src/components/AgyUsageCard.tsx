import { useEffect, useState } from 'react';
import type { AgyTierInfo, AgyUsageSnapshot } from '@l2y/shared';
import { ArrowLeft, Info, RefreshCw } from 'lucide-react';
import {
  formatAgyBucketLabel,
  formatAgyResetAbsolute,
  formatAgyResetCountdown,
  getAgyQuotaLevel,
  matchAgyGroupForModel,
} from '../agyUsage.js';
import { formatClockTime } from '../format.js';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

interface AgyUsageCardProps {
  usage?: AgyUsageSnapshot | null;
  tier?: AgyTierInfo;
  loading?: boolean;
  error?: string;
  activeModelName?: string;
  activeModelValue?: string;
  variant?: 'popover' | 'embedded';
  onRefresh: () => void | Promise<void>;
  onBack?: () => void;
}

const RING_RADIUS = 7.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function AgyUsageCard({
  usage,
  tier,
  loading = false,
  error,
  activeModelName,
  activeModelValue,
  variant = 'popover',
  onRefresh,
  onBack,
}: AgyUsageCardProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const groups = usage?.groups ?? [];
  const hasGroups = groups.length > 0;
  const activeGroup = matchAgyGroupForModel(groups, activeModelName, activeModelValue);
  const displayError = error || (usage && !usage.available ? usage.error : '') || '';
  const updatedLabel = usage?.fetchedAt ? formatClockTime(usage.fetchedAt) : '';

  return (
    <div
      className={cn(
        'flex w-full flex-col',
        variant === 'embedded' && 'overflow-hidden rounded-[10px] border border-border bg-subtle',
      )}
      aria-label="Antigravity 额度预览"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border py-2 pr-2.5 pl-3">
        <div className="flex min-w-0 items-center gap-1.5">
          {onBack && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="rounded-[6px] text-ink-secondary hover:bg-hover hover:text-ink-primary"
              title="返回模型列表"
              aria-label="返回模型列表"
              onClick={onBack}
            >
              <ArrowLeft />
            </Button>
          )}
          <span className="truncate text-[12.5px] font-semibold text-ink-primary">
            Antigravity 额度
          </span>
          {tier && (
            <Badge
              variant="secondary"
              className="h-auto shrink-0 rounded-full bg-agy-soft px-1.5 py-px text-[10px] leading-[1.4] font-semibold text-agy"
              title={tier.id}
            >
              {tier.name}
            </Badge>
          )}
          {usage?.description && (
            <span
              className="inline-flex shrink-0 items-center text-ink-muted"
              title={usage.description}
              aria-label={usage.description}
            >
              <Info size={12} />
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {updatedLabel && (
            <span
              className="text-[11px] font-normal tabular-nums text-ink-muted"
              title={`上次更新：${new Date(usage!.fetchedAt).toLocaleString('zh-CN')}`}
            >
              {updatedLabel}
            </span>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="rounded-[6px] text-ink-secondary hover:bg-hover hover:text-ink-primary"
            title="刷新 Antigravity 额度"
            aria-label="刷新 Antigravity 额度"
            disabled={loading}
            onClick={() => void onRefresh()}
          >
            <RefreshCw className={loading ? 'animate-spin' : undefined} />
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-2.5 px-3 pt-2.5 pb-3">
        {displayError && (
          <div
            role="alert"
            className="flex items-start justify-between gap-2 rounded-[8px] border border-[color-mix(in_srgb,var(--danger)_30%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-[9px] py-[7px] text-[11.5px] leading-[1.45] text-danger"
          >
            <span className="min-w-0 flex-1 break-words">{displayError}</span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-[22px] shrink-0 rounded-[6px] border-border bg-surface px-2 text-[11px] font-[550] text-ink-primary hover:bg-subtle"
              disabled={loading}
              onClick={() => void onRefresh()}
            >
              重试
            </Button>
          </div>
        )}

        {loading && !hasGroups && (
          <div className="flex flex-col items-start gap-1 py-1 text-[12px] text-ink-secondary">
            <span>正在查询 Antigravity 额度…</span>
            <span className="text-[11px] text-ink-muted">
              CLI 查询通常需要 5–8 秒
            </span>
          </div>
        )}

        {!loading && !hasGroups && !displayError && (
          <div className="flex flex-col items-start gap-1 py-1 text-[12px] text-ink-secondary">
            <span>暂无额度分组数据</span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="h-[22px] rounded-[6px] border-border bg-surface px-2 text-[11px] font-[550] text-ink-primary hover:bg-subtle"
              onClick={() => void onRefresh()}
            >
              立即查询
            </Button>
          </div>
        )}

        {hasGroups && (
          <div className="flex flex-col gap-3">
            {groups.map((group) => {
              const isCurrent = activeGroup?.name === group.name;
              const groupSubtitle = group.models.length > 0 ? group.models.join('、') : '';
              return (
                <section
                  key={group.name}
                  className="flex flex-col gap-1.5 [&+&]:border-t [&+&]:border-border [&+&]:pt-2.5"
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <h3 className="m-0 truncate text-[12.5px] font-semibold text-ink-primary" title={group.name}>
                        {group.name}
                      </h3>
                      {isCurrent && (
                        <Badge
                          variant="secondary"
                          className="h-auto shrink-0 rounded-full bg-agy-soft px-1.5 py-px text-[10px] leading-[1.4] font-semibold text-agy"
                        >
                          当前模型
                        </Badge>
                      )}
                    </div>
                    {group.description && variant !== 'embedded' && (
                      <span
                        className="inline-flex shrink-0 items-center text-ink-muted"
                        title={group.description}
                        aria-label={group.description}
                      >
                        <Info size={11.5} />
                      </span>
                    )}
                  </div>

                  {variant === 'embedded' && groupSubtitle && (
                    <p className="m-0 text-[11px] leading-[1.4] text-ink-muted" title={group.description || groupSubtitle}>
                      {groupSubtitle}
                    </p>
                  )}

                  <div className="flex flex-col gap-2">
                    {group.buckets.map((bucket) => {
                      const level = getAgyQuotaLevel(bucket.remainingPercent);
                      const clampedFraction = Math.min(1, Math.max(0, bucket.remainingFraction));
                      const strokeOffset = RING_CIRCUMFERENCE * (1 - clampedFraction);
                      const countdown = formatAgyResetCountdown(bucket.resetsAt, nowMs);
                      const absoluteReset = formatAgyResetAbsolute(bucket.resetsAt);
                      const roundedPct = Math.round(bucket.remainingPercent);

                      return (
                        <div
                          key={bucket.id}
                          className="flex items-center justify-between gap-2.5"
                          title={bucket.description || undefined}
                        >
                          <div className="flex min-w-0 flex-col gap-px">
                            <span className="text-[12px] font-medium text-ink-secondary">
                              {formatAgyBucketLabel(bucket)}
                            </span>
                            {countdown && (
                              <span
                                className="text-[11px] text-ink-muted"
                                title={absoluteReset ? `预计重置时间：${absoluteReset}` : undefined}
                              >
                                {countdown}
                              </span>
                            )}
                          </div>
                          <div className="inline-flex shrink-0 items-center gap-[7px]">
                            <span
                              className={cn(
                                'text-[12px] font-semibold tabular-nums',
                                level === 'warn'
                                  ? 'text-warn'
                                  : level === 'danger'
                                    ? 'text-danger'
                                    : 'text-ink-primary',
                              )}
                            >
                              剩余 {roundedPct}%
                            </span>
                            <svg
                              className="shrink-0"
                              width="18"
                              height="18"
                              viewBox="0 0 18 18"
                              aria-hidden="true"
                            >
                              <circle
                                className="fill-none stroke-[light-dark(rgba(43,35,25,0.14),rgba(255,255,255,0.16))] [stroke-width:2.2]"
                                cx="9"
                                cy="9"
                                r={RING_RADIUS}
                              />
                              <circle
                                className={cn(
                                  'fill-none [stroke-linecap:round] [stroke-width:2.2] transition-[stroke-dashoffset,stroke] duration-200',
                                  level === 'warn'
                                    ? 'stroke-warn'
                                    : level === 'danger'
                                      ? 'stroke-danger'
                                      : 'stroke-good',
                                )}
                                cx="9"
                                cy="9"
                                r={RING_RADIUS}
                                transform="rotate(-90 9 9)"
                                strokeDasharray={RING_CIRCUMFERENCE}
                                strokeDashoffset={strokeOffset}
                              />
                            </svg>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
