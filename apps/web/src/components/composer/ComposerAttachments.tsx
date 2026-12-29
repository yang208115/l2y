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
    <div className="relative z-[1] mb-0 flex items-end justify-between gap-5 px-1.5 max-[640px]:flex-col-reverse max-[640px]:items-center max-[640px]:gap-1.5 max-[640px]:px-0">
      <div className="flex min-w-0 flex-1 flex-col items-start gap-2 pb-6 text-left max-[640px]:items-center max-[640px]:gap-1.5 max-[640px]:pb-3.5 max-[640px]:text-center">
        <h1 className="m-0 text-[clamp(21px,2.8vw,32px)] font-[650] leading-[1.18] tracking-[-0.028em] text-ink-primary">
          {bound ? '工作区已就绪' : '今天想聊点什么？'}
        </h1>
        <p className="m-0 text-[13.5px] leading-[1.5] text-ink-secondary">
          {bound
            ? '欢迎回来。这间房的书签都还夹在原处。'
            : '欢迎回来。要从某个工作区开始，还是先随便聊聊？'}
        </p>
        <div className="mt-0.5 flex flex-wrap items-center justify-start gap-2 text-[13px] text-ink-muted max-[640px]:justify-center">
          {bound && workspacePath ? (
            <span className="inline-flex items-center gap-1.5 font-mono text-[12.5px] text-brand-ink">
              <FolderOpen size={14} />
              <span>{folderName(workspacePath)}</span>
            </span>
          ) : (
            <>
              <span>正在与 {persona?.name || '个人助手'} 对话</span>
              <button
                type="button"
                className="h-7 rounded-[7px] bg-brand-soft px-2.5 text-[12.5px] font-[550] text-brand-ink hover:bg-[color-mix(in_srgb,var(--accent)_18%,var(--bg-surface))]"
                onClick={onBind}
              >
                <FolderPlus size={13} />
                <span>绑定本地目录</span>
              </button>
            </>
          )}
        </div>
      </div>
      <div
        className="pointer-events-none relative -mb-4 mr-[clamp(2px,1.5%,16px)] aspect-[640/720] w-[clamp(168px,28%,218px)] shrink-0 select-none before:absolute before:inset-[10%_-12%_4%_-12%] before:z-0 before:rounded-full before:blur-[8px] before:content-[''] before:[background:light-dark(radial-gradient(ellipse_68%_62%_at_52%_54%,rgba(214,185,142,0.24)_0%,rgba(142,199,232,0.13)_48%,transparent_74%),radial-gradient(ellipse_68%_62%_at_52%_52%,rgba(142,199,232,0.17)_0%,rgba(212,155,106,0.11)_46%,transparent_74%))] max-[640px]:-mb-1 max-[640px]:mr-0 max-[640px]:w-[128px]"
        aria-hidden="true"
      >
        <img
          className="relative z-[1] block size-full object-contain object-bottom [filter:light-dark(drop-shadow(0_10px_18px_rgba(31,41,64,0.08)),drop-shadow(0_12px_22px_rgba(0,0,0,0.42)))]"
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
        <div
          className="mb-2.5 grid max-h-[150px] gap-1 overflow-y-auto rounded-[10px] border border-border bg-canvas p-2"
          role="group"
          aria-label="附加产物"
        >
          {artifacts.map((art) => {
            const Icon = artifactTypeIcon(art.type, art.mimeType);
            return (
              <label
                key={art.id}
                className="flex cursor-pointer items-center gap-2 rounded-[7px] px-[7px] py-[5px] text-[12.5px] text-ink-secondary hover:bg-subtle hover:text-ink-primary"
              >
                <input
                  type="checkbox"
                  checked={ids.includes(art.id)}
                  onChange={() => onToggleArtifact(art.id)}
                />
                <Icon size={13} className="shrink-0 text-ink-muted" />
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
        <div className="mb-2 flex flex-wrap gap-1.5">
          {pendingFiles.map((item) => (
            <button
              type="button"
              key={item.id}
              className="h-7 gap-1.5 rounded-[7px] bg-brand-soft px-2 text-[12px] font-[550] text-brand-ink"
              onClick={() => onRemovePendingFile(item.id)}
              title={`移除「${item.file.name}」(${formatBytes(item.file.size)})`}
            >
              {item.previewUrl ? (
                <img src={item.previewUrl} alt="" className="size-[18px] shrink-0 rounded-[4px] object-cover" />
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
              className="h-[26px] rounded-[7px] bg-brand-soft px-[9px] text-[12px] font-[550] text-brand-ink"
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
