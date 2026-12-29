import {
  ChevronDown,
  ChevronRight,
  Circle,
  Loader2,
  Search,
  X,
} from 'lucide-react';
import type { WorkbenchTreeEntry } from '../../../api/client.js';
import { FileTypeIcon, FolderTypeIcon } from '../FileTypeIcon.js';

interface QuickOpenPanelProps {
  quickQuery: string;
  quickMatches: Array<{ path: string; name: string }>;
  onQueryChange: (query: string) => void;
  onSelectFile: (path: string) => void;
  onClose: () => void;
}

export function QuickOpenPanel({
  quickQuery,
  quickMatches,
  onQueryChange,
  onSelectFile,
  onClose,
}: QuickOpenPanelProps) {
  return (
    <div className="shrink-0 border-b border-[var(--wb-border)] bg-[var(--wb-surface)] px-2 py-1.5">
      <div className="flex h-[30px] items-center gap-[7px] rounded-[7px] border border-[var(--wb-focus-blue)] bg-[var(--wb-bg)] ps-[9px] pe-1">
        <Search size={13} className="text-[var(--wb-muted)]" />
        <input
          type="text"
          className="min-w-0 flex-1 border-0 bg-transparent text-[12.5px] text-[var(--wb-ink)] outline-none max-[780px]:text-[16px]"
          autoFocus
          value={quickQuery}
          onChange={(e) => onQueryChange(e.target.value)}
          placeholder="输入文件名或相对路径快速打开..."
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              onClose();
            } else if (e.key === 'Enter' && quickMatches[0]) {
              e.preventDefault();
              onSelectFile(quickMatches[0].path);
            }
          }}
        />
        <button
          type="button"
          className="wb-icon-btn"
          aria-label="关闭快速打开"
          onClick={onClose}
        >
          <X size={13} />
        </button>
      </div>
      {quickMatches.length > 0 && (
        <div className="mt-[5px] flex max-h-[190px] flex-col gap-px overflow-y-auto">
          {quickMatches.map((item) => (
            <button
              key={item.path}
              type="button"
              className="inline-flex h-[27px] w-full items-center justify-start gap-[7px] rounded-[6px] px-2 text-[12px] text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)]"
              onClick={() => onSelectFile(item.path)}
            >
              <FileTypeIcon name={item.name} size={14} />
              <span className="font-medium">{item.name}</span>
              <span className="truncate font-mono text-[11px] text-[var(--wb-muted)]">
                {item.path}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface FileTreeSidebarProps {
  workspacePath: string;
  workspaceName: string;
  rootExpanded: boolean;
  treeByDir: Record<string, WorkbenchTreeEntry[]>;
  expandedDirs: Record<string, boolean>;
  loadingDirs: Record<string, boolean>;
  selectedPath?: string;
  onToggleRoot: () => void;
  onToggleFolder: (relDir: string) => void;
  onSelectFile: (path: string) => void;
}

export function FileTreeSidebar({
  workspacePath,
  workspaceName,
  rootExpanded,
  treeByDir,
  expandedDirs,
  loadingDirs,
  selectedPath,
  onToggleRoot,
  onToggleFolder,
  onSelectFile,
}: FileTreeSidebarProps) {
  function renderTreeNodes(dirKey: string, depth: number) {
    const entries = treeByDir[dirKey] ?? [];
    return entries.map((entry) => {
      const paddingLeft = 14 + depth * 14;
      if (entry.kind === 'directory') {
        const open = Boolean(expandedDirs[entry.path]);
        const busy = Boolean(loadingDirs[entry.path]);
        return (
          <div key={entry.path}>
            <button
              type="button"
              className="inline-flex h-[25px] w-full items-center justify-start gap-1.5 rounded-none pe-2 text-[12.5px] font-[450] text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)] data-[selected=true]:bg-[light-dark(#e3dbc9,#242930)] data-[selected=true]:font-[550] data-[selected=true]:text-[var(--wb-ink)] data-[selected=true]:shadow-[inset_2px_0_0_var(--wb-focus-blue)] [@media(pointer:coarse)]:h-8"
              style={{ paddingInlineStart: `${paddingLeft}px` }}
              aria-expanded={open}
              title={entry.path}
              onClick={() => onToggleFolder(entry.path)}
            >
              {busy ? (
                <Loader2 size={12} className="spin shrink-0 text-[var(--wb-muted)]" />
              ) : open ? (
                <ChevronDown size={13} className="shrink-0 text-[var(--wb-muted)]" />
              ) : (
                <ChevronRight size={13} className="shrink-0 text-[var(--wb-muted)]" />
              )}
              <FolderTypeIcon name={entry.name} open={open} size={14} />
              <span className="truncate">{entry.name}</span>
            </button>
            {open && renderTreeNodes(entry.path, depth + 1)}
          </div>
        );
      }

      const isSelected = selectedPath === entry.path;
      return (
        <button
          key={entry.path}
          type="button"
          className="inline-flex h-[25px] w-full items-center justify-start gap-1.5 rounded-none pe-2 text-[12.5px] font-[450] text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)] data-[selected=true]:bg-[light-dark(#e3dbc9,#242930)] data-[selected=true]:font-[550] data-[selected=true]:text-[var(--wb-ink)] data-[selected=true]:shadow-[inset_2px_0_0_var(--wb-focus-blue)] [@media(pointer:coarse)]:h-8"
          data-selected={isSelected ? 'true' : undefined}
          style={{ paddingInlineStart: `${paddingLeft + 15}px` }}
          title={entry.path}
          onClick={() => onSelectFile(entry.path)}
        >
          <FileTypeIcon name={entry.name} size={14} />
          <span className="truncate">{entry.name}</span>
        </button>
      );
    });
  }

  return (
    <aside
      className="flex min-h-0 w-[220px] shrink-0 flex-col border-s border-[var(--wb-border)] bg-[light-dark(#f5f0e6,#131518)] @max-[600px]/workbench:absolute @max-[600px]/workbench:inset-y-0 @max-[600px]/workbench:end-0 @max-[600px]/workbench:z-20 @max-[600px]/workbench:w-[min(244px,80%)] @max-[600px]/workbench:shadow-2xl"
      aria-label="Workspace file tree"
    >
      <button
        type="button"
        className="inline-flex h-[29px] w-full shrink-0 items-center justify-start gap-1.5 rounded-none ps-2 pe-2.5 text-[12.5px] text-[var(--wb-ink)] hover:bg-[var(--wb-hover)]"
        aria-expanded={rootExpanded}
        title={workspacePath}
        onClick={onToggleRoot}
      >
        {rootExpanded ? (
          <ChevronDown size={13} className="shrink-0 text-[var(--wb-muted)]" />
        ) : (
          <ChevronRight size={13} className="shrink-0 text-[var(--wb-muted)]" />
        )}
        <Circle size={12} className="shrink-0 text-[var(--wb-muted)]" />
        <span className="truncate font-medium">
          {workspaceName || workspacePath.split('/').filter(Boolean).pop() || workspacePath}
        </span>
      </button>

      {rootExpanded && (
        <div className="flex-1 overflow-y-auto overscroll-contain pb-4">
          {renderTreeNodes('', 0)}
        </div>
      )}
    </aside>
  );
}
