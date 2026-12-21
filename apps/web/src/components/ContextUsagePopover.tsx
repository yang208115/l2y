import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { AgentContextAnalysis, AgentKind, RoomContextAnalysis } from '@l2y/shared';
import { getRoomContext, previewDraftContext } from '../api/client.js';
import { formatContextPercent, formatContextTokens } from '../format.js';
import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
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

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) void fetchContext();
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cn(
              'inline-flex h-7 items-center gap-[5px] rounded-[7px] bg-transparent px-2 text-[12px] font-[550] tabular-nums text-ink-secondary',
              'hover:bg-subtle hover:text-ink-primary data-[open=true]:bg-subtle data-[open=true]:text-ink-primary',
            )}
            data-level={triggerLevel}
            data-open={open ? 'true' : undefined}
            aria-label={triggerTitle}
            title={triggerTitle}
          />
        }
      >
        <svg
          className="shrink-0"
          width="15"
          height="15"
          viewBox="0 0 16 16"
          aria-hidden="true"
        >
          <circle
            className="fill-none stroke-[light-dark(rgba(43,35,25,0.16),rgba(255,255,255,0.16))] [stroke-width:2]"
            cx="8"
            cy="8"
            r={RING_RADIUS}
          />
          <circle
            className={cn(
              'fill-none [stroke-linecap:round] [stroke-width:2] transition-[stroke-dashoffset,stroke] duration-200',
              triggerLevel === 'warn'
                ? 'stroke-warn'
                : triggerLevel === 'danger'
                  ? 'stroke-danger'
                  : 'stroke-[light-dark(#52525b,#d4d4d8)]',
            )}
            cx="8"
            cy="8"
            r={RING_RADIUS}
            transform="rotate(-90 8 8)"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={strokeOffset}
          />
        </svg>
        <span
          className={cn(
            'leading-none',
            triggerLevel === 'warn' && 'text-warn',
            triggerLevel === 'danger' && 'text-danger',
          )}
        >
          {triggerLabelText}
        </span>
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="end"
        sideOffset={10}
        aria-label="上下文占用分析"
        className="w-auto max-w-[calc(100vw-24px)] gap-0 rounded-none border-0 bg-transparent p-0 text-ink-primary shadow-none ring-0"
      >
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
                  setOpen(false);
                  onOpenSessionStats();
                }
              : undefined
          }
        />
      </PopoverContent>
    </Popover>
  );
}
