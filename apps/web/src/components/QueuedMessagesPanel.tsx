import { useEffect, useRef, useState } from 'react';
import type { AgentKind, Artifact, PluginAgent, QueuedMessage } from '@l2y/shared';
import { ArrowRight, Check, ChevronDown, Paperclip, Pencil, Trash2, X } from 'lucide-react';

interface Props {
  items: QueuedMessage[];
  isRunning: boolean;
  runningAgent?: AgentKind;
  artifacts: Artifact[];
  pluginAgents: PluginAgent[];
  onSendNow: (queuedId: string) => Promise<void>;
  onEdit: (queuedId: string, content: string) => Promise<void>;
  onDelete: (queuedId: string) => Promise<void>;
}

function startsWithMention(content: string, slug: string): boolean {
  const escaped = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^@${escaped}\\b`, 'i').test(content.trim());
}

/** Collapsible FIFO list of queued messages positioned above the composer. */
export function QueuedMessagesPanel({
  items,
  isRunning,
  runningAgent,
  artifacts,
  pluginAgents,
  onSendNow,
  onEdit,
  onDelete,
}: Props) {
  const [expanded, setExpanded] = useState(true);
  const prevCountRef = useRef(items.length);
  const [editingId, setEditingId] = useState<string>();
  const [editDraft, setEditDraft] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [actingId, setActingId] = useState<string>();
  const editInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (prevCountRef.current === 0 && items.length > 0) {
      setExpanded(true);
    }
    prevCountRef.current = items.length;
  }, [items.length]);

  useEffect(() => {
    if (editingId && !items.some((item) => item.id === editingId)) {
      setEditingId(undefined);
      setEditDraft('');
    }
  }, [editingId, items]);

  useEffect(() => {
    if (!editingId) return;
    const frame = window.requestAnimationFrame(() => {
      const el = editInputRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [editingId]);

  if (items.length === 0) return null;

  function startEdit(item: QueuedMessage) {
    if (actingId || savingEdit) return;
    setExpanded(true);
    setEditingId(item.id);
    setEditDraft(item.content);
  }

  function cancelEdit() {
    setEditingId(undefined);
    setEditDraft('');
  }

  async function commitEdit(item: QueuedMessage) {
    if (savingEdit || actingId) return;
    const trimmed = editDraft.trim();
    if (!trimmed && item.inputArtifactIds.length === 0) return;
    if (trimmed === item.content.trim()) {
      cancelEdit();
      return;
    }
    setSavingEdit(true);
    try {
      await onEdit(item.id, trimmed);
      cancelEdit();
    } catch {
      // Preserve edit input on failure; Session displays the error notice.
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleSendNow(queuedId: string) {
    if (actingId || savingEdit) return;
    setActingId(queuedId);
    try {
      await onSendNow(queuedId);
    } finally {
      setActingId(undefined);
    }
  }

  async function handleDelete(queuedId: string) {
    if (actingId || savingEdit) return;
    setActingId(queuedId);
    try {
      await onDelete(queuedId);
    } finally {
      setActingId(undefined);
    }
  }

  return (
    <details
      className="group/queued relative z-[2] mb-2 rounded-[15px] border border-border bg-surface shadow-[0_4px_18px_-12px_rgba(0,0,0,0.2)] [&::details-content]:overflow-clip [&::details-content]:[contain:layout] [&::details-content]:[interpolate-size:allow-keywords] [&:not([open])::details-content]:[block-size:0] motion-safe:[&::details-content]:transition-[block-size,content-visibility,display] motion-safe:[&::details-content]:duration-[220ms] motion-safe:[&::details-content]:ease-[ease] motion-safe:[&::details-content]:[transition-behavior:allow-discrete]"
      open={expanded}
      onToggle={(e) => setExpanded(e.currentTarget.open)}
    >
      <summary className="flex list-none select-none items-center justify-between gap-2.5 rounded-[14px] px-3.5 py-[9px] transition-colors duration-[120ms] ease-[ease] hover:bg-[color-mix(in_srgb,var(--bg-subtle)_45%,transparent)] group-open/queued:rounded-b-none [&::-webkit-details-marker]:hidden">
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="whitespace-nowrap text-[12.5px] font-semibold text-ink-primary">排队消息</span>
          <span className="inline-flex h-[19px] min-w-[19px] items-center justify-center rounded-full bg-subtle px-1.5 text-[11px] font-[650] tabular-nums text-ink-secondary">
            {items.length}
          </span>
          <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[12px] text-ink-muted">
            {isRunning ? '将在当前任务完成后自动发送' : '已暂停自动发送 · 点击箭头立即发送'}
          </span>
        </span>
        <ChevronDown
          size={15}
          className="shrink-0 -rotate-90 text-ink-muted group-open/queued:rotate-0 motion-safe:transition-[rotate] motion-safe:duration-[180ms] motion-safe:ease-[ease]"
          aria-hidden="true"
        />
      </summary>

      <ol className="m-0 flex max-h-[196px] list-none flex-col gap-0.5 overflow-y-auto px-1.5 pb-1.5 pt-0.5">
        {items.map((item) => {
          const isEditing = editingId === item.id;
          const pluginAgent = item.customAgentId
            ? pluginAgents.find((a) => a.id === item.customAgentId)
            : undefined;
          const showBuiltInTag = Boolean(
            item.targetAgent
            && item.targetAgent !== 'personal'
            && !startsWithMention(item.content, item.targetAgent),
          );
          const showPluginTag = Boolean(
            pluginAgent && !startsWithMention(item.content, pluginAgent.slug),
          );
          const attachedTitles = item.inputArtifactIds.map(
            (id) => artifacts.find((a) => a.id === id)?.title ?? id,
          );
          const itemTarget = item.targetAgent ?? 'personal';
          const willSteer =
            isRunning
            && (runningAgent === 'agy' || runningAgent === 'personal')
            && itemTarget === runningAgent;
          const busy = Boolean(actingId) || savingEdit;

          return (
            <li
              key={item.id}
              className="flex items-center justify-between gap-2.5 rounded-[10px] px-2 py-1.5 transition-colors duration-[120ms] ease-[ease] hover:bg-[color-mix(in_srgb,var(--bg-subtle)_55%,transparent)]"
            >
              {isEditing ? (
                <div className="flex w-full items-end gap-1.5">
                  <textarea
                    ref={editInputRef}
                    className="min-w-0 flex-1 resize-none rounded-[8px] border border-border-strong bg-canvas px-[9px] py-1.5 text-[13.5px] leading-[1.45] text-ink-primary outline-none [field-sizing:content] [max-block-size:5lh] focus:border-brand max-[780px]:text-[16px]"
                    rows={1}
                    value={editDraft}
                    disabled={savingEdit}
                    aria-label="编辑排队消息内容"
                    onChange={(e) => setEditDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        void commitEdit(item);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        cancelEdit();
                      }
                    }}
                  />
                  <div className="inline-flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      className="size-7 shrink-0 rounded-[7px] text-good hover:not-disabled:bg-good-soft hover:not-disabled:text-good"
                      aria-label="保存修改"
                      title="保存修改"
                      disabled={savingEdit || (!editDraft.trim() && item.inputArtifactIds.length === 0)}
                      onClick={() => void commitEdit(item)}
                    >
                      <Check size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="size-7 shrink-0 rounded-[7px] text-ink-muted hover:not-disabled:bg-hover hover:not-disabled:text-ink-primary"
                      aria-label="取消编辑"
                      title="取消编辑"
                      disabled={savingEdit}
                      onClick={cancelEdit}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex min-w-0 flex-1 items-center gap-[7px]">
                    {showBuiltInTag && (
                      <span className="agent-tag shrink-0" data-agent={item.targetAgent}>
                        @{item.targetAgent}
                      </span>
                    )}
                    {!showBuiltInTag && showPluginTag && pluginAgent && (
                      <span className="agent-tag shrink-0" data-agent="personal">
                        @{pluginAgent.slug}
                      </span>
                    )}
                    <span className="line-clamp-2 min-w-0 flex-1 whitespace-pre-wrap break-words text-[13.5px] leading-[1.45] text-ink-primary">
                      {item.content || `附 ${item.inputArtifactIds.length} 个文件`}
                    </span>
                    {item.inputArtifactIds.length > 0 && (
                      <span
                        className="inline-flex shrink-0 items-center gap-[3px] rounded-[6px] bg-subtle px-1.5 py-[1px] text-[11px] tabular-nums text-ink-muted"
                        title={attachedTitles.join('、')}
                      >
                        <Paperclip size={11} aria-hidden="true" />
                        <span>{item.inputArtifactIds.length}</span>
                      </span>
                    )}
                  </div>

                  <div className="inline-flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      className="size-7 shrink-0 rounded-[7px] text-ink-muted hover:not-disabled:bg-brand-soft hover:not-disabled:text-brand-ink"
                      aria-label={
                        !isRunning
                          ? '立即发送此条排队消息'
                          : willSteer
                            ? '立即引导当前任务'
                            : '停止当前任务并立即发送此条排队消息'
                      }
                      title={
                        !isRunning
                          ? '立即发送'
                          : willSteer
                            ? '立即引导当前任务（当前步骤完成后注入，不中断正在执行的工具）'
                            : '立即发送（将先停止当前任务再派发）'
                      }
                      disabled={busy}
                      onClick={() => void handleSendNow(item.id)}
                    >
                      <ArrowRight size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="size-7 shrink-0 rounded-[7px] text-ink-muted hover:not-disabled:bg-hover hover:not-disabled:text-ink-primary"
                      aria-label="编辑此条排队消息"
                      title="编辑"
                      disabled={busy}
                      onClick={() => startEdit(item)}
                    >
                      <Pencil size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="size-7 shrink-0 rounded-[7px] text-ink-muted hover:not-disabled:bg-danger-soft hover:not-disabled:text-danger"
                      aria-label="删除此条排队消息"
                      title="删除"
                      disabled={busy}
                      onClick={() => void handleDelete(item.id)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </button>
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ol>
    </details>
  );
}
