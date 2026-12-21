import crypto from 'node:crypto';
import {
  DEFAULT_APPROVAL_MODE,
  type ApprovalMode,
  type CreatePersonaInput,
  type CreateRoomInput,
  type Persona,
  type Room,
  type UpdatePersonaInput,
  type UpdateRoomInput,
  type Workspace,
} from '@l2y/shared';
import type { SqliteDb } from '../sqlite.js';
import { mapPersona, mapRoom, mapWorkspace } from './mappers.js';
import {
  isDefaultRoomTitle,
  type PersonaRow,
  type RoomRow,
  type RoomTitleSource,
  type WorkspaceRow,
} from './row-types.js';

export class PersonaRepo {
  constructor(private readonly db: SqliteDb) {}

  list(): Persona[] {
    const rows = this.db
      .prepare('SELECT * FROM personas ORDER BY created_at ASC')
      .all() as PersonaRow[];
    return rows.map(mapPersona);
  }

  getById(id: string): Persona | undefined {
    const row = this.db.prepare('SELECT * FROM personas WHERE id = ?').get(id) as
      | PersonaRow
      | undefined;
    return row ? mapPersona(row) : undefined;
  }

  create(input: CreatePersonaInput): Persona {
    const now = Date.now();
    const id = crypto.randomUUID();
    this.db
      .prepare(`
        INSERT INTO personas (
          id, name, avatar, system_prompt, provider, model, base_url, reasoning_effort, temperature, max_steps,
          enabled_tools_json, enabled_skills_json, enabled_mcp_servers_json, enabled_agents_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        id,
        input.name,
        input.avatar ?? null,
        input.systemPrompt,
        input.provider ?? 'openai-compatible',
        input.model ?? 'gpt-4o-mini',
        input.baseUrl ?? null,
        input.reasoningEffort ?? null,
        input.temperature ?? null,
        input.maxSteps ?? null,
        JSON.stringify(input.enabledTools ?? []),
        input.enabledSkills ? JSON.stringify(input.enabledSkills) : null,
        input.enabledMcpServerIds ? JSON.stringify(input.enabledMcpServerIds) : null,
        input.enabledAgentIds ? JSON.stringify(input.enabledAgentIds) : null,
        now,
        now,
      );
    return this.getById(id)!;
  }

  update(id: string, input: UpdatePersonaInput): Persona | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;

    const updated: Persona = {
      ...existing,
      name: input.name ?? existing.name,
      avatar: input.avatar !== undefined ? input.avatar : existing.avatar,
      systemPrompt: input.systemPrompt ?? existing.systemPrompt,
      provider: input.provider ?? existing.provider,
      model: input.model ?? existing.model,
      baseUrl: input.baseUrl !== undefined ? (input.baseUrl || undefined) : existing.baseUrl,
      reasoningEffort:
        input.reasoningEffort !== undefined
          ? (input.reasoningEffort || undefined)
          : existing.reasoningEffort,
      temperature:
        input.temperature === null
          ? undefined
          : input.temperature !== undefined
            ? input.temperature
            : existing.temperature,
      maxSteps:
        input.maxSteps === null
          ? undefined
          : input.maxSteps !== undefined
            ? input.maxSteps
            : existing.maxSteps,
      enabledTools: input.enabledTools ?? existing.enabledTools,
      enabledSkills:
        input.enabledSkills === null
          ? undefined
          : input.enabledSkills !== undefined
            ? input.enabledSkills
            : existing.enabledSkills,
      enabledMcpServerIds:
        input.enabledMcpServerIds === null
          ? undefined
          : input.enabledMcpServerIds !== undefined
            ? input.enabledMcpServerIds
            : existing.enabledMcpServerIds,
      enabledAgentIds:
        input.enabledAgentIds === null
          ? undefined
          : input.enabledAgentIds !== undefined
            ? input.enabledAgentIds
            : existing.enabledAgentIds,
      updatedAt: Date.now(),
    };

    this.db
      .prepare(`
        UPDATE personas
        SET name = ?, avatar = ?, system_prompt = ?, provider = ?, model = ?, base_url = ?, reasoning_effort = ?,
            temperature = ?, max_steps = ?, enabled_tools_json = ?, enabled_skills_json = ?,
            enabled_mcp_servers_json = ?, enabled_agents_json = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        updated.name,
        updated.avatar ?? null,
        updated.systemPrompt,
        updated.provider,
        updated.model,
        updated.baseUrl ?? null,
        updated.reasoningEffort ?? null,
        updated.temperature ?? null,
        updated.maxSteps ?? null,
        JSON.stringify(updated.enabledTools),
        updated.enabledSkills ? JSON.stringify(updated.enabledSkills) : null,
        updated.enabledMcpServerIds ? JSON.stringify(updated.enabledMcpServerIds) : null,
        updated.enabledAgentIds ? JSON.stringify(updated.enabledAgentIds) : null,
        updated.updatedAt,
        id,
      );

    return updated;
  }

  delete(id: string): boolean {
    const res = this.db.prepare('DELETE FROM personas WHERE id = ?').run(id);
    return res.changes > 0;
  }

  deleteWithReassign(id: string, fallbackPersonaId: string): boolean {
    return this.db.transaction(() => {
      if (id === fallbackPersonaId || !this.getById(fallbackPersonaId)) {
        throw new Error('Cannot reassign rooms without a valid fallback persona.');
      }
      this.db
        .prepare('UPDATE rooms SET default_persona_id = ? WHERE default_persona_id = ?')
        .run(fallbackPersonaId, id);
      const res = this.db.prepare('DELETE FROM personas WHERE id = ?').run(id);
      return res.changes > 0;
    })();
  }
}

export class WorkspaceRepo {
  constructor(private readonly db: SqliteDb) {}

  list(): Workspace[] {
    const rows = this.db
      .prepare('SELECT * FROM workspaces ORDER BY updated_at DESC')
      .all() as WorkspaceRow[];
    return rows.map(mapWorkspace);
  }

  getByPath(workspacePath: string): Workspace | undefined {
    const row = this.db
      .prepare('SELECT * FROM workspaces WHERE path = ?')
      .get(workspacePath) as WorkspaceRow | undefined;
    return row ? mapWorkspace(row) : undefined;
  }

  upsert(workspacePath: string, timestamp = Date.now()): Workspace {
    this.db
      .prepare(`
        INSERT INTO workspaces (path, created_at, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET updated_at = excluded.updated_at
      `)
      .run(workspacePath, timestamp, timestamp);
    return this.getByPath(workspacePath)!;
  }

  countRooms(workspacePath: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS count FROM rooms WHERE workspace_path = ?')
      .get(workspacePath) as { count: number };
    return row.count;
  }

  delete(workspacePath: string): boolean {
    const res = this.db.prepare('DELETE FROM workspaces WHERE path = ?').run(workspacePath);
    return res.changes > 0;
  }
}

export class RoomRepo {
  constructor(private readonly db: SqliteDb) {}

  list(): Room[] {
    const rows = this.db
      .prepare('SELECT * FROM rooms ORDER BY updated_at DESC')
      .all() as RoomRow[];
    return rows.map(mapRoom);
  }

  getById(id: string): Room | undefined {
    const row = this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(id) as RoomRow | undefined;
    return row ? mapRoom(row) : undefined;
  }

  create(
    input: CreateRoomInput,
    fallbackPersonaId: string,
    fallbackApprovalMode: ApprovalMode = DEFAULT_APPROVAL_MODE,
    initialize?: (roomId: string) => void,
  ): Room {
    const now = Date.now();
    const id = crypto.randomUUID();
    const title = input.title ?? 'New session';
    const titleSource: RoomTitleSource = isDefaultRoomTitle(title) ? 'default' : 'manual';
    const defaultPersonaId = input.defaultPersonaId ?? fallbackPersonaId;
    const workspacePath = input.workspacePath ?? '';
    const approvalMode: ApprovalMode =
      input.approvalMode
      ?? (input.autoApprove !== undefined
        ? (input.autoApprove ? 'auto' : 'manual')
        : fallbackApprovalMode);
    const autoApprove = approvalMode === 'auto';
    this.db.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO rooms (
            id, title, title_source, workspace_path, default_persona_id, participants_json, approval_mode, auto_approve, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          title,
          titleSource,
          workspacePath,
          defaultPersonaId,
          JSON.stringify(input.participants ?? ['personal', 'codex', 'agy']),
          approvalMode,
          autoApprove ? 1 : 0,
          now,
          now,
        );
      if (workspacePath) {
        new WorkspaceRepo(this.db).upsert(workspacePath, now);
      }
      initialize?.(id);
    })();
    return this.getById(id)!;
  }

  update(
    id: string,
    input: UpdateRoomInput,
    options?: { titleSource?: RoomTitleSource },
  ): Room | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;

    const approvalMode: ApprovalMode =
      input.approvalMode
      ?? (input.autoApprove !== undefined
        ? (input.autoApprove ? 'auto' : 'manual')
        : existing.approvalMode);
    const updated: Room = {
      ...existing,
      title: input.title ?? existing.title,
      workspacePath: input.workspacePath ?? existing.workspacePath,
      defaultPersonaId: input.defaultPersonaId ?? existing.defaultPersonaId,
      participants: input.participants ?? existing.participants,
      approvalMode,
      autoApprove: approvalMode === 'auto',
      updatedAt: Date.now(),
    };
    const nextTitleSource =
      input.title !== undefined
        ? (options?.titleSource ?? 'manual')
        : undefined;

    this.db.transaction(() => {
      if (nextTitleSource !== undefined) {
        this.db
          .prepare(`
            UPDATE rooms
            SET title = ?, title_source = ?, workspace_path = ?, default_persona_id = ?, participants_json = ?, approval_mode = ?, auto_approve = ?, updated_at = ?
            WHERE id = ?
          `)
          .run(
            updated.title,
            nextTitleSource,
            updated.workspacePath,
            updated.defaultPersonaId,
            JSON.stringify(updated.participants),
            updated.approvalMode,
            updated.autoApprove ? 1 : 0,
            updated.updatedAt,
            id,
          );
      } else {
        this.db
          .prepare(`
            UPDATE rooms
            SET title = ?, workspace_path = ?, default_persona_id = ?, participants_json = ?, approval_mode = ?, auto_approve = ?, updated_at = ?
            WHERE id = ?
          `)
          .run(
            updated.title,
            updated.workspacePath,
            updated.defaultPersonaId,
            JSON.stringify(updated.participants),
            updated.approvalMode,
            updated.autoApprove ? 1 : 0,
            updated.updatedAt,
            id,
          );
      }
      if (updated.workspacePath) {
        new WorkspaceRepo(this.db).upsert(updated.workspacePath, updated.updatedAt);
      }
    })();

    return updated;
  }

  getTitleSource(id: string): RoomTitleSource {
    const row = this.db
      .prepare('SELECT title_source FROM rooms WHERE id = ?')
      .get(id) as { title_source?: string | null } | undefined;
    const raw = row?.title_source;
    if (raw === 'default' || raw === 'first_message' || raw === 'ai' || raw === 'manual') {
      return raw;
    }
    return 'first_message';
  }

  setTitleSource(id: string, source: RoomTitleSource): void {
    this.db.prepare('UPDATE rooms SET title_source = ? WHERE id = ?').run(source, id);
  }

  touch(id: string): void {
    this.db.prepare('UPDATE rooms SET updated_at = ? WHERE id = ?').run(Date.now(), id);
  }

  delete(id: string): boolean {
    const res = this.db.prepare('DELETE FROM rooms WHERE id = ?').run(id);
    return res.changes > 0;
  }
}

export class SettingsRepo {
  constructor(private readonly db: SqliteDb) {}

  get(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  getAll(): Record<string, string> {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as
      Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map(({ key, value }) => [key, value]));
  }

  setMany(entries: Record<string, string | undefined>): void {
    const upsert = this.db.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    const clear = this.db.prepare('DELETE FROM settings WHERE key = ?');
    this.db.transaction(() => {
      const now = Date.now();
      for (const [key, value] of Object.entries(entries)) {
        if (value === undefined) continue;
        if (value === '') clear.run(key);
        else upsert.run(key, value, now);
      }
    })();
  }
}
