import { useEffect, useRef, useState } from 'react';
import {
  File,
  Files,
  FolderOpen,
  MoreVertical,
  Package,
  Search,
  SquareTerminal,
} from 'lucide-react';
import { searchWorkbenchFiles } from '../../api/client.js';
import { FileTypeIcon } from './FileTypeIcon.js';

export type WorkbenchToolKind = 'review' | 'file' | 'terminal';

interface Props {
  workspacePath: string;
  artifactCount: number;
  onSelectTool: (kind: WorkbenchToolKind) => void;
  onOpenFile: (relPath: string) => void;
  onBindWorkspace: () => void;
  onOpenArtifacts: () => void;
}

const LAUNCHER_ITEMS: ReadonlyArray<{
  kind: WorkbenchToolKind;
  label: string;
  Icon: typeof Files;
}> = [
  { kind: 'review', label: 'Review', Icon: Files },
  { kind: 'file', label: 'File', Icon: File },
  { kind: 'terminal', label: 'Terminal', Icon: SquareTerminal },
];

export function WorkbenchLauncher({
  workspacePath,
  artifactCount,
  onSelectTool,
  onOpenFile,
  onBindWorkspace,
  onOpenArtifacts,
}: Props) {
  const [query, setQuery] = useState('');
  const [matchedFiles, setMatchedFiles] = useState<Array<{ path: string; name: string }>>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [menuOpen]);

  useEffect(() => {
    const q = query.trim();
    if (!q || !workspacePath) {
      setMatchedFiles([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void searchWorkbenchFiles(workspacePath, q, 10)
        .then((files) => {
          if (!cancelled) setMatchedFiles(files);
        })
        .catch(() => {
          if (!cancelled) setMatchedFiles([]);
        });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, workspacePath]);

  const trimmedQuery = query.trim();
  const visibleItems = trimmedQuery
    ? LAUNCHER_ITEMS.filter((item) =>
        item.label.toLowerCase().includes(trimmedQuery.toLowerCase()),
      )
    : LAUNCHER_ITEMS;

  function handleSubmit() {
    if (!trimmedQuery) return;
    if (visibleItems.length > 0) {
      onSelectTool(visibleItems[0].kind);
      return;
    }
    if (matchedFiles.length > 0) {
      onOpenFile(matchedFiles[0].path);
    }
  }

  return (
    <div className="wb-launcher">
      <div className="wb-launcher-inner">
        <div className="wb-launcher-search-row">
          <form
            className="wb-launcher-search"
            onSubmit={(e) => {
              e.preventDefault();
              handleSubmit();
            }}
          >
            <Search size={15} className="wb-launcher-search-icon" aria-hidden="true" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search tools or files"
              aria-label="Search tools or workspace files"
            />
          </form>

          <div className="wb-launcher-more-wrap" ref={menuRef}>
            <button
              type="button"
              className="wb-icon-btn"
              title="更多操作"
              aria-label="更多操作"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((prev) => !prev)}
            >
              <MoreVertical size={15} />
            </button>
            {menuOpen && (
              <div className="wb-dropdown-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="wb-dropdown-item"
                  onClick={() => {
                    setMenuOpen(false);
                    onBindWorkspace();
                  }}
                >
                  <FolderOpen size={14} />
                  <span>{workspacePath ? '切换工作区目录' : '绑定工作区目录'}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="wb-dropdown-item"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenArtifacts();
                  }}
                >
                  <Package size={14} />
                  <span>查看会话产物 ({artifactCount})</span>
                </button>
              </div>
            )}
          </div>
        </div>

        <nav className="wb-launcher-list" aria-label="Workbench tools">
          {visibleItems.map(({ kind, label, Icon }) => (
            <button
              key={kind}
              type="button"
              className="wb-launcher-item"
              onClick={() => onSelectTool(kind)}
            >
              <Icon size={16} className="wb-launcher-item-icon" />
              <span className="flex-1 text-left">{label}</span>
            </button>
          ))}

          {matchedFiles.length > 0 && (
            <div className="wb-launcher-files">
              <div className="wb-launcher-section-label">Files</div>
              {matchedFiles.map((file) => (
                <button
                  key={file.path}
                  type="button"
                  className="wb-launcher-item"
                  onClick={() => onOpenFile(file.path)}
                >
                  <FileTypeIcon name={file.name} size={15} />
                  <span className="truncate text-left">{file.name}</span>
                  <span className="wb-launcher-file-path truncate">{file.path}</span>
                </button>
              ))}
            </div>
          )}
        </nav>
      </div>
    </div>
  );
}
