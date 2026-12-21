import { Hono } from 'hono';
import { CreatePersonaInputSchema, UpdatePersonaInputSchema } from '@l2y/shared';
import type { PersonaRepo, SettingsRepo } from '../db/repos.js';

export function createPersonaRoutes(personas: PersonaRepo, settings: SettingsRepo): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    return c.json({ personas: personas.list(), defaultPersonaId: settings.get('defaultPersonaId') ?? 'default-personal' });
  });

  app.post('/:id/default', (c) => {
    const id = c.req.param('id');
    if (!personas.getById(id)) return c.json({ error: 'Persona not found' }, 404);
    settings.setMany({ defaultPersonaId: id });
    return c.json({ defaultPersonaId: id });
  });

  app.post('/', async (c) => {
    const body = await c.req.json();
    const parsed = CreatePersonaInputSchema.parse(body);
    const normalized = parsed.provider === 'chatgpt-oauth' ? { ...parsed, baseUrl: undefined } : parsed;
    const created = personas.create(normalized);
    return c.json({ persona: created }, 201);
  });

  app.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json();
    const parsed = UpdatePersonaInputSchema.parse(body);
    const existing = personas.getById(id);
    if (!existing) {
      return c.json({ error: 'Persona not found' }, 404);
    }
    const effectiveProvider = parsed.provider ?? existing.provider;
    const normalized = effectiveProvider === 'chatgpt-oauth' ? { ...parsed, baseUrl: '' } : parsed;
    const updated = personas.update(id, normalized);
    if (!updated) {
      return c.json({ error: 'Persona not found' }, 404);
    }
    return c.json({ persona: updated });
  });

  app.delete('/:id', (c) => {
    const id = c.req.param('id');
    const configured = settings.get('defaultPersonaId');
    const fallbackPersonaId = configured && personas.getById(configured) ? configured : 'default-personal';
    if (id === 'default-personal' || id === fallbackPersonaId) {
      return c.json({ error: 'Cannot delete a default persona' }, 400);
    }
    const deleted = personas.deleteWithReassign(id, fallbackPersonaId);
    if (!deleted) {
      return c.json({ error: 'Persona not found' }, 404);
    }
    return c.json({ ok: true, fallbackPersonaId });
  });

  return app;
}
