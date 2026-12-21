import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage, StreamingDraft } from '@l2y/shared';
import { groupMessagesIntoTurns } from '../TurnJumpRail.js';
import { checkScrollTargetGroupSupport, scrollContainerToAsync } from './helpers.js';

export function useTimelineScroll({
  messages,
  streaming,
  jumpToTurnRequest,
}: {
  messages: ChatMessage[];
  streaming: StreamingDraft | null;
  jumpToTurnRequest?: { turnId: string; seq: number };
}) {
  const timelineRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const [away, setAway] = useState(false);

  const supportsScrollTargetGroup = useMemo(checkScrollTargetGroupSupport, []);
  const turns = useMemo(() => groupMessagesIntoTurns(messages), [messages]);
  const [visibleTurnIds, setVisibleTurnIds] = useState<Set<string>>(() => new Set());
  const [activeTurnId, setActiveTurnId] = useState<string | undefined>(() => turns[turns.length - 1]?.id);
  const [highlightedTurnId, setHighlightedTurnId] = useState<string | undefined>(undefined);
  const sectionRefs = useRef<Map<string, HTMLElement>>(new Map());
  const highlightTimerRef = useRef<number | undefined>(undefined);
  const scrollOpIdRef = useRef(0);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== undefined) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (turns.length === 0) {
      setVisibleTurnIds(new Set());
      setActiveTurnId(undefined);
      return;
    }
    setActiveTurnId((prev) => (prev && turns.some((t) => t.id === prev) ? prev : turns[turns.length - 1].id));
  }, [turns]);

  useEffect(() => {
    const el = timelineRef.current;
    if (!el || turns.length === 0) return;

    const getNativeCurrentId = (): string | undefined => {
      if (!supportsScrollTargetGroup) return undefined;
      const wrap = el.closest('.timeline-wrap');
      return wrap?.querySelector<HTMLElement>('.turn-rail-ticks a:target-current')?.dataset.turnId;
    };

    const visibleMap = new Map<string, boolean>();
    const syncVisibility = () => {
      const nextVisible = new Set<string>();
      for (const turn of turns) {
        if (visibleMap.get(turn.id)) nextVisible.add(turn.id);
      }
      setVisibleTurnIds(nextVisible);

      const nativeId = getNativeCurrentId();
      if (nativeId) {
        setActiveTurnId(nativeId);
        return;
      }

      const firstVisible = turns.find((t) => nextVisible.has(t.id));
      if (firstVisible) {
        setActiveTurnId(firstVisible.id);
        return;
      }

      const rootTop = el.getBoundingClientRect().top;
      let closestId: string | undefined;
      let closestDist = Infinity;
      for (const turn of turns) {
        const node = sectionRefs.current.get(turn.id);
        if (!node) continue;
        const dist = Math.abs(node.getBoundingClientRect().top - rootTop);
        if (dist < closestDist) {
          closestDist = dist;
          closestId = turn.id;
        }
      }
      if (closestId) setActiveTurnId(closestId);
    };

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.turnId;
          if (id) visibleMap.set(id, entry.isIntersecting);
        }
        syncVisibility();
      },
      { root: el, threshold: [0, 0.1, 0.5] },
    );

    for (const turn of turns) {
      const node = sectionRefs.current.get(turn.id);
      if (node) observer.observe(node);
    }

    const handleScrollEnd = () => {
      const nativeId = getNativeCurrentId();
      if (nativeId) {
        setActiveTurnId(nativeId);
      }
    };

    let rafId: number | undefined;
    if (supportsScrollTargetGroup) {
      el.addEventListener('scrollend', handleScrollEnd);
      rafId = window.requestAnimationFrame(handleScrollEnd);
    }

    return () => {
      observer.disconnect();
      if (rafId !== undefined) {
        window.cancelAnimationFrame(rafId);
      }
      if (supportsScrollTargetGroup) {
        el.removeEventListener('scrollend', handleScrollEnd);
      }
    };
  }, [supportsScrollTargetGroup, turns]);

  useLayoutEffect(() => {
    const el = timelineRef.current;
    if (el && followRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, streaming]);

  const handleScroll = useCallback((el: HTMLElement) => {
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    followRef.current = atBottom;
    setAway(!atBottom);
  }, []);

  const jumpToLatest = useCallback(() => {
    const el = timelineRef.current;
    if (!el) return;
    followRef.current = true;
    setAway(false);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);

  const jumpToTurn = useCallback(async (turnId: string, anchorId: string) => {
    const el = timelineRef.current;
    const target = sectionRefs.current.get(turnId) ?? document.getElementById(anchorId);
    if (!el || !target) return;

    const opId = ++scrollOpIdRef.current;
    followRef.current = false;
    setHighlightedTurnId(undefined);
    const targetTop = Math.max(
      0,
      target.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - 20,
    );
    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    setAway(maxScrollTop - targetTop >= 64);
    setActiveTurnId(turnId);

    const reducedMotion =
      typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    await scrollContainerToAsync(el, {
      top: targetTop,
      behavior: reducedMotion ? 'auto' : 'smooth',
    });
    if (opId !== scrollOpIdRef.current) return;

    target.focus({ preventScroll: true });

    if (highlightTimerRef.current !== undefined) {
      window.clearTimeout(highlightTimerRef.current);
    }
    setHighlightedTurnId(turnId);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedTurnId(undefined);
      highlightTimerRef.current = undefined;
    }, 1200);
  }, []);

  useEffect(() => {
    if (!jumpToTurnRequest) return;
    const found = turns.find((t) => t.id === jumpToTurnRequest.turnId);
    if (found) {
      void jumpToTurn(found.id, found.anchorId);
    }
  }, [jumpToTurnRequest?.seq, jumpToTurnRequest?.turnId, turns, jumpToTurn]);

  return {
    timelineRef,
    sectionRefs,
    turns,
    visibleTurnIds,
    activeTurnId,
    highlightedTurnId,
    supportsScrollTargetGroup,
    away,
    handleScroll,
    jumpToLatest,
    jumpToTurn,
  };
}
