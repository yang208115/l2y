import { useEffect, useRef, useState } from 'react';
import type { AgentKind, Artifact, CustomAgent, QueuedMessage } from '@l2y/shared';
import { ArrowRight, Check, ChevronDown, Paperclip, Pencil, Trash2, X } from 'lucide-react';

interface Props {
  items: QueuedMessage[];
  isRunning: boolean;
  runningAgent?: AgentKind;
  artifacts: Artifact[];
  customAgents: CustomAgent[];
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
  customAgents,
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
      className="queued-panel"
      open={expanded}
      onToggle={(e) => setExpanded(e.currentTarget.open)}
    >
      <summary className="queued-panel-summary">
        <span className="queued-panel-summary-left">
          <span className="queued-panel-title">排队消息</span>
          <span className="queued-panel-count">{items.length}</span>
          <span className="queued-panel-hint">
            {isRunning ? '将在当前任务完成后自动发送' : '已暂停自动发送 · 点击箭头立即发送'}
          </span>
        </span>
        <ChevronDown size={15} className="queued-panel-chevron" aria-hidden="true" />
      </summary>

      <ol className="queued-list">
        {items.map((item) => {
          const isEditing = editingId === item.id;
          const customAgent = item.customAgentId
            ? customAgents.find((a) => a.id === item.customAgentId)
            : undefined;
          const showBuiltInTag = Boolean(
            item.targetAgent
            && item.targetAgent !== 'personal'
            && !startsWithMention(item.content, item.targetAgent),
          );
          const showCustomTag = Boolean(
            customAgent && !startsWithMention(item.content, customAgent.slug),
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
            <li key={item.id} className="queued-item">
              {isEditing ? (
                <div className="queued-edit-row">
                  <textarea
                    ref={editInputRef}
                    className="queued-edit-input"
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
                  <div className="queued-item-actions">
                    <button
                      type="button"
                      className="queued-action-btn save"
                      aria-label="保存修改"
                      title="保存修改"
                      disabled={savingEdit || (!editDraft.trim() && item.inputArtifactIds.length === 0)}
                      onClick={() => void commitEdit(item)}
                    >
                      <Check size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="queued-action-btn"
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
                  <div className="queued-item-main">
                    {showBuiltInTag && (
                      <span className="agent-tag shrink-0" data-agent={item.targetAgent}>
                        @{item.targetAgent}
                      </span>
                    )}
                    {!showBuiltInTag && showCustomTag && customAgent && (
                      <span className="agent-tag shrink-0" data-agent="personal">
                        @{customAgent.slug}
                      </span>
                    )}
                    <span className="queued-item-text">
                      {item.content || `附 ${item.inputArtifactIds.length} 个文件`}
                    </span>
                    {item.inputArtifactIds.length > 0 && (
                      <span className="queued-item-attachments" title={attachedTitles.join('、')}>
                        <Paperclip size={11} aria-hidden="true" />
                        <span>{item.inputArtifactIds.length}</span>
                      </span>
                    )}
                  </div>

                  <div className="queued-item-actions">
                    <button
                      type="button"
                      className="queued-action-btn send-now"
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
                      className="queued-action-btn"
                      aria-label="编辑此条排队消息"
                      title="编辑"
                      disabled={busy}
                      onClick={() => startEdit(item)}
                    >
                      <Pencil size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="queued-action-btn danger"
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
