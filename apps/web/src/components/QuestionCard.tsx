import { useState } from 'react';
import type { AskQuestionItem, AskQuestionPrompt } from '@l2y/shared';
import { Check, CheckCircle2, ChevronDown, ChevronRight, HelpCircle, Send } from 'lucide-react';
import { cn } from '@/lib/utils';

interface Props {
  prompt: AskQuestionPrompt;
  answered: boolean;
  disabled?: boolean;
  onSubmit?: (formattedAnswer: string) => Promise<void>;
}

function parseOptionLabel(raw: string): { label: string; recommended: boolean } {
  const match = /^\(Recommended\)\s*/i.exec(raw);
  if (!match) return { label: raw, recommended: false };
  return {
    label: raw.slice(match[0].length).trim() || raw,
    recommended: true,
  };
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

/**
 * Strips the fallback numbered markdown list emitted by `agy acp` when
 * structured `ask_question` metadata is already available for rendering.
 */
export function stripFallbackQuestionText(content: string, prompt: AskQuestionPrompt): string {
  if (!content.trim()) return '';
  const questionSet = new Set(prompt.questions.map((q) => normalizeText(q.question)));
  const optionSet = new Set(
    prompt.questions.flatMap((q) =>
      q.options.flatMap((opt) => {
        const clean = normalizeText(opt);
        const withoutRec = normalizeText(parseOptionLabel(opt).label);
        return [clean, withoutRec];
      }),
    ),
  );

  const kept: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (kept.length > 0 && kept[kept.length - 1] !== '') kept.push('');
      continue;
    }
    if (questionSet.has(normalizeText(trimmed))) continue;
    const optMatch = /^(?:[-*]|\d+\.)\s*(?:\[\d+\]\s*)?(.+)$/.exec(trimmed);
    if (optMatch && optionSet.has(normalizeText(optMatch[1]))) continue;
    kept.push(line);
  }

  return kept.join('\n').trim();
}

function collectQuestionAnswers(
  index: number,
  selections: Record<number, string[]>,
  customInputs: Record<number, string>,
): string[] {
  const chosen = (selections[index] ?? []).map((opt) => parseOptionLabel(opt).label);
  const custom = (customInputs[index] ?? '').trim();
  return custom ? [...chosen, custom] : chosen;
}

function formatAnswers(
  questions: AskQuestionItem[],
  selections: Record<number, string[]>,
  customInputs: Record<number, string>,
): string {
  if (questions.length === 1) {
    const answers = collectQuestionAnswers(0, selections, customInputs);
    return `关于「${questions[0].question}」：${answers.join('、')}`;
  }
  return questions
    .map((q, idx) => {
      const answers = collectQuestionAnswers(idx, selections, customInputs);
      const lines = answers.map((ans) => `  - ${ans}`).join('\n');
      return `${idx + 1}. ${q.question}\n${lines}`;
    })
    .join('\n\n');
}

export function QuestionCard({ prompt, answered, disabled = false, onSubmit }: Props) {
  const [selections, setSelections] = useState<Record<number, string[]>>({});
  const [customInputs, setCustomInputs] = useState<Record<number, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [expandedWhenAnswered, setExpandedWhenAnswered] = useState(false);

  const total = prompt.questions.length;
  const answeredCount = prompt.questions.filter(
    (_, idx) => collectQuestionAnswers(idx, selections, customInputs).length > 0,
  ).length;
  const ready = answeredCount === total;
  const locked = disabled || submitting || !onSubmit;

  function toggleOption(qIndex: number, option: string, isMultiSelect: boolean) {
    if (locked) return;
    setSelections((prev) => {
      const current = prev[qIndex] ?? [];
      if (isMultiSelect) {
        const exists = current.includes(option);
        const next = exists ? current.filter((item) => item !== option) : [...current, option];
        return { ...prev, [qIndex]: next };
      }
      const next = current[0] === option ? [] : [option];
      return { ...prev, [qIndex]: next };
    });
    if (!isMultiSelect) {
      setCustomInputs((prev) => (prev[qIndex] ? { ...prev, [qIndex]: '' } : prev));
    }
  }

  function updateCustom(qIndex: number, value: string, isMultiSelect: boolean) {
    setCustomInputs((prev) => ({ ...prev, [qIndex]: value }));
    if (!isMultiSelect && value.trim()) {
      setSelections((prev) => ((prev[qIndex]?.length ?? 0) > 0 ? { ...prev, [qIndex]: [] } : prev));
    }
  }

  async function handleSubmit() {
    if (locked || !ready || !onSubmit) return;
    setSubmitting(true);
    try {
      await onSubmit(formatAnswers(prompt.questions, selections, customInputs));
    } finally {
      setSubmitting(false);
    }
  }

  if (answered && !expandedWhenAnswered) {
    return (
      <div className="mt-2.5 rounded-[12px] border border-border bg-[color-mix(in_srgb,var(--bg-surface)_75%,transparent)] p-0 shadow-none">
        <button
          type="button"
          className="w-full justify-start rounded-[11px] px-3 py-[9px] text-[12.5px] font-medium text-ink-secondary hover:bg-hover hover:text-ink-primary"
          onClick={() => setExpandedWhenAnswered(true)}
        >
          <CheckCircle2 size={14} className="text-good" />
          <span>已回答 · 共 {total} 个问题</span>
          <span className="ml-auto inline-flex items-center gap-[3px] text-[12px] text-ink-muted">
            <span>展开查看</span>
            <ChevronRight size={13} />
          </span>
        </button>
      </div>
    );
  }

  return (
    <div
      className="mt-2.5 rounded-[12px] border border-border bg-surface px-3.5 py-3 shadow-[0_2px_10px_-4px_rgba(43,35,25,0.08)]"
      role="group"
      aria-label="交互式提问"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-brand-ink">
          <HelpCircle size={14} />
          <span>需要你的确认（{answeredCount}/{total}）</span>
        </span>
        {answered && (
          <button
            type="button"
            className="h-6 rounded-[6px] px-2 text-[11.5px] text-ink-muted hover:bg-hover hover:text-ink-primary"
            onClick={() => setExpandedWhenAnswered(false)}
          >
            <ChevronDown size={13} />
            <span>收起</span>
          </button>
        )}
      </div>

      <div className="flex flex-col gap-3.5">
        {prompt.questions.map((item, qIndex) => {
          const chosen = selections[qIndex] ?? [];
          const custom = customInputs[qIndex] ?? '';
          return (
            <fieldset key={`${prompt.toolCallId}-${qIndex}`} className="m-0 min-w-0 border-0 p-0">
              <legend className="mb-2 flex w-full items-baseline gap-2 text-[13.5px] font-semibold leading-[1.45] text-ink-primary">
                <span className="min-w-0 flex-1">{item.question}</span>
                <span className="shrink-0 rounded-full bg-subtle px-[7px] py-[1px] text-[11px] font-[550] text-ink-muted">
                  {item.options.length === 0 ? '自由输入' : item.isMultiSelect ? '多选' : '单选'}
                </span>
              </legend>

              {item.options.length > 0 && (
                <div className="flex flex-col gap-[5px]">
                  {item.options.map((rawOption) => {
                    const { label, recommended } = parseOptionLabel(rawOption);
                    const selected = chosen.includes(rawOption);
                    return (
                      <button
                        key={rawOption}
                        type="button"
                        className="group/opt w-full items-center justify-start gap-[9px] rounded-[9px] border border-border bg-[color-mix(in_srgb,var(--bg-subtle)_55%,var(--bg-surface))] px-[11px] py-2 text-left text-[13px] font-[450] text-ink-primary hover:not-disabled:border-border-strong hover:not-disabled:bg-hover data-[selected=true]:border-brand data-[selected=true]:bg-brand-soft data-[selected=true]:font-[550] data-[selected=true]:text-ink-primary [@media(pointer:coarse)]:py-2.5"
                        data-selected={selected}
                        data-multi={item.isMultiSelect}
                        aria-pressed={selected}
                        disabled={locked}
                        onClick={() => toggleOption(qIndex, rawOption, item.isMultiSelect)}
                      >
                        <span
                          className={cn(
                            'inline-flex size-4 shrink-0 items-center justify-center border-[1.5px] border-border-strong bg-surface text-on-brand transition-[border-color,background-color] duration-[140ms] ease-[ease] group-data-[selected=true]/opt:border-brand',
                            item.isMultiSelect
                              ? 'rounded-[4px] group-data-[selected=true]/opt:bg-brand'
                              : 'rounded-full',
                          )}
                          aria-hidden="true"
                        >
                          {item.isMultiSelect
                            ? selected && <Check size={11} />
                            : selected && <span className="size-2 rounded-full bg-brand" />}
                        </span>
                        <span className="min-w-0 flex-1 leading-[1.4]">{label}</span>
                        {recommended && (
                          <span className="shrink-0 rounded-full bg-good-soft px-[7px] py-[1px] text-[11px] font-semibold text-good">
                            推荐
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              <input
                type="text"
                className="mt-1.5 h-8 w-full rounded-[8px] border border-border bg-canvas px-2.5 text-[12.5px] text-ink-primary placeholder:text-ink-muted focus:border-brand focus:bg-surface focus:outline-none max-[780px]:h-9 max-[780px]:text-[16px]"
                placeholder={
                  item.options.length === 0
                    ? '请输入你的回答...'
                    : item.isMultiSelect
                      ? '其他补充（可选）...'
                      : '或输入自定义回答...'
                }
                value={custom}
                disabled={locked}
                onChange={(e) => updateCustom(qIndex, e.target.value, item.isMultiSelect)}
              />
            </fieldset>
          );
        })}
      </div>

      {onSubmit && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5 border-t border-border pt-2.5">
          <span className="text-[12px] text-ink-muted">
            {ready ? '已全部作答，可直接发送' : `还有 ${total - answeredCount} 个问题待选择`}
          </span>
          <button
            type="button"
            className="btn-primary !h-8 !px-3 text-[12.5px]"
            disabled={locked || !ready}
            onClick={() => void handleSubmit()}
          >
            <Send size={13} />
            <span>{submitting ? '发送中...' : answered ? '重新提交回答' : '提交回答'}</span>
          </button>
        </div>
      )}
    </div>
  );
}
