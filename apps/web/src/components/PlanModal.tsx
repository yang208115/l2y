import { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  ChevronRight,
  Compass,
  Copy,
  FileText,
  Languages,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { copyTextToClipboard } from '../lib/clipboard.js';
import type { ParsedLocalFileUrl } from '../localFileUrl.js';
import { MarkdownContent, type LocalFilePreviewOutcome } from './MarkdownContent.js';
import { Modal } from './Modal.js';

export interface ActivePlanLocator {
  toolCallId: string;
  messageId?: string;
  taskId?: string;
  fallbackPlan: string;
  fallbackTranslatedPlan?: string;
}

export function extractPlanTitle(plan: string): string | undefined {
  const firstLine = plan
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0)
    ?.trim();
  if (!firstLine) return undefined;
  const heading = /^#{1,3}\s+(.+)$/.exec(firstLine);
  if (!heading) return undefined;
  const cleaned = heading[1]
    .replace(/^Plan:\s*/i, '')
    .replace(/[*_`~]/g, '')
    .trim()
    .slice(0, 120);
  return cleaned || undefined;
}

export function PlanEnterBar({
  reason,
  dark,
  workspacePath,
  onPreviewLocalFile,
}: {
  reason: string;
  dark: boolean;
  workspacePath?: string;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
}) {
  const trimmed = reason.trim();
  if (!trimmed) {
    return (
      <div className="my-1.5 mb-2.5 inline-flex flex-wrap items-center gap-2 rounded-[10px] border border-border bg-subtle py-[5px] px-2.5 text-[12.5px] text-ink-secondary">
        <span className="inline-flex items-center gap-1.5 font-[550] text-ink-primary [&_svg]:shrink-0 [&_svg]:text-agy">
          <Compass size={14} aria-hidden="true" />
          <span>进入计划模式</span>
        </span>
      </div>
    );
  }

  return (
    <details className="group/plan-enter my-1.5 mb-2.5 text-[12.5px]">
      <summary className="inline-flex cursor-pointer list-none flex-wrap items-center gap-2 rounded-[10px] border border-border bg-subtle py-[5px] pr-2 pl-2.5 text-ink-secondary transition-colors duration-150 hover:border-border-strong hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand [&::-webkit-details-marker]:hidden">
        <span className="inline-flex items-center gap-1.5 font-[550] text-ink-primary [&_svg]:shrink-0 [&_svg]:text-agy">
          <Compass size={14} aria-hidden="true" />
          <span>进入计划模式</span>
        </span>
        <span className="text-[12px] text-ink-muted">规划原因</span>
        <ChevronRight
          size={13}
          className="text-ink-muted transition-transform duration-150 group-open/plan-enter:rotate-90"
          aria-hidden="true"
        />
      </summary>
      <div className="mt-1.5 rounded-[10px] border border-border border-l-[2.5px] border-l-agy bg-surface px-3.5 py-2.5 text-[13px] text-ink-secondary [&_.markdown>*:first-child]:mt-0 [&_.markdown>*:last-child]:mb-0">
        <MarkdownContent
          content={trimmed}
          dark={dark}
          workspacePath={workspacePath}
          onPreviewLocalFile={onPreviewLocalFile}
        />
      </div>
    </details>
  );
}

export function PlanExitBar({
  plan,
  translatedPlan,
  translating = false,
  onOpenPlan,
}: {
  plan: string;
  translatedPlan?: string;
  translating?: boolean;
  onOpenPlan: () => void;
}) {
  const title = extractPlanTitle(translatedPlan || plan);
  const hasPlan = plan.trim().length > 0;

  return (
    <div className="my-1.5 mb-3 inline-flex flex-wrap items-center gap-2 rounded-[10px] border border-border bg-subtle py-[5px] pr-[7px] pl-2.5 text-[12.5px] text-ink-secondary">
      <span className="inline-flex items-center gap-1.5 font-[550] text-ink-primary [&_svg]:shrink-0 [&_svg]:text-agy">
        <CheckCircle2 size={14} aria-hidden="true" />
        <span>退出计划模式</span>
      </span>
      {hasPlan ? (
        <button
          type="button"
          className="inline-flex items-center gap-[5px] rounded-[7px] border border-border-strong bg-surface px-2.5 py-[3px] text-[12px] font-[550] text-brand-ink transition-colors duration-150 hover:border-brand hover:bg-brand-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
          title={title ? `查看计划：${title}` : '查看完整计划'}
          onClick={onOpenPlan}
        >
          <FileText size={13} aria-hidden="true" />
          <span>点击查看计划</span>
        </button>
      ) : (
        <span className="text-[12px] text-ink-muted">暂无计划内容</span>
      )}
      {translating && (
        <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-[7px] py-0.5 text-[11px] font-medium text-ink-muted" role="status">
          <Loader2 size={12} className="spin" aria-hidden="true" />
          <span>翻译中...</span>
        </span>
      )}
      {!translating && translatedPlan && (
        <span className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-[7px] py-0.5 text-[11px] font-medium text-brand-ink" data-done="true">
          <Languages size={12} aria-hidden="true" />
          <span>已译</span>
        </span>
      )}
    </div>
  );
}

type PlanViewMode = 'translated' | 'original' | 'bilingual';

export function PlanModal({
  plan,
  translatedPlan,
  translating = false,
  translationError,
  canTranslate = false,
  onTranslate,
  onPreviewLocalFile,
  workspacePath,
  dark,
  onClose,
}: {
  plan: string;
  translatedPlan?: string;
  translating?: boolean;
  translationError?: string;
  canTranslate?: boolean;
  onTranslate?: () => Promise<void>;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
  workspacePath?: string;
  dark: boolean;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [localError, setLocalError] = useState('');
  const [manualTranslating, setManualTranslating] = useState(false);
  const [mode, setMode] = useState<PlanViewMode>(() => (translatedPlan ? 'translated' : 'original'));
  const userPickedModeRef = useRef(false);
  const prevHasTranslationRef = useRef(Boolean(translatedPlan));

  useEffect(() => {
    const hasTranslation = Boolean(translatedPlan);
    if (!prevHasTranslationRef.current && hasTranslation && !userPickedModeRef.current) {
      setMode('translated');
    } else if (!hasTranslation && mode !== 'original') {
      setMode('original');
    }
    prevHasTranslationRef.current = hasTranslation;
  }, [translatedPlan, mode]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const effectiveMode: PlanViewMode = translatedPlan ? mode : 'original';
  const activeText =
    effectiveMode === 'translated' && translatedPlan
      ? translatedPlan
      : effectiveMode === 'bilingual' && translatedPlan
        ? `${translatedPlan}\n\n---\n\n${plan}`
        : plan;

  const title =
    effectiveMode === 'original'
      ? extractPlanTitle(plan) || '执行计划'
      : extractPlanTitle(translatedPlan || plan) || '执行计划';

  const isBusy = translating || manualTranslating;
  const combinedError = localError || translationError;

  async function triggerTranslate() {
    if (!onTranslate || isBusy) return;
    setLocalError('');
    setManualTranslating(true);
    try {
      await onTranslate();
      userPickedModeRef.current = false;
      setMode('translated');
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : '翻译计划失败');
    } finally {
      setManualTranslating(false);
    }
  }

  const headerActions = (
    <div className="flex flex-wrap items-center gap-2">
      {translatedPlan && (
        <div
          className="inline-flex items-center rounded-[7px] border border-border bg-subtle p-0.5"
          role="group"
          aria-label="计划显示语言"
        >
          {(
            [
              ['translated', '译文'],
              ['original', '原文'],
              ['bilingual', '双语'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="rounded-[5px] px-2 py-0.5 text-[11.5px] font-medium text-ink-muted transition-colors duration-150 aria-pressed:bg-surface aria-pressed:text-ink-primary aria-pressed:shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
              aria-pressed={effectiveMode === value}
              onClick={() => {
                userPickedModeRef.current = true;
                setMode(value);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {(canTranslate || Boolean(translatedPlan)) && onTranslate && plan.trim().length > 0 && (
        <button
          type="button"
          className="btn-secondary shrink-0"
          disabled={isBusy}
          onClick={() => void triggerTranslate()}
        >
          {isBusy ? (
            <Loader2 size={14} className="spin" />
          ) : translatedPlan ? (
            <RefreshCw size={13} />
          ) : (
            <Languages size={14} />
          )}
          <span>{isBusy ? '翻译中...' : translatedPlan ? '重新翻译' : '翻译计划'}</span>
        </button>
      )}

      <button
        type="button"
        className="btn-secondary shrink-0"
        disabled={!activeText.trim()}
        onClick={() => {
          void copyTextToClipboard(activeText).then((ok) => {
            if (ok) setCopied(true);
          });
        }}
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
        <span>{copied ? '已复制' : effectiveMode === 'translated' ? '复制译文' : '复制计划'}</span>
      </button>
    </div>
  );

  return (
    <Modal
      title={title}
      subtitle="退出计划模式 · 完整计划"
      className={effectiveMode === 'bilingual' ? 'plan-modal plan-modal-wide' : 'plan-modal'}
      onClose={onClose}
      headerExtra={headerActions}
    >
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pt-1 pr-1 pb-6">
        {combinedError && (
          <div
            role="alert"
            className="mb-3 rounded-[7px] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-2.5 py-1.5 text-[12px] text-danger"
          >
            {combinedError}
          </div>
        )}

        {effectiveMode === 'bilingual' && translatedPlan ? (
          <div className="grid grid-cols-1 gap-4 min-[820px]:grid-cols-2 min-[820px]:items-start">
            <div className="min-w-0 rounded-[10px] border border-border bg-surface px-3.5 py-3">
              <div className="mb-2 border-b border-border pb-1.5 text-[11.5px] font-semibold text-ink-muted">译文</div>
              <MarkdownContent
                content={translatedPlan}
                dark={dark}
                workspacePath={workspacePath}
                onPreviewLocalFile={onPreviewLocalFile}
              />
            </div>
            <div className="min-w-0 rounded-[10px] border border-border bg-surface px-3.5 py-3">
              <div className="mb-2 border-b border-border pb-1.5 text-[11.5px] font-semibold text-ink-muted">原文</div>
              <MarkdownContent
                content={plan}
                dark={dark}
                workspacePath={workspacePath}
                onPreviewLocalFile={onPreviewLocalFile}
              />
            </div>
          </div>
        ) : (
          <MarkdownContent
            content={activeText}
            dark={dark}
            workspacePath={workspacePath}
            onPreviewLocalFile={onPreviewLocalFile}
          />
        )}
      </div>
    </Modal>
  );
}
