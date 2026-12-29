import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { FolderPlus } from 'lucide-react';
import { copyTextToClipboard } from '../../lib/clipboard.js';
import {
  buildLocalFileUrl,
  getWorkbenchFile,
  getWorkbenchLocalFile,
  getWorkbenchTree,
  openLocalFile,
  saveWorkbenchFile,
  searchWorkbenchFiles,
  type ApiRequestError,
  type WorkbenchFilePayload,
  type WorkbenchTreeEntry,
} from '../../api/client.js';
import { FileEditorStage, FileTopBar } from './file-pane/FileEditorStage.js';
import { FileTreeSidebar, QuickOpenPanel } from './file-pane/FileTreeSidebar.js';
import {
  highlightCodeLines,
  type FilePaneProps,
  type OpenFileTabState,
} from './file-pane/highlight.js';

export function FilePane({
  workspacePath,
  dark,
  visible = true,
  requestedFile,
  refreshKey = 0,
  onBindWorkspace,
}: FilePaneProps) {
  const [workspaceName, setWorkspaceName] = useState('');
  const [rootExpanded, setRootExpanded] = useState(true);
  const [treeByDir, setTreeByDir] = useState<Record<string, WorkbenchTreeEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [showTree, setShowTree] = useState(
    () => typeof window === 'undefined' || !window.matchMedia('(max-width: 640px)').matches,
  );

  const [openTabs, setOpenTabs] = useState<OpenFileTabState[]>([]);
  const [activePath, setActivePath] = useState<string>('');
  const [activeLine, setActiveLine] = useState<number | null>(null);
  const [activeEndLine, setActiveEndLine] = useState<number | null>(null);
  const [scrollTrigger, setScrollTrigger] = useState(0);
  const lastScrolledTriggerRef = useRef(0);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [copiedPath, setCopiedPath] = useState(false);
  const [openingExternal, setOpeningExternal] = useState(false);
  const [openedExternal, setOpenedExternal] = useState(false);

  const [historyState, setHistoryState] = useState<{
    entries: Array<{ path: string; inWorkspace: boolean }>;
    index: number;
  }>({ entries: [], index: -1 });

  const [quickOpen, setQuickOpen] = useState(false);
  const [quickQuery, setQuickQuery] = useState('');
  const [quickMatches, setQuickMatches] = useState<Array<{ path: string; name: string }>>([]);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const [scrollMetrics, setScrollMetrics] = useState({
    scrollTop: 0,
    scrollHeight: 1,
    clientHeight: 1,
  });

  const loadDirectory = useCallback(
    async (dir = '.') => {
      if (!workspacePath.trim()) return [];
      const key = dir === '.' ? '' : dir;
      setLoadingDirs((prev) => ({ ...prev, [key]: true }));
      try {
        const res = await getWorkbenchTree(workspacePath, dir);
        setWorkspaceName(res.workspaceName);
        setTreeByDir((prev) => ({ ...prev, [key]: res.entries }));
        return res.entries;
      } catch {
        return [];
      } finally {
        setLoadingDirs((prev) => ({ ...prev, [key]: false }));
      }
    },
    [workspacePath],
  );

  const openFile = useCallback(
    async (
      targetPath: string,
      options?: {
        line?: number;
        endLine?: number;
        payload?: WorkbenchFilePayload;
        inWorkspace?: boolean;
        pushHistory?: boolean;
        exitEdit?: boolean;
      },
    ) => {
      const hasWorkspace = Boolean(workspacePath.trim());
      const providedPayload = options?.payload;
      const inWorkspace = providedPayload
        ? (providedPayload.inWorkspace ?? true)
        : (options?.inWorkspace ?? true);

      if (
        (!targetPath.trim() && !providedPayload) ||
        (inWorkspace && !hasWorkspace && !providedPayload)
      ) {
        return;
      }

      const rawPath = (providedPayload?.path ?? targetPath).replaceAll('\\', '/');
      const normalized = inWorkspace ? rawPath.replace(/^\/+/, '') : rawPath;
      const name = normalized.split('/').filter(Boolean).pop() || normalized;
      const pushHistory = options?.pushHistory ?? true;

      setActivePath(normalized);
      setActiveLine(options?.line ?? null);
      setActiveEndLine(options?.endLine ?? null);
      setSaveError('');
      if (options?.line !== undefined) {
        setScrollTrigger((n) => n + 1);
      }
      setQuickOpen(false);

      const resolvedReadOnly = providedPayload
        ? Boolean(providedPayload.readOnly ?? !inWorkspace)
        : !inWorkspace;

      if (options?.exitEdit || resolvedReadOnly || providedPayload?.isBinary) {
        setEditing(false);
      }

      if (pushHistory) {
        setHistoryState((prev) => {
          const sliced = prev.entries.slice(0, prev.index + 1);
          const last = sliced[sliced.length - 1];
          if (last && last.path === normalized && last.inWorkspace === inWorkspace) {
            return prev;
          }
          const nextEntries = [...sliced, { path: normalized, inWorkspace }];
          return { entries: nextEntries, index: nextEntries.length - 1 };
        });
      }

      // Auto-expand ancestor folders in the right tree for workspace files.
      if (inWorkspace && hasWorkspace) {
        const parts = normalized.split('/');
        if (parts.length > 1) {
          let acc = '';
          for (let i = 0; i < parts.length - 1; i++) {
            acc = acc ? `${acc}/${parts[i]}` : parts[i];
            const dirKey = acc;
            setExpandedDirs((prev) => (prev[dirKey] ? prev : { ...prev, [dirKey]: true }));
            void loadDirectory(dirKey);
          }
        }
      }

      if (providedPayload) {
        setOpenTabs((prev) => {
          const exists = prev.some((t) => t.path === normalized);
          if (exists) {
            return prev.map((tab) =>
              tab.path === normalized
                ? {
                    ...tab,
                    name: providedPayload.name || name,
                    absPath: providedPayload.absPath,
                    inWorkspace,
                    readOnly: resolvedReadOnly,
                    payload: providedPayload,
                    loading: false,
                    error: undefined,
                  }
                : tab,
            );
          }
          return [
            ...prev,
            {
              path: normalized,
              absPath: providedPayload.absPath,
              name: providedPayload.name || name,
              inWorkspace,
              readOnly: resolvedReadOnly,
              payload: providedPayload,
              loading: false,
            },
          ];
        });
        return;
      }

      setOpenTabs((prev) => {
        const exists = prev.some((t) => t.path === normalized);
        if (exists) {
          return prev.map((tab) =>
            tab.path === normalized
              ? {
                  ...tab,
                  inWorkspace,
                  readOnly: !inWorkspace,
                  loading: true,
                  error: undefined,
                }
              : tab,
          );
        }
        return [
          ...prev,
          {
            path: normalized,
            absPath: inWorkspace ? undefined : normalized,
            name,
            inWorkspace,
            readOnly: !inWorkspace,
            loading: true,
          },
        ];
      });

      try {
        const payload = inWorkspace
          ? await getWorkbenchFile(workspacePath, normalized)
          : await getWorkbenchLocalFile(normalized, workspacePath.trim() || undefined);
        const payloadInWorkspace = payload.inWorkspace ?? inWorkspace;
        const payloadReadOnly = Boolean(payload.readOnly ?? !payloadInWorkspace);
        setOpenTabs((prev) =>
          prev.map((tab) =>
            tab.path === normalized
              ? {
                  ...tab,
                  absPath: payload.absPath,
                  inWorkspace: payloadInWorkspace,
                  readOnly: payloadReadOnly,
                  payload,
                  loading: false,
                  error: undefined,
                }
              : tab,
          ),
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : '读取文件失败';
        setOpenTabs((prev) =>
          prev.map((tab) =>
            tab.path === normalized ? { ...tab, loading: false, error: msg } : tab,
          ),
        );
      }
    },
    [workspacePath, loadDirectory],
  );

  // Reset & load root tree when workspace changes.
  useEffect(() => {
    setTreeByDir({});
    setExpandedDirs({});
    setOpenTabs([]);
    setActivePath('');
    setActiveLine(null);
    setActiveEndLine(null);
    setEditing(false);
    setSaveError('');
    setHistoryState({ entries: [], index: -1 });

    if (!workspacePath.trim()) {
      setWorkspaceName('');
      return;
    }

    let cancelled = false;
    void loadDirectory('.').then((entries) => {
      if (cancelled || entries.length === 0) return;
      // Auto-open a sensible initial file if no specific file was requested yet.
      if (!requestedFile?.path) {
        const preferred =
          entries.find((e) => e.kind === 'file' && /^readme\.md$/i.test(e.name)) ??
          entries.find((e) => e.kind === 'file' && e.name === 'package.json') ??
          entries.find((e) => e.kind === 'file');
        if (preferred) {
          void openFile(preferred.path, { inWorkspace: true, pushHistory: true });
        } else if (window.matchMedia('(max-width: 640px)').matches) {
          setShowTree(true);
        }
      }
    });
    return () => {
      cancelled = true;
    };
    // Run on workspace change only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspacePath]);

  // Refresh tree & unchanged active file when room tasks finish modifying workspace files.
  useEffect(() => {
    if (refreshKey <= 0) return;
    if (workspacePath.trim()) {
      void loadDirectory('.');
      for (const dir of Object.keys(expandedDirs)) {
        if (expandedDirs[dir]) void loadDirectory(dir);
      }
    }
    if (activePath) {
      const current = openTabs.find((t) => t.path === activePath);
      if (current && current.draftContent === undefined) {
        const request =
          current.inWorkspace && workspacePath.trim()
            ? getWorkbenchFile(workspacePath, current.path)
            : current.absPath
              ? getWorkbenchLocalFile(current.absPath, workspacePath.trim() || undefined)
              : null;
        if (request) {
          void request
            .then((payload) => {
              setOpenTabs((prev) =>
                prev.map((tab) => (tab.path === activePath ? { ...tab, payload } : tab)),
              );
            })
            .catch(() => {});
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  // Respond to external open-file requests (e.g. from chat links, Review diff, or Launcher search).
  useEffect(() => {
    if (!requestedFile) return;
    if (!requestedFile.path && !requestedFile.payload) return;
    if (!requestedFile.payload && !workspacePath.trim()) return;
    void openFile(requestedFile.path, {
      line: requestedFile.line,
      endLine: requestedFile.endLine,
      payload: requestedFile.payload,
      inWorkspace: requestedFile.payload?.inWorkspace ?? true,
      pushHistory: true,
      exitEdit: true,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedFile?.seq]);

  const currentTab = openTabs.find((t) => t.path === activePath) ?? openTabs[0];

  // Scroll target line into view when jumping from chat links or Review diff.
  useEffect(() => {
    if (
      scrollTrigger === lastScrolledTriggerRef.current ||
      activeLine === null ||
      !visible ||
      editing ||
      !currentTab?.payload ||
      currentTab.payload.isBinary ||
      !scrollerRef.current
    ) {
      return;
    }
    const targetLine = activeLine;
    const triggerVal = scrollTrigger;
    const rafId = window.requestAnimationFrame(() => {
      const rowEl = scrollerRef.current?.querySelector<HTMLElement>(`[data-ln="${targetLine}"]`);
      rowEl?.scrollIntoView({ block: 'center' });
      lastScrolledTriggerRef.current = triggerVal;
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [scrollTrigger, activeLine, visible, editing, currentTab?.path, currentTab?.payload]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const update = () => {
      setScrollMetrics({
        scrollTop: el.scrollTop,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
      });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [currentTab?.path, currentTab?.payload?.content, editing]);

  // Quick-open file search effect.
  useEffect(() => {
    if (!quickOpen || !workspacePath.trim()) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void searchWorkbenchFiles(workspacePath, quickQuery, 20)
        .then((files) => {
          if (!cancelled) setQuickMatches(files);
        })
        .catch(() => {
          if (!cancelled) setQuickMatches([]);
        });
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [quickOpen, quickQuery, workspacePath]);

  useEffect(() => {
    if (!copiedPath) return;
    const timer = window.setTimeout(() => setCopiedPath(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copiedPath]);

  useEffect(() => {
    if (!openedExternal) return;
    const timer = window.setTimeout(() => setOpenedExternal(false), 1600);
    return () => window.clearTimeout(timer);
  }, [openedExternal]);

  async function handleOpenWithSystem(absPath: string, fileName: string) {
    if (openingExternal) return;
    setOpeningExternal(true);
    try {
      await openLocalFile(absPath);
      setOpenedExternal(true);
    } catch (err) {
      const apiErr = err as ApiRequestError;
      if (apiErr.code === 'NO_NATIVE_OPENER' || apiErr.status === 501) {
        const anchor = document.createElement('a');
        anchor.href = buildLocalFileUrl(absPath, { download: true });
        anchor.download = fileName;
        anchor.style.display = 'none';
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        setOpenedExternal(true);
      }
    } finally {
      setOpeningExternal(false);
    }
  }

  const activeText = currentTab?.draftContent ?? currentTab?.payload?.content ?? '';
  const isDirty = Boolean(
    currentTab &&
      currentTab.draftContent !== undefined &&
      currentTab.payload &&
      currentTab.draftContent !== currentTab.payload.content,
  );

  const rawLines = useMemo(
    () => (activeText ? activeText.replace(/\r\n/g, '\n').split('\n') : ['']),
    [activeText],
  );

  const highlightedLines = useMemo(
    () =>
      currentTab?.payload && !currentTab.payload.isBinary && !editing
        ? highlightCodeLines(activeText, currentTab.name)
        : [],
    [activeText, currentTab?.name, currentTab?.payload, editing],
  );

  async function handleSave() {
    if (!currentTab || currentTab.readOnly || !workspacePath.trim() || !isDirty || saving) return;
    setSaving(true);
    setSaveError('');
    try {
      const contentToSave = currentTab.draftContent ?? '';
      const res = await saveWorkbenchFile(workspacePath, currentTab.path, contentToSave);
      setOpenTabs((prev) =>
        prev.map((tab) =>
          tab.path === currentTab.path && tab.payload
            ? {
                ...tab,
                draftContent: undefined,
                payload: {
                  ...tab.payload,
                  content: contentToSave,
                  size: res.size,
                  mtimeMs: res.mtimeMs,
                  lineCount: contentToSave.split(/\r?\n/).length,
                },
              }
            : tab,
        ),
      );
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : '保存文件失败');
    } finally {
      setSaving(false);
    }
  }

  function handleEditorKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void handleSave();
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const next = `${activeText.slice(0, start)}  ${activeText.slice(end)}`;
      if (currentTab) {
        setOpenTabs((prev) =>
          prev.map((tab) =>
            tab.path === currentTab.path ? { ...tab, draftContent: next } : tab,
          ),
        );
        requestAnimationFrame(() => {
          target.selectionStart = start + 2;
          target.selectionEnd = start + 2;
        });
      }
    }
  }

  function closeFileTab(pathToClose: string) {
    setOpenTabs((prev) => {
      const idx = prev.findIndex((t) => t.path === pathToClose);
      const next = prev.filter((t) => t.path !== pathToClose);
      if (activePath === pathToClose) {
        const fallback = next[Math.min(idx, next.length - 1)];
        setActivePath(fallback?.path ?? '');
      }
      return next;
    });
  }

  function toggleFolder(relDir: string) {
    const willOpen = !expandedDirs[relDir];
    setExpandedDirs((prev) => ({ ...prev, [relDir]: willOpen }));
    if (willOpen && !treeByDir[relDir]) {
      void loadDirectory(relDir);
    }
  }

  const hasWorkspace = Boolean(workspacePath.trim());
  const copyTargetPath = currentTab
    ? currentTab.inWorkspace
      ? currentTab.path
      : (currentTab.absPath ?? currentTab.path)
    : '';

  if (!hasWorkspace && openTabs.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 py-7 text-center">
        <FolderPlus size={26} className="text-[var(--wb-muted)]" />
        <div className="text-[13.5px] font-semibold text-[var(--wb-ink)]">尚未绑定本地工作区</div>
        <p className="m-0 max-w-[320px] text-[12.5px] leading-[1.55] text-[var(--wb-muted)]">
          绑定项目文件夹后即可浏览完整目录树、高亮阅读或编辑保存代码文件。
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
      <FileTopBar
        openTabs={openTabs}
        currentTab={currentTab}
        hasWorkspace={hasWorkspace}
        quickOpen={quickOpen}
        isDirty={isDirty}
        saving={saving}
        editing={editing}
        openingExternal={openingExternal}
        openedExternal={openedExternal}
        copiedPath={copiedPath}
        copyTargetPath={copyTargetPath}
        canGoBack={historyState.index > 0}
        canGoForward={historyState.index >= 0 && historyState.index < historyState.entries.length - 1}
        showTree={showTree}
        onSelectTab={(tab) => {
          setActivePath(tab.path);
          setActiveLine(null);
          setActiveEndLine(null);
          setSaveError('');
          if (tab.readOnly || tab.payload?.isBinary) {
            setEditing(false);
          }
        }}
        onCloseTab={closeFileTab}
        onToggleQuickOpen={() => {
          setQuickOpen((prev) => !prev);
          setQuickQuery('');
        }}
        onSave={() => void handleSave()}
        onToggleEditing={() => setEditing((prev) => !prev)}
        onOpenExternal={(absPath, fileName) => void handleOpenWithSystem(absPath, fileName)}
        onCopyPath={(target) => {
          void copyTextToClipboard(target).then((ok) => {
            if (ok) setCopiedPath(true);
          });
        }}
        onNavigateBack={() => {
          if (historyState.index <= 0) return;
          const nextIdx = historyState.index - 1;
          const target = historyState.entries[nextIdx];
          if (!target) return;
          setHistoryState((prev) => ({ ...prev, index: nextIdx }));
          void openFile(target.path, {
            inWorkspace: target.inWorkspace,
            pushHistory: false,
            exitEdit: true,
          });
        }}
        onNavigateForward={() => {
          if (historyState.index >= historyState.entries.length - 1) return;
          const nextIdx = historyState.index + 1;
          const target = historyState.entries[nextIdx];
          if (!target) return;
          setHistoryState((prev) => ({ ...prev, index: nextIdx }));
          void openFile(target.path, {
            inWorkspace: target.inWorkspace,
            pushHistory: false,
            exitEdit: true,
          });
        }}
        onToggleTree={() => setShowTree((prev) => !prev)}
      />

      {saveError && (
        <div
          role="alert"
          className="mx-3 my-2 rounded-[8px] bg-[var(--danger-soft)] px-[11px] py-2 text-[12px] text-[var(--danger)]"
        >
          {saveError}
        </div>
      )}

      {quickOpen && hasWorkspace && (
        <QuickOpenPanel
          quickQuery={quickQuery}
          quickMatches={quickMatches}
          onQueryChange={setQuickQuery}
          onSelectFile={(path) => void openFile(path, { inWorkspace: true, pushHistory: true })}
          onClose={() => setQuickOpen(false)}
        />
      )}

      <div className="relative flex min-h-0 min-w-0 flex-1">
        <FileEditorStage
          hasWorkspace={hasWorkspace}
          currentTab={currentTab}
          editing={editing}
          activeText={activeText}
          rawLines={rawLines}
          highlightedLines={highlightedLines}
          activeLine={activeLine}
          activeEndLine={activeEndLine}
          dark={dark}
          openingExternal={openingExternal}
          scrollerRef={scrollerRef}
          scrollMetrics={scrollMetrics}
          onDraftChange={(path, value) => {
            setOpenTabs((prev) =>
              prev.map((tab) =>
                tab.path === path ? { ...tab, draftContent: value } : tab,
              ),
            );
          }}
          onEditorKeyDown={handleEditorKeyDown}
          onOpenExternal={(absPath, fileName) => void handleOpenWithSystem(absPath, fileName)}
          onScrollMetricsChange={setScrollMetrics}
          onSelectLine={(lineNumber) => {
            setActiveLine(lineNumber);
            setActiveEndLine(null);
          }}
        />

        {hasWorkspace && showTree && (
          <>
            <button
              type="button"
              aria-label="关闭目录文件树"
              className="hidden @max-[600px]/workbench:absolute @max-[600px]/workbench:inset-0 @max-[600px]/workbench:z-10 @max-[600px]/workbench:block @max-[600px]/workbench:rounded-none @max-[600px]/workbench:bg-black/35"
              onClick={() => setShowTree(false)}
            />
            <FileTreeSidebar
              workspacePath={workspacePath}
              workspaceName={workspaceName}
              rootExpanded={rootExpanded}
              treeByDir={treeByDir}
              expandedDirs={expandedDirs}
              loadingDirs={loadingDirs}
              selectedPath={currentTab?.path}
              onToggleRoot={() => setRootExpanded((prev) => !prev)}
              onToggleFolder={toggleFolder}
              onSelectFile={(path) => {
                void openFile(path, { inWorkspace: true, pushHistory: true });
                if (window.matchMedia('(max-width: 640px)').matches) {
                  setShowTree(false);
                }
              }}
            />
          </>
        )}
      </div>
    </div>
  );
}
