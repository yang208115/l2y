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
        <div className="flex w-[min(82%,620px)] flex-col gap-2 rounded-[14px] border border-border-strong bg-surface px-3 py-2.5 shadow-l2y-composer max-[640px]:w-full">
          <textarea
            className="max-h-[260px] min-h-12 w-full resize-y border-0 bg-transparent font-[inherit] text-[14.5px] leading-[1.6] text-ink-primary outline-none max-[780px]:text-[16px]"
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
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              className="btn-secondary h-7 px-2.5 text-[12.5px]"
              disabled={actingId === msg.id}
              onClick={onCancelEdit}
            >
              取消
            </button>
            <button
              type="button"
              className="btn-primary h-7 px-3 text-[12.5px]"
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
        msg.content.trim() && (
          <div className="max-w-[min(76%,600px)] whitespace-pre-wrap rounded-[16px_16px_4px_16px] border border-[color-mix(in_srgb,var(--accent)_14%,var(--border-subtle))] bg-user-surface px-4 py-[11px] leading-[1.62] text-ink-primary max-[640px]:max-w-[88%] max-[640px]:px-3.5 max-[640px]:py-2.5">
            {msg.content}
          </div>
        )
      )}
      {msg.artifactIds.length > 0 && (
        <div className="flex max-w-[min(76%,600px)] flex-wrap justify-end gap-2 max-[640px]:max-w-[88%]">
          {msg.artifactIds.map((id) => {
            const artifact = artifacts.find((item) => item.id === id);
            if (!artifact) {
              return (
                <span
                  key={id}
                  className="inline-flex h-8 items-center justify-center gap-[7px] rounded-[8px] border border-border bg-surface px-[11px] text-[12.5px] font-medium text-ink-secondary"
                >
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
                className="flex max-w-[220px] flex-col items-stretch justify-start gap-0 overflow-hidden rounded-[10px] border border-border bg-surface p-0 text-left hover:border-brand"
                title={artifact.title}
                onClick={() => onSelectArtifact(artifact)}
              >
                <img
                  src={`/api/artifacts/${artifact.id}/raw`}
                  alt={artifact.title}
                  className="block max-h-[160px] max-w-[220px] bg-canvas object-cover"
                />
                <span className="truncate px-1.5 py-1 text-[11.5px] text-ink-secondary">
                  {artifact.title}
                </span>
              </button>
            ) : (
              <button
                type="button"
                key={id}
                className="inline-flex h-8 items-center justify-center gap-[7px] rounded-[8px] border border-border bg-surface px-[11px] text-[12.5px] font-medium text-ink-secondary hover:border-brand hover:bg-brand-soft hover:text-brand-ink"
                onClick={() => onSelectArtifact(artifact)}
              >
                <Icon size={14} />
                <span>{artifact.title}</span>
                <span className="font-mono text-[11px] text-ink-muted">
                  {formatBytes(artifact.byteSize)}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {editingId !== msg.id && (
        <div
          className="group/footer mt-0.5 flex items-center justify-end gap-2"
          data-active={copiedUserId === msg.id || actingId === msg.id ? 'true' : undefined}
        >
          <span
            className="text-[11.5px] leading-none tabular-nums text-ink-muted"
            title={new Date(msg.createdAt).toLocaleString('zh-CN')}
          >
            {formatRelativeTime(msg.createdAt, clockNow)}
          </span>
          <div className="inline-flex items-center gap-0.5 opacity-[0.72] transition-opacity duration-[140ms] ease-[ease] group-hover/msg:opacity-100 group-focus-within/msg:opacity-100 group-data-[active=true]/footer:opacity-100 [@media(pointer:coarse)]:gap-1.5 [@media(pointer:coarse)]:opacity-100">
            {msg.content.trim() && (
              <button
                type="button"
                className="inline-flex size-6 items-center justify-center rounded-[6px] p-0 text-ink-muted transition-[background-color,color] duration-[120ms] ease-[ease] hover:not-disabled:bg-subtle hover:not-disabled:text-ink-primary disabled:cursor-not-allowed disabled:opacity-35 data-[copied=true]:text-good [@media(pointer:coarse)]:size-7"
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
                className="inline-flex size-6 items-center justify-center rounded-[6px] p-0 text-ink-muted transition-[background-color,color] duration-[120ms] ease-[ease] hover:not-disabled:bg-subtle hover:not-disabled:text-ink-primary disabled:cursor-not-allowed disabled:opacity-35 [@media(pointer:coarse)]:size-7"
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
                className="inline-flex size-6 items-center justify-center rounded-[6px] p-0 text-ink-muted transition-[background-color,color] duration-[120ms] ease-[ease] hover:not-disabled:bg-subtle hover:not-disabled:text-ink-primary disabled:cursor-not-allowed disabled:opacity-35 [@media(pointer:coarse)]:size-7"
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
        <div className="mt-2.5 grid grid-cols-[repeat(auto-fill,minmax(180px,260px))] gap-2.5 max-[540px]:grid-cols-[repeat(auto-fill,minmax(160px,1fr))]">
          {imageArtifacts.map((artifact) => (
            <div
              key={artifact.id}
              className="flex flex-col gap-1.5 rounded-[10px] border border-border bg-subtle p-2"
            >
              <button
                type="button"
                className="block w-full cursor-pointer overflow-hidden rounded-[7px] border-0 bg-canvas p-0"
                title={`点击查看原图：${artifact.title}`}
                onClick={() => onSelectArtifact(artifact)}
              >
                <img
                  src={`/api/artifacts/${artifact.id}/raw`}
                  alt={artifact.summary || artifact.title}
                  className="block max-h-[240px] w-full bg-canvas object-contain"
                />
              </button>
              <div className="flex items-center justify-between gap-2 text-[11.5px] text-ink-muted">
                <span
                  className="min-w-0 flex-1 truncate text-[11.5px] text-ink-secondary"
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
        <div className="mt-3 flex flex-wrap gap-2">
          {fileArtifacts.map((artifact) => {
            const Icon = artifactIcon(artifact.type, artifact.mimeType);
            return (
              <button
                type="button"
                key={artifact.id}
                className="inline-flex h-8 items-center justify-center gap-[7px] rounded-[8px] border border-border bg-surface px-[11px] text-[12.5px] font-medium text-ink-secondary hover:border-brand hover:bg-brand-soft hover:text-brand-ink"
                onClick={() => onSelectArtifact(artifact)}
              >
                <Icon size={14} />
                <span>{artifact.title}</span>
                <span className="font-mono text-[11px] text-ink-muted">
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
