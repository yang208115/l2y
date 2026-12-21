import { useEffect, useMemo, useRef, useState } from 'react';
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

function diffLineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
    return 'diff-line meta';
  }
  if (line.startsWith('@@')) return 'diff-line hunk';
  if (line.startsWith('+')) return 'diff-line add';
  if (line.startsWith('-')) return 'diff-line del';
  return 'diff-line';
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
  const [diffViewMode, setDiffViewMode] = useState<'split' | 'unified'>('split');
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
    <div className="wb-artifacts-pane">
      <div className="wb-subheader">
        <div className="wb-subheader-left">
          <Package size={13.5} className="shrink-0 wb-muted" aria-hidden="true" />
          <span className="wb-artifacts-heading">会话产物</span>
          <span className="wb-launcher-badge shrink-0">{artifacts.length}</span>
        </div>
        {artifacts.length > 0 && (
          <div className="wb-subheader-right">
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
        <div className="wb-artifacts-body">
          {showList && (
            <div className="wb-artifacts-list" role="list" aria-label="产物列表">
              {artifacts.map((art) => {
                const { Icon } = typeMeta(art.type, art.mimeType);
                const isSelected = art.id === current.id;
                return (
                  <button
                    key={art.id}
                    type="button"
                    className="wb-artifacts-item"
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => setId(art.id)}
                  >
                    <div className="wb-artifacts-item-top">
                      <Icon size={13.5} className="shrink-0 wb-muted" aria-hidden="true" />
                      <span className="truncate text-[12.5px] font-medium">{art.title}</span>
                    </div>
                    <div className="wb-artifacts-item-meta">
                      <span className="agent-tag" data-agent={art.producer}>
                        {art.producer}
                      </span>
                      <span className="font-mono wb-muted">{formatBytes(art.byteSize)}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          <div className="wb-artifacts-detail">
            <div className="wb-artifacts-detail-head">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="wb-artifacts-title">{current.title}</h2>
                  <span className="agent-tag shrink-0" data-agent={current.producer}>
                    {current.producer}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] wb-muted">
                  <span>{currentMeta.label}</span>
                  <span className="font-mono">{formatBytes(current.byteSize)}</span>
                  <span>{formatClockTime(current.createdAt)}</span>
                </div>
                {current.summary && !(current.type === 'git_diff' && parsedDiff?.statusItems.length) && (
                  <p className="wb-artifacts-summary">{current.summary}</p>
                )}
              </div>

              <div className="wb-artifacts-actions">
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
                      <div className="wb-scope-group" role="group" aria-label="Diff 视图模式">
                        <button
                          type="button"
                          className="wb-scope-btn wb-split-mode-btn"
                          aria-pressed={diffViewMode === 'split'}
                          onClick={() => setDiffViewMode('split')}
                        >
                          <Columns2 size={12.5} aria-hidden="true" />
                          <span>双栏</span>
                        </button>
                        <button
                          type="button"
                          className="wb-scope-btn wb-split-mode-btn"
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
                        void navigator.clipboard.writeText(content).then(() => setCopied(true)).catch(() => {});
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
              <div className="wb-artifacts-panel-box">
                <div className="flex flex-wrap items-center gap-2">
                  <label className="text-[12px] font-medium text-[var(--ink-secondary)] shrink-0">
                    工作区相对路径
                  </label>
                  <input
                    type="text"
                    className="input h-8 min-w-[160px] flex-1 px-2.5 text-[12.5px] font-mono"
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
              <div className="wb-artifacts-send-bar">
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
              <div className="wb-artifacts-viewer wb-artifacts-viewer-cards">
                {parsedDiff.notes.map((note, idx) => (
                  <div key={idx} className="wb-split-note">
                    {note}
                  </div>
                ))}

                {parsedDiff.statusItems.length > 0 && (
                  <details
                    className="wb-split-summary"
                    open={parsedDiff.files.length === 0 ? true : undefined}
                  >
                    <summary>变更路径 ({parsedDiff.statusItems.length})</summary>
                    <div className="wb-split-summary-list">
                      {parsedDiff.statusItems.map((item, idx) => {
                        const code = statusBadgeCode(item.status);
                        const hasCard =
                          parsedDiff.files.some((f) => f.path === item.path)
                          || parsedDiff.untrackedFiles.some((u) => u.path === item.path);
                        const label = item.oldPath ? `${item.oldPath} → ${item.path}` : item.path;
                        const contentNode = (
                          <>
                            <span className="wb-git-badge" data-status={code}>
                              {code}
                            </span>
                            <span className="min-w-0 truncate font-mono text-[11.5px]">{label}</span>
                            {item.note && (
                              <span className="wb-split-summary-note shrink-0">{item.note}</span>
                            )}
                          </>
                        );
                        return hasCard ? (
                          <button
                            key={`${item.path}-${idx}`}
                            type="button"
                            className="wb-split-summary-item"
                            title={label}
                            onClick={() => scrollToDiffPath(item.path)}
                          >
                            {contentNode}
                          </button>
                        ) : (
                          <div
                            key={`${item.path}-${idx}`}
                            className="wb-split-summary-item is-static"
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
                  <div className="wb-split-note">{parsedDiff.diffNotice}</div>
                )}

                {parsedDiff.truncatedNotice && (
                  <div className="wb-split-note">{parsedDiff.truncatedNotice}</div>
                )}

                {parsedDiff.redactedLines.length > 0 && (
                  <div className="wb-split-note">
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
              <div className="wb-artifacts-viewer">
                {loading ? (
                  <div className="px-4 py-2 wb-muted">正在加载产物...</div>
                ) : inlineImage ? (
                  <div className="wb-artifacts-image-wrap">
                    <img
                      src={`/api/artifacts/${current.id}/raw`}
                      alt={current.title}
                      className="wb-artifacts-image-preview"
                    />
                  </div>
                ) : isBinary ? (
                  <div className="px-4 py-4 text-[12.5px] wb-muted">
                    此文件为二进制格式（{current.mimeType || 'application/octet-stream'}，{formatBytes(current.byteSize)}），请点击上方「下载原文件」查看。
                  </div>
                ) : !content ? (
                  <div className="px-4 py-2 wb-muted">（空产物）</div>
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
        <div className="wb-empty-state">
          <Package size={24} className="wb-muted" aria-hidden="true" />
          <p className="wb-empty-title">暂无会话产物</p>
          <p className="wb-empty-desc">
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
    <section ref={registerRef} className="wb-diff-card">
      <header className="wb-diff-card-head">
        <button
          type="button"
          className="wb-diff-card-toggle"
          aria-expanded={!collapsed}
          onClick={onToggle}
        >
          {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          <span className="wb-git-badge" data-status={file.status} title={diffStatusTitle(file.status)}>
            {file.status}
          </span>
          <FileTypeIcon name={baseName} size={14} />
          <span className="wb-diff-path truncate" title={displayPath}>
            {displayPath}
          </span>
        </button>

        <div className="wb-diff-card-meta">
          {file.additions > 0 && <span className="wb-diff-plus">+{file.additions}</span>}
          {file.deletions > 0 && <span className="wb-diff-minus">-{file.deletions}</span>}
        </div>
      </header>

      {!collapsed && (
        file.isBinary ? (
          <div className="wb-diff-empty">二进制文件已变更（无法按行对比）</div>
        ) : file.rows.length === 0 ? (
          <div className="wb-diff-empty">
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
    <section ref={registerRef} className="wb-diff-card">
      <header className="wb-diff-card-head">
        <button
          type="button"
          className="wb-diff-card-toggle"
          aria-expanded={!collapsed}
          onClick={onToggle}
        >
          {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          <span className="wb-git-badge" data-status="U" title="Untracked">
            U
          </span>
          <FileTypeIcon name={baseName} size={14} />
          <span className="wb-diff-path truncate" title={section.path}>
            {section.path}
          </span>
        </button>

        <div className="wb-diff-card-meta">
          <span className="wb-diff-plus">+{lines.length}</span>
        </div>
      </header>

      {!collapsed && (
        <SplitDiffTable rows={rows} leftHeader="变更前（未跟踪）" rightHeader="变更后" />
      )}
    </section>
  );
}
