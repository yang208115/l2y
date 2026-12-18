import { useEffect, useRef, useState } from 'react';
import type { AgyCapabilities, AgyModelOption, CodexCapabilities } from '@l2y/shared';
import { Check, ChevronDown, RefreshCw } from 'lucide-react';

type AgentModelPickerProps = (
  | { agent: 'agy'; capabilities?: AgyCapabilities }
  | { agent: 'codex'; capabilities?: CodexCapabilities }
) & {
  loading?: boolean;
  onSelect: (modelValue: string) => Promise<void>;
  onRefresh: () => Promise<void>;
};

export function AgentModelPicker({
  agent,
  capabilities,
  loading,
  onSelect,
  onRefresh,
}: AgentModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const dialog = wrapRef.current?.querySelector<HTMLElement>('[role="dialog"]');
    const selected = dialog?.querySelector<HTMLButtonElement>('[aria-selected="true"]:enabled');
    (selected ?? dialog)?.focus({ preventScroll: true });
    const handlePointerDown = (event: globalThis.PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const isCodex = agent === 'codex';
  const label = isCodex ? 'Codex' : 'AGY ACP';
  const defaultId = isCodex ? capabilities?.model : capabilities?.defaultModel;
  const activeId = capabilities?.selectedModel || defaultId;
  const models: Array<CodexCapabilities['models'][number] | AgyModelOption> = capabilities?.models ?? [];
  const activeModel = models.find((m) => m.value === activeId);
  const effort = isCodex ? capabilities?.reasoningEffort : undefined;
  const error = saveError || (isCodex && capabilities?.modelsError) || (!models.length && capabilities?.error);
  const chipLabel = loading && !capabilities
    ? '读取模型…'
    : activeModel?.name || activeId || (isCodex ? 'Codex CLI' : 'AGY (ACP)');

  async function pick(value: string) {
    if (saving) return;
    setSaving(true);
    setSaveError('');
    try {
      await onSelect(value);
      setOpen(false);
      if (wrapRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '模型切换失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div ref={wrapRef} className="reasoning-popover-wrap min-w-0">
      {open && (
        <div className="agent-model-popover" data-agent={agent} role="dialog" tabIndex={-1} aria-label={`${label} 模型`}>
          <div className="agent-model-popover-header">
            <span className="text-[12.5px] font-semibold text-[var(--ink-primary)]">
              {isCodex ? 'Codex 模型 · 当前工作区' : '@agy ACP 模型'}
            </span>
            <button
              type="button"
              className="icon-btn"
              title={`刷新 ${label} 模型列表`}
              aria-label={`刷新 ${label} 模型列表`}
              disabled={loading || saving}
              onClick={() => { setSaveError(''); void onRefresh(); }}
            >
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>

          {error && (
            <div role="alert" className="px-3 py-2.5 text-[12px] text-[var(--danger)] break-words">
              {error}
            </div>
          )}
          {!capabilities || loading && models.length === 0 ? (
            <div className="px-3 py-3 text-[12px] text-[var(--ink-muted)]">
              正在读取 {label} 可用模型…
            </div>
          ) : models.length === 0 && !error ? (
            <div className="px-3 py-3 text-[12px] text-[var(--ink-muted)]">
              未找到可用模型，请刷新重试
            </div>
          ) : null}
          {capabilities && (isCodex || models.length > 0) && (
            <div className="agent-model-list" role="listbox" aria-label="可用模型">
              {isCodex && (
                <button
                  type="button"
                  role="option"
                  aria-selected={!capabilities.selectedModel}
                  className="agent-model-item"
                  disabled={saving || loading}
                  onClick={() => void pick('')}
                >
                  <span className="min-w-0 flex-1">
                    跟随 Codex 默认
                    {defaultId && <span className="block truncate text-[11px] font-normal">{defaultId}</span>}
                  </span>
                  {!capabilities.selectedModel && <Check size={13} />}
                </button>
              )}
              {models.map((model) => {
                const selected = model.value === (isCodex ? capabilities.selectedModel : activeId);
                return (
                  <button
                    key={model.value}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className="agent-model-item"
                    title={model.value}
                    disabled={saving || loading}
                    onClick={() => void pick(model.value)}
                  >
                    <span className="min-w-0 flex-1 truncate">{model.name}</span>
                    {'thoughtLevels' in model && model.thoughtLevels.length > 0 && (
                      <span className="text-[11px] text-[var(--ink-muted)]">
                        {model.thoughtLevels.length}档
                      </span>
                    )}
                    {selected && <Check size={13} className="shrink-0" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      <button
        ref={triggerRef}
        type="button"
        className="model-chip"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={isCodex ? `选择 @codex 模型 · ${activeId || '默认'}${effort ? ` (${effort})` : ''}` : '选择 @agy ACP 模型'}
        onClick={() => { setSaveError(''); setOpen((prev) => !prev); }}
      >
        <span className="truncate">{chipLabel}</span>
        <ChevronDown size={13} />
      </button>
    </div>
  );
}
