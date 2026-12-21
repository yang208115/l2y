import crypto from 'node:crypto';
import type {
  CreateCustomAgentInput,
  CreateMcpServerInput,
  CustomAgent,
  McpServer,
  UpdateCustomAgentInput,
  UpdateMcpServerInput,
} from '@l2y/shared';
import type { SqliteDb } from '../sqlite.js';
import { mapCustomAgent, mapMcpServer } from './mappers.js';
import {
  isUniqueConstraintError,
  type CustomAgentRow,
  type McpServerRow,
} from './row-types.js';

export class McpServerRepo {
  constructor(private readonly db: SqliteDb) {}

  list(filter: { enabledOnly?: boolean } = {}): McpServer[] {
    const where = filter.enabledOnly ? 'WHERE enabled = 1' : '';
    const rows = this.db
      .prepare(`SELECT * FROM mcp_servers ${where} ORDER BY created_at ASC`)
      .all() as McpServerRow[];
    return rows.map(mapMcpServer);
  }

  getById(id: string): McpServer | undefined {
    const row = this.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as
      | McpServerRow
      | undefined;
    return row ? mapMcpServer(row) : undefined;
  }

  getBySlug(slug: string): McpServer | undefined {
    const row = this.db
      .prepare('SELECT * FROM mcp_servers WHERE slug = ?')
      .get(slug.trim().toLowerCase()) as McpServerRow | undefined;
    return row ? mapMcpServer(row) : undefined;
  }

  create(input: CreateMcpServerInput): McpServer {
    const id = crypto.randomUUID();
    const now = Date.now();
    const slug = input.slug.trim().toLowerCase();
    try {
      this.db
        .prepare(`
          INSERT INTO mcp_servers (
            id, slug, name, description, transport, command, args_json, env_json, cwd, url, headers_json,
            enabled, approval_mode, timeout_ms, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          slug,
          input.name.trim(),
          input.description ?? '',
          input.transport ?? 'stdio',
          input.command?.trim() || null,
          JSON.stringify(input.args ?? []),
          JSON.stringify(input.env ?? {}),
          input.cwd?.trim() || null,
          input.url?.trim() || null,
          JSON.stringify(input.headers ?? {}),
          input.enabled === false ? 0 : 1,
          input.approvalMode ?? 'always',
          input.timeoutMs ?? 30_000,
          now,
          now,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new Error(`MCP server slug "${slug}" already exists.`);
      }
      throw error;
    }
    return this.getById(id)!;
  }

  update(id: string, input: UpdateMcpServerInput): McpServer | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;

    const updated: McpServer = {
      ...existing,
      slug: input.slug !== undefined ? input.slug.trim().toLowerCase() : existing.slug,
      name: input.name !== undefined ? input.name.trim() : existing.name,
      description: input.description !== undefined ? input.description : existing.description,
      transport: input.transport ?? existing.transport,
      command:
        input.command === null
          ? undefined
          : input.command !== undefined
            ? (input.command.trim() || undefined)
            : existing.command,
      args: input.args ?? existing.args,
      env: input.env ?? existing.env,
      cwd:
        input.cwd === null
          ? undefined
          : input.cwd !== undefined
            ? (input.cwd.trim() || undefined)
            : existing.cwd,
      url:
        input.url === null
          ? undefined
          : input.url !== undefined
            ? (input.url.trim() || undefined)
            : existing.url,
      headers: input.headers ?? existing.headers,
      enabled: input.enabled !== undefined ? input.enabled : existing.enabled,
      approvalMode: input.approvalMode ?? existing.approvalMode,
      timeoutMs: input.timeoutMs ?? existing.timeoutMs,
      updatedAt: Date.now(),
    };

    if (updated.transport === 'stdio' && !updated.command?.trim()) {
      throw new Error('stdio transport requires a non-empty command.');
    }
    if ((updated.transport === 'http' || updated.transport === 'sse') && !updated.url?.trim()) {
      throw new Error(`${updated.transport} transport requires a url.`);
    }

    try {
      this.db
        .prepare(`
          UPDATE mcp_servers
          SET slug = ?, name = ?, description = ?, transport = ?, command = ?, args_json = ?, env_json = ?,
              cwd = ?, url = ?, headers_json = ?, enabled = ?, approval_mode = ?, timeout_ms = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          updated.slug,
          updated.name,
          updated.description,
          updated.transport,
          updated.command ?? null,
          JSON.stringify(updated.args),
          JSON.stringify(updated.env),
          updated.cwd ?? null,
          updated.url ?? null,
          JSON.stringify(updated.headers),
          updated.enabled ? 1 : 0,
          updated.approvalMode,
          updated.timeoutMs,
          updated.updatedAt,
          id,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new Error(`MCP server slug "${updated.slug}" already exists.`);
      }
      throw error;
    }
    return updated;
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id).changes > 0;
  }
}

export class CustomAgentRepo {
  constructor(private readonly db: SqliteDb) {}

  list(filter: { enabledOnly?: boolean } = {}): CustomAgent[] {
    const where = filter.enabledOnly ? 'WHERE enabled = 1' : '';
    const rows = this.db
      .prepare(`SELECT * FROM custom_agents ${where} ORDER BY created_at ASC`)
      .all() as CustomAgentRow[];
    return rows.map(mapCustomAgent);
  }

  getById(id: string): CustomAgent | undefined {
    const row = this.db.prepare('SELECT * FROM custom_agents WHERE id = ?').get(id) as
      | CustomAgentRow
      | undefined;
    return row ? mapCustomAgent(row) : undefined;
  }

  getBySlug(slug: string): CustomAgent | undefined {
    const row = this.db
      .prepare('SELECT * FROM custom_agents WHERE slug = ?')
      .get(slug.trim().toLowerCase()) as CustomAgentRow | undefined;
    return row ? mapCustomAgent(row) : undefined;
  }

  create(input: CreateCustomAgentInput): CustomAgent {
    const id = crypto.randomUUID();
    const now = Date.now();
    const slug = input.slug.trim().toLowerCase();
    try {
      this.db
        .prepare(`
          INSERT INTO custom_agents (
            id, slug, name, avatar, description, system_prompt, provider, model, base_url,
            reasoning_effort, temperature, max_steps, enabled_tools_json, enabled_skills_json,
            enabled_mcp_servers_json, enabled, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          slug,
          input.name.trim(),
          input.avatar?.trim() || null,
          input.description ?? '',
          input.systemPrompt ?? '',
          input.provider ?? null,
          input.model?.trim() || null,
          input.baseUrl?.trim() || null,
          input.reasoningEffort ?? null,
          input.temperature ?? null,
          input.maxSteps ?? null,
          JSON.stringify(input.enabledTools ?? []),
          input.enabledSkills ? JSON.stringify(input.enabledSkills) : null,
          input.enabledMcpServerIds ? JSON.stringify(input.enabledMcpServerIds) : null,
          input.enabled === false ? 0 : 1,
          now,
          now,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new Error(`Custom agent slug "${slug}" already exists.`);
      }
      throw error;
    }
    return this.getById(id)!;
  }

  update(id: string, input: UpdateCustomAgentInput): CustomAgent | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;

    const updated: CustomAgent = {
      ...existing,
      slug: input.slug !== undefined ? input.slug.trim().toLowerCase() : existing.slug,
      name: input.name !== undefined ? input.name.trim() : existing.name,
      avatar:
        input.avatar === null
          ? undefined
          : input.avatar !== undefined
            ? (input.avatar.trim() || undefined)
            : existing.avatar,
      description: input.description !== undefined ? input.description : existing.description,
      systemPrompt: input.systemPrompt !== undefined ? input.systemPrompt : existing.systemPrompt,
      provider:
        input.provider === null
          ? undefined
          : input.provider !== undefined
            ? input.provider
            : existing.provider,
      model:
        input.model === null
          ? undefined
          : input.model !== undefined
            ? (input.model.trim() || undefined)
            : existing.model,
      baseUrl:
        input.baseUrl === null
          ? undefined
          : input.baseUrl !== undefined
            ? (input.baseUrl.trim() || undefined)
            : existing.baseUrl,
      reasoningEffort:
        input.reasoningEffort === null || input.reasoningEffort === ''
          ? undefined
          : input.reasoningEffort !== undefined
            ? input.reasoningEffort
            : existing.reasoningEffort,
      temperature:
        input.temperature === null
          ? undefined
          : input.temperature !== undefined
            ? input.temperature
            : existing.temperature,
      maxSteps:
        input.maxSteps === null
          ? undefined
          : input.maxSteps !== undefined
            ? input.maxSteps
            : existing.maxSteps,
      enabledTools: input.enabledTools ?? existing.enabledTools,
      enabledSkills:
        input.enabledSkills === null
          ? undefined
          : input.enabledSkills !== undefined
            ? input.enabledSkills
            : existing.enabledSkills,
      enabledMcpServerIds:
        input.enabledMcpServerIds === null
          ? undefined
          : input.enabledMcpServerIds !== undefined
            ? input.enabledMcpServerIds
            : existing.enabledMcpServerIds,
      enabled: input.enabled !== undefined ? input.enabled : existing.enabled,
      updatedAt: Date.now(),
    };

    try {
      this.db
        .prepare(`
          UPDATE custom_agents
          SET slug = ?, name = ?, avatar = ?, description = ?, system_prompt = ?, provider = ?, model = ?,
              base_url = ?, reasoning_effort = ?, temperature = ?, max_steps = ?, enabled_tools_json = ?,
              enabled_skills_json = ?, enabled_mcp_servers_json = ?, enabled = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          updated.slug,
          updated.name,
          updated.avatar ?? null,
          updated.description,
          updated.systemPrompt,
          updated.provider ?? null,
          updated.model ?? null,
          updated.baseUrl ?? null,
          updated.reasoningEffort ?? null,
          updated.temperature ?? null,
          updated.maxSteps ?? null,
          JSON.stringify(updated.enabledTools),
          updated.enabledSkills ? JSON.stringify(updated.enabledSkills) : null,
          updated.enabledMcpServerIds ? JSON.stringify(updated.enabledMcpServerIds) : null,
          updated.enabled ? 1 : 0,
          updated.updatedAt,
          id,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new Error(`Custom agent slug "${updated.slug}" already exists.`);
      }
      throw error;
    }
    return updated;
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM custom_agents WHERE id = ?').run(id).changes > 0;
  }
}
