import { useEffect, useRef, useState } from 'react';
import { Check, CheckCircle2, Copy, FileText, Languages, Loader2, RefreshCw } from 'lucide-react';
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
    <div className="plan-exit-bar">
      <span className="plan-exit-badge">
        <CheckCircle2 size={14} aria-hidden="true" />
        <span>退出计划模式</span>
      </span>
      {hasPlan ? (
        <button
          type="button"
          className="plan-exit-view-btn"
          title={title ? `查看计划：${title}` : '查看完整计划'}
          onClick={onOpenPlan}
        >
          <FileText size={13} aria-hidden="true" />
          <span>点击查看计划</span>
        </button>
      ) : (
        <span className="plan-exit-empty">暂无计划内容</span>
      )}
      {translating && (
        <span className="plan-exit-badge-sub" role="status">
          <Loader2 size={12} className="spin" aria-hidden="true" />
          <span>翻译中...</span>
        </span>
      )}
      {!translating && translatedPlan && (
        <span className="plan-exit-badge-sub" data-done="true">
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
    <div className="plan-modal-actions">
      {translatedPlan && (
        <div className="trace-mode-group" role="group" aria-label="计划显示语言">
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
              className="trace-mode-btn"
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
          void navigator.clipboard.writeText(activeText).then(() => setCopied(true)).catch(() => {});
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
      <div className="plan-modal-body">
        {combinedError && (
          <div role="alert" className="trace-error mb-3">
            {combinedError}
          </div>
        )}

        {effectiveMode === 'bilingual' && translatedPlan ? (
          <div className="plan-modal-bilingual">
            <div className="plan-modal-pane">
              <div className="plan-modal-pane-label">译文</div>
              <MarkdownContent
                content={translatedPlan}
                dark={dark}
                workspacePath={workspacePath}
                onPreviewLocalFile={onPreviewLocalFile}
              />
            </div>
            <div className="plan-modal-pane">
              <div className="plan-modal-pane-label">原文</div>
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
