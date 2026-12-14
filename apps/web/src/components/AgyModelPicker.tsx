import { useEffect, useRef, useState } from 'react';
import type { AgyCapabilities } from '@l2y/shared';
import { Check, ChevronDown, RefreshCw } from 'lucide-react';

interface AgyModelPickerProps {
  capabilities?: AgyCapabilities;
  loading?: boolean;
  onSelect: (modelValue: string) => Promise<void>;
  onRefresh: () => Promise<void>;
}

export function AgyModelPicker({
  capabilities,
  loading,
  onSelect,
  onRefresh,
}: AgyModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: globalThis.PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const activeId = capabilities?.selectedModel || capabilities?.defaultModel;
  const activeModel = capabilities?.models.find((m) => m.value === activeId);
  const chipLabel = loading && !capabilities
    ? '读取 ACP 模型...'
    : activeModel?.name || activeId || 'AGY (ACP)';

  async function pick(value: string) {
    if (saving) return;
    setSaving(true);
    try {
      await onSelect(value);
      setOpen(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div ref={wrapRef} className="reasoning-popover-wrap">
      {open && (
        <div className="agy-model-popover" role="dialog" aria-label="AGY ACP models">
          <div className="agy-model-popover-header">
            <span className="text-[12.5px] font-semibold text-[var(--ink-primary)]">
              @agy ACP 模型
            </span>
            <button
              type="button"
              className="icon-btn"
              title="通过 ACP 重新读取模型"
              aria-label="刷新 AGY 模型列表"
              disabled={loading || saving}
              onClick={() => void onRefresh()}
            >
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>

          {capabilities?.error ? (
            <div className="px-3 py-2.5 text-[12px] text-[var(--danger)]">
              {capabilities.error}
            </div>
          ) : !capabilities || loading && capabilities.models.length === 0 ? (
            <div className="px-3 py-3 text-[12px] text-[var(--ink-muted)]">
              正在连接 agy acp --stdio 读取可用模型...
            </div>
          ) : capabilities.models.length === 0 ? (
            <div className="px-3 py-3 text-[12px] text-[var(--ink-muted)]">
              未从 ACP 返回可用模型
            </div>
          ) : (
            <div className="agy-model-list" role="listbox" aria-label="可用模型">
              {capabilities.models.map((model) => {
                const selected = model.value === activeId;
                return (
                  <button
                    key={model.value}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className="agy-model-item"
                    data-selected={selected}
                    disabled={saving}
                    onClick={() => void pick(model.value)}
                  >
                    <span className="min-w-0 flex-1 truncate">{model.name}</span>
                    {model.thoughtLevels.length > 0 && (
                      <span className="text-[11px] text-[var(--ink-muted)]">
                        {model.thoughtLevels.length}档
                      </span>
                    )}
                    {selected && <Check size={13} className="shrink-0 text-[var(--agy)]" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      <button
        type="button"
        className="model-chip"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="选择 @agy ACP 模型"
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="truncate">{chipLabel}</span>
        <ChevronDown size={13} />
      </button>
    </div>
  );
}
