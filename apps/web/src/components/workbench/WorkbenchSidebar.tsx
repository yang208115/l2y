import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { Artifact, ChatMessage, StreamingDraft } from '@l2y/shared';
import {
  File,
  Files,
  Maximize2,
  Minimize2,
  PanelLeft,
  PanelRight,
  Plus,
  Sparkles,
  SquareTerminal,
  X,
} from 'lucide-react';
import { FilePane } from './FilePane.js';
import { ReviewPane } from './ReviewPane.js';
import { TerminalPane } from './TerminalPane.js';
import { WorkbenchLauncher, type WorkbenchToolKind } from './WorkbenchLauncher.js';
import type { WorkbenchFilePayload } from '../../api/client.js';

export type WorkbenchTabKind = 'launcher' | WorkbenchToolKind;

interface WorkbenchTab {
  id: string;
  kind: WorkbenchTabKind;
  title: string;
}

const WIDTH_STORAGE_KEY = 'l2y.workbench.width';
const DEFAULT_WIDTH = 560;
const MIN_WIDTH = 380;
const MAX_WIDTH_RATIO = 0.78;

function readStoredWidth(): number {
  try {
    const val = Number(localStorage.getItem(WIDTH_STORAGE_KEY));
    if (Number.isFinite(val) && val >= MIN_WIDTH) return val;
  } catch {
    /* Ignore storage access errors. */
  }
  return DEFAULT_WIDTH;
}

function defaultTitleForKind(kind: WorkbenchTabKind): string {
  switch (kind) {
    case 'review':
      return 'Review';
    case 'file':
      return 'File';
    case 'terminal':
      return 'zsh';
    case 'launcher':
    default:
      return 'New Tab';
  }
}

function TabIcon({ kind }: { kind: WorkbenchTabKind }) {
  switch (kind) {
    case 'review':
      return <Files size={13.5} className="shrink-0" />;
    case 'file':
      return <File size={13.5} className="shrink-0" />;
    case 'terminal':
      return <SquareTerminal size={13.5} className="shrink-0" />;
    case 'launcher':
    default:
      return <Sparkles size={13.5} className="shrink-0" />;
  }
}

let nextTabCounter = 1;
function makeTabId(): string {
  return `wb-tab-${nextTabCounter++}`;
}

export interface WorkbenchOpenRequest {
  seq: number;
  kind: WorkbenchTabKind;
  filePath?: string;
  line?: number;
  endLine?: number;
  payload?: WorkbenchFilePayload;
}

interface Props {
  open: boolean;
  maximized: boolean;
  workspacePath: string;
  dark: boolean;
  refreshKey?: number;
  messages: ChatMessage[];
  streaming: StreamingDraft | null;
  artifacts: Artifact[];
  openRequest?: WorkbenchOpenRequest | null;
  onToggleMaximize: () => void;
  onClose: () => void;
  onBindWorkspace: () => void;
  onOpenArtifacts: () => void;
}

export function WorkbenchSidebar({
  open,
  maximized,
  workspacePath,
  dark,
  refreshKey = 0,
  messages,
  streaming,
  artifacts,
  openRequest,
  onToggleMaximize,
  onClose,
  onBindWorkspace,
  onOpenArtifacts,
}: Props) {
  const baseDomId = useId();
  const [width, setWidth] = useState<number>(readStoredWidth);
  const [resizing, setResizing] = useState(false);
  const [tabs, setTabs] = useState<WorkbenchTab[]>(() => [
    { id: makeTabId(), kind: 'launcher', title: 'New Tab' },
  ]);
  const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0].id);
  const [fileRequest, setFileRequest] = useState<{
    path: string;
    line?: number;
    endLine?: number;
    payload?: WorkbenchFilePayload;
    seq: number;
  }>();

  const tabButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const panelRef = useRef<HTMLElement>(null);

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];

  useEffect(() => {
    if (!activeTab) return;
    const btn = tabButtonRefs.current[activeTab.id];
    btn?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTab?.id]);

  const activateOrOpenTool = useCallback(
    (
      kind: WorkbenchTabKind,
      options?: {
        replaceTabId?: string;
        filePath?: string;
        line?: number;
        endLine?: number;
        payload?: WorkbenchFilePayload;
      },
    ) => {
      if (options?.filePath || options?.payload) {
        setFileRequest((prev) => ({
          path: options.filePath ?? options.payload!.path,
          line: options.line,
          endLine: options.endLine,
          payload: options.payload,
          seq: (prev?.seq ?? 0) + 1,
        }));
      }

      setTabs((prev) => {
        // Reuse existing singleton tab for review / file unless replacing a launcher tab.
        if (kind === 'review' || kind === 'file') {
          const existing = prev.find((t) => t.kind === kind);
          if (existing) {
            setActiveTabId(existing.id);
            if (options?.replaceTabId && options.replaceTabId !== existing.id) {
              return prev.filter((t) => t.id !== options.replaceTabId);
            }
            return prev;
          }
        }

        if (options?.replaceTabId) {
          setActiveTabId(options.replaceTabId);
          return prev.map((t) =>
            t.id === options.replaceTabId
              ? {
                  ...t,
                  kind,
                  title: defaultTitleForKind(kind),
                }
              : t,
          );
        }

        // If the only open tab is an unused launcher, morph it cleanly.
        if (prev.length === 1 && prev[0].kind === 'launcher' && kind !== 'launcher') {
          setActiveTabId(prev[0].id);
          return [
            {
              ...prev[0],
              kind,
              title: defaultTitleForKind(kind),
            },
          ];
        }

        const newTab: WorkbenchTab = {
          id: makeTabId(),
          kind,
          title: defaultTitleForKind(kind),
        };
        setActiveTabId(newTab.id);
        return [...prev, newTab];
      });
    },
    [],
  );

  // Handle programmatic open requests from WorkspaceBar or shortcuts.
  useEffect(() => {
    if (!openRequest) return;
    activateOrOpenTool(openRequest.kind, {
      filePath: openRequest.filePath,
      line: openRequest.line,
      endLine: openRequest.endLine,
      payload: openRequest.payload,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest?.seq]);

  function addLauncherTab() {
    const existingLauncher = tabs.find((t) => t.kind === 'launcher');
    if (existingLauncher) {
      setActiveTabId(existingLauncher.id);
      return;
    }
    const created: WorkbenchTab = {
      id: makeTabId(),
      kind: 'launcher',
      title: 'New Tab',
    };
    setTabs((prev) => [...prev, created]);
    setActiveTabId(created.id);
  }

  function closeTab(id: string) {
    setTabs((prev) => {
      if (prev.length <= 1) {
        const resetTab: WorkbenchTab = {
          id: makeTabId(),
          kind: 'launcher',
          title: 'New Tab',
        };
        setActiveTabId(resetTab.id);
        return [resetTab];
      }
      const idx = prev.findIndex((t) => t.id === id);
      const next = prev.filter((t) => t.id !== id);
      if (activeTabId === id) {
        const fallback = next[Math.min(idx, next.length - 1)];
        if (fallback) setActiveTabId(fallback.id);
      }
      return next;
    });
  }

  function startResize(e: ReactPointerEvent<HTMLDivElement>) {
    if (maximized) return;
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = width;
    setResizing(true);

    const computeMaxWidth = () => {
      const shellWidth = panelRef.current?.parentElement?.clientWidth ?? window.innerWidth;
      return Math.max(
        MIN_WIDTH,
        Math.min(Math.floor(window.innerWidth * MAX_WIDTH_RATIO), shellWidth - 420),
      );
    };

    const onMove = (ev: PointerEvent) => {
      const delta = startX - ev.clientX;
      const maxWidth = computeMaxWidth();
      const next = Math.max(MIN_WIDTH, Math.min(maxWidth, startWidth + delta));
      setWidth(next);
    };

    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setResizing(false);
      const delta = startX - ev.clientX;
      const maxWidth = computeMaxWidth();
      const finalWidth = Math.max(MIN_WIDTH, Math.min(maxWidth, startWidth + delta));
      try {
        localStorage.setItem(WIDTH_STORAGE_KEY, String(finalWidth));
      } catch {
        /* Ignore storage quota errors. */
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  const isSingleLauncher = tabs.length === 1 && tabs[0]?.kind === 'launcher';

  return (
    <aside
      ref={panelRef}
      className="wb-panel"
      data-open={open ? 'true' : 'false'}
      data-maximized={maximized ? 'true' : undefined}
      data-resizing={resizing ? 'true' : undefined}
      style={
        !maximized && open
          ? { width: `${width}px` }
          : undefined
      }
      aria-label="Workbench side panel"
      hidden={!open || undefined}
    >
      {!maximized && (
        <div
          className="wb-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="调整工作台侧边栏宽度"
          onPointerDown={startResize}
        />
      )}

      {/* Top Panel Chrome Bar matching Image 1 & Image 3 */}
      <header className="wb-top-chrome">
        {isSingleLauncher ? (
          <div className="wb-chrome-left">
            <span className="wb-chrome-menu-badge" aria-hidden="true">
              <PanelLeft size={14} />
            </span>
          </div>
        ) : (
          <div className="wb-chrome-tabs-wrap">
            <div role="tablist" aria-label="Workbench tabs" className="wb-tablist">
              {tabs.map((tab) => {
                const isSelected = tab.id === activeTab?.id;
                const tabDomId = `${baseDomId}-tab-${tab.id}`;
                return (
                  <div
                    key={tab.id}
                    className="wb-tab-pill-wrap"
                    data-selected={isSelected ? 'true' : undefined}
                  >
                    <button
                      ref={(el) => {
                        tabButtonRefs.current[tab.id] = el;
                      }}
                      id={tabDomId}
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      className="wb-tab-pill"
                      onClick={() => setActiveTabId(tab.id)}
                    >
                      <TabIcon kind={tab.kind} />
                      <span className="wb-tab-pill-label">{tab.title}</span>
                    </button>
                    <button
                      type="button"
                      className="wb-tab-pill-close"
                      title={`关闭 ${tab.title}`}
                      aria-label={`关闭 ${tab.title}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        closeTab(tab.id);
                      }}
                    >
                      <X size={11.5} />
                    </button>
                  </div>
                );
              })}
            </div>

            <button
              type="button"
              className="wb-icon-btn"
              title="新建标签页"
              aria-label="新建标签页"
              onClick={addLauncherTab}
            >
              <Plus size={15} />
            </button>
          </div>
        )}

        <div className="wb-chrome-right">
          <button
            type="button"
            className="wb-icon-btn"
            title={maximized ? '还原侧边栏宽度' : '最大化工作台侧边栏'}
            aria-label={maximized ? '还原侧边栏宽度' : '最大化工作台侧边栏'}
            onClick={onToggleMaximize}
          >
            {maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
          <button
            type="button"
            className="wb-icon-btn"
            title="收起右侧工作台"
            aria-label="收起右侧工作台"
            onClick={onClose}
          >
            <PanelRight size={15} />
          </button>
        </div>
      </header>

      {/* Mounted Tab Panels (preserving PTY xterm state and editor scroll positions across tab switches) */}
      <div className="wb-panels-stage">
        {tabs.map((tab) => {
          const isSelected = tab.id === activeTab?.id;
          const tabDomId = `${baseDomId}-tab-${tab.id}`;
          return (
            <div
              key={tab.id}
              role="tabpanel"
              aria-labelledby={isDomTabRendered(isSingleLauncher) ? tabDomId : undefined}
              aria-label={!isDomTabRendered(isSingleLauncher) ? tab.title : undefined}
              hidden={!isSelected || undefined}
              className="wb-tabpanel"
            >
              <div className="wb-tabpanel-inner">
                {tab.kind === 'launcher' && (
                  <WorkbenchLauncher
                    workspacePath={workspacePath}
                    artifactCount={artifacts.length}
                    onSelectTool={(kind) =>
                      activateOrOpenTool(kind, { replaceTabId: tab.id })
                    }
                    onOpenFile={(relPath) =>
                      activateOrOpenTool('file', {
                        replaceTabId: tab.id,
                        filePath: relPath,
                      })
                    }
                    onBindWorkspace={onBindWorkspace}
                    onOpenArtifacts={onOpenArtifacts}
                  />
                )}

                {tab.kind === 'review' && (
                  <ReviewPane
                    workspacePath={workspacePath}
                    refreshKey={refreshKey}
                    onBindWorkspace={onBindWorkspace}
                    onOpenFile={(relPath, line) =>
                      activateOrOpenTool('file', { filePath: relPath, line })
                    }
                  />
                )}

                {tab.kind === 'file' && (
                  <FilePane
                    workspacePath={workspacePath}
                    dark={dark}
                    visible={open && isSelected}
                    requestedFile={fileRequest}
                    refreshKey={refreshKey}
                    onBindWorkspace={onBindWorkspace}
                  />
                )}

                {tab.kind === 'terminal' && (
                  <TerminalPane
                    workspacePath={workspacePath}
                    visible={open && isSelected}
                    messages={messages}
                    streaming={streaming}
                    artifacts={artifacts}
                    onTitleChange={(nextTitle) => {
                      setTabs((prev) =>
                        prev.map((item) =>
                          item.id === tab.id && item.title !== nextTitle
                            ? { ...item, title: nextTitle }
                            : item,
                        ),
                      );
                    }}
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}

function isDomTabRendered(isSingleLauncher: boolean): boolean {
  return !isSingleLauncher;
}
