import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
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
          void navigator.clipboard.writeText(term.getSelection()).catch(() => {});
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
          if (activeRef.current) {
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
      term.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [active]);

  return (
    <div
      ref={hostRef}
      className="wb-xterm-host"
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
    <div className="wb-bgtask-view">
      <div className="wb-bgtask-banner">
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
        <span className="wb-bgtask-status" data-status={task.status}>
          {task.status === 'running'
            ? 'Running'
            : task.status === 'error'
              ? 'Failed'
              : 'Completed'}
        </span>
      </div>
      <pre ref={preRef} className="wb-bgtask-output">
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
  const [showRail, setShowRail] = useState(true);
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
    <div className="wb-terminal-pane">
      {/* Sub-header matching Image 3: 'zsh' on left, circular list toggle on right */}
      <header className="wb-terminal-subheader">
        <span className="wb-terminal-title truncate" title={headerTitle}>
          {headerTitle}
        </span>

        <div className="wb-subheader-right">
          <button
            type="button"
            className="wb-term-icon-btn"
            disabled={creating}
            title="新建终端会话"
            aria-label="新建终端会话"
            onClick={() => void spawnNewSession()}
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            className="wb-term-circle-btn"
            aria-pressed={showRail}
            title={showRail ? '隐藏终端与后台任务列表' : '显示终端与后台任务列表'}
            aria-label={showRail ? '隐藏终端与后台任务列表' : '显示终端与后台任务列表'}
            onClick={() => setShowRail((prev) => !prev)}
          >
            <List size={14} />
          </button>
        </div>
      </header>

      <div className="wb-terminal-body">
        <div className="wb-terminal-stage">
          {error ? (
            <div className="wb-terminal-fallback">
              <p className="text-[13px] text-[#fca5a5]">{error}</p>
              <button
                type="button"
                className="wb-term-retry-btn"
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
            <div className="wb-terminal-fallback">
              {creating ? (
                <>
                  <Loader2 size={18} className="spin text-[#a1a1aa]" />
                  <span className="text-[12.5px] text-[#a1a1aa]">正在启动终端...</span>
                </>
              ) : (
                <button
                  type="button"
                  className="wb-term-retry-btn"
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
          <aside className="wb-terminal-rail" aria-label="Terminals and background tasks">
            <div className="wb-term-rail-section">
              <div className="wb-term-rail-heading">
                <span>Terminals</span>
                <button
                  type="button"
                  className="wb-term-rail-add"
                  disabled={creating}
                  title="新建终端"
                  aria-label="新建终端"
                  onClick={() => void spawnNewSession()}
                >
                  <Plus size={12} />
                </button>
              </div>

              <div className="wb-term-rail-list">
                {sessions.map((session) => {
                  const isSelected =
                    selectedKind === 'terminal' && activeTerminal?.id === session.id;
                  return (
                    <div
                      key={session.id}
                      className="wb-term-rail-row"
                      data-active={isSelected ? 'true' : undefined}
                    >
                      <button
                        type="button"
                        className="wb-term-rail-btn"
                        title={`${session.title} (${session.cwd})`}
                        onClick={() => {
                          setSelectedKind('terminal');
                          setSelectedId(session.id);
                        }}
                      >
                        <SquareTerminal size={14} className="shrink-0 opacity-80" />
                        <span className="truncate">{session.title}</span>
                      </button>
                      <button
                        type="button"
                        className="wb-term-rail-close"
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

            <div className="wb-term-rail-section">
              <div className="wb-term-rail-heading">
                <span>Background Tasks</span>
              </div>

              <div className="wb-term-rail-list">
                {backgroundTasks.length === 0 ? (
                  <div className="wb-term-rail-empty">暂无后台命令记录</div>
                ) : (
                  backgroundTasks.map((task) => {
                    const isSelected = selectedKind === 'task' && selectedId === task.id;
                    return (
                      <div
                        key={task.id}
                        className="wb-term-rail-row"
                        data-active={isSelected ? 'true' : undefined}
                      >
                        <button
                          type="button"
                          className="wb-term-rail-btn"
                          title={task.title}
                          onClick={() => {
                            setSelectedKind('task');
                            setSelectedId(task.id);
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
        )}
      </div>
    </div>
  );
}
