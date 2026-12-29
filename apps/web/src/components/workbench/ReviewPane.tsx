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

const GIT_BADGE_CLASS =
  'inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] bg-[var(--wb-elevated)] font-mono text-[10.5px] font-bold text-[var(--wb-ink-secondary)] data-[status=M]:bg-[var(--warn-soft)] data-[status=M]:text-[var(--warn)] data-[status=A]:bg-[var(--diff-add-bg)] data-[status=A]:text-[var(--diff-add-ink)] data-[status=U]:bg-[var(--diff-add-bg)] data-[status=U]:text-[var(--diff-add-ink)] data-[status=D]:bg-[var(--diff-del-bg)] data-[status=D]:text-[var(--diff-del-ink)] data-[status=R]:bg-[var(--diff-hunk-bg)] data-[status=R]:text-[var(--diff-hunk-ink)] data-[status=C]:bg-[var(--diff-hunk-bg)] data-[status=C]:text-[var(--diff-hunk-ink)]';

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
  const [viewMode, setViewMode] = useState<'split' | 'unified'>(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 640px)').matches
      ? 'unified'
      : 'split',
  );
  const [data, setData] = useState<WorkbenchGitDiffResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [showFileRail, setShowFileRail] = useState(
    () => typeof window === 'undefined' || !window.matchMedia('(max-width: 640px)').matches,
  );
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
    if (window.matchMedia('(max-width: 640px)').matches) {
      setShowFileRail(false);
    }
  }

  if (!workspacePath.trim()) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-7 text-center">
        <GitBranch size={26} className="text-[var(--wb-muted)]" />
        <div className="text-[13.5px] font-semibold text-[var(--wb-ink)]">尚未绑定本地工作区</div>
        <p className="m-0 max-w-[320px] text-[12.5px] leading-[1.55] text-[var(--wb-muted)]">
          绑定包含 Git 仓库的工作区目录后，即可在这里实时审查所有代码变更差异。
        </p>
        <button type="button" className="btn-secondary" onClick={onBindWorkspace}>
          <FolderPlus size={14} />
          <span>绑定工作区</span>
        </button>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-surface)_55%,var(--wb-bg))] px-3">
        <div className="flex min-w-0 items-center gap-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {data?.isGitRepo && data.branch && (
            <span
              className="inline-flex h-[22px] shrink-0 items-center gap-[5px] rounded-[6px] bg-[var(--wb-elevated)] px-2 font-mono text-[11.5px] font-[550] text-[var(--wb-ink)]"
              title={`当前分支: ${data.branch}`}
            >
              <GitBranch size={12} />
              <span>{data.branch}</span>
              {(data.ahead > 0 || data.behind > 0) && (
                <span className="text-[11px] text-[var(--wb-muted)]">
                  {data.ahead > 0 ? `↑${data.ahead}` : ''}
                  {data.behind > 0 ? `↓${data.behind}` : ''}
                </span>
              )}
            </span>
          )}

          <div
            className="inline-flex shrink-0 items-center gap-0.5 rounded-[7px] bg-[var(--wb-elevated)] p-0.5"
            role="group"
            aria-label="Diff 范围"
          >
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
                className="inline-flex h-5 items-center justify-center rounded-[5px] px-2 text-[11.5px] font-[550] text-[var(--wb-muted)] hover:text-[var(--wb-ink)] aria-pressed:bg-[var(--wb-surface)] aria-pressed:text-[var(--wb-ink)] aria-pressed:shadow-[0_1px_2px_rgba(0,0,0,0.12)]"
                aria-pressed={scope === val}
                onClick={() => setScope(val)}
              >
                {label}
              </button>
            ))}
          </div>

          {data?.isGitRepo && (
            <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11.5px]">
              <span className="text-[var(--wb-muted)]">{data.files.length} files</span>
              <span className="font-mono text-[11.5px] font-semibold text-[var(--diff-add-ink)]">
                +{data.totalAdditions}
              </span>
              <span className="font-mono text-[11.5px] font-semibold text-[var(--diff-del-ink)]">
                -{data.totalDeletions}
              </span>
            </span>
          )}
        </div>

        <div className="inline-flex shrink-0 items-center gap-1">
          <div
            className="inline-flex shrink-0 items-center gap-0.5 rounded-[7px] bg-[var(--wb-elevated)] p-0.5"
            role="group"
            aria-label="Diff 视图模式"
          >
            <button
              type="button"
              className="inline-flex h-5 items-center justify-center gap-1 rounded-[5px] px-2 text-[11.5px] font-[550] text-[var(--wb-muted)] hover:text-[var(--wb-ink)] aria-pressed:bg-[var(--wb-surface)] aria-pressed:text-[var(--wb-ink)] aria-pressed:shadow-[0_1px_2px_rgba(0,0,0,0.12)]"
              aria-pressed={viewMode === 'split'}
              onClick={() => setViewMode('split')}
            >
              <Columns2 size={12.5} aria-hidden="true" />
              <span>双栏</span>
            </button>
            <button
              type="button"
              className="inline-flex h-5 items-center justify-center gap-1 rounded-[5px] px-2 text-[11.5px] font-[550] text-[var(--wb-muted)] hover:text-[var(--wb-ink)] aria-pressed:bg-[var(--wb-surface)] aria-pressed:text-[var(--wb-ink)] aria-pressed:shadow-[0_1px_2px_rgba(0,0,0,0.12)]"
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
            className="inline-flex size-[27px] shrink-0 items-center justify-center rounded-full bg-[var(--wb-elevated)] p-0 text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)]"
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
        <div
          role="alert"
          className="mx-3 my-2 rounded-[8px] bg-[var(--danger-soft)] px-[11px] py-2 text-[12px] text-[var(--danger)]"
        >
          {error}
        </div>
      )}

      {loading && !data ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-7 text-center">
          <Loader2 size={20} className="spin text-[var(--wb-muted)]" />
          <span className="m-0 max-w-[320px] text-[12.5px] leading-[1.55] text-[var(--wb-muted)]">
            正在读取 Git 变更...
          </span>
        </div>
      ) : data && !data.isGitRepo ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-7 text-center">
          <GitBranch size={24} className="text-[var(--wb-muted)]" />
          <div className="text-[13.5px] font-semibold text-[var(--wb-ink)]">当前目录不是 Git 仓库</div>
          <p className="m-0 max-w-[320px] text-[12.5px] leading-[1.55] text-[var(--wb-muted)]">
            {workspacePath}
          </p>
        </div>
      ) : data && data.files.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-7 text-center">
          <CheckCircle2 size={26} className="text-[var(--good)]" />
          <div className="text-[13.5px] font-semibold text-[var(--wb-ink)]">Working tree clean</div>
          <p className="m-0 max-w-[320px] text-[12.5px] leading-[1.55] text-[var(--wb-muted)]">
            {scope === 'staged'
              ? '当前没有已暂存（staged）的变更。'
              : scope === 'unstaged'
                ? '当前没有未暂存的变更。'
                : '工作区干净，没有任何未提交的改动。'}
          </p>
        </div>
      ) : (
        <div className="relative flex min-h-0 min-w-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-3 pt-2.5 pb-6 [scrollbar-gutter:stable]">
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
            <>
              <button
                type="button"
                aria-label="关闭变更文件列表"
                className="hidden @max-[600px]/workbench:absolute @max-[600px]/workbench:inset-0 @max-[600px]/workbench:z-10 @max-[600px]/workbench:block @max-[600px]/workbench:rounded-none @max-[600px]/workbench:bg-black/35"
                onClick={() => setShowFileRail(false)}
              />
              <aside
                className="flex min-h-0 w-[214px] shrink-0 flex-col border-s border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-surface)_35%,var(--wb-bg))] @max-[600px]/workbench:absolute @max-[600px]/workbench:inset-y-0 @max-[600px]/workbench:end-0 @max-[600px]/workbench:z-20 @max-[600px]/workbench:w-[min(244px,80%)] @max-[600px]/workbench:bg-[var(--wb-surface)] @max-[600px]/workbench:shadow-2xl"
                aria-label="Changed files"
              >
              <div className="px-3 pt-2.5 pb-1.5 text-[11.5px] font-semibold text-[var(--wb-muted)]">
                Changed Files ({data.files.length})
              </div>
              <div className="flex flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain px-1.5 pt-0.5 pb-3">
                {data.files.map((file) => {
                  const baseName = file.path.split('/').pop() || file.path;
                  const st = statusLabel(file.status);
                  return (
                    <button
                      key={file.path}
                      type="button"
                      className="inline-flex h-7 w-full items-center justify-start gap-1.5 rounded-[7px] px-2 text-[12px] text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)] data-[active=true]:bg-[var(--wb-elevated)] data-[active=true]:text-[var(--wb-ink)]"
                      data-active={activePath === file.path ? 'true' : undefined}
                      title={file.path}
                      onClick={() => scrollToFile(file.path)}
                    >
                      <span className={GIT_BADGE_CLASS} data-status={file.status} title={st.title}>
                        {st.code}
                      </span>
                      <FileTypeIcon name={baseName} size={14} />
                      <span className="min-w-0 flex-1 truncate text-left">{baseName}</span>
                      <span className="inline-flex shrink-0 items-center gap-1">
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
                      </span>
                    </button>
                  );
                })}
              </div>
              </aside>
            </>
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
          <span className={GIT_BADGE_CLASS} data-status={file.status} title={st.title}>
            {st.code}
          </span>
          <FileTypeIcon name={baseName} size={14} />
          <span className="truncate font-mono text-[12px] font-[550]" title={file.path}>
            {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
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
          <div className="px-3.5 py-2.5 text-[12px] text-[var(--wb-muted)]">Binary file changed</div>
        ) : viewMode === 'split' ? (
          splitRows.length === 0 ? (
            <div className="px-3.5 py-2.5 text-[12px] text-[var(--wb-muted)]">No textual line changes</div>
          ) : (
            <SplitDiffTable
              rows={splitRows}
              leftHeader={file.status === 'U' ? '变更前（未跟踪）' : '变更前'}
              rightHeader="变更后"
            />
          )
        ) : (
          <div className="overflow-x-auto overscroll-x-contain">
            {unifiedLines.length === 0 ? (
              <div className="px-3.5 py-2.5 text-[12px] text-[var(--wb-muted)]">No textual line changes</div>
            ) : (
              <div className="flex min-w-max flex-col font-['JetBrainsMono_Nerd_Font','JetBrains_Mono',ui-monospace,monospace] text-[12px] leading-[1.5]">
                {unifiedLines.map((line, idx) => (
                  <div
                    key={idx}
                    className="flex items-stretch data-[kind=add]:bg-[var(--diff-add-bg)] data-[kind=add]:text-[var(--diff-add-ink)] data-[kind=del]:bg-[var(--diff-del-bg)] data-[kind=del]:text-[var(--diff-del-ink)] data-[kind=hunk]:bg-[var(--diff-hunk-bg)] data-[kind=hunk]:text-[var(--diff-hunk-ink)] data-[kind=meta]:bg-[var(--diff-hunk-bg)] data-[kind=meta]:text-[var(--diff-hunk-ink)]"
                    data-kind={line.kind}
                  >
                    {line.kind === 'hunk' || line.kind === 'meta' ? (
                      <div className="px-3 py-0.5 text-[11.5px] whitespace-pre">{line.text}</div>
                    ) : (
                      <>
                        <span className="w-[38px] shrink-0 select-none border-e border-[color-mix(in_srgb,var(--wb-border)_55%,transparent)] px-[5px] text-right tabular-nums text-[var(--wb-muted)] opacity-75">
                          {line.oldLine ?? ''}
                        </span>
                        <span className="w-[38px] shrink-0 select-none border-e border-[color-mix(in_srgb,var(--wb-border)_55%,transparent)] px-[5px] text-right tabular-nums text-[var(--wb-muted)] opacity-75">
                          {line.newLine ?? ''}
                        </span>
                        <span className="w-[18px] shrink-0 select-none text-center">{line.marker}</span>
                        <span className="pe-4 whitespace-pre">{line.text || ' '}</span>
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
