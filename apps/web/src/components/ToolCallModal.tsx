import { useEffect, useState } from 'react';
import { isShellToolName, parseSubagentToolCallId, type StreamingToolCall } from '@l2y/shared';
import { Check, ChevronRight, Copy, WrapText } from 'lucide-react';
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
    <div className="tool-call-modal-actions">
      <button
        type="button"
        className="btn-secondary shrink-0"
        aria-pressed={wrap}
        title={wrap ? '切换为横向滚动不换行' : '切换为自动换行'}
        onClick={() => setWrap((prev) => !prev)}
      >
        <WrapText size={14} aria-hidden="true" />
        <span>{wrap ? '已换行' : '不换行'}</span>
      </button>

      <button
        type="button"
        className="btn-secondary shrink-0"
        autoFocus
        disabled={!displayInput.trim()}
        onClick={() => {
          void navigator.clipboard.writeText(displayInput).then(() => setCopied(true)).catch(() => {});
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
      <div className="tool-call-modal-body">
        {description && (
          <div className="tool-modal-desc">
            <span className="tool-modal-desc-label">任务说明</span>
            <span>{description}</span>
          </div>
        )}

        {isLegacyTruncated && (
          <div className="tool-modal-note">
            该历史调用记录仅保存了 240 字符摘要，未留存完整原始参数；新调用及已持久化原始帧的历史记录会展示完整内容。
          </div>
        )}

        <div className="tool-modal-block">
          <div className="tool-modal-block-head">
            <span>{isCommand ? 'Shell 命令' : '调用参数'}</span>
            <span className="tool-modal-stats">
              {lineCount} 行 · {displayInput.length.toLocaleString()} 字符
            </span>
          </div>
          <pre
            className="tool-modal-pre"
            data-wrap={wrap ? 'true' : 'false'}
            tabIndex={0}
          >
            <code>{displayInput || '(无输入参数)'}</code>
          </pre>
        </div>

        {call.outputSummary && (
          <details className="tool-modal-output">
            <summary>
              <ChevronRight size={13} className="tool-modal-output-chevron" aria-hidden="true" />
              <span>执行输出</span>
              <span className="tool-modal-stats">
                {outputLineCount} 行 · {call.outputSummary.length.toLocaleString()} 字符
              </span>
            </summary>
            <div className="tool-modal-output-wrap">
              <pre
                className="tool-modal-pre"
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
