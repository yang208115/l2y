import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type {
  AgyCapabilities,
  AgyModelOption,
  AgyUsageSnapshot,
  CodexCapabilities,
} from '@l2y/shared';
import { Check, ChevronDown, ChevronRight, Gauge, RefreshCw } from 'lucide-react';
import { summarizeAgyQuota } from '../agyUsage.js';
import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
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

  const [open, setOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [usagePinned, setUsagePinned] = useState(false);
  const [flyoutSide, setFlyoutSide] = useState<FlyoutSide>('right');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');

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
    autoFetchGuardRef.current = false;
    setOpen(false);
  };

  // Focus selected option on open and intercept Escape when the AGY usage subview is open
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
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.cancelAnimationFrame(focusTimer);
      window.removeEventListener('keydown', handleKeyDown, true);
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

  const showInlineUsage = !isCodex && usageOpen && flyoutSide === 'inline';
  const showSideFlyout = !isCodex && usageOpen && flyoutSide !== 'inline';

  const triggerTitle = isCodex
    ? `选择 @codex 模型 · ${activeId || '默认'}${effort ? ` (${effort})` : ''}`
    : quotaSummary
      ? `选择 @agy ACP 模型 · ${quotaSummary.tooltip}`
      : '选择 @agy ACP 模型';

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setSaveError('');
        } else {
          clearHoverCloseTimer();
          setUsageOpen(false);
          setUsagePinned(false);
          autoFetchGuardRef.current = false;
        }
      }}
    >
      <PopoverTrigger
        render={
          <button
            ref={triggerRef}
            type="button"
            className="inline-flex h-7 max-w-[240px] min-w-0 items-center gap-[7px] rounded-[7px] px-[9px] text-[12px] text-ink-secondary hover:bg-subtle hover:text-ink-primary aria-expanded:bg-subtle aria-expanded:text-ink-primary @max-[600px]/chatcol:h-[26px] @max-[600px]/chatcol:gap-1 @max-[600px]/chatcol:px-1.5 max-[640px]:h-[26px] max-[640px]:gap-1 max-[640px]:px-1.5"
            title={triggerTitle}
          />
        }
      >
        <span className="truncate">{chipLabel}</span>
        {!isCodex && (
          <Gauge
            size={13}
            className={cn(
              'shrink-0 @max-[600px]/chatcol:hidden max-[640px]:hidden',
              quotaSummary?.level === 'ok'
                ? 'text-good'
                : quotaSummary?.level === 'warn'
                  ? 'text-warn'
                  : quotaSummary?.level === 'danger'
                    ? 'text-danger'
                    : 'text-ink-muted',
            )}
            aria-hidden="true"
          />
        )}
        <ChevronDown size={13} className="shrink-0" />
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="end"
        sideOffset={10}
        aria-label={`${label} 模型与额度`}
        className="w-auto max-w-[calc(100vw-24px)] gap-0 overflow-visible rounded-none border-0 bg-transparent p-0 text-ink-primary shadow-none ring-0"
      >
        <div
          className="relative flex items-end"
          onMouseLeave={scheduleHoverClose}
        >
          <div
            ref={cardRef}
            className="relative flex w-[min(268px,calc(100vw-32px))] flex-col overflow-hidden rounded-[14px] border border-[light-dark(rgba(43,35,25,0.12),rgba(255,255,255,0.1))] bg-[light-dark(#fffdf9,#252422)] shadow-l2y-dialog focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
            data-agent={agent}
            tabIndex={-1}
            aria-label={`${label} 模型`}
          >
            {showInlineUsage ? (
              <AgyUsageCard
                usage={usage}
                tier={!isCodex ? capabilities?.tier : undefined}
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
                <div className="flex items-center justify-between border-b border-border py-2 pr-2.5 pl-3">
                  <span className="text-[12.5px] font-semibold text-ink-primary">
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
                  <div role="alert" className="px-3 py-2.5 text-[12px] break-words text-danger">
                    {error}
                  </div>
                )}
                {!capabilities || (loading && models.length === 0) ? (
                  <div className="px-3 py-3 text-[12px] text-ink-muted">
                    正在读取 {label} 可用模型…
                  </div>
                ) : models.length === 0 && !error ? (
                  <div className="px-3 py-3 text-[12px] text-ink-muted">
                    未找到可用模型，请刷新重试
                  </div>
                ) : null}
                {capabilities && (isCodex || models.length > 0) && (
                  <div className="flex max-h-[240px] flex-col gap-0.5 overflow-y-auto p-1" role="listbox" aria-label="可用模型">
                    {isCodex && (
                      <button
                        type="button"
                        role="option"
                        aria-selected={!capabilities.selectedModel}
                        className={cn(
                          'w-full shrink-0 justify-start rounded-[8px] px-[9px] py-[7px] text-left text-[12.5px] text-ink-primary hover:bg-subtle',
                          !capabilities.selectedModel && 'bg-codex-soft font-semibold text-codex hover:bg-codex-soft',
                        )}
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
                      const effortCount = 'thoughtLevels' in model
                        ? model.thoughtLevels.length
                        : model.supportedReasoningEfforts?.length ?? 0;
                      return (
                        <button
                          key={model.value}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          className={cn(
                            'w-full shrink-0 justify-start rounded-[8px] px-[9px] py-[7px] text-left text-[12.5px] text-ink-primary hover:bg-subtle',
                            selected && (isCodex
                              ? 'bg-codex-soft font-semibold text-codex hover:bg-codex-soft'
                              : 'bg-agy-soft font-semibold text-agy hover:bg-agy-soft'),
                          )}
                          title={model.value}
                          disabled={saving || loading}
                          onClick={() => void pick(model.value)}
                        >
                          <span className="min-w-0 flex-1 truncate">{model.name}</span>
                          {effortCount > 0 && (
                            <span className="text-[11px] text-ink-muted">
                              {effortCount}档
                            </span>
                          )}
                          {selected && <Check size={13} className="shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                )}

                {!isCodex && (
                  <div className="border-t border-border bg-[light-dark(rgba(43,35,25,0.02),rgba(255,255,255,0.02))] p-1">
                    <button
                      ref={usageTriggerRef}
                      type="button"
                      className="w-full justify-between gap-2 rounded-[8px] px-[9px] py-[7px] text-left text-[12.5px] font-medium text-ink-primary hover:bg-subtle data-[open=true]:bg-subtle"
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
                          <RefreshCw size={11.5} className="animate-spin text-ink-muted" />
                        ) : quotaSummary ? (
                          <span
                            className={cn(
                              'text-[11px] leading-none font-semibold tabular-nums',
                              quotaSummary.level === 'warn'
                                ? 'text-warn'
                                : quotaSummary.level === 'danger'
                                  ? 'text-danger'
                                  : 'text-good',
                            )}
                          >
                            {Math.round(quotaSummary.minRemainingPercent)}%
                          </span>
                        ) : null}
                        <ChevronRight size={13} className="text-ink-muted" aria-hidden="true" />
                      </span>
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          {showSideFlyout && (
            <div
              className={cn(
                'absolute bottom-0 z-[2] w-[296px] overflow-hidden rounded-[14px] border border-[light-dark(rgba(43,35,25,0.12),rgba(255,255,255,0.1))] bg-[light-dark(#fffdf9,#252422)] shadow-l2y-dialog',
                flyoutSide === 'right' ? 'left-[calc(100%+8px)]' : 'right-[calc(100%+8px)]',
              )}
              onMouseEnter={clearHoverCloseTimer}
              onMouseLeave={scheduleHoverClose}
            >
              <AgyUsageCard
                usage={usage}
                tier={!isCodex ? capabilities?.tier : undefined}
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
      </PopoverContent>
    </Popover>
  );
}
