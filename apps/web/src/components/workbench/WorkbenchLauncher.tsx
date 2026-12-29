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
    case 'package':
      return <Package size={size} className={className} />;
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
}

export function WorkbenchLauncher({
  workspacePath,
  artifactCount,
  tools,
  onSelectTool,
  onOpenFile,
  onBindWorkspace,
}: Props) {
  const [query, setQuery] = useState('');
  const [matchedFiles, setMatchedFiles] = useState<Array<{ path: string; name: string }>>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!window.matchMedia('(pointer: coarse)').matches) {
      inputRef.current?.focus();
    }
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
    <div className="flex-1 overflow-y-auto overscroll-contain px-7 pt-[46px] pb-7 max-[640px]:px-4 max-[640px]:pt-6 max-[640px]:pb-5">
      <div className="mx-auto w-full max-w-[470px]">
        <div className="flex items-center gap-1.5">
          <form
            className="flex h-9 min-w-0 flex-1 items-center gap-[9px] rounded-full border-[1.5px] border-[var(--wb-border-strong)] bg-[var(--wb-surface)] px-3.5 transition-[border-color,box-shadow] duration-140 ease-in-out focus-within:border-[var(--wb-focus-blue)] focus-within:shadow-[0_0_0_1px_color-mix(in_srgb,var(--wb-focus-blue)_30%,transparent)]"
            onSubmit={(e) => {
              e.preventDefault();
              handleSubmit();
            }}
          >
            <Search size={15} className="shrink-0 text-[var(--wb-muted)]" aria-hidden="true" />
            <input
              ref={inputRef}
              type="text"
              className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-[var(--wb-ink)] outline-none placeholder:text-[var(--wb-muted)] max-[780px]:text-[16px]"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search tools or files"
              aria-label="Search tools or workspace files"
            />
          </form>

          <div className="relative shrink-0" ref={menuRef}>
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
              <div
                className="absolute end-0 top-[calc(100%+6px)] z-30 flex min-w-[196px] flex-col gap-0.5 rounded-[10px] border border-[var(--wb-border-strong)] bg-[var(--wb-surface)] p-[5px] shadow-[var(--shadow-composer)]"
                role="menu"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="inline-flex h-[31px] w-full items-center justify-start gap-2 rounded-[7px] px-2.5 text-[12.5px] text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)]"
                  onClick={() => {
                    setMenuOpen(false);
                    onBindWorkspace();
                  }}
                >
                  <FolderOpen size={14} />
                  <span>{workspacePath ? '切换工作区目录' : '绑定工作区目录'}</span>
                </button>
              </div>
            )}
          </div>
        </div>

        <nav className="mt-3.5 flex flex-col gap-0.5 ps-1.5 pe-8 max-[640px]:pe-1.5" aria-label="Workbench tools">
          {builtinItems.map((item) => (
            <button
              key={item.kind}
              type="button"
              className="group inline-flex h-[34px] w-full items-center justify-start gap-[11px] rounded-[8px] px-2.5 text-[13px] font-[450] text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)] [@media(pointer:coarse)]:h-10"
              onClick={() => onSelectTool(item.kind)}
            >
              <ToolIcon
                icon={item.icon}
                size={16}
                className="shrink-0 text-[var(--wb-muted)] group-hover:text-[var(--wb-ink)]"
              />
              <span className="flex-1 text-left">{item.label}</span>
              {item.kind === 'artifacts' && artifactCount > 0 && (
                <span className="inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-[var(--wb-elevated)] px-[5px] text-[11px] font-semibold tabular-nums text-[var(--wb-ink-secondary)]">
                  {artifactCount}
                </span>
              )}
            </button>
          ))}

          {pluginItems.length > 0 && (
            <div className="mt-2.5 flex flex-col gap-0.5 border-t border-[var(--wb-border)] pt-2.5">
              <div className="px-2.5 pt-0.5 pb-1 text-[11px] font-semibold text-[var(--wb-muted)]">
                Plugins
              </div>
              {pluginItems.map((item) => (
                <button
                  key={item.kind}
                  type="button"
                  className="group inline-flex h-[34px] w-full items-center justify-start gap-[11px] rounded-[8px] px-2.5 text-[13px] font-[450] text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)]"
                  title={item.description}
                  onClick={() => onSelectTool(item.kind)}
                >
                  <ToolIcon
                    icon={item.icon}
                    size={16}
                    className="shrink-0 text-[var(--wb-muted)] group-hover:text-[var(--wb-ink)]"
                  />
                  <span className="flex-1 truncate text-left">{item.label}</span>
                  {item.pluginMeta && (
                    <span className="ms-auto max-w-[55%] shrink-0 font-mono text-[11px] text-[var(--wb-muted)]">
                      {item.pluginMeta.pluginName}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}

          {matchedFiles.length > 0 && (
            <div className="mt-2.5 flex flex-col gap-0.5 border-t border-[var(--wb-border)] pt-2.5">
              <div className="px-2.5 pt-0.5 pb-1 text-[11px] font-semibold text-[var(--wb-muted)]">
                Files
              </div>
              {matchedFiles.map((file) => (
                <button
                  key={file.path}
                  type="button"
                  className="group inline-flex h-[34px] w-full items-center justify-start gap-[11px] rounded-[8px] px-2.5 text-[13px] font-[450] text-[var(--wb-ink-secondary)] hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)]"
                  onClick={() => onOpenFile(file.path)}
                >
                  <FileTypeIcon name={file.name} size={15} />
                  <span className="truncate text-left">{file.name}</span>
                  <span className="ms-auto max-w-[55%] truncate font-mono text-[11px] text-[var(--wb-muted)]">
                    {file.path}
                  </span>
                </button>
              ))}
            </div>
          )}
        </nav>
      </div>
    </div>
  );
}
