import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { isLoopbackHost } from '../siwc/constants.js';

const MAX_SCROLLBACK_CHARS = 128 * 1024;
const DEFAULT_COLS = 96;
const DEFAULT_ROWS = 28;
const DEFAULT_EXITED_SESSION_TTL_MS = 5 * 60 * 1000;

export interface TerminalSessionSummary {
  id: string;
  title: string;
  shell: string;
  cwd: string;
  workspacePath: string;
  cols: number;
  rows: number;
  createdAt: number;
  exited: boolean;
  exitCode: number | null;
}

interface PtyProcessLike {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(cb: (data: string) => void): void;
  onExit(cb: (info: { exitCode: number | null; signal?: number }) => void): void;
}

interface TerminalSession extends TerminalSessionSummary {
  pty: PtyProcessLike;
  scrollback: string;
  clients: Set<WebSocket>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

type NodePtyModule = {
  spawn: (
    file: string,
    args: string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string>;
    },
  ) => {
    write(data: string): void;
    resize(cols: number, rows: number): void;
    kill(signal?: string): void;
    onData(cb: (data: string) => void): void;
    onExit(cb: (e: { exitCode: number; signal?: number }) => void): void;
  };
};

let cachedNodePty: NodePtyModule | null | undefined;

async function loadNodePty(): Promise<NodePtyModule | null> {
  if (cachedNodePty !== undefined) return cachedNodePty;
  try {
    const mod = (await import('node-pty')) as unknown as NodePtyModule & { default?: NodePtyModule };
    cachedNodePty = typeof mod.spawn === 'function' ? mod : (mod.default ?? null);
  } catch {
    cachedNodePty = null;
  }
  return cachedNodePty;
}

function isExecutable(filePath: string): boolean {
  if (!filePath) return false;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function detectDefaultShell(): string {
  if (process.platform === 'win32') {
    return process.env.COMSPEC || 'powershell.exe';
  }
  const candidates = [
    process.env.SHELL || '',
    '/usr/bin/zsh',
    '/bin/zsh',
    '/usr/bin/bash',
    '/bin/bash',
    '/bin/sh',
  ];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  return '/bin/sh';
}

function buildShellEnv(cwd: string, shell: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    // Strip package-manager wrapper vars from parent `pnpm dev` process.
    if (
      key.startsWith('npm_') ||
      key === 'INIT_CWD' ||
      key === 'PNPM_SCRIPT_SRC_DIR'
    ) {
      continue;
    }
    env[key] = value;
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'l2y';
  env.SHELL = shell;
  env.PWD = cwd;
  if (!env.LANG) {
    env.LANG = 'en_US.UTF-8';
  }
  return env;
}

const PYTHON_PTY_HELPER = `
import errno, fcntl, json, os, pty, select, signal, struct, sys, termios

shell = sys.argv[1]
cols = int(sys.argv[2])
rows = int(sys.argv[3])

pid, master_fd = pty.fork()
if pid == 0:
    os.execv(shell, [shell])

def set_winsize(fd, r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except OSError:
        pass

set_winsize(master_fd, rows, cols)
stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
os.set_blocking(master_fd, False)
os.set_blocking(stdin_fd, False)

buf = b""
while True:
    try:
        rlist, _, _ = select.select([master_fd, stdin_fd], [], [], 0.5)
    except InterruptedError:
        continue
    if master_fd in rlist:
        try:
            data = os.read(master_fd, 16384)
            if not data:
                break
            os.write(stdout_fd, data)
        except OSError as e:
            if e.errno in (errno.EIO, errno.EBADF):
                break
            if e.errno != errno.EAGAIN:
                break
    if stdin_fd in rlist:
        try:
            chunk = os.read(stdin_fd, 16384)
        except OSError:
            chunk = b""
        if not chunk:
            try:
                os.kill(pid, signal.SIGHUP)
            except OSError:
                pass
            break
        buf += chunk
        while b"\\n" in buf:
            line, buf = buf.split(b"\\n", 1)
            if not line:
                continue
            try:
                msg = json.loads(line.decode("utf-8"))
                t = msg.get("t")
                if t == "i":
                    raw = msg.get("d", "").encode("utf-8", "surrogatepass")
                    if raw:
                        os.write(master_fd, raw)
                elif t == "r":
                    set_winsize(master_fd, int(msg.get("rows", 24)), int(msg.get("cols", 80)))
                    try:
                        os.kill(pid, signal.SIGWINCH)
                    except OSError:
                        pass
            except Exception:
                pass

try:
    _, status = os.waitpid(pid, 0)
    code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 0
except OSError:
    code = 0
sys.exit(code)
`;

function spawnPythonPtyFallback(
  shell: string,
  cwd: string,
  cols: number,
  rows: number,
  env: Record<string, string>,
): PtyProcessLike {
  const child: ChildProcess = spawn(
    'python3',
    ['-u', '-c', PYTHON_PTY_HELPER, shell, String(cols), String(rows)],
    {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const dataListeners: Array<(data: string) => void> = [];
  const exitListeners: Array<(info: { exitCode: number | null; signal?: number }) => void> = [];
  let exited = false;

  const emitExit = (info: { exitCode: number | null; signal?: number }) => {
    if (exited) return;
    exited = true;
    for (const listener of exitListeners) {
      listener(info);
    }
  };

  child.stdin?.on('error', () => {
    /* Ignore EPIPE if fallback process exits mid-write. */
  });

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    for (const listener of dataListeners) listener(chunk);
  });

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    for (const listener of dataListeners) listener(chunk);
  });

  child.on('error', (err) => {
    const message = `\r\n\x1b[31m[Failed to start fallback PTY (python3): ${err.message}]\x1b[0m\r\n`;
    for (const listener of dataListeners) listener(message);
    emitExit({ exitCode: 1 });
  });

  child.once('close', (code) => {
    emitExit({ exitCode: code });
  });

  return {
    write(data: string) {
      if (!exited && child.stdin && !child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify({ t: 'i', d: data })}\n`);
      }
    },
    resize(nextCols: number, nextRows: number) {
      if (!exited && child.stdin && !child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify({ t: 'r', cols: nextCols, rows: nextRows })}\n`);
      }
    },
    kill() {
      try {
        child.kill('SIGTERM');
      } catch {
        /* Ignore already exited process. */
      }
    },
    onData(cb) {
      dataListeners.push(cb);
    },
    onExit(cb) {
      exitListeners.push(cb);
    },
  };
}

function clampCols(cols?: number): number {
  if (typeof cols !== 'number' || !Number.isFinite(cols)) return DEFAULT_COLS;
  return Math.max(10, Math.min(500, Math.floor(cols)));
}

function clampRows(rows?: number): number {
  if (typeof rows !== 'number' || !Number.isFinite(rows)) return DEFAULT_ROWS;
  return Math.max(4, Math.min(200, Math.floor(rows)));
}

function resolveTerminalCwd(workspacePath?: string): { cwd: string; normalizedWorkspace: string } {
  const trimmed = workspacePath?.trim() || '';
  if (trimmed) {
    const resolved = path.resolve(trimmed);
    if (fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
      return { cwd: resolved, normalizedWorkspace: resolved };
    }
  }
  return { cwd: os.homedir(), normalizedWorkspace: '' };
}

function isAllowedUpgradeOrigin(req: IncomingMessage): boolean {
  const secFetchSite = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;

  const origin = String(req.headers.origin ?? '').trim();
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (!isLoopbackHost(parsed.hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function toSummary(session: TerminalSession): TerminalSessionSummary {
  return {
    id: session.id,
    title: session.title,
    shell: session.shell,
    cwd: session.cwd,
    workspacePath: session.workspacePath,
    cols: session.cols,
    rows: session.rows,
    createdAt: session.createdAt,
    exited: session.exited,
    exitCode: session.exitCode,
  };
}

export class TerminalManager {
  private readonly sessions = new Map<string, TerminalSession>();
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly available: boolean;
  private readonly exitedSessionTtlMs: number;

  constructor(options: { available: boolean; exitedSessionTtlMs?: number }) {
    this.available = options.available;
    this.exitedSessionTtlMs = Math.max(
      0,
      options.exitedSessionTtlMs ?? DEFAULT_EXITED_SESSION_TTL_MS,
    );
  }

  private scheduleExitedCleanup(session: TerminalSession): void {
    if (session.cleanupTimer) {
      clearTimeout(session.cleanupTimer);
      session.cleanupTimer = undefined;
    }
    session.cleanupTimer = setTimeout(() => {
      session.cleanupTimer = undefined;
      if (
        this.sessions.get(session.id) === session
        && session.exited
        && session.clients.size === 0
      ) {
        this.sessions.delete(session.id);
      }
    }, this.exitedSessionTtlMs);
    session.cleanupTimer.unref?.();
  }

  isAvailable(): boolean {
    return this.available;
  }

  list(workspacePath?: string): TerminalSessionSummary[] {
    const { normalizedWorkspace } = resolveTerminalCwd(workspacePath);
    const items: TerminalSessionSummary[] = [];
    for (const session of this.sessions.values()) {
      if (session.workspacePath === normalizedWorkspace) {
        items.push(toSummary(session));
      }
    }
    items.sort((a, b) => a.createdAt - b.createdAt);
    return items;
  }

  get(id: string): TerminalSessionSummary | undefined {
    const session = this.sessions.get(id);
    return session ? toSummary(session) : undefined;
  }

  async create(input: {
    workspacePath?: string;
    cols?: number;
    rows?: number;
    title?: string;
  } = {}): Promise<TerminalSessionSummary> {
    if (!this.available) {
      throw new Error('本地终端仅在回环地址（127.0.0.1）模式下可用');
    }

    const { cwd, normalizedWorkspace } = resolveTerminalCwd(input.workspacePath);
    const cols = clampCols(input.cols);
    const rows = clampRows(input.rows);
    const shell = detectDefaultShell();
    const baseName = path.basename(shell).replace(/\.exe$/i, '') || 'shell';
    const existingSameShell = this.list(normalizedWorkspace).filter(
      (item) => item.title === baseName || item.title.startsWith(`${baseName} `),
    );
    const computedTitle =
      input.title?.trim() ||
      (existingSameShell.length === 0 ? baseName : `${baseName} (${existingSameShell.length + 1})`);

    const env = buildShellEnv(cwd, shell);
    const nodePty = await loadNodePty();
    let ptyProc: PtyProcessLike;

    if (nodePty) {
      const spawned = nodePty.spawn(shell, [], {
        name: 'xterm-256color',
        cols,
        rows,
        cwd,
        env,
      });
      ptyProc = {
        write: (data) => spawned.write(data),
        resize: (c, r) => spawned.resize(c, r),
        kill: () => {
          try {
            spawned.kill();
          } catch {
            /* Ignore already terminated PTY. */
          }
        },
        onData: (cb) => spawned.onData(cb),
        onExit: (cb) => spawned.onExit((e) => cb({ exitCode: e.exitCode, signal: e.signal })),
      };
    } else {
      ptyProc = spawnPythonPtyFallback(shell, cwd, cols, rows, env);
    }

    const session: TerminalSession = {
      id: randomUUID(),
      title: computedTitle,
      shell,
      cwd,
      workspacePath: normalizedWorkspace,
      cols,
      rows,
      createdAt: Date.now(),
      exited: false,
      exitCode: null,
      pty: ptyProc,
      scrollback: '',
      clients: new Set<WebSocket>(),
    };

    this.sessions.set(session.id, session);

    ptyProc.onData((chunk) => {
      session.scrollback += chunk;
      if (session.scrollback.length > MAX_SCROLLBACK_CHARS) {
        session.scrollback = session.scrollback.slice(-MAX_SCROLLBACK_CHARS);
      }
      const payload = JSON.stringify({ type: 'output', data: chunk });
      for (const client of session.clients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(payload);
        }
      }
    });

    ptyProc.onExit(({ exitCode, signal }) => {
      session.exited = true;
      session.exitCode = exitCode;
      const payload = JSON.stringify({ type: 'exit', exitCode, signal });
      for (const client of session.clients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(payload);
        }
      }
      if (session.clients.size === 0) {
        this.scheduleExitedCleanup(session);
      }
    });

    return toSummary(session);
  }

  write(id: string, data: string): boolean {
    const session = this.sessions.get(id);
    if (!session || session.exited) return false;
    session.pty.write(data);
    return true;
  }

  resize(id: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(id);
    if (!session || session.exited) return false;
    const nextCols = clampCols(cols);
    const nextRows = clampRows(rows);
    session.cols = nextCols;
    session.rows = nextRows;
    try {
      session.pty.resize(nextCols, nextRows);
    } catch {
      return false;
    }
    return true;
  }

  kill(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    if (session.cleanupTimer) {
      clearTimeout(session.cleanupTimer);
      session.cleanupTimer = undefined;
    }
    this.sessions.delete(id);
    if (!session.exited) {
      session.pty.kill();
    }
    for (const client of session.clients) {
      try {
        client.close(1000, 'Terminal closed');
      } catch {
        /* Ignore socket close error. */
      }
    }
    session.clients.clear();
    return true;
  }

  closeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.kill(id);
    }
    this.wss.close();
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (!req.url) return false;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url, 'http://127.0.0.1');
    } catch {
      return false;
    }

    const match = /^\/api\/workbench\/terminals\/([^/]+)\/ws$/.exec(parsedUrl.pathname);
    if (!match) return false;

    if (!this.available || !isAllowedUpgradeOrigin(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return true;
    }

    let sessionId: string;
    try {
      sessionId = decodeURIComponent(match[1]);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return true;
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return true;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.attachClient(session, ws);
    });
    return true;
  }

  private attachClient(session: TerminalSession, ws: WebSocket): void {
    if (session.cleanupTimer) {
      clearTimeout(session.cleanupTimer);
      session.cleanupTimer = undefined;
    }
    session.clients.add(ws);

    ws.send(
      JSON.stringify({
        type: 'ready',
        session: toSummary(session),
        scrollback: session.scrollback,
      }),
    );

    if (session.exited) {
      ws.send(JSON.stringify({ type: 'exit', exitCode: session.exitCode }));
    }

    ws.on('message', (raw) => {
      let text: string;
      if (typeof raw === 'string') {
        text = raw;
      } else if (Buffer.isBuffer(raw)) {
        text = raw.toString('utf8');
      } else if (Array.isArray(raw)) {
        text = Buffer.concat(raw).toString('utf8');
      } else {
        text = Buffer.from(raw).toString('utf8');
      }

      try {
        const msg = JSON.parse(text) as {
          type?: unknown;
          data?: unknown;
          cols?: unknown;
          rows?: unknown;
        };
        if (msg.type === 'input' && typeof msg.data === 'string') {
          if (!session.exited) {
            session.pty.write(msg.data);
          }
        } else if (msg.type === 'resize') {
          if (typeof msg.cols === 'number' && typeof msg.rows === 'number') {
            this.resize(session.id, msg.cols, msg.rows);
          }
        } else if (msg.type === 'ping') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'pong' }));
          }
        }
      } catch {
        /* Ignore malformed client frames. */
      }
    });

    ws.on('close', () => {
      session.clients.delete(ws);
      if (session.exited && session.clients.size === 0) {
        this.scheduleExitedCleanup(session);
      }
    });

    ws.on('error', () => {
      session.clients.delete(ws);
      if (session.exited && session.clients.size === 0) {
        this.scheduleExitedCleanup(session);
      }
    });
  }
}
