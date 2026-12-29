import type { PausedHandoff, PausedHandoffReason } from '@l2y/shared';
import { ArrowRight, Pause, Play, X } from 'lucide-react';

const AGENT_SHORT_LABELS: Record<'personal' | 'codex' | 'agy', string> = {
  personal: 'Personal',
  codex: 'Codex',
  agy: 'AGY',
};

function formatPausedHandoffReason(reason: PausedHandoffReason): string {
  switch (reason) {
    case 'queue':
      return '主人排队消息优先';
    case 'steer':
      return '主人引导优先';
    case 'stagnation':
      return '连续多轮无代码改动，已自动刹车';
    case 'uncertain':
    default:
      return '待确认投递';
  }
}

interface PausedHandoffBarProps {
  pausedHandoffs: PausedHandoff[];
  busy: boolean;
  queuedCount: number;
  acting: boolean;
  onResume: (sourceTaskId: string) => void;
  onDiscard: (sourceTaskId: string) => void;
}

export function PausedHandoffBar({
  pausedHandoffs,
  busy,
  queuedCount,
  acting,
  onResume,
  onDiscard,
}: PausedHandoffBarProps) {
  if (pausedHandoffs.length === 0) {
    return null;
  }

  const first = pausedHandoffs[0];
  const blocked = acting || busy || queuedCount > 0;
  const isStagnation = first.reason === 'stagnation';

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border bg-[color-mix(in_srgb,var(--warn-soft)_55%,var(--bg-surface))] px-[22px] py-2 text-[12.5px] max-[780px]:px-3.5"
      role="region"
      aria-label="已暂停的 Agent 接力"
    >
      <div className="flex min-w-0 flex-[1_1_320px] flex-wrap items-center gap-2">
        <span
          className="inline-flex items-center gap-[5px] rounded-full bg-warn-soft px-[9px] py-[3px] text-[11.5px] font-semibold text-warn"
          data-reason={first.reason}
        >
          <Pause size={12} aria-hidden="true" />
          <span>{isStagnation ? '接力已自动刹车' : '接力已暂停'}</span>
        </span>
        <span className="inline-flex items-center gap-1 font-semibold text-ink-primary">
          @{AGENT_SHORT_LABELS[first.handoff.sourceAgent]}
          <ArrowRight size={12} aria-hidden="true" />
          @{AGENT_SHORT_LABELS[first.handoff.targetAgent]}
          {pausedHandoffs.length > 1 ? ` (+${pausedHandoffs.length - 1})` : ''}
        </span>
        <span className="text-[12px] text-ink-secondary">
          原因：{formatPausedHandoffReason(first.reason)}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-[6px]">
        <button
          type="button"
          className="btn-primary min-h-7 px-[10px] py-1 text-[12px]"
          disabled={blocked}
          title={
            busy || queuedCount > 0
              ? '当前房间正忙或有待发排队消息，请稍后再恢复接力'
              : '恢复暂停的接力任务'
          }
          onClick={() => onResume(first.handoff.sourceTaskId)}
        >
          <Play size={13} aria-hidden="true" />
          <span>恢复接力</span>
        </button>
        <button
          type="button"
          className="btn-secondary min-h-7 px-[10px] py-1 text-[12px]"
          disabled={acting}
          onClick={() => onDiscard(first.handoff.sourceTaskId)}
        >
          <X size={13} aria-hidden="true" />
          <span>忽略</span>
        </button>
      </div>
    </div>
  );
}
