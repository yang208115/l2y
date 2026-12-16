import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
} from 'react';
import type { AgentContextAnalysis, AgentKind, RoomContextAnalysis } from '@l2y/shared';
import { getRoomContext, previewDraftContext } from '../api/client.js';
import { formatContextPercent, formatContextTokens } from '../format.js';
import { ContextBreakdownCard } from './ContextBreakdownCard.js';

interface ContextUsagePopoverProps {
  roomId?: string;
  workspacePath: string;
  personaId?: string;
  activeAgent: AgentKind;
  participants: readonly AgentKind[];
  refreshSeq: number;
  onOpenSessionStats?: () => void;
}

const SUPPORTS_POPOVER =
  typeof HTMLElement !== 'undefined' && Object.hasOwn(HTMLElement.prototype, 'popover');

const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function ContextUsagePopover({
  roomId,
  workspacePath,
  personaId,
  activeAgent,
  participants,
  refreshSeq,
  onOpenSessionStats,
}: ContextUsagePopoverProps) {
  const rawId = useId();
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const popoverId = `ctx-popover-${safeId}`;
  const anchorName = `--ctx-trigger-${safeId}`;

  const wrapRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const reqSeqRef = useRef(0);
  const lastFetchAtRef = useRef(0);

  const [open, setOpen] = useState(false);
  const [viewAgent, setViewAgent] = useState<AgentKind>(activeAgent);
  const [roomContext, setRoomContext] = useState<RoomContextAnalysis | null>(null);
  const [draftContext, setDraftContext] = useState<AgentContextAnalysis | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setRoomContext(null);
    setDraftContext(null);
    setError('');
  }, [roomId]);

  useEffect(() => {
    if (!open) {
      setViewAgent(activeAgent);
    }
  }, [activeAgent, open]);

  const fetchContext = useCallback(async () => {
    const reqId = ++reqSeqRef.current;
    lastFetchAtRef.current = Date.now();
    setLoading(true);
    setError('');
    try {
      if (roomId) {
        const next = await getRoomContext(roomId);
        if (reqId === reqSeqRef.current) {
          setRoomContext(next);
          setDraftContext(null);
        }
      } else {
        const next = await previewDraftContext({ workspacePath, personaId });
        if (reqId === reqSeqRef.current) {
          setDraftContext(next);
          setRoomContext(null);
        }
      }
    } catch (err) {
      if (reqId === reqSeqRef.current) {
        setError(err instanceof Error ? err.message : '读取上下文占用失败');
      }
    } finally {
      if (reqId === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [roomId, workspacePath, personaId]);

  // Immediate fetch when room, workspace, or persona changes
  useEffect(() => {
    void fetchContext();
  }, [fetchContext]);

  // Throttled live refresh while streaming / when messages or usage change
  useEffect(() => {
    if (refreshSeq === 0) return;
    const elapsed = Date.now() - lastFetchAtRef.current;
    const waitMs = elapsed >= 1200 ? 120 : 1200 - elapsed;
    const timer = window.setTimeout(() => {
      void fetchContext();
    }, waitMs);
    return () => window.clearTimeout(timer);
  }, [refreshSeq, fetchContext]);

  // Sync open state with native Popover API toggle events
  useEffect(() => {
    if (!SUPPORTS_POPOVER) return;
    const el = popoverRef.current;
    if (!el) return;
    const onToggle = (event: Event) => {
      const toggleEvent = event as ToggleEvent;
      const isNowOpen = toggleEvent.newState === 'open';
      setOpen(isNowOpen);
      if (isNowOpen) {
        void fetchContext();
      }
    };
    el.addEventListener('toggle', onToggle);
    return () => el.removeEventListener('toggle', onToggle);
  }, [fetchContext]);

  // Fallback outside click / Escape close when native popover is unsupported
  useEffect(() => {
    if (SUPPORTS_POPOVER || !open) return;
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

  function closePopover() {
    if (SUPPORTS_POPOVER) {
      const el = popoverRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
      el?.hidePopover?.();
    } else {
      setOpen(false);
    }
  }

  const activeAnalysis: AgentContextAnalysis | null = roomId
    ? (roomContext?.agents[activeAgent] ?? null)
    : activeAgent === 'personal'
      ? draftContext
      : null;

  const displayedAnalysis: AgentContextAnalysis | null = roomId
    ? (roomContext?.agents[viewAgent] ?? null)
    : viewAgent === 'personal'
      ? draftContext
      : {
          agent: viewAgent,
          hasData: false,
          isEstimate: false,
          source: 'none',
          usedTokens: 0,
          categories: [],
          note: `发送消息并调用 @${viewAgent} 后将显示上下文占用`,
        };

  const triggerPct = activeAnalysis?.hasData ? activeAnalysis.usedPercent : undefined;
  const triggerLevel =
    triggerPct === undefined
      ? 'idle'
      : triggerPct >= 85
        ? 'danger'
        : triggerPct >= 65
          ? 'warn'
          : 'ok';
  const strokeOffset =
    triggerPct !== undefined
      ? RING_CIRCUMFERENCE * (1 - Math.min(100, Math.max(0, triggerPct)) / 100)
      : RING_CIRCUMFERENCE;

  const triggerLabelText = !activeAnalysis?.hasData
    ? '--'
    : triggerPct !== undefined
      ? formatContextPercent(triggerPct)
      : formatContextTokens(activeAnalysis.usedTokens);

  const triggerTitle = activeAnalysis?.hasData
    ? triggerPct !== undefined
      ? `@${activeAgent} 上下文占用 ${formatContextPercent(triggerPct)} (${formatContextTokens(activeAnalysis.usedTokens)} / ${formatContextTokens(activeAnalysis.contextWindow ?? 0)})`
      : `@${activeAgent} 上下文已使用 ${formatContextTokens(activeAnalysis.usedTokens)} tokens`
    : `查看 @${activeAgent} 上下文占用分析`;

  const nativeTriggerAttrs = SUPPORTS_POPOVER
    ? ({ popoverTarget: popoverId } as ButtonHTMLAttributes<HTMLButtonElement>)
    : {};

  const triggerStyle = SUPPORTS_POPOVER
    ? ({ anchorName } as CSSProperties)
    : undefined;

  const popoverStyle = SUPPORTS_POPOVER
    ? ({ positionAnchor: anchorName } as CSSProperties)
    : undefined;

  const cardNode = (
    <ContextBreakdownCard
      analysis={displayedAnalysis}
      allAgents={roomId ? roomContext?.agents : undefined}
      participants={participants}
      selectedAgent={viewAgent}
      onSelectAgent={setViewAgent}
      loading={loading}
      error={error}
      onRefresh={() => void fetchContext()}
      onOpenSessionStats={
        onOpenSessionStats
          ? () => {
              closePopover();
              onOpenSessionStats();
            }
          : undefined
      }
    />
  );

  return (
    <div ref={wrapRef} className="context-popover-wrap">
      {SUPPORTS_POPOVER ? (
        <div
          ref={popoverRef}
          id={popoverId}
          {...({ popover: 'auto' } as Record<string, string>)}
          className="context-popover"
          style={popoverStyle}
          aria-label="上下文占用分析"
        >
          {cardNode}
        </div>
      ) : (
        open && (
          <div className="context-popover context-popover-fallback" role="region" aria-label="上下文占用分析">
            {cardNode}
          </div>
        )
      )}

      <button
        type="button"
        className="context-trigger-btn"
        data-level={triggerLevel}
        data-open={open ? 'true' : undefined}
        aria-expanded={open}
        aria-controls={SUPPORTS_POPOVER ? popoverId : undefined}
        aria-label={triggerTitle}
        title={triggerTitle}
        style={triggerStyle}
        onClick={
          SUPPORTS_POPOVER
            ? undefined
            : () => {
                setOpen((prev) => {
                  const next = !prev;
                  if (next) void fetchContext();
                  return next;
                });
              }
        }
        {...nativeTriggerAttrs}
      >
        <svg
          className="context-ring"
          width="15"
          height="15"
          viewBox="0 0 16 16"
          aria-hidden="true"
        >
          <circle className="context-ring-track" cx="8" cy="8" r={RING_RADIUS} />
          <circle
            className="context-ring-fill"
            cx="8"
            cy="8"
            r={RING_RADIUS}
            transform="rotate(-90 8 8)"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={strokeOffset}
          />
        </svg>
        <span className="context-trigger-text">{triggerLabelText}</span>
      </button>
    </div>
  );
}
