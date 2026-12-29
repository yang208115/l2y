import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_ENABLED,
  DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_MIN_5H_PERCENT,
  MAX_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT,
  MIN_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT,
  type ProviderSettingsStatus,
} from '@l2y/shared';
import { RotateCcw } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { updateSettings } from '../../api/client.js';

function clampThreshold(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_MIN_5H_PERCENT;
  return Math.min(
    MAX_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT,
    Math.max(MIN_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT, Math.trunc(value)),
  );
}

interface AgyQuotaCircuitBreakerControlProps {
  status?: ProviderSettingsStatus;
  onStatusUpdated: (next: ProviderSettingsStatus) => void;
  compact?: boolean;
}

/**
 * Toggle and debounced auto-saving threshold control for the Antigravity 5h quota circuit breaker.
 */
export function AgyQuotaCircuitBreakerControl({
  status,
  onStatusUpdated,
  compact = false,
}: AgyQuotaCircuitBreakerControlProps) {
  const committedEnabled = status?.agyQuotaCircuitBreakerEnabled;
  const committedThreshold = status?.agyQuotaCircuitBreakerMin5hPercent;
  const enabled = committedEnabled ?? DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_ENABLED;
  const [draftThreshold, setDraftThreshold] = useState<number>(
    committedThreshold ?? DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_MIN_5H_PERCENT,
  );
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number>();
  const [error, setError] = useState('');
  const timerRef = useRef<number | undefined>(undefined);
  const lastCommittedThresholdRef = useRef<number | undefined>(committedThreshold);

  useEffect(() => {
    if (
      committedThreshold !== undefined
      && committedThreshold !== lastCommittedThresholdRef.current
    ) {
      lastCommittedThresholdRef.current = committedThreshold;
      setDraftThreshold(committedThreshold);
    }
  }, [committedThreshold]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  async function commitThreshold(nextVal: number) {
    const clamped = clampThreshold(nextVal);
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    if (clamped === lastCommittedThresholdRef.current) return;
    setSaving(true);
    setError('');
    try {
      const nextStatus = await updateSettings({
        agyQuotaCircuitBreakerMin5hPercent: clamped,
      });
      lastCommittedThresholdRef.current = nextStatus.agyQuotaCircuitBreakerMin5hPercent;
      setDraftThreshold(nextStatus.agyQuotaCircuitBreakerMin5hPercent);
      setSavedAt(Date.now());
      onStatusUpdated(nextStatus);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存额度熔断阈值失败');
    } finally {
      setSaving(false);
    }
  }

  async function toggleEnabled(nextEnabled: boolean) {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    setSaving(true);
    setError('');
    setSavedAt(undefined);
    try {
      const nextStatus = await updateSettings({
        agyQuotaCircuitBreakerEnabled: nextEnabled,
      });
      lastCommittedThresholdRef.current = nextStatus.agyQuotaCircuitBreakerMin5hPercent;
      setDraftThreshold(nextStatus.agyQuotaCircuitBreakerMin5hPercent);
      setSavedAt(Date.now());
      onStatusUpdated(nextStatus);
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新额度熔断开关失败');
    } finally {
      setSaving(false);
    }
  }

  async function resetToDefault() {
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    setSaving(true);
    setError('');
    setSavedAt(undefined);
    try {
      const nextStatus = await updateSettings({
        agyQuotaCircuitBreakerEnabled: DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_ENABLED,
        agyQuotaCircuitBreakerMin5hPercent: DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_MIN_5H_PERCENT,
      });
      lastCommittedThresholdRef.current = nextStatus.agyQuotaCircuitBreakerMin5hPercent;
      setDraftThreshold(nextStatus.agyQuotaCircuitBreakerMin5hPercent);
      setSavedAt(Date.now());
      onStatusUpdated(nextStatus);
    } catch (err) {
      setError(err instanceof Error ? err.message : '恢复默认熔断设置失败');
    } finally {
      setSaving(false);
    }
  }

  function scheduleThresholdSave(nextVal: number) {
    const clamped = clampThreshold(nextVal);
    setDraftThreshold(clamped);
    setSavedAt(undefined);
    setError('');
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      void commitThreshold(clamped);
    }, 350);
  }

  const isNonDefault =
    enabled !== DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_ENABLED
    || draftThreshold !== DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_MIN_5H_PERCENT;
  const inputId = compact
    ? 'agyQuotaCircuitBreakerMin5hPercent-search'
    : 'agyQuotaCircuitBreakerMin5hPercent';

  return (
    <div className={compact ? 'flex flex-col gap-2' : 'settings-row'}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <label htmlFor={inputId} className="settings-row-title">
            Antigravity 5 小时额度熔断
          </label>
          {!compact && (
            <p className="settings-row-desc">
              运行 <code>@agy</code> 任务期间自动检测对应模型分组的 5 小时剩余额度，低于设定阈值时立即掐断当前任务，避免额度耗尽。默认开启（阈值 {DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_MIN_5H_PERCENT}%）。
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className={enabled ? 'status-pill good' : 'status-pill'}>
            {enabled ? `已开启（< ${draftThreshold}% 熔断）` : '已关闭'}
          </span>
          {isNonDefault && (
            <button
              type="button"
              className="h-[26px] gap-[5px] rounded-[7px] px-2 text-[11.5px] font-[550] text-ink-muted hover:enabled:bg-subtle hover:enabled:text-ink-primary"
              disabled={saving || committedEnabled === undefined}
              onClick={() => void resetToDefault()}
            >
              <RotateCcw size={12} />
              <span>恢复默认</span>
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <label className="inline-flex shrink-0 cursor-pointer items-center gap-2">
          <Switch
            aria-label="启用 Antigravity 5 小时额度熔断"
            checked={enabled}
            disabled={saving || committedEnabled === undefined}
            onCheckedChange={(checked) => void toggleEnabled(checked)}
          />
          <span className="text-[12.5px] font-medium text-ink-primary">
            {enabled ? '自动熔断已启用' : '自动熔断已停用'}
          </span>
        </label>

        <div className="flex min-w-[200px] flex-1 items-center gap-3">
          <input
            id={inputId}
            type="range"
            min={MIN_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT}
            max={MAX_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT}
            step={1}
            disabled={!enabled || committedThreshold === undefined}
            className="h-1.5 flex-1 cursor-pointer accent-brand"
            value={draftThreshold}
            onChange={(e) => scheduleThresholdSave(Number(e.target.value))}
          />
          <div className="flex shrink-0 items-center gap-1">
            <input
              type="number"
              aria-label="Antigravity 5 小时额度熔断阈值百分比"
              min={MIN_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT}
              max={MAX_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT}
              step={1}
              disabled={!enabled || committedThreshold === undefined}
              className="settings-number-input !w-20 shrink-0 text-center"
              value={draftThreshold}
              onChange={(e) => {
                const raw = e.target.value;
                scheduleThresholdSave(
                  raw === '' ? MIN_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT : Number(raw),
                );
              }}
              onBlur={() => void commitThreshold(draftThreshold)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void commitThreshold(draftThreshold);
                }
              }}
            />
            <span className="text-[12.5px] font-medium text-ink-secondary">%</span>
          </div>
        </div>
      </div>

      <div className="flex min-h-[18px] items-center justify-between text-[12px]">
        {error ? (
          <span role="alert">{error}</span>
        ) : saving ? (
          <span className="muted">正在保存...</span>
        ) : savedAt ? (
          <span role="status" className="success font-medium">
            已自动保存，立即生效
          </span>
        ) : (
          <span className="muted">
            {enabled ? '严格低于阈值时自动停止（如 5% 不触发，4.9% 触发）' : '停用后将不再自动掐断 @agy 任务'}
          </span>
        )}
      </div>
    </div>
  );
}
