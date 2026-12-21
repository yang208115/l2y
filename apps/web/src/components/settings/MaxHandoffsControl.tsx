import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_MAX_HANDOFFS,
  MAX_MAX_HANDOFFS,
  MIN_MAX_HANDOFFS,
  type ProviderSettingsStatus,
} from '@l2y/shared';
import { RotateCcw } from 'lucide-react';
import { updateSettings } from '../../api/client.js';

function clampHandoffs(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_MAX_HANDOFFS;
  return Math.min(MAX_MAX_HANDOFFS, Math.max(MIN_MAX_HANDOFFS, Math.trunc(value)));
}

interface MaxHandoffsControlProps {
  status?: ProviderSettingsStatus;
  onStatusUpdated: (next: ProviderSettingsStatus) => void;
  compact?: boolean;
}

/**
 * Debounced auto-saving control for collaborator handoff limit with instant reset-to-default.
 */
export function MaxHandoffsControl({
  status,
  onStatusUpdated,
  compact = false,
}: MaxHandoffsControlProps) {
  const committed = status?.maxHandoffs;
  const [draft, setDraft] = useState<number>(committed ?? DEFAULT_MAX_HANDOFFS);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number>();
  const [error, setError] = useState('');
  const timerRef = useRef<number | undefined>(undefined);
  const lastCommittedRef = useRef<number | undefined>(committed);

  useEffect(() => {
    if (committed !== undefined && committed !== lastCommittedRef.current) {
      lastCommittedRef.current = committed;
      setDraft(committed);
    }
  }, [committed]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  async function commitValue(nextVal: number) {
    const clamped = clampHandoffs(nextVal);
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    if (clamped === lastCommittedRef.current) return;
    setSaving(true);
    setError('');
    try {
      const nextStatus = await updateSettings({ maxHandoffs: clamped });
      lastCommittedRef.current = nextStatus.maxHandoffs;
      setDraft(nextStatus.maxHandoffs);
      setSavedAt(Date.now());
      onStatusUpdated(nextStatus);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存接力上限失败');
    } finally {
      setSaving(false);
    }
  }

  function scheduleSave(nextVal: number) {
    const clamped = clampHandoffs(nextVal);
    setDraft(clamped);
    setSavedAt(undefined);
    setError('');
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      void commitValue(clamped);
    }, 350);
  }

  const isNonDefault = draft !== DEFAULT_MAX_HANDOFFS;

  return (
    <div className={compact ? 'flex flex-col gap-2' : 'settings-row'}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <label htmlFor={compact ? 'maxHandoffs-search' : 'maxHandoffs'} className="settings-row-title">
            协作者自动接力上限
          </label>
          {!compact && (
            <p className="settings-row-desc">
              允许同一聊天室内智能体（如 <code>@agy</code>、<code>@codex</code>、<code>@personal</code>）在回复末尾互叫接力的最大连续次数。设为 0 关闭自动接力，默认 {DEFAULT_MAX_HANDOFFS} 次。
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className={draft > 0 ? 'status-pill good' : 'status-pill'}>
            {draft === 0 ? '已关闭 (0 次)' : `最多 ${draft} 次`}
          </span>
          {isNonDefault && (
            <button
              type="button"
              className="h-[26px] gap-[5px] rounded-[7px] px-2 text-[11.5px] font-[550] text-ink-muted hover:enabled:bg-subtle hover:enabled:text-ink-primary"
              disabled={saving || committed === undefined}
              onClick={() => void commitValue(DEFAULT_MAX_HANDOFFS)}
            >
              <RotateCcw size={12} />
              <span>恢复默认</span>
            </button>
          )}
        </div>
      </div>

      <div className="flex items-center gap-3">
        <input
          id={compact ? 'maxHandoffs-search' : 'maxHandoffs'}
          type="range"
          min={MIN_MAX_HANDOFFS}
          max={MAX_MAX_HANDOFFS}
          step={1}
          disabled={committed === undefined}
          className="h-1.5 flex-1 cursor-pointer accent-brand"
          value={draft}
          onChange={(e) => scheduleSave(Number(e.target.value))}
        />
        <input
          type="number"
          aria-label="协作者自动接力上限次数"
          min={MIN_MAX_HANDOFFS}
          max={MAX_MAX_HANDOFFS}
          step={1}
          disabled={committed === undefined}
          className="settings-number-input !w-20 shrink-0 text-center"
          value={draft}
          onChange={(e) => {
            const raw = e.target.value;
            scheduleSave(raw === '' ? MIN_MAX_HANDOFFS : Number(raw));
          }}
          onBlur={() => void commitValue(draft)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void commitValue(draft);
            }
          }}
        />
      </div>

      <div className="flex min-h-[18px] items-center justify-between text-[12px]">
        {error ? (
          <span role="alert">{error}</span>
        ) : saving ? (
          <span className="muted">正在保存...</span>
        ) : savedAt ? (
          <span role="status" className="success font-medium">
            已自动保存，下一轮对话立即生效
          </span>
        ) : (
          <span className="muted">拖动或输入数值后自动保存</span>
        )}
      </div>
    </div>
  );
}
