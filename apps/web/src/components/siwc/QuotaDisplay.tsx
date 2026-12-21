import type {
  SiwcAuthStatus,
  SiwcQuotaWindow,
  SiwcUsageResponse,
} from '@l2y/shared';
import {
  AlertTriangle,
  Gauge,
  Globe,
  Image as ImageIcon,
  RefreshCw,
} from 'lucide-react';

export function storageLabel(backend: SiwcAuthStatus['storageBackend']): string {
  switch (backend) {
    case 'secret-service':
      return '系统钥匙串';
    case 'encrypted-file':
      return '本机加密存储 (AES-256-GCM)';
    default:
      return '内存会话';
  }
}

export function formatWindowDuration(windowSeconds: number): string {
  if (windowSeconds <= 0) return '限额窗口';
  if (windowSeconds >= 86400) {
    const days = Math.round(windowSeconds / 86400);
    return days === 7 ? '7 天配额' : `${days} 天配额`;
  }
  if (windowSeconds >= 3600) {
    const hours = Math.round(windowSeconds / 3600);
    return `${hours} 小时配额`;
  }
  const minutes = Math.max(1, Math.round(windowSeconds / 60));
  return `${minutes} 分钟配额`;
}

export function formatResetCountdown(resetsAtSeconds?: number): string {
  if (!resetsAtSeconds || !Number.isFinite(resetsAtSeconds)) return '';
  const diffSec = Math.max(0, Math.round(resetsAtSeconds - Date.now() / 1000));
  const absolute = new Date(resetsAtSeconds * 1000).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  if (diffSec < 60) return `即将重置 (${absolute})`;
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const minutes = Math.floor((diffSec % 3600) / 60);
  const relative =
    days > 0
      ? `${days}天${hours}小时后重置`
      : hours > 0
        ? `${hours}小时${minutes}分后重置`
        : `${minutes}分钟后重置`;
  return `${relative} (${absolute})`;
}

export function quotaLevel(usedPercent: number): 'ok' | 'warn' | 'danger' {
  if (usedPercent >= 90) return 'danger';
  if (usedPercent >= 70) return 'warn';
  return 'ok';
}

export function QuotaWindowRow({
  window: win,
  labelOverride,
}: {
  window: SiwcQuotaWindow;
  labelOverride?: string;
}) {
  const clampedUsed = Math.min(100, Math.max(0, win.usedPercent));
  const resetText = formatResetCountdown(win.resetsAt);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
        <span className="font-medium text-ink-primary">
          {labelOverride ?? formatWindowDuration(win.windowSeconds)}
        </span>
        <span className="text-ink-secondary">
          已用 {Math.round(win.usedPercent)}% · 剩余 {Math.round(win.remainingPercent)}%
          {resetText ? ` · ${resetText}` : ''}
        </span>
      </div>
      <div
        className="h-[7px] w-full overflow-hidden rounded-full border border-border bg-canvas"
        aria-label={labelOverride ?? formatWindowDuration(win.windowSeconds)}
      >
        <div
          className="h-full rounded-full bg-good transition-[width,background-color] duration-200 data-[level=danger]:bg-danger data-[level=ok]:bg-good data-[level=warn]:bg-warn"
          data-level={quotaLevel(win.usedPercent)}
          style={{ width: `${clampedUsed}%` }}
        />
      </div>
    </div>
  );
}

export function CodexQuotaSection({
  activeProfileId,
  usage,
  usageLoading,
  usageError,
  busy,
  onRefreshUsage,
}: {
  activeProfileId?: string | null;
  usage: SiwcUsageResponse | null;
  usageLoading: boolean;
  usageError: string;
  busy: boolean;
  onRefreshUsage: (profileId?: string | null) => void;
}) {
  return (
    <>
      <div className="flex flex-wrap gap-1.5" aria-label="Codex 订阅已解锁能力">
        <span className="inline-flex items-center gap-[5px] rounded-full border border-border bg-surface px-[9px] py-[3px] text-[11.5px] font-medium text-ink-secondary">
          <Gauge size={12} />
          <span>实时查用量</span>
        </span>
        <span className="inline-flex items-center gap-[5px] rounded-full border border-border bg-surface px-[9px] py-[3px] text-[11.5px] font-medium text-ink-secondary">
          <Globe size={12} />
          <span>联网搜索 / 读网页</span>
        </span>
        <span className="inline-flex items-center gap-[5px] rounded-full border border-border bg-surface px-[9px] py-[3px] text-[11.5px] font-medium text-ink-secondary">
          <ImageIcon size={12} />
          <span>图片生成与编辑</span>
        </span>
      </div>

      <div
        className="flex flex-col gap-2.5 rounded-[10px] border border-border bg-subtle p-3"
        aria-label="Codex 订阅实时用量"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="text-[12.5px] font-semibold text-ink-primary">
              Codex 订阅用量
            </strong>
            {usage?.usage.planType && (
              <span className="status-pill good uppercase">{usage.usage.planType}</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {usage?.usage.fetchedAt && (
              <span className="muted text-[11px]">
                更新于{' '}
                {new Date(usage.usage.fetchedAt).toLocaleTimeString('zh-CN', {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                })}
              </span>
            )}
            <button
              type="button"
              className="btn-secondary px-2 py-1 text-[11.5px]"
              disabled={busy || usageLoading}
              onClick={() => onRefreshUsage(activeProfileId)}
            >
              <RefreshCw size={12} className={usageLoading ? 'animate-spin' : undefined} />
              <span>刷新用量</span>
            </button>
          </div>
        </div>

        {usageError && (
          <p role="alert" className="text-[12px]">
            {usageError}
          </p>
        )}

        {usageLoading && !usage && !usageError && (
          <p className="muted text-[12px]">正在读取 ChatGPT 订阅实时用量...</p>
        )}

        {usage && (
          <>
            {(usage.usage.rateLimitReachedType || usage.usage.spendControlReached) && (
              <div className="flex items-center gap-1.5 rounded-md border border-warn-border bg-warn-soft px-2.5 py-1.5 text-[12px] text-ink-primary">
                <AlertTriangle size={13} className="shrink-0 text-warn" />
                <span>
                  {usage.usage.rateLimitReachedType
                    ? `已触发订阅限流：${usage.usage.rateLimitReachedType}`
                    : '已达到消费控制上限'}
                </span>
              </div>
            )}

            {usage.usage.rateLimits.length === 0 &&
            !usage.usage.chatPass?.windows.length ? (
              <p className="muted text-[12px]">当前订阅暂无窗口配额限制数据。</p>
            ) : (
              <>
                {usage.usage.rateLimits.map((group, groupIdx) => (
                  <div
                    key={`${group.id}-${groupIdx}`}
                    className="flex flex-col gap-2"
                  >
                    {(group.name || usage.usage.rateLimits.length > 1) && (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] font-medium text-ink-muted">
                        <span>{group.name ?? group.id}</span>
                      </div>
                    )}
                    {group.windows.map((win, winIdx) => (
                      <QuotaWindowRow
                        key={`${group.id}-w-${win.windowSeconds}-${winIdx}`}
                        window={win}
                      />
                    ))}
                  </div>
                ))}

                {usage.usage.chatPass && usage.usage.chatPass.windows.length > 0 && (
                  <div className="flex flex-col gap-2">
                    <div className="text-[11.5px] font-medium text-ink-muted">
                      Chat Pass 配额
                    </div>
                    {usage.usage.chatPass.windows.map((win, winIdx) => (
                      <QuotaWindowRow
                        key={`chatpass-${win.windowSeconds}-${winIdx}`}
                        window={win}
                        labelOverride={`Chat Pass (${formatWindowDuration(win.windowSeconds)})`}
                      />
                    ))}
                  </div>
                )}
              </>
            )}

            {(usage.usage.credits ||
              usage.usage.individualLimit ||
              usage.usage.resetCredits) && (
              <div className="flex flex-col gap-1 border-t border-border pt-2 text-[11.5px] text-ink-muted">
                {usage.usage.credits && (
                  <div>
                    可用额度：
                    <strong className="text-ink-primary">
                      {usage.usage.credits.unlimited
                        ? '无限制'
                        : (usage.usage.credits.balance ?? '已启用')}
                    </strong>
                    {usage.usage.credits.approxLocalMessages
                      ? ` · 本地约 ${usage.usage.credits.approxLocalMessages[0]}~${usage.usage.credits.approxLocalMessages[1]} 条`
                      : ''}
                    {usage.usage.credits.approxCloudMessages
                      ? ` · 云端约 ${usage.usage.credits.approxCloudMessages[0]}~${usage.usage.credits.approxCloudMessages[1]} 条`
                      : ''}
                    {usage.usage.credits.expiresAt
                      ? ` · 到期 ${new Date(usage.usage.credits.expiresAt).toLocaleDateString('zh-CN')}`
                      : ''}
                  </div>
                )}
                {usage.usage.individualLimit && (
                  <div>
                    个人限额：已用 {usage.usage.individualLimit.used} /{' '}
                    {usage.usage.individualLimit.limit}（剩余{' '}
                    {Math.round(usage.usage.individualLimit.remainingPercent)}%）
                    {usage.usage.individualLimit.resetsAt
                      ? ` · ${formatResetCountdown(usage.usage.individualLimit.resetsAt)}`
                      : ''}
                  </div>
                )}
                {usage.usage.resetCredits && (
                  <div>
                    可自动重置次数：{usage.usage.resetCredits.availableCount}
                    {usage.usage.resetCredits.nextExpiresAt
                      ? ` · 下次到期 ${new Date(usage.usage.resetCredits.nextExpiresAt).toLocaleDateString('zh-CN')}`
                      : ''}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}
