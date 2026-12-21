import {
  CreateMcpServerInputSchema,
  ImportMcpJsonInputSchema,
  UpdateMcpServerInputSchema,
  type McpServer,
} from '@l2y/shared';
import { Hono } from 'hono';
import { resolvePersonalCapabilities } from '../core/personal-capabilities.js';
import type { McpServerRepo, PluginRepo, SkillRepo } from '../db/repos.js';
import { type McpManager, parseMcpJsonImport } from '../mcp/manager.js';

export interface McpRouteOptions {
  plugins?: PluginRepo;
  skills?: SkillRepo;
  dataDir?: string;
}

export function createMcpRoutes(
  mcpServers: McpServerRepo,
  mcpManager: McpManager,
  options: McpRouteOptions = {},
): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    const workspacePath = c.req.query('workspacePath')?.trim() || undefined;
    if (workspacePath && options.plugins) {
      const capabilities = resolvePersonalCapabilities({
        workspacePath,
        repos: {
          mcpServers,
          plugins: options.plugins,
          skills: options.skills,
        },
        dataDir: options.dataDir,
      });
      return c.json({ servers: capabilities.allMcpServers });
    }
    return c.json({ servers: mcpServers.list() });
  });

  app.post('/', async (c) => {
    const body = await c.req.json();
    const parsed = CreateMcpServerInputSchema.parse(body);
    try {
      const created = mcpServers.create(parsed);
      return c.json({ server: created }, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create MCP server';
      if (msg.includes('already exists')) return c.json({ error: msg }, 409);
      throw err;
    }
  });

  app.post('/import-json', async (c) => {
    const body = await c.req.json();
    const parsed = ImportMcpJsonInputSchema.parse(body);
    let entries;
    let errors: string[];
    try {
      const result = parseMcpJsonImport(parsed.json, parsed.approvalMode);
      entries = result.entries;
      errors = result.errors;
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid MCP JSON' }, 400);
    }

    const imported: McpServer[] = [];
    for (const entry of entries) {
      const existing = mcpServers.getBySlug(entry.slug);
      if (existing) {
        if (!parsed.overwrite) {
          errors.push(`Skipped "${entry.slug}": slug already exists.`);
          continue;
        }
        const updated = mcpServers.update(existing.id, {
          name: entry.name,
          description: entry.description,
          transport: entry.transport,
          command: entry.command ?? null,
          args: entry.args,
          env: entry.env,
          cwd: entry.cwd ?? null,
          url: entry.url ?? null,
          headers: entry.headers,
          enabled: entry.enabled,
          approvalMode: entry.approvalMode,
          timeoutMs: entry.timeoutMs,
        });
        if (updated) {
          await mcpManager.invalidate(updated.id);
          imported.push(updated);
        }
      } else {
        const created = mcpServers.create(entry);
        imported.push(created);
      }
    }

    return c.json({ imported, errors });
  });

  app.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json();
    const parsed = UpdateMcpServerInputSchema.parse(body);
    try {
      const updated = mcpServers.update(id, parsed);
      if (!updated) return c.json({ error: 'MCP server not found' }, 404);
      await mcpManager.invalidate(id);
      return c.json({ server: updated });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update MCP server';
      if (msg.includes('already exists')) return c.json({ error: msg }, 409);
      if (msg.includes('requires a')) return c.json({ error: msg }, 400);
      throw err;
    }
  });

  app.delete('/:id', async (c) => {
    const id = c.req.param('id');
    const deleted = mcpServers.delete(id);
    if (!deleted) return c.json({ error: 'MCP server not found' }, 404);
    await mcpManager.invalidate(id);
    return c.json({ ok: true });
  });

  app.post('/:id/test', async (c) => {
    const id = c.req.param('id');
    const server = mcpServers.getById(id);
    if (!server) return c.json({ error: 'MCP server not found' }, 404);
    const workspacePath = c.req.query('workspacePath')?.trim() || undefined;
    const result = await mcpManager.testServer(server, workspacePath);
    return c.json(result);
  });

  return app;
}
