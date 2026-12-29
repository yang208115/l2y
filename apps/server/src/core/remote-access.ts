import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import net, { type AddressInfo, type Socket } from 'node:net';
import os from 'node:os';
import type { Duplex } from 'node:stream';
import { getRequestListener } from '@hono/node-server';
import type {
  RemoteAccessConfigSource,
  RemoteAccessInterface,
  RemoteAccessInterfaceKind,
  RemoteAccessStatus,
  UpdateRemoteAccessInput,
} from '@l2y/shared';
import type { SettingsRepo } from '../db/repos.js';
import { isLoopbackHost } from '../siwc/constants.js';
import {
  isAllowedLocalOrTrustedRequest,
  parseSingleTrustedOrigin,
  parseTrustedOrigins,
} from './trusted-origins.js';

export const SETTING_KEY_REMOTE_ACCESS = 'remoteAccess';

interface StoredRemoteAccessConfig {
  enabled: boolean;
  host: string;
  port: number;
  trustedOrigins: string[];
}

interface ResolvedRemoteAccessConfig extends StoredRemoteAccessConfig {
  source: RemoteAccessConfigSource;
}

interface ActiveRemoteListener {
  server: Server;
  sockets: Set<Socket>;
  boundHost: string;
  boundPort: number;
  listeningAddress: string;
  listeningPort: number;
}

export interface RemoteAccessServerOptions {
  settings: SettingsRepo;
  mainHost: string;
  mainPort: number;
  webPort: number;
  available?: boolean;
  fetch: (req: Request) => Response | Promise<Response>;
  onUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => boolean;
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export class RemoteAccessValidationError extends Error {
  constructor(
    public readonly status: 400 | 409,
    message: string,
  ) {
    super(message);
    this.name = 'RemoteAccessValidationError';
  }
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

function isWildcardHost(host: string): boolean {
  const stripped = stripIpv6Brackets(host).toLowerCase();
  return stripped === '0.0.0.0' || stripped === '::';
}

function extractHostnameFromHostHeader(hostHeader: string | undefined): string {
  const first = hostHeader?.split(',')[0]?.trim().toLowerCase() ?? '';
  if (!first) return '';
  if (first.startsWith('[')) {
    const endIdx = first.indexOf(']');
    return endIdx > 0 ? first.slice(1, endIdx) : '';
  }
  const colonIdx = first.lastIndexOf(':');
  if (colonIdx > 0 && first.indexOf(':') === colonIdx) {
    return first.slice(0, colonIdx);
  }
  return first;
}

function isCgnatIpv4(address: string): boolean {
  const parts = address.split('.').map((p) => Number.parseInt(p, 10));
  return parts.length === 4
    && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    && parts[0] === 100
    && parts[1] >= 64
    && parts[1] <= 127;
}

function isRfc1918Ipv4(address: string): boolean {
  const parts = address.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || !parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return false;
  }
  return (
    parts[0] === 10
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168)
  );
}

function classifyInterface(name: string, address: string): RemoteAccessInterfaceKind {
  if (/^(tailscale|ts)/i.test(name) || isCgnatIpv4(address)) return 'tailscale';
  if (isRfc1918Ipv4(address)) return 'lan';
  return 'other';
}

function interfaceSortScore(entry: RemoteAccessInterface): number {
  if (entry.kind === 'tailscale') return 0;
  if (entry.kind === 'lan') {
    return /^(docker|br-|virbr|veth)/i.test(entry.interfaceName) ? 2 : 1;
  }
  return 3;
}

export function discoverPrivateAccessInterfaces(): RemoteAccessInterface[] {
  const ifaces = os.networkInterfaces();
  const candidates: RemoteAccessInterface[] = [];
  for (const [interfaceName, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal || entry.family !== 'IPv4') continue;
      if (entry.address.startsWith('169.254.')) continue;
      candidates.push({
        address: entry.address,
        interfaceName,
        kind: classifyInterface(interfaceName, entry.address),
      });
    }
  }
  candidates.sort((a, b) => interfaceSortScore(a) - interfaceSortScore(b));

  const seen = new Set<string>();
  const unique: RemoteAccessInterface[] = [];
  for (const item of candidates) {
    if (seen.has(item.address)) continue;
    seen.add(item.address);
    unique.push(item);
  }
  return unique;
}

export function buildHttpOrigin(host: string, port: number): string {
  const stripped = stripIpv6Brackets(host);
  const formattedHost = stripped.includes(':') ? `[${stripped}]` : stripped;
  return port === 80 ? `http://${formattedHost}` : `http://${formattedHost}:${port}`;
}

export function validateRemoteBindHost(raw: string): string {
  const stripped = stripIpv6Brackets(raw);
  if (!stripped || stripped.length > 255 || /[\s\u0000-\u001f\u007f/]/.test(stripped)) {
    throw new RemoteAccessValidationError(
      400,
      '监听地址格式无效，请输入 IPv4、IPv6 或主机名（例如 100.64.0.2）。',
    );
  }
  if (net.isIP(stripped) !== 0) return stripped;
  if (/^[a-zA-Z0-9.-]+$/.test(stripped) && !stripped.startsWith('.') && !stripped.endsWith('.')) {
    return stripped;
  }
  throw new RemoteAccessValidationError(
    400,
    '监听地址格式无效，请输入 IPv4、IPv6 或主机名（例如 100.64.0.2）。',
  );
}

export function validateRemotePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RemoteAccessValidationError(400, '监听端口必须是 1 到 65535 之间的整数。');
  }
  return port;
}

export function validateTrustedOriginsInput(entries: string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of entries) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const parsed = parseSingleTrustedOrigin(trimmed);
    if (!parsed) {
      throw new RemoteAccessValidationError(
        400,
        `受信任来源格式无效：${trimmed}（请填写完整的 http:// 或 https:// 来源，不要包含路径、查询参数或账号信息）`,
      );
    }
    if (seen.has(parsed.origin)) continue;
    seen.add(parsed.origin);
    result.push(parsed.origin);
  }
  return result;
}

function assertNoPortConflict(
  host: string,
  port: number,
  mainHost: string,
  mainPort: number,
  webPort: number,
): void {
  const normHost = normalizeHostForCompare(host);
  const normMain = normalizeHostForCompare(mainHost);
  if (
    mainPort > 0
    && port === mainPort
    && (normHost === normMain || isWildcardHost(host) || isWildcardHost(mainHost))
  ) {
    const suggested = mainPort === webPort ? webPort + 1 : webPort;
    throw new RemoteAccessValidationError(
      400,
      `端口 ${port} 与后端主服务（${mainHost}:${mainPort}）冲突，请换用其他端口（例如 ${suggested}）。`,
    );
  }
  if (
    webPort > 0
    && port === webPort
    && (isLoopbackHost(host) || isWildcardHost(host))
  ) {
    const altPort = webPort === 5174 ? 5175 : 5174;
    throw new RemoteAccessValidationError(
      400,
      `端口 ${port} 与本机前端服务（127.0.0.1:${webPort}）冲突，请改为绑定具体的 Tailscale / Headscale 网卡 IP（可继续使用 ${port}），或改用其他端口（例如 ${altPort}）。`,
    );
  }
}

function parseStoredConfig(raw: string | undefined): StoredRemoteAccessConfig | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredRemoteAccessConfig>;
    if (
      typeof parsed.enabled !== 'boolean'
      || typeof parsed.host !== 'string'
      || typeof parsed.port !== 'number'
      || !Array.isArray(parsed.trustedOrigins)
      || !parsed.trustedOrigins.every((item) => typeof item === 'string')
    ) {
      return null;
    }
    return {
      enabled: parsed.enabled,
      host: validateRemoteBindHost(parsed.host),
      port: validateRemotePort(parsed.port),
      trustedOrigins: validateTrustedOriginsInput(parsed.trustedOrigins),
    };
  } catch {
    return null;
  }
}

function serializeUpgradeHeaders(req: IncomingMessage, upstreamHost: string): string {
  const lines: string[] = [`${req.method || 'GET'} ${req.url || '/'} HTTP/1.1`];
  let hasHost = false;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const key = req.rawHeaders[i];
    const value = req.rawHeaders[i + 1] ?? '';
    if (key.toLowerCase() === 'host') {
      lines.push(`Host: ${upstreamHost}`);
      hasHost = true;
    } else {
      lines.push(`${key}: ${value}`);
    }
  }
  if (!hasHost) {
    lines.push(`Host: ${upstreamHost}`);
  }
  lines.push('', '');
  return lines.join('\r\n');
}

/**
 * Live-reconfigurable listener for private-network (Tailscale / Headscale) browser access.
 * Keeps the main l2y server strictly bound to loopback while exposing the full web workbench
 * over the configured interface IP/port with exact host and origin allowlists.
 */
export class RemoteAccessServer {
  private active: ActiveRemoteListener | null = null;
  private lastError: string | undefined;
  private queue: Promise<void> = Promise.resolve();
  private readonly available: boolean;
  private readonly mainRequestListener: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

  constructor(private readonly options: RemoteAccessServerOptions) {
    this.available = options.available ?? true;
    this.mainRequestListener = getRequestListener(options.fetch);
  }

  private log(level: 'info' | 'warn' | 'error', message: string): void {
    if (this.options.onLog) {
      this.options.onLog(level, message);
      return;
    }
    const prefix = '[l2y-remote-access]';
    if (level === 'error') console.error(`${prefix} ${message}`);
    else if (level === 'warn') console.warn(`${prefix} ${message}`);
    else console.log(`${prefix} ${message}`);
  }

  private suggestDefaults(detected: RemoteAccessInterface[]): { host: string; port: number } {
    const tailscale = detected.find((iface) => iface.kind === 'tailscale');
    if (tailscale) {
      return { host: tailscale.address, port: this.options.webPort };
    }
    const fallbackPort = this.options.webPort === 5174 ? 5175 : 5174;
    return { host: '127.0.0.1', port: fallbackPort };
  }

  private resolveConfig(detected = discoverPrivateAccessInterfaces()): ResolvedRemoteAccessConfig {
    const stored = parseStoredConfig(this.options.settings.get(SETTING_KEY_REMOTE_ACCESS));
    if (stored) {
      return { ...stored, source: 'local' };
    }
    const envRaw = process.env.L2Y_TRUSTED_ORIGINS?.trim();
    const suggested = this.suggestDefaults(detected);
    if (envRaw) {
      return {
        enabled: false,
        host: suggested.host,
        port: suggested.port,
        trustedOrigins: parseTrustedOrigins(envRaw).map((entry) => entry.origin),
        source: 'env',
      };
    }
    return {
      enabled: false,
      host: suggested.host,
      port: suggested.port,
      trustedOrigins: [],
      source: 'default',
    };
  }

  private saveConfig(config: StoredRemoteAccessConfig): void {
    this.options.settings.setMany({
      [SETTING_KEY_REMOTE_ACCESS]: JSON.stringify(config),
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

  getEffectiveTrustedOrigins(): Set<string> {
    const detected = discoverPrivateAccessInterfaces();
    const cfg = this.resolveConfig(detected);
    const origins = new Set<string>(cfg.trustedOrigins);

    if (cfg.enabled) {
      const activeHost = this.active?.boundHost ?? cfg.host;
      const activePort = this.active?.listeningPort ?? cfg.port;
      if (!isWildcardHost(activeHost)) {
        if (!isLoopbackHost(activeHost)) {
          origins.add(buildHttpOrigin(activeHost, activePort));
        }
      } else {
        for (const iface of detected) {
          origins.add(buildHttpOrigin(iface.address, activePort));
        }
      }
    }

    return origins;
  }

  private isAllowedIngressHost(req: IncomingMessage, boundHost: string): boolean {
    const hostname = extractHostnameFromHostHeader(req.headers.host);
    if (!hostname) return false;
    if (isLoopbackHost(hostname)) return true;
    if (!isWildcardHost(boundHost) && hostname === stripIpv6Brackets(boundHost).toLowerCase()) {
      return true;
    }
    for (const origin of this.getEffectiveTrustedOrigins()) {
      const parsed = URL.parse(origin);
      if (parsed && parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '') === hostname) {
        return true;
      }
    }
    return false;
  }

  private proxyHttpToWeb(req: IncomingMessage, res: ServerResponse): void {
    const upstreamHost = `127.0.0.1:${this.options.webPort}`;
    const headers = { ...req.headers, host: upstreamHost };
    const proxyReq = httpRequest(
      {
        hostname: '127.0.0.1',
        port: this.options.webPort,
        path: req.url || '/',
        method: req.method || 'GET',
        headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.statusMessage, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );

    proxyReq.on('error', (err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(
        `无法连接本机前端服务（http://${upstreamHost}）：${err.message}\n请确认 l2y 前端正在运行。`,
      );
    });

    req.on('aborted', () => {
      proxyReq.destroy();
    });
    res.on('close', () => {
      if (!res.writableEnded) {
        proxyReq.destroy();
      }
    });

    req.pipe(proxyReq);
  }

  private proxyUpgradeToWeb(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const upstreamHost = `127.0.0.1:${this.options.webPort}`;
    const upstream = net.connect(this.options.webPort, '127.0.0.1');

    const cleanup = () => {
      upstream.destroy();
      socket.destroy();
    };

    upstream.once('connect', () => {
      upstream.write(serializeUpgradeHeaders(req, upstreamHost));
      if (head.length > 0) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });

    upstream.on('error', cleanup);
    socket.on('error', cleanup);
    upstream.once('close', () => socket.destroy());
    socket.once('close', () => upstream.destroy());
  }

  private async bindListener(host: string, port: number): Promise<ActiveRemoteListener> {
    const server = createServer((req, res) => {
      if (!this.isAllowedIngressHost(req, host)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Blocked request: host is not in l2y trusted origins.');
        return;
      }
      let pathname = '/';
      try {
        pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      } catch {
        pathname = '/';
      }
      if (
        pathname === '/api'
        || pathname.startsWith('/api/')
        || pathname === '/s'
        || pathname.startsWith('/s/')
      ) {
        void this.mainRequestListener(req, res);
        return;
      }
      this.proxyHttpToWeb(req, res);
    });

    const sockets = new Set<Socket>();
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => {
        sockets.delete(socket);
      });
    });

    server.on('upgrade', (req, socket, head) => {
      if (this.options.onUpgrade(req, socket, head)) {
        return;
      }
      if (
        !this.isAllowedIngressHost(req, host)
        || !isAllowedLocalOrTrustedRequest(
          String(req.headers.origin ?? ''),
          String(req.headers['sec-fetch-site'] ?? ''),
        )
      ) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      this.proxyUpgradeToWeb(req, socket, head);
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

    server.on('error', (err) => {
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      this.log('error', `listener error on ${host}:${port}: ${message}`);
    });

    return {
      server,
      sockets,
      boundHost: host,
      boundPort: port,
      listeningAddress,
      listeningPort,
    };
  }

  private async closeListener(handle: ActiveRemoteListener | null): Promise<void> {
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

  private buildAccessUrls(
    active: ActiveRemoteListener | null,
    detected: RemoteAccessInterface[],
  ): string[] {
    if (!active) return [];
    const urls = new Set<string>();
    if (!isWildcardHost(active.boundHost)) {
      urls.add(buildHttpOrigin(active.boundHost, active.listeningPort));
    } else {
      for (const iface of detected) {
        urls.add(buildHttpOrigin(iface.address, active.listeningPort));
      }
    }
    return [...urls];
  }

  getStatus(): RemoteAccessStatus {
    const detectedInterfaces = discoverPrivateAccessInterfaces();
    const cfg = this.resolveConfig(detectedInterfaces);
    const active = this.active;
    const effectiveTrustedOrigins = [...this.getEffectiveTrustedOrigins()];
    return {
      enabled: cfg.enabled,
      running: Boolean(active),
      host: cfg.host,
      port: cfg.port,
      trustedOrigins: cfg.trustedOrigins,
      effectiveTrustedOrigins,
      source: cfg.source,
      ...(active
        ? { listeningAddress: active.listeningAddress, listeningPort: active.listeningPort }
        : {}),
      accessUrls: this.buildAccessUrls(active, detectedInterfaces),
      detectedInterfaces,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async startIfEnabled(): Promise<RemoteAccessStatus> {
    return this.enqueue(async () => {
      if (!this.available) return this.getStatus();
      const cfg = this.resolveConfig();
      if (!cfg.enabled) {
        if (this.active) {
          await this.closeListener(this.active);
          this.active = null;
        }
        return this.getStatus();
      }

      try {
        const host = validateRemoteBindHost(cfg.host);
        const port = validateRemotePort(cfg.port);
        assertNoPortConflict(
          host,
          port,
          this.options.mainHost,
          this.options.mainPort,
          this.options.webPort,
        );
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
          `listening on ${buildHttpOrigin(this.active.listeningAddress, this.active.listeningPort)}`,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.lastError = message;
        this.active = null;
        this.log('warn', `failed to start remote access on ${cfg.host}:${cfg.port}: ${message}`);
      }
      return this.getStatus();
    });
  }

  async configure(
    input: UpdateRemoteAccessInput,
    options?: { deferOldClose?: (close: () => Promise<void>) => void },
  ): Promise<RemoteAccessStatus> {
    return this.enqueue(async () => {
      if (!this.available) {
        throw new RemoteAccessValidationError(
          400,
          '仅当主服务监听在回环地址（127.0.0.1）时支持开启远程访问。',
        );
      }

      const current = this.resolveConfig();
      const enabled = input.enabled ?? current.enabled;
      const host = validateRemoteBindHost(input.host ?? current.host);
      const port = validateRemotePort(input.port ?? current.port);
      const trustedOrigins = input.trustedOrigins !== undefined
        ? validateTrustedOriginsInput(input.trustedOrigins)
        : current.trustedOrigins;

      if (!enabled) {
        const oldActive = this.active;
        this.active = null;
        this.saveConfig({ enabled: false, host, port, trustedOrigins });
        this.lastError = undefined;
        if (oldActive) {
          const closeOld = () => this.closeListener(oldActive);
          if (options?.deferOldClose) {
            options.deferOldClose(closeOld);
          } else {
            await closeOld();
          }
          this.log('info', 'remote access stopped');
        }
        return this.getStatus();
      }

      assertNoPortConflict(
        host,
        port,
        this.options.mainHost,
        this.options.mainPort,
        this.options.webPort,
      );

      if (this.active && this.active.boundHost === host && this.active.boundPort === port) {
        this.saveConfig({ enabled: true, host, port, trustedOrigins });
        this.lastError = undefined;
        return this.getStatus();
      }

      const oldActive = this.active;
      const samePort = oldActive !== null && oldActive.boundPort === port;
      const involvesWildcardOverlap = samePort
        && oldActive !== null
        && (isWildcardHost(oldActive.boundHost) || isWildcardHost(host));

      if (involvesWildcardOverlap && oldActive) {
        const prev = { host: oldActive.boundHost, port: oldActive.boundPort };
        this.active = null;
        await this.closeListener(oldActive);
        let nextActive: ActiveRemoteListener | null = null;
        try {
          nextActive = await this.bindListener(host, port);
          this.active = nextActive;
          this.saveConfig({ enabled: true, host, port, trustedOrigins });
          this.lastError = undefined;
          this.log(
            'info',
            `listening on ${buildHttpOrigin(this.active.listeningAddress, this.active.listeningPort)}`,
          );
          return this.getStatus();
        } catch (err) {
          if (nextActive) await this.closeListener(nextActive);
          const message = err instanceof Error ? err.message : String(err);
          try {
            this.active = await this.bindListener(prev.host, prev.port);
            this.log('warn', `rebind failed, restored listener on ${prev.host}:${prev.port}`);
          } catch (rollbackErr) {
            const rollbackMsg =
              rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
            this.lastError = rollbackMsg;
            this.log(
              'error',
              `failed to restore previous listener on ${prev.host}:${prev.port}: ${rollbackMsg}`,
            );
          }
          throw new RemoteAccessValidationError(409, `无法监听远程访问 ${host}:${port}：${message}`);
        }
      }

      let nextActive: ActiveRemoteListener | null = null;
      try {
        nextActive = await this.bindListener(host, port);
      } catch (err) {
        if (nextActive) await this.closeListener(nextActive);
        const message = err instanceof Error ? err.message : String(err);
        throw new RemoteAccessValidationError(409, `无法监听远程访问 ${host}:${port}：${message}`);
      }

      this.active = nextActive;
      this.saveConfig({ enabled: true, host, port, trustedOrigins });
      this.lastError = undefined;
      this.log(
        'info',
        `listening on ${buildHttpOrigin(this.active.listeningAddress, this.active.listeningPort)}`,
      );
      if (oldActive) {
        const closeOld = () => this.closeListener(oldActive);
        if (options?.deferOldClose) {
          options.deferOldClose(closeOld);
        } else {
          await closeOld();
        }
      }
      return this.getStatus();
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
