import type { Artifact, Persona } from '@l2y/shared';
import { FileText, FolderOpen, FolderPlus, X } from 'lucide-react';
import shioriWelcomeUrl from '../../assets/mascot/shiori-welcome.webp';
import { folderName, formatBytes } from '../../format.js';
import { artifactTypeIcon, type PendingFile } from './helpers.js';

export function ComposerWelcomeHero({
  bound,
  workspacePath,
  persona,
  onBind,
}: {
  bound: boolean;
  workspacePath: string;
  persona?: Persona;
  onBind: () => void;
}) {
  return (
    <div className="welcome-hero">
      <div className="welcome-hero-copy">
        <h1>{bound ? '工作区已就绪' : '今天想聊点什么？'}</h1>
        <p className="welcome-mascot-quote">
          {bound
            ? '欢迎回来。这间房的书签都还夹在原处。'
            : '欢迎回来。要从某个工作区开始，还是先随便聊聊？'}
        </p>
        <div className="welcome-sub">
          {bound && workspacePath ? (
            <span className="inline-flex items-center gap-1.5 font-mono text-[12.5px] text-[var(--accent-ink)]">
              <FolderOpen size={14} />
              <span>{folderName(workspacePath)}</span>
            </span>
          ) : (
            <>
              <span>正在与 {persona?.name || '个人助手'} 对话</span>
              <button type="button" className="welcome-bind-btn" onClick={onBind}>
                <FolderPlus size={13} />
                <span>绑定本地目录</span>
              </button>
            </>
          )}
        </div>
      </div>
      <div className="welcome-hero-figure" aria-hidden="true">
        <img
          className="welcome-hero-img"
          src={shioriWelcomeUrl}
          alt=""
          width={640}
          height={720}
          decoding="async"
        />
      </div>
    </div>
  );
}

export function ComposerAttachmentTray({
  picker,
  artifacts,
  ids,
  pendingFiles,
  onToggleArtifact,
  onRemovePendingFile,
}: {
  picker: boolean;
  artifacts: Artifact[];
  ids: string[];
  pendingFiles: PendingFile[];
  onToggleArtifact: (id: string) => void;
  onRemovePendingFile: (id: string) => void;
}) {
  return (
    <>
      {picker && artifacts.length > 0 && (
        <div className="artifact-picker" role="group" aria-label="附加产物">
          {artifacts.map((art) => {
            const Icon = artifactTypeIcon(art.type, art.mimeType);
            return (
              <label key={art.id}>
                <input
                  type="checkbox"
                  checked={ids.includes(art.id)}
                  onChange={() => onToggleArtifact(art.id)}
                />
                <Icon size={13} className="shrink-0 text-[var(--ink-muted)]" />
                <span className="min-w-0 flex-1 truncate">{art.title}</span>
                <span className="agent-tag shrink-0" data-agent={art.producer}>
                  {art.producer}
                </span>
              </label>
            );
          })}
        </div>
      )}

      {(pendingFiles.length > 0 || ids.length > 0) && (
        <div className="attached-pills">
          {pendingFiles.map((item) => (
            <button
              type="button"
              key={item.id}
              className="attached-pill pending-file-pill"
              onClick={() => onRemovePendingFile(item.id)}
              title={`移除「${item.file.name}」(${formatBytes(item.file.size)})`}
            >
              {item.previewUrl ? (
                <img src={item.previewUrl} alt="" className="pending-file-thumb" />
              ) : (
                <FileText size={12} className="shrink-0" />
              )}
              <span className="max-w-[160px] truncate">{item.file.name}</span>
              <span className="text-[10.5px] opacity-75">{formatBytes(item.file.size)}</span>
              <X size={12} className="shrink-0" />
            </button>
          ))}
          {ids.map((id) => (
            <button
              type="button"
              key={id}
              className="attached-pill"
              onClick={() => onToggleArtifact(id)}
              title="移除附件"
            >
              <span className="max-w-[160px] truncate">
                {artifacts.find((a) => a.id === id)?.title ?? id}
              </span>
              <X size={12} />
            </button>
          ))}
        </div>
      )}
    </>
  );
}
