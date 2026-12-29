import {
  ApprovalModeSchema,
  ReasoningEffortSchema,
  type AcpMessageRecord,
  type AgentHandoff,
  type AgentKind,
  type ApprovalMode,
  type ApprovalRequest,
  type ApprovalStatus,
  type Artifact,
  type ChatMessage,
  type McpApprovalMode,
  type McpServer,
  type McpTransport,
  type Memory,
  type MemoryCategory,
  type MemoryScope,
  type MemorySource,
  type Persona,
  type ProviderKind,
  type QueuedMessage,
  type Room,
  type Skill,
  type SkillScope,
  type Task,
  type TaskStatus,
  type TaskTelemetry,
  type TokenUsage,
  type Workspace,
} from '@l2y/shared';
import {
  parseOptionalStringArray,
  type AcpMessageRow,
  type ApprovalRow,
  type ArtifactRow,
  type McpServerRow,
  type MemoryRow,
  type MessageRow,
  type PersonaRow,
  type QueuedMessageRow,
  type RoomRow,
  type SkillRow,
  type TaskRow,
  type TaskStatsRow,
  type WorkspaceRow,
} from './row-types.js';

export function mapPersona(row: PersonaRow): Persona {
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

export function mapSkill(row: SkillRow): Skill {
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

export function mapMcpServer(row: McpServerRow): McpServer {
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
    source: 'db',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapMemory(row: MemoryRow): Memory {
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

export function resolveApprovalModeFromRow(
  row: Pick<RoomRow, 'approval_mode' | 'auto_approve'>,
): ApprovalMode {
  const parsed = row.approval_mode ? ApprovalModeSchema.safeParse(row.approval_mode) : undefined;
  if (parsed?.success) return parsed.data;
  return row.auto_approve ? 'auto' : 'manual';
}

export function mapRoom(row: RoomRow): Room {
  const approvalMode = resolveApprovalModeFromRow(row);
  return {
    id: row.id,
    title: row.title,
    workspacePath: row.workspace_path,
    defaultPersonaId: row.default_persona_id,
    participants: JSON.parse(row.participants_json) as AgentKind[],
    approvalMode,
    autoApprove: approvalMode === 'auto',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapWorkspace(row: WorkspaceRow): Workspace {
  return {
    path: row.path,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapMessage(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    roomId: row.room_id,
    ...(typeof row.seq === 'number' && Number.isInteger(row.seq) && row.seq > 0 ? { seq: row.seq } : {}),
    senderType: row.sender_type as ChatMessage['senderType'],
    senderName: row.sender_name,
    targetAgent: (row.target_agent ?? undefined) as AgentKind | undefined,
    content: row.content,
    reasoning: row.reasoning ?? undefined,
    ...(row.reasoning_translated ? { reasoningTranslated: row.reasoning_translated } : {}),
    reasoningDurationMs: row.reasoning_duration_ms ?? undefined,
    toolCalls: row.tool_calls_json ? JSON.parse(row.tool_calls_json) : undefined,
    segments: row.segments_json ? JSON.parse(row.segments_json) : undefined,
    questions: row.questions_json ? JSON.parse(row.questions_json) : undefined,
    taskId: row.task_id ?? undefined,
    artifactIds: JSON.parse(row.artifact_ids_json) as string[],
    createdAt: row.created_at,
  };
}

export function mapQueuedMessage(row: QueuedMessageRow): QueuedMessage {
  return {
    id: row.id,
    roomId: row.room_id,
    content: row.content,
    targetAgent: (row.target_agent ?? undefined) as AgentKind | undefined,
    customAgentId: row.custom_agent_id ?? undefined,
    inputArtifactIds: parseOptionalStringArray(row.input_artifact_ids_json) ?? [],
    pluginRefs: parseOptionalStringArray(row.plugin_refs_json) ?? [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapAcpMessage(row: AcpMessageRow): AcpMessageRecord {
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

export function mapTask(row: TaskRow): Task {
  let usage: TokenUsage | undefined;
  if (row.usage_json) {
    try {
      usage = JSON.parse(row.usage_json) as TokenUsage;
    } catch {
      usage = undefined;
    }
  }
  let telemetry: TaskTelemetry | undefined;
  if (row.telemetry_json) {
    try {
      telemetry = JSON.parse(row.telemetry_json) as TaskTelemetry;
    } catch {
      telemetry = undefined;
    }
  }
  return {
    id: row.id,
    roomId: row.room_id,
    agent: row.agent as AgentKind,
    customAgentId: row.custom_agent_id ?? undefined,
    workspacePath: row.workspace_path,
    prompt: row.prompt,
    inputArtifactIds: JSON.parse(row.input_artifact_ids_json) as string[],
    externalSessionId: row.external_session_id ?? undefined,
    ...(usage ? { usage } : {}),
    ...(telemetry ? { telemetry } : {}),
    handoff: row.handoff_json ? (JSON.parse(row.handoff_json) as AgentHandoff) : undefined,
    treeBefore: row.tree_before ?? undefined,
    treeAfter: row.tree_after ?? undefined,
    headBefore: row.head_before ?? undefined,
    headAfter: row.head_after ?? undefined,
    treeComplete: row.tree_complete == null ? undefined : row.tree_complete === 1,
    status: row.status as TaskStatus,
    round: row.round,
    summary: row.summary ?? undefined,
    error: row.error ?? undefined,
    outputArtifactIds: JSON.parse(row.output_artifact_ids_json) as string[],
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? undefined,
  };
}

export interface TaskStatsRecord {
  id: string;
  roomId: string;
  roomTitle: string;
  workspacePath: string;
  agent: AgentKind;
  externalSessionId?: string;
  usage?: TokenUsage;
  telemetry?: TaskTelemetry;
  status: TaskStatus;
  round: number;
  startedAt: number;
  finishedAt?: number;
  archived: boolean;
}

export function mapTaskStatsRecord(row: TaskStatsRow): TaskStatsRecord {
  let usage: TokenUsage | undefined;
  if (row.usage_json) {
    try {
      usage = JSON.parse(row.usage_json) as TokenUsage;
    } catch {
      usage = undefined;
    }
  }
  let telemetry: TaskTelemetry | undefined;
  if (row.telemetry_json) {
    try {
      telemetry = JSON.parse(row.telemetry_json) as TaskTelemetry;
    } catch {
      telemetry = undefined;
    }
  }
  return {
    id: row.task_id,
    roomId: row.room_id,
    roomTitle: row.room_title,
    workspacePath: row.workspace_path,
    agent: row.agent as AgentKind,
    ...(row.external_session_id ? { externalSessionId: row.external_session_id } : {}),
    ...(usage ? { usage } : {}),
    ...(telemetry ? { telemetry } : {}),
    status: row.status as TaskStatus,
    round: row.round,
    startedAt: row.started_at,
    ...(row.finished_at != null ? { finishedAt: row.finished_at } : {}),
    archived: row.archived === 1,
  };
}

export function mapArtifact(row: ArtifactRow): Artifact {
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

export function mapApproval(row: ApprovalRow): ApprovalRequest {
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
