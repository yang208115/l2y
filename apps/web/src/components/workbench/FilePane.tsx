import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import hljs from 'highlight.js/lib/common';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Circle,
  Download,
  ExternalLink,
  FolderPlus,
  Loader2,
  Menu,
  Paperclip,
  Pencil,
  Plus,
  Save,
  Search,
  X,
} from 'lucide-react';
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
import { formatBytes } from '../../format.js';
import { FileTypeIcon, FolderTypeIcon } from './FileTypeIcon.js';

function detectHljsLanguage(fileName: string): string | undefined {
  const lower = fileName.toLowerCase();
  if (lower === 'dockerfile') return 'dockerfile';
  if (lower === 'makefile') return 'makefile';
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    mts: 'typescript',
    cts: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    json: 'json',
    jsonc: 'json',
    css: 'css',
    scss: 'scss',
    less: 'less',
    html: 'xml',
    htm: 'xml',
    svg: 'xml',
    vue: 'xml',
    svelte: 'xml',
    md: 'markdown',
    mdx: 'markdown',
    py: 'python',
    rs: 'rust',
    go: 'go',
    java: 'java',
    kt: 'kotlin',
    c: 'c',
    h: 'c',
    cpp: 'cpp',
    hpp: 'cpp',
    cs: 'csharp',
    rb: 'ruby',
    php: 'php',
    sh: 'bash',
    bash: 'bash',
    zsh: 'bash',
    yml: 'yaml',
    yaml: 'yaml',
    toml: 'ini',
    ini: 'ini',
    tscn: 'ini',
    tres: 'ini',
    godot: 'ini',
    cfg: 'ini',
    env: 'ini',
    editorconfig: 'ini',
    sql: 'sql',
    diff: 'diff',
    patch: 'diff',
    gd: 'python',
  };
  const lang = map[ext];
  return lang && hljs.getLanguage(lang) ? lang : undefined;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * Splits highlight.js HTML output across newlines while preserving open `<span ...>` tags
 * so multi-line comments and template literals retain accurate highlighting on every line.
 */
function splitHighlightedHtmlLines(html: string): string[] {
  const rawLines = html.split('\n');
  const result: string[] = [];
  let openStack: string[] = [];
  const tagRegex = /<\/?span\b[^>]*>/g;

  for (const rawLine of rawLines) {
    const prefix = openStack.join('');
    let match: RegExpExecArray | null;
    tagRegex.lastIndex = 0;
    const nextStack = [...openStack];
    while ((match = tagRegex.exec(rawLine)) !== null) {
      const tag = match[0];
      if (tag.startsWith('</')) {
        nextStack.pop();
      } else if (!tag.endsWith('/>')) {
        nextStack.push(tag);
      }
    }
    const suffix = '</span>'.repeat(nextStack.length);
    result.push(`${prefix}${rawLine}${suffix}`);
    openStack = nextStack;
  }
  return result;
}

function highlightCodeLines(content: string, fileName: string): string[] {
  if (!content) return [''];
  const normalized = content.replace(/\r\n/g, '\n');
  // Cap expensive tokenization on massive files (> 180 KB) for instant responsiveness.
  if (normalized.length > 180_000) {
    return normalized.split('\n').map(escapeHtml);
  }
  const lang = detectHljsLanguage(fileName);
  try {
    const highlighted = lang
      ? hljs.highlight(normalized, { language: lang, ignoreIllegals: true }).value
      : escapeHtml(normalized);
    return splitHighlightedHtmlLines(highlighted);
  } catch {
    return normalized.split('\n').map(escapeHtml);
  }
}

function CodeMinimap({
  lines,
  dark,
  scrollTop,
  scrollHeight,
  clientHeight,
  onScrub,
}: {
  lines: string[];
  dark: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  onScrub: (ratio: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const draggingRef = useRef(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const width = 58;
    const height = Math.max(120, clientHeight || 360);
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const maxRenderedLines = Math.min(lines.length, Math.floor(height / 2.6));
    const step = lines.length > maxRenderedLines ? lines.length / maxRenderedLines : 1;

    for (let idx = 0; idx < maxRenderedLines; idx++) {
      const line = lines[Math.floor(idx * step)] ?? '';
      if (!line.trim()) continue;
      const y = idx * 2.5 + 3;
      if (y > height - 3) break;

      const indentMatch = /^(\s*)/.exec(line);
      const indent = Math.min(18, (indentMatch?.[1].length ?? 0) * 1.1);
      const trimmed = line.trim();
      const barLen = Math.min(width - 6 - indent, Math.max(4, trimmed.length * 0.62));

      if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('/*')) {
        ctx.fillStyle = dark ? 'rgba(122, 168, 128, 0.52)' : 'rgba(61, 122, 90, 0.55)';
      } else if (trimmed.startsWith('[') || trimmed.startsWith('import ') || trimmed.startsWith('export ') || trimmed.startsWith('<')) {
        ctx.fillStyle = dark ? 'rgba(130, 170, 255, 0.56)' : 'rgba(37, 99, 235, 0.58)';
      } else if (trimmed.includes('=') || trimmed.includes(':')) {
        ctx.fillStyle = dark ? 'rgba(205, 180, 232, 0.50)' : 'rgba(147, 51, 234, 0.45)';
      } else {
        ctx.fillStyle = dark ? 'rgba(182, 192, 206, 0.42)' : 'rgba(72, 62, 50, 0.36)';
      }
      ctx.fillRect(3 + indent, y, barLen, 1.45);
    }
  }, [lines, clientHeight, dark]);

  const canScroll = scrollHeight > clientHeight + 2;
  const maxScroll = Math.max(1, scrollHeight - clientHeight);
  const renderedContentHeight = Math.min(
    Math.max(120, clientHeight),
    Math.max(20, Math.ceil(lines.length * 2.5 + 8)),
  );
  const viewRatio = Math.min(1, clientHeight / Math.max(clientHeight, scrollHeight));
  const thumbHeight = Math.max(20, Math.min(renderedContentHeight - 4, viewRatio * renderedContentHeight));
  const availableTrack = Math.max(0, renderedContentHeight - thumbHeight);
  const thumbTop = canScroll ? (scrollTop / maxScroll) * availableTrack : 0;

  function scrubAt(clientY: number) {
    if (!canScroll) return;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || rect.height <= 0) return;
    const span = Math.max(1, renderedContentHeight - thumbHeight);
    const ratio = Math.max(0, Math.min(1, (clientY - rect.top - thumbHeight / 2) / span));
    onScrub(ratio);
  }

  return (
    <div
      className="wb-minimap"
      aria-hidden="true"
      onPointerDown={(e: ReactPointerEvent<HTMLDivElement>) => {
        if (!canScroll) return;
        draggingRef.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        scrubAt(e.clientY);
      }}
      onPointerMove={(e: ReactPointerEvent<HTMLDivElement>) => {
        if (!draggingRef.current) return;
        scrubAt(e.clientY);
      }}
      onPointerUp={(e: ReactPointerEvent<HTMLDivElement>) => {
        if (draggingRef.current) {
          draggingRef.current = false;
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      }}
    >
      <canvas ref={canvasRef} />
      {canScroll && (
        <div
          className="wb-minimap-slider"
          style={{
            top: `${thumbTop}px`,
            height: `${thumbHeight}px`,
          }}
        />
      )}
    </div>
  );
}

interface OpenFileTabState {
  path: string;
  absPath?: string;
  name: string;
  inWorkspace: boolean;
  readOnly: boolean;
  payload?: WorkbenchFilePayload;
  draftContent?: string;
  loading: boolean;
  error?: string;
}

interface Props {
  workspacePath: string;
  dark: boolean;
  visible?: boolean;
  requestedFile?: {
    path: string;
    line?: number;
    endLine?: number;
    payload?: WorkbenchFilePayload;
    seq: number;
  };
  refreshKey?: number;
  onBindWorkspace: () => void;
}

export function FilePane({
  workspacePath,
  dark,
  visible = true,
  requestedFile,
  refreshKey = 0,
  onBindWorkspace,
}: Props) {
  const [workspaceName, setWorkspaceName] = useState('');
  const [rootExpanded, setRootExpanded] = useState(true);
  const [treeByDir, setTreeByDir] = useState<Record<string, WorkbenchTreeEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [showTree, setShowTree] = useState(true);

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
              onClick={() => toggleFolder(entry.path)}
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

      const isSelected = currentTab?.path === entry.path;
      return (
        <button
          key={entry.path}
          type="button"
          className="wb-tree-row"
          data-selected={isSelected ? 'true' : undefined}
          style={{ paddingInlineStart: `${paddingLeft + 15}px` }}
          title={entry.path}
          onClick={() => void openFile(entry.path, { inWorkspace: true, pushHistory: true })}
        >
          <FileTypeIcon name={entry.name} size={14} />
          <span className="truncate">{entry.name}</span>
        </button>
      );
    });
  }

  const hasWorkspace = Boolean(workspacePath.trim());
  const copyTargetPath = currentTab
    ? currentTab.inWorkspace
      ? currentTab.path
      : (currentTab.absPath ?? currentTab.path)
    : '';

  if (!hasWorkspace && openTabs.length === 0) {
    return (
      <div className="wb-empty-state">
        <FolderPlus size={26} className="text-[var(--wb-muted)]" />
        <div className="wb-empty-title">尚未绑定本地工作区</div>
        <p className="wb-empty-desc">绑定项目文件夹后即可浏览完整目录树、高亮阅读或编辑保存代码文件。</p>
        <button type="button" className="btn-secondary" onClick={onBindWorkspace}>
          <FolderPlus size={14} />
          <span>绑定工作区</span>
        </button>
      </div>
    );
  }

  return (
    <div className="wb-file-pane">
      {/* Sub-header matching Image 2: open file tabs + '+' on left, actions + tree toggle on right */}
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
                  onClick={() => {
                    setActivePath(tab.path);
                    setActiveLine(null);
                    setActiveEndLine(null);
                    setSaveError('');
                    if (tab.readOnly || tab.payload?.isBinary) {
                      setEditing(false);
                    }
                  }}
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
                    closeFileTab(tab.path);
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
              onClick={() => {
                setQuickOpen((prev) => !prev);
                setQuickQuery('');
              }}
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
              onClick={() => void handleSave()}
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
              onClick={() => setEditing((prev) => !prev)}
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
              onClick={() =>
                void handleOpenWithSystem(currentTab.payload!.absPath, currentTab.name)
              }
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
              onClick={() => {
                void navigator.clipboard
                  .writeText(copyTargetPath)
                  .then(() => setCopiedPath(true))
                  .catch(() => {});
              }}
            >
              {copiedPath ? <Check size={13.5} className="text-[var(--good)]" /> : <Paperclip size={13.5} />}
            </button>
          )}

          <span className="wb-toolbar-divider" aria-hidden="true" />

          <button
            type="button"
            className="wb-icon-btn"
            disabled={historyState.index <= 0}
            title="上一个文件"
            aria-label="上一个文件"
            onClick={() => {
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
          >
            <ChevronLeft size={14} />
          </button>

          <button
            type="button"
            className="wb-icon-btn"
            disabled={historyState.index < 0 || historyState.index >= historyState.entries.length - 1}
            title="下一个文件"
            aria-label="下一个文件"
            onClick={() => {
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
              onClick={() => setShowTree((prev) => !prev)}
            >
              <Menu size={14} />
            </button>
          )}
        </div>
      </header>

      {saveError && (
        <div role="alert" className="wb-inline-error">
          {saveError}
        </div>
      )}

      {quickOpen && hasWorkspace && (
        <div className="wb-quick-open">
          <div className="wb-quick-open-input">
            <Search size={13} className="text-[var(--wb-muted)]" />
            <input
              type="text"
              autoFocus
              value={quickQuery}
              onChange={(e) => setQuickQuery(e.target.value)}
              placeholder="输入文件名或相对路径快速打开..."
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setQuickOpen(false);
                } else if (e.key === 'Enter' && quickMatches[0]) {
                  e.preventDefault();
                  void openFile(quickMatches[0].path, { inWorkspace: true, pushHistory: true });
                }
              }}
            />
            <button
              type="button"
              className="wb-icon-btn"
              aria-label="关闭快速打开"
              onClick={() => setQuickOpen(false)}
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
                  onClick={() => void openFile(item.path, { inWorkspace: true, pushHistory: true })}
                >
                  <FileTypeIcon name={item.name} size={14} />
                  <span className="font-medium">{item.name}</span>
                  <span className="wb-muted truncate font-mono text-[11px]">{item.path}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="wb-split-body">
        {/* Left: Code Viewer / Editor + Minimap */}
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
                    onClick={() =>
                      void handleOpenWithSystem(currentTab.payload!.absPath, currentTab.name)
                    }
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
                onChange={(e) => {
                  const val = e.target.value;
                  setOpenTabs((prev) =>
                    prev.map((tab) =>
                      tab.path === currentTab.path ? { ...tab, draftContent: val } : tab,
                    ),
                  );
                }}
                onKeyDown={handleEditorKeyDown}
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
                  setScrollMetrics({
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
                        onClick={() => {
                          setActiveLine(lineNumber);
                          setActiveEndLine(null);
                        }}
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

        {/* Right: Project File Tree Explorer matching Image 2 */}
        {hasWorkspace && showTree && (
          <aside className="wb-file-tree" aria-label="Workspace file tree">
            <button
              type="button"
              className="wb-tree-root"
              aria-expanded={rootExpanded}
              title={workspacePath}
              onClick={() => setRootExpanded((prev) => !prev)}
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
        )}
      </div>
    </div>
  );
}
