import { useEffect, useState } from 'react';
import { isShellToolName, parseSubagentToolCallId, type StreamingToolCall } from '@l2y/shared';
import { Check, ChevronRight, Copy, WrapText } from 'lucide-react';
import { copyTextToClipboard } from '../lib/clipboard.js';
import { Modal } from './Modal.js';

export interface ActiveToolCallLocator {
  toolCallId: string;
  messageId?: string;
  taskId?: string;
  fallback: StreamingToolCall;
}

function seconds(ms: number) {
  return `${Math.max(0, ms / 1000).toFixed(1)}s`;
}

function toolStatusLabel(status: string): string {
  if (status === 'running') return '运行中';
  if (status === 'completed') return '已完成';
  if (status === 'error') return '出错';
  return status;
}

function extractCommandDescription(call: StreamingToolCall): string | undefined {
  if (!call.inputSummary || !call.inputDetail) return undefined;
  const sepIdx = call.inputSummary.indexOf(' · ');
  if (sepIdx <= 0) return undefined;
  const summaryPrefix = call.inputSummary.slice(0, sepIdx).trim();
  const summaryCmdPrefix = call.inputSummary
    .slice(sepIdx + 3)
    .replace(/…$/, '')
    .trim();
  const compactDetail = call.inputDetail.replace(/\s+/g, ' ').trim();
  if (!summaryPrefix || !summaryCmdPrefix || !compactDetail.startsWith(summaryCmdPrefix)) {
    return undefined;
  }
  return summaryPrefix;
}

export function ToolCallModal({
  call,
  liveNow,
  onClose,
}: {
  call: StreamingToolCall;
  liveNow?: number;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [tickNow, setTickNow] = useState(Date.now);

  useEffect(() => {
    if (call.status !== 'running' || call.startedAt === undefined || liveNow !== undefined) return;
    const timer = window.setInterval(() => setTickNow(Date.now()), 200);
    return () => window.clearInterval(timer);
  }, [call.status, call.startedAt, liveNow]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const isCommand = isShellToolName(call.toolName);
  const displayInput = call.inputDetail ?? call.inputSummary ?? '';
  const description = extractCommandDescription(call);
  const isLegacyTruncated =
    !call.inputDetail
    && Boolean(call.inputSummary && call.inputSummary.length >= 239 && call.inputSummary.endsWith('…'));

  const effectiveNow = liveNow ?? tickNow;
  const elapsedMs =
    call.startedAt !== undefined
      ? call.finishedAt !== undefined
        ? Math.max(0, call.finishedAt - call.startedAt)
        : Math.max(0, effectiveNow - call.startedAt)
      : undefined;

  const lineCount = displayInput ? displayInput.split('\n').length : 0;
  const outputLineCount = call.outputSummary ? call.outputSummary.split('\n').length : 0;

  const parsedSub = parseSubagentToolCallId(call.toolCallId);
  const subLabel = call.subagent?.role || call.subagent?.typeName || parsedSub?.subagentConversationId.slice(0, 8);
  const title = isCommand ? '完整命令' : '工具调用参数';
  const subtitle = `${subLabel ? `[${subLabel}] ` : ''}${call.toolName} · ${toolStatusLabel(call.status)}${
    elapsedMs !== undefined ? ` ${seconds(elapsedMs)}` : ''
  }`;

  const headerActions = (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        className="btn-secondary shrink-0 aria-pressed:border-[color-mix(in_srgb,var(--accent)_45%,var(--border-subtle))] aria-pressed:bg-brand-soft aria-pressed:text-brand-ink"
        aria-pressed={wrap}
        title={wrap ? '切换为横向滚动不换行' : '切换为自动换行'}
        onClick={() => setWrap((prev) => !prev)}
      >
        <WrapText size={14} aria-hidden="true" />
        <span>{wrap ? '已换行' : '不换行'}</span>
      </button>

      <button
        type="button"
        className="btn-secondary shrink-0 aria-pressed:border-[color-mix(in_srgb,var(--accent)_45%,var(--border-subtle))] aria-pressed:bg-brand-soft aria-pressed:text-brand-ink"
        autoFocus
        disabled={!displayInput.trim()}
        onClick={() => {
          void copyTextToClipboard(displayInput).then((ok) => {
            if (ok) setCopied(true);
          });
        }}
      >
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        <span>{copied ? '已复制' : isCommand ? '复制命令' : '复制参数'}</span>
      </button>
    </div>
  );

  return (
    <Modal
      title={title}
      subtitle={subtitle}
      className="tool-call-modal"
      onClose={onClose}
      headerExtra={headerActions}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain pt-0.5 pr-1 pb-[22px]">
        {description && (
          <div className="flex items-baseline gap-2 rounded-[9px] border border-border bg-subtle px-3 py-2 text-[12.5px] leading-normal text-ink-secondary">
            <span className="shrink-0 text-[11px] font-semibold text-ink-muted">任务说明</span>
            <span>{description}</span>
          </div>
        )}

        {isLegacyTruncated && (
          <div className="rounded-[9px] border border-warn-border bg-warn-soft px-3 py-2 text-[12px] leading-normal text-warn">
            该历史调用记录仅保存了 240 字符摘要，未留存完整原始参数；新调用及已持久化原始帧的历史记录会展示完整内容。
          </div>
        )}

        <div className="overflow-hidden rounded-[10px] border border-border bg-canvas">
          <div className="flex items-center justify-between gap-2.5 border-b border-border bg-subtle px-3 py-[7px] text-[12px] font-semibold text-ink-secondary">
            <span>{isCommand ? 'Shell 命令' : '调用参数'}</span>
            <span className="text-[11px] font-medium text-ink-muted tabular-nums">
              {lineCount} 行 · {displayInput.length.toLocaleString()} 字符
            </span>
          </div>
          <pre
            className="m-0 max-h-[46dvh] overflow-auto bg-canvas px-3.5 py-3 text-[12.5px] leading-[1.55] text-ink-primary data-[wrap=false]:whitespace-pre data-[wrap=true]:break-words data-[wrap=true]:whitespace-pre-wrap"
            data-wrap={wrap ? 'true' : 'false'}
            tabIndex={0}
          >
            <code>{displayInput || '(无输入参数)'}</code>
          </pre>
        </div>

        {call.outputSummary && (
          <details className="group overflow-hidden rounded-[10px] border border-border bg-canvas">
            <summary className="flex list-none items-center gap-1.5 bg-subtle px-3 py-2 text-[12px] font-semibold text-ink-secondary hover:bg-hover hover:text-ink-primary [&::-webkit-details-marker]:hidden">
              <ChevronRight
                size={13}
                className="shrink-0 rotate-0 text-ink-muted group-open:rotate-90 motion-safe:transition-[rotate] motion-safe:duration-[160ms]"
                aria-hidden="true"
              />
              <span>执行输出</span>
              <span className="ml-auto text-[11px] font-medium text-ink-muted tabular-nums">
                {outputLineCount} 行 · {call.outputSummary.length.toLocaleString()} 字符
              </span>
            </summary>
            <div className="border-t border-border">
              <pre
                className="m-0 max-h-[46dvh] overflow-auto bg-canvas px-3.5 py-3 text-[12.5px] leading-[1.55] text-ink-primary data-[wrap=false]:whitespace-pre data-[wrap=true]:break-words data-[wrap=true]:whitespace-pre-wrap"
                data-wrap={wrap ? 'true' : 'false'}
                tabIndex={0}
              >
                {call.outputSummary}
              </pre>
            </div>
          </details>
        )}
      </div>
    </Modal>
  );
}
