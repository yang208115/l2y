import { createServer, type Server } from 'node:http';
import net, { type AddressInfo, type Socket } from 'node:net';
import os from 'node:os';
import { getRequestListener } from '@hono/node-server';
import type {
  PluginIngressConfigSource,
  PluginIngressStatus,
  UpdatePluginIngressInput,
} from '@l2y/shared';
import { Hono } from 'hono';
import type { SettingsRepo } from '../db/repos.js';
import { PluginValidationError } from './loader.js';
import type { PluginRuntimeManager } from './runtime-manager.js';

export const SETTING_KEY_PLUGIN_INGRESS = 'pluginIngress';

interface StoredPluginIngressConfig {
  enabled: boolean;
  host: string;
  port: number;
}

interface ResolvedPluginIngressConfig extends StoredPluginIngressConfig {
  source: PluginIngressConfigSource;
}

interface ActiveListener {
  server: Server;
  sockets: Set<Socket>;
  boundHost: string;
  boundPort: number;
  listeningAddress: string;
  listeningPort: number;
}

export interface PluginIngressServerOptions {
  settings: SettingsRepo;
  runtimeManager: PluginRuntimeManager;
  mainHost: string;
  mainPort: number;
  envHost?: string;
  envPort?: number;
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

function stripIpv6Brackets(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function normalizeHostForCompare(host: string): string {
  const stripped = stripIpv6Brackets(host).toLowerCase();
  return stripped === 'localhost' ? '127.0.0.1' : stripped;
}

function interfaceRank(name: string): number {
  if (/^(en|eth|wl|wlan)/i.test(name)) return 0;
  if (/^(docker|br-|virbr|veth|tun|tap|tailscale|oray|lo)/i.test(name)) return 2;
  return 1;
}

export function discoverReachableHosts(bindHost: string): string[] {
  const normalized = stripIpv6Brackets(bindHost);
  if (normalized !== '0.0.0.0' && normalized !== '::') {
    return [normalized];
  }

  const ifaces = os.networkInterfaces();
  const ranked: Array<{ rank: number; address: string }> = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    const rank = interfaceRank(name);
    for (const entry of entries) {
      if (entry.internal || entry.family !== 'IPv4') continue;
      ranked.push({ rank, address: entry.address });
    }
  }
  ranked.sort((a, b) => a.rank - b.rank);

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of ranked) {
    if (seen.has(item.address)) continue;
    seen.add(item.address);
    unique.push(item.address);
  }
  return unique.length > 0 ? unique : ['127.0.0.1'];
}

export function validateBindHost(raw: string): string {
  const stripped = stripIpv6Brackets(raw);
  if (
    !stripped
    || stripped.length > 255
    || /[\s\u0000-\u001f\u007f/]/.test(stripped)
  ) {
    throw new PluginValidationError(
      400,
      '插件外部入口绑定地址格式无效（请输入 IP 或主机名，例如 0.0.0.0 或 192.168.123.197）。',
    );
  }
  if (net.isIP(stripped) !== 0) {
    return stripped;
  }
  if (/^[a-zA-Z0-9.-]+$/.test(stripped) && !stripped.startsWith('.') && !stripped.endsWith('.')) {
    return stripped;
  }
  throw new PluginValidationError(
    400,
    '插件外部入口绑定地址格式无效（请输入 IP 或主机名，例如 0.0.0.0 或 192.168.123.197）。',
  );
}

function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PluginValidationError(400, '插件外部入口端口必须是 1 到 65535 之间的整数。');
  }
  return port;
}

function assertNoMainServerConflict(
  host: string,
  port: number,
  mainHost: string,
  mainPort: number,
): void {
  const normHost = normalizeHostForCompare(host);
  const normMain = normalizeHostForCompare(mainHost);
  if (
    mainPort > 0
    && port === mainPort
    && (normHost === normMain
      || normHost === '0.0.0.0'
      || normHost === '::'
      || normMain === '0.0.0.0'
      || normMain === '::')
  ) {
    const suggested = mainPort === 4322 ? 4323 : 4322;
    throw new PluginValidationError(
      400,
      `端口 ${port} 已被主服务（${mainHost}:${mainPort}）占用，请使用其他端口（例如 ${suggested}）或绑定具体局域网网卡 IP。`,
    );
  }
}

function parseStoredConfig(raw: string | undefined): StoredPluginIngressConfig | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredPluginIngressConfig>;
    if (
      typeof parsed.enabled !== 'boolean'
      || typeof parsed.host !== 'string'
      || typeof parsed.port !== 'number'
    ) {
      return null;
    }
    const host = validateBindHost(parsed.host);
    const port = validatePort(parsed.port);
    return { enabled: parsed.enabled, host, port };
  } catch {
    return null;
  }
}

/**
 * Dedicated, strictly allowlisted HTTP + WebSocket listener for external plugin
 * ingress (e.g. OneBot reverse WS and plugin webhooks). Keeps the main l2y server
 * locked to loopback without exposing admin, room, workbench, or filesystem routes.
 */
export class PluginIngressServer {
  private active: ActiveListener | null = null;
  private lastError: string | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly options: PluginIngressServerOptions) {}

  private log(level: 'info' | 'warn' | 'error', message: string): void {
    if (this.options.onLog) {
      this.options.onLog(level, message);
      return;
    }
    const prefix = '[l2y-plugin-ingress]';
    if (level === 'error') console.error(`${prefix} ${message}`);
    else if (level === 'warn') console.warn(`${prefix} ${message}`);
    else console.log(`${prefix} ${message}`);
  }

  private getDefaultPort(): number {
    return this.options.mainPort === 4322 ? 4323 : 4322;
  }

  private resolveConfig(): ResolvedPluginIngressConfig {
    const defaultPort = this.getDefaultPort();
    const stored = parseStoredConfig(this.options.settings.get(SETTING_KEY_PLUGIN_INGRESS));
    if (stored) {
      return { ...stored, source: 'local' };
    }
    if (this.options.envHost || this.options.envPort !== undefined) {
      return {
        enabled: true,
        host: this.options.envHost || '0.0.0.0',
        port: this.options.envPort ?? defaultPort,
        source: 'env',
      };
    }
    return {
      enabled: false,
      host: '0.0.0.0',
      port: defaultPort,
      source: 'default',
    };
  }

  private saveConfig(config: StoredPluginIngressConfig): void {
    this.options.settings.setMany({
      [SETTING_KEY_PLUGIN_INGRESS]: JSON.stringify(config),
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn, fn);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private buildIngressApp(): Hono {
    const ingressApp = new Hono();
    ingressApp.onError((_err, c) => c.json({ error: 'Internal server error' }, 500));
    ingressApp.notFound((c) => c.json({ error: 'Not found' }, 404));

    const forwardExt = async (c: {
      req: { param: (name: string) => string; raw: Request };
      json: (body: unknown, status: 404) => Response;
    }) => {
      const id = c.req.param('id');
      const response = await this.options.runtimeManager.handleHttpRequest(id, c.req.raw);
      if (!response) {
        return c.json({ error: 'Plugin HTTP extension route is not active.' }, 404);
      }
      return response;
    };

    ingressApp.all('/api/plugins/:id/ext', forwardExt);
    ingressApp.all('/api/plugins/:id/ext/*', forwardExt);
    return ingressApp;
  }

  private async bindListener(host: string, port: number): Promise<ActiveListener> {
    const ingressApp = this.buildIngressApp();
    const requestListener = getRequestListener(ingressApp.fetch);
    const server = createServer((req, res) => {
      void requestListener(req, res);
    });
    const sockets = new Set<Socket>();

    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => {
        sockets.delete(socket);
      });
    });

    server.on('upgrade', (req, socket, head) => {
      if (!this.options.runtimeManager.handleUpgrade(req, socket, head)) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
      }
    });

    await new Promise<void>((resolve, reject) => {
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      server.once('listening', onListening);
      server.once('error', onError);
      server.listen(port, host);
    });

    const address = server.address() as AddressInfo | string | null;
    const listeningAddress = typeof address === 'object' && address ? address.address : host;
    const listeningPort = typeof address === 'object' && address ? address.port : port;

    const handle: ActiveListener = {
      server,
      sockets,
      boundHost: host,
      boundPort: port,
      listeningAddress,
      listeningPort,
    };

    server.on('error', (err) => {
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      this.log('error', `listener error on ${host}:${port}: ${message}`);
    });

    return handle;
  }

  private async closeListener(handle: ActiveListener | null): Promise<void> {
    if (!handle) return;
    const { server, sockets } = handle;
    const closed = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    server.closeAllConnections?.();
    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch {
        // Ignore teardown errors
      }
    }
    sockets.clear();
    await closed;
  }

  getStatus(): PluginIngressStatus {
    const cfg = this.resolveConfig();
    const active = this.active;
    const running = Boolean(active);
    const reachableHosts = running && active
      ? discoverReachableHosts(active.listeningAddress)
      : discoverReachableHosts(cfg.host);
    return {
      enabled: cfg.enabled,
      running,
      host: cfg.host,
      port: cfg.port,
      source: cfg.source,
      ...(active ? { listeningAddress: active.listeningAddress, listeningPort: active.listeningPort } : {}),
      reachableHosts,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async startIfEnabled(): Promise<PluginIngressStatus> {
    return this.enqueue(async () => {
      const cfg = this.resolveConfig();
      if (!cfg.enabled) {
        if (this.active) {
          await this.closeListener(this.active);
          this.active = null;
        }
        return this.getStatus();
      }

      try {
        const host = validateBindHost(cfg.host);
        const port = validatePort(cfg.port);
        assertNoMainServerConflict(host, port, this.options.mainHost, this.options.mainPort);
        if (this.active && this.active.boundHost === host && this.active.boundPort === port) {
          this.lastError = undefined;
          return this.getStatus();
        }
        if (this.active) {
          await this.closeListener(this.active);
          this.active = null;
        }
        this.active = await this.bindListener(host, port);
        this.lastError = undefined;
        this.log(
          'info',
          `listening on http://${this.active.listeningAddress}:${this.active.listeningPort} (plugins only)`,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.lastError = message;
        this.active = null;
        this.log('warn', `failed to start plugin ingress on ${cfg.host}:${cfg.port}: ${message}`);
      }
      return this.getStatus();
    });
  }

  async configure(input: UpdatePluginIngressInput): Promise<PluginIngressStatus> {
    return this.enqueue(async () => {
      const current = this.resolveConfig();
      const enabled = input.enabled ?? current.enabled;
      const host = validateBindHost(input.host ?? current.host);
      const port = validatePort(input.port ?? current.port);

      if (!enabled) {
        if (this.active) {
          await this.closeListener(this.active);
          this.active = null;
          this.log('info', 'plugin ingress stopped');
        }
        this.saveConfig({ enabled: false, host, port });
        this.lastError = undefined;
        return this.getStatus();
      }

      assertNoMainServerConflict(host, port, this.options.mainHost, this.options.mainPort);

      if (this.active && this.active.boundHost === host && this.active.boundPort === port) {
        this.saveConfig({ enabled: true, host, port });
        this.lastError = undefined;
        return this.getStatus();
      }

      const prev = this.active
        ? { host: this.active.boundHost, port: this.active.boundPort }
        : null;
      if (this.active) {
        await this.closeListener(this.active);
        this.active = null;
      }

      let nextActive: ActiveListener | null = null;
      try {
        nextActive = await this.bindListener(host, port);
        this.saveConfig({ enabled: true, host, port });
        this.active = nextActive;
        this.lastError = undefined;
        this.log(
          'info',
          `listening on http://${this.active.listeningAddress}:${this.active.listeningPort} (plugins only)`,
        );
        return this.getStatus();
      } catch (err) {
        if (nextActive) {
          await this.closeListener(nextActive);
        }
        const message = err instanceof Error ? err.message : String(err);
        if (prev) {
          try {
            this.active = await this.bindListener(prev.host, prev.port);
            this.log('warn', `rebind failed, restored listener on ${prev.host}:${prev.port}`);
          } catch (rollbackErr) {
            const rollbackMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
            this.lastError = rollbackMsg;
            this.log('error', `failed to restore previous listener on ${prev.host}:${prev.port}: ${rollbackMsg}`);
          }
        }
        throw new PluginValidationError(409, `无法监听插件外部入口 ${host}:${port}：${message}`);
      }
    });
  }

  async stop(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.active) return;
      await this.closeListener(this.active);
      this.active = null;
    });
  }
}
