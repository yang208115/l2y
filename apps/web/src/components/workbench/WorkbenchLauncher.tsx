import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  Clock,
  File,
  Files,
  FolderOpen,
  Gauge,
  MessageSquarePlus,
  MoreVertical,
  Package,
  Search,
  Sparkles,
  SquareTerminal,
} from 'lucide-react';
import { searchWorkbenchFiles } from '../../api/client.js';
import { FileTypeIcon } from './FileTypeIcon.js';
import {
  filterWorkbenchTools,
  type WorkbenchToolDescriptor,
  type WorkbenchToolKind,
} from './registry.js';

export type { WorkbenchToolKind };

function ToolIcon({
  icon,
  size = 16,
  className,
}: {
  icon: WorkbenchToolDescriptor['icon'];
  size?: number;
  className?: string;
}) {
  switch (icon) {
    case 'files':
      return <Files size={size} className={className} />;
    case 'file':
      return <File size={size} className={className} />;
    case 'terminal':
      return <SquareTerminal size={size} className={className} />;
    case 'side_question':
      return <MessageSquarePlus size={size} className={className} />;
    case 'activity':
      return <Activity size={size} className={className} />;
    case 'clock':
      return <Clock size={size} className={className} />;
    case 'gauge':
      return <Gauge size={size} className={className} />;
    case 'sparkles':
      return <Sparkles size={size} className={className} />;
    case 'bar_chart':
    default:
      return <BarChart3 size={size} className={className} />;
  }
}

interface Props {
  workspacePath: string;
  artifactCount: number;
  tools: readonly WorkbenchToolDescriptor[];
  onSelectTool: (kind: WorkbenchToolKind) => void;
  onOpenFile: (relPath: string) => void;
  onBindWorkspace: () => void;
  onOpenArtifacts: () => void;
}

export function WorkbenchLauncher({
  workspacePath,
  artifactCount,
  tools,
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
  const visibleItems = filterWorkbenchTools(tools, trimmedQuery);
  const builtinItems = visibleItems.filter((item) => item.source === 'builtin');
  const pluginItems = visibleItems.filter((item) => item.source === 'plugin');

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
          {builtinItems.map((item) => (
            <button
              key={item.kind}
              type="button"
              className="wb-launcher-item"
              onClick={() => onSelectTool(item.kind)}
            >
              <ToolIcon icon={item.icon} size={16} className="wb-launcher-item-icon" />
              <span className="flex-1 text-left">{item.label}</span>
            </button>
          ))}

          {pluginItems.length > 0 && (
            <div className="wb-launcher-files">
              <div className="wb-launcher-section-label">Plugins</div>
              {pluginItems.map((item) => (
                <button
                  key={item.kind}
                  type="button"
                  className="wb-launcher-item"
                  title={item.description}
                  onClick={() => onSelectTool(item.kind)}
                >
                  <ToolIcon icon={item.icon} size={16} className="wb-launcher-item-icon" />
                  <span className="flex-1 truncate text-left">{item.label}</span>
                  {item.pluginMeta && (
                    <span className="wb-launcher-file-path shrink-0">
                      {item.pluginMeta.pluginName}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}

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
