import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns2,
  FileCode2,
  FolderPlus,
  GitBranch,
  List,
  Loader2,
  RefreshCw,
  Rows2,
} from 'lucide-react';
import {
  getWorkbenchGitDiff,
  type GitDiffScope,
  type GitFileStatus,
  type WorkbenchGitDiffFile,
  type WorkbenchGitDiffResponse,
} from '../../api/client.js';
import { FileTypeIcon } from './FileTypeIcon.js';
import { firstAddedLineNumber, parsePatchToSplitRows } from './gitDiffParser.js';
import { SplitDiffTable } from './SplitDiffTable.js';

interface ParsedDiffLine {
  kind: 'hunk' | 'add' | 'del' | 'ctx' | 'meta';
  oldLine: number | null;
  newLine: number | null;
  marker: string;
  text: string;
}

function parsePatchLines(patch: string): ParsedDiffLine[] {
  if (!patch.trim()) return [];
  const rawLines = patch.split('\n');
  const out: ParsedDiffLine[] = [];
  let oldNum = 0;
  let newNum = 0;

  for (const raw of rawLines) {
    if (raw.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw);
      if (m) {
        oldNum = Number(m[1]);
        newNum = Number(m[2]);
      }
      out.push({
        kind: 'hunk',
        oldLine: null,
        newLine: null,
        marker: '@@',
        text: raw,
      });
    } else if (raw.startsWith('+')) {
      out.push({
        kind: 'add',
        oldLine: null,
        newLine: newNum++,
        marker: '+',
        text: raw.slice(1),
      });
    } else if (raw.startsWith('-')) {
      out.push({
        kind: 'del',
        oldLine: oldNum++,
        newLine: null,
        marker: '-',
        text: raw.slice(1),
      });
    } else if (raw.startsWith('\\') || raw.startsWith('...')) {
      out.push({
        kind: 'meta',
        oldLine: null,
        newLine: null,
        marker: '',
        text: raw,
      });
    } else {
      out.push({
        kind: 'ctx',
        oldLine: oldNum++,
        newLine: newNum++,
        marker: ' ',
        text: raw.startsWith(' ') ? raw.slice(1) : raw,
      });
    }
  }
  return out;
}

function statusLabel(status: GitFileStatus): { code: string; title: string } {
  switch (status) {
    case 'A':
      return { code: 'A', title: 'Added' };
    case 'D':
      return { code: 'D', title: 'Deleted' };
    case 'R':
      return { code: 'R', title: 'Renamed' };
    case 'U':
      return { code: 'U', title: 'Untracked' };
    case 'C':
      return { code: 'C', title: 'Copied' };
    case 'M':
    default:
      return { code: 'M', title: 'Modified' };
  }
}

interface Props {
  workspacePath: string;
  refreshKey?: number;
  onBindWorkspace: () => void;
  onOpenFile: (relPath: string, line?: number) => void;
}

export function ReviewPane({
  workspacePath,
  refreshKey = 0,
  onBindWorkspace,
  onOpenFile,
}: Props) {
  const [scope, setScope] = useState<GitDiffScope>('all');
  const [viewMode, setViewMode] = useState<'split' | 'unified'>('split');
  const [data, setData] = useState<WorkbenchGitDiffResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [showFileRail, setShowFileRail] = useState(true);
  const [activePath, setActivePath] = useState<string>('');
  const cardRefs = useRef<Record<string, HTMLElement | null>>({});

  const loadDiff = useCallback(async (silent = false) => {
    if (!workspacePath.trim()) {
      setData(null);
      setError('');
      return;
    }
    if (!silent) setLoading(true);
    setError('');
    try {
      const res = await getWorkbenchGitDiff(workspacePath, scope);
      setData(res);
      setActivePath((prev) =>
        res.files.some((f) => f.path === prev) ? prev : (res.files[0]?.path ?? ''),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取 Git 差异失败');
    } finally {
      if (!silent) setLoading(false);
    }
  }, [workspacePath, scope]);

  useEffect(() => {
    void loadDiff(false);
  }, [loadDiff]);

  useEffect(() => {
    if (refreshKey > 0 && workspacePath.trim()) {
      void loadDiff(true);
    }
  }, [refreshKey, workspacePath, loadDiff]);

  function scrollToFile(filePath: string) {
    setActivePath(filePath);
    setCollapsedFiles((prev) => (prev[filePath] ? { ...prev, [filePath]: false } : prev));
    const el = cardRefs.current[filePath];
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  if (!workspacePath.trim()) {
    return (
      <div className="wb-empty-state">
        <GitBranch size={26} className="text-[var(--wb-muted)]" />
        <div className="wb-empty-title">尚未绑定本地工作区</div>
        <p className="wb-empty-desc">绑定包含 Git 仓库的工作区目录后，即可在这里实时审查所有代码变更差异。</p>
        <button type="button" className="btn-secondary" onClick={onBindWorkspace}>
          <FolderPlus size={14} />
          <span>绑定工作区</span>
        </button>
      </div>
    );
  }

  return (
    <div className="wb-review">
      <header className="wb-subheader">
        <div className="wb-subheader-left">
          {data?.isGitRepo && data.branch && (
            <span className="wb-branch-pill" title={`当前分支: ${data.branch}`}>
              <GitBranch size={12} />
              <span>{data.branch}</span>
              {(data.ahead > 0 || data.behind > 0) && (
                <span className="wb-branch-sync">
                  {data.ahead > 0 ? `↑${data.ahead}` : ''}
                  {data.behind > 0 ? `↓${data.behind}` : ''}
                </span>
              )}
            </span>
          )}

          <div className="wb-scope-group" role="group" aria-label="Diff 范围">
            {(
              [
                ['all', 'All'],
                ['unstaged', 'Unstaged'],
                ['staged', 'Staged'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className="wb-scope-btn"
                aria-pressed={scope === val}
                onClick={() => setScope(val)}
              >
                {label}
              </button>
            ))}
          </div>

          {data?.isGitRepo && (
            <span className="wb-diff-totals">
              <span className="wb-muted">{data.files.length} files</span>
              <span className="wb-diff-plus">+{data.totalAdditions}</span>
              <span className="wb-diff-minus">-{data.totalDeletions}</span>
            </span>
          )}
        </div>

        <div className="wb-subheader-right">
          <div className="wb-scope-group" role="group" aria-label="Diff 视图模式">
            <button
              type="button"
              className="wb-scope-btn wb-split-mode-btn"
              aria-pressed={viewMode === 'split'}
              onClick={() => setViewMode('split')}
            >
              <Columns2 size={12.5} aria-hidden="true" />
              <span>双栏</span>
            </button>
            <button
              type="button"
              className="wb-scope-btn wb-split-mode-btn"
              aria-pressed={viewMode === 'unified'}
              onClick={() => setViewMode('unified')}
            >
              <Rows2 size={12.5} aria-hidden="true" />
              <span>单栏</span>
            </button>
          </div>
          <button
            type="button"
            className="wb-icon-btn"
            title="刷新 Git Diff"
            aria-label="刷新 Git Diff"
            disabled={loading}
            onClick={() => void loadDiff(false)}
          >
            <RefreshCw size={14} className={loading ? 'spin' : undefined} />
          </button>
          <button
            type="button"
            className="wb-circle-toggle"
            aria-pressed={showFileRail}
            title={showFileRail ? '隐藏变更文件列表' : '显示变更文件列表'}
            aria-label={showFileRail ? '隐藏变更文件列表' : '显示变更文件列表'}
            onClick={() => setShowFileRail((prev) => !prev)}
          >
            <List size={14} />
          </button>
        </div>
      </header>

      {error && (
        <div role="alert" className="wb-inline-error">
          {error}
        </div>
      )}

      {loading && !data ? (
        <div className="wb-empty-state">
          <Loader2 size={20} className="spin text-[var(--wb-muted)]" />
          <span className="wb-empty-desc">正在读取 Git 变更...</span>
        </div>
      ) : data && !data.isGitRepo ? (
        <div className="wb-empty-state">
          <GitBranch size={24} className="text-[var(--wb-muted)]" />
          <div className="wb-empty-title">当前目录不是 Git 仓库</div>
          <p className="wb-empty-desc">{workspacePath}</p>
        </div>
      ) : data && data.files.length === 0 ? (
        <div className="wb-empty-state">
          <CheckCircle2 size={26} className="text-[var(--good)]" />
          <div className="wb-empty-title">Working tree clean</div>
          <p className="wb-empty-desc">
            {scope === 'staged'
              ? '当前没有已暂存（staged）的变更。'
              : scope === 'unstaged'
                ? '当前没有未暂存的变更。'
                : '工作区干净，没有任何未提交的改动。'}
          </p>
        </div>
      ) : (
        <div className="wb-split-body">
          <div className="wb-review-stream">
            {data?.files.map((file) => (
              <DiffFileCard
                key={file.path}
                file={file}
                viewMode={viewMode}
                collapsed={Boolean(collapsedFiles[file.path])}
                onToggle={() =>
                  setCollapsedFiles((prev) => ({ ...prev, [file.path]: !prev[file.path] }))
                }
                onOpenFile={onOpenFile}
                registerRef={(el) => {
                  cardRefs.current[file.path] = el;
                }}
              />
            ))}
          </div>

          {showFileRail && data && data.files.length > 0 && (
            <aside className="wb-right-rail" aria-label="Changed files">
              <div className="wb-rail-section-title">Changed Files ({data.files.length})</div>
              <div className="wb-rail-list">
                {data.files.map((file) => {
                  const baseName = file.path.split('/').pop() || file.path;
                  const st = statusLabel(file.status);
                  return (
                    <button
                      key={file.path}
                      type="button"
                      className="wb-rail-item"
                      data-active={activePath === file.path ? 'true' : undefined}
                      title={file.path}
                      onClick={() => scrollToFile(file.path)}
                    >
                      <span className="wb-git-badge" data-status={file.status} title={st.title}>
                        {st.code}
                      </span>
                      <FileTypeIcon name={baseName} size={14} />
                      <span className="min-w-0 flex-1 truncate text-left">{baseName}</span>
                      <span className="wb-rail-diff-counts">
                        {file.additions > 0 && <span className="wb-diff-plus">+{file.additions}</span>}
                        {file.deletions > 0 && <span className="wb-diff-minus">-{file.deletions}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
            </aside>
          )}
        </div>
      )}
    </div>
  );
}

function DiffFileCard({
  file,
  viewMode,
  collapsed,
  onToggle,
  onOpenFile,
  registerRef,
}: {
  file: WorkbenchGitDiffFile;
  viewMode: 'split' | 'unified';
  collapsed: boolean;
  onToggle: () => void;
  onOpenFile: (relPath: string, line?: number) => void;
  registerRef: (el: HTMLElement | null) => void;
}) {
  const unifiedLines = useMemo(
    () => (collapsed || file.isBinary || viewMode !== 'unified' ? [] : parsePatchLines(file.patch)),
    [collapsed, file.isBinary, file.patch, viewMode],
  );
  const splitRows = useMemo(
    () => (collapsed || file.isBinary || viewMode !== 'split' ? [] : parsePatchToSplitRows(file.patch)),
    [collapsed, file.isBinary, file.patch, viewMode],
  );
  const st = statusLabel(file.status);
  const baseName = file.path.split('/').pop() || file.path;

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
          <span className="wb-git-badge" data-status={file.status} title={st.title}>
            {st.code}
          </span>
          <FileTypeIcon name={baseName} size={14} />
          <span className="wb-diff-path truncate" title={file.path}>
            {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
          </span>
        </button>

        <div className="wb-diff-card-meta">
          {file.additions > 0 && <span className="wb-diff-plus">+{file.additions}</span>}
          {file.deletions > 0 && <span className="wb-diff-minus">-{file.deletions}</span>}
          {file.status !== 'D' && (
            <button
              type="button"
              className="wb-icon-btn"
              title={`在 File 视图打开 ${file.path}`}
              aria-label={`打开文件 ${file.path}`}
              onClick={() => {
                const firstAdded = collapsed
                  ? firstAddedLineNumber(parsePatchToSplitRows(file.patch))
                  : viewMode === 'split'
                    ? firstAddedLineNumber(splitRows)
                    : (unifiedLines.find((l) => l.newLine !== null)?.newLine ?? undefined);
                onOpenFile(file.path, firstAdded);
              }}
            >
              <FileCode2 size={14} />
            </button>
          )}
        </div>
      </header>

      {!collapsed && (
        file.isBinary ? (
          <div className="wb-diff-empty">Binary file changed</div>
        ) : viewMode === 'split' ? (
          splitRows.length === 0 ? (
            <div className="wb-diff-empty">No textual line changes</div>
          ) : (
            <SplitDiffTable
              rows={splitRows}
              leftHeader={file.status === 'U' ? '变更前（未跟踪）' : '变更前'}
              rightHeader="变更后"
            />
          )
        ) : (
          <div className="wb-diff-table-wrap">
            {unifiedLines.length === 0 ? (
              <div className="wb-diff-empty">No textual line changes</div>
            ) : (
              <div className="wb-diff-rows">
                {unifiedLines.map((line, idx) => (
                  <div key={idx} className="wb-diff-row" data-kind={line.kind}>
                    {line.kind === 'hunk' || line.kind === 'meta' ? (
                      <div className="wb-diff-hunk-cell">{line.text}</div>
                    ) : (
                      <>
                        <span className="wb-diff-ln">{line.oldLine ?? ''}</span>
                        <span className="wb-diff-ln">{line.newLine ?? ''}</span>
                        <span className="wb-diff-sign">{line.marker}</span>
                        <span className="wb-diff-code">{line.text || ' '}</span>
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )
      )}
    </section>
  );
}
