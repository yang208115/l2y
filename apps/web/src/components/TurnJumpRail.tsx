import { useEffect, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent } from 'react';
import type { AgentKind, ChatMessage } from '@l2y/shared';
import { cn } from '@/lib/utils';
import { formatClockTime } from '../format.js';

export interface ConversationTurn {
  id: string;
  anchorId: string;
  index: number;
  title: string;
  createdAt: number;
  agents: AgentKind[];
  items: Array<{ message: ChatMessage; flatIndex: number }>;
}

function isReplyAgent(senderType: ChatMessage['senderType']): senderType is AgentKind {
  return senderType === 'personal' || senderType === 'codex' || senderType === 'agy';
}

function summarizeTurnTitle(message: ChatMessage): string {
  const collapsed = message.content.replace(/\s+/g, ' ').trim();
  if (message.senderType === 'external') {
    return collapsed ? `[外部] ${message.senderName}: ${collapsed}` : `[外部] ${message.senderName}`;
  }
  if (collapsed) return collapsed;
  if (message.senderType === 'system') return '系统消息';
  if (message.senderType === 'user') return '（空消息）';
  return '助手回复';
}

export function groupMessagesIntoTurns(messages: ChatMessage[]): ConversationTurn[] {
  const turns: ConversationTurn[] = [];

  for (let flatIndex = 0; flatIndex < messages.length; flatIndex++) {
    const message = messages[flatIndex];
    const current = turns[turns.length - 1];

    if (message.senderType === 'user' || message.senderType === 'external' || !current) {
      const safeId = message.id.replace(/[^a-zA-Z0-9_-]/g, '_');
      turns.push({
        id: message.id,
        anchorId: `turn-${safeId}`,
        index: turns.length + 1,
        title: summarizeTurnTitle(message),
        createdAt: message.createdAt,
        agents: isReplyAgent(message.senderType) ? [message.senderType] : [],
        items: [{ message, flatIndex }],
      });
    } else {
      current.items.push({ message, flatIndex });
      if (isReplyAgent(message.senderType) && !current.agents.includes(message.senderType)) {
        current.agents.push(message.senderType);
      }
    }
  }

  return turns;
}

interface TurnJumpRailProps {
  turns: ConversationTurn[];
  visibleTurnIds: Set<string>;
  activeTurnId?: string;
  useFallbackActiveClass?: boolean;
  onJump: (turnId: string, anchorId: string) => void;
}

export function TurnJumpRail({
  turns,
  visibleTurnIds,
  activeTurnId,
  useFallbackActiveClass = true,
  onJump,
}: TurnJumpRailProps) {
  const [open, setOpen] = useState(false);
  const railRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | undefined>(undefined);

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
  };

  useEffect(() => clearCloseTimer, []);

  useEffect(() => {
    if (!open) return;
    const onOutsidePointer = (e: PointerEvent) => {
      if (railRef.current && !railRef.current.contains(e.target as Node)) {
        clearCloseTimer();
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', onOutsidePointer);
    return () => window.removeEventListener('pointerdown', onOutsidePointer);
  }, [open]);

  useEffect(() => {
    if (!open || !activeTurnId || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(activeTurnId)}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [open, activeTurnId]);

  if (turns.length === 0) return null;

  const openPanel = () => {
    clearCloseTimer();
    setOpen(true);
  };

  const scheduleClosePanel = () => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
      closeTimerRef.current = undefined;
    }, 150);
  };

  const handleBlur = (e: FocusEvent<HTMLElement>) => {
    const next = e.relatedTarget as Node | null;
    if (!next || !railRef.current?.contains(next)) {
      scheduleClosePanel();
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Escape' && open) {
      e.stopPropagation();
      clearCloseTimer();
      setOpen(false);
      if (document.activeElement instanceof HTMLElement && railRef.current?.contains(document.activeElement)) {
        document.activeElement.blur();
      }
    }
  };

  return (
    <nav
      ref={railRef}
      className="group/rail absolute left-3 top-1/2 z-[4] flex max-h-[calc(100%-40px)] -translate-y-1/2 items-center @max-[639px]/timeline:hidden"
      aria-label="会话快速跳转"
      data-open={open ? 'true' : 'false'}
      onPointerEnter={openPanel}
      onPointerLeave={scheduleClosePanel}
      onFocus={openPanel}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
    >
      <div className="turn-rail-ticks flex max-h-[calc(100%-16px)] flex-col items-start gap-0.5 overflow-y-auto py-2 pl-1 pr-1.5 [scroll-target-group:auto] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {turns.map((turn) => {
          const isActive = turn.id === activeTurnId;
          const isVisible = visibleTurnIds.has(turn.id);
          return (
            <a
              key={turn.id}
              href={`#${turn.anchorId}`}
              className={cn(
                'group/tick inline-flex h-3 w-[26px] shrink-0 items-center justify-start rounded-[6px] px-0.5 no-underline [&:is(:target-current,.target-current)>span]:w-4 [&:is(:target-current,.target-current)>span]:bg-ink-primary',
                isActive && useFallbackActiveClass && 'target-current',
              )}
              data-turn-id={turn.id}
              data-visible={isVisible ? 'true' : 'false'}
              aria-current={isActive ? 'true' : undefined}
              aria-label={`跳转到第 ${turn.index} 轮：${turn.title}`}
              onClick={(e) => {
                e.preventDefault();
                onJump(turn.id, turn.anchorId);
              }}
            >
              <span
                className="block h-[2.5px] w-3 rounded-full bg-[color-mix(in_srgb,var(--ink-muted)_42%,transparent)] group-hover/tick:w-[18px] group-hover/tick:bg-brand group-focus-visible/tick:w-[18px] group-focus-visible/tick:bg-brand group-data-[visible=true]/tick:w-3.5 group-data-[visible=true]/tick:bg-[color-mix(in_srgb,var(--ink-primary)_78%,transparent)] motion-safe:transition-[width,background-color] motion-safe:duration-[160ms] motion-safe:ease-[ease]"
                aria-hidden="true"
              />
            </a>
          );
        })}
      </div>

      <div
        className="pointer-events-none invisible absolute left-full top-1/2 z-[5] -translate-x-1 -translate-y-1/2 pl-2 opacity-0 group-data-[open=true]/rail:pointer-events-auto group-data-[open=true]/rail:visible group-data-[open=true]/rail:translate-x-0 group-data-[open=true]/rail:opacity-100 motion-safe:transition-[opacity,transform,visibility] motion-safe:duration-[160ms] motion-safe:ease-[ease]"
        aria-hidden={!open}
      >
        <div className="flex w-[min(296px,calc(100cqi-56px))] flex-col overflow-hidden rounded-[12px] border border-border bg-surface shadow-l2y-composer">
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-[11.5px] font-semibold text-ink-muted">
            <span>会话跳转</span>
            <span className="rounded-full bg-subtle px-[7px] py-[1px] text-[11px] font-[550] tabular-nums text-ink-secondary">
              {turns.length} 轮
            </span>
          </div>
          <div
            ref={listRef}
            className="flex max-h-[min(56vh,380px)] flex-col gap-0.5 overflow-y-auto p-[5px] [scroll-target-group:auto]"
          >
            {turns.map((turn) => {
              const isActive = turn.id === activeTurnId;
              const isVisible = visibleTurnIds.has(turn.id);
              return (
                <a
                  key={turn.id}
                  href={`#${turn.anchorId}`}
                  tabIndex={open ? 0 : -1}
                  className={cn(
                    "relative flex items-start gap-2 rounded-[8px] px-[9px] py-[7px] pl-[11px] text-ink-secondary no-underline hover:bg-subtle hover:text-ink-primary data-[visible=true]:text-ink-primary [&:is(:target-current,.target-current)]:bg-brand-soft [&:is(:target-current,.target-current)]:font-semibold [&:is(:target-current,.target-current)]:text-ink-primary [&:is(:target-current,.target-current)]:before:absolute [&:is(:target-current,.target-current)]:before:bottom-[7px] [&:is(:target-current,.target-current)]:before:left-0.5 [&:is(:target-current,.target-current)]:before:top-[7px] [&:is(:target-current,.target-current)]:before:w-[3px] [&:is(:target-current,.target-current)]:before:rounded-full [&:is(:target-current,.target-current)]:before:bg-brand [&:is(:target-current,.target-current)]:before:content-[''] [&:is(:target-current,.target-current)>[data-jump-index]]:text-brand-ink",
                    isActive && useFallbackActiveClass && 'target-current',
                  )}
                  data-turn-id={turn.id}
                  data-visible={isVisible ? 'true' : 'false'}
                  aria-current={isActive ? 'true' : undefined}
                  onClick={(e) => {
                    e.preventDefault();
                    onJump(turn.id, turn.anchorId);
                    clearCloseTimer();
                    setOpen(false);
                  }}
                >
                  <span
                    data-jump-index=""
                    className="min-w-[18px] shrink-0 text-[11px] leading-[1.55] tabular-nums text-ink-muted"
                  >
                    {turn.index}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="line-clamp-2 text-[12.5px] leading-[1.4]">{turn.title}</span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-[11px] font-[450] tabular-nums text-ink-muted">
                      <span>{formatClockTime(turn.createdAt)}</span>
                      {turn.agents.length > 0 && (
                        <span className="inline-flex items-center gap-1" aria-hidden="true">
                          {turn.agents.map((agent) => (
                            <span
                              key={agent}
                              className="size-[7px] rounded-full data-[agent=agy]:bg-agy data-[agent=codex]:bg-codex data-[agent=personal]:bg-brand"
                              data-agent={agent}
                            />
                          ))}
                        </span>
                      )}
                    </span>
                  </span>
                </a>
              );
            })}
          </div>
        </div>
      </div>
    </nav>
  );
}
