import {
  CreateMemoryInputSchema,
  MemoryScopeSchema,
  UpdateMemoryInputSchema,
} from '@l2y/shared';
import { Hono } from 'hono';
import type { MemoryRepo } from '../db/repos.js';

export function createMemoryRoutes(memories: MemoryRepo): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    const rawScope = c.req.query('scope')?.trim();
    let scope: 'global' | 'workspace' | undefined;
    if (rawScope) {
      const parsedScope = MemoryScopeSchema.safeParse(rawScope);
      if (!parsedScope.success) {
        return c.json({ error: 'Invalid memory scope' }, 400);
      }
      scope = parsedScope.data;
    }
    const workspacePath = c.req.query('workspacePath');
    const query = c.req.query('query')?.trim() || undefined;
    const rawLimit = Number(c.req.query('limit'));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 200;
    return c.json({
      memories: memories.list({ scope, workspacePath, query, limit }),
    });
  });

  app.post('/', async (c) => {
    const body = await c.req.json();
    const parsed = CreateMemoryInputSchema.parse(body);
    try {
      const result = memories.upsert({ ...parsed, source: 'user' });
      return c.json(result, result.updated ? 200 : 201);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: msg }, 400);
    }
  });

  app.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json();
    const parsed = UpdateMemoryInputSchema.parse(body);
    try {
      const updated = memories.update(id, parsed);
      if (!updated) return c.json({ error: 'Memory not found' }, 404);
      return c.json({ memory: updated });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.includes('same key') ? 409 : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.delete('/:id', (c) => {
    const deleted = memories.delete(c.req.param('id'));
    if (!deleted) return c.json({ error: 'Memory not found' }, 404);
    return c.json({ ok: true });
  });

  return app;
}
