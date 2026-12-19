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
    <section className="btw-card" aria-label="/btw 旁路问答">
      <div className="btw-card-header">
        <div className="flex min-w-0 items-center gap-2">
          <span className="btw-badge">/btw</span>
          <span className="agent-tag shrink-0" data-agent={btw.agent}>
            @{btw.agent}
          </span>
          <span className="inline-flex items-center gap-1.5 text-[11.5px] text-[var(--ink-muted)]">
            {btw.status === 'running' && <span className="btw-status-dot" aria-hidden="true" />}
            <span>{STATUS_LABEL[btw.status]}</span>
          </span>
        </div>

        <div className="flex items-center gap-1">
          {btw.status === 'running' && onCancel && (
            <button
              type="button"
              className="icon-btn !h-6 !w-6"
              title="停止 /btw"
              aria-label="停止旁路问答"
              onClick={() => void onCancel()}
            >
              <Square size={11} fill="currentColor" />
            </button>
          )}
          {btw.answer.trim() && (
            <CopyButton targetId={answerId} ariaLabel="复制 /btw 回答" className="!h-6 !w-6" />
          )}
          {onDismiss && (
            <button
              type="button"
              className="icon-btn !h-6 !w-6"
              title="关闭 /btw 卡片"
              aria-label="关闭旁路问答"
              onClick={() => void onDismiss()}
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="btw-card-question" title={btw.question}>
        <span className="shrink-0 font-semibold text-[var(--ink-muted)]">Q:</span>
        <span className="min-w-0 flex-1 truncate">{btw.question}</span>
      </div>

      <div id={answerId} className="btw-card-body">
        {btw.error ? (
          <p className="text-[12.5px] text-[var(--danger)]">{btw.error}</p>
        ) : btw.answer.trim() ? (
          <MarkdownContent
            content={btw.answer}
            dark={dark}
            workspacePath={workspacePath}
            onPreviewLocalFile={onPreviewLocalFile}
          />
        ) : btw.status === 'running' ? (
          <p className="text-[12.5px] text-[var(--ink-muted)]">正在不打断主任务的前提下整理回答...</p>
        ) : (
          <p className="text-[12.5px] text-[var(--ink-muted)]">（无输出内容）</p>
        )}
      </div>

      <div className="btw-card-footer">
        <span>临时旁路问答 · 不打断主任务、不写入主对话历史</span>
      </div>
    </section>
  );
}
