import { Hono } from 'hono';
import type { ArtifactStore } from '../core/artifacts.js';
import type { ArtifactRepo } from '../db/repos.js';

const SAFE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

export function createArtifactRoutes(repo: ArtifactRepo, store: ArtifactStore): Hono {
  const app = new Hono();

  app.get('/:id', (c) => {
    const artifact = repo.getById(c.req.param('id'));
    if (!artifact) return c.json({ error: 'Artifact not found' }, 404);
    return c.json({ artifact });
  });

  app.get('/:id/content', (c) => {
    const artifact = repo.getById(c.req.param('id'));
    if (!artifact) return c.json({ error: 'Artifact not found' }, 404);
    if (!store.isTextArtifact(artifact)) {
      return c.json({ artifact, content: '', isBinary: true });
    }
    const content = store.readContent(artifact);
    return c.json({ artifact, content, isBinary: false });
  });

  app.get('/:id/raw', (c) => {
    const artifact = repo.getById(c.req.param('id'));
    if (!artifact) return c.json({ error: 'Artifact not found' }, 404);
    const data = store.readBuffer(artifact);
    if (!data) return c.json({ error: 'Artifact file not found' }, 404);

    const mime = artifact.mimeType?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
    const disposition = SAFE_INLINE_IMAGE_MIMES.has(mime) ? 'inline' : 'attachment';
    const rawName = (artifact.title || 'file').replace(/[\r\n\0]/g, '').trim() || 'file';
    const asciiName = rawName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
    const encodedName = encodeURIComponent(rawName);

    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        'Content-Type': artifact.mimeType || 'application/octet-stream',
        'Content-Disposition': `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
      },
    });
  });

  return app;
}
