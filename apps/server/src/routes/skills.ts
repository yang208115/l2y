import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CreateSkillInputSchema,
  ImportSkillInputSchema,
  SkillScopeSchema,
  UpdateSkillInputSchema,
} from '@l2y/shared';
import { Hono } from 'hono';
import { resolvePersonalCapabilities } from '../core/personal-capabilities.js';
import type { PluginRepo, SkillRepo } from '../db/repos.js';
import {
  normalizeSkillSlug,
  parseSkillMarkdown,
  scanSkillDirectory,
} from '../skills/loader.js';

export interface SkillRouteOptions {
  dataDir?: string;
  allowLocalFilesystem?: boolean;
  plugins?: PluginRepo;
}

const MAX_IMPORT_FILE_BYTES = 256 * 1024;

export function createSkillRoutes(
  skills: SkillRepo,
  options: SkillRouteOptions = {},
): Hono {
  const app = new Hono();
  const allowLocalFs = options.allowLocalFilesystem ?? true;

  app.get('/', (c) => {
    const rawScope = c.req.query('scope')?.trim();
    const workspacePath = c.req.query('workspacePath')?.trim() || undefined;
    const query = c.req.query('query')?.trim().toLowerCase() || '';
    const includeFs = c.req.query('includeFilesystem') !== '0';

    let scopeFilter: 'global' | 'workspace' | undefined;
    if (rawScope) {
      const parsed = SkillScopeSchema.safeParse(rawScope);
      if (!parsed.success) {
        return c.json({ error: 'Invalid scope' }, 400);
      }
      scopeFilter = parsed.data;
    }

    let list = resolvePersonalCapabilities({
      workspacePath,
      repos: { skills, plugins: options.plugins },
      dataDir: options.dataDir,
      includeFilesystemSkills: includeFs,
    }).allSkills;

    if (scopeFilter) {
      list = list.filter((s) => s.scope === scopeFilter);
    }
    if (query) {
      list = list.filter(
        (s) =>
          s.slug.toLowerCase().includes(query)
          || s.name.toLowerCase().includes(query)
          || s.description.toLowerCase().includes(query)
          || s.tags.some((t) => t.toLowerCase().includes(query)),
      );
    }

    return c.json({ skills: list });
  });

  app.get('/scan', (c) => {
    if (!allowLocalFs) {
      return c.json({ error: 'Local skill scanning is only available on loopback hosts.' }, 403);
    }
    const rawDir = c.req.query('dir')?.trim() || path.join(os.homedir(), '.agents', 'skills');
    const resolvedDir = path.resolve(rawDir);
    if (!fs.existsSync(resolvedDir)) {
      return c.json({ dir: resolvedDir, skills: [] });
    }
    try {
      const scanned = scanSkillDirectory(resolvedDir);
      return c.json({ dir: resolvedDir, skills: scanned });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'Failed to scan directory' }, 400);
    }
  });

  app.post('/', async (c) => {
    const body = await c.req.json();
    const parsed = CreateSkillInputSchema.parse(body);
    try {
      const created = skills.create(parsed);
      return c.json({ skill: created }, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create skill';
      if (msg.includes('already exists')) return c.json({ error: msg }, 409);
      if (msg.includes('requires a bound workspacePath')) return c.json({ error: msg }, 400);
      throw err;
    }
  });

  app.post('/import', async (c) => {
    const body = await c.req.json();
    const parsed = ImportSkillInputSchema.parse(body);

    let markdown = parsed.markdown ?? '';
    let fallbackSlug = parsed.slug;

    if (!markdown && parsed.filePath) {
      if (!allowLocalFs) {
        return c.json({ error: 'Importing from local file path is only available on loopback hosts.' }, 403);
      }
      const candidate = path.resolve(parsed.filePath);
      const targetFile = fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()
        ? path.join(candidate, 'SKILL.md')
        : candidate;
      if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
        return c.json({ error: `SKILL.md not found at: ${targetFile}` }, 404);
      }
      const stat = fs.statSync(targetFile);
      if (stat.size > MAX_IMPORT_FILE_BYTES) {
        return c.json({ error: 'Skill file exceeds 256 KiB limit.' }, 400);
      }
      markdown = fs.readFileSync(targetFile, 'utf8');
      if (!fallbackSlug) {
        const base = path.basename(targetFile).toLowerCase() === 'skill.md'
          ? path.basename(path.dirname(targetFile))
          : path.basename(targetFile, path.extname(targetFile));
        fallbackSlug = normalizeSkillSlug(base);
      }
    }

    const meta = parseSkillMarkdown(markdown, fallbackSlug);
    const slug = parsed.slug ?? meta.slug;

    if (parsed.scope === 'workspace' && !parsed.workspacePath?.trim()) {
      return c.json({ error: 'Workspace skill requires a bound workspacePath.' }, 400);
    }

    const existing = skills.findBySlug(slug, parsed.scope, parsed.workspacePath);
    if (existing) {
      if (!parsed.overwrite) {
        return c.json({ error: `Skill slug "${slug}" already exists in this scope.` }, 409);
      }
      const updated = skills.update(existing.id, {
        name: meta.name,
        description: meta.description,
        content: meta.content,
        tags: meta.tags,
        enabled: parsed.enabled,
      })!;
      return c.json({ skill: updated, updated: true });
    }

    const created = skills.create({
      slug,
      name: meta.name,
      description: meta.description,
      content: meta.content,
      scope: parsed.scope,
      workspacePath: parsed.workspacePath,
      tags: meta.tags,
      enabled: parsed.enabled,
    });
    return c.json({ skill: created, updated: false }, 201);
  });

  app.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json();
    const parsed = UpdateSkillInputSchema.parse(body);
    try {
      const updated = skills.update(id, parsed);
      if (!updated) return c.json({ error: 'Skill not found' }, 404);
      return c.json({ skill: updated });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update skill';
      if (msg.includes('already exists')) return c.json({ error: msg }, 409);
      if (msg.includes('requires a bound workspacePath')) return c.json({ error: msg }, 400);
      throw err;
    }
  });

  app.delete('/:id', (c) => {
    const id = c.req.param('id');
    if (!skills.delete(id)) {
      return c.json({ error: 'Skill not found' }, 404);
    }
    return c.json({ ok: true });
  });

  return app;
}
