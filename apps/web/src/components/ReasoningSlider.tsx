import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { ChevronRight, RotateCcw, Zap } from 'lucide-react';
import { REASONING_SLIDER_STOPS, reasoningEffortLabel } from '../reasoning.js';

export interface ReasoningStop {
  value: string;
  label: string;
}

interface ReasoningSliderProps {
  effort?: string;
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
  stops = REASONING_SLIDER_STOPS,
  modelName,
  disabled,
  onChange,
  onOpenModelSettings,
}: ReasoningSliderProps) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);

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

  const stopCount = stops.length;
  const maxIndex = Math.max(1, stopCount - 1);
  const committedIndex = effort ? stops.findIndex((stop) => stop.value === effort) : -1;
  const activeIndex = draggingIndex ?? committedIndex;
  const displayValue = draggingIndex !== null ? (stops[draggingIndex]?.value ?? '') : (effort ?? '');
  const displayLabel = displayValue
    ? (stops.find((stop) => stop.value === displayValue)?.label ?? reasoningEffortLabel(displayValue))
    : 'Default';
  const isUltra = displayValue === 'ultra';

  async function commitEffort(next: string) {
    if (saving || disabled) return;
    if ((effort ?? '') === next) return;
    setSaving(true);
    try {
      await onChange(next);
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
    <div ref={wrapRef} className="reasoning-popover-wrap">
      {open && (
        <div className="reasoning-popover" role="dialog" aria-label="Reasoning effort">
          <div className="reasoning-popover-header">
            <button
              type="button"
              className="reasoning-icon-btn"
              title={`Fastest (${stops[0]?.label ?? 'Low'})`}
              aria-label="Set lowest reasoning effort"
              disabled={disabled || saving || stopCount === 0}
              onClick={() => stops[0] && void commitEffort(stops[0].value)}
            >
              <Zap size={16} />
            </button>

            <div className="reasoning-popover-center">
              <div
                className="reasoning-popover-title"
                data-default={!displayValue}
                data-ultra={isUltra}
              >
                {displayLabel}
              </div>
              <button
                type="button"
                className="reasoning-model-btn"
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
              className="reasoning-icon-btn"
              title="Reset to Default"
              aria-label="Reset reasoning effort to Default"
              disabled={disabled || saving || !displayValue}
              onClick={() => void commitEffort('')}
            >
              <RotateCcw size={16} />
            </button>
          </div>

          <div
            ref={trackRef}
            className="reasoning-track"
            role="slider"
            tabIndex={0}
            aria-label="Reasoning effort"
            aria-valuemin={0}
            aria-valuemax={stopCount - 1}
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
                className="reasoning-track-fill"
                data-ultra={isUltra}
                style={{ width: `calc(36px + (100% - 36px) * ${ratio})` }}
              >
                {isUltra && (
                  <div className="reasoning-stars" aria-hidden="true">
                    {ULTRA_STARS.map((star, idx) => (
                      <span
                        key={idx}
                        className="reasoning-star"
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
                    className="reasoning-dot"
                    data-filled={activeIndex >= 0 && idx < activeIndex}
                    data-hidden={idx === activeIndex}
                    style={{ left: `calc(18px + (100% - 36px) * ${posRatio})` }}
                    title={stop.label}
                  />
                );
              })}

            {activeIndex >= 0 && (
              <span
                className="reasoning-thumb"
                style={{ left: `calc(18px + (100% - 36px) * ${ratio})` }}
              />
            )}
          </div>
        </div>
      )}

      <button
        type="button"
        className="reasoning-chip"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-active={Boolean(effort)}
        data-ultra={effort === 'ultra'}
        disabled={disabled}
        title="Reasoning effort"
        onClick={() => setOpen((prev) => !prev)}
      >
        <Zap size={13} />
        <span>{displayLabel}</span>
      </button>
    </div>
  );
}
