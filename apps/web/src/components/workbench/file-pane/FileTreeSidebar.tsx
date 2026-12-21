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
    <div className="wb-quick-open">
      <div className="wb-quick-open-input">
        <Search size={13} className="text-[var(--wb-muted)]" />
        <input
          type="text"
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
        <div className="wb-quick-open-list">
          {quickMatches.map((item) => (
            <button
              key={item.path}
              type="button"
              className="wb-quick-open-item"
              onClick={() => onSelectFile(item.path)}
            >
              <FileTypeIcon name={item.name} size={14} />
              <span className="font-medium">{item.name}</span>
              <span className="wb-muted truncate font-mono text-[11px]">{item.path}</span>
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
              className="wb-tree-row"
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
          className="wb-tree-row"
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
    <aside className="wb-file-tree" aria-label="Workspace file tree">
      <button
        type="button"
        className="wb-tree-root"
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
        <div className="wb-tree-scroll">{renderTreeNodes('', 0)}</div>
      )}
    </aside>
  );
}
