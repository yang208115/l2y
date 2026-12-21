import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type {
  PluginRuntimeLogEntry,
  PluginRuntimeLogLevel,
  PluginRuntimeState,
  PluginRuntimeStatus,
} from '@l2y/shared';
import { Hono } from 'hono';
import { WebSocket, WebSocketServer } from 'ws';
import { maskPluginRuntimeConfig, type PluginRepo, type PluginRuntimeRecord } from '../db/repos.js';
import type { HeadlessAgentService } from './headless-agent.js';
import { loadVerifiedPlugin, PluginValidationError } from './loader.js';
import type {
  L2yPluginContext,
  L2yPluginModule,
  PluginDisposeFn,
  PluginWsConnectOptions,
} from './runtime-sdk.js';

const MAX_PLUGIN_LOGS = 200;
const MAX_PLUGIN_STORAGE_BYTES = 512 * 1024;
const DISPOSE_TIMEOUT_MS = 5000;

interface LivePluginInstance {
  status: PluginRuntimeStatus;
  sourceChanged?: boolean;
  startedAt?: number;
  lastError?: string;
  meta: Record<string, unknown>;
  disposers: PluginDisposeFn[];
  wsClients: Set<WebSocket>;
  wsPaths: Map<string, (socket: WebSocket, req: IncomingMessage) => void>;
  httpApp?: Hono;
  consoleApp?: Hono;
  logs: PluginRuntimeLogEntry[];
  nextLogId: number;
}

export interface PluginRuntimeManagerOptions {
  plugins: PluginRepo;
  headlessAgent: HeadlessAgentService;
}

function isInsideDir(baseRealPath: string, candidateRealPath: string): boolean {
  const rel = path.relative(baseRealPath, candidateRealPath);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function normalizeWsSubPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '/') return '';
  const withLead = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLead.replace(/\/+$/, '');
}

function formatDetail(detail: unknown): string | undefined {
  if (detail === undefined) return undefined;
  if (typeof detail === 'string') return detail.slice(0, 2000);
  if (detail instanceof Error) return (detail.stack || detail.message).slice(0, 2000);
  try {
    return JSON.stringify(detail).slice(0, 2000);
  } catch {
    return String(detail).slice(0, 2000);
  }
}

async function runWithTimeout(fn: () => Promise<void> | void, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(fn),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Loads and supervises trusted in-process Node ESM plugins (`runtime.entry`),
 * wiring headless Agent Loop access, reverse/forward WebSockets, HTTP sub-routers,
 * persistent plugin storage, ring-buffered logs, and deterministic cleanup.
 */
export class PluginRuntimeManager {
  private readonly live = new Map<string, LivePluginInstance>();
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: 32 * 1024 * 1024,
  });
  private readonly lifecycle = new Map<string, Promise<unknown>>();

  constructor(private readonly options: PluginRuntimeManagerOptions) {}

  private ensureSlot(pluginId: string): LivePluginInstance {
    let slot = this.live.get(pluginId);
    if (!slot) {
      slot = {
        status: 'stopped',
        meta: {},
        disposers: [],
        wsClients: new Set(),
        wsPaths: new Map(),
        logs: [],
        nextLogId: 1,
      };
      this.live.set(pluginId, slot);
    }
    return slot;
  }

  private pushLog(
    pluginId: string,
    level: PluginRuntimeLogLevel,
    message: string,
    detail?: unknown,
  ): void {
    const slot = this.ensureSlot(pluginId);
    const entry: PluginRuntimeLogEntry = {
      id: slot.nextLogId++,
      timestamp: Date.now(),
      level,
      message: String(message).slice(0, 1000),
      ...(detail !== undefined ? { detail: formatDetail(detail) } : {}),
    };
    slot.logs.push(entry);
    if (slot.logs.length > MAX_PLUGIN_LOGS) {
      slot.logs.splice(0, slot.logs.length - MAX_PLUGIN_LOGS);
    }
    const prefix = `[l2y-plugin:${pluginId}]`;
    if (level === 'error') {
      console.error(`${prefix} ${entry.message}`, detail !== undefined ? entry.detail : '');
    } else if (level === 'warn') {
      console.warn(`${prefix} ${entry.message}`);
    }
  }

  getLogs(pluginId: string): PluginRuntimeLogEntry[] {
    return [...(this.live.get(pluginId)?.logs ?? [])];
  }

  getRuntimeState(pluginId: string): PluginRuntimeState | undefined {
    const plugin = this.options.plugins.getById(pluginId);
    if (!plugin?.runtime) return undefined;
    const record = this.options.plugins.getRuntimeRecord(pluginId);
    const slot = this.live.get(pluginId);
    const { maskedConfig, secretKeysSet } = maskPluginRuntimeConfig(
      plugin.runtime.configSchema,
      record?.config ?? {},
    );
    const enabled = Boolean(record?.enabled);
    const needsReauthorization = Boolean(
      enabled && (slot?.sourceChanged || record?.activatedDigest !== plugin.digest),
    );

    return {
      enabled,
      status: slot?.status ?? 'stopped',
      needsReauthorization,
      config: maskedConfig,
      secretKeysSet,
      ...(slot?.startedAt !== undefined ? { startedAt: slot.startedAt } : {}),
      ...(slot?.lastError ? { lastError: slot.lastError } : {}),
      meta: { ...(slot?.meta ?? {}) },
      httpBasePath: `/api/plugins/${encodeURIComponent(pluginId)}/ext`,
      wsBasePath: `/ws/plugins/${encodeURIComponent(pluginId)}`,
      ...(plugin.runtime.ui
        ? {
            uiEntryUrl: `/api/plugins/${encodeURIComponent(pluginId)}/ui/${encodeURIComponent(path.basename(plugin.runtime.ui.entry))}`,
          }
        : {}),
    };
  }

  // An update/stop must not dispose a snapshot while setup() is still importing it.
  private async serialize<T>(pluginId: string, action: () => Promise<T>): Promise<T> {
    const previous = this.lifecycle.get(pluginId) ?? Promise.resolve();
    const pending = previous.then(action, action);
    this.lifecycle.set(pluginId, pending);
    try {
      return await pending;
    } finally {
      if (this.lifecycle.get(pluginId) === pending) this.lifecycle.delete(pluginId);
    }
  }

  start(pluginId: string): Promise<PluginRuntimeState> {
    return this.serialize(pluginId, () => this.startRuntime(pluginId));
  }

  private async startRuntime(pluginId: string): Promise<PluginRuntimeState> {
    await this.stopRuntime(pluginId);
    const plugin = this.options.plugins.getById(pluginId);
    if (!plugin) {
      throw new Error(`未找到插件：${pluginId}`);
    }
    if (!plugin.runtime) {
      throw new Error(`插件「${plugin.name}」不包含可执行 runtime 入口。`);
    }
    const record = this.options.plugins.getRuntimeRecord(pluginId);
    if (!record?.enabled) {
      throw new Error(`插件「${plugin.name}」尚未启用运行时。`);
    }
    if (record.activatedDigest !== plugin.digest) {
      const slot = this.ensureSlot(pluginId);
      slot.status = 'stopped';
      slot.lastError = '插件内容已更新，请重新确认配置并启用运行时。';
      throw new Error(slot.lastError);
    }

    const slot = this.ensureSlot(pluginId);
    slot.status = 'starting';
    slot.lastError = undefined;
    slot.meta = {};
    slot.disposers = [];
    slot.httpApp = undefined;
    slot.consoleApp = undefined;
    slot.wsPaths.clear();

    slot.sourceChanged = false;
    try {
      const verified = loadVerifiedPlugin(plugin);
      // A fresh module tree also avoids Node reusing cached transitive imports.
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `l2y-${verified.digest.slice(0, 12)}-`));
      slot.disposers.push(() => fs.rmSync(root, { recursive: true, force: true }));
      for (const [relativePath, bytes] of verified.files) {
        const target = path.resolve(root, relativePath);
        if (!isInsideDir(root, target)) throw new Error('插件文件路径越界。');
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes, { flag: 'wx' });
      }
      const ctx = this.createContext(pluginId, slot, record, root);
      const importUrl = pathToFileURL(path.join(root, plugin.runtime.entry)).href;
      const loaded = (await import(importUrl)) as { default?: L2yPluginModule } & Partial<L2yPluginModule>;
      const mod = loaded.default ?? (loaded as L2yPluginModule);
      if (!mod || typeof mod.setup !== 'function') {
        throw new Error('插件入口必须默认导出包含 setup(ctx) 方法的对象（可使用 definePlugin）。');
      }
      const returnedDispose = await mod.setup(ctx);
      if (typeof returnedDispose === 'function') {
        slot.disposers.push(returnedDispose);
      }
      slot.status = 'running';
      slot.startedAt = Date.now();
      this.pushLog(pluginId, 'info', `插件已启动（v${plugin.version}）`);
      return this.getRuntimeState(pluginId)!;
    } catch (error) {
      slot.sourceChanged = error instanceof PluginValidationError && error.status === 409;
      const message = error instanceof Error ? error.message : String(error);
      this.pushLog(pluginId, 'error', `插件启动失败：${message}`, error);
      await this.cleanupSlot(pluginId, slot);
      slot.status = 'error';
      slot.lastError = message;
      slot.startedAt = undefined;
      return this.getRuntimeState(pluginId)!;
    }
  }

  private createContext(
    pluginId: string,
    slot: LivePluginInstance,
    record: PluginRuntimeRecord,
    pluginDir: string,
  ): L2yPluginContext {
    const storageData: Record<string, unknown> = { ...record.storage };
    const persistStorage = () => {
      const serialized = JSON.stringify(storageData);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_PLUGIN_STORAGE_BYTES) {
        throw new Error('插件 storage 超过 512 KiB 限制。');
      }
      this.options.plugins.saveRuntimeStorage(pluginId, storageData);
    };

    return {
      pluginId,
      pluginDir,
      getConfig: <T = Record<string, unknown>>() => ({ ...record.config } as T),
      log: {
        debug: (message, detail) => this.pushLog(pluginId, 'debug', message, detail),
        info: (message, detail) => this.pushLog(pluginId, 'info', message, detail),
        warn: (message, detail) => this.pushLog(pluginId, 'warn', message, detail),
        error: (message, detail) => this.pushLog(pluginId, 'error', message, detail),
      },
      storage: {
        get: <T = unknown>(key: string) => storageData[key] as T | undefined,
        set: (key: string, value: unknown) => {
          storageData[key] = value;
          persistStorage();
        },
        delete: (key: string) => {
          delete storageData[key];
          persistStorage();
        },
        all: () => ({ ...storageData }),
      },
      agent: {
        run: (runOptions) => this.options.headlessAgent.run(pluginId, runOptions),
        appendContext: (sessionKey, content, ctxOptions) =>
          this.options.headlessAgent.appendContext(pluginId, sessionKey, content, ctxOptions),
        clearSession: (sessionKey) => this.options.headlessAgent.clearSession(pluginId, sessionKey),
        listSessions: () => this.options.headlessAgent.listSessions(pluginId),
        getSessionSummaries: () => this.options.headlessAgent.getSessionSummaries(pluginId),
        getSessionMessages: (sessionKey) => this.options.headlessAgent.getSessionMessages(pluginId, sessionKey),
      },
      ws: {
        connect: (url: string, wsOptions?: PluginWsConnectOptions) => {
          const client = new WebSocket(url, wsOptions?.protocols, {
            headers: wsOptions?.headers,
            ...(wsOptions?.maxPayload !== undefined ? { maxPayload: wsOptions.maxPayload } : {}),
            ...(wsOptions?.perMessageDeflate !== undefined
              ? { perMessageDeflate: wsOptions.perMessageDeflate }
              : {}),
          });
          slot.wsClients.add(client);
          const detach = () => {
            slot.wsClients.delete(client);
          };
          client.once('close', detach);
          client.once('error', () => {
            // Keep tracked until close; host must never crash on unhandled error event.
          });
          return client;
        },
        registerPath: (subPath, onConnection) => {
          const normalized = normalizeWsSubPath(subPath);
          slot.wsPaths.set(normalized, onConnection);
          return () => {
            if (slot.wsPaths.get(normalized) === onConnection) {
              slot.wsPaths.delete(normalized);
            }
          };
        },
      },
      http: {
        route: (configure) => {
          if (!slot.httpApp) {
            slot.httpApp = new Hono();
          }
          configure(slot.httpApp);
        },
      },
      console: {
        route: (configure) => {
          if (!slot.consoleApp) {
            slot.consoleApp = new Hono();
          }
          configure(slot.consoleApp);
        },
      },
      setRuntimeMeta: (meta) => {
        if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
          slot.meta = { ...meta };
        }
      },
      onDispose: (fn) => {
        slot.disposers.push(fn);
      },
    };
  }

  private async cleanupSlot(pluginId: string, slot: LivePluginInstance): Promise<void> {
    const disposers = slot.disposers.splice(0).reverse();
    for (const fn of disposers) {
      try {
        await runWithTimeout(fn, DISPOSE_TIMEOUT_MS);
      } catch (error) {
        this.pushLog(pluginId, 'warn', '插件清理回调执行失败', error);
      }
    }

    for (const socket of slot.wsClients) {
      try {
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.terminate();
        }
      } catch {
        // Ignore teardown errors
      }
    }
    slot.wsClients.clear();
    slot.wsPaths.clear();
    slot.httpApp = undefined;
    slot.consoleApp = undefined;
    this.options.headlessAgent.clearPluginSessions(pluginId);
  }

  stop(pluginId: string): Promise<void> {
    return this.serialize(pluginId, () => this.stopRuntime(pluginId));
  }

  private async stopRuntime(pluginId: string): Promise<void> {
    const slot = this.live.get(pluginId);
    if (!slot) return;
    await this.cleanupSlot(pluginId, slot);
    slot.status = 'stopped';
    slot.startedAt = undefined;
    slot.meta = {};
  }

  async restart(pluginId: string): Promise<PluginRuntimeState> {
    return this.start(pluginId);
  }

  async startEnabledOnBoot(): Promise<void> {
    const plugins = this.options.plugins.list();
    for (const plugin of plugins) {
      if (!plugin.runtime) continue;
      const record = this.options.plugins.getRuntimeRecord(plugin.id);
      if (!record?.enabled || record.activatedDigest !== plugin.digest) continue;
      try {
        await this.start(plugin.id);
      } catch (error) {
        this.pushLog(
          plugin.id,
          'error',
          `启动时自动加载失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  async stopAll(): Promise<void> {
    const ids = new Set([...this.live.keys(), ...this.lifecycle.keys()]);
    await Promise.allSettled([...ids].map((id) => this.stop(id)));
    this.wss.close();
  }

  getSessions(pluginId: string) {
    return this.options.headlessAgent.getSessionSummaries(pluginId);
  }

  getSessionMessages(pluginId: string, sessionKey: string) {
    return this.options.headlessAgent.getSessionMessages(pluginId, sessionKey);
  }

  clearSession(pluginId: string, sessionKey: string): void {
    this.options.headlessAgent.clearSession(pluginId, sessionKey);
  }

  clearAllSessions(pluginId: string): void {
    this.options.headlessAgent.clearPluginSessions(pluginId);
  }

  private async dispatchSubApp(
    app: Hono | undefined,
    pluginId: string,
    segment: 'ext' | 'console-api',
    req: Request,
  ): Promise<Response | null> {
    if (!app) return null;
    const url = new URL(req.url);
    const prefixes = [
      `/api/plugins/${encodeURIComponent(pluginId)}/${segment}`,
      `/api/plugins/${pluginId}/${segment}`,
    ];
    let stripped = url.pathname;
    for (const prefix of prefixes) {
      if (url.pathname === prefix) {
        stripped = '/';
        break;
      }
      if (url.pathname.startsWith(`${prefix}/`)) {
        stripped = url.pathname.slice(prefix.length) || '/';
        break;
      }
    }
    const nextUrl = new URL(`${stripped}${url.search}`, url.origin);
    const init: RequestInit & { duplex?: 'half' } = {
      method: req.method,
      headers: req.headers,
      signal: req.signal,
    };
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.body) {
      init.body = req.body;
      init.duplex = 'half';
    }
    return app.fetch(new Request(nextUrl.toString(), init));
  }

  async handleHttpRequest(pluginId: string, req: Request): Promise<Response | null> {
    const slot = this.live.get(pluginId);
    if (!slot || slot.status !== 'running') return null;
    return this.dispatchSubApp(slot.httpApp, pluginId, 'ext', req);
  }

  async handleConsoleRequest(pluginId: string, req: Request): Promise<Response | null> {
    const slot = this.live.get(pluginId);
    if (!slot || slot.status !== 'running') return null;
    return this.dispatchSubApp(slot.consoleApp, pluginId, 'console-api', req);
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (!req.url) return false;
    let pathname: string;
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    } catch {
      return false;
    }

    const match = /^\/ws\/plugins\/([^/]+)(\/.*)?$/.exec(pathname);
    if (!match) return false;

    let pluginId: string;
    try {
      pluginId = decodeURIComponent(match[1]);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return true;
    }

    const subPath = normalizeWsSubPath(match[2] ?? '');
    const slot = this.live.get(pluginId);
    if (!slot || slot.status !== 'running') {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return true;
    }

    const handler = slot.wsPaths.get(subPath);
    if (!handler) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return true;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      slot.wsClients.add(ws);
      ws.on('error', (error) => {
        // A plugin may omit its own error listener. Keep tracking the peer until close.
        this.pushLog(pluginId, 'warn', '反向 WebSocket 连接错误', error);
      });
      ws.once('close', () => {
        slot.wsClients.delete(ws);
      });
      try {
        handler(ws, req);
      } catch (error) {
        this.pushLog(pluginId, 'error', '反向 WebSocket 连接处理器异常', error);
        ws.close(1011, 'Plugin handler error');
      }
    });
    return true;
  }
}
