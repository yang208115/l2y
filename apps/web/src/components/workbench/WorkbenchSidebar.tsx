import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type {
  AgentKind,
  AgyCapabilities,
  Artifact,
  BtwState,
  ChatMessage,
  CodexCapabilities,
  LiveSpeedReading,
  Persona,
  ResolvedPluginPanel,
  Room,
  StreamingDraft,
} from '@l2y/shared';
import {
  Activity,
  BarChart3,
  Clock,
  File,
  Files,
  Gauge,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Package,
  PanelLeft,
  PanelRight,
  Plus,
  Sparkles,
  SquareTerminal,
  X,
} from 'lucide-react';
import { ArtifactsPane, type ArtifactSelectRequest } from './ArtifactsPane.js';
import { FilePane } from './FilePane.js';
import { PluginRoomTaskStatsPane } from './PluginRoomTaskStatsPane.js';
import { ReviewPane } from './ReviewPane.js';
import { SideQuestionPane, resolveBtwThreadTitle } from './SideQuestionPane.js';
import { TerminalPane } from './TerminalPane.js';
import { WorkbenchLauncher, type WorkbenchToolKind } from './WorkbenchLauncher.js';
import {
  buildWorkbenchToolRegistry,
  findWorkbenchTool,
  type WorkbenchTabKind,
  type WorkbenchToolDescriptor,
} from './registry.js';
import type { WorkbenchFilePayload } from '../../api/client.js';
import type { ParsedLocalFileUrl } from '../../localFileUrl.js';
import type { LocalFilePreviewOutcome } from '../MarkdownContent.js';

export type { WorkbenchTabKind };

interface WorkbenchTab {
  id: string;
  kind: WorkbenchTabKind;
  title: string;
  btwThreadId?: string;
  roomId?: string;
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

function TabIcon({ descriptor }: { descriptor?: WorkbenchToolDescriptor }) {
  switch (descriptor?.icon) {
    case 'files':
      return <Files size={13.5} className="shrink-0" />;
    case 'file':
      return <File size={13.5} className="shrink-0" />;
    case 'terminal':
      return <SquareTerminal size={13.5} className="shrink-0" />;
    case 'side_question':
      return <MessageSquarePlus size={13.5} className="shrink-0" />;
    case 'package':
      return <Package size={13.5} className="shrink-0" />;
    case 'activity':
      return <Activity size={13.5} className="shrink-0" />;
    case 'bar_chart':
      return <BarChart3 size={13.5} className="shrink-0" />;
    case 'clock':
      return <Clock size={13.5} className="shrink-0" />;
    case 'gauge':
      return <Gauge size={13.5} className="shrink-0" />;
    case 'sparkles':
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
  btwThreadId?: string;
  artifactId?: string;
  title?: string;
}

interface Props {
  open: boolean;
  maximized: boolean;
  room?: Room;
  roomId?: string;
  workspacePath: string;
  dark: boolean;
  refreshKey?: number;
  messages: ChatMessage[];
  streaming: StreamingDraft | null;
  artifacts: Artifact[];
  btwThreads?: readonly BtwState[];
  selectedAgent?: AgentKind;
  persona?: Persona;
  agyCaps?: AgyCapabilities;
  codexCaps?: CodexCapabilities;
  liveSpeed?: LiveSpeedReading | null;
  pluginPanels?: readonly ResolvedPluginPanel[];
  openRequest?: WorkbenchOpenRequest | null;
  onToggleMaximize: () => void;
  onClose: () => void;
  onBindWorkspace: () => void;
  onSendArtifactToAgent?: (artifact: Artifact, targetAgent?: AgentKind) => void;
  onOpenPluginSettings?: () => void;
  onAskBtw?: (question: string, targetAgent: AgentKind, threadId?: string) => Promise<BtwState>;
  onCancelBtw?: (threadId: string) => Promise<void>;
  onDismissBtw?: (threadId: string) => Promise<void>;
  onPromoteBtw?: (threadId: string) => Promise<void>;
  onShowAnchor?: (messageId: string) => void;
  onInsertToMainChat?: (text: string, agent: AgentKind) => void;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
}

export function WorkbenchSidebar({
  open,
  maximized,
  room,
  roomId,
  workspacePath,
  dark,
  refreshKey = 0,
  messages,
  streaming,
  artifacts,
  btwThreads = [],
  selectedAgent = 'personal',
  persona,
  agyCaps,
  codexCaps,
  liveSpeed,
  pluginPanels,
  openRequest,
  onToggleMaximize,
  onClose,
  onBindWorkspace,
  onSendArtifactToAgent,
  onOpenPluginSettings,
  onAskBtw,
  onCancelBtw,
  onDismissBtw,
  onPromoteBtw,
  onShowAnchor,
  onInsertToMainChat,
  onPreviewLocalFile,
}: Props) {
  const baseDomId = useId();
  const toolRegistry = useMemo(
    () => buildWorkbenchToolRegistry(pluginPanels ?? []),
    [pluginPanels],
  );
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
  const [artifactRequest, setArtifactRequest] = useState<ArtifactSelectRequest>();

  const tabButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const panelRef = useRef<HTMLElement>(null);
  const seenBtwIdsRef = useRef<Set<string>>(new Set());

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];

  useEffect(() => {
    if (!activeTab) return;
    const btn = tabButtonRefs.current[activeTab.id];
    btn?.scrollIntoView({
      block: 'nearest',
      inline: 'nearest',
      ...({ container: 'nearest' } as Record<string, unknown>),
    } as ScrollIntoViewOptions);
  }, [activeTab?.id]);

  // Clear room-bound Side Question tabs when switching to a different room.
  useEffect(() => {
    seenBtwIdsRef.current.clear();
    setTabs((prev) => {
      const filtered = prev.filter(
        (t) => t.kind !== 'btw' || !t.roomId || t.roomId === roomId,
      );
      if (filtered.length === prev.length) return prev;
      if (filtered.length === 0) {
        const resetTab: WorkbenchTab = {
          id: makeTabId(),
          kind: 'launcher',
          title: 'New Tab',
        };
        setActiveTabId(resetTab.id);
        return [resetTab];
      }
      if (!filtered.some((t) => t.id === activeTabId)) {
        setActiveTabId(filtered[filtered.length - 1].id);
      }
      return filtered;
    });
  }, [roomId, activeTabId]);

  // Keep Side Question tabs synchronized with live room btwThreads (titles, reconnects, promotions/deletions).
  useEffect(() => {
    const liveById = new Map(btwThreads.map((item) => [item.id, item]));
    const previouslySeen = new Set(seenBtwIdsRef.current);
    for (const item of btwThreads) {
      seenBtwIdsRef.current.add(item.id);
    }

    setTabs((prev) => {
      let changed = false;
      // 1. Prune tabs whose bound thread was previously live and is now dismissed/promoted, and sync titles.
      const kept: WorkbenchTab[] = [];
      for (const tab of prev) {
        if (tab.kind === 'btw' && tab.btwThreadId) {
          const live = liveById.get(tab.btwThreadId);
          if (!live && previouslySeen.has(tab.btwThreadId)) {
            changed = true;
            continue;
          }
          if (live) {
            const liveTitle = resolveBtwThreadTitle(live);
            if (tab.title !== liveTitle || tab.roomId !== live.roomId) {
              changed = true;
              kept.push({ ...tab, title: liveTitle, roomId: live.roomId });
              continue;
            }
          }
        }
        kept.push(tab);
      }

      // 2. Materialize tabs for any live threads not yet represented by a tab.
      const representedIds = new Set(
        kept.filter((t) => t.kind === 'btw' && t.btwThreadId).map((t) => t.btwThreadId!),
      );
      let next = kept;
      let nextActiveId: string | undefined;
      for (const thread of btwThreads) {
        if (representedIds.has(thread.id)) continue;
        changed = true;
        representedIds.add(thread.id);
        const threadTitle = resolveBtwThreadTitle(thread);
        if (next.length === 1 && next[0].kind === 'launcher') {
          const morphed: WorkbenchTab = {
            ...next[0],
            kind: 'btw',
            title: threadTitle,
            btwThreadId: thread.id,
            roomId: thread.roomId,
          };
          next = [morphed];
          nextActiveId = morphed.id;
        } else {
          const created: WorkbenchTab = {
            id: makeTabId(),
            kind: 'btw',
            title: threadTitle,
            btwThreadId: thread.id,
            roomId: thread.roomId,
          };
          next = [...next, created];
          nextActiveId = created.id;
        }
      }

      if (!changed) return prev;
      if (next.length === 0) {
        const resetTab: WorkbenchTab = {
          id: makeTabId(),
          kind: 'launcher',
          title: 'New Tab',
        };
        setActiveTabId(resetTab.id);
        return [resetTab];
      }
      if (nextActiveId) {
        setActiveTabId(nextActiveId);
      } else if (!next.some((t) => t.id === activeTabId)) {
        setActiveTabId(next[next.length - 1].id);
      }
      return next;
    });
  }, [btwThreads, activeTabId]);

  // Tear down open plugin tabs immediately when disabled, conflicted, or switching workspace.
  useEffect(() => {
    const validKinds = new Set<string>(toolRegistry.map((tool) => tool.kind));
    setTabs((prev) => {
      const filtered = prev.filter(
        (t) => t.kind === 'launcher' || !t.kind.startsWith('plugin:') || validKinds.has(t.kind),
      );
      if (filtered.length === prev.length) return prev;
      if (filtered.length === 0) {
        const resetTab: WorkbenchTab = {
          id: makeTabId(),
          kind: 'launcher',
          title: 'New Tab',
        };
        setActiveTabId(resetTab.id);
        return [resetTab];
      }
      if (!filtered.some((t) => t.id === activeTabId)) {
        setActiveTabId(filtered[filtered.length - 1].id);
      }
      return filtered;
    });
  }, [toolRegistry, activeTabId]);

  const activateOrOpenTool = useCallback(
    (
      kind: WorkbenchTabKind,
      options?: {
        replaceTabId?: string;
        filePath?: string;
        line?: number;
        endLine?: number;
        payload?: WorkbenchFilePayload;
        btwThreadId?: string;
        artifactId?: string;
        title?: string;
      },
    ) => {
      const descriptor = findWorkbenchTool(toolRegistry, kind);
      const nextTitle = options?.title || descriptor?.defaultTitle || 'New Tab';
      if (kind !== 'launcher' && !descriptor) return;

      if (options?.filePath || options?.payload) {
        setFileRequest((prev) => ({
          path: options.filePath ?? options.payload!.path,
          line: options.line,
          endLine: options.endLine,
          payload: options.payload,
          seq: (prev?.seq ?? 0) + 1,
        }));
      }

      if (options?.artifactId) {
        setArtifactRequest((prev) => ({
          artifactId: options.artifactId!,
          seq: (prev?.seq ?? 0) + 1,
        }));
      }

      setTabs((prev) => {
        if (kind === 'btw' && options?.btwThreadId) {
          const existingBtw = prev.find(
            (t) => t.kind === 'btw' && t.btwThreadId === options.btwThreadId,
          );
          if (existingBtw) {
            setActiveTabId(existingBtw.id);
            return prev.map((t) =>
              t.id === existingBtw.id && options.title && t.title !== options.title
                ? { ...t, title: options.title }
                : t,
            );
          }
        }

        if (descriptor?.singleton) {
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
                  title: nextTitle,
                  btwThreadId: kind === 'btw' ? options.btwThreadId : undefined,
                  roomId: kind === 'btw' ? roomId : undefined,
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
              title: nextTitle,
              btwThreadId: kind === 'btw' ? options?.btwThreadId : undefined,
              roomId: kind === 'btw' ? roomId : undefined,
            },
          ];
        }

        const newTab: WorkbenchTab = {
          id: makeTabId(),
          kind,
          title: nextTitle,
          btwThreadId: kind === 'btw' ? options?.btwThreadId : undefined,
          roomId: kind === 'btw' ? roomId : undefined,
        };
        setActiveTabId(newTab.id);
        return [...prev, newTab];
      });
    },
    [toolRegistry, roomId],
  );

  // Handle programmatic open requests from WorkspaceBar or shortcuts.
  useEffect(() => {
    if (!openRequest) return;
    activateOrOpenTool(openRequest.kind, {
      filePath: openRequest.filePath,
      line: openRequest.line,
      endLine: openRequest.endLine,
      payload: openRequest.payload,
      btwThreadId: openRequest.btwThreadId,
      artifactId: openRequest.artifactId,
      title: openRequest.title,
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

  function closeTab(id: string, options?: { skipDismissBtw?: boolean }) {
    const closingTab = tabs.find((t) => t.id === id);
    if (closingTab?.kind === 'btw' && closingTab.btwThreadId && !options?.skipDismissBtw) {
      void onDismissBtw?.(closingTab.btwThreadId);
    }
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
                      <TabIcon descriptor={findWorkbenchTool(toolRegistry, tab.kind)} />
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
          const descriptor = findWorkbenchTool(toolRegistry, tab.kind);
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
                    tools={toolRegistry}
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

                {tab.kind === 'btw' && (
                  <SideQuestionPane
                    thread={
                      tab.btwThreadId
                        ? btwThreads.find((item) => item.id === tab.btwThreadId)
                        : undefined
                    }
                    room={room}
                    messages={messages}
                    streaming={streaming}
                    workspacePath={workspacePath}
                    dark={dark}
                    visible={open && isSelected}
                    selectedAgent={selectedAgent}
                    persona={persona}
                    agyCaps={agyCaps}
                    codexCaps={codexCaps}
                    liveSpeed={liveSpeed}
                    onAsk={onAskBtw}
                    onBindThread={(created) => {
                      seenBtwIdsRef.current.add(created.id);
                      const resolvedTitle = resolveBtwThreadTitle(created);
                      setTabs((prev) =>
                        prev.map((item) =>
                          item.id === tab.id
                            ? {
                                ...item,
                                title: resolvedTitle,
                                btwThreadId: created.id,
                                roomId: created.roomId,
                              }
                            : item,
                        ),
                      );
                    }}
                    onCancel={onCancelBtw}
                    onDelete={async () => {
                      if (tab.btwThreadId && onDismissBtw) {
                        await onDismissBtw(tab.btwThreadId);
                      }
                      closeTab(tab.id, { skipDismissBtw: true });
                    }}
                    onPromote={onPromoteBtw}
                    onShowAnchor={onShowAnchor}
                    onInsertToMainChat={onInsertToMainChat}
                    onPreviewLocalFile={onPreviewLocalFile}
                  />
                )}

                {tab.kind === 'artifacts' && (
                  <ArtifactsPane
                    artifacts={artifacts}
                    workspacePath={workspacePath}
                    selectedRequest={artifactRequest}
                    onSendArtifactToAgent={onSendArtifactToAgent}
                  />
                )}
                {descriptor?.pluginMeta?.template === 'room_task_stats' && (
                  <PluginRoomTaskStatsPane
                    panel={descriptor.pluginMeta}
                    roomId={roomId}
                    workspacePath={workspacePath}
                    visible={open && isSelected}
                    onOpenPluginSettings={onOpenPluginSettings}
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
