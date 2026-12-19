import { useEffect, useState } from 'react';
import type { AgentKind, Artifact, ArtifactType } from '@l2y/shared';
import {
  Activity,
  Check,
  Copy,
  Download,
  FileCode2,
  FileDiff,
  FileJson,
  FileText,
  FolderInput,
  Image as ImageIcon,
  Send,
  TerminalSquare,
} from 'lucide-react';
import {
  getArtifactContent,
  importArtifactToWorkspace,
  type ApiRequestError,
} from '../api/client.js';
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
  workspacePath,
  onSendArtifactToAgent,
  onClose,
  onSettings,
}: {
  artifacts: Artifact[];
  selected?: Artifact;
  workspacePath?: string;
  onSendArtifactToAgent?: (artifact: Artifact, targetAgent?: AgentKind) => void;
  onClose: () => void;
  onSettings: () => void;
}) {
  const [id, setId] = useState(selected?.id);
  const current = artifacts.find((item) => item.id === id) ?? artifacts[0];
  const [content, setContent] = useState('');
  const [isBinary, setIsBinary] = useState(false);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importPath, setImportPath] = useState('');
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  const [importConflict, setImportConflict] = useState(false);
  const [importedPath, setImportedPath] = useState('');
  const [copiedPath, setCopiedPath] = useState(false);
  const [sendMenuOpen, setSendMenuOpen] = useState(false);

  useEffect(() => {
    setImportOpen(false);
    setImportError('');
    setImportConflict(false);
    setImportedPath('');
    setSendMenuOpen(false);
    if (current?.title) {
      const clean = current.title.replace(/^[/\\]+/, '').replace(/[/\\:*?"<>|\r\n\0]+/g, '_').trim() || 'file';
      setImportPath(`uploads/${clean}`);
    }
  }, [current?.id, current?.title]);

  useEffect(() => {
    if (!copiedPath) return;
    const timer = window.setTimeout(() => setCopiedPath(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copiedPath]);

  async function runImport(overwrite: boolean) {
    if (!current || importing || !importPath.trim()) return;
    setImporting(true);
    setImportError('');
    try {
      const res = await importArtifactToWorkspace(current.id, {
        relativePath: importPath.trim(),
        overwrite,
      });
      setImportConflict(false);
      setImportedPath(res.relativePath);
    } catch (err) {
      const apiErr = err as ApiRequestError;
      if (apiErr.code === 'FILE_EXISTS') {
        setImportConflict(true);
        setImportError(apiErr.message);
      } else {
        setImportConflict(false);
        setImportError(apiErr.message || '导入失败');
      }
    } finally {
      setImporting(false);
    }
  }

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

              <div className="flex shrink-0 flex-wrap items-center gap-2">
                {(current.type === 'uploaded_file' || current.type === 'generated_image') && (
                  <>
                    <button
                      type="button"
                      className="btn-secondary shrink-0"
                      disabled={!workspacePath}
                      title={workspacePath ? '将此文件导入当前房间的本地工作区' : '请先绑定本地工作区目录'}
                      onClick={() => {
                        setImportOpen((v) => !v);
                        setSendMenuOpen(false);
                      }}
                    >
                      <FolderInput size={14} />
                      <span>导入工作区</span>
                    </button>
                    {onSendArtifactToAgent && (
                      <button
                        type="button"
                        className="btn-secondary shrink-0"
                        onClick={() => {
                          setSendMenuOpen((v) => !v);
                          setImportOpen(false);
                        }}
                      >
                        <Send size={14} />
                        <span>交给 Agent</span>
                      </button>
                    )}
                    <a
                      href={`/api/artifacts/${current.id}/raw`}
                      download={current.title}
                      className="btn-secondary shrink-0 no-underline"
                    >
                      <Download size={14} />
                      <span>下载原文件</span>
                    </a>
                  </>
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

            {importOpen && workspacePath && (
              <div className="mt-3 flex flex-col gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <label className="text-[12px] font-medium text-[var(--ink-secondary)] shrink-0">
                    工作区相对路径
                  </label>
                  <input
                    type="text"
                    className="input h-8 min-w-[200px] flex-1 px-2.5 text-[12.5px] font-mono"
                    value={importPath}
                    disabled={importing}
                    onChange={(e) => {
                      setImportPath(e.target.value);
                      setImportConflict(false);
                      setImportError('');
                      setImportedPath('');
                    }}
                    placeholder="例如：assets/models/hero.glb"
                  />
                  <button
                    type="button"
                    className="btn-primary h-8 px-3 text-[12.5px]"
                    disabled={importing || !importPath.trim()}
                    onClick={() => void runImport(importConflict)}
                  >
                    {importing ? '导入中...' : importConflict ? '确认覆盖' : '确认导入'}
                  </button>
                </div>
                {importError && (
                  <div role="alert" className="text-[12px] text-[var(--danger,#c0392b)]">
                    {importError}
                  </div>
                )}
                {importedPath && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--ink-secondary)]">
                    <span className="font-mono">已写入：{importedPath}</span>
                    <button
                      type="button"
                      className="btn-secondary px-2 py-0.5 text-[11.5px]"
                      onClick={() => {
                        void navigator.clipboard.writeText(importedPath).then(() => setCopiedPath(true)).catch(() => {});
                      }}
                    >
                      {copiedPath ? '已复制路径' : '复制路径'}
                    </button>
                  </div>
                )}
              </div>
            )}

            {sendMenuOpen && onSendArtifactToAgent && (
              <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5">
                <span className="text-[12px] text-[var(--ink-secondary)]">附加到输入框并切换目标：</span>
                {(['personal', 'codex', 'agy'] as const).map((agent) => (
                  <button
                    key={agent}
                    type="button"
                    className="btn-secondary h-7 px-2.5 text-[12px]"
                    onClick={() => {
                      onSendArtifactToAgent(current, agent);
                      onClose();
                    }}
                  >
                    @{agent}
                  </button>
                ))}
              </div>
            )}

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
