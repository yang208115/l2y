import { useEffect, useMemo, useRef, useState } from 'react';
import { copyTextToClipboard } from '../../lib/clipboard.js';
import type { AgentKind, Artifact, ArtifactType } from '@l2y/shared';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  Download,
  FileCode2,
  FileDiff,
  FileJson,
  FileText,
  FolderInput,
  Image as ImageIcon,
  List,
  Package,
  Rows2,
  Send,
  TerminalSquare,
} from 'lucide-react';
import { Input } from '@/components/ui/input';
import {
  getArtifactContent,
  importArtifactToWorkspace,
  type ApiRequestError,
} from '../../api/client.js';
import { formatBytes, formatClockTime } from '../../format.js';
import { FileTypeIcon } from './FileTypeIcon.js';
import {
  parseGitDiffArtifact,
  type ParsedDiffFile,
  type SplitDiffRow,
  type UntrackedPreviewSection,
} from './gitDiffParser.js';
import { SplitDiffTable } from './SplitDiffTable.js';

export interface ArtifactSelectRequest {
  artifactId: string;
  seq: number;
}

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

const GIT_BADGE_CLASS =
  'inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] bg-[var(--wb-elevated)] font-mono text-[10.5px] font-bold text-[var(--wb-ink-secondary)] data-[status=M]:bg-[var(--warn-soft)] data-[status=M]:text-[var(--warn)] data-[status=A]:bg-[var(--diff-add-bg)] data-[status=A]:text-[var(--diff-add-ink)] data-[status=U]:bg-[var(--diff-add-bg)] data-[status=U]:text-[var(--diff-add-ink)] data-[status=D]:bg-[var(--diff-del-bg)] data-[status=D]:text-[var(--diff-del-ink)] data-[status=R]:bg-[var(--diff-hunk-bg)] data-[status=R]:text-[var(--diff-hunk-ink)] data-[status=C]:bg-[var(--diff-hunk-bg)] data-[status=C]:text-[var(--diff-hunk-ink)]';

function diffLineClass(line: string): string {
  const base = 'px-3.5 py-px whitespace-pre-wrap [overflow-wrap:anywhere]';
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
    return `${base} text-[var(--ink-muted)]`;
  }
  if (line.startsWith('@@')) return `${base} bg-[var(--diff-hunk-bg)] text-[var(--diff-hunk-ink)]`;
  if (line.startsWith('+')) return `${base} bg-[var(--diff-add-bg)] text-[var(--diff-add-ink)]`;
  if (line.startsWith('-')) return `${base} bg-[var(--diff-del-bg)] text-[var(--diff-del-ink)]`;
  return base;
}

interface Props {
  artifacts: Artifact[];
  workspacePath: string;
  selectedRequest?: ArtifactSelectRequest;
  onSendArtifactToAgent?: (artifact: Artifact, targetAgent?: AgentKind) => void;
}

export function ArtifactsPane({
  artifacts,
  workspacePath,
  selectedRequest,
  onSendArtifactToAgent,
}: Props) {
  const [id, setId] = useState<string | undefined>(selectedRequest?.artifactId);
  const [showList, setShowList] = useState(true);
  const current = artifacts.find((item) => item.id === id) ?? artifacts[0];
  const currentId = current?.id;
  const currentTitle = current?.title;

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
  const [diffViewMode, setDiffViewMode] = useState<'split' | 'unified'>(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches
      ? 'unified'
      : 'split',
  );
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const fileCardRefs = useRef<Record<string, HTMLElement | null>>({});

  useEffect(() => {
    if (!selectedRequest) return;
    setId(selectedRequest.artifactId);
  }, [selectedRequest?.seq, selectedRequest?.artifactId]);

  useEffect(() => {
    setImportOpen(false);
    setImportError('');
    setImportConflict(false);
    setImportedPath('');
    setSendMenuOpen(false);
    setCollapsedFiles({});
    fileCardRefs.current = {};
    if (currentTitle) {
      const clean = currentTitle.replace(/^[/\\]+/, '').replace(/[/\\:*?"<>|\r\n\0]+/g, '_').trim() || 'file';
      setImportPath(`uploads/${clean}`);
    } else {
      setImportPath('');
    }
  }, [currentId, currentTitle]);

  useEffect(() => {
    if (!copiedPath) return;
    const timer = window.setTimeout(() => setCopiedPath(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copiedPath]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!currentId) {
      setContent('');
      setIsBinary(false);
      setLoading(false);
      return;
    }
    let disposed = false;
    setLoading(true);
    setContent('');
    setIsBinary(false);
    void getArtifactContent(currentId)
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
  }, [currentId]);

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

  const currentMeta = current ? typeMeta(current.type, current.mimeType) : null;
  const inlineImage = isInlineImage(current);
  const parsedDiff = useMemo(
    () => (current?.type === 'git_diff' && content ? parseGitDiffArtifact(content) : null),
    [current?.type, content],
  );
  const canSplitDiff = Boolean(
    current?.type === 'git_diff'
      && parsedDiff
      && (parsedDiff.files.length > 0 || parsedDiff.untrackedFiles.length > 0),
  );

  function statusBadgeCode(rawStatus: string): string {
    if (rawStatus === '??') return 'U';
    return rawStatus.slice(0, 1) || 'M';
  }

  function scrollToDiffPath(targetPath: string) {
    if (!parsedDiff) return;
    const fileMatch = parsedDiff.files.find((f) => f.path === targetPath);
    const key = fileMatch ? fileMatch.key : `untracked:${targetPath}`;
    setCollapsedFiles((prev) => (prev[key] ? { ...prev, [key]: false } : prev));
    const el = fileCardRefs.current[key];
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-surface)_55%,var(--wb-bg))] px-3">
        <div className="flex min-w-0 items-center gap-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <Package size={13.5} className="shrink-0 text-[var(--wb-muted)]" aria-hidden="true" />
          <span className="whitespace-nowrap text-[12.5px] font-semibold text-[var(--wb-ink)]">会话产物</span>
          <span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--wb-elevated)] px-[5px] text-[11px] font-semibold tabular-nums text-[var(--wb-ink-secondary)]">
            {artifacts.length}
          </span>
        </div>
        {artifacts.length > 0 && (
          <div className="inline-flex shrink-0 items-center gap-1">
            <button
              type="button"
              className="wb-icon-btn"
              aria-pressed={showList}
              title={showList ? '隐藏产物列表' : '显示产物列表'}
              aria-label={showList ? '隐藏产物列表' : '显示产物列表'}
              onClick={() => setShowList((prev) => !prev)}
            >
              <List size={14} />
            </button>
          </div>
        )}
      </div>

      {current && currentMeta ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col @[680px]/workbench:flex-row">
          {showList && (
            <div
              className="flex max-h-[184px] shrink-0 flex-col gap-[3px] overflow-y-auto overscroll-contain border-b border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-surface)_35%,var(--wb-bg))] p-2 [scrollbar-gutter:stable] @[680px]/workbench:max-h-none @[680px]/workbench:w-[200px] @[680px]/workbench:border-e @[680px]/workbench:border-b-0 @[980px]/workbench:w-[224px]"
              role="list"
              aria-label="产物列表"
            >
              {artifacts.map((art) => {
                const { Icon } = typeMeta(art.type, art.mimeType);
                const isSelected = art.id === current.id;
                return (
                  <button
                    key={art.id}
                    type="button"
                    className="flex w-full min-w-0 flex-col items-stretch justify-center gap-1 rounded-[8px] border border-transparent px-2.5 py-2 text-start text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)] aria-[current=true]:border-[color-mix(in_srgb,var(--accent)_28%,transparent)] aria-[current=true]:bg-[var(--accent-soft)] aria-[current=true]:text-[var(--wb-ink)]"
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => setId(art.id)}
                  >
                    <div className="flex min-w-0 items-center gap-[7px]">
                      <Icon size={13.5} className="shrink-0 text-[var(--wb-muted)]" aria-hidden="true" />
                      <span className="truncate text-[12.5px] font-medium">{art.title}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="agent-tag" data-agent={art.producer}>
                        {art.producer}
                      </span>
                      <span className="font-mono text-[var(--wb-muted)]">{formatBytes(art.byteSize)}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2.5 p-3">
            <div className="flex min-w-0 flex-wrap items-start justify-between gap-2 border-b border-[var(--wb-border)] pb-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="m-0 text-[13.5px] font-semibold text-[var(--wb-ink)] [overflow-wrap:anywhere]">
                    {current.title}
                  </h2>
                  <span className="agent-tag shrink-0" data-agent={current.producer}>
                    {current.producer}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-[var(--wb-muted)]">
                  <span>{currentMeta.label}</span>
                  <span className="font-mono">{formatBytes(current.byteSize)}</span>
                  <span>{formatClockTime(current.createdAt)}</span>
                </div>
                {current.summary && !(current.type === 'git_diff' && parsedDiff?.statusItems.length) && (
                  <p className="m-0 mt-1.5 text-[12px] leading-[1.5] text-[var(--wb-ink-secondary)] [overflow-wrap:anywhere]">
                    {current.summary}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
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
                      <FolderInput size={13.5} />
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
                        <Send size={13.5} />
                        <span>交给 Agent</span>
                      </button>
                    )}
                    <a
                      href={`/api/artifacts/${current.id}/raw`}
                      download={current.title}
                      className="btn-secondary shrink-0 no-underline"
                    >
                      <Download size={13.5} />
                      <span>下载原文件</span>
                    </a>
                  </>
                )}
                {!isBinary && !inlineImage && (
                  <>
                    {canSplitDiff && (
                      <div
                        className="inline-flex shrink-0 items-center gap-0.5 rounded-[7px] bg-[var(--wb-elevated)] p-0.5"
                        role="group"
                        aria-label="Diff 视图模式"
                      >
                        <button
                          type="button"
                          className="inline-flex h-5 items-center justify-center gap-1 rounded-[5px] px-2 text-[11.5px] font-[550] text-[var(--wb-muted)] hover:text-[var(--wb-ink)] aria-pressed:bg-[var(--wb-surface)] aria-pressed:text-[var(--wb-ink)] aria-pressed:shadow-[0_1px_2px_rgba(0,0,0,0.12)]"
                          aria-pressed={diffViewMode === 'split'}
                          onClick={() => setDiffViewMode('split')}
                        >
                          <Columns2 size={12.5} aria-hidden="true" />
                          <span>双栏</span>
                        </button>
                        <button
                          type="button"
                          className="inline-flex h-5 items-center justify-center gap-1 rounded-[5px] px-2 text-[11.5px] font-[550] text-[var(--wb-muted)] hover:text-[var(--wb-ink)] aria-pressed:bg-[var(--wb-surface)] aria-pressed:text-[var(--wb-ink)] aria-pressed:shadow-[0_1px_2px_rgba(0,0,0,0.12)]"
                          aria-pressed={diffViewMode === 'unified'}
                          onClick={() => setDiffViewMode('unified')}
                        >
                          <Rows2 size={12.5} aria-hidden="true" />
                          <span>单栏</span>
                        </button>
                      </div>
                    )}
                    <button
                      type="button"
                      className="btn-secondary shrink-0"
                      disabled={loading || !content}
                      onClick={() => {
                        void copyTextToClipboard(content).then((ok) => {
                          if (ok) setCopied(true);
                        });
                      }}
                    >
                      {copied ? <Check size={13.5} /> : <Copy size={13.5} />}
                      <span>{copied ? '已复制' : '复制'}</span>
                    </button>
                  </>
                )}
              </div>
            </div>

            {importOpen && workspacePath && (
              <div className="flex flex-col gap-2 rounded-[8px] border border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-surface)_60%,var(--wb-bg))] px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <label className="text-[12px] font-medium text-[var(--ink-secondary)] shrink-0">
                    工作区相对路径
                  </label>
                  <Input
                    type="text"
                    className="h-8 min-w-[160px] flex-1 bg-[var(--bg-canvas)] px-2.5 font-mono text-[12.5px]"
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
                    className="btn-primary h-8 px-3 text-[12.5px] shrink-0"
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
                    <span className="font-mono break-all">已写入：{importedPath}</span>
                    <button
                      type="button"
                      className="btn-secondary px-2 py-0.5 text-[11.5px] shrink-0"
                      onClick={() => {
                        void copyTextToClipboard(importedPath).then((ok) => {
                          if (ok) setCopiedPath(true);
                        });
                      }}
                    >
                      {copiedPath ? '已复制路径' : '复制路径'}
                    </button>
                  </div>
                )}
              </div>
            )}

            {sendMenuOpen && onSendArtifactToAgent && (
              <div className="flex flex-wrap items-center gap-1.5 rounded-[8px] border border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-surface)_60%,var(--wb-bg))] px-3 py-2">
                <span className="text-[12px] text-[var(--ink-secondary)]">附加到输入框并切换目标：</span>
                {(['personal', 'codex', 'agy'] as const).map((agent) => (
                  <button
                    key={agent}
                    type="button"
                    className="btn-secondary h-7 px-2.5 text-[12px]"
                    onClick={() => {
                      onSendArtifactToAgent(current, agent);
                      setSendMenuOpen(false);
                    }}
                  >
                    @{agent}
                  </button>
                ))}
              </div>
            )}

            {canSplitDiff && diffViewMode === 'split' && parsedDiff && !loading && !inlineImage && !isBinary ? (
              <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2.5 overflow-auto overscroll-contain rounded-[9px] border border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-bg)_65%,var(--wb-surface))] p-2.5 text-[12px] leading-[1.55] [scrollbar-gutter:stable]">
                {parsedDiff.notes.map((note, idx) => (
                  <div
                    key={idx}
                    className="rounded-[8px] border border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-surface)_75%,var(--wb-bg))] px-[11px] py-2 text-[12px] leading-[1.5] text-[var(--wb-ink-secondary)] [overflow-wrap:anywhere]"
                  >
                    {note}
                  </div>
                ))}

                {parsedDiff.statusItems.length > 0 && (
                  <details
                    className="shrink-0 overflow-clip rounded-[8px] border border-[var(--wb-border)] bg-[var(--wb-surface)]"
                    open={parsedDiff.files.length === 0 ? true : undefined}
                  >
                    <summary className="cursor-pointer select-none px-[11px] py-[7px] text-[12px] font-[550] text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)]">
                      变更路径 ({parsedDiff.statusItems.length})
                    </summary>
                    <div className="flex flex-col gap-0.5 border-t border-[var(--wb-border)] px-1.5 pt-1 pb-2">
                      {parsedDiff.statusItems.map((item, idx) => {
                        const code = statusBadgeCode(item.status);
                        const hasCard =
                          parsedDiff.files.some((f) => f.path === item.path)
                          || parsedDiff.untrackedFiles.some((u) => u.path === item.path);
                        const label = item.oldPath ? `${item.oldPath} → ${item.path}` : item.path;
                        const contentNode = (
                          <>
                            <span className={GIT_BADGE_CLASS} data-status={code}>
                              {code}
                            </span>
                            <span className="min-w-0 truncate font-mono text-[11.5px]">{label}</span>
                            {item.note && (
                              <span className="ms-auto shrink-0 text-[11px] text-[var(--wb-muted)]">
                                {item.note}
                              </span>
                            )}
                          </>
                        );
                        return hasCard ? (
                          <button
                            key={`${item.path}-${idx}`}
                            type="button"
                            className="flex w-full min-w-0 items-center justify-start gap-[7px] rounded-[6px] px-2 py-[5px] text-start text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)]"
                            title={label}
                            onClick={() => scrollToDiffPath(item.path)}
                          >
                            {contentNode}
                          </button>
                        ) : (
                          <div
                            key={`${item.path}-${idx}`}
                            className="flex w-full min-w-0 items-center justify-start gap-[7px] rounded-[6px] px-2 py-[5px] text-start text-[var(--wb-ink-secondary)]"
                            title={label}
                          >
                            {contentNode}
                          </div>
                        );
                      })}
                    </div>
                  </details>
                )}

                {parsedDiff.files.map((file) => (
                  <SplitDiffFileCard
                    key={file.key}
                    file={file}
                    collapsed={Boolean(collapsedFiles[file.key])}
                    onToggle={() =>
                      setCollapsedFiles((prev) => ({
                        ...prev,
                        [file.key]: !prev[file.key],
                      }))
                    }
                    registerRef={(el) => {
                      fileCardRefs.current[file.key] = el;
                    }}
                  />
                ))}

                {parsedDiff.untrackedFiles.map((section) => {
                  const cardKey = `untracked:${section.path}`;
                  return (
                    <UntrackedSplitCard
                      key={cardKey}
                      section={section}
                      collapsed={Boolean(collapsedFiles[cardKey])}
                      onToggle={() =>
                        setCollapsedFiles((prev) => ({
                          ...prev,
                          [cardKey]: !prev[cardKey],
                        }))
                      }
                      registerRef={(el) => {
                        fileCardRefs.current[cardKey] = el;
                      }}
                    />
                  );
                })}

                {parsedDiff.diffNotice && (
                  <div className="rounded-[8px] border border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-surface)_75%,var(--wb-bg))] px-[11px] py-2 text-[12px] leading-[1.5] text-[var(--wb-ink-secondary)] [overflow-wrap:anywhere]">
                    {parsedDiff.diffNotice}
                  </div>
                )}

                {parsedDiff.truncatedNotice && (
                  <div className="rounded-[8px] border border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-surface)_75%,var(--wb-bg))] px-[11px] py-2 text-[12px] leading-[1.5] text-[var(--wb-ink-secondary)] [overflow-wrap:anywhere]">
                    {parsedDiff.truncatedNotice}
                  </div>
                )}

                {parsedDiff.redactedLines.length > 0 && (
                  <div className="rounded-[8px] border border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-surface)_75%,var(--wb-bg))] px-[11px] py-2 text-[12px] leading-[1.5] text-[var(--wb-ink-secondary)] [overflow-wrap:anywhere]">
                    <div className="font-medium mb-1">已脱敏或超大路径（省略内容）：</div>
                    {parsedDiff.redactedLines.map((line, idx) => (
                      <div key={idx} className="font-mono text-[11.5px]">
                        {line}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className="min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain rounded-[9px] border border-[var(--wb-border)] bg-[var(--wb-surface)] py-2.5 font-mono text-[12px] leading-[1.55] [scrollbar-gutter:stable]">
                {loading ? (
                  <div className="px-4 py-2 text-[var(--wb-muted)]">正在加载产物...</div>
                ) : inlineImage ? (
                  <div className="flex items-center justify-center p-3">
                    <img
                      src={`/api/artifacts/${current.id}/raw`}
                      alt={current.title}
                      className="block max-h-[62dvh] max-w-full rounded-[8px] object-contain"
                    />
                  </div>
                ) : isBinary ? (
                  <div className="px-4 py-4 text-[12.5px] text-[var(--wb-muted)]">
                    此文件为二进制格式（{current.mimeType || 'application/octet-stream'}，{formatBytes(current.byteSize)}），请点击上方「下载原文件」查看。
                  </div>
                ) : !content ? (
                  <div className="px-4 py-2 text-[var(--wb-muted)]">（空产物）</div>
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
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-7 text-center">
          <Package size={24} className="text-[var(--wb-muted)]" aria-hidden="true" />
          <p className="text-[13.5px] font-semibold text-[var(--wb-ink)]">暂无会话产物</p>
          <p className="m-0 max-w-[320px] text-[12.5px] leading-[1.55] text-[var(--wb-muted)]">
            当前会话产生的上传附件、生成图片、Git 差异、命令日志和文件快照会汇集在这里。
          </p>
        </div>
      )}
    </div>
  );
}

function diffStatusTitle(status: ParsedDiffFile['status']): string {
  switch (status) {
    case 'A':
      return 'Added';
    case 'D':
      return 'Deleted';
    case 'R':
      return 'Renamed';
    case 'C':
      return 'Copied';
    case 'M':
    default:
      return 'Modified';
  }
}

function SplitDiffFileCard({
  file,
  collapsed,
  onToggle,
  registerRef,
}: {
  file: ParsedDiffFile;
  collapsed: boolean;
  onToggle: () => void;
  registerRef: (el: HTMLElement | null) => void;
}) {
  const baseName = file.path.split('/').pop() || file.path;
  const displayPath = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;

  return (
    <section
      ref={registerRef}
      className="shrink-0 overflow-clip rounded-[9px] border border-[var(--wb-border)] bg-[var(--wb-surface)]"
    >
      <header className="flex h-[34px] items-center justify-between gap-2 border-b border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-elevated)_45%,var(--wb-surface))] ps-2 pe-1.5">
        <button
          type="button"
          className="inline-flex h-7 min-w-0 flex-1 items-center justify-start gap-1.5 rounded-[6px] px-1 text-[var(--wb-ink)] hover:bg-[var(--wb-hover)]"
          aria-expanded={!collapsed}
          onClick={onToggle}
        >
          {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          <span className={GIT_BADGE_CLASS} data-status={file.status} title={diffStatusTitle(file.status)}>
            {file.status}
          </span>
          <FileTypeIcon name={baseName} size={14} />
          <span className="truncate font-mono text-[12px] font-[550]" title={displayPath}>
            {displayPath}
          </span>
        </button>

        <div className="inline-flex shrink-0 items-center gap-1.5">
          {file.additions > 0 && (
            <span className="font-mono text-[11.5px] font-semibold text-[var(--diff-add-ink)]">
              +{file.additions}
            </span>
          )}
          {file.deletions > 0 && (
            <span className="font-mono text-[11.5px] font-semibold text-[var(--diff-del-ink)]">
              -{file.deletions}
            </span>
          )}
        </div>
      </header>

      {!collapsed && (
        file.isBinary ? (
          <div className="px-3.5 py-2.5 text-[12px] text-[var(--wb-muted)]">
            二进制文件已变更（无法按行对比）
          </div>
        ) : file.rows.length === 0 ? (
          <div className="px-3.5 py-2.5 text-[12px] text-[var(--wb-muted)]">
            {file.metaLines.length > 0 ? file.metaLines.join(' · ') : 'No textual line changes'}
          </div>
        ) : (
          <SplitDiffTable rows={file.rows} />
        )
      )}
    </section>
  );
}

function UntrackedSplitCard({
  section,
  collapsed,
  onToggle,
  registerRef,
}: {
  section: UntrackedPreviewSection;
  collapsed: boolean;
  onToggle: () => void;
  registerRef: (el: HTMLElement | null) => void;
}) {
  const lines = useMemo(() => section.content.split('\n'), [section.content]);
  const rows = useMemo<SplitDiffRow[]>(
    () =>
      lines.map((text, idx) => ({
        kind: 'pair',
        left: { kind: 'empty', lineNumber: null, marker: '', text: '' },
        right: { kind: 'add', lineNumber: idx + 1, marker: '+', text },
      })),
    [lines],
  );
  const baseName = section.path.split('/').pop() || section.path;

  return (
    <section
      ref={registerRef}
      className="shrink-0 overflow-clip rounded-[9px] border border-[var(--wb-border)] bg-[var(--wb-surface)]"
    >
      <header className="flex h-[34px] items-center justify-between gap-2 border-b border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-elevated)_45%,var(--wb-surface))] ps-2 pe-1.5">
        <button
          type="button"
          className="inline-flex h-7 min-w-0 flex-1 items-center justify-start gap-1.5 rounded-[6px] px-1 text-[var(--wb-ink)] hover:bg-[var(--wb-hover)]"
          aria-expanded={!collapsed}
          onClick={onToggle}
        >
          {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          <span className={GIT_BADGE_CLASS} data-status="U" title="Untracked">
            U
          </span>
          <FileTypeIcon name={baseName} size={14} />
          <span className="truncate font-mono text-[12px] font-[550]" title={section.path}>
            {section.path}
          </span>
        </button>

        <div className="inline-flex shrink-0 items-center gap-1.5">
          <span className="font-mono text-[11.5px] font-semibold text-[var(--diff-add-ink)]">
            +{lines.length}
          </span>
        </div>
      </header>

      {!collapsed && (
        <SplitDiffTable rows={rows} leftHeader="变更前（未跟踪）" rightHeader="变更后" />
      )}
    </section>
  );
}
