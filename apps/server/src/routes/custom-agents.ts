import { CreateCustomAgentInputSchema, UpdateCustomAgentInputSchema } from '@l2y/shared';
import { Hono } from 'hono';
import type { CustomAgentRepo } from '../db/repos.js';

export function createCustomAgentRoutes(customAgents: CustomAgentRepo): Hono {
  const app = new Hono();

  app.get('/', (c) => {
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
