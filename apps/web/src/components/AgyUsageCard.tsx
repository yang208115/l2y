import { useEffect, useState } from 'react';
import type { AgyUsageSnapshot } from '@l2y/shared';
import { ArrowLeft, Info, RefreshCw } from 'lucide-react';
import {
  formatAgyBucketLabel,
  formatAgyResetAbsolute,
  formatAgyResetCountdown,
  getAgyQuotaLevel,
  matchAgyGroupForModel,
} from '../agyUsage.js';
import { formatClockTime } from '../format.js';

interface AgyUsageCardProps {
  usage?: AgyUsageSnapshot | null;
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
      className={variant === 'embedded' ? 'agy-usage-card agy-usage-card-embedded' : 'agy-usage-card'}
      aria-label="Antigravity 额度预览"
    >
      <div className="agy-usage-header">
        <div className="flex min-w-0 items-center gap-1.5">
          {onBack && (
            <button
              type="button"
              className="icon-btn agy-usage-icon-btn"
              title="返回模型列表"
              aria-label="返回模型列表"
              onClick={onBack}
            >
              <ArrowLeft size={13} />
            </button>
          )}
          <span className="truncate text-[12.5px] font-semibold text-[var(--ink-primary)]">
            Antigravity 额度
          </span>
          {usage?.description && (
            <span
              className="inline-flex shrink-0 items-center text-[var(--ink-muted)]"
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
              className="text-[11px] font-normal tabular-nums text-[var(--ink-muted)]"
              title={`上次更新：${new Date(usage!.fetchedAt).toLocaleString('zh-CN')}`}
            >
              {updatedLabel}
            </span>
          )}
          <button
            type="button"
            className="icon-btn agy-usage-icon-btn"
            title="刷新 Antigravity 额度"
            aria-label="刷新 Antigravity 额度"
            disabled={loading}
            onClick={() => void onRefresh()}
          >
            <RefreshCw size={12.5} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      <div className="agy-usage-body">
        {displayError && (
          <div role="alert" className="agy-usage-error">
            <span className="min-w-0 flex-1 break-words">{displayError}</span>
            <button
              type="button"
              className="agy-usage-retry-btn shrink-0"
              disabled={loading}
              onClick={() => void onRefresh()}
            >
              重试
            </button>
          </div>
        )}

        {loading && !hasGroups && (
          <div className="agy-usage-empty">
            <span>正在查询 Antigravity 额度…</span>
            <span className="text-[11px] text-[var(--ink-muted)]">
              CLI 查询通常需要 5–8 秒
            </span>
          </div>
        )}

        {!loading && !hasGroups && !displayError && (
          <div className="agy-usage-empty">
            <span>暂无额度分组数据</span>
            <button
              type="button"
              className="agy-usage-retry-btn"
              onClick={() => void onRefresh()}
            >
              立即查询
            </button>
          </div>
        )}

        {hasGroups && (
          <div className="agy-usage-groups">
            {groups.map((group) => {
              const isCurrent = activeGroup?.name === group.name;
              const groupSubtitle = group.models.length > 0 ? group.models.join('、') : '';
              return (
                <section key={group.name} className="agy-usage-group">
                  <div className="agy-usage-group-head">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <h3 className="agy-usage-group-title truncate" title={group.name}>
                        {group.name}
                      </h3>
                      {isCurrent && (
                        <span className="agy-usage-current-pill">当前模型</span>
                      )}
                    </div>
                    {group.description && variant !== 'embedded' && (
                      <span
                        className="inline-flex shrink-0 items-center text-[var(--ink-muted)]"
                        title={group.description}
                        aria-label={group.description}
                      >
                        <Info size={11.5} />
                      </span>
                    )}
                  </div>

                  {variant === 'embedded' && groupSubtitle && (
                    <p className="agy-usage-group-models" title={group.description || groupSubtitle}>
                      {groupSubtitle}
                    </p>
                  )}

                  <div className="agy-usage-buckets">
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
                          className="agy-usage-bucket"
                          title={bucket.description || undefined}
                        >
                          <div className="agy-usage-bucket-meta">
                            <span className="agy-usage-bucket-label">
                              {formatAgyBucketLabel(bucket)}
                            </span>
                            {countdown && (
                              <span
                                className="agy-usage-bucket-reset"
                                title={absoluteReset ? `预计重置时间：${absoluteReset}` : undefined}
                              >
                                {countdown}
                              </span>
                            )}
                          </div>
                          <div className="agy-usage-bucket-value">
                            <span className="agy-usage-pct" data-level={level}>
                              剩余 {roundedPct}%
                            </span>
                            <svg
                              className="agy-usage-ring"
                              width="18"
                              height="18"
                              viewBox="0 0 18 18"
                              aria-hidden="true"
                            >
                              <circle className="agy-usage-ring-track" cx="9" cy="9" r={RING_RADIUS} />
                              <circle
                                className="agy-usage-ring-fill"
                                data-level={level}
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
