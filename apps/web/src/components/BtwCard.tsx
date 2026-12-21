import { useId } from 'react';
import type { BtwState } from '@l2y/shared';
import { Square, X } from 'lucide-react';
import { CopyButton } from './CopyButton.js';
import { MarkdownContent, type LocalFilePreviewOutcome } from './MarkdownContent.js';
import type { ParsedLocalFileUrl } from '../localFileUrl.js';

interface Props {
  btw: BtwState | null;
  dark: boolean;
  workspacePath?: string;
  onCancel?: () => Promise<void>;
  onDismiss?: () => Promise<void>;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
}

const STATUS_LABEL: Record<BtwState['status'], string> = {
  running: '旁路思考中...',
  completed: '已回答',
  cancelled: '已停止',
  failed: '回答失败',
};

/** Dismissible side-question card docked above the composer; never interrupts or pollutes the main timeline. */
export function BtwCard({ btw, dark, workspacePath, onCancel, onDismiss, onPreviewLocalFile }: Props) {
  const answerId = useId();
  if (!btw) return null;

  return (
    <section
      className="mb-2 flex flex-col overflow-hidden rounded-xl border border-[color-mix(in_srgb,var(--accent)_34%,var(--border-subtle))] bg-surface shadow-l2y-composer"
      aria-label="/btw 旁路问答"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border bg-[color-mix(in_srgb,var(--accent-soft)_36%,var(--bg-surface))] px-2.5 py-[7px]">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex items-center rounded-[6px] bg-brand-soft px-1.5 py-px font-mono text-[11px] font-bold text-brand-ink">
            /btw
          </span>
          <span className="agent-tag shrink-0" data-agent={btw.agent}>
            @{btw.agent}
          </span>
          <span className="inline-flex items-center gap-1.5 text-[11.5px] text-ink-muted">
            {btw.status === 'running' && (
              <span className="size-1.5 animate-pulse rounded-full bg-brand" aria-hidden="true" />
            )}
            <span>{STATUS_LABEL[btw.status]}</span>
          </span>
        </div>

        <div className="flex items-center gap-1">
          {btw.status === 'running' && onCancel && (
            <button
              type="button"
              className="icon-btn size-6"
              title="停止 /btw"
              aria-label="停止旁路问答"
              onClick={() => void onCancel()}
            >
              <Square size={11} fill="currentColor" />
            </button>
          )}
          {btw.answer.trim() && (
            <CopyButton targetId={answerId} ariaLabel="复制 /btw 回答" className="size-6" />
          )}
          {onDismiss && (
            <button
              type="button"
              className="icon-btn size-6"
              title="关闭 /btw 卡片"
              aria-label="关闭旁路问答"
              onClick={() => void onDismiss()}
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      <div
        className="flex items-baseline gap-1.5 border-b border-dashed border-border px-3 py-1.5 text-[12.5px] text-ink-secondary"
        title={btw.question}
      >
        <span className="shrink-0 font-semibold text-ink-muted">Q:</span>
        <span className="min-w-0 flex-1 truncate">{btw.question}</span>
      </div>

      <div
        id={answerId}
        className="max-h-[240px] overflow-y-auto px-3 py-[9px] text-[13px] leading-[1.55] text-ink-primary"
      >
        {btw.error ? (
          <p className="text-[12.5px] text-danger">{btw.error}</p>
        ) : btw.answer.trim() ? (
          <MarkdownContent
            content={btw.answer}
            dark={dark}
            workspacePath={workspacePath}
            onPreviewLocalFile={onPreviewLocalFile}
          />
        ) : btw.status === 'running' ? (
          <p className="text-[12.5px] text-ink-muted">正在不打断主任务的前提下整理回答...</p>
        ) : (
          <p className="text-[12.5px] text-ink-muted">（无输出内容）</p>
        )}
      </div>

      <div className="border-t border-border bg-[color-mix(in_srgb,var(--bg-canvas)_65%,var(--bg-surface))] px-3 py-1 text-[11px] text-ink-muted">
        <span>临时旁路问答 · 不打断主任务、不写入主对话历史</span>
      </div>
    </section>
  );
}
