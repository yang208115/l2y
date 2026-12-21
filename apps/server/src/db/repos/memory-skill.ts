import crypto from 'node:crypto';
import path from 'node:path';
import type {
  CreateMemoryInput,
  CreateSkillInput,
  Memory,
  MemoryCategory,
  MemoryScope,
  MemorySource,
  Skill,
  SkillScope,
  UpdateMemoryInput,
  UpdateSkillInput,
} from '@l2y/shared';
import type { SqliteDb } from '../sqlite.js';
import { mapMemory, mapSkill } from './mappers.js';
import {
  escapeLikePattern,
  isUniqueConstraintError,
  normalizeMemoryWorkspacePath,
  type MemoryRow,
  type SkillRow,
} from './row-types.js';

export class MemoryRepo {
  constructor(private readonly db: SqliteDb) {}

  list(filter: {
    scope?: MemoryScope;
    workspacePath?: string;
    query?: string;
    limit?: number;
  } = {}): Memory[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    const trimmedWs = filter.workspacePath?.trim();
    const resolvedWs = trimmedWs ? path.resolve(trimmedWs) : '';

    if (filter.scope === 'global') {
      conditions.push("scope = 'global'");
    } else if (filter.scope === 'workspace') {
      conditions.push("scope = 'workspace'");
      if (filter.workspacePath !== undefined) {
        if (!resolvedWs) return [];
        conditions.push('workspace_path = ?');
        params.push(resolvedWs);
      }
    } else if (resolvedWs) {
      conditions.push("(scope = 'global' OR (scope = 'workspace' AND workspace_path = ?))");
      params.push(resolvedWs);
    }

    const q = filter.query?.trim().toLowerCase();
    if (q) {
      const pattern = `%${escapeLikePattern(q)}%`;
      conditions.push(
        "(LOWER(content) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(memory_key, '')) LIKE ? ESCAPE '\\' OR LOWER(category) LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(1, filter.limit ?? 100), 500);
    const rows = this.db
      .prepare(`SELECT * FROM memories ${whereClause} ORDER BY pinned DESC, updated_at DESC LIMIT ?`)
      .all(...params, limit) as MemoryRow[];
    return rows.map(mapMemory);
  }

  listForContext(workspacePath?: string, limit = 20): Memory[] {
    const clamped = Math.min(Math.max(1, limit), 100);
    const trimmedWs = workspacePath?.trim();
    if (trimmedWs) {
      const resolvedWs = path.resolve(trimmedWs);
      const rows = this.db
        .prepare(
          "SELECT * FROM memories WHERE scope = 'global' OR (scope = 'workspace' AND workspace_path = ?) ORDER BY pinned DESC, updated_at DESC LIMIT ?",
        )
        .all(resolvedWs, clamped) as MemoryRow[];
      return rows.map(mapMemory);
    }
    const rows = this.db
      .prepare("SELECT * FROM memories WHERE scope = 'global' ORDER BY pinned DESC, updated_at DESC LIMIT ?")
      .all(clamped) as MemoryRow[];
    return rows.map(mapMemory);
  }

  getById(id: string): Memory | undefined {
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as
      | MemoryRow
      | undefined;
    return row ? mapMemory(row) : undefined;
  }

  upsert(input: CreateMemoryInput & { source?: MemorySource }): { memory: Memory; updated: boolean } {
    const scope: MemoryScope = input.scope ?? 'global';
    const workspacePath = normalizeMemoryWorkspacePath(scope, input.workspacePath);
    if (scope === 'workspace' && !workspacePath) {
      throw new Error('Workspace memory requires a bound workspacePath.');
    }

    const key = input.key?.trim() || undefined;
    const category: MemoryCategory = input.category ?? 'note';
    const pinned = Boolean(input.pinned);
    const source: MemorySource = input.source ?? 'user';
    const now = Date.now();

    return this.db.transaction(() => {
      if (key) {
        const existing = this.db
          .prepare('SELECT * FROM memories WHERE scope = ? AND workspace_path = ? AND memory_key = ?')
          .get(scope, workspacePath, key) as MemoryRow | undefined;
        if (existing) {
          this.db
            .prepare(
              'UPDATE memories SET category = ?, content = ?, pinned = ?, source = ?, updated_at = ? WHERE id = ?',
            )
            .run(category, input.content, pinned ? 1 : 0, source, now, existing.id);
          return { memory: this.getById(existing.id)!, updated: true };
        }
      }

      const id = crypto.randomUUID();
      this.db
        .prepare(`
          INSERT INTO memories (
            id, scope, workspace_path, category, memory_key, content, pinned, source, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          scope,
          workspacePath,
          category,
          key ?? null,
          input.content,
          pinned ? 1 : 0,
          source,
          now,
          now,
        );
      return { memory: this.getById(id)!, updated: false };
    })();
  }

  update(id: string, input: UpdateMemoryInput): Memory | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;

    const nextScope = input.scope ?? existing.scope;
    const nextWs =
      nextScope === 'global'
        ? ''
        : normalizeMemoryWorkspacePath(nextScope, input.workspacePath ?? existing.workspacePath);
    if (nextScope === 'workspace' && !nextWs) {
      throw new Error('Workspace memory requires a bound workspacePath.');
    }

    const nextKey =
      input.key === null
        ? undefined
        : input.key !== undefined
          ? (input.key.trim() || undefined)
          : existing.key;

    const updated: Memory = {
      ...existing,
      scope: nextScope,
      workspacePath: nextWs,
      category: input.category ?? existing.category,
      key: nextKey,
      content: input.content ?? existing.content,
      pinned: input.pinned ?? existing.pinned,
      updatedAt: Date.now(),
    };

    try {
      this.db
        .prepare(`
          UPDATE memories
          SET scope = ?, workspace_path = ?, category = ?, memory_key = ?, content = ?, pinned = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          updated.scope,
          updated.workspacePath,
          updated.category,
          updated.key ?? null,
          updated.content,
          updated.pinned ? 1 : 0,
          updated.updatedAt,
          id,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new Error('A memory with the same key already exists in this scope.');
      }
      throw error;
    }

    return updated;
  }

  delete(id: string): boolean {
    const res = this.db.prepare('DELETE FROM memories WHERE id = ?').run(id);
    return res.changes > 0;
  }

  deleteByKey(key: string, scope?: MemoryScope, workspacePath?: string): number {
    const trimmedKey = key.trim();
    if (!trimmedKey) return 0;
    const trimmedWs = workspacePath?.trim();
    const resolvedWs = trimmedWs ? path.resolve(trimmedWs) : '';

    if (scope === 'global') {
      return this.db
        .prepare("DELETE FROM memories WHERE scope = 'global' AND memory_key = ?")
        .run(trimmedKey).changes;
    }
    if (scope === 'workspace') {
      if (!resolvedWs) return 0;
      return this.db
        .prepare("DELETE FROM memories WHERE scope = 'workspace' AND workspace_path = ? AND memory_key = ?")
        .run(resolvedWs, trimmedKey).changes;
    }
    if (resolvedWs) {
      return this.db
        .prepare(
          "DELETE FROM memories WHERE memory_key = ? AND (scope = 'global' OR (scope = 'workspace' AND workspace_path = ?))",
        )
        .run(trimmedKey, resolvedWs).changes;
    }
    return this.db
      .prepare("DELETE FROM memories WHERE scope = 'global' AND memory_key = ?")
      .run(trimmedKey).changes;
  }
}

export class SkillRepo {
  constructor(private readonly db: SqliteDb) {}

  list(filter: {
    scope?: SkillScope;
    workspacePath?: string;
    enabledOnly?: boolean;
  } = {}): Skill[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    const trimmedWs = filter.workspacePath?.trim();
    const resolvedWs = trimmedWs ? path.resolve(trimmedWs) : '';

    if (filter.scope === 'global') {
      conditions.push("scope = 'global'");
    } else if (filter.scope === 'workspace') {
      conditions.push("scope = 'workspace'");
      if (filter.workspacePath !== undefined) {
        if (!resolvedWs) return [];
        conditions.push('workspace_path = ?');
        params.push(resolvedWs);
      }
    } else if (resolvedWs) {
      conditions.push("(scope = 'global' OR (scope = 'workspace' AND workspace_path = ?))");
      params.push(resolvedWs);
    }

    if (filter.enabledOnly) {
      conditions.push('enabled = 1');
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM skills ${where} ORDER BY scope DESC, updated_at DESC`)
      .all(...params) as SkillRow[];
    return rows.map(mapSkill);
  }

  getById(id: string): Skill | undefined {
    const row = this.db.prepare('SELECT * FROM skills WHERE id = ?').get(id) as SkillRow | undefined;
    return row ? mapSkill(row) : undefined;
  }

  findBySlug(slug: string, scope: SkillScope, workspacePath?: string): Skill | undefined {
    const ws = scope === 'global' ? '' : (workspacePath?.trim() ? path.resolve(workspacePath.trim()) : '');
    const row = this.db
      .prepare('SELECT * FROM skills WHERE scope = ? AND workspace_path = ? AND slug = ?')
      .get(scope, ws, slug.trim().toLowerCase()) as SkillRow | undefined;
    return row ? mapSkill(row) : undefined;
  }

  create(input: CreateSkillInput): Skill {
    const scope: SkillScope = input.scope ?? 'global';
    const ws = scope === 'global' ? '' : (input.workspacePath?.trim() ? path.resolve(input.workspacePath.trim()) : '');
    if (scope === 'workspace' && !ws) {
      throw new Error('Workspace skill requires a bound workspacePath.');
    }
    const id = crypto.randomUUID();
    const now = Date.now();
    const slug = input.slug.trim().toLowerCase();
    try {
      this.db
        .prepare(`
          INSERT INTO skills (
            id, slug, name, description, content, scope, workspace_path, tags_json, enabled, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          slug,
          input.name.trim(),
          input.description ?? '',
          input.content,
          scope,
          ws,
          JSON.stringify(input.tags ?? []),
          input.enabled === false ? 0 : 1,
          now,
          now,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new Error(`Skill slug "${slug}" already exists in this scope.`);
      }
      throw error;
    }
    return this.getById(id)!;
  }

  update(id: string, input: UpdateSkillInput): Skill | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;

    const nextScope: SkillScope = input.scope ?? existing.scope;
    const nextWs =
      nextScope === 'global'
        ? ''
        : (input.workspacePath !== undefined
            ? (input.workspacePath.trim() ? path.resolve(input.workspacePath.trim()) : '')
            : existing.workspacePath);
    if (nextScope === 'workspace' && !nextWs) {
      throw new Error('Workspace skill requires a bound workspacePath.');
    }

    const updated: Skill = {
      ...existing,
      slug: input.slug !== undefined ? input.slug.trim().toLowerCase() : existing.slug,
      name: input.name !== undefined ? input.name.trim() : existing.name,
      description: input.description !== undefined ? input.description : existing.description,
      content: input.content !== undefined ? input.content : existing.content,
      scope: nextScope,
      workspacePath: nextWs,
      tags: input.tags !== undefined ? input.tags : existing.tags,
      enabled: input.enabled !== undefined ? input.enabled : existing.enabled,
      updatedAt: Date.now(),
    };

    try {
      this.db
        .prepare(`
          UPDATE skills
          SET slug = ?, name = ?, description = ?, content = ?, scope = ?, workspace_path = ?, tags_json = ?, enabled = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          updated.slug,
          updated.name,
          updated.description,
          updated.content,
          updated.scope,
          updated.workspacePath,
          JSON.stringify(updated.tags),
          updated.enabled ? 1 : 0,
          updated.updatedAt,
          id,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new Error(`Skill slug "${updated.slug}" already exists in this scope.`);
      }
      throw error;
    }
    return updated;
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM skills WHERE id = ?').run(id).changes > 0;
  }
}
