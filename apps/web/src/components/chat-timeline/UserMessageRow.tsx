import type { Artifact, ChatMessage } from '@l2y/shared';
import { Check, Copy, Download, FileText, Pencil, Undo2 } from 'lucide-react';
import { formatBytes, formatRelativeTime } from '../../format.js';
import { artifactIcon, isInlineImageArtifact } from './helpers.js';

export function UserMessageRow({
  msg,
  artifacts,
  clockNow,
  busy,
  editingId,
  editDraft,
  actingId,
  copiedUserId,
  hasRollback,
  hasEdit,
  onSelectArtifact,
  onCopy,
  onRollback,
  onStartEdit,
  onCancelEdit,
  onChangeEditDraft,
  onCommitEdit,
}: {
  msg: ChatMessage;
  artifacts: Artifact[];
  clockNow: number;
  busy: boolean;
  editingId?: string;
  editDraft: string;
  actingId?: string;
  copiedUserId?: string;
  hasRollback: boolean;
  hasEdit: boolean;
  onSelectArtifact: (artifact: Artifact) => void;
  onCopy: (msg: ChatMessage) => void;
  onRollback: (msg: ChatMessage) => void;
  onStartEdit: (msg: ChatMessage) => void;
  onCancelEdit: () => void;
  onChangeEditDraft: (next: string) => void;
  onCommitEdit: (msg: ChatMessage) => void;
}) {
  return (
    <>
      {editingId === msg.id ? (
        <div className="user-edit-box">
          <textarea
            className="user-edit-textarea"
            value={editDraft}
            autoFocus
            disabled={actingId === msg.id}
            rows={Math.min(10, Math.max(2, editDraft.split('\n').length))}
            onChange={(e) => onChangeEditDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Escape') {
                e.preventDefault();
                onCancelEdit();
              } else if (
                e.key === 'Enter' &&
                (!e.shiftKey || e.metaKey || e.ctrlKey)
              ) {
                e.preventDefault();
                onCommitEdit(msg);
              }
            }}
          />
          <div className="user-edit-actions">
            <button
              type="button"
              className="btn-secondary text-[12.5px] h-7 px-2.5"
              disabled={actingId === msg.id}
              onClick={onCancelEdit}
            >
              取消
            </button>
            <button
              type="button"
              className="btn-primary text-[12.5px] h-7 px-3"
              disabled={
                actingId === msg.id ||
                busy ||
                (!editDraft.trim() && msg.artifactIds.length === 0)
              }
              onClick={() => onCommitEdit(msg)}
            >
              {actingId === msg.id ? '发送中...' : '保存并重发'}
            </button>
          </div>
        </div>
      ) : (
        msg.content.trim() && <div className="user-bubble">{msg.content}</div>
      )}
      {msg.artifactIds.length > 0 && (
        <div className="user-attachments">
          {msg.artifactIds.map((id) => {
            const artifact = artifacts.find((item) => item.id === id);
            if (!artifact) {
              return (
                <span key={id} className="artifact-chip">
                  <FileText size={14} />
                  <span>{id}</span>
                </span>
              );
            }
            const Icon = artifactIcon(artifact.type, artifact.mimeType);
            return isInlineImageArtifact(artifact) ? (
              <button
                type="button"
                key={id}
                className="user-image-card"
                title={artifact.title}
                onClick={() => onSelectArtifact(artifact)}
              >
                <img
                  src={`/api/artifacts/${artifact.id}/raw`}
                  alt={artifact.title}
                  className="user-image-thumb"
                />
                <span className="truncate px-1.5 py-1 text-[11.5px] text-[var(--ink-secondary)]">
                  {artifact.title}
                </span>
              </button>
            ) : (
              <button
                type="button"
                key={id}
                className="artifact-chip"
                onClick={() => onSelectArtifact(artifact)}
              >
                <Icon size={14} />
                <span>{artifact.title}</span>
                <span className="artifact-chip-size">{formatBytes(artifact.byteSize)}</span>
              </button>
            );
          })}
        </div>
      )}
      {editingId !== msg.id && (
        <div
          className="user-msg-footer"
          data-active={copiedUserId === msg.id || actingId === msg.id ? 'true' : undefined}
        >
          <span
            className="user-msg-time"
            title={new Date(msg.createdAt).toLocaleString('zh-CN')}
          >
            {formatRelativeTime(msg.createdAt, clockNow)}
          </span>
          <div className="user-msg-actions">
            {msg.content.trim() && (
              <button
                type="button"
                className="user-action-btn"
                data-copied={copiedUserId === msg.id ? 'true' : undefined}
                title={copiedUserId === msg.id ? '已复制' : '复制消息'}
                aria-label="复制消息"
                onClick={() => onCopy(msg)}
              >
                {copiedUserId === msg.id ? <Check size={13} /> : <Copy size={13} />}
              </button>
            )}
            {hasRollback && (
              <button
                type="button"
                className="user-action-btn"
                title="撤回到输入框（移除此轮及后续回复）"
                aria-label="撤回到输入框"
                disabled={busy || actingId !== undefined}
                onClick={() => onRollback(msg)}
              >
                <Undo2 size={13} />
              </button>
            )}
            {hasEdit && (
              <button
                type="button"
                className="user-action-btn"
                title="编辑并重发（从此消息重新开始）"
                aria-label="编辑并重发"
                disabled={busy || actingId !== undefined}
                onClick={() => onStartEdit(msg)}
              >
                <Pencil size={13} />
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}

export function AssistantArtifactGallery({
  artifactIds,
  artifacts,
  onSelectArtifact,
}: {
  artifactIds: string[];
  artifacts: Artifact[];
  onSelectArtifact: (artifact: Artifact) => void;
}) {
  if (artifactIds.length === 0) return null;
  const resolvedArtifacts = artifactIds
    .map((id) => artifacts.find((item) => item.id === id))
    .filter((item): item is Artifact => item !== undefined);
  const imageArtifacts = resolvedArtifacts.filter((item) => isInlineImageArtifact(item));
  const fileArtifacts = resolvedArtifacts.filter((item) => !isInlineImageArtifact(item));

  return (
    <>
      {imageArtifacts.length > 0 && (
        <div className="assistant-image-gallery">
          {imageArtifacts.map((artifact) => (
            <div key={artifact.id} className="assistant-image-card">
              <button
                type="button"
                className="assistant-image-thumb-btn"
                title={`点击查看原图：${artifact.title}`}
                onClick={() => onSelectArtifact(artifact)}
              >
                <img
                  src={`/api/artifacts/${artifact.id}/raw`}
                  alt={artifact.summary || artifact.title}
                  className="assistant-image-img"
                />
              </button>
              <div className="assistant-image-meta">
                <span
                  className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--ink-secondary)]"
                  title={artifact.summary || artifact.title}
                >
                  {artifact.summary || artifact.title}
                </span>
                <a
                  href={`/api/artifacts/${artifact.id}/raw`}
                  download={artifact.title}
                  className="btn-secondary !h-6 shrink-0 px-2 text-[11px] no-underline"
                  title={`下载 ${artifact.title}`}
                >
                  <Download size={11} />
                  <span>下载</span>
                </a>
              </div>
            </div>
          ))}
        </div>
      )}
      {fileArtifacts.length > 0 && (
        <div className="artifact-chips">
          {fileArtifacts.map((artifact) => {
            const Icon = artifactIcon(artifact.type, artifact.mimeType);
            return (
              <button
                type="button"
                key={artifact.id}
                className="artifact-chip"
                onClick={() => onSelectArtifact(artifact)}
              >
                <Icon size={14} />
                <span>{artifact.title}</span>
                <span className="artifact-chip-size">
                  {formatBytes(artifact.byteSize)}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}
