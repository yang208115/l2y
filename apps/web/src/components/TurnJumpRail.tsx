import { useEffect, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent } from 'react';
import type { AgentKind, ChatMessage } from '@l2y/shared';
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
      className="turn-rail"
      aria-label="会话快速跳转"
      data-open={open ? 'true' : 'false'}
      onPointerEnter={openPanel}
      onPointerLeave={scheduleClosePanel}
      onFocus={openPanel}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
    >
      <div className="turn-rail-ticks">
        {turns.map((turn) => {
          const isActive = turn.id === activeTurnId;
          const isVisible = visibleTurnIds.has(turn.id);
          const tickClass = isActive && useFallbackActiveClass ? 'turn-tick target-current' : 'turn-tick';
          return (
            <a
              key={turn.id}
              href={`#${turn.anchorId}`}
              className={tickClass}
              data-turn-id={turn.id}
              data-visible={isVisible ? 'true' : 'false'}
              aria-current={isActive ? 'true' : undefined}
              aria-label={`跳转到第 ${turn.index} 轮：${turn.title}`}
              onClick={(e) => {
                e.preventDefault();
                onJump(turn.id, turn.anchorId);
              }}
            >
              <span className="turn-tick-bar" aria-hidden="true" />
            </a>
          );
        })}
      </div>

      <div className="turn-jump-panel" aria-hidden={!open}>
        <div className="turn-jump-card">
          <div className="turn-jump-header">
            <span>会话跳转</span>
            <span className="turn-jump-count">{turns.length} 轮</span>
          </div>
          <div ref={listRef} className="turn-jump-list">
            {turns.map((turn) => {
              const isActive = turn.id === activeTurnId;
              const isVisible = visibleTurnIds.has(turn.id);
              const itemClass =
                isActive && useFallbackActiveClass ? 'turn-jump-item target-current' : 'turn-jump-item';
              return (
                <a
                  key={turn.id}
                  href={`#${turn.anchorId}`}
                  tabIndex={open ? 0 : -1}
                  className={itemClass}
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
                  <span className="turn-jump-index">{turn.index}</span>
                  <span className="turn-jump-body">
                    <span className="turn-jump-title">{turn.title}</span>
                    <span className="turn-jump-meta">
                      <span>{formatClockTime(turn.createdAt)}</span>
                      {turn.agents.length > 0 && (
                        <span className="collab-dots" aria-hidden="true">
                          {turn.agents.map((agent) => (
                            <span key={agent} className="collab-dot" data-agent={agent} />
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
