import { Hono } from 'hono';
import type { AgyAcpAdapter } from '../adapters/agy-acp.js';
import type { AgyTeamworkMonitor } from '../core/agy-teamwork/index.js';
import type { Repositories } from '../db/repos.js';

export interface TeamworkRoutesOptions {
  repos: Repositories;
  monitor: AgyTeamworkMonitor;
  agyAdapter: Pick<AgyAcpAdapter, 'closeRoomSession'>;
  allowLocalFilesystem: boolean;
}

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : undefined;
}

export function createTeamworkRoutes(options: TeamworkRoutesOptions): Hono {
  const app = new Hono();
  const { repos, monitor, agyAdapter, allowLocalFilesystem } = options;

  app.use('/:id/teamwork*', async (c, next) => {
    if (!allowLocalFilesystem) {
      return c.json({ error: 'Teamwork inspection is restricted to loopback hosts.' }, 403);
    }
    await next();
  });

  app.get('/:id/teamwork', async (c) => {
    const room = repos.rooms.getById(c.req.param('id'));
    if (!room) return c.json({ error: 'Room not found' }, 404);
    return c.json({ teamwork: await monitor.getSnapshot(room.id) });
  });

  app.get('/:id/teamwork/messages/:msgId', async (c) => {
    const room = repos.rooms.getById(c.req.param('id'));
    if (!room) return c.json({ error: 'Room not found' }, 404);
    const message = await monitor.getMessageFull(room.id, c.req.param('msgId'));
    if (!message) return c.json({ error: 'Teamwork message not found' }, 404);
    return c.json({ message });
  });

  app.get('/:id/teamwork/agents/:convId/transcript', async (c) => {
    const room = repos.rooms.getById(c.req.param('id'));
    if (!room) return c.json({ error: 'Room not found' }, 404);
    const afterStep = parseOptionalInt(c.req.query('afterStep'));
    const limit = parseOptionalInt(c.req.query('limit'));
    const fullStepIndex = parseOptionalInt(c.req.query('fullStep'));
    const transcript = await monitor.getAgentTranscript(room.id, c.req.param('convId'), {
      afterStep,
      limit,
      fullStepIndex,
    });
    if (!transcript) return c.json({ error: 'Agent transcript not found' }, 404);
    return c.json({ transcript });
  });

  app.get('/:id/teamwork/files', async (c) => {
    const room = repos.rooms.getById(c.req.param('id'));
    if (!room) return c.json({ error: 'Room not found' }, 404);
    const relPath = c.req.query('path')?.trim() ?? '';
    if (!relPath) return c.json({ error: 'Query parameter "path" is required' }, 400);
    const file = await monitor.getWorkspaceFile(room.id, relPath);
    if (!file) return c.json({ error: 'Teamwork file not found' }, 404);
    return c.json({ file });
  });

  app.post('/:id/teamwork/stop-session', async (c) => {
    const room = repos.rooms.getById(c.req.param('id'));
    if (!room) return c.json({ error: 'Room not found' }, 404);
    await agyAdapter.closeRoomSession(room.id);
    return c.json({ ok: true, teamwork: await monitor.getSnapshot(room.id) });
  });

  return app;
}
