import { Hono } from 'hono';
import { z } from 'zod';
import type { RoomHub } from '../core/hub.js';

const CodexHookBodySchema = z.object({
  taskId: z.string().min(1),
  eventName: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).default({}),
});

export function createHookRoutes(hub: RoomHub): Hono {
  const app = new Hono();

  app.post('/codex', async (c) => {
    const token = c.req.header('x-l2y-token');
    const parsed = CodexHookBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid hook callback' }, 400);
    const { taskId, eventName, payload } = parsed.data;

    if (!hub.verifyHookToken(taskId, token)) {
      return c.json({ error: 'Unauthorized hook callback' }, 401);
    }

    const decision = await hub.handleCodexHook(taskId, eventName, payload);
    return c.json(decision ?? {});
  });

  return app;
}
