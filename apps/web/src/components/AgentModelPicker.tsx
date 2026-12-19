import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
} from 'react';
import type {
  AgyCapabilities,
  AgyModelOption,
  AgyUsageSnapshot,
  CodexCapabilities,
} from '@l2y/shared';
import { Check, ChevronDown, ChevronRight, Gauge, RefreshCw } from 'lucide-react';
import { summarizeAgyQuota } from '../agyUsage.js';
import { AgyUsageCard } from './AgyUsageCard.js';

type AgentModelPickerProps = (
  | {
      agent: 'agy';
      capabilities?: AgyCapabilities;
      usage?: AgyUsageSnapshot | null;
      usageLoading?: boolean;
      usageError?: string;
      onLoadUsage?: (refresh?: boolean) => Promise<void>;
    }
  | {
      agent: 'codex';
      capabilities?: CodexCapabilities;
    }
) & {
  loading?: boolean;
  onSelect: (modelValue: string) => Promise<void>;
  onRefresh: () => Promise<void>;
};

const SUPPORTS_POPOVER =
  typeof HTMLElement !== 'undefined' && Object.hasOwn(HTMLElement.prototype, 'popover');

const USAGE_STALE_MS = 60_000;
const FLYOUT_SPACE_PX = 308;
const HOVER_CLOSE_DELAY_MS = 160;

type FlyoutSide = 'right' | 'left' | 'inline';

export function AgentModelPicker(props: AgentModelPickerProps) {
  const {
    agent,
    capabilities,
    loading,
    onSelect,
    onRefresh,
  } = props;

  const isCodex = agent === 'codex';
  const usage = !isCodex ? props.usage : undefined;
  const usageLoading = !isCodex ? Boolean(props.usageLoading) : false;
  const usageError = !isCodex ? props.usageError : undefined;
  const onLoadUsage = !isCodex ? props.onLoadUsage : undefined;

  const rawId = useId();
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const popoverId = `agent-model-popover-${safeId}`;
  const anchorName = `--agent-model-trigger-${safeId}`;

  const [open, setOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [usagePinned, setUsagePinned] = useState(false);
  const [flyoutSide, setFlyoutSide] = useState<FlyoutSide>('right');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');

  const wrapRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const usageTriggerRef = useRef<HTMLButtonElement>(null);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const autoFetchGuardRef = useRef(false);

  const clearHoverCloseTimer = () => {
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
  };

  const scheduleHoverClose = () => {
    if (usagePinned || flyoutSide === 'inline') return;
    clearHoverCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      setUsageOpen(false);
      closeTimerRef.current = undefined;
    }, HOVER_CLOSE_DELAY_MS);
  };

  useEffect(() => {
    return () => clearHoverCloseTimer();
  }, []);

  const closePopover = () => {
    clearHoverCloseTimer();
    setUsageOpen(false);
    setUsagePinned(false);
    if (SUPPORTS_POPOVER) {
      const el = popoverRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
      el?.hidePopover?.();
    } else {
      setOpen(false);
    }
  };

  // Sync open state with native Popover API toggle events
  useEffect(() => {
    if (!SUPPORTS_POPOVER) return;
    const el = popoverRef.current;
    if (!el) return;
    const onToggle = (event: Event) => {
      const toggleEvent = event as ToggleEvent;
      const isNowOpen = toggleEvent.newState === 'open';
      setOpen(isNowOpen);
      if (!isNowOpen) {
        clearHoverCloseTimer();
        setUsageOpen(false);
        setUsagePinned(false);
        autoFetchGuardRef.current = false;
      }
    };
    el.addEventListener('toggle', onToggle);
    return () => el.removeEventListener('toggle', onToggle);
  }, []);

  // Focus selected option on open and manage fallback outside-click / Escape dismissal
  useEffect(() => {
    if (!open) return;
    const focusTimer = window.requestAnimationFrame(() => {
      const card = cardRef.current;
      const selected = card?.querySelector<HTMLButtonElement>('[aria-selected="true"]:enabled');
      (selected ?? card)?.focus({ preventScroll: true });
    });

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isCodex && usageOpen && (flyoutSide === 'inline' || usagePinned)) {
        event.preventDefault();
        event.stopPropagation();
        clearHoverCloseTimer();
        setUsageOpen(false);
        setUsagePinned(false);
        usageTriggerRef.current?.focus();
        return;
      }
      if (!SUPPORTS_POPOVER) {
        setOpen(false);
        setUsageOpen(false);
        setUsagePinned(false);
        triggerRef.current?.focus();
      }
    };

    const handlePointerDown = (event: globalThis.PointerEvent) => {
      if (!SUPPORTS_POPOVER && wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
        setUsageOpen(false);
        setUsagePinned(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    if (!SUPPORTS_POPOVER) {
      window.addEventListener('pointerdown', handlePointerDown);
    }
    return () => {
      window.cancelAnimationFrame(focusTimer);
      window.removeEventListener('keydown', handleKeyDown, true);
      if (!SUPPORTS_POPOVER) {
        window.removeEventListener('pointerdown', handlePointerDown);
      }
    };
  }, [open, isCodex, usageOpen, flyoutSide, usagePinned]);

  // Lazy-fetch AGY usage when popover or usage view opens (guarded per open cycle to avoid error loops)
  useEffect(() => {
    if (isCodex || !onLoadUsage) return;
    if (!open && !usageOpen) return;
    if (usageLoading) return;
    const isStale = !usage?.available || Date.now() - usage.fetchedAt >= USAGE_STALE_MS;
    if (isStale && !autoFetchGuardRef.current) {
      autoFetchGuardRef.current = true;
      void onLoadUsage(false);
    }
  }, [isCodex, open, usageOpen, usage, usageLoading, onLoadUsage]);

  // Choose flyout side based on available viewport width (right -> left -> inline)
  useLayoutEffect(() => {
    if (isCodex || !open || !usageOpen) return;
    const card = cardRef.current;
    if (!card) return;
    const rect = card.getBoundingClientRect();
    if (window.innerWidth - rect.right >= FLYOUT_SPACE_PX) {
      setFlyoutSide('right');
    } else if (rect.left >= FLYOUT_SPACE_PX) {
      setFlyoutSide('left');
    } else {
      setFlyoutSide('inline');
    }
  }, [isCodex, open, usageOpen]);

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
  const quotaSummary = !isCodex
    ? summarizeAgyQuota(usage, activeModel?.name, activeId)
    : null;

  async function pick(value: string) {
    if (saving) return;
    setSaving(true);
    setSaveError('');
    try {
      await onSelect(value);
      closePopover();
      triggerRef.current?.focus();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '模型切换失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  const nativeTriggerAttrs = SUPPORTS_POPOVER
    ? ({ popoverTarget: popoverId } as ButtonHTMLAttributes<HTMLButtonElement>)
    : {};
  const triggerStyle = SUPPORTS_POPOVER ? ({ anchorName } as CSSProperties) : undefined;
  const popoverStyle = SUPPORTS_POPOVER ? ({ positionAnchor: anchorName } as CSSProperties) : undefined;

  const showInlineUsage = !isCodex && usageOpen && flyoutSide === 'inline';
  const showSideFlyout = !isCodex && usageOpen && flyoutSide !== 'inline';

  const cardContent = (
    <div
      className="agent-model-popover-stage"
      onMouseLeave={scheduleHoverClose}
    >
      <div
        ref={cardRef}
        className="agent-model-popover"
        data-agent={agent}
        tabIndex={-1}
        aria-label={`${label} 模型`}
      >
        {showInlineUsage ? (
          <AgyUsageCard
            usage={usage}
            loading={usageLoading}
            error={usageError}
            activeModelName={activeModel?.name}
            activeModelValue={activeId}
            variant="popover"
            onRefresh={() => (onLoadUsage ? onLoadUsage(true) : undefined)}
            onBack={() => {
              clearHoverCloseTimer();
              setUsageOpen(false);
              setUsagePinned(false);
              window.requestAnimationFrame(() => usageTriggerRef.current?.focus());
            }}
          />
        ) : (
          <>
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
            {!capabilities || (loading && models.length === 0) ? (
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

            {!isCodex && (
              <div className="agent-model-popover-footer">
                <button
                  ref={usageTriggerRef}
                  type="button"
                  className="agent-model-usage-trigger"
                  aria-expanded={usageOpen}
                  data-open={usageOpen ? 'true' : undefined}
                  onMouseEnter={() => {
                    clearHoverCloseTimer();
                    setUsageOpen(true);
                  }}
                  onClick={() => {
                    clearHoverCloseTimer();
                    if (usageOpen && usagePinned) {
                      setUsageOpen(false);
                      setUsagePinned(false);
                    } else {
                      setUsageOpen(true);
                      setUsagePinned(true);
                    }
                  }}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Gauge size={13.5} className="shrink-0" aria-hidden="true" />
                    <span className="truncate">查看额度</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {usageLoading ? (
                      <RefreshCw size={11.5} className="animate-spin text-[var(--ink-muted)]" />
                    ) : quotaSummary ? (
                      <span className="agy-usage-mini-badge" data-level={quotaSummary.level}>
                        {Math.round(quotaSummary.minRemainingPercent)}%
                      </span>
                    ) : null}
                    <ChevronRight size={13} className="text-[var(--ink-muted)]" aria-hidden="true" />
                  </span>
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {showSideFlyout && (
        <div
          className="agy-usage-flyout"
          data-side={flyoutSide}
          onMouseEnter={clearHoverCloseTimer}
          onMouseLeave={scheduleHoverClose}
        >
          <AgyUsageCard
            usage={usage}
            loading={usageLoading}
            error={usageError}
            activeModelName={activeModel?.name}
            activeModelValue={activeId}
            variant="popover"
            onRefresh={() => (onLoadUsage ? onLoadUsage(true) : undefined)}
          />
        </div>
      )}
    </div>
  );

  const triggerTitle = isCodex
    ? `选择 @codex 模型 · ${activeId || '默认'}${effort ? ` (${effort})` : ''}`
    : quotaSummary
      ? `选择 @agy ACP 模型 · ${quotaSummary.tooltip}`
      : '选择 @agy ACP 模型';

  return (
    <div ref={wrapRef} className="reasoning-popover-wrap min-w-0">
      {SUPPORTS_POPOVER ? (
        <div
          ref={popoverRef}
          id={popoverId}
          {...({ popover: 'auto' } as Record<string, string>)}
          className="agent-model-popover-layer"
          data-agent={agent}
          style={popoverStyle}
          aria-label={`${label} 模型与额度`}
        >
          {cardContent}
        </div>
      ) : (
        open && (
          <div
            className="agent-model-popover-layer agent-model-popover-fallback"
            data-agent={agent}
            aria-label={`${label} 模型与额度`}
          >
            {cardContent}
          </div>
        )
      )}

      <button
        ref={triggerRef}
        type="button"
        className="model-chip"
        aria-expanded={open}
        aria-controls={SUPPORTS_POPOVER ? popoverId : undefined}
        title={triggerTitle}
        style={triggerStyle}
        onClick={() => {
          setSaveError('');
          if (!SUPPORTS_POPOVER) {
            setOpen((prev) => {
              const next = !prev;
              if (!next) {
                clearHoverCloseTimer();
                setUsageOpen(false);
                setUsagePinned(false);
                autoFetchGuardRef.current = false;
              }
              return next;
            });
          }
        }}
        {...nativeTriggerAttrs}
      >
        <span className="truncate">{chipLabel}</span>
        {!isCodex && (
          <Gauge
            size={13}
            className="agy-quota-chip-icon"
            data-level={quotaSummary?.level ?? 'idle'}
            aria-hidden="true"
          />
        )}
        <ChevronDown size={13} />
      </button>
    </div>
  );
}
