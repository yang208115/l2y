import { useEffect, useState } from 'react';
import type { Artifact, ArtifactType } from '@l2y/shared';
import {
  Activity,
  Check,
  Copy,
  Download,
  FileCode2,
  FileDiff,
  FileJson,
  FileText,
  Image as ImageIcon,
  TerminalSquare,
} from 'lucide-react';
import { getArtifactContent } from '../api/client.js';
import { formatBytes, formatClockTime } from '../format.js';
import { Modal } from './Modal.js';

const SAFE_INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function isInlineImage(artifact?: Artifact): boolean {
  const mime = artifact?.mimeType?.split(';')[0]?.trim().toLowerCase();
  return Boolean(mime && SAFE_INLINE_IMAGE_MIMES.has(mime));
}

function typeMeta(type: ArtifactType, mimeType?: string) {
  switch (type) {
    case 'git_diff':
      return { Icon: FileDiff, label: 'Git 差异' };
    case 'command_log':
      return { Icon: TerminalSquare, label: '命令日志' };
    case 'structured_json':
      return { Icon: FileJson, label: 'JSON 数据' };
    case 'file_snapshot':
      return { Icon: FileCode2, label: '文件快照' };
    case 'uploaded_file':
      return mimeType?.startsWith('image/')
        ? { Icon: ImageIcon, label: '上传图片' }
        : { Icon: FileText, label: '上传文件' };
    case 'generated_image':
      return { Icon: ImageIcon, label: '生成图片' };
    case 'markdown_report':
    default:
      return { Icon: FileText, label: 'Markdown 报告' };
  }
}

function diffLineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
    return 'diff-line meta';
  }
  if (line.startsWith('@@')) return 'diff-line hunk';
  if (line.startsWith('+')) return 'diff-line add';
  if (line.startsWith('-')) return 'diff-line del';
  return 'diff-line';
}

export function ArtifactDrawer({
  artifacts,
  selected,
  onClose,
  onSettings,
}: {
  artifacts: Artifact[];
  selected?: Artifact;
  onClose: () => void;
  onSettings: () => void;
}) {
  const [id, setId] = useState(selected?.id);
  const current = artifacts.find((item) => item.id === id) ?? artifacts[0];
  const [content, setContent] = useState('');
  const [isBinary, setIsBinary] = useState(false);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (selected?.id) {
      setId(selected.id);
    }
  }, [selected?.id]);

  useEffect(() => {
    if (!current) return;
    let disposed = false;
    setLoading(true);
    setContent('');
    setIsBinary(false);
    void getArtifactContent(current.id)
      .then((res) => {
        if (!disposed) {
          setContent(res.content);
          setIsBinary(Boolean(res.isBinary));
        }
      })
      .catch((err: Error) => {
        if (!disposed) setContent(err.message);
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [current]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const currentMeta = current ? typeMeta(current.type, current.mimeType) : null;
  const inlineImage = isInlineImage(current);

  return (
    <Modal
      title="会话产物"
      subtitle={`共 ${artifacts.length} 项，保存在 .l2y 目录`}
      className="drawer"
      onClose={onClose}
      headerExtra={
        <button type="button" className="btn-secondary" onClick={onSettings}>
          <Activity size={14} />
          <span>协作者状态</span>
        </button>
      }
    >
      {current && currentMeta ? (
        <div className="drawer-workbench">
          <div className="artifact-list" role="list" aria-label="产物列表">
            {artifacts.map((art) => {
              const { Icon } = typeMeta(art.type, art.mimeType);
              const isSelected = art.id === current.id;
              return (
                <button
                  key={art.id}
                  type="button"
                  className="artifact-item"
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => setId(art.id)}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Icon size={14} className="shrink-0 text-[var(--ink-muted)]" />
                    <span className="truncate text-[12.5px] font-medium">{art.title}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="agent-tag" data-agent={art.producer}>
                      {art.producer}
                    </span>
                    <span className="font-mono text-[var(--ink-muted)]">{formatBytes(art.byteSize)}</span>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="artifact-detail">
            <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-[14.5px] font-semibold text-[var(--ink-primary)] truncate">
                    {current.title}
                  </h2>
                  <span className="agent-tag" data-agent={current.producer}>
                    {current.producer}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-3 text-[12px] text-[var(--ink-muted)]">
                  <span>{currentMeta.label}</span>
                  <span className="font-mono">{formatBytes(current.byteSize)}</span>
                  <span>{formatClockTime(current.createdAt)}</span>
                </div>
                {current.summary && (
                  <p className="mt-1.5 text-[12.5px] text-[var(--ink-secondary)]">{current.summary}</p>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {(current.type === 'uploaded_file' || current.type === 'generated_image') && (
                  <a
                    href={`/api/artifacts/${current.id}/raw`}
                    download={current.title}
                    className="btn-secondary shrink-0 no-underline"
                  >
                    <Download size={14} />
                    <span>下载原文件</span>
                  </a>
                )}
                {!isBinary && !inlineImage && (
                  <button
                    type="button"
                    className="btn-secondary shrink-0"
                    disabled={loading || !content}
                    onClick={() => {
                      void navigator.clipboard.writeText(content).then(() => setCopied(true)).catch(() => {});
                    }}
                  >
                    {copied ? <Check size={14} /> : <Copy size={14} />}
                    <span>{copied ? '已复制' : '复制'}</span>
                  </button>
                )}
              </div>
            </div>

            <div className="artifact-viewer">
              {loading ? (
                <div className="px-4 py-2 text-[var(--ink-muted)]">正在加载产物...</div>
              ) : inlineImage ? (
                <div className="flex items-center justify-center p-4">
                  <img
                    src={`/api/artifacts/${current.id}/raw`}
                    alt={current.title}
                    className="artifact-image-preview"
                  />
                </div>
              ) : isBinary ? (
                <div className="px-4 py-4 text-[13px] text-[var(--ink-muted)]">
                  此文件为二进制格式（{current.mimeType || 'application/octet-stream'}，{formatBytes(current.byteSize)}），请点击右上角「下载原文件」查看。
                </div>
              ) : !content ? (
                <div className="px-4 py-2 text-[var(--ink-muted)]">（空产物）</div>
              ) : current.type === 'git_diff' ? (
                content.split('\n').map((line, index) => (
                  <div key={index} className={diffLineClass(line)}>
                    {line || ' '}
                  </div>
                ))
              ) : (
                <pre className="m-0 whitespace-pre-wrap px-4 py-1 text-[var(--ink-primary)]">{content}</pre>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 py-12 text-center">
          <p className="text-[13.5px] text-[var(--ink-muted)]">
            当前会话产生的 Git 差异、命令日志和文件快照会汇集在这里。
          </p>
          <button type="button" className="btn-secondary" onClick={onSettings}>
            <Activity size={14} />
            <span>查看协作者状态</span>
          </button>
        </div>
      )}
    </Modal>
  );
}
