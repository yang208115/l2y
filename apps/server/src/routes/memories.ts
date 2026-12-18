import {
  ApplyProfileMemoryPatchInputSchema,
  CompileSyncPromptInputSchema,
  CreateMemoryInputSchema,
  ImportProfileMemoryInputSchema,
  MemoryScopeSchema,
  UpdateMemoryInputSchema,
  UpdateProfileMemoryConfigInputSchema,
} from '@l2y/shared';
import { Hono } from 'hono';
import type { ProfileMemoryService } from '../core/profile-memory.js';
import type { MemoryRepo } from '../db/repos.js';

export interface MemoryRouteOptions {
  profileMemory?: ProfileMemoryService;
  allowLocalFilesystem?: boolean;
}

export function createMemoryRoutes(
  memories: MemoryRepo,
  options: MemoryRouteOptions = {},
): Hono {
  const app = new Hono();
  const allowLocalFs = options.allowLocalFilesystem ?? true;
  const profileMemory = options.profileMemory;

  app.get('/profile/status', (c) => {
    if (!profileMemory) {
      return c.json({ error: 'Profile memory service is not enabled' }, 503);
    }
    return c.json({ status: profileMemory.getStatus() });
  });

  app.put('/profile/config', async (c) => {
    if (!profileMemory) {
      return c.json({ error: 'Profile memory service is not enabled' }, 503);
    }
    if (!allowLocalFs) {
      return c.json(
        { error: 'Configuring local profile memory paths is only available on loopback hosts.' },
        403,
      );
    }
    const body: unknown = await c.req.json();
    const parsed = UpdateProfileMemoryConfigInputSchema.parse(body);
    try {
      const status = profileMemory.updateConfig(parsed);
      return c.json({ status });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: msg }, 400);
    }
  });

  app.post('/profile/import', async (c) => {
    if (!profileMemory) {
      return c.json({ error: 'Profile memory service is not enabled' }, 503);
    }
    if (!allowLocalFs) {
      return c.json(
        { error: 'Importing local profile memory bundles is only available on loopback hosts.' },
        403,
      );
    }
    const body: unknown = await c.req.json();
    const parsed = ImportProfileMemoryInputSchema.parse(body);
    try {
      const result = profileMemory.importBundle(parsed);
      return c.json(result);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const statusCode = msg.includes('已存在') ? 409 : 400;
      return c.json({ error: msg }, statusCode);
    }
  });

  app.delete('/profile/inbox/:proposalId', (c) => {
    if (!profileMemory) {
      return c.json({ error: 'Profile memory service is not enabled' }, 503);
    }
    const proposalId = c.req.param('proposalId');
    try {
      const res = profileMemory.deleteProposal(proposalId);
      if (!res.deleted) {
        return c.json({ error: 'Proposal not found' }, 404);
      }
      return c.json({ ok: true, remainingCount: res.remainingCount });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: msg }, 400);
    }
  });

  app.post('/profile/compile-sync-prompt', async (c) => {
    if (!profileMemory) {
      return c.json({ error: 'Profile memory service is not enabled' }, 503);
    }
    let proposalIds: string[] | undefined;
    const rawBody = await c.req.text();
    if (rawBody.trim()) {
      const json: unknown = JSON.parse(rawBody);
      const parsed = CompileSyncPromptInputSchema.parse(json);
      proposalIds = parsed.proposalIds;
    }
    return c.json(profileMemory.compileSyncPrompt(proposalIds));
  });

  app.post('/profile/apply', async (c) => {
    if (!profileMemory) {
      return c.json({ error: 'Profile memory service is not enabled' }, 503);
    }
    const body: unknown = await c.req.json();
    const parsed = ApplyProfileMemoryPatchInputSchema.parse(body);
    try {
      const result = profileMemory.applyPatch(parsed);
      if (!result.ok) {
        const statusCode = result.error?.includes('allowDelete') ? 400 : 422;
        return c.json(result, statusCode);
      }
      return c.json(result);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: msg }, 400);
    }
  });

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
    const body: unknown = await c.req.json();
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
    const body: unknown = await c.req.json();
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
