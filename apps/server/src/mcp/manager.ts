import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  CreateMcpServerInput,
  McpApprovalMode,
  McpServer,
  McpServerTestResult,
  McpToolInfo,
} from '@l2y/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { PluginRepo } from '../db/repos.js';

const MAX_TOOL_NAME_LEN = 64;
const MAX_STDERR_CHARS = 4096;
const DISCOVERY_TIMEOUT_CAP_MS = 15_000;

export interface ResolvedMcpTool {
  exposedName: string;
  server: McpServer;
  tool: McpToolInfo;
}

export interface McpRuntimeSummary {
  serverId: string;
  slug: string;
  name: string;
  toolCount: number;
  error?: string;
}

interface ActiveConnection {
  key: string;
  serverId: string;
  effectiveCwd?: string;
  client: Client;
  transport: { close(): Promise<void> };
  stderrTail: string;
  tools?: McpToolInfo[];
}

export function assertPluginMcpAuthorized(
  server: McpServer,
  plugins: PluginRepo | undefined,
  workspacePath: string | undefined,
): void {
  if (!server.id.startsWith('plugin:')) return;
  const match = /^plugin:([^:]+):mcp:([^:]+)$/.exec(server.id);
  if (match && workspacePath && plugins) {
    const [, pluginId, mcpId] = match;
    const ids = plugins.getRawActivationGrants(pluginId, workspacePath)?.authorizedMcpIds;
    if (ids?.includes(mcpId) || ids?.includes(server.id)) return;
  }
  throw new Error(`插件 MCP 服务 "${server.slug}" 已停用或取消授权，拒绝调用。`);
}

export function normalizeMcpSlug(raw: string, fallback = 'mcp'): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!cleaned) return fallback;
  return /^[a-z0-9]/.test(cleaned) ? cleaned : `m-${cleaned}`.slice(0, 48);
}

export function buildMcpToolName(
  serverSlug: string,
  toolName: string,
  usedNames?: Set<string>,
): string {
  const safeSlug = serverSlug.replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeTool = toolName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const base = `mcp__${safeSlug}__${safeTool}`;
  let candidate = base;
  if (candidate.length > MAX_TOOL_NAME_LEN) {
    const hash = crypto.createHash('sha256').update(base).digest('hex').slice(0, 6);
    candidate = `${base.slice(0, MAX_TOOL_NAME_LEN - 7)}_${hash}`;
  }
  if (usedNames) {
    if (usedNames.has(candidate)) {
      const hash = crypto
        .createHash('sha256')
        .update(`${serverSlug}:${toolName}:${usedNames.size}`)
        .digest('hex')
        .slice(0, 6);
      candidate = `${candidate.slice(0, MAX_TOOL_NAME_LEN - 7)}_${hash}`;
    }
    usedNames.add(candidate);
  }
  return candidate;
}

export function validateMcpServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('MCP URL cannot be empty.');
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('MCP URL must use http:// or https://.');
  }
  return trimmed;
}

export function normalizeMcpInputSchema(raw?: Record<string, unknown>): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {} };
  }
  const copy: Record<string, unknown> = { ...raw };
  if (!copy.type) {
    copy.type = 'object';
  }
  if (copy.type === 'object' && (!copy.properties || typeof copy.properties !== 'object')) {
    copy.properties = {};
  }
  return copy;
}

export function parseMcpJsonImport(
  rawJson: string,
  approvalMode: McpApprovalMode = 'always',
): { entries: CreateMcpServerInput[]; errors: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('MCP JSON must be an object or contain a "mcpServers" object.');
  }
  const obj = parsed as Record<string, unknown>;
  const serverMap =
    obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers)
      ? (obj.mcpServers as Record<string, unknown>)
      : obj;

  const entries: CreateMcpServerInput[] = [];
  const errors: string[] = [];

  for (const [rawKey, rawCfg] of Object.entries(serverMap)) {
    if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
      errors.push(`Skipped "${rawKey}": configuration is not an object.`);
      continue;
    }
    const cfg = rawCfg as Record<string, unknown>;
    const slug = normalizeMcpSlug(rawKey);
    const name = typeof cfg.name === 'string' && cfg.name.trim() ? cfg.name.trim() : rawKey.trim() || slug;
    const description = typeof cfg.description === 'string' ? cfg.description.trim().slice(0, 400) : '';
    const rawTransport = typeof cfg.transport === 'string'
      ? cfg.transport.toLowerCase()
      : typeof cfg.type === 'string'
        ? cfg.type.toLowerCase()
        : undefined;
    const rawUrl = typeof cfg.url === 'string'
      ? cfg.url.trim()
      : typeof cfg.serverUrl === 'string'
        ? cfg.serverUrl.trim()
        : undefined;
    const rawCommand = typeof cfg.command === 'string' ? cfg.command.trim() : undefined;

    let transport: 'stdio' | 'http' | 'sse';
    if (rawTransport === 'sse') transport = 'sse';
    else if (rawTransport === 'http' || rawTransport === 'streamable-http' || rawTransport === 'streamablehttp') {
      transport = 'http';
    } else if (rawTransport === 'stdio') transport = 'stdio';
    else if (rawUrl) transport = 'http';
    else if (rawCommand) transport = 'stdio';
    else {
      errors.push(`Skipped "${rawKey}": missing command or url.`);
      continue;
    }

    const args = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
    const env =
      cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)
        ? Object.fromEntries(Object.entries(cfg.env).map(([k, v]) => [k, String(v)]))
        : {};
    const headers =
      cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)
        ? Object.fromEntries(Object.entries(cfg.headers).map(([k, v]) => [k, String(v)]))
        : {};
    const cwd = typeof cfg.cwd === 'string' && cfg.cwd.trim() ? cfg.cwd.trim() : undefined;
    const enabled = typeof cfg.disabled === 'boolean' ? !cfg.disabled : cfg.enabled !== false;

    if (transport === 'stdio' && !rawCommand) {
      errors.push(`Skipped "${rawKey}": stdio server requires "command".`);
      continue;
    }
    if ((transport === 'http' || transport === 'sse')) {
      try {
        validateMcpServerUrl(rawUrl ?? '');
      } catch (err) {
        errors.push(`Skipped "${rawKey}": ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
    }

    entries.push({
      slug,
      name: name.slice(0, 80),
      description,
      transport,
      command: rawCommand,
      args,
      env,
      cwd,
      url: rawUrl,
      headers,
      enabled,
      approvalMode,
      timeoutMs: typeof cfg.timeoutMs === 'number' && cfg.timeoutMs >= 1000 ? Math.min(300_000, Math.trunc(cfg.timeoutMs)) : 30_000,
    });
  }

  return { entries, errors };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new Error(`Aborted: ${label}`));
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onAbort = () => {
      cleanup();
      reject(new Error(`Aborted: ${label}`));
    };

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
  });
}

function connectionFingerprint(server: McpServer, effectiveCwd: string): string {
  const payload = JSON.stringify({
    transport: server.transport,
    command: server.command,
    args: server.args,
    env: server.env,
    cwd: effectiveCwd,
    url: server.url,
    headers: server.headers,
  });
  return `${server.id}:${crypto.createHash('sha1').update(payload).digest('hex').slice(0, 12)}`;
}

function formatMcpCallResult(result: {
  content?: Array<Record<string, unknown>>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}): { text: string; isError: boolean } {
  const parts: string[] = [];
  const blocks = Array.isArray(result.content) ? result.content : [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const type = block.type;
    if (type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (type === 'image') {
      parts.push(`[Image: ${String(block.mimeType ?? 'image/*')}]`);
    } else if (type === 'audio') {
      parts.push(`[Audio: ${String(block.mimeType ?? 'audio/*')}]`);
    } else if (type === 'resource' && block.resource && typeof block.resource === 'object') {
      const res = block.resource as Record<string, unknown>;
      if (typeof res.text === 'string') {
        parts.push(`[Resource ${String(res.uri ?? '')}]\n${res.text}`);
      } else {
        parts.push(`[Resource ${String(res.uri ?? '')}]`);
      }
    } else if (type === 'resource_link') {
      parts.push(`[Resource Link: ${String(block.name ?? block.uri ?? '')}]`);
    } else {
      parts.push(JSON.stringify(block));
    }
  }

  if (result.structuredContent && Object.keys(result.structuredContent).length > 0) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  }

  const text = parts.join('\n\n').trim() || (result.isError ? 'MCP tool returned an error.' : '(empty result)');
  return { text, isError: Boolean(result.isError) };
}

export class McpManager {
  private readonly connections = new Map<string, ActiveConnection>();
  private readonly connecting = new Map<string, Promise<ActiveConnection>>();

  shouldRequireApproval(server: McpServer, tool: McpToolInfo): boolean {
    if (server.approvalMode === 'never') return false;
    if (server.approvalMode === 'write_only') {
      return !(tool.readOnlyHint === true && tool.destructiveHint !== true);
    }
    return true;
  }

  private resolveStdioCwd(server: McpServer, workspacePath?: string): string {
    const raw = server.cwd?.trim();
    if (raw) {
      if (path.isAbsolute(raw)) return raw;
      if (workspacePath?.trim()) return path.resolve(workspacePath.trim(), raw);
      return path.resolve(raw);
    }
    if (workspacePath?.trim() && fs.existsSync(workspacePath.trim())) {
      return path.resolve(workspacePath.trim());
    }
    return process.cwd();
  }

  private async openConnection(
    server: McpServer,
    workspacePath: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ActiveConnection> {
    const effectiveCwd = server.transport === 'stdio' ? this.resolveStdioCwd(server, workspacePath) : '';
    const key = connectionFingerprint(server, effectiveCwd);

    const existing = this.connections.get(key);
    if (existing) return existing;

    const inflight = this.connecting.get(key);
    if (inflight) return inflight;

    const connectPromise = (async () => {
      // Evict older connections for the same server ID (e.g. workspace/config changed).
      await this.invalidate(server.id);

      const client = new Client(
        { name: 'l2y-personal-agent', version: '0.1.0' },
        { capabilities: {} },
      );

      let stderrTail = '';
      let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;

      if (server.transport === 'stdio') {
        if (!server.command?.trim()) {
          throw new Error(`MCP server "${server.slug}" has no command configured.`);
        }
        const mergedEnv: Record<string, string> = {
          ...getDefaultEnvironment(),
          ...server.env,
        };
        const stdio = new StdioClientTransport({
          command: server.command.trim(),
          args: server.args,
          env: mergedEnv,
          cwd: effectiveCwd,
          stderr: 'pipe',
        });
        stdio.stderr?.on('data', (chunk: Buffer | string) => {
          stderrTail = (stderrTail + chunk.toString()).slice(-MAX_STDERR_CHARS);
        });
        transport = stdio;
      } else if (server.transport === 'http') {
        const validated = validateMcpServerUrl(server.url ?? '');
        transport = new StreamableHTTPClientTransport(new URL(validated), {
          requestInit: Object.keys(server.headers).length > 0 ? { headers: server.headers } : undefined,
        });
      } else {
        const validated = validateMcpServerUrl(server.url ?? '');
        transport = new SSEClientTransport(new URL(validated), {
          requestInit: Object.keys(server.headers).length > 0 ? { headers: server.headers } : undefined,
        });
      }

      const record: ActiveConnection = {
        key,
        serverId: server.id,
        effectiveCwd: effectiveCwd || undefined,
        client,
        transport,
        stderrTail,
      };

      const drop = () => {
        if (this.connections.get(key) === record) {
          this.connections.delete(key);
        }
      };
      transport.onclose = drop;
      transport.onerror = drop;

      try {
        await withTimeout(client.connect(transport), timeoutMs, `Connect MCP "${server.slug}"`, signal);
        this.connections.set(key, record);
        return record;
      } catch (err) {
        await transport.close().catch(() => {});
        const detail = stderrTail.trim();
        if (detail && err instanceof Error && !err.message.includes(detail)) {
          throw new Error(`${err.message} (stderr: ${detail})`);
        }
        throw err;
      }
    })();

    this.connecting.set(key, connectPromise);
    try {
      return await connectPromise;
    } finally {
      if (this.connecting.get(key) === connectPromise) {
        this.connecting.delete(key);
      }
    }
  }

  private async listToolsForConnection(
    conn: ActiveConnection,
    serverSlug: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<McpToolInfo[]> {
    if (conn.tools) return conn.tools;

    const collected: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await withTimeout(
        conn.client.listTools(cursor ? { cursor } : undefined),
        timeoutMs,
        `List tools from MCP "${serverSlug}"`,
        signal,
      );
      for (const item of res.tools ?? []) {
        collected.push({
          name: item.name,
          description: item.description,
          inputSchema: normalizeMcpInputSchema(item.inputSchema as Record<string, unknown> | undefined),
          readOnlyHint: item.annotations?.readOnlyHint,
          destructiveHint: item.annotations?.destructiveHint,
        });
      }
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
    conn.tools = collected;
    return collected;
  }

  async testServer(
    server: McpServer,
    workspacePath?: string,
    signal?: AbortSignal,
  ): Promise<McpServerTestResult> {
    const started = Date.now();
    try {
      // Force fresh inspection so tests always reflect live server state.
      await this.invalidate(server.id);
      const timeoutMs = Math.min(server.timeoutMs || 30_000, DISCOVERY_TIMEOUT_CAP_MS);
      const conn = await this.openConnection(server, workspacePath, timeoutMs, signal);
      const rawTools = await this.listToolsForConnection(conn, server.slug, timeoutMs, signal);
      const usedNames = new Set<string>();
      const tools = rawTools.map((t) => ({
        ...t,
        exposedName: buildMcpToolName(server.slug, t.name, usedNames),
      }));
      return {
        ok: true,
        serverId: server.id,
        serverSlug: server.slug,
        tools,
        latencyMs: Date.now() - started,
      };
    } catch (err) {
      return {
        ok: false,
        serverId: server.id,
        serverSlug: server.slug,
        tools: [],
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async collectTools(
    servers: readonly McpServer[],
    options: { workspacePath?: string; signal?: AbortSignal } = {},
  ): Promise<{ tools: ResolvedMcpTool[]; summaries: McpRuntimeSummary[] }> {
    const enabled = servers.filter((s) => s.enabled);
    if (enabled.length === 0) {
      return { tools: [], summaries: [] };
    }

    const usedNames = new Set<string>();
    const results = await Promise.all(
      enabled.map(async (server) => {
        const timeoutMs = Math.min(server.timeoutMs || 30_000, DISCOVERY_TIMEOUT_CAP_MS);
        try {
          const conn = await this.openConnection(server, options.workspacePath, timeoutMs, options.signal);
          const rawTools = await this.listToolsForConnection(conn, server.slug, timeoutMs, options.signal);
          return { server, rawTools, error: undefined as string | undefined };
        } catch (err) {
          return {
            server,
            rawTools: [] as McpToolInfo[],
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );

    const tools: ResolvedMcpTool[] = [];
    const summaries: McpRuntimeSummary[] = [];

    for (const { server, rawTools, error } of results) {
      summaries.push({
        serverId: server.id,
        slug: server.slug,
        name: server.name,
        toolCount: rawTools.length,
        ...(error ? { error } : {}),
      });
      for (const tool of rawTools) {
        const exposedName = buildMcpToolName(server.slug, tool.name, usedNames);
        tools.push({
          exposedName,
          server,
          tool: { ...tool, exposedName },
        });
      }
    }

    return { tools, summaries };
  }

  /**
   * Synchronously inspects already-connected MCP servers without initiating any new connections.
   */
  getCachedTools(
    servers: readonly McpServer[],
    workspacePath?: string,
  ): { tools: ResolvedMcpTool[]; summaries: McpRuntimeSummary[] } {
    const enabled = servers.filter((s) => s.enabled);
    if (enabled.length === 0) {
      return { tools: [], summaries: [] };
    }

    const usedNames = new Set<string>();
    const tools: ResolvedMcpTool[] = [];
    const summaries: McpRuntimeSummary[] = [];

    for (const server of enabled) {
      const effectiveCwd = server.transport === 'stdio' ? this.resolveStdioCwd(server, workspacePath) : '';
      const key = connectionFingerprint(server, effectiveCwd);
      let conn = this.connections.get(key);
      if (!conn) {
        for (const candidate of this.connections.values()) {
          if (candidate.serverId === server.id && candidate.tools) {
            conn = candidate;
            break;
          }
        }
      }
      if (!conn?.tools) continue;

      summaries.push({
        serverId: server.id,
        slug: server.slug,
        name: server.name,
        toolCount: conn.tools.length,
      });
      for (const tool of conn.tools) {
        const exposedName = buildMcpToolName(server.slug, tool.name, usedNames);
        tools.push({
          exposedName,
          server,
          tool: { ...tool, exposedName },
        });
      }
    }

    return { tools, summaries };
  }

  async callTool(
    resolved: ResolvedMcpTool,
    args: Record<string, unknown>,
    options: { workspacePath?: string; signal?: AbortSignal; plugins?: PluginRepo } = {},
  ): Promise<{ text: string; isError: boolean }> {
    const timeoutMs = resolved.server.timeoutMs || 30_000;
    // Approval and connection setup can both outlive the workspace grant.
    options.signal?.throwIfAborted();
    assertPluginMcpAuthorized(resolved.server, options.plugins, options.workspacePath);
    const conn = await this.openConnection(resolved.server, options.workspacePath, timeoutMs, options.signal);
    options.signal?.throwIfAborted();
    assertPluginMcpAuthorized(resolved.server, options.plugins, options.workspacePath);
    const raw = await withTimeout(
      conn.client.callTool({
        name: resolved.tool.name,
        arguments: args,
      }),
      timeoutMs,
      `MCP tool "${resolved.exposedName}"`,
      options.signal,
    );
    return formatMcpCallResult(raw as {
      content?: Array<Record<string, unknown>>;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    });
  }

  hasActiveConnection(serverId: string): boolean {
    for (const conn of this.connections.values()) {
      if (conn.serverId === serverId) return true;
    }
    return false;
  }

  async invalidate(serverId: string, workspacePath?: string): Promise<void> {
    const resolvedWs = workspacePath?.trim() ? path.resolve(workspacePath.trim()) : undefined;
    const toClose: ActiveConnection[] = [];
    for (const [key, conn] of this.connections.entries()) {
      if (conn.serverId !== serverId) continue;
      if (resolvedWs && conn.effectiveCwd) {
        const matchesWs =
          conn.effectiveCwd === resolvedWs
          || conn.effectiveCwd.startsWith(resolvedWs + path.sep);
        if (!matchesWs) continue;
      }
      this.connections.delete(key);
      toClose.push(conn);
    }
    await Promise.all(toClose.map((conn) => conn.transport.close().catch(() => {})));
  }

  async closeAll(): Promise<void> {
    const all = Array.from(this.connections.values());
    this.connections.clear();
    await Promise.all(all.map((conn) => conn.transport.close().catch(() => {})));
  }
}
