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
    <header className="wb-file-topbar">
      <div className="wb-file-tabs" role="tablist" aria-label="Open files">
        {openTabs.map((tab) => {
          const isSelected = tab.path === currentTab?.path;
          const tabDirty =
            tab.draftContent !== undefined &&
            tab.payload &&
            tab.draftContent !== tab.payload.content;
          return (
            <div
              key={tab.path}
              className="wb-file-tab"
              data-active={isSelected ? 'true' : undefined}
            >
              <button
                type="button"
                role="tab"
                aria-selected={isSelected}
                className="wb-file-tab-main"
                title={tab.absPath ?? tab.path}
                onClick={() => onSelectTab(tab)}
              >
                <FileTypeIcon name={tab.name} size={14} />
                <span className="wb-file-tab-label">{tab.name}</span>
                {tabDirty && <span className="wb-dirty-dot" aria-label="Unsaved changes" />}
              </button>
              <button
                type="button"
                className="wb-file-tab-close"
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

      <div className="wb-file-actions">
        {isDirty && !currentTab?.readOnly && (
          <button
            type="button"
            className="wb-save-pill"
            disabled={saving}
            title="保存修改 (Ctrl/Cmd+S)"
            onClick={onSave}
          >
            <Save size={12} />
            <span>{saving ? 'Saving...' : 'Save'}</span>
          </button>
        )}

        {currentTab?.readOnly && (
          <span className="wb-readonly-pill" title="工作区外本地文件（只读预览）">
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

        <span className="wb-toolbar-divider" aria-hidden="true" />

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
            className="wb-file-tree-toggle"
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
    <div className="wb-code-stage">
      {!currentTab ? (
        <div className="wb-empty-state">
          <span className="wb-empty-desc">
            {hasWorkspace
              ? '从右侧文件树点击任意文件即可查看内容'
              : '从对话中点击本地文件链接即可在此只读预览'}
          </span>
        </div>
      ) : currentTab.loading ? (
        <div className="wb-empty-state">
          <Loader2 size={18} className="spin text-[var(--wb-muted)]" />
          <span className="wb-empty-desc">正在加载 {currentTab.name}...</span>
        </div>
      ) : currentTab.error ? (
        <div className="wb-empty-state">
          <span role="alert" className="text-[13px] text-[var(--danger)]">
            {currentTab.error}
          </span>
        </div>
      ) : currentTab.payload?.isImage && currentTab.payload.isBinary ? (
        <div className="wb-image-stage">
          <img
            src={buildLocalFileUrl(currentTab.payload.absPath)}
            alt={currentTab.name}
            className="wb-image-preview"
          />
          <div className="wb-image-caption">
            <span>{currentTab.path}</span>
            <span>{formatBytes(currentTab.payload.size)}</span>
          </div>
        </div>
      ) : currentTab.payload?.isPdf ? (
        <div className="wb-pdf-stage">
          <iframe
            title={currentTab.name}
            src={buildLocalFileUrl(currentTab.payload.absPath)}
            className="wb-pdf-preview"
          />
          <div className="wb-image-caption">
            <span>{currentTab.path}</span>
            <span>{formatBytes(currentTab.payload.size)}</span>
          </div>
        </div>
      ) : currentTab.payload?.isBinary ? (
        <div className="wb-empty-state">
          <div className="wb-empty-title">{currentTab.name}</div>
          <p className="wb-empty-desc">
            二进制文件（{currentTab.payload.mimeType}，{formatBytes(currentTab.payload.size)}）
          </p>
          <div className="wb-binary-actions">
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
        <div className="wb-editor-wrap">
          <textarea
            className="wb-editor-textarea"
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
            className="wb-code-scroller"
            onScroll={(e) => {
              const el = e.currentTarget;
              onScrollMetricsChange({
                scrollTop: el.scrollTop,
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
              });
            }}
          >
            <div className="wb-code-lines">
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
                    className="wb-code-line"
                    data-active={isActiveLine ? 'true' : undefined}
                    onClick={() => onSelectLine(lineNumber)}
                  >
                    <span className="wb-code-gutter">{lineNumber}</span>
                    <span
                      className="wb-code-content hljs"
                      dangerouslySetInnerHTML={{ __html: htmlLine || ' ' }}
                    />
                  </div>
                );
              })}
            </div>
            {currentTab.payload?.truncated && (
              <div className="wb-truncated-banner">
                文件较大（{formatBytes(currentTab.payload.size)}），已展示前 2 MiB 内容。
              </div>
            )}
          </div>

          {rawLines.length > 8 && (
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
          )}
        </>
      )}
    </div>
  );
}
