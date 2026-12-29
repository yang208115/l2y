import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { AddWorkspaceInputSchema } from '@l2y/shared';
import type { RoomEventBus } from '../core/events.js';
import type { Repositories } from '../db/repos.js';

/**
 * Resolves a workspace path with optional leading `~` expansion.
 */
export function resolveWorkspacePath(raw: string): string {
  const trimmed = raw.trim();
  const home = os.homedir();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(path.join(home, trimmed.slice(2)));
  }
  return path.resolve(trimmed);
}

/**
 * Creates HTTP routes for managing persisted local workspaces.
 */
export function createWorkspaceRoutes(repos: Repositories, bus?: RoomEventBus): Hono {
  const app = new Hono();

  app.get('/', (c) => {
    return c.json({ workspaces: repos.workspaces.list() });
  });

  app.post('/', async (c) => {
    const body = await c.req.json();
    const parsed = AddWorkspaceInputSchema.parse(body);
    const resolved = resolveWorkspacePath(parsed.path);
    if (!fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
      return c.json({ error: `Workspace directory does not exist: ${resolved}` }, 400);
    }
    const workspace = repos.workspaces.upsert(resolved);
    bus?.emitCatalog({ type: 'workspace_upserted', workspace });
    return c.json({ workspace }, 201);
  });

  app.delete('/', async (c) => {
    let rawPath = c.req.query('path')?.trim() ?? '';
    if (!rawPath) {
      const rawBody = await c.req.text().catch(() => '');
      if (rawBody.trim()) {
        const parsed = JSON.parse(rawBody) as { path?: unknown };
        if (typeof parsed?.path === 'string') {
          rawPath = parsed.path.trim();
        }
      }
    }
    if (!rawPath) {
      return c.json({ error: 'Workspace path is required.' }, 400);
    }

    const resolved = resolveWorkspacePath(rawPath);
    if (repos.workspaces.countRooms(resolved) > 0) {
      return c.json({ error: '请先删除该工作区下的所有会话后再移除工作区。' }, 409);
    }

    const deleted = repos.workspaces.delete(resolved);
    if (!deleted) {
      return c.json({ error: 'Workspace not found' }, 404);
    }
    bus?.emitCatalog({ type: 'workspace_deleted', path: resolved });
    return c.json({ ok: true });
  });

  return app;
}
