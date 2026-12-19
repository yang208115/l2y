import { useState } from 'react';
import type { AskQuestionItem, AskQuestionPrompt } from '@l2y/shared';
import { Check, CheckCircle2, ChevronDown, ChevronRight, HelpCircle, Send } from 'lucide-react';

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
      <div className="question-card collapsed">
        <button
          type="button"
          className="question-collapsed-toggle"
          onClick={() => setExpandedWhenAnswered(true)}
        >
          <CheckCircle2 size={14} className="text-[var(--good)]" />
          <span>已回答 · 共 {total} 个问题</span>
          <span className="question-collapsed-action">
            <span>展开查看</span>
            <ChevronRight size={13} />
          </span>
        </button>
      </div>
    );
  }

  return (
    <div className="question-card" role="group" aria-label="交互式提问">
      <div className="question-card-head">
        <span className="question-card-title">
          <HelpCircle size={14} />
          <span>需要你的确认（{answeredCount}/{total}）</span>
        </span>
        {answered && (
          <button
            type="button"
            className="question-collapse-btn"
            onClick={() => setExpandedWhenAnswered(false)}
          >
            <ChevronDown size={13} />
            <span>收起</span>
          </button>
        )}
      </div>

      <div className="question-list">
        {prompt.questions.map((item, qIndex) => {
          const chosen = selections[qIndex] ?? [];
          const custom = customInputs[qIndex] ?? '';
          return (
            <fieldset key={`${prompt.toolCallId}-${qIndex}`} className="question-block">
              <legend className="question-legend">
                <span className="question-text">{item.question}</span>
                <span className="question-mode-tag">
                  {item.options.length === 0 ? '自由输入' : item.isMultiSelect ? '多选' : '单选'}
                </span>
              </legend>

              {item.options.length > 0 && (
                <div className="question-options">
                  {item.options.map((rawOption) => {
                    const { label, recommended } = parseOptionLabel(rawOption);
                    const selected = chosen.includes(rawOption);
                    return (
                      <button
                        key={rawOption}
                        type="button"
                        className="question-option"
                        data-selected={selected}
                        data-multi={item.isMultiSelect}
                        aria-pressed={selected}
                        disabled={locked}
                        onClick={() => toggleOption(qIndex, rawOption, item.isMultiSelect)}
                      >
                        <span
                          className={item.isMultiSelect ? 'question-indicator checkbox' : 'question-indicator radio'}
                          aria-hidden="true"
                        >
                          {item.isMultiSelect
                            ? selected && <Check size={11} />
                            : selected && <span className="question-radio-dot" />}
                        </span>
                        <span className="question-option-label">{label}</span>
                        {recommended && <span className="question-rec-badge">推荐</span>}
                      </button>
                    );
                  })}
                </div>
              )}

              <input
                type="text"
                className="question-custom-input"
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
        <div className="question-card-footer">
          <span className="question-hint">
            {ready ? '已全部作答，可直接发送' : `还有 ${total - answeredCount} 个问题待选择`}
          </span>
          <button
            type="button"
            className="btn-primary question-submit-btn"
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
