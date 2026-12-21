import type { Hono } from 'hono';
import type { WorkbenchRoutesOptions } from './types-and-guards.js';

export function registerWorkbenchTerminalRoutes(
  app: Hono,
  options: WorkbenchRoutesOptions,
): void {
  app.get('/terminals', (c) => {
    const workspacePath = c.req.query('workspacePath');
    return c.json({ sessions: options.terminals.list(workspacePath) });
  });

  app.post('/terminals', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      workspacePath?: unknown;
      cols?: unknown;
      rows?: unknown;
      title?: unknown;
    };
    const session = await options.terminals.create({
      workspacePath: typeof body?.workspacePath === 'string' ? body.workspacePath : undefined,
      cols: typeof body?.cols === 'number' ? body.cols : undefined,
      rows: typeof body?.rows === 'number' ? body.rows : undefined,
      title: typeof body?.title === 'string' ? body.title : undefined,
    });
    return c.json({ session }, 201);
  });

  app.delete('/terminals/:id', (c) => {
    const removed = options.terminals.kill(c.req.param('id'));
    if (!removed) {
      return c.json({ error: '终端会话不存在或已关闭' }, 404);
    }
    return c.json({ ok: true });
  });
}
