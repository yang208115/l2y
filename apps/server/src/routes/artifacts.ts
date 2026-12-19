import fs from 'node:fs';
import path from 'node:path';
import { ImportArtifactToWorkspaceInputSchema } from '@l2y/shared';
import { Hono } from 'hono';
import { isSensitiveFilePath, type ArtifactStore } from '../core/artifacts.js';
import type { ArtifactRepo, RoomRepo } from '../db/repos.js';
import { resolveInWorkspace } from '../tools/fs.js';

const SAFE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

export interface ArtifactRoutesOptions {
  rooms?: RoomRepo;
  allowLocalFilesystem?: boolean;
}

export function createArtifactRoutes(
  repo: ArtifactRepo,
  store: ArtifactStore,
  options: ArtifactRoutesOptions = {},
): Hono {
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

  app.post('/:id/import-to-workspace', async (c) => {
    if (!options.allowLocalFilesystem) {
      return c.json({ error: 'Workspace import is only allowed on local loopback server.' }, 403);
    }
    if (!options.rooms) {
      return c.json({ error: 'Room repository is unavailable.' }, 503);
    }
    const artifact = repo.getById(c.req.param('id'));
    if (!artifact) return c.json({ error: 'Artifact not found' }, 404);
    const room = options.rooms.getById(artifact.roomId);
    if (!room) return c.json({ error: 'Room not found' }, 404);
    if (!room.workspacePath?.trim()) {
      return c.json({ error: '请先为当前会话绑定本地工作区目录' }, 400);
    }

    const parsed = ImportArtifactToWorkspaceInputSchema.parse(await c.req.json().catch(() => null));
    let targetPath: string;
    try {
      targetPath = resolveInWorkspace(room.workspacePath, parsed.relativePath);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Invalid target path' }, 400);
    }

    const normalizedRel = path.relative(path.resolve(room.workspacePath), targetPath).replaceAll('\\', '/');
    if (!normalizedRel || normalizedRel.startsWith('..')) {
      return c.json({ error: '目标路径必须位于工作区目录内' }, 400);
    }
    const segments = normalizedRel.split('/');
    if (segments.some((seg) => seg === '.git')) {
      return c.json({ error: '禁止写入 .git 目录' }, 400);
    }
    if (isSensitiveFilePath(normalizedRel)) {
      return c.json({ error: '禁止覆盖敏感配置文件或凭据文件' }, 400);
    }

    const existing = fs.lstatSync(targetPath, { throwIfNoEntry: false });
    if (existing) {
      if (existing.isDirectory()) {
        return c.json({ error: '目标路径是一个目录，请输入具体文件名' }, 400);
      }
      if (!parsed.overwrite) {
        return c.json(
          { error: `目标文件已存在：${normalizedRel}`, exists: true, relativePath: normalizedRel },
          409,
        );
      }
    }

    const data = store.readBuffer(artifact);
    if (!data) return c.json({ error: 'Artifact file not found' }, 404);

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, data);

    return c.json({
      ok: true,
      artifactId: artifact.id,
      relativePath: normalizedRel,
      absolutePath: targetPath,
      byteSize: data.length,
    });
  });

  return app;
}
