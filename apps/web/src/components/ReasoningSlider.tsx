import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { ChevronRight, RotateCcw, Zap } from 'lucide-react';
import { REASONING_SLIDER_STOPS, reasoningEffortLabel } from '../reasoning.js';
import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

export interface ReasoningStop {
  value: string;
  label: string;
}

interface ReasoningSliderProps {
  effort?: string;
  defaultEffort?: string;
  stops?: ReadonlyArray<ReasoningStop>;
  modelName: string;
  disabled?: boolean;
  onChange: (effort: string) => Promise<void>;
  onOpenModelSettings: () => void;
}

const ULTRA_STARS: ReadonlyArray<{ left: string; top: string; size: number }> = [
  { left: '8%', top: '54%', size: 3 },
  { left: '13%', top: '62%', size: 2.5 },
  { left: '17%', top: '42%', size: 3 },
  { left: '29%', top: '46%', size: 3 },
  { left: '41%', top: '55%', size: 3 },
  { left: '47%', top: '38%', size: 2.5 },
  { left: '51%', top: '58%', size: 3 },
  { left: '57%', top: '52%', size: 3 },
  { left: '71%', top: '60%', size: 3.5 },
  { left: '84%', top: '42%', size: 3 },
];

export function ReasoningSlider({
  effort,
  defaultEffort,
  stops = REASONING_SLIDER_STOPS,
  modelName,
  disabled,
  onChange,
  onOpenModelSettings,
}: ReasoningSliderProps) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);

  const stopCount = stops.length;
  const maxIndex = Math.max(1, stopCount - 1);
  const currentEffort = effort || defaultEffort || '';
  const committedIndex = stops.findIndex((stop) => stop.value === currentEffort);
  const activeIndex = draggingIndex ?? committedIndex;
  const displayValue = draggingIndex !== null ? (stops[draggingIndex]?.value ?? '') : currentEffort;
  const displayLabel = displayValue
    ? (stops.find((stop) => stop.value === displayValue)?.label ?? reasoningEffortLabel(displayValue))
    : 'Default';
  const isUltra = displayValue === 'ultra';

  async function commitEffort(next: string) {
    if (saving || disabled) return;
    setSaveError('');
    if ((effort ?? '') === next) return;
    setSaving(true);
    try {
      await onChange(next);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : '思考强度保存失败，请重试');
    } finally {
      setSaving(false);
    }
  }

  function indexFromClientX(clientX: number): number {
    if (stopCount <= 1) return 0;
    const track = trackRef.current;
    if (!track) return 0;
    const rect = track.getBoundingClientRect();
    const pad = 18;
    const usableWidth = Math.max(1, rect.width - pad * 2);
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left - pad) / usableWidth));
    return Math.round(ratio * maxIndex);
  }

  function handlePointerDown(event: PointerEvent<HTMLDivElement>) {
    if (disabled || saving || stopCount === 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDraggingIndex(indexFromClientX(event.clientX));
  }

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    if (draggingIndex === null) return;
    setDraggingIndex(indexFromClientX(event.clientX));
  }

  function handlePointerUp(event: PointerEvent<HTMLDivElement>) {
    if (draggingIndex === null) return;
    const finalIndex = indexFromClientX(event.clientX);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDraggingIndex(null);
    const stop = stops[finalIndex];
    if (stop) void commitEffort(stop.value);
  }

  function handlePointerCancel() {
    setDraggingIndex(null);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (disabled || saving || stopCount === 0) return;
    const baseIndex = activeIndex >= 0 ? activeIndex : Math.min(1, maxIndex);
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      event.preventDefault();
      const nextIndex = activeIndex < 0 ? 0 : Math.max(0, baseIndex - 1);
      void commitEffort(stops[nextIndex].value);
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      event.preventDefault();
      const nextIndex = activeIndex < 0 ? 0 : Math.min(stopCount - 1, baseIndex + 1);
      void commitEffort(stops[nextIndex].value);
    } else if (event.key === 'Home') {
      event.preventDefault();
      void commitEffort(stops[0].value);
    } else if (event.key === 'End') {
      event.preventDefault();
      void commitEffort(stops[stopCount - 1].value);
    } else if (event.key === 'Backspace' || event.key === 'Delete') {
      event.preventDefault();
      void commitEffort('');
    }
  }

  const ratio = activeIndex >= 0 ? (stopCount <= 1 ? 1 : activeIndex / maxIndex) : 0;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cn(
              'inline-flex h-7 shrink-0 items-center gap-[5px] rounded-[7px] px-[9px] text-[12px] font-medium text-ink-secondary transition-[background-color,color] duration-150 @max-[600px]/chatcol:size-[26px] @max-[600px]/chatcol:justify-center @max-[600px]/chatcol:px-0 max-[640px]:size-[26px] max-[640px]:justify-center max-[640px]:px-0',
              'hover:bg-subtle hover:text-ink-primary aria-expanded:bg-subtle aria-expanded:text-ink-primary',
              Boolean(effort) && effort !== 'ultra' && 'bg-[color-mix(in_srgb,#0a84ff_14%,transparent)] text-[light-dark(#0066cc,#58a6ff)] hover:bg-[color-mix(in_srgb,#0a84ff_14%,transparent)]',
              effort === 'ultra' && 'bg-[color-mix(in_srgb,#8b5cf6_16%,transparent)] text-[light-dark(#6d28d9,#b18bff)] hover:bg-[color-mix(in_srgb,#8b5cf6_16%,transparent)]',
            )}
            data-active={Boolean(effort)}
            data-ultra={effort === 'ultra'}
            disabled={disabled}
            aria-label={`思考强度：${displayLabel}`}
            title={defaultEffort && !effort ? `跟随默认思考强度（${displayLabel}）` : `思考强度：${displayLabel}`}
          />
        }
      >
        <Zap size={13} />
        <span className="@max-[600px]/chatcol:hidden max-[640px]:hidden">{displayLabel}</span>
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="end"
        sideOffset={10}
        aria-label="Reasoning effort"
        className="w-auto gap-0 rounded-none border-0 bg-transparent p-0 text-ink-primary shadow-none ring-0"
      >
        <div className="flex w-[280px] flex-col gap-3 rounded-[18px] border border-[light-dark(rgba(43,35,25,0.12),rgba(255,255,255,0.1))] bg-[light-dark(#fffdf9,#252422)] px-3.5 pt-3 pb-3.5 shadow-l2y-dialog">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              className="size-[30px] shrink-0 rounded-[9px] text-ink-muted hover:bg-subtle hover:text-ink-primary"
              title={`Fastest (${stops[0]?.label ?? 'Low'})`}
              aria-label="Set lowest reasoning effort"
              disabled={disabled || saving || stopCount === 0}
              onClick={() => stops[0] && void commitEffort(stops[0].value)}
            >
              <Zap size={16} />
            </button>

            <div className="flex min-w-0 flex-1 flex-col items-center gap-px text-center">
              <div
                className={cn(
                  'text-[15px] leading-[1.25] font-[650]',
                  !displayValue
                    ? 'text-ink-primary'
                    : isUltra
                      ? 'text-[light-dark(#7c3aed,#9d6bff)]'
                      : 'text-[light-dark(#007aff,#52a8ff)]',
                )}
              >
                {displayLabel}
              </div>
              <button
                type="button"
                className="inline-flex max-w-full items-center gap-0.5 rounded-[6px] px-1.5 py-px text-[12.5px] text-ink-secondary hover:bg-subtle hover:text-ink-primary"
                onClick={() => {
                  setOpen(false);
                  onOpenModelSettings();
                }}
                title="Change model settings"
              >
                {isUltra ? (
                  <span className="truncate">Uses quota faster</span>
                ) : (
                  <>
                    <span className="truncate">{modelName}</span>
                    <ChevronRight size={13} />
                  </>
                )}
              </button>
            </div>

            <button
              type="button"
              className="size-[30px] shrink-0 rounded-[9px] text-ink-muted hover:bg-subtle hover:text-ink-primary"
              title="Reset to Default"
              aria-label="Reset reasoning effort to Default"
              disabled={disabled || saving || !effort}
              onClick={() => void commitEffort('')}
            >
              <RotateCcw size={16} />
            </button>
          </div>

          <div
            ref={trackRef}
            hidden={stopCount === 0}
            className="relative h-9 cursor-pointer touch-none overflow-hidden rounded-full bg-[light-dark(#ebe5da,#3e3c38)] select-none"
            role="slider"
            tabIndex={0}
            aria-label="Reasoning effort"
            aria-valuemin={0}
            aria-valuemax={Math.max(0, stopCount - 1)}
            aria-valuenow={activeIndex >= 0 ? activeIndex : undefined}
            aria-valuetext={displayLabel}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerCancel}
            onKeyDown={handleKeyDown}
          >
            {activeIndex >= 0 && (
              <div
                className={cn(
                  'pointer-events-none absolute inset-y-0 left-0 overflow-hidden rounded-full transition-[width] duration-[80ms] ease-linear',
                  isUltra
                    ? 'bg-[linear-gradient(90deg,#0a74ff_0%,#5856f5_48%,#a66bff_100%)]'
                    : 'bg-[#0a84ff]',
                )}
                style={{ width: `calc(36px + (100% - 36px) * ${ratio})` }}
              >
                {isUltra && (
                  <div className="pointer-events-none absolute inset-0" aria-hidden="true">
                    {ULTRA_STARS.map((star, idx) => (
                      <span
                        key={idx}
                        className="absolute -translate-x-1/2 -translate-y-1/2 rounded-full bg-white/88 shadow-[0_0_6px_rgba(255,255,255,0.9)]"
                        style={{ left: star.left, top: star.top, width: star.size, height: star.size }}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            {!isUltra &&
              stops.map((stop, idx) => {
                const posRatio = stopCount <= 1 ? 1 : idx / maxIndex;
                return (
                  <span
                    key={stop.value}
                    className={cn(
                      'pointer-events-none absolute top-1/2 size-[5px] -translate-x-1/2 -translate-y-1/2 rounded-full',
                      activeIndex >= 0 && idx < activeIndex
                        ? 'bg-white/58'
                        : 'bg-[light-dark(rgba(43,35,25,0.28),rgba(255,255,255,0.34))]',
                      idx === activeIndex && 'opacity-0',
                    )}
                    style={{ left: `calc(18px + (100% - 36px) * ${posRatio})` }}
                    title={stop.label}
                  />
                );
              })}

            {activeIndex >= 0 && (
              <span
                className="pointer-events-none absolute top-0.5 size-8 -translate-x-1/2 rounded-full bg-white shadow-[0_2px_8px_rgba(0,0,0,0.28)] transition-[left] duration-[80ms] ease-linear"
                style={{ left: `calc(18px + (100% - 36px) * ${ratio})` }}
              />
            )}
          </div>
          {stopCount === 0 && <p className="text-xs text-ink-muted">暂无可选档位，仍可重置为默认值。</p>}
          {saveError && <p className="text-xs text-danger" role="alert">{saveError}</p>}
        </div>
      </PopoverContent>
    </Popover>
  );
}
