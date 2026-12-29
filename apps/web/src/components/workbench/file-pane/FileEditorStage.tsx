import type { KeyboardEvent, RefObject } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Loader2,
  Menu,
  Paperclip,
  Pencil,
  Plus,
  Save,
  X,
} from 'lucide-react';
import { buildLocalFileUrl } from '../../../api/client.js';
import { formatBytes } from '../../../format.js';
import { FileTypeIcon } from '../FileTypeIcon.js';
import { CodeMinimap } from './CodeMinimap.js';
import type { OpenFileTabState } from './highlight.js';

interface FileTopBarProps {
  openTabs: OpenFileTabState[];
  currentTab?: OpenFileTabState;
  hasWorkspace: boolean;
  quickOpen: boolean;
  isDirty: boolean;
  saving: boolean;
  editing: boolean;
  openingExternal: boolean;
  openedExternal: boolean;
  copiedPath: boolean;
  copyTargetPath: string;
  canGoBack: boolean;
  canGoForward: boolean;
  showTree: boolean;
  onSelectTab: (tab: OpenFileTabState) => void;
  onCloseTab: (path: string) => void;
  onToggleQuickOpen: () => void;
  onSave: () => void;
  onToggleEditing: () => void;
  onOpenExternal: (absPath: string, fileName: string) => void;
  onCopyPath: (copyTargetPath: string) => void;
  onNavigateBack: () => void;
  onNavigateForward: () => void;
  onToggleTree: () => void;
}

export function FileTopBar({
  openTabs,
  currentTab,
  hasWorkspace,
  quickOpen,
  isDirty,
  saving,
  editing,
  openingExternal,
  openedExternal,
  copiedPath,
  copyTargetPath,
  canGoBack,
  canGoForward,
  showTree,
  onSelectTab,
  onCloseTab,
  onToggleQuickOpen,
  onSave,
  onToggleEditing,
  onOpenExternal,
  onCopyPath,
  onNavigateBack,
  onNavigateForward,
  onToggleTree,
}: FileTopBarProps) {
  return (
    <header className="flex h-[35px] shrink-0 items-center justify-between gap-2 border-b border-[var(--wb-border)] bg-[color-mix(in_srgb,var(--wb-chrome)_65%,var(--wb-bg))] ps-1.5 pe-2">
      <div
        className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        role="tablist"
        aria-label="Open files"
      >
        {openTabs.map((tab) => {
          const isSelected = tab.path === currentTab?.path;
          const tabDirty =
            tab.draftContent !== undefined &&
            tab.payload &&
            tab.draftContent !== tab.payload.content;
          return (
            <div
              key={tab.path}
              className="relative inline-flex shrink-0 items-center rounded-[6px] text-[var(--wb-muted)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink-secondary)] data-[active=true]:bg-[var(--wb-surface)] data-[active=true]:text-[var(--wb-ink)] data-[active=true]:shadow-[inset_0_-2px_0_var(--wb-focus-blue)]"
              data-active={isSelected ? 'true' : undefined}
            >
              <button
                type="button"
                role="tab"
                aria-selected={isSelected}
                className="inline-flex h-[27px] items-center justify-center gap-1.5 rounded-[6px] ps-[9px] pe-[22px] text-[12.5px] font-medium text-inherit"
                title={tab.absPath ?? tab.path}
                onClick={() => onSelectTab(tab)}
              >
                <FileTypeIcon name={tab.name} size={14} />
                <span className="max-w-[148px] overflow-hidden text-ellipsis whitespace-nowrap">
                  {tab.name}
                </span>
                {tabDirty && (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-[var(--warn)]"
                    aria-label="Unsaved changes"
                  />
                )}
              </button>
              <button
                type="button"
                className="absolute end-1 inline-flex size-4 items-center justify-center rounded-[4px] p-0 text-[var(--wb-muted)] opacity-70 hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)] hover:opacity-100"
                title={`关闭 ${tab.name}`}
                aria-label={`关闭 ${tab.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(tab.path);
                }}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}

        {hasWorkspace && (
          <button
            type="button"
            className="wb-icon-btn"
            title="快速打开文件"
            aria-label="快速打开文件"
            aria-expanded={quickOpen}
            onClick={onToggleQuickOpen}
          >
            <Plus size={15} />
          </button>
        )}
      </div>

      <div className="inline-flex shrink-0 items-center gap-[3px]">
        {isDirty && !currentTab?.readOnly && (
          <button
            type="button"
            className="inline-flex h-[23px] items-center justify-center gap-1 rounded-[6px] bg-[var(--wb-focus-blue)] px-2 text-[11.5px] font-semibold text-white"
            disabled={saving}
            title="保存修改 (Ctrl/Cmd+S)"
            onClick={onSave}
          >
            <Save size={12} />
            <span>{saving ? 'Saving...' : 'Save'}</span>
          </button>
        )}

        {currentTab?.readOnly && (
          <span
            className="inline-flex h-[21px] items-center whitespace-nowrap rounded-full border border-[var(--wb-border-strong)] bg-[var(--wb-elevated)] px-[7px] text-[11px] font-medium text-[var(--wb-muted)]"
            title="工作区外本地文件（只读预览）"
          >
            只读
          </span>
        )}

        {currentTab?.payload && !currentTab.payload.isBinary && !currentTab.readOnly && (
          <button
            type="button"
            className="wb-icon-btn"
            aria-pressed={editing}
            title={editing ? '切换到高亮代码预览' : '编辑当前文件'}
            aria-label={editing ? '切换到高亮代码预览' : '编辑当前文件'}
            onClick={onToggleEditing}
          >
            <Pencil size={13.5} />
          </button>
        )}

        {currentTab?.payload?.absPath && (
          <button
            type="button"
            className="wb-icon-btn"
            disabled={openingExternal}
            title={openedExternal ? '已用系统默认程序打开' : '用系统默认程序打开'}
            aria-label={`用系统默认程序打开 ${currentTab.name}`}
            onClick={() => onOpenExternal(currentTab.payload!.absPath, currentTab.name)}
          >
            {openedExternal ? (
              <Check size={13.5} className="text-[var(--good)]" aria-hidden="true" />
            ) : (
              <ExternalLink size={13.5} aria-hidden="true" />
            )}
          </button>
        )}

        {currentTab && (
          <button
            type="button"
            className="wb-icon-btn"
            title={copiedPath ? '已复制文件路径' : `复制引用路径 (${copyTargetPath})`}
            aria-label="复制文件路径"
            onClick={() => onCopyPath(copyTargetPath)}
          >
            {copiedPath ? <Check size={13.5} className="text-[var(--good)]" /> : <Paperclip size={13.5} />}
          </button>
        )}

        <span className="mx-[3px] h-3.5 w-px bg-[var(--wb-border-strong)]" aria-hidden="true" />

        <button
          type="button"
          className="wb-icon-btn"
          disabled={!canGoBack}
          title="上一个文件"
          aria-label="上一个文件"
          onClick={onNavigateBack}
        >
          <ChevronLeft size={14} />
        </button>

        <button
          type="button"
          className="wb-icon-btn"
          disabled={!canGoForward}
          title="下一个文件"
          aria-label="下一个文件"
          onClick={onNavigateForward}
        >
          <ChevronRight size={14} />
        </button>

        {hasWorkspace && (
          <button
            type="button"
            className="inline-flex size-[26px] items-center justify-center rounded-[6px] bg-[var(--wb-elevated)] p-0 text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)]"
            aria-pressed={showTree}
            title={showTree ? '隐藏目录文件树' : '显示目录文件树'}
            aria-label={showTree ? '隐藏目录文件树' : '显示目录文件树'}
            onClick={onToggleTree}
          >
            <Menu size={14} />
          </button>
        )}
      </div>
    </header>
  );
}

interface FileEditorStageProps {
  hasWorkspace: boolean;
  currentTab?: OpenFileTabState;
  editing: boolean;
  activeText: string;
  rawLines: string[];
  highlightedLines: string[];
  activeLine: number | null;
  activeEndLine: number | null;
  dark: boolean;
  openingExternal: boolean;
  scrollerRef: RefObject<HTMLDivElement | null>;
  scrollMetrics: {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
  };
  onDraftChange: (path: string, value: string) => void;
  onEditorKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  onOpenExternal: (absPath: string, fileName: string) => void;
  onScrollMetricsChange: (metrics: {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
  }) => void;
  onSelectLine: (lineNumber: number) => void;
}

export function FileEditorStage({
  hasWorkspace,
  currentTab,
  editing,
  activeText,
  rawLines,
  highlightedLines,
  activeLine,
  activeEndLine,
  dark,
  openingExternal,
  scrollerRef,
  scrollMetrics,
  onDraftChange,
  onEditorKeyDown,
  onOpenExternal,
  onScrollMetricsChange,
  onSelectLine,
}: FileEditorStageProps) {
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 bg-[light-dark(#fffdf9,#15171a)]">
      {!currentTab ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-7 text-center">
          <span className="m-0 max-w-[320px] text-[12.5px] leading-[1.55] text-[var(--wb-muted)]">
            {hasWorkspace
              ? '从右侧文件树点击任意文件即可查看内容'
              : '从对话中点击本地文件链接即可在此只读预览'}
          </span>
        </div>
      ) : currentTab.loading ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-7 text-center">
          <Loader2 size={18} className="spin text-[var(--wb-muted)]" />
          <span className="m-0 max-w-[320px] text-[12.5px] leading-[1.55] text-[var(--wb-muted)]">
            正在加载 {currentTab.name}...
          </span>
        </div>
      ) : currentTab.error ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-7 text-center">
          <span role="alert" className="text-[13px] text-[var(--danger)]">
            {currentTab.error}
          </span>
        </div>
      ) : currentTab.payload?.isImage && currentTab.payload.isBinary ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 overflow-auto p-5">
          <img
            src={buildLocalFileUrl(currentTab.payload.absPath)}
            alt={currentTab.name}
            className="max-h-[72vh] max-w-full rounded-[8px] border border-[var(--wb-border)] object-contain"
          />
          <div className="flex items-center gap-2.5 font-mono text-[11.5px] text-[var(--wb-muted)]">
            <span>{currentTab.path}</span>
            <span>{formatBytes(currentTab.payload.size)}</span>
          </div>
        </div>
      ) : currentTab.payload?.isPdf ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col items-center gap-2.5 p-3.5">
          <iframe
            title={currentTab.name}
            src={buildLocalFileUrl(currentTab.payload.absPath)}
            className="min-h-[320px] w-full flex-1 rounded-[8px] border border-[var(--wb-border)] bg-white"
          />
          <div className="flex items-center gap-2.5 font-mono text-[11.5px] text-[var(--wb-muted)]">
            <span>{currentTab.path}</span>
            <span>{formatBytes(currentTab.payload.size)}</span>
          </div>
        </div>
      ) : currentTab.payload?.isBinary ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-7 text-center">
          <div className="text-[13.5px] font-semibold text-[var(--wb-ink)]">{currentTab.name}</div>
          <p className="m-0 max-w-[320px] text-[12.5px] leading-[1.55] text-[var(--wb-muted)]">
            二进制文件（{currentTab.payload.mimeType}，{formatBytes(currentTab.payload.size)}）
          </p>
          <div className="inline-flex flex-wrap items-center justify-center gap-2">
            {currentTab.payload.absPath && (
              <button
                type="button"
                className="btn-secondary"
                disabled={openingExternal}
                onClick={() => onOpenExternal(currentTab.payload!.absPath, currentTab.name)}
              >
                <ExternalLink size={14} aria-hidden="true" />
                <span>用系统程序打开</span>
              </button>
            )}
            <a
              href={buildLocalFileUrl(currentTab.payload.absPath, { download: true })}
              download={currentTab.name}
              className="btn-secondary no-underline"
            >
              <Download size={14} aria-hidden="true" />
              <span>下载文件</span>
            </a>
          </div>
        </div>
      ) : editing ? (
        <div className="flex min-h-0 min-w-0 flex-1">
          <textarea
            className="h-full w-full flex-1 resize-none overflow-auto border-0 bg-transparent px-3.5 py-2.5 font-['JetBrainsMono_Nerd_Font','JetBrains_Mono',ui-monospace,monospace] text-[12.5px] leading-[1.55] whitespace-pre text-[var(--wb-ink)] outline-none max-[780px]:text-[16px]"
            spellCheck={false}
            value={activeText}
            onChange={(e) => onDraftChange(currentTab.path, e.target.value)}
            onKeyDown={onEditorKeyDown}
            aria-label={`Edit ${currentTab.path}`}
          />
        </div>
      ) : (
        <>
          <div
            ref={scrollerRef}
            className="min-w-0 flex-1 overflow-auto overscroll-contain pt-2 pb-6 [scrollbar-gutter:stable]"
            onScroll={(e) => {
              const el = e.currentTarget;
              onScrollMetricsChange({
                scrollTop: el.scrollTop,
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
              });
            }}
          >
            <div className="flex min-w-max flex-col font-['JetBrainsMono_Nerd_Font','JetBrains_Mono',ui-monospace,monospace] text-[12.5px] leading-[1.54]">
              {highlightedLines.map((htmlLine, idx) => {
                const lineNumber = idx + 1;
                const isActiveLine =
                  activeLine !== null &&
                  lineNumber >= activeLine &&
                  lineNumber <= (activeEndLine ?? activeLine);
                return (
                  <div
                    key={lineNumber}
                    data-ln={lineNumber}
                    className="group flex items-baseline pe-4 hover:bg-[color-mix(in_srgb,var(--wb-hover)_45%,transparent)] data-[active=true]:bg-[color-mix(in_srgb,var(--wb-focus-blue)_14%,transparent)]"
                    data-active={isActiveLine ? 'true' : undefined}
                    onClick={() => onSelectLine(lineNumber)}
                  >
                    <span className="w-[46px] shrink-0 select-none pe-3.5 text-right tabular-nums text-[light-dark(#9a9184,#5c6370)] group-data-[active=true]:text-[var(--wb-ink)]">
                      {lineNumber}
                    </span>
                    <span
                      className="hljs whitespace-pre text-[light-dark(#28241e,#d7dae0)]"
                      dangerouslySetInnerHTML={{ __html: htmlLine || ' ' }}
                    />
                  </div>
                );
              })}
            </div>
            {currentTab.payload?.truncated && (
              <div className="mx-3.5 mt-2 rounded-[6px] bg-[var(--warn-soft)] px-2.5 py-1.5 text-[11.5px] text-[var(--warn)]">
                文件较大（{formatBytes(currentTab.payload.size)}），已展示前 2 MiB 内容。
              </div>
            )}
          </div>

          {rawLines.length > 8 && (
            <div className="contents @max-[600px]/workbench:hidden">
              <CodeMinimap
                lines={rawLines}
                dark={dark}
                scrollTop={scrollMetrics.scrollTop}
                scrollHeight={scrollMetrics.scrollHeight}
                clientHeight={scrollMetrics.clientHeight}
                onScrub={(ratio) => {
                  const el = scrollerRef.current;
                  if (!el) return;
                  el.scrollTop = ratio * Math.max(0, el.scrollHeight - el.clientHeight);
                }}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}
