import { UpdateProviderSettingsInputSchema } from '@l2y/shared';
import { Hono } from 'hono';
import { providerStatus } from '../core/provider-settings.js';
import type { SettingsRepo } from '../db/repos.js';

export function createSettingsRoutes(settings: SettingsRepo): Hono {
  const app = new Hono();
  app.get('/', (c) => c.json(providerStatus(settings)));
  app.patch('/', async (c) => {
    const input = UpdateProviderSettingsInputSchema.safeParse(await c.req.json());
    if (!input.success) return c.json({ error: 'Invalid provider settings' }, 400);
    const { maxHandoffs, ...rest } = input.data;
    const entries: Record<string, string | undefined> = { ...rest };
    if (maxHandoffs !== undefined) {
      entries.maxHandoffs = String(maxHandoffs);
    }
    settings.setMany(entries);
    return c.json(providerStatus(settings));
  });
  return app;
}
