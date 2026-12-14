import crypto from 'node:crypto';
import path from 'node:path';
import {
  type AcpMessageRecord,
  type AgentHandoff,
  type AgentKind,
  type ApprovalRequest,
  type ApprovalStatus,
  type Artifact,
  type ChatMessage,
  type CreateCustomAgentInput,
  type CreateMcpServerInput,
  type CreateMemoryInput,
  type CreatePersonaInput,
  type CreateRoomInput,
  type CreateSkillInput,
  type CustomAgent,
  type McpApprovalMode,
  type McpServer,
  type McpTransport,
  type Memory,
  type MemoryCategory,
  type MemoryScope,
  type MemorySource,
  type Persona,
  type ProviderKind,
  type ReasoningEffort,
  ReasoningEffortSchema,
  type Room,
  type Skill,
  type SkillScope,
  type Task,
  type TaskStatus,
  type UpdateCustomAgentInput,
  type UpdateMcpServerInput,
  type UpdateMemoryInput,
  type UpdatePersonaInput,
  type UpdateRoomInput,
  type UpdateSkillInput,
  type Workspace,
} from '@l2y/shared';
import type { SqliteDb } from './sqlite.js';

interface PersonaRow {
  id: string;
  name: string;
  avatar: string | null;
  system_prompt: string;
  provider: string;
  model: string;
  base_url: string | null;
  reasoning_effort: string | null;
  temperature: number | null;
  max_steps: number | null;
  enabled_tools_json: string;
  enabled_skills_json: string | null;
  enabled_mcp_servers_json: string | null;
  enabled_agents_json: string | null;
  created_at: number;
  updated_at: number;
}

interface SkillRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  content: string;
  scope: string;
  workspace_path: string;
  tags_json: string;
  enabled: number;
  created_at: number;
  updated_at: number;
}

interface McpServerRow {
  id: string;
  slug: string;
  name: string;
  description: string;
  transport: string;
  command: string | null;
  args_json: string;
  env_json: string;
  cwd: string | null;
  url: string | null;
  headers_json: string;
  enabled: number;
  approval_mode: string;
  timeout_ms: number;
  created_at: number;
  updated_at: number;
}

interface CustomAgentRow {
  id: string;
  slug: string;
  name: string;
  avatar: string | null;
  description: string;
  system_prompt: string;
  provider: string | null;
  model: string | null;
  base_url: string | null;
  reasoning_effort: string | null;
  temperature: number | null;
  max_steps: number | null;
  enabled_tools_json: string;
  enabled_skills_json: string | null;
  enabled_mcp_servers_json: string | null;
  enabled: number;
  created_at: number;
  updated_at: number;
}

interface MemoryRow {
  id: string;
  scope: string;
  workspace_path: string;
  category: string;
  memory_key: string | null;
  content: string;
  pinned: number;
  source: string;
  created_at: number;
  updated_at: number;
}

interface RoomRow {
  id: string;
  title: string;
  workspace_path: string;
  default_persona_id: string;
  participants_json: string;
  auto_approve: number;
  created_at: number;
  updated_at: number;
}

interface WorkspaceRow {
  path: string;
  created_at: number;
  updated_at: number;
}

interface MessageRow {
  id: string;
  room_id: string;
  sender_type: string;
  sender_name: string;
  target_agent: string | null;
  content: string;
  reasoning: string | null;
  reasoning_duration_ms: number | null;
  tool_calls_json: string | null;
  segments_json: string | null;
  questions_json: string | null;
  task_id: string | null;
  artifact_ids_json: string;
  created_at: number;
}

interface AcpMessageRow {
  id: number;
  room_id: string | null;
  task_id: string | null;
  external_session_id: string | null;
  direction: string;
  method: string | null;
  session_update: string | null;
  payload_json: string;
  created_at: number;
}

interface TaskRow {
  id: string;
  room_id: string;
  agent: string;
  custom_agent_id: string | null;
  workspace_path: string;
  prompt: string;
  input_artifact_ids_json: string;
  external_session_id: string | null;
  handoff_json: string | null;
  status: string;
  round: number;
  summary: string | null;
  error: string | null;
  output_artifact_ids_json: string;
  started_at: number;
  finished_at: number | null;
}

interface ArtifactRow {
  id: string;
  room_id: string;
  task_id: string;
  producer: string;
  type: string;
  mime_type: string | null;
  title: string;
  summary: string;
  file_path: string;
  byte_size: number;
  created_at: number;
}

interface ApprovalRow {
  id: string;
  room_id: string;
  task_id: string;
  agent: string;
  tool_name: string;
  description: string;
  payload_json: string;
  status: string;
  created_at: number;
  resolved_at: number | null;
}

function parseOptionalStringArray(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : undefined;
  } catch {
    return undefined;
  }
}

function mapPersona(row: PersonaRow): Persona {
  const parsedEffort = row.reasoning_effort
    ? ReasoningEffortSchema.safeParse(row.reasoning_effort)
    : undefined;
  return {
    id: row.id,
    name: row.name,
    avatar: row.avatar ?? undefined,
    systemPrompt: row.system_prompt,
    provider: row.provider as ProviderKind,
    model: row.model,
    baseUrl: row.base_url ?? undefined,
    reasoningEffort: parsedEffort?.success ? parsedEffort.data : undefined,
    temperature: row.temperature ?? undefined,
    maxSteps: row.max_steps ?? undefined,
    enabledTools: JSON.parse(row.enabled_tools_json) as string[],
    enabledSkills: parseOptionalStringArray(row.enabled_skills_json),
    enabledMcpServerIds: parseOptionalStringArray(row.enabled_mcp_servers_json),
    enabledAgentIds: parseOptionalStringArray(row.enabled_agents_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSkill(row: SkillRow): Skill {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(row.tags_json) as unknown;
    if (Array.isArray(parsed)) {
      tags = parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    tags = [];
  }
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    content: row.content,
    scope: row.scope as SkillScope,
    workspacePath: row.workspace_path,
    tags,
    enabled: Boolean(row.enabled),
    source: 'db',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMcpServer(row: McpServerRow): McpServer {
  let args: string[] = [];
  let env: Record<string, string> = {};
  let headers: Record<string, string> = {};
  try {
    const parsed = JSON.parse(row.args_json) as unknown;
    if (Array.isArray(parsed)) args = parsed.map(String);
  } catch {
    args = [];
  }
  try {
    const parsed = JSON.parse(row.env_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      env = Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
    }
  } catch {
    env = {};
  }
  try {
    const parsed = JSON.parse(row.headers_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      headers = Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
    }
  } catch {
    headers = {};
  }
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    transport: row.transport as McpTransport,
    command: row.command ?? undefined,
    args,
    env,
    cwd: row.cwd ?? undefined,
    url: row.url ?? undefined,
    headers,
    enabled: Boolean(row.enabled),
    approvalMode: row.approval_mode as McpApprovalMode,
    timeoutMs: row.timeout_ms,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapCustomAgent(row: CustomAgentRow): CustomAgent {
  const parsedEffort = row.reasoning_effort
    ? ReasoningEffortSchema.safeParse(row.reasoning_effort)
    : undefined;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    avatar: row.avatar ?? undefined,
    description: row.description,
    systemPrompt: row.system_prompt,
    provider: (row.provider ?? undefined) as ProviderKind | undefined,
    model: row.model ?? undefined,
    baseUrl: row.base_url ?? undefined,
    reasoningEffort: parsedEffort?.success ? parsedEffort.data : undefined,
    temperature: row.temperature ?? undefined,
    maxSteps: row.max_steps ?? undefined,
    enabledTools: parseOptionalStringArray(row.enabled_tools_json) ?? [],
    enabledSkills: parseOptionalStringArray(row.enabled_skills_json),
    enabledMcpServerIds: parseOptionalStringArray(row.enabled_mcp_servers_json),
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMemory(row: MemoryRow): Memory {
  return {
    id: row.id,
    scope: row.scope as MemoryScope,
    workspacePath: row.workspace_path,
    category: row.category as MemoryCategory,
    key: row.memory_key ?? undefined,
    content: row.content,
    pinned: Boolean(row.pinned),
    source: row.source as MemorySource,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRoom(row: RoomRow): Room {
  return {
    id: row.id,
    title: row.title,
    workspacePath: row.workspace_path,
    defaultPersonaId: row.default_persona_id,
    participants: JSON.parse(row.participants_json) as AgentKind[],
    autoApprove: Boolean(row.auto_approve),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapWorkspace(row: WorkspaceRow): Workspace {
  return {
    path: row.path,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMessage(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    roomId: row.room_id,
    senderType: row.sender_type as ChatMessage['senderType'],
    senderName: row.sender_name,
    targetAgent: (row.target_agent ?? undefined) as AgentKind | undefined,
    content: row.content,
    reasoning: row.reasoning ?? undefined,
    reasoningDurationMs: row.reasoning_duration_ms ?? undefined,
    toolCalls: row.tool_calls_json ? JSON.parse(row.tool_calls_json) : undefined,
    segments: row.segments_json ? JSON.parse(row.segments_json) : undefined,
    questions: row.questions_json ? JSON.parse(row.questions_json) : undefined,
    taskId: row.task_id ?? undefined,
    artifactIds: JSON.parse(row.artifact_ids_json) as string[],
    createdAt: row.created_at,
  };
}

function mapAcpMessage(row: AcpMessageRow): AcpMessageRecord {
  return {
    id: row.id,
    roomId: row.room_id ?? undefined,
    taskId: row.task_id ?? undefined,
    externalSessionId: row.external_session_id ?? undefined,
    direction: row.direction as 'in' | 'out',
    method: row.method ?? undefined,
    sessionUpdate: row.session_update ?? undefined,
    payload: JSON.parse(row.payload_json) as unknown,
    createdAt: row.created_at,
  };
}

function mapTask(row: TaskRow): Task {
  return {
    id: row.id,
    roomId: row.room_id,
    agent: row.agent as AgentKind,
    customAgentId: row.custom_agent_id ?? undefined,
    workspacePath: row.workspace_path,
    prompt: row.prompt,
    inputArtifactIds: JSON.parse(row.input_artifact_ids_json) as string[],
    externalSessionId: row.external_session_id ?? undefined,
    handoff: row.handoff_json ? (JSON.parse(row.handoff_json) as AgentHandoff) : undefined,
    status: row.status as TaskStatus,
    round: row.round,
    summary: row.summary ?? undefined,
    error: row.error ?? undefined,
    outputArtifactIds: JSON.parse(row.output_artifact_ids_json) as string[],
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? undefined,
  };
}

function mapArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    roomId: row.room_id,
    taskId: row.task_id,
    producer: row.producer as Artifact['producer'],
    type: row.type as Artifact['type'],
    mimeType: row.mime_type ?? undefined,
    title: row.title,
    summary: row.summary,
    filePath: row.file_path,
    byteSize: row.byte_size,
    createdAt: row.created_at,
  };
}

function mapApproval(row: ApprovalRow): ApprovalRequest {
  return {
    id: row.id,
    roomId: row.room_id,
    taskId: row.task_id,
    agent: row.agent as AgentKind,
    toolName: row.tool_name,
    description: row.description,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    status: row.status as ApprovalStatus,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at ?? undefined,
  };
}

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

  create(input: CreateRoomInput, fallbackPersonaId: string): Room {
    const now = Date.now();
    const id = crypto.randomUUID();
    const defaultPersonaId = input.defaultPersonaId ?? fallbackPersonaId;
    const workspacePath = input.workspacePath ?? '';
    this.db.transaction(() => {
      this.db
        .prepare(`
          INSERT INTO rooms (
            id, title, workspace_path, default_persona_id, participants_json, auto_approve, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          input.title ?? 'New session',
          workspacePath,
          defaultPersonaId,
          JSON.stringify(input.participants ?? ['personal', 'codex', 'agy']),
          input.autoApprove ? 1 : 0,
          now,
          now,
        );
      if (workspacePath) {
        new WorkspaceRepo(this.db).upsert(workspacePath, now);
      }
    })();
    return this.getById(id)!;
  }

  update(id: string, input: UpdateRoomInput): Room | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;

    const updated: Room = {
      ...existing,
      title: input.title ?? existing.title,
      workspacePath: input.workspacePath ?? existing.workspacePath,
      defaultPersonaId: input.defaultPersonaId ?? existing.defaultPersonaId,
      participants: input.participants ?? existing.participants,
      autoApprove: input.autoApprove ?? existing.autoApprove,
      updatedAt: Date.now(),
    };

    this.db.transaction(() => {
      this.db
        .prepare(`
          UPDATE rooms
          SET title = ?, workspace_path = ?, default_persona_id = ?, participants_json = ?, auto_approve = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          updated.title,
          updated.workspacePath,
          updated.defaultPersonaId,
          JSON.stringify(updated.participants),
          updated.autoApprove ? 1 : 0,
          updated.updatedAt,
          id,
        );
      if (updated.workspacePath) {
        new WorkspaceRepo(this.db).upsert(updated.workspacePath, updated.updatedAt);
      }
    })();

    return updated;
  }

  touch(id: string): void {
    this.db.prepare('UPDATE rooms SET updated_at = ? WHERE id = ?').run(Date.now(), id);
  }

  delete(id: string): boolean {
    const res = this.db.prepare('DELETE FROM rooms WHERE id = ?').run(id);
    return res.changes > 0;
  }
}

export class MessageRepo {
  constructor(private readonly db: SqliteDb) {}

  listByRoom(roomId: string, limit = 200): ChatMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(roomId, limit) as MessageRow[];
    return rows.reverse().map(mapMessage);
  }

  getById(id: string): ChatMessage | undefined {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | undefined;
    return row ? mapMessage(row) : undefined;
  }

  listByIds(ids: string[]): ChatMessage[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE id IN (${placeholders}) ORDER BY created_at ASC, rowid ASC`)
      .all(...ids) as MessageRow[];
    return rows.map(mapMessage);
  }

  create(msg: Omit<ChatMessage, 'id' | 'createdAt'> & { id?: string; createdAt?: number }): ChatMessage {
    const created: ChatMessage = {
      id: msg.id ?? crypto.randomUUID(),
      roomId: msg.roomId,
      senderType: msg.senderType,
      senderName: msg.senderName,
      targetAgent: msg.targetAgent,
      content: msg.content,
      reasoning: msg.reasoning,
      reasoningDurationMs: msg.reasoningDurationMs,
      toolCalls: msg.toolCalls,
      segments: msg.segments,
      questions: msg.questions,
      taskId: msg.taskId,
      artifactIds: msg.artifactIds,
      createdAt: msg.createdAt ?? Date.now(),
    };

    this.db
      .prepare(`
        INSERT INTO messages (
          id, room_id, sender_type, sender_name, target_agent, content, task_id, artifact_ids_json,
          created_at, reasoning, reasoning_duration_ms, tool_calls_json, segments_json, questions_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        created.id,
        created.roomId,
        created.senderType,
        created.senderName,
        created.targetAgent ?? null,
        created.content,
        created.taskId ?? null,
        JSON.stringify(created.artifactIds),
        created.createdAt,
        created.reasoning ?? null,
        created.reasoningDurationMs ?? null,
        created.toolCalls ? JSON.stringify(created.toolCalls) : null,
        created.segments ? JSON.stringify(created.segments) : null,
        created.questions ? JSON.stringify(created.questions) : null,
      );

    return created;
  }

  deleteFromMessage(
    roomId: string,
    messageId: string,
  ): { target: ChatMessage; removedIds: string[]; removedTaskIds: string[] } | undefined {
    return this.db.transaction(() => {
      const targetRow = this.db
        .prepare('SELECT rowid AS _rowid, * FROM messages WHERE id = ? AND room_id = ?')
        .get(messageId, roomId) as (MessageRow & { _rowid: number }) | undefined;
      if (!targetRow) return undefined;

      const victims = this.db
        .prepare(
          'SELECT id, task_id FROM messages WHERE room_id = ? AND (created_at > ? OR (created_at = ? AND rowid >= ?)) ORDER BY created_at ASC, rowid ASC',
        )
        .all(roomId, targetRow.created_at, targetRow.created_at, targetRow._rowid) as Array<{
        id: string;
        task_id: string | null;
      }>;

      this.db
        .prepare(
          'DELETE FROM messages WHERE room_id = ? AND (created_at > ? OR (created_at = ? AND rowid >= ?))',
        )
        .run(roomId, targetRow.created_at, targetRow.created_at, targetRow._rowid);

      const removedIds = victims.map((v) => v.id);
      const removedTaskIds = Array.from(
        new Set(victims.map((v) => v.task_id).filter((id): id is string => Boolean(id))),
      );
      return {
        target: mapMessage(targetRow),
        removedIds,
        removedTaskIds,
      };
    })();
  }
}

export class AcpMessageRepo {
  constructor(private readonly db: SqliteDb) {}

  append(input: {
    roomId?: string;
    taskId?: string;
    externalSessionId?: string;
    direction?: 'in' | 'out';
    method?: string;
    sessionUpdate?: string;
    payload: unknown;
    createdAt?: number;
  }): void {
    this.db
      .prepare(`
        INSERT INTO acp_messages (
          room_id, task_id, external_session_id, direction, method, session_update, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.roomId ?? null,
        input.taskId ?? null,
        input.externalSessionId ?? null,
        input.direction ?? 'in',
        input.method ?? null,
        input.sessionUpdate ?? null,
        JSON.stringify(input.payload),
        input.createdAt ?? Date.now(),
      );
  }

  listByRoom(roomId: string, options: { taskId?: string; limit?: number } = {}): AcpMessageRecord[] {
    const limit = Math.min(Math.max(1, options.limit ?? 500), 2000);
    if (options.taskId) {
      const rows = this.db
        .prepare('SELECT * FROM acp_messages WHERE room_id = ? AND task_id = ? ORDER BY id ASC LIMIT ?')
        .all(roomId, options.taskId, limit) as AcpMessageRow[];
      return rows.map(mapAcpMessage);
    }
    const rows = this.db
      .prepare('SELECT * FROM acp_messages WHERE room_id = ? ORDER BY id ASC LIMIT ?')
      .all(roomId, limit) as AcpMessageRow[];
    return rows.map(mapAcpMessage);
  }

  listByTask(taskId: string, limit = 1000): AcpMessageRecord[] {
    const clamped = Math.min(Math.max(1, limit), 2000);
    const rows = this.db
      .prepare('SELECT * FROM acp_messages WHERE task_id = ? ORDER BY id ASC LIMIT ?')
      .all(taskId, clamped) as AcpMessageRow[];
    return rows.map(mapAcpMessage);
  }
}

export interface UpdateTaskResult {
  task: Task;
  transitioned: boolean;
}

export class TaskRepo {
  constructor(private readonly db: SqliteDb) {}

  listByRoom(roomId: string, limit = 100): Task[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE room_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(roomId, limit) as TaskRow[];
    return rows.map(mapTask);
  }

  listNonTerminal(): Task[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM tasks WHERE status IN ('queued', 'running', 'waiting_approval') ORDER BY started_at ASC",
      )
      .all() as TaskRow[];
    return rows.map(mapTask);
  }

  getById(id: string): Task | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
    return row ? mapTask(row) : undefined;
  }

  findByHandoffSource(sourceTaskId: string, sourceMessageId: string): Task | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM tasks WHERE handoff_json IS NOT NULL AND json_extract(handoff_json, '$.sourceTaskId') = ? AND json_extract(handoff_json, '$.sourceMessageId') = ? LIMIT 1",
      )
      .get(sourceTaskId, sourceMessageId) as TaskRow | undefined;
    return row ? mapTask(row) : undefined;
  }

  getLatestExternalSessionId(roomId: string, agent: AgentKind, workspacePath: string): string | undefined {
    const row = this.db
      .prepare(
        'SELECT external_session_id FROM tasks WHERE room_id = ? AND agent = ? AND workspace_path = ? AND external_session_id IS NOT NULL ORDER BY started_at DESC LIMIT 1',
      )
      .get(roomId, agent, workspacePath) as { external_session_id: string } | undefined;
    return row?.external_session_id;
  }

  create(task: Task): Task {
    this.db
      .prepare(`
        INSERT INTO tasks (
          id, room_id, agent, custom_agent_id, workspace_path, prompt, input_artifact_ids_json, external_session_id, handoff_json, status, round, summary, error, output_artifact_ids_json, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        task.id,
        task.roomId,
        task.agent,
        task.customAgentId ?? null,
        task.workspacePath,
        task.prompt,
        JSON.stringify(task.inputArtifactIds),
        task.externalSessionId ?? null,
        task.handoff ? JSON.stringify(task.handoff) : null,
        task.status,
        task.round,
        task.summary ?? null,
        task.error ?? null,
        JSON.stringify(task.outputArtifactIds),
        task.startedAt,
        task.finishedAt ?? null,
      );
    return task;
  }

  update(id: string, patch: Partial<Task>): Task | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;

    const updated: Task = { ...existing, ...patch, id };
    this.db
      .prepare(`
        UPDATE tasks
        SET external_session_id = ?, status = ?, summary = ?, error = ?, output_artifact_ids_json = ?, finished_at = ?
        WHERE id = ?
      `)
      .run(
        updated.externalSessionId ?? null,
        updated.status,
        updated.summary ?? null,
        updated.error ?? null,
        JSON.stringify(updated.outputArtifactIds),
        updated.finishedAt ?? null,
        id,
      );
    return updated;
  }

  updateIfNonTerminal(id: string, patch: Partial<Task>): UpdateTaskResult | undefined {
    return this.db.transaction(() => {
      const existing = this.getById(id);
      if (!existing) return undefined;

      const updated: Task = { ...existing, ...patch, id };
      const res = this.db
        .prepare(`
          UPDATE tasks
          SET external_session_id = ?, status = ?, summary = ?, error = ?, output_artifact_ids_json = ?, finished_at = ?
          WHERE id = ? AND status IN ('queued', 'running', 'waiting_approval')
        `)
        .run(
          updated.externalSessionId ?? null,
          updated.status,
          updated.summary ?? null,
          updated.error ?? null,
          JSON.stringify(updated.outputArtifactIds),
          updated.finishedAt ?? null,
          id,
        );
      const current = this.getById(id);
      if (!current) return undefined;
      return {
        task: current,
        transitioned: res.changes > 0,
      };
    })();
  }

  deleteFromRollback(roomId: string, sinceCreatedAt: number, extraTaskIds: string[] = []): number {
    return this.db.transaction(() => {
      const uniqueIds = Array.from(new Set(extraTaskIds.filter(Boolean)));
      if (uniqueIds.length > 0) {
        const placeholders = uniqueIds.map(() => '?').join(',');
        const res = this.db
          .prepare(
            `DELETE FROM tasks
             WHERE room_id = ?
               AND (started_at >= ? OR id IN (${placeholders}))
               AND id NOT IN (
                 SELECT DISTINCT task_id FROM messages WHERE room_id = ? AND task_id IS NOT NULL
               )`,
          )
          .run(roomId, sinceCreatedAt, ...uniqueIds, roomId);
        return res.changes;
      }

      const res = this.db
        .prepare(
          `DELETE FROM tasks
           WHERE room_id = ?
             AND started_at >= ?
             AND id NOT IN (
               SELECT DISTINCT task_id FROM messages WHERE room_id = ? AND task_id IS NOT NULL
             )`,
        )
        .run(roomId, sinceCreatedAt, roomId);
      return res.changes;
    })();
  }
}

export class ArtifactRepo {
  constructor(private readonly db: SqliteDb) {}

  listByRoom(roomId: string, limit = 100): Artifact[] {
    const rows = this.db
      .prepare('SELECT * FROM artifacts WHERE room_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(roomId, limit) as ArtifactRow[];
    return rows.map(mapArtifact);
  }

  listByIds(ids: string[]): Artifact[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM artifacts WHERE id IN (${placeholders})`)
      .all(...ids) as ArtifactRow[];
    return rows.map(mapArtifact);
  }

  getById(id: string): Artifact | undefined {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id) as
      | ArtifactRow
      | undefined;
    return row ? mapArtifact(row) : undefined;
  }

  create(artifact: Artifact): Artifact {
    this.db
      .prepare(`
        INSERT INTO artifacts (
          id, room_id, task_id, producer, type, mime_type, title, summary, file_path, byte_size, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        artifact.id,
        artifact.roomId,
        artifact.taskId,
        artifact.producer,
        artifact.type,
        artifact.mimeType ?? null,
        artifact.title,
        artifact.summary,
        artifact.filePath,
        artifact.byteSize,
        artifact.createdAt,
      );
    return artifact;
  }
}

export interface ResolveApprovalResult {
  approval: ApprovalRequest;
  transitioned: boolean;
}

export class ApprovalRepo {
  constructor(private readonly db: SqliteDb) {}

  listPending(roomId?: string): ApprovalRequest[] {
    const rows = roomId
      ? (this.db
          .prepare(
            "SELECT * FROM approvals WHERE status = 'pending' AND room_id = ? ORDER BY created_at ASC",
          )
          .all(roomId) as ApprovalRow[])
      : (this.db
          .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC")
          .all() as ApprovalRow[]);
    return rows.map(mapApproval);
  }

  listPendingByTask(taskId: string): ApprovalRequest[] {
    const rows = this.db
      .prepare("SELECT * FROM approvals WHERE status = 'pending' AND task_id = ? ORDER BY created_at ASC")
      .all(taskId) as ApprovalRow[];
    return rows.map(mapApproval);
  }

  getById(id: string): ApprovalRequest | undefined {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as
      | ApprovalRow
      | undefined;
    return row ? mapApproval(row) : undefined;
  }

  create(approval: ApprovalRequest): ApprovalRequest {
    this.db
      .prepare(`
        INSERT INTO approvals (
          id, room_id, task_id, agent, tool_name, description, payload_json, status, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        approval.id,
        approval.roomId,
        approval.taskId,
        approval.agent,
        approval.toolName,
        approval.description,
        JSON.stringify(approval.payload),
        approval.status,
        approval.createdAt,
        approval.resolvedAt ?? null,
      );
    return approval;
  }

  resolveIfPending(id: string, status: Exclude<ApprovalStatus, 'pending'>): ResolveApprovalResult | undefined {
    return this.db.transaction(() => {
      const resolvedAt = Date.now();
      const res = this.db
        .prepare("UPDATE approvals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'")
        .run(status, resolvedAt, id);
      const current = this.getById(id);
      if (!current) return undefined;
      return {
        approval: current,
        transitioned: res.changes > 0,
      };
    })();
  }

  resolve(id: string, status: Exclude<ApprovalStatus, 'pending'>): ApprovalRequest | undefined {
    return this.resolveIfPending(id, status)?.approval;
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

function normalizeMemoryWorkspacePath(scope: MemoryScope, workspacePath?: string): string {
  if (scope === 'global') return '';
  const trimmed = workspacePath?.trim();
  return trimmed ? path.resolve(trimmed) : '';
}

function escapeLikePattern(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT';
}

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

export class McpServerRepo {
  constructor(private readonly db: SqliteDb) {}

  list(filter: { enabledOnly?: boolean } = {}): McpServer[] {
    const where = filter.enabledOnly ? 'WHERE enabled = 1' : '';
    const rows = this.db
      .prepare(`SELECT * FROM mcp_servers ${where} ORDER BY created_at ASC`)
      .all() as McpServerRow[];
    return rows.map(mapMcpServer);
  }

  getById(id: string): McpServer | undefined {
    const row = this.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as
      | McpServerRow
      | undefined;
    return row ? mapMcpServer(row) : undefined;
  }

  getBySlug(slug: string): McpServer | undefined {
    const row = this.db
      .prepare('SELECT * FROM mcp_servers WHERE slug = ?')
      .get(slug.trim().toLowerCase()) as McpServerRow | undefined;
    return row ? mapMcpServer(row) : undefined;
  }

  create(input: CreateMcpServerInput): McpServer {
    const id = crypto.randomUUID();
    const now = Date.now();
    const slug = input.slug.trim().toLowerCase();
    try {
      this.db
        .prepare(`
          INSERT INTO mcp_servers (
            id, slug, name, description, transport, command, args_json, env_json, cwd, url, headers_json,
            enabled, approval_mode, timeout_ms, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          slug,
          input.name.trim(),
          input.description ?? '',
          input.transport ?? 'stdio',
          input.command?.trim() || null,
          JSON.stringify(input.args ?? []),
          JSON.stringify(input.env ?? {}),
          input.cwd?.trim() || null,
          input.url?.trim() || null,
          JSON.stringify(input.headers ?? {}),
          input.enabled === false ? 0 : 1,
          input.approvalMode ?? 'always',
          input.timeoutMs ?? 30_000,
          now,
          now,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new Error(`MCP server slug "${slug}" already exists.`);
      }
      throw error;
    }
    return this.getById(id)!;
  }

  update(id: string, input: UpdateMcpServerInput): McpServer | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;

    const updated: McpServer = {
      ...existing,
      slug: input.slug !== undefined ? input.slug.trim().toLowerCase() : existing.slug,
      name: input.name !== undefined ? input.name.trim() : existing.name,
      description: input.description !== undefined ? input.description : existing.description,
      transport: input.transport ?? existing.transport,
      command:
        input.command === null
          ? undefined
          : input.command !== undefined
            ? (input.command.trim() || undefined)
            : existing.command,
      args: input.args ?? existing.args,
      env: input.env ?? existing.env,
      cwd:
        input.cwd === null
          ? undefined
          : input.cwd !== undefined
            ? (input.cwd.trim() || undefined)
            : existing.cwd,
      url:
        input.url === null
          ? undefined
          : input.url !== undefined
            ? (input.url.trim() || undefined)
            : existing.url,
      headers: input.headers ?? existing.headers,
      enabled: input.enabled !== undefined ? input.enabled : existing.enabled,
      approvalMode: input.approvalMode ?? existing.approvalMode,
      timeoutMs: input.timeoutMs ?? existing.timeoutMs,
      updatedAt: Date.now(),
    };

    if (updated.transport === 'stdio' && !updated.command?.trim()) {
      throw new Error('stdio transport requires a non-empty command.');
    }
    if ((updated.transport === 'http' || updated.transport === 'sse') && !updated.url?.trim()) {
      throw new Error(`${updated.transport} transport requires a url.`);
    }

    try {
      this.db
        .prepare(`
          UPDATE mcp_servers
          SET slug = ?, name = ?, description = ?, transport = ?, command = ?, args_json = ?, env_json = ?,
              cwd = ?, url = ?, headers_json = ?, enabled = ?, approval_mode = ?, timeout_ms = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          updated.slug,
          updated.name,
          updated.description,
          updated.transport,
          updated.command ?? null,
          JSON.stringify(updated.args),
          JSON.stringify(updated.env),
          updated.cwd ?? null,
          updated.url ?? null,
          JSON.stringify(updated.headers),
          updated.enabled ? 1 : 0,
          updated.approvalMode,
          updated.timeoutMs,
          updated.updatedAt,
          id,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new Error(`MCP server slug "${updated.slug}" already exists.`);
      }
      throw error;
    }
    return updated;
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id).changes > 0;
  }
}

export class CustomAgentRepo {
  constructor(private readonly db: SqliteDb) {}

  list(filter: { enabledOnly?: boolean } = {}): CustomAgent[] {
    const where = filter.enabledOnly ? 'WHERE enabled = 1' : '';
    const rows = this.db
      .prepare(`SELECT * FROM custom_agents ${where} ORDER BY created_at ASC`)
      .all() as CustomAgentRow[];
    return rows.map(mapCustomAgent);
  }

  getById(id: string): CustomAgent | undefined {
    const row = this.db.prepare('SELECT * FROM custom_agents WHERE id = ?').get(id) as
      | CustomAgentRow
      | undefined;
    return row ? mapCustomAgent(row) : undefined;
  }

  getBySlug(slug: string): CustomAgent | undefined {
    const row = this.db
      .prepare('SELECT * FROM custom_agents WHERE slug = ?')
      .get(slug.trim().toLowerCase()) as CustomAgentRow | undefined;
    return row ? mapCustomAgent(row) : undefined;
  }

  create(input: CreateCustomAgentInput): CustomAgent {
    const id = crypto.randomUUID();
    const now = Date.now();
    const slug = input.slug.trim().toLowerCase();
    try {
      this.db
        .prepare(`
          INSERT INTO custom_agents (
            id, slug, name, avatar, description, system_prompt, provider, model, base_url,
            reasoning_effort, temperature, max_steps, enabled_tools_json, enabled_skills_json,
            enabled_mcp_servers_json, enabled, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          slug,
          input.name.trim(),
          input.avatar?.trim() || null,
          input.description ?? '',
          input.systemPrompt ?? '',
          input.provider ?? null,
          input.model?.trim() || null,
          input.baseUrl?.trim() || null,
          input.reasoningEffort ?? null,
          input.temperature ?? null,
          input.maxSteps ?? null,
          JSON.stringify(input.enabledTools ?? []),
          input.enabledSkills ? JSON.stringify(input.enabledSkills) : null,
          input.enabledMcpServerIds ? JSON.stringify(input.enabledMcpServerIds) : null,
          input.enabled === false ? 0 : 1,
          now,
          now,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new Error(`Custom agent slug "${slug}" already exists.`);
      }
      throw error;
    }
    return this.getById(id)!;
  }

  update(id: string, input: UpdateCustomAgentInput): CustomAgent | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;

    const updated: CustomAgent = {
      ...existing,
      slug: input.slug !== undefined ? input.slug.trim().toLowerCase() : existing.slug,
      name: input.name !== undefined ? input.name.trim() : existing.name,
      avatar:
        input.avatar === null
          ? undefined
          : input.avatar !== undefined
            ? (input.avatar.trim() || undefined)
            : existing.avatar,
      description: input.description !== undefined ? input.description : existing.description,
      systemPrompt: input.systemPrompt !== undefined ? input.systemPrompt : existing.systemPrompt,
      provider:
        input.provider === null
          ? undefined
          : input.provider !== undefined
            ? input.provider
            : existing.provider,
      model:
        input.model === null
          ? undefined
          : input.model !== undefined
            ? (input.model.trim() || undefined)
            : existing.model,
      baseUrl:
        input.baseUrl === null
          ? undefined
          : input.baseUrl !== undefined
            ? (input.baseUrl.trim() || undefined)
            : existing.baseUrl,
      reasoningEffort:
        input.reasoningEffort === null || input.reasoningEffort === ''
          ? undefined
          : input.reasoningEffort !== undefined
            ? input.reasoningEffort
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
      enabled: input.enabled !== undefined ? input.enabled : existing.enabled,
      updatedAt: Date.now(),
    };

    try {
      this.db
        .prepare(`
          UPDATE custom_agents
          SET slug = ?, name = ?, avatar = ?, description = ?, system_prompt = ?, provider = ?, model = ?,
              base_url = ?, reasoning_effort = ?, temperature = ?, max_steps = ?, enabled_tools_json = ?,
              enabled_skills_json = ?, enabled_mcp_servers_json = ?, enabled = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(
          updated.slug,
          updated.name,
          updated.avatar ?? null,
          updated.description,
          updated.systemPrompt,
          updated.provider ?? null,
          updated.model ?? null,
          updated.baseUrl ?? null,
          updated.reasoningEffort ?? null,
          updated.temperature ?? null,
          updated.maxSteps ?? null,
          JSON.stringify(updated.enabledTools),
          updated.enabledSkills ? JSON.stringify(updated.enabledSkills) : null,
          updated.enabledMcpServerIds ? JSON.stringify(updated.enabledMcpServerIds) : null,
          updated.enabled ? 1 : 0,
          updated.updatedAt,
          id,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new Error(`Custom agent slug "${updated.slug}" already exists.`);
      }
      throw error;
    }
    return updated;
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM custom_agents WHERE id = ?').run(id).changes > 0;
  }
}

export interface Repositories {
  settings: SettingsRepo;
  personas: PersonaRepo;
  memories: MemoryRepo;
  skills: SkillRepo;
  mcpServers: McpServerRepo;
  customAgents: CustomAgentRepo;
  workspaces: WorkspaceRepo;
  rooms: RoomRepo;
  messages: MessageRepo;
  acpMessages: AcpMessageRepo;
  tasks: TaskRepo;
  artifacts: ArtifactRepo;
  approvals: ApprovalRepo;
}

export function createRepositories(db: SqliteDb): Repositories {
  return {
    settings: new SettingsRepo(db),
    personas: new PersonaRepo(db),
    memories: new MemoryRepo(db),
    skills: new SkillRepo(db),
    mcpServers: new McpServerRepo(db),
    customAgents: new CustomAgentRepo(db),
    workspaces: new WorkspaceRepo(db),
    rooms: new RoomRepo(db),
    messages: new MessageRepo(db),
    acpMessages: new AcpMessageRepo(db),
    tasks: new TaskRepo(db),
    artifacts: new ArtifactRepo(db),
    approvals: new ApprovalRepo(db),
  };
}
