import {
  CreateRoomShareInputSchema,
  UpdateRoomShareInputSchema,
} from '@l2y/shared';
import { Hono } from 'hono';
import type { RoomEventBus } from '../core/events.js';
import { resolveSharePublicBaseUrl, ShareService } from '../core/share-service.js';
import type { Repositories } from '../db/repos.js';

export function createRoomShareRoutes(
  repos: Repositories,
  bus: RoomEventBus,
  service: ShareService,
): Hono {
  const app = new Hono();

  app.get('/:id/shares', (c) => {
    const roomId = c.req.param('id');
    const room = repos.rooms.getById(roomId);
    if (!room) return c.json({ error: 'Room not found' }, 404);
    const { url } = resolveSharePublicBaseUrl(repos.settings);
    return c.json({
      shares: repos.roomShares.listByRoom(roomId),
      sharePublicBaseUrl: url,
    });
  });

  app.post('/:id/shares', async (c) => {
    const roomId = c.req.param('id');
    const room = repos.rooms.getById(roomId);
    if (!room) return c.json({ error: 'Room not found' }, 404);
    const parsed = CreateRoomShareInputSchema.parse(await c.req.json().catch(() => ({})));
    const share = repos.roomShares.create(roomId, parsed, room.title);
    bus.emit(roomId, { type: 'share_updated', roomId });
    return c.json({ share }, 201);
  });

  app.patch('/:id/shares/:shareId', async (c) => {
    const roomId = c.req.param('id');
    const shareId = c.req.param('shareId');
    const existing = repos.roomShares.getById(shareId);
    if (!existing || existing.roomId !== roomId) {
      return c.json({ error: 'Share not found' }, 404);
    }
    const parsed = UpdateRoomShareInputSchema.parse(await c.req.json());
    const share = repos.roomShares.update(shareId, parsed);
    if (!share) return c.json({ error: 'Share not found' }, 404);
    bus.emit(roomId, { type: 'share_updated', roomId });
    return c.json({ share });
  });

  app.delete('/:id/shares/:shareId', (c) => {
    const roomId = c.req.param('id');
    const shareId = c.req.param('shareId');
    const existing = repos.roomShares.getById(shareId);
    if (!existing || existing.roomId !== roomId) {
      return c.json({ error: 'Share not found' }, 404);
    }
    const share = repos.roomShares.revoke(shareId);
    bus.emit(roomId, { type: 'share_updated', roomId });
    return c.json({ share });
  });

  app.delete('/:id/shares/:shareId/guests/:guestId', (c) => {
    const roomId = c.req.param('id');
    const shareId = c.req.param('shareId');
    const guestId = c.req.param('guestId');
    const existing = repos.roomShares.getById(shareId);
    if (!existing || existing.roomId !== roomId) {
      return c.json({ error: 'Share not found' }, 404);
    }
    const guest = repos.roomShares.getGuestById(guestId);
    if (!guest || guest.shareId !== shareId) {
      return c.json({ error: 'Guest not found' }, 404);
    }
    repos.roomShares.removeGuest(guestId);
    bus.emit(roomId, { type: 'share_updated', roomId });
    return c.json({ ok: true });
  });

  app.get('/:id/shares/:shareId/copy-for-ai', (c) => {
    const roomId = c.req.param('id');
    const shareId = c.req.param('shareId');
    const share = repos.roomShares.getById(shareId);
    if (!share || share.roomId !== roomId) {
      return c.json({ error: 'Share not found' }, 404);
    }
    const { baseUrl, isLocalOnly } = service.resolvePublicBaseUrl(c.req.raw);
    return c.json({
      text: service.buildCopyForAiText(baseUrl, share),
      agentUrl: `${baseUrl}/s/${share.token}/agent`,
      guestUrl: `${baseUrl}/s/${share.token}`,
      isLocalOnly,
    });
  });

  return app;
}
