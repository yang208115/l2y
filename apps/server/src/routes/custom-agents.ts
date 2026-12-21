import { CreateCustomAgentInputSchema, UpdateCustomAgentInputSchema } from '@l2y/shared';
import { Hono } from 'hono';
import { resolvePersonalCapabilities } from '../core/personal-capabilities.js';
import type { CustomAgentRepo, McpServerRepo, PluginRepo, SkillRepo } from '../db/repos.js';

export interface CustomAgentRouteOptions {
  plugins?: PluginRepo;
  skills?: SkillRepo;
  mcpServers?: McpServerRepo;
  dataDir?: string;
}

export function createCustomAgentRoutes(
  customAgents: CustomAgentRepo,
  options: CustomAgentRouteOptions = {},
): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    const workspacePath = c.req.query('workspacePath')?.trim() || undefined;
    if (workspacePath && options.plugins) {
      const capabilities = resolvePersonalCapabilities({
        workspacePath,
        repos: {
          customAgents,
          plugins: options.plugins,
          skills: options.skills,
          mcpServers: options.mcpServers,
        },
        dataDir: options.dataDir,
      });
      return c.json({ agents: capabilities.allCustomAgents });
    }
    return c.json({ agents: customAgents.list() });
  });

  app.post('/', async (c) => {
    const body = await c.req.json();
    const parsed = CreateCustomAgentInputSchema.parse(body);
    const normalized = parsed.provider === 'chatgpt-oauth' ? { ...parsed, baseUrl: undefined } : parsed;
    try {
      const created = customAgents.create(normalized);
      return c.json({ agent: created }, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create custom agent';
      if (msg.includes('already exists')) return c.json({ error: msg }, 409);
      throw err;
    }
  });

  app.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json();
    const parsed = UpdateCustomAgentInputSchema.parse(body);
    const existing = customAgents.getById(id);
    if (!existing) return c.json({ error: 'Custom agent not found' }, 404);

    const effectiveProvider = parsed.provider === null ? undefined : (parsed.provider ?? existing.provider);
    const normalized = effectiveProvider === 'chatgpt-oauth' ? { ...parsed, baseUrl: null } : parsed;

    try {
      const updated = customAgents.update(id, normalized);
      if (!updated) return c.json({ error: 'Custom agent not found' }, 404);
      return c.json({ agent: updated });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update custom agent';
      if (msg.includes('already exists')) return c.json({ error: msg }, 409);
      throw err;
    }
  });

  app.delete('/:id', (c) => {
    const id = c.req.param('id');
    if (!customAgents.delete(id)) {
      return c.json({ error: 'Custom agent not found' }, 404);
    }
    return c.json({ ok: true });
  });

  return app;
}
