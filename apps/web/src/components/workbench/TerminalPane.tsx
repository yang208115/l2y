import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { copyTextToClipboard } from '../../lib/clipboard.js';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { Artifact, ChatMessage, StreamingDraft, StreamingToolCall } from '@l2y/shared';
import {
  CheckCircle2,
  List,
  Loader2,
  Plus,
  RotateCcw,
  SquareTerminal,
  X,
  XCircle,
} from 'lucide-react';
import {
  buildTerminalWebSocketUrl,
  createWorkbenchTerminal,
  getArtifactContent,
  killWorkbenchTerminal,
  listWorkbenchTerminals,
  type WorkbenchTerminalSession,
} from '../../api/client.js';

export interface BackgroundCommandTask {
  id: string;
  title: string;
  command?: string;
  status: 'running' | 'completed' | 'error';
  output: string;
  artifactId?: string;
  timestamp: number;
}

const COMMAND_TOOL_REGEX = /(?:^|_)(?:run_command|bash|shell|exec_command|command|terminal)(?:_|$)/i;

function cleanTaskTitle(raw: string): string {
  return raw
    .replace(/^cmd:\s*/i, '')
    .replace(/^\$\s*/, '')
    .replace(/^`+|`+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractBackgroundTasks(
  messages: ChatMessage[],
  streaming: StreamingDraft | null,
  artifacts: Artifact[],
): BackgroundCommandTask[] {
  const byId = new Map<string, BackgroundCommandTask>();
  let orderCounter = 0;

  const pushToolCall = (call: StreamingToolCall, baseTs: number) => {
    if (!COMMAND_TOOL_REGEX.test(call.toolName)) return;
    const rawLabel = call.inputSummary?.trim() || call.toolName;
    const title = cleanTaskTitle(rawLabel) || call.toolName;
    let artifactId: string | undefined;
    if (call.outputSummary) {
      const m = /\[Full command output saved to artifact ([a-zA-Z0-9-]+)\]/.exec(
        call.outputSummary,
      );
      if (m) artifactId = m[1];
    }
    byId.set(call.toolCallId, {
      id: `tool:${call.toolCallId}`,
      title,
      command: rawLabel,
      status: call.status,
      output: call.outputSummary ?? '',
      artifactId,
      timestamp: call.startedAt ?? baseTs + orderCounter++,
    });
  };

  for (const msg of messages) {
    if (msg.segments?.length) {
      for (const seg of msg.segments) {
        if (seg.type === 'tools') {
          for (const call of seg.calls) {
            pushToolCall(call, msg.createdAt);
          }
        }
      }
    } else if (msg.toolCalls?.length) {
      for (const call of msg.toolCalls) {
        pushToolCall(call, msg.createdAt);
      }
    }
  }

  if (streaming?.toolCalls?.length) {
    for (const call of streaming.toolCalls) {
      pushToolCall(call, streaming.startedAt);
    }
  }

  const referencedArtifacts = new Set<string>();
  for (const item of byId.values()) {
    if (item.artifactId) referencedArtifacts.add(item.artifactId);
  }

  for (const art of artifacts) {
    if (art.type !== 'command_log' || referencedArtifacts.has(art.id)) continue;
    const exitMatch = /\bexit\s+(\S+?)(?:,|$|\s)/i.exec(art.summary ?? '');
    const status: BackgroundCommandTask['status'] =
      exitMatch && exitMatch[1] !== '0' ? 'error' : 'completed';
    byId.set(`art:${art.id}`, {
      id: `art:${art.id}`,
      title: cleanTaskTitle(art.title) || 'Command log',
      status,
      output: art.summary ?? '',
      artifactId: art.id,
      timestamp: art.createdAt,
    });
  }

  return Array.from(byId.values()).sort((a, b) => b.timestamp - a.timestamp);
}

const TERMINAL_THEME = {
  background: '#111113',
  foreground: '#e4e4e7',
  cursor: '#f4f4f5',
  cursorAccent: '#111113',
  selectionBackground: 'rgba(99, 145, 235, 0.34)',
  black: '#18181b',
  red: '#f87171',
  green: '#4ade80',
  yellow: '#facc15',
  blue: '#60a5fa',
  magenta: '#c084fc',
  cyan: '#22d3ee',
  white: '#e4e4e7',
  brightBlack: '#52525b',
  brightRed: '#fca5a5',
  brightGreen: '#86efac',
  brightYellow: '#fde047',
  brightBlue: '#93c5fd',
  brightMagenta: '#d8b4fe',
  brightCyan: '#67e8f9',
  brightWhite: '#fafafa',
};

const TERMINAL_FONT_FAMILY =
  "'JetBrainsMono Nerd Font', 'JetBrainsMono NF', 'JetBrainsMono Nerd Font Mono', 'JetBrains Maple Mono', 'MesloLGS NF', 'FiraCode Nerd Font', 'Hack Nerd Font', 'JetBrains Mono', 'Cascadia Code', ui-monospace, monospace";

function XtermSessionView({
  session,
  active,
  onExited,
}: {
  session: WorkbenchTerminalSession;
  active: boolean;
  onExited: (id: string, exitCode: number | null) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: 13,
      lineHeight: 1.22,
      scrollback: 6000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      theme: TERMINAL_THEME,
    });

    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon((_event, uri) => {
      window.open(uri, '_blank', 'noopener,noreferrer');
    });

    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);
    term.open(container);

    term.attachCustomKeyEventHandler((ev) => {
      // Ctrl+Shift+C copies selection instead of sending SIGINT (^C) to the PTY.
      if (ev.type === 'keydown' && ev.ctrlKey && ev.shiftKey && ev.code === 'KeyC') {
        if (term.hasSelection()) {
          void copyTextToClipboard(term.getSelection());
        }
        return false;
      }
      // Allow browser native paste on Ctrl+Shift+V without sending control characters to PTY.
      if (ev.type === 'keydown' && ev.ctrlKey && ev.shiftKey && ev.code === 'KeyV') {
        return false;
      }
      return true;
    });

    termRef.current = term;
    fitRef.current = fitAddon;

    let disposed = false;
    let rafId = 0;

    const sendResize = () => {
      if (disposed || !activeRef.current) return;
      if (container.clientWidth < 20 || container.clientHeight < 20) return;
      try {
        fitAddon.fit();
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      } catch {
        /* Ignore transient layout calculation failures while hidden. */
      }
    };

    const ws = new WebSocket(buildTerminalWebSocketUrl(session.id));
    wsRef.current = ws;

    ws.addEventListener('open', () => {
      if (disposed) return;
      sendResize();
    });

    ws.addEventListener('message', (event) => {
      if (disposed) return;
      try {
        const payload = JSON.parse(String(event.data)) as {
          type: string;
          data?: string;
          scrollback?: string;
          exitCode?: number | null;
        };
        if (payload.type === 'ready') {
          if (payload.scrollback) {
            term.write(payload.scrollback);
          }
          sendResize();
          if (activeRef.current && !window.matchMedia('(pointer: coarse)').matches) {
            term.focus();
          }
        } else if (payload.type === 'output' && payload.data) {
          term.write(payload.data);
        } else if (payload.type === 'exit') {
          const code = payload.exitCode ?? null;
          term.writeln(`\r\n\x1b[90m[Process exited${code !== null ? ` with code ${code}` : ''}]\x1b[0m`);
          onExited(session.id, code);
        }
      } catch {
        /* Ignore malformed server frame. */
      }
    });

    const dataDisposable = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data }));
      }
    });

    const ro = new ResizeObserver(() => {
      if (!activeRef.current) return;
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        sendResize();
      });
    });
    ro.observe(container);

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      ro.disconnect();
      dataDisposable.dispose();
      try {
        ws.close();
      } catch {
        /* Ignore socket close error. */
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      wsRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id]);

  useEffect(() => {
    if (!active) return;
    const raf = requestAnimationFrame(() => {
      const container = hostRef.current;
      const fit = fitRef.current;
      const term = termRef.current;
      const ws = wsRef.current;
      if (!container || !fit || !term) return;
      if (container.clientWidth >= 20 && container.clientHeight >= 20) {
        try {
          fit.fit();
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
          }
        } catch {
          /* Ignore layout fit error. */
        }
      }
      if (!window.matchMedia('(pointer: coarse)').matches) {
        term.focus();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [active]);

  return (
    <div
      ref={hostRef}
      className="wb-xterm-host h-full w-full overflow-hidden pt-1.5 pe-1 pb-1 ps-2.5"
      style={{ display: active ? 'block' : 'none' }}
    />
  );
}

function BackgroundTaskLogView({ task }: { task: BackgroundCommandTask }) {
  const [artifactOutput, setArtifactOutput] = useState<string | null>(null);
  const [loadingArt, setLoadingArt] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    setArtifactOutput(null);
    if (!task.artifactId) return;
    let cancelled = false;
    setLoadingArt(true);
    void getArtifactContent(task.artifactId)
      .then((res) => {
        if (!cancelled && !res.isBinary) {
          setArtifactOutput(res.content);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingArt(false);
      });
    return () => {
      cancelled = true;
    };
  }, [task.artifactId]);

  const effectiveOutput = artifactOutput ?? task.output;

  useEffect(() => {
    if (task.status === 'running' && preRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight;
    }
  }, [effectiveOutput, task.status]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2.5 border-b border-[#202026] bg-[#16161a] px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          {task.status === 'running' ? (
            <Loader2 size={14} className="spin shrink-0 text-[#60a5fa]" />
          ) : task.status === 'error' ? (
            <XCircle size={14} className="shrink-0 text-[#f87171]" />
          ) : (
            <CheckCircle2 size={14} className="shrink-0 text-[#4ade80]" />
          )}
          <span className="truncate font-mono text-[12px] text-[#e4e4e7]">
            {task.command ? `$ ${task.command}` : task.title}
          </span>
        </div>
        <span
          className="shrink-0 rounded-full bg-[#24242b] px-[7px] py-0.5 text-[11px] font-semibold text-[#a1a1aa] data-[status=running]:bg-[rgba(59,130,246,0.16)] data-[status=running]:text-[#93c5fd] data-[status=completed]:bg-[rgba(34,197,94,0.15)] data-[status=completed]:text-[#86efac] data-[status=error]:bg-[rgba(239,68,68,0.16)] data-[status=error]:text-[#fca5a5]"
          data-status={task.status}
        >
          {task.status === 'running'
            ? 'Running'
            : task.status === 'error'
              ? 'Failed'
              : 'Completed'}
        </span>
      </div>
      <pre
        ref={preRef}
        className="m-0 flex-1 overflow-auto overscroll-contain px-3.5 py-3 font-['JetBrainsMono_Nerd_Font','JetBrains_Mono',ui-monospace,monospace] text-[12.5px] leading-[1.5] whitespace-pre-wrap break-words text-[#d4d4d8]"
      >
        {loadingArt && !effectiveOutput
          ? 'Loading command log...'
          : effectiveOutput || (task.status === 'running' ? 'Waiting for command output...' : '(empty output)')}
      </pre>
    </div>
  );
}

interface Props {
  workspacePath: string;
  visible: boolean;
  messages: ChatMessage[];
  streaming: StreamingDraft | null;
  artifacts: Artifact[];
  onTitleChange?: (title: string) => void;
}

export function TerminalPane({
  workspacePath,
  visible,
  messages,
  streaming,
  artifacts,
  onTitleChange,
}: Props) {
  const [sessions, setSessions] = useState<WorkbenchTerminalSession[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [selectedKind, setSelectedKind] = useState<'terminal' | 'task'>('terminal');
  const [showRail, setShowRail] = useState(
    () => typeof window === 'undefined' || !window.matchMedia('(max-width: 640px)').matches,
  );
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const initWorkspaceRef = useRef<string | null>(null);

  const backgroundTasks = useMemo(
    () => extractBackgroundTasks(messages, streaming, artifacts),
    [messages, streaming, artifacts],
  );

  const spawnNewSession = useCallback(async () => {
    setCreating(true);
    setError('');
    try {
      const created = await createWorkbenchTerminal({ workspacePath });
      setSessions((prev) => [...prev.filter((s) => s.id !== created.id), created]);
      setSelectedKind('terminal');
      setSelectedId(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : '启动终端失败');
    } finally {
      setCreating(false);
    }
  }, [workspacePath]);

  // Load existing workspace PTY sessions or auto-spawn an initial shell (`zsh`).
  useEffect(() => {
    if (initWorkspaceRef.current === workspacePath && sessions.length > 0) return;
    initWorkspaceRef.current = workspacePath;
    let cancelled = false;

    setError('');
    void listWorkbenchTerminals(workspacePath)
      .then(async (existing) => {
        if (cancelled) return;
        const alive = existing.filter((s) => !s.exited);
        if (alive.length > 0) {
          setSessions(alive);
          setSelectedKind('terminal');
          setSelectedId((prev) => (alive.some((s) => s.id === prev) ? prev : alive[0].id));
        } else {
          setCreating(true);
          try {
            const created = await createWorkbenchTerminal({ workspacePath });
            if (cancelled) return;
            setSessions([created]);
            setSelectedKind('terminal');
            setSelectedId(created.id);
          } finally {
            if (!cancelled) setCreating(false);
          }
        }
      })
      .catch((err: Error) => {
        if (!cancelled) {
          setError(
            err.message.includes('404')
              ? '后端终端服务尚未加载，请重启一次 l2y-server 后即可连接交互式终端。'
              : err.message,
          );
        }
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspacePath]);

  const activeTerminal =
    selectedKind === 'terminal'
      ? (sessions.find((s) => s.id === selectedId) ?? sessions[0])
      : undefined;

  const activeTask =
    selectedKind === 'task'
      ? backgroundTasks.find((t) => t.id === selectedId)
      : undefined;

  const headerTitle =
    selectedKind === 'task' && activeTask
      ? activeTask.title
      : (activeTerminal?.title ?? 'zsh');

  useEffect(() => {
    if (activeTerminal?.title) {
      onTitleChange?.(activeTerminal.title);
    }
  }, [activeTerminal?.title, onTitleChange]);

  async function handleKillSession(id: string) {
    try {
      await killWorkbenchTerminal(id);
    } catch {
      /* Session may have already exited. */
    }
    setSessions((prev) => {
      const remaining = prev.filter((s) => s.id !== id);
      if (selectedKind === 'terminal' && selectedId === id) {
        if (remaining.length > 0) {
          setSelectedId(remaining[remaining.length - 1].id);
        } else {
          setSelectedId('');
        }
      }
      return remaining;
    });
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-[#111113] text-[#e4e4e7]">
      {/* Sub-header matching Image 3: 'zsh' on left, circular list toggle on right */}
      <header className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[#202026] bg-[#121215] ps-3.5 pe-2.5">
        <span className="truncate text-[12.5px] font-semibold text-[#f4f4f5]" title={headerTitle}>
          {headerTitle}
        </span>

        <div className="inline-flex shrink-0 items-center gap-1">
          <button
            type="button"
            className="inline-flex size-[26px] items-center justify-center rounded-[6px] p-0 text-[#a1a1aa] enabled:hover:bg-[#232329] enabled:hover:text-[#f4f4f5]"
            disabled={creating}
            title="新建终端会话"
            aria-label="新建终端会话"
            onClick={() => void spawnNewSession()}
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            className="inline-flex size-7 items-center justify-center rounded-full bg-[#232329] p-0 text-[#d4d4d8] hover:bg-[#2e2e36] hover:text-white"
            aria-pressed={showRail}
            title={showRail ? '隐藏终端与后台任务列表' : '显示终端与后台任务列表'}
            aria-label={showRail ? '隐藏终端与后台任务列表' : '显示终端与后台任务列表'}
            onClick={() => setShowRail((prev) => !prev)}
          >
            <List size={14} />
          </button>
        </div>
      </header>

      <div className="relative flex min-h-0 min-w-0 flex-1">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-[#111113]">
          {error ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <p className="text-[13px] text-[#fca5a5]">{error}</p>
              <button
                type="button"
                className="inline-flex h-[30px] items-center justify-center gap-[7px] rounded-[7px] border border-[#34343e] bg-[#24242b] px-3 text-[12.5px] text-[#e4e4e7] hover:bg-[#2e2e37]"
                onClick={() => {
                  initWorkspaceRef.current = null;
                  void spawnNewSession();
                }}
              >
                <RotateCcw size={13} />
                <span>重试连接终端</span>
              </button>
            </div>
          ) : selectedKind === 'task' && activeTask ? (
            <BackgroundTaskLogView task={activeTask} />
          ) : sessions.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              {creating ? (
                <>
                  <Loader2 size={18} className="spin text-[#a1a1aa]" />
                  <span className="text-[12.5px] text-[#a1a1aa]">正在启动终端...</span>
                </>
              ) : (
                <button
                  type="button"
                  className="inline-flex h-[30px] items-center justify-center gap-[7px] rounded-[7px] border border-[#34343e] bg-[#24242b] px-3 text-[12.5px] text-[#e4e4e7] hover:bg-[#2e2e37]"
                  onClick={() => void spawnNewSession()}
                >
                  <Plus size={14} />
                  <span>新建终端</span>
                </button>
              )}
            </div>
          ) : (
            sessions.map((session) => (
              <XtermSessionView
                key={session.id}
                session={session}
                active={visible && selectedKind === 'terminal' && activeTerminal?.id === session.id}
                onExited={(id, exitCode) => {
                  setSessions((prev) =>
                    prev.map((s) => (s.id === id ? { ...s, exited: true, exitCode } : s)),
                  );
                }}
              />
            ))
          )}
        </div>

        {/* Right session & background task rail matching Image 3 */}
        {showRail && (
          <>
            <button
              type="button"
              aria-label="关闭终端与后台任务列表"
              className="hidden @max-[600px]/workbench:absolute @max-[600px]/workbench:inset-0 @max-[600px]/workbench:z-10 @max-[600px]/workbench:block @max-[600px]/workbench:rounded-none @max-[600px]/workbench:bg-black/45"
              onClick={() => setShowRail(false)}
            />
            <aside
              className="flex w-[234px] shrink-0 flex-col gap-3.5 overflow-y-auto overscroll-contain border-s border-[#202026] bg-[#121215] px-2 pt-2.5 pb-3.5 @max-[600px]/workbench:absolute @max-[600px]/workbench:inset-y-0 @max-[600px]/workbench:end-0 @max-[600px]/workbench:z-20 @max-[600px]/workbench:w-[min(244px,80%)] @max-[600px]/workbench:shadow-2xl"
              aria-label="Terminals and background tasks"
            >
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between ps-2 pe-1 text-[11.5px] font-medium text-[#7c7c88]">
                <span>Terminals</span>
                <button
                  type="button"
                  className="inline-flex size-5 items-center justify-center rounded-[5px] p-0 text-[#7c7c88] enabled:hover:bg-[#232329] enabled:hover:text-[#f4f4f5]"
                  disabled={creating}
                  title="新建终端"
                  aria-label="新建终端"
                  onClick={() => void spawnNewSession()}
                >
                  <Plus size={12} />
                </button>
              </div>

              <div className="flex flex-col gap-0.5">
                {sessions.map((session) => {
                  const isSelected =
                    selectedKind === 'terminal' && activeTerminal?.id === session.id;
                  return (
                    <div
                      key={session.id}
                      className="group relative flex items-center rounded-[8px] text-[#a1a1aa] hover:bg-[#1c1c21] hover:text-[#e4e4e7] data-[active=true]:bg-[#25252b] data-[active=true]:text-[#f4f4f5]"
                      data-active={isSelected ? 'true' : undefined}
                    >
                      <button
                        type="button"
                        className="inline-flex h-[31px] min-w-0 flex-1 items-center justify-start gap-2 rounded-[8px] ps-[9px] pe-6 text-left text-[12.5px] font-[450] text-inherit"
                        title={`${session.title} (${session.cwd})`}
                        onClick={() => {
                          setSelectedKind('terminal');
                          setSelectedId(session.id);
                          if (window.matchMedia('(max-width: 640px)').matches) {
                            setShowRail(false);
                          }
                        }}
                      >
                        <SquareTerminal size={14} className="shrink-0 opacity-80" />
                        <span className="truncate">{session.title}</span>
                      </button>
                      <button
                        type="button"
                        className="absolute end-[5px] inline-flex size-[18px] items-center justify-center rounded-[5px] p-0 text-[#8b8b97] opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 hover:bg-[#32323b] hover:text-white [@media(hover:none)]:opacity-85 [@media(pointer:coarse)]:size-6"
                        title={`关闭 ${session.title}`}
                        aria-label={`关闭 ${session.title}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleKillSession(session.id);
                        }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between ps-2 pe-1 text-[11.5px] font-medium text-[#7c7c88]">
                <span>Background Tasks</span>
              </div>

              <div className="flex flex-col gap-0.5">
                {backgroundTasks.length === 0 ? (
                  <div className="px-2 py-1.5 text-[11.5px] text-[#63636e]">暂无后台命令记录</div>
                ) : (
                  backgroundTasks.map((task) => {
                    const isSelected = selectedKind === 'task' && selectedId === task.id;
                    return (
                      <div
                        key={task.id}
                        className="group relative flex items-center rounded-[8px] text-[#a1a1aa] hover:bg-[#1c1c21] hover:text-[#e4e4e7] data-[active=true]:bg-[#25252b] data-[active=true]:text-[#f4f4f5]"
                        data-active={isSelected ? 'true' : undefined}
                      >
                        <button
                          type="button"
                          className="inline-flex h-[31px] min-w-0 flex-1 items-center justify-start gap-2 rounded-[8px] ps-[9px] pe-6 text-left text-[12.5px] font-[450] text-inherit"
                          title={task.title}
                          onClick={() => {
                            setSelectedKind('task');
                            setSelectedId(task.id);
                            if (window.matchMedia('(max-width: 640px)').matches) {
                              setShowRail(false);
                            }
                          }}
                        >
                          {task.status === 'running' ? (
                            <Loader2 size={14} className="spin shrink-0 text-[#60a5fa]" />
                          ) : (
                            <SquareTerminal size={14} className="shrink-0 opacity-75" />
                          )}
                          <span className="truncate">{task.title}</span>
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
            </aside>
          </>
        )}
      </div>
    </div>
  );
}
