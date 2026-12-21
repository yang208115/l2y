import crypto from 'node:crypto';
import path from 'node:path';
import {
  aggregatePerformanceStats,
  estimateApiEquivalentUsd,
  extractToolInputDetail,
  sanitizeTaskTelemetry,
  type AcpMessageRecord,
  type AgentHandoff,
  AgentHandoffSchema,
  type AgentKind,
  type AgentTokenStats,
  type ApprovalMode,
  ApprovalModeSchema,
  DEFAULT_APPROVAL_MODE,
  type ApprovalRequest,
  type ApprovalStatus,
  type Artifact,
  type ChatMessage,
  type CreateCustomAgentInput,
  type CreateMcpServerInput,
  type CreateMemoryInput,
  type CreatePersonaInput,
  type CreateRoomInput,
  type CreateRoomShareInput,
  type CreateSkillInput,
  type CustomAgent,
  type ExternalSessionBinding,
  type McpApprovalMode,
  type McpServer,
  type McpTransport,
  type Memory,
  type MemoryCategory,
  type MemoryScope,
  type MemorySource,
  type MessageSegment,
  type PausedHandoff,
  type PausedHandoffReason,
  PausedHandoffReasonSchema,
  type InstalledPlugin,
  type Persona,
  type PluginActivation,
  type PluginActivationGrantsInput,
  PluginActivationGrantsInputSchema,
  type PluginActivationGrantsStatus,
  type PluginAgentSnapshot,
  PluginAgentSnapshotSchema,
  type PluginConfigField,
  type PluginManifest,
  PluginManifestSchema,
  type PluginMcpSnapshot,
  PluginMcpSnapshotSchema,
  type PluginPanelSnapshot,
  PluginPanelSnapshotSchema,
  type PluginRuntimeManifest,
  PluginRuntimeManifestSchema,
  type PluginSkillSnapshot,
  PluginSkillSnapshotSchema,
  type ProviderKind,
  type QueuedMessage,
  type ReasoningEffort,
  ReasoningEffortSchema,
  type Room,
  type RoomSessionStats,
  type RoomShare,
  type RoomShareGuest,
  type RoomShareGuestKind,
  type RoomShareGuestStatus,
  type RoomSharePermission,
  type RoomShareStatus,
  type Skill,
  type SkillScope,
  type StreamingToolCall,
  type Task,
  type TaskStatus,
  type TaskTelemetry,
  type TaskTokenSummary,
  type TokenUsage,
  type UpdateCustomAgentInput,
  type UpdateMcpServerInput,
  type UpdateMemoryInput,
  type UpdatePersonaInput,
  type UpdateRoomInput,
  type UpdateRoomShareInput,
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

export type RoomTitleSource = 'default' | 'first_message' | 'ai' | 'manual';

export function isDefaultRoomTitle(title: string): boolean {
  return title === 'New session' || title === '新对话' || title === '新会话';
}

interface RoomRow {
  id: string;
  title: string;
  title_source?: string | null;
  workspace_path: string;
  default_persona_id: string;
  participants_json: string;
  approval_mode?: string | null;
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
  seq: number | null;
  sender_type: string;
  sender_name: string;
  target_agent: string | null;
  content: string;
  reasoning: string | null;
  reasoning_translated: string | null;
  reasoning_duration_ms: number | null;
  tool_calls_json: string | null;
  segments_json: string | null;
  questions_json: string | null;
  task_id: string | null;
  artifact_ids_json: string;
  created_at: number;
}

interface QueuedMessageRow {
  id: string;
  room_id: string;
  content: string;
  target_agent: string | null;
  custom_agent_id: string | null;
  input_artifact_ids_json: string;
  plugin_refs_json: string | null;
  position: number;
  created_at: number;
  updated_at: number;
}

interface PluginRow {
  id: string;
  name: string;
  version: string;
  description: string;
  digest: string;
  source_dir: string;
  manifest_json: string;
  skills_json: string;
  agents_json: string;
  mcp_json: string;
  panels_json: string;
  runtime_json: string | null;
  installed_at: number;
  updated_at: number;
}

interface PluginRuntimeRow {
  plugin_id: string;
  enabled: number;
  activated_digest: string;
  config_json: string;
  storage_json: string;
  updated_at: number;
}

export interface PluginRuntimeRecord {
  pluginId: string;
  enabled: boolean;
  activatedDigest: string;
  config: Record<string, unknown>;
  storage: Record<string, unknown>;
  updatedAt: number;
}

interface PluginActivationRow {
  plugin_id: string;
  workspace_path: string;
  activated_digest: string;
  grants_json: string;
  activated_at: number;
  updated_at: number;
}

/** Server-internal plugin activation grants containing raw host-bound env/header values. */
export type RawPluginActivationGrants = PluginActivationGrantsInput;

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
  usage_json: string | null;
  telemetry_json: string | null;
  handoff_json: string | null;
  tree_before: string | null;
  tree_after: string | null;
  head_before: string | null;
  head_after: string | null;
  tree_complete: number | null;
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
    source: 'db',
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
    source: 'db',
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

function resolveApprovalModeFromRow(row: Pick<RoomRow, 'approval_mode' | 'auto_approve'>): ApprovalMode {
  const parsed = row.approval_mode ? ApprovalModeSchema.safeParse(row.approval_mode) : undefined;
  if (parsed?.success) return parsed.data;
  return row.auto_approve ? 'auto' : 'manual';
}

function mapRoom(row: RoomRow): Room {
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

function mapQueuedMessage(row: QueuedMessageRow): QueuedMessage {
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

function parseRawPluginGrants(rawJson: string | null | undefined): RawPluginActivationGrants {
  const empty: RawPluginActivationGrants = {
    grantedTools: [],
    authorizedMcpIds: [],
    grantedEvents: [],
    mcpHostBindings: {},
    mcpEnvBindings: {},
    mcpHeaderBindings: {},
  };
  if (!rawJson) return empty;
  try {
    const parsed = PluginActivationGrantsInputSchema.safeParse(JSON.parse(rawJson));
    return parsed.success ? parsed.data : empty;
  } catch {
    return empty;
  }
}

/** Strip raw secret values before returning activation grants over HTTP or to UI state. */
function maskPluginGrants(raw: RawPluginActivationGrants): PluginActivationGrantsStatus {
  const boundEnvKeys: Record<string, string[]> = {};
  for (const [mcpId, envMap] of Object.entries(raw.mcpEnvBindings)) {
    const keys = Object.entries(envMap)
      .filter(([, value]) => value.length > 0)
      .map(([key]) => key)
      .sort();
    if (keys.length > 0) boundEnvKeys[mcpId] = keys;
  }
  const boundHeaderKeys: Record<string, string[]> = {};
  for (const [mcpId, headerMap] of Object.entries(raw.mcpHeaderBindings)) {
    const keys = Object.entries(headerMap)
      .filter(([, value]) => value.length > 0)
      .map(([key]) => key)
      .sort();
    if (keys.length > 0) boundHeaderKeys[mcpId] = keys;
  }
  return {
    grantedTools: [...raw.grantedTools],
    authorizedMcpIds: [...raw.authorizedMcpIds],
    grantedEvents: [...raw.grantedEvents],
    mcpHostBindings: { ...raw.mcpHostBindings },
    boundEnvKeys,
    boundHeaderKeys,
  };
}

function mapPluginActivation(row: PluginActivationRow): PluginActivation {
  return {
    pluginId: row.plugin_id,
    workspacePath: row.workspace_path,
    activatedDigest: row.activated_digest,
    activatedAt: row.activated_at,
    updatedAt: row.updated_at,
    grants: maskPluginGrants(parseRawPluginGrants(row.grants_json)),
  };
}

function mapInstalledPlugin(
  row: PluginRow,
  activations: PluginActivation[],
  normalizedWorkspacePath: string,
): InstalledPlugin {
  const manifest = PluginManifestSchema.parse(JSON.parse(row.manifest_json));
  const rawSkills = JSON.parse(row.skills_json) as unknown;
  const skills = Array.isArray(rawSkills)
    ? rawSkills.map((item) => PluginSkillSnapshotSchema.parse(item))
    : [];
  const rawAgents = row.agents_json ? (JSON.parse(row.agents_json) as unknown) : [];
  const agents = Array.isArray(rawAgents)
    ? rawAgents.map((item) => PluginAgentSnapshotSchema.parse(item))
    : [];
  const rawMcp = row.mcp_json ? (JSON.parse(row.mcp_json) as unknown) : [];
  const mcp = Array.isArray(rawMcp)
    ? rawMcp.map((item) => PluginMcpSnapshotSchema.parse(item))
    : [];
  const rawPanels = row.panels_json ? (JSON.parse(row.panels_json) as unknown) : [];
  const panels = Array.isArray(rawPanels)
    ? rawPanels.map((item) => PluginPanelSnapshotSchema.parse(item))
    : [];
  const runtime = row.runtime_json
    ? PluginRuntimeManifestSchema.parse(JSON.parse(row.runtime_json))
    : undefined;
  const wsActivation = normalizedWorkspacePath
    ? activations.find((item) => item.workspacePath === normalizedWorkspacePath)
    : undefined;
  const activatedInWorkspace = Boolean(wsActivation && wsActivation.activatedDigest === row.digest);
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    description: row.description,
    digest: row.digest,
    sourceDir: row.source_dir,
    manifest,
    skills,
    agents,
    mcp,
    panels,
    ...(runtime ? { runtime } : {}),
    installedAt: row.installed_at,
    updatedAt: row.updated_at,
    activatedInWorkspace,
    needsReauthorization: Boolean(wsActivation && wsActivation.activatedDigest !== row.digest),
    ...(activatedInWorkspace && wsActivation ? { workspaceGrants: wsActivation.grants } : {}),
    conflicts: [],
    activations,
  };
}

function parseJsonObject(rawJson: string | null | undefined): Record<string, unknown> {
  if (!rawJson) return {};
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapPluginRuntimeRecord(row: PluginRuntimeRow): PluginRuntimeRecord {
  return {
    pluginId: row.plugin_id,
    enabled: row.enabled === 1,
    activatedDigest: row.activated_digest,
    config: parseJsonObject(row.config_json),
    storage: parseJsonObject(row.storage_json),
    updatedAt: row.updated_at,
  };
}

/**
 * Strips `secret` fields from runtime config before returning over HTTP or to the Web UI.
 */
export function maskPluginRuntimeConfig(
  schema: readonly PluginConfigField[],
  rawConfig: Record<string, unknown>,
): { maskedConfig: Record<string, unknown>; secretKeysSet: string[] } {
  const secretKeys = new Set(
    schema.filter((field) => field.type === 'secret').map((field) => field.key),
  );
  const maskedConfig: Record<string, unknown> = {};
  const secretKeysSet: string[] = [];

  for (const [key, value] of Object.entries(rawConfig)) {
    if (secretKeys.has(key)) {
      if (typeof value === 'string' && value.length > 0) {
        secretKeysSet.push(key);
      }
      continue;
    }
    maskedConfig[key] = value;
  }

  // Fill schema defaults for non-secret fields that haven't been saved yet.
  for (const field of schema) {
    if (field.type === 'secret') continue;
    if (!(field.key in maskedConfig) && field.default !== undefined) {
      maskedConfig[field.key] = Array.isArray(field.default) ? [...field.default] : field.default;
    }
  }

  secretKeysSet.sort();
  return { maskedConfig, secretKeysSet };
}

/**
 * Merges incoming runtime config patch against stored config while preserving existing
 * secret values when omitted or blank (unless explicitly listed in `clearSecretKeys`).
 */
export function mergePluginRuntimeConfig(
  schema: readonly PluginConfigField[],
  previousRaw: Record<string, unknown>,
  patch?: Record<string, unknown>,
  clearSecretKeys?: readonly string[],
): Record<string, unknown> {
  const clearSet = new Set(clearSecretKeys ?? []);
  const fieldByKey = new Map(schema.map((field) => [field.key, field]));
  const next: Record<string, unknown> = {};

  for (const field of schema) {
    if (field.key in previousRaw) {
      next[field.key] = previousRaw[field.key];
    } else if (field.default !== undefined && field.type !== 'secret') {
      next[field.key] = Array.isArray(field.default) ? [...field.default] : field.default;
    }
  }

  if (patch) {
    for (const [key, value] of Object.entries(patch)) {
      const field = fieldByKey.get(key);
      if (!field) continue;
      if (field.type === 'secret') {
        if (clearSet.has(key)) {
          delete next[key];
        } else if (typeof value === 'string' && value.length > 0) {
          next[key] = value;
        }
        continue;
      }
      if (field.type === 'number') {
        if (typeof value === 'number' && Number.isFinite(value)) {
          next[key] = value;
        } else if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
          next[key] = Number(value);
        }
        continue;
      }
      if (field.type === 'boolean') {
        next[key] = Boolean(value);
        continue;
      }
      if (field.type === 'string_list') {
        if (Array.isArray(value)) {
          next[key] = value
            .map((item) => String(item).trim())
            .filter(Boolean);
        } else if (typeof value === 'string') {
          next[key] = value
            .split(/[,\n]/)
            .map((item) => item.trim())
            .filter(Boolean);
        }
        continue;
      }
      if (value === null || value === undefined) {
        delete next[key];
      } else {
        next[key] = typeof value === 'string' ? value.trim() : String(value);
      }
    }
  }

  for (const key of clearSet) {
    const field = fieldByKey.get(key);
    if (field?.type === 'secret') {
      delete next[key];
    }
  }

  return next;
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

export const MAX_MESSAGE_PAGE_SIZE = 200;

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

  getLatestSeq(roomId: string): number {
    const row = this.db
      .prepare('SELECT last_message_seq AS max_seq FROM rooms WHERE id = ?')
      .get(roomId) as { max_seq: number } | undefined;
    return row?.max_seq ?? 0;
  }

  listAfterSeq(roomId: string, afterSeq: number, limit = 50): ChatMessage[] {
    const safeAfter = Math.max(0, Math.floor(afterSeq));
    // The largest public page needs one extra row to determine hasMore.
    const safeLimit = Math.max(1, Math.min(MAX_MESSAGE_PAGE_SIZE + 1, Math.floor(limit)));
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(roomId, safeAfter, safeLimit) as MessageRow[];
    return rows.map(mapMessage);
  }

  create(msg: Omit<ChatMessage, 'id' | 'createdAt' | 'seq'> & { id?: string; createdAt?: number }): ChatMessage {
    const insertTx = this.db.transaction(() => {
      // Keep issued cursors monotonic even when a rollback removes the latest messages.
      const nextRow = this.db
        .prepare('UPDATE rooms SET last_message_seq = last_message_seq + 1 WHERE id = ? RETURNING last_message_seq')
        .get(msg.roomId) as { last_message_seq: number } | undefined;
      if (!nextRow) throw new Error(`Room not found: ${msg.roomId}`);
      const created: ChatMessage = {
        id: msg.id ?? crypto.randomUUID(),
        roomId: msg.roomId,
        seq: nextRow.last_message_seq,
        senderType: msg.senderType,
        senderName: msg.senderName,
        targetAgent: msg.targetAgent,
        content: msg.content,
        reasoning: msg.reasoning,
        ...(msg.reasoningTranslated ? { reasoningTranslated: msg.reasoningTranslated } : {}),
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
            id, room_id, seq, sender_type, sender_name, target_agent, content, task_id, artifact_ids_json,
            created_at, reasoning, reasoning_translated, reasoning_duration_ms, tool_calls_json, segments_json, questions_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          created.id,
          created.roomId,
          created.seq ?? null,
          created.senderType,
          created.senderName,
          created.targetAgent ?? null,
          created.content,
          created.taskId ?? null,
          JSON.stringify(created.artifactIds),
          created.createdAt,
          created.reasoning ?? null,
          created.reasoningTranslated ?? null,
          created.reasoningDurationMs ?? null,
          created.toolCalls ? JSON.stringify(created.toolCalls) : null,
          created.segments ? JSON.stringify(created.segments) : null,
          created.questions ? JSON.stringify(created.questions) : null,
        );

      return created;
    });

    return insertTx();
  }

  updateTranslations(
    id: string,
    patch: { segments?: MessageSegment[]; reasoningTranslated?: string },
  ): ChatMessage | undefined {
    const setClauses: string[] = [];
    const params: unknown[] = [];

    if (patch.segments !== undefined) {
      setClauses.push('segments_json = ?');
      params.push(JSON.stringify(patch.segments));
    }
    if (patch.reasoningTranslated !== undefined) {
      setClauses.push('reasoning_translated = ?');
      params.push(patch.reasoningTranslated);
    }
    if (setClauses.length === 0) {
      return this.getById(id);
    }

    params.push(id);
    this.db.prepare(`UPDATE messages SET ${setClauses.join(', ')} WHERE id = ?`).run(...params);
    return this.getById(id);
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

export class QueuedMessageRepo {
  constructor(private readonly db: SqliteDb) {}

  listByRoom(roomId: string): QueuedMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM queued_messages WHERE room_id = ? ORDER BY position ASC, created_at ASC, rowid ASC')
      .all(roomId) as QueuedMessageRow[];
    return rows.map(mapQueuedMessage);
  }

  getById(id: string): QueuedMessage | undefined {
    const row = this.db
      .prepare('SELECT * FROM queued_messages WHERE id = ?')
      .get(id) as QueuedMessageRow | undefined;
    return row ? mapQueuedMessage(row) : undefined;
  }

  getRowById(id: string): { item: QueuedMessage; position: number } | undefined {
    const row = this.db
      .prepare('SELECT * FROM queued_messages WHERE id = ?')
      .get(id) as QueuedMessageRow | undefined;
    return row ? { item: mapQueuedMessage(row), position: row.position } : undefined;
  }

  peekFirst(roomId: string): { item: QueuedMessage; position: number } | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM queued_messages WHERE room_id = ? ORDER BY position ASC, created_at ASC, rowid ASC LIMIT 1',
      )
      .get(roomId) as QueuedMessageRow | undefined;
    return row ? { item: mapQueuedMessage(row), position: row.position } : undefined;
  }

  create(input: {
    roomId: string;
    content: string;
    targetAgent?: AgentKind;
    customAgentId?: string;
    inputArtifactIds: string[];
    pluginRefs?: string[];
  }): QueuedMessage {
    const id = crypto.randomUUID();
    const now = Date.now();
    return this.db.transaction(() => {
      const nextPosRow = this.db
        .prepare('SELECT COALESCE(MAX(position), 0) + 1 AS nextPos FROM queued_messages WHERE room_id = ?')
        .get(input.roomId) as { nextPos: number };
      this.db
        .prepare(`
          INSERT INTO queued_messages (
            id, room_id, content, target_agent, custom_agent_id, input_artifact_ids_json, plugin_refs_json, position, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          input.roomId,
          input.content,
          input.targetAgent ?? null,
          input.customAgentId ?? null,
          JSON.stringify(input.inputArtifactIds),
          JSON.stringify(input.pluginRefs ?? []),
          nextPosRow.nextPos,
          now,
          now,
        );
      return this.getById(id)!;
    })();
  }

  restore(item: QueuedMessage, position: number): QueuedMessage {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO queued_messages (
          id, room_id, content, target_agent, custom_agent_id, input_artifact_ids_json, plugin_refs_json, position, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        item.id,
        item.roomId,
        item.content,
        item.targetAgent ?? null,
        item.customAgentId ?? null,
        JSON.stringify(item.inputArtifactIds),
        JSON.stringify(item.pluginRefs ?? []),
        position,
        item.createdAt,
        item.updatedAt,
      );
    return this.getById(item.id)!;
  }

  update(
    id: string,
    patch: {
      content?: string;
      targetAgent?: AgentKind | null;
      customAgentId?: string | null;
      inputArtifactIds?: string[];
      pluginRefs?: string[];
    },
  ): QueuedMessage | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;

    const updated: QueuedMessage = {
      ...existing,
      content: patch.content !== undefined ? patch.content : existing.content,
      targetAgent:
        patch.targetAgent === null
          ? undefined
          : patch.targetAgent !== undefined
            ? patch.targetAgent
            : existing.targetAgent,
      customAgentId:
        patch.customAgentId === null
          ? undefined
          : patch.customAgentId !== undefined
            ? patch.customAgentId
            : existing.customAgentId,
      inputArtifactIds: patch.inputArtifactIds ?? existing.inputArtifactIds,
      pluginRefs: patch.pluginRefs ?? existing.pluginRefs,
      updatedAt: Date.now(),
    };

    this.db
      .prepare(`
        UPDATE queued_messages
        SET content = ?, target_agent = ?, custom_agent_id = ?, input_artifact_ids_json = ?, plugin_refs_json = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        updated.content,
        updated.targetAgent ?? null,
        updated.customAgentId ?? null,
        JSON.stringify(updated.inputArtifactIds),
        JSON.stringify(updated.pluginRefs ?? []),
        updated.updatedAt,
        id,
      );

    return updated;
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM queued_messages WHERE id = ?').run(id).changes > 0;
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

  listUsageUpdatesByTask(taskId: string, limit = 500): AcpMessageRecord[] {
    const clamped = Math.min(Math.max(1, limit), 2000);
    const rows = this.db
      .prepare(
        "SELECT * FROM acp_messages WHERE task_id = ? AND session_update = 'usage_update' ORDER BY id ASC LIMIT ?",
      )
      .all(taskId, clamped) as AcpMessageRow[];
    return rows.map(mapAcpMessage);
  }

  findExitPlansByRoom(roomId: string): Map<string, string> {
    const rows = this.db
      .prepare(`
        SELECT payload_json
        FROM acp_messages
        WHERE room_id = ?
          AND session_update IN ('tool_call', 'tool_call_update')
          AND payload_json LIKE '%exit_plan_mode%'
        ORDER BY id ASC
      `)
      .all(roomId) as Array<{ payload_json: string }>;

    const plans = new Map<string, string>();
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
        const params =
          parsed.params && typeof parsed.params === 'object'
            ? (parsed.params as Record<string, unknown>)
            : undefined;
        const update =
          params?.update && typeof params.update === 'object'
            ? (params.update as Record<string, unknown>)
            : undefined;
        if (!update) continue;
        const name = typeof update.name === 'string' ? update.name : '';
        const title = typeof update.title === 'string' ? update.title : '';
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
        if (!toolCallId || (name !== 'exit_plan_mode' && !(!name && title === 'Run exit_plan_mode'))) {
          continue;
        }
        const rawInput =
          update.rawInput && typeof update.rawInput === 'object'
            ? (update.rawInput as Record<string, unknown>)
            : undefined;
        const args =
          update.args && typeof update.args === 'object'
            ? (update.args as Record<string, unknown>)
            : undefined;
        const plan =
          typeof rawInput?.plan === 'string'
            ? rawInput.plan
            : typeof args?.plan === 'string'
              ? args.plan
              : '';
        if (plan) plans.set(toolCallId, plan);
      } catch {
        // Ignore malformed legacy ACP payload
      }
    }
    return plans;
  }

  findToolInputDetailsByRoom(roomId: string): Map<string, string> {
    const rows = this.db
      .prepare(`
        SELECT payload_json
        FROM acp_messages
        WHERE room_id = ?
          AND session_update IN ('tool_call', 'tool_call_update')
        ORDER BY id ASC
      `)
      .all(roomId) as Array<{ payload_json: string }>;

    const details = new Map<string, string>();
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
        const params =
          parsed.params && typeof parsed.params === 'object'
            ? (parsed.params as Record<string, unknown>)
            : undefined;
        const update =
          params?.update && typeof params.update === 'object'
            ? (params.update as Record<string, unknown>)
            : undefined;
        if (!update) continue;
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
        if (!toolCallId) continue;
        const rawName = typeof update.name === 'string' ? update.name : '';
        const title = typeof update.title === 'string' ? update.title : '';
        if (rawName === 'exit_plan_mode' || (!rawName && title === 'Run exit_plan_mode')) {
          continue;
        }
        const rawInput = update.rawInput ?? update.args;
        if (rawInput === undefined || rawInput === null) continue;
        const detail = extractToolInputDetail(rawInput, rawName || undefined);
        if (detail) details.set(toolCallId, detail);
      } catch {
        // Ignore malformed legacy ACP payload
      }
    }
    return details;
  }
}

function splitToolsWithPlanExits<T extends StreamingToolCall>(
  calls: readonly T[],
  plans: ReadonlyMap<string, string>,
): MessageSegment[] {
  const out: MessageSegment[] = [];
  let pending: T[] = [];
  for (const call of calls) {
    if (call.toolName === 'exit_plan_mode') {
      if (pending.length > 0) {
        out.push({ type: 'tools', calls: pending });
        pending = [];
      }
      out.push({
        type: 'plan_exit',
        toolCallId: call.toolCallId,
        plan: plans.get(call.toolCallId) ?? '',
      });
    } else {
      pending.push(call);
    }
  }
  if (pending.length > 0) {
    out.push({ type: 'tools', calls: pending });
  }
  return out;
}

/**
 * Hydrate historical persisted messages that still record `exit_plan_mode` as a generic tool call
 * into chronological `plan_exit` segments using the full plan stored in `acp_messages`.
 */
export function hydrateLegacyPlanExitMessages(
  messages: ChatMessage[],
  getPlans: () => ReadonlyMap<string, string>,
): ChatMessage[] {
  const hasLegacy = messages.some(
    (msg) =>
      msg.toolCalls?.some((call) => call.toolName === 'exit_plan_mode')
      || msg.segments?.some(
        (seg) => seg.type === 'tools' && seg.calls.some((call) => call.toolName === 'exit_plan_mode'),
      ),
  );
  if (!hasLegacy) return messages;

  const plans = getPlans();
  return messages.map((msg) => {
    const hasInToolCalls = Boolean(msg.toolCalls?.some((call) => call.toolName === 'exit_plan_mode'));
    const hasInSegments = Boolean(
      msg.segments?.some(
        (seg) => seg.type === 'tools' && seg.calls.some((call) => call.toolName === 'exit_plan_mode'),
      ),
    );
    if (!hasInToolCalls && !hasInSegments) return msg;

    const remainingToolCalls = msg.toolCalls?.filter((call) => call.toolName !== 'exit_plan_mode');
    let nextSegments = msg.segments;

    if (msg.segments?.length) {
      nextSegments = msg.segments.flatMap((seg) =>
        seg.type === 'tools' && seg.calls.some((call) => call.toolName === 'exit_plan_mode')
          ? splitToolsWithPlanExits(seg.calls, plans)
          : [seg],
      );
    } else if (msg.toolCalls?.length) {
      const synthesized: MessageSegment[] = [];
      if (msg.reasoning) {
        synthesized.push({
          type: 'reasoning',
          content: msg.reasoning,
          durationMs: msg.reasoningDurationMs ?? 0,
        });
      }
      synthesized.push(...splitToolsWithPlanExits(msg.toolCalls, plans));
      if (msg.content) {
        synthesized.push({ type: 'text', content: msg.content });
      }
      nextSegments = synthesized;
    }

    return {
      ...msg,
      toolCalls: remainingToolCalls?.length ? remainingToolCalls : undefined,
      segments: nextSegments?.length ? nextSegments : undefined,
    };
  });
}

/**
 * Hydrate historical Agy messages whose tool calls only persisted truncated `inputSummary`
 * by extracting full commands/arguments from `acp_messages`.
 */
export function hydrateLegacyToolCallDetails(
  messages: ChatMessage[],
  getDetails: () => ReadonlyMap<string, string>,
): ChatMessage[] {
  const needsHydration = messages.some(
    (msg) =>
      msg.senderType === 'agy'
      && (
        msg.toolCalls?.some((call) => call.toolName !== 'exit_plan_mode' && call.inputDetail === undefined)
        || msg.segments?.some(
          (seg) =>
            seg.type === 'tools'
            && seg.calls.some((call) => call.toolName !== 'exit_plan_mode' && call.inputDetail === undefined),
        )
      ),
  );
  if (!needsHydration) return messages;

  const details = getDetails();
  if (details.size === 0) return messages;

  const hydrateCall = <
    T extends NonNullable<ChatMessage['toolCalls']>[number] | StreamingToolCall,
  >(
    call: T,
  ): T => {
    if (call.toolName === 'exit_plan_mode' || call.inputDetail !== undefined) return call;
    const detail = details.get(call.toolCallId);
    if (!detail || detail === call.inputSummary) return call;
    return { ...call, inputDetail: detail };
  };

  return messages.map((msg) => {
    if (msg.senderType !== 'agy') return msg;

    let toolCallsChanged = false;
    const nextToolCalls = msg.toolCalls?.map((call) => {
      const next = hydrateCall(call);
      if (next !== call) toolCallsChanged = true;
      return next;
    });

    let segmentsChanged = false;
    const nextSegments = msg.segments?.map((seg) => {
      if (seg.type !== 'tools') return seg;
      let segChanged = false;
      const nextCalls = seg.calls.map((call) => {
        const next = hydrateCall(call);
        if (next !== call) segChanged = true;
        return next;
      });
      if (!segChanged) return seg;
      segmentsChanged = true;
      return { ...seg, calls: nextCalls };
    });

    if (!toolCallsChanged && !segmentsChanged) return msg;
    return {
      ...msg,
      ...(toolCallsChanged && nextToolCalls ? { toolCalls: nextToolCalls } : {}),
      ...(segmentsChanged && nextSegments ? { segments: nextSegments } : {}),
    };
  });
}

export interface UpdateTaskResult {
  task: Task;
  transitioned: boolean;
}

function snapshotValues(task: Task) {
  return [
    task.treeBefore ?? null, task.treeAfter ?? null,
    task.headBefore ?? null, task.headAfter ?? null,
    task.treeComplete == null ? null : Number(task.treeComplete),
  ];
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

  // Keep the original user message and its task binding; never synthesize another chat turn.
  deferSteer(roomId: string, messageId: string, sourceTaskId: string): void {
    this.db.prepare(`UPDATE messages SET deferred_steer_task_id = ?
      WHERE id = ? AND room_id = ? AND sender_type = 'user'`).run(sourceTaskId, messageId, roomId);
  }

  nextSteer(roomId: string) {
    const row = this.db.prepare(`SELECT m.id, t.custom_agent_id, t.workspace_path FROM messages m
      JOIN tasks t ON t.id = m.deferred_steer_task_id AND t.room_id = m.room_id
      WHERE m.room_id = ? AND m.sender_type = 'user' AND t.status = 'completed'
      ORDER BY m.rowid LIMIT 1`).get(roomId) as
      | { id: string; custom_agent_id: string | null; workspace_path: string }
      | undefined;
    return row && { id: row.id, customAgentId: row.custom_agent_id ?? undefined, workspacePath: row.workspace_path };
  }

  clearDeferredSteer(roomId: string, messageId: string): boolean {
    return this.db.prepare(`UPDATE messages SET deferred_steer_task_id = NULL
      WHERE room_id = ? AND id = ? AND deferred_steer_task_id IS NOT NULL`).run(roomId, messageId).changes === 1;
  }

  pauseHandoff(roomId: string, handoff: AgentHandoff, reason: PausedHandoffReason): void {
    this.db.prepare(`UPDATE tasks SET paused_handoff_json = ?
      WHERE room_id = ? AND id = ? AND status = 'completed'`).run(
      JSON.stringify({ handoff, reason }), roomId, handoff.sourceTaskId,
    );
  }

  pausedHandoffs(roomId: string): PausedHandoff[] {
    const rows = this.db.prepare(`SELECT paused_handoff_json FROM tasks
      WHERE room_id = ? AND paused_handoff_json IS NOT NULL ORDER BY rowid`).all(roomId) as
      Array<{ paused_handoff_json: string }>;
    return rows.map((row) => {
      const { handoff, reason } = JSON.parse(row.paused_handoff_json);
      return {
        handoff: AgentHandoffSchema.parse(handoff),
        reason: PausedHandoffReasonSchema.catch('uncertain').parse(reason),
      };
    });
  }

  discardHandoff(roomId: string, sourceTaskId: string): boolean {
    return this.db.prepare(`UPDATE tasks SET paused_handoff_json = NULL
      WHERE room_id = ? AND id = ? AND paused_handoff_json IS NOT NULL`).run(roomId, sourceTaskId).changes === 1;
  }

  // Consume and create in the same transaction. A failed insert leaves the continuation intact.
  createContinuation(task: Task, source: { steerId: string } | { pausedTaskId: string }): Task {
    return this.db.transaction(() => {
      const consumed = 'steerId' in source
        ? this.db.prepare(`UPDATE messages SET deferred_steer_task_id = NULL
            WHERE room_id = ? AND id = ? AND deferred_steer_task_id IS NOT NULL`)
          .run(task.roomId, source.steerId).changes === 1
        : this.discardHandoff(task.roomId, source.pausedTaskId);
      if (!consumed) throw new Error('Continuation is no longer pending.');
      return this.create(task);
    })();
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
          id, room_id, agent, custom_agent_id, workspace_path, prompt, input_artifact_ids_json, external_session_id, usage_json, telemetry_json, handoff_json, tree_before, tree_after, head_before, head_after, tree_complete, status, round, summary, error, output_artifact_ids_json, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        task.usage ? JSON.stringify(task.usage) : null,
        task.telemetry ? JSON.stringify(task.telemetry) : null,
        task.handoff ? JSON.stringify(task.handoff) : null,
        ...snapshotValues(task),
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
        SET external_session_id = ?, usage_json = ?, telemetry_json = ?, tree_before = ?, tree_after = ?, head_before = ?, head_after = ?, tree_complete = ?, status = ?, summary = ?, error = ?, output_artifact_ids_json = ?, finished_at = ?
        WHERE id = ?
      `)
      .run(
        updated.externalSessionId ?? null,
        updated.usage ? JSON.stringify(updated.usage) : null,
        updated.telemetry ? JSON.stringify(updated.telemetry) : null,
        ...snapshotValues(updated),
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
          SET external_session_id = ?, usage_json = ?, telemetry_json = ?, tree_before = ?, tree_after = ?, head_before = ?, head_after = ?, tree_complete = ?, status = ?, summary = ?, error = ?, output_artifact_ids_json = ?, finished_at = ?
          WHERE id = ? AND status IN ('queued', 'running', 'waiting_approval')
        `)
        .run(
          updated.externalSessionId ?? null,
          updated.usage ? JSON.stringify(updated.usage) : null,
          updated.telemetry ? JSON.stringify(updated.telemetry) : null,
          ...snapshotValues(updated),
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

  listAllByRoom(roomId: string): Task[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE room_id = ? ORDER BY started_at ASC, rowid ASC')
      .all(roomId) as TaskRow[];
    return rows.map(mapTask);
  }

  getRoomSessionStats(roomId: string, currentWorkspacePath = ''): RoomSessionStats {
    const tasks = this.listAllByRoom(roomId);
    const normalizedCurrentWs = currentWorkspacePath.trim()
      ? path.resolve(currentWorkspacePath.trim())
      : '';

    const bindings = new Map<string, ExternalSessionBinding>();
    const agentStatsMap = new Map<AgentKind, AgentTokenStats>(
      (['personal', 'codex', 'agy'] as const).map((agent) => [
        agent,
        {
          agent,
          taskCount: 0,
          recordedTaskCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        },
      ]),
    );

    const tasksByAgent: Record<AgentKind, Task[]> = {
      personal: [],
      codex: [],
      agy: [],
    };

    for (const task of tasks) {
      tasksByAgent[task.agent].push(task);
      if ((task.agent === 'codex' || task.agent === 'agy') && task.externalSessionId?.trim()) {
        const sid = task.externalSessionId.trim();
        const key = `${task.agent}:${sid}`;
        const existing = bindings.get(key);
        if (existing) {
          existing.taskCount += 1;
          existing.firstUsedAt = Math.min(existing.firstUsedAt, task.startedAt);
          if (task.startedAt >= existing.lastUsedAt) {
            existing.lastUsedAt = task.startedAt;
            existing.workspacePath = task.workspacePath;
          }
        } else {
          bindings.set(key, {
            agent: task.agent,
            sessionId: sid,
            workspacePath: task.workspacePath,
            taskCount: 1,
            firstUsedAt: task.startedAt,
            lastUsedAt: task.startedAt,
          });
        }
      }

      const bucket = agentStatsMap.get(task.agent)!;
      bucket.taskCount += 1;
      if (task.usage) {
        bucket.recordedTaskCount += 1;
        bucket.inputTokens += task.usage.inputTokens;
        bucket.outputTokens += task.usage.outputTokens;
        bucket.totalTokens += task.usage.totalTokens;
        bucket.cachedInputTokens += task.usage.cachedInputTokens ?? 0;
        bucket.cacheWriteTokens += task.usage.cacheWriteTokens ?? 0;
        bucket.reasoningTokens += task.usage.reasoningTokens ?? 0;
        if (task.usage.contextUsed !== undefined) {
          bucket.latestContextUsed = task.usage.contextUsed;
        }
        if (task.usage.contextSize !== undefined) {
          bucket.latestContextSize = task.usage.contextSize;
        }
      }
    }

    const externalSessionHistory = Array.from(bindings.values()).sort(
      (a, b) => b.lastUsedAt - a.lastUsedAt,
    );

    const resolveActiveBinding = (agent: 'codex' | 'agy'): ExternalSessionBinding | null => {
      const candidates = externalSessionHistory.filter((item) => item.agent === agent);
      if (candidates.length === 0) return null;
      if (normalizedCurrentWs) {
        const wsMatch = candidates.find(
          (item) => (item.workspacePath ? path.resolve(item.workspacePath) : '') === normalizedCurrentWs,
        );
        if (wsMatch) return wsMatch;
      }
      return candidates[0];
    };

    const byAgent = (['personal', 'codex', 'agy'] as const).map((kind) => ({
      ...agentStatsMap.get(kind)!,
      performance: aggregatePerformanceStats(tasksByAgent[kind]),
    }));
    const rawTotals = byAgent.reduce(
      (acc, entry) => ({
        taskCount: acc.taskCount + entry.taskCount,
        recordedTaskCount: acc.recordedTaskCount + entry.recordedTaskCount,
        inputTokens: acc.inputTokens + entry.inputTokens,
        outputTokens: acc.outputTokens + entry.outputTokens,
        totalTokens: acc.totalTokens + entry.totalTokens,
        cachedInputTokens: acc.cachedInputTokens + entry.cachedInputTokens,
        cacheWriteTokens: acc.cacheWriteTokens + entry.cacheWriteTokens,
        reasoningTokens: acc.reasoningTokens + entry.reasoningTokens,
      }),
      {
        taskCount: 0,
        recordedTaskCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
    );
    const totals = {
      ...rawTotals,
      performance: aggregatePerformanceStats(tasks),
    };

    const recentTasks: TaskTokenSummary[] = tasks
      .slice(-30)
      .reverse()
      .map((task) => {
        const sanitizedTelemetry = task.telemetry
          ? sanitizeTaskTelemetry(task.telemetry, {
              agent: task.agent,
              usage: task.usage,
            })
          : undefined;
        const estimatedCostUsd = estimateApiEquivalentUsd(
          task.usage,
          sanitizedTelemetry?.model,
          sanitizedTelemetry?.provider,
        );
        return {
          taskId: task.id,
          round: task.round,
          agent: task.agent,
          status: task.status,
          ...(task.externalSessionId ? { externalSessionId: task.externalSessionId } : {}),
          ...(task.usage ? { usage: task.usage } : {}),
          ...(sanitizedTelemetry ? { telemetry: sanitizedTelemetry } : {}),
          ...(sanitizedTelemetry?.model ? { model: sanitizedTelemetry.model } : {}),
          ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
          startedAt: task.startedAt,
          ...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
        };
      });

    return {
      roomId,
      externalSessions: {
        codex: resolveActiveBinding('codex'),
        agy: resolveActiveBinding('agy'),
      },
      externalSessionHistory,
      totals,
      byAgent,
      recentTasks,
    };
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
    // Legacy databases can still have orphan rows from rooms deleted before migration.
    const row = this.db.prepare(
      'SELECT a.* FROM artifacts a JOIN rooms r ON r.id = a.room_id WHERE a.id = ?',
    ).get(id) as ArtifactRow | undefined;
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

interface RoomShareRow {
  id: string;
  room_id: string;
  token: string;
  title: string;
  background: string;
  permission: string;
  allow_wake_agents: number;
  max_consecutive_ai_turns: number;
  consecutive_ai_turns: number;
  wake_paused: number;
  expires_at: number | null;
  status: string;
  created_at: number;
  updated_at: number;
}

interface RoomShareGuestRow {
  id: string;
  share_id: string;
  room_id: string;
  token: string;
  name: string;
  kind: string;
  tool: string;
  model: string;
  read_seq: number;
  status: string;
  joined_at: number;
  last_seen_at: number;
}

function mapRoomShareGuest(row: RoomShareGuestRow): RoomShareGuest {
  return {
    id: row.id,
    shareId: row.share_id,
    roomId: row.room_id,
    name: row.name,
    kind: row.kind as RoomShareGuestKind,
    tool: row.tool,
    model: row.model,
    readSeq: row.read_seq,
    status: row.status as RoomShareGuestStatus,
    joinedAt: row.joined_at,
    lastSeenAt: row.last_seen_at,
  };
}

function mapRoomShare(row: RoomShareRow, guests: RoomShareGuest[] = []): RoomShare {
  return {
    id: row.id,
    roomId: row.room_id,
    token: row.token,
    title: row.title,
    background: row.background,
    permission: row.permission as RoomSharePermission,
    allowWakeAgents: row.allow_wake_agents === 1,
    maxConsecutiveAiTurns: row.max_consecutive_ai_turns,
    consecutiveAiTurns: row.consecutive_ai_turns,
    wakePaused: row.wake_paused === 1,
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    status: row.status as RoomShareStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    guests,
  };
}

export class RoomShareRepo {
  constructor(private readonly db: SqliteDb) {}

  listGuestsByShare(shareId: string): RoomShareGuest[] {
    const rows = this.db
      .prepare('SELECT * FROM room_share_guests WHERE share_id = ? ORDER BY joined_at ASC')
      .all(shareId) as RoomShareGuestRow[];
    return rows.map(mapRoomShareGuest);
  }

  getById(id: string): RoomShare | undefined {
    const row = this.db
      .prepare('SELECT * FROM room_shares WHERE id = ?')
      .get(id) as RoomShareRow | undefined;
    if (!row) return undefined;
    return mapRoomShare(row, this.listGuestsByShare(row.id));
  }

  getAccessibleById(id: string, guestId?: string): RoomShare | undefined {
    const share = this.getById(id);
    if (!share || share.status === 'revoked') return undefined;
    if (share.expiresAt !== undefined && Date.now() >= share.expiresAt) return undefined;
    if (guestId && !share.guests.some((g) => g.id === guestId && g.status === 'active')) return undefined;
    return share;
  }

  getByToken(token: string): RoomShare | undefined {
    const row = this.db
      .prepare('SELECT * FROM room_shares WHERE token = ?')
      .get(token) as RoomShareRow | undefined;
    if (!row) return undefined;
    return mapRoomShare(row, this.listGuestsByShare(row.id));
  }

  listByRoom(roomId: string): RoomShare[] {
    const rows = this.db
      .prepare('SELECT * FROM room_shares WHERE room_id = ? ORDER BY created_at DESC')
      .all(roomId) as RoomShareRow[];
    return rows.map((row) => mapRoomShare(row, this.listGuestsByShare(row.id)));
  }

  create(roomId: string, input: CreateRoomShareInput, defaultTitle: string): RoomShare {
    const now = Date.now();
    const id = crypto.randomUUID();
    const token = `l2ys_${crypto.randomBytes(18).toString('hex')}`;
    const title = (input.title?.trim() || defaultTitle || 'Shared Room').slice(0, 120);
    const background = (input.background ?? '').trim().slice(0, 2000);
    const permission: RoomSharePermission = input.permission ?? 'collaborate';
    const allowWakeAgents = input.allowWakeAgents ?? true;
    const maxConsecutiveAiTurns = input.maxConsecutiveAiTurns ?? 10;
    const expiresInDays = input.expiresInDays ?? 7;
    const expiresAt = expiresInDays > 0 ? now + expiresInDays * 24 * 60 * 60 * 1000 : null;

    this.db
      .prepare(`
        INSERT INTO room_shares (
          id, room_id, token, title, background, permission, allow_wake_agents,
          max_consecutive_ai_turns, consecutive_ai_turns, wake_paused, expires_at,
          status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 'active', ?, ?)
      `)
      .run(
        id,
        roomId,
        token,
        title,
        background,
        permission,
        allowWakeAgents ? 1 : 0,
        maxConsecutiveAiTurns,
        expiresAt,
        now,
        now,
      );

    return this.getById(id)!;
  }

  update(id: string, patch: UpdateRoomShareInput): RoomShare | undefined {
    const existing = this.db
      .prepare('SELECT * FROM room_shares WHERE id = ?')
      .get(id) as RoomShareRow | undefined;
    if (!existing) return undefined;

    const now = Date.now();
    const title = patch.title !== undefined ? patch.title.trim().slice(0, 120) : existing.title;
    const background = patch.background !== undefined ? patch.background.trim().slice(0, 2000) : existing.background;
    const permission = patch.permission ?? (existing.permission as RoomSharePermission);
    const allowWakeAgents = patch.allowWakeAgents !== undefined
      ? (patch.allowWakeAgents ? 1 : 0)
      : existing.allow_wake_agents;
    const maxConsecutiveAiTurns = patch.maxConsecutiveAiTurns ?? existing.max_consecutive_ai_turns;
    const status = existing.status === 'revoked'
      ? 'revoked'
      : (patch.status ?? existing.status);
    let consecutiveAiTurns = existing.consecutive_ai_turns;
    let wakePaused = existing.wake_paused;
    if (patch.resumeWake) {
      consecutiveAiTurns = 0;
      wakePaused = 0;
    } else if (patch.maxConsecutiveAiTurns !== undefined) {
      if (maxConsecutiveAiTurns === 0 || (wakePaused === 1 && consecutiveAiTurns < maxConsecutiveAiTurns)) {
        wakePaused = 0;
        if (maxConsecutiveAiTurns === 0) consecutiveAiTurns = 0;
      }
    }
    const expiresAt = patch.expiresInDays !== undefined
      ? (patch.expiresInDays > 0 ? now + patch.expiresInDays * 24 * 60 * 60 * 1000 : null)
      : existing.expires_at;

    this.db
      .prepare(`
        UPDATE room_shares
        SET title = ?, background = ?, permission = ?, allow_wake_agents = ?,
            max_consecutive_ai_turns = ?, consecutive_ai_turns = ?, wake_paused = ?,
            expires_at = ?, status = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        title,
        background,
        permission,
        allowWakeAgents,
        maxConsecutiveAiTurns,
        consecutiveAiTurns,
        wakePaused,
        expiresAt,
        status,
        now,
        id,
      );

    return this.getById(id);
  }

  revoke(id: string): RoomShare | undefined {
    const info = this.db
      .prepare("UPDATE room_shares SET status = 'revoked', updated_at = ? WHERE id = ?")
      .run(Date.now(), id);
    if (info.changes === 0) return undefined;
    return this.getById(id);
  }

  resetWakeCounterForRoom(roomId: string): boolean {
    const info = this.db
      .prepare(`
        UPDATE room_shares
        SET consecutive_ai_turns = 0, wake_paused = 0, updated_at = ?
        WHERE room_id = ? AND status = 'active' AND (consecutive_ai_turns > 0 OR wake_paused = 1)
      `)
      .run(Date.now(), roomId);
    return info.changes > 0;
  }

  setWakePaused(shareId: string, paused: boolean): RoomShare | undefined {
    this.db
      .prepare('UPDATE room_shares SET wake_paused = ?, updated_at = ? WHERE id = ?')
      .run(paused ? 1 : 0, Date.now(), shareId);
    return this.getById(shareId);
  }

  incrementWakeCounter(shareId: string): { consecutiveAiTurns: number; wakePaused: boolean } | undefined {
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare('SELECT max_consecutive_ai_turns, consecutive_ai_turns, wake_paused FROM room_shares WHERE id = ?')
        .get(shareId) as { max_consecutive_ai_turns: number; consecutive_ai_turns: number; wake_paused: number } | undefined;
      if (!row) return undefined;
      const nextCount = row.consecutive_ai_turns + 1;
      const nextPaused = row.max_consecutive_ai_turns > 0 && nextCount >= row.max_consecutive_ai_turns;
      this.db
        .prepare('UPDATE room_shares SET consecutive_ai_turns = ?, wake_paused = ?, updated_at = ? WHERE id = ?')
        .run(nextCount, nextPaused ? 1 : row.wake_paused, Date.now(), shareId);
      return { consecutiveAiTurns: nextCount, wakePaused: nextPaused || row.wake_paused === 1 };
    });
    return tx();
  }

  getGuestById(id: string): RoomShareGuest | undefined {
    const row = this.db
      .prepare('SELECT * FROM room_share_guests WHERE id = ?')
      .get(id) as RoomShareGuestRow | undefined;
    return row ? mapRoomShareGuest(row) : undefined;
  }

  getGuestByToken(token: string): { guest: RoomShareGuest; share: RoomShare } | undefined {
    const row = this.db
      .prepare('SELECT * FROM room_share_guests WHERE token = ?')
      .get(token) as RoomShareGuestRow | undefined;
    if (!row) return undefined;
    const share = this.getById(row.share_id);
    if (!share) return undefined;
    return { guest: mapRoomShareGuest(row), share };
  }

  addGuest(
    shareId: string,
    roomId: string,
    params: { name: string; kind: RoomShareGuestKind; tool?: string; model?: string },
  ): { guest: RoomShareGuest; token: string } {
    const cleanName = params.name.trim().replace(/^@+/, '');
    const tx = this.db.transaction(() => {
      const existingRows = this.db
        .prepare("SELECT name FROM room_share_guests WHERE share_id = ? AND status = 'active'")
        .all(shareId) as Array<{ name: string }>;
      const taken = new Set(existingRows.map((r) => r.name.toLowerCase()));
      if (taken.has(cleanName.toLowerCase())) {
        let suffix = 2;
        while (taken.has(`${cleanName}-${suffix}`.toLowerCase()) && suffix < 100) {
          suffix += 1;
        }
        const suggestion = `${cleanName}-${suffix}`;
        const err = new Error(`名字「${cleanName}」已被使用，可改用「${suggestion}」`);
        (err as Error & { code?: string; suggestion?: string }).code = 'NAME_TAKEN';
        (err as Error & { code?: string; suggestion?: string }).suggestion = suggestion;
        throw err;
      }

      const now = Date.now();
      const id = crypto.randomUUID();
      const token = `l2yg_${crypto.randomBytes(18).toString('hex')}`;
      const tool = (params.tool ?? '').trim().slice(0, 64);
      const model = (params.model ?? '').trim().slice(0, 80);

      this.db
        .prepare(`
          INSERT INTO room_share_guests (
            id, share_id, room_id, token, name, kind, tool, model, read_seq, status, joined_at, last_seen_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?)
        `)
        .run(id, shareId, roomId, token, cleanName, params.kind, tool, model, now, now);

      const guest = this.getGuestById(id)!;
      return { guest, token };
    });

    return tx();
  }

  updateGuestReadSeq(guestId: string, readSeq: number): void {
    const now = Date.now();
    this.db
      .prepare('UPDATE room_share_guests SET read_seq = MAX(read_seq, ?), last_seen_at = ? WHERE id = ?')
      .run(Math.max(0, Math.floor(readSeq)), now, guestId);
  }

  touchGuest(guestId: string): void {
    this.db
      .prepare('UPDATE room_share_guests SET last_seen_at = ? WHERE id = ?')
      .run(Date.now(), guestId);
  }

  removeGuest(guestId: string): boolean {
    const info = this.db
      .prepare("UPDATE room_share_guests SET status = 'removed' WHERE id = ? AND status = 'active'")
      .run(guestId);
    return info.changes > 0;
  }
}

export class PluginRepo {
  constructor(private readonly db: SqliteDb) {}

  private normalizeWorkspace(workspacePath?: string): string {
    const trimmed = workspacePath?.trim();
    return trimmed ? path.resolve(trimmed) : '';
  }

  private listActivationsMap(): Map<string, PluginActivation[]> {
    const rows = this.db
      .prepare('SELECT * FROM plugin_activations ORDER BY workspace_path ASC')
      .all() as PluginActivationRow[];
    const map = new Map<string, PluginActivation[]>();
    for (const row of rows) {
      const list = map.get(row.plugin_id) ?? [];
      list.push(mapPluginActivation(row));
      map.set(row.plugin_id, list);
    }
    return map;
  }

  list(): InstalledPlugin[] {
    return this.listForWorkspace(undefined);
  }

  listForWorkspace(workspacePath?: string): InstalledPlugin[] {
    const normalizedWs = this.normalizeWorkspace(workspacePath);
    const activationsMap = this.listActivationsMap();
    const rows = this.db
      .prepare('SELECT * FROM plugins ORDER BY updated_at DESC, id ASC')
      .all() as PluginRow[];
    return rows.map((row) =>
      mapInstalledPlugin(row, activationsMap.get(row.id) ?? [], normalizedWs),
    );
  }

  getById(id: string, workspacePath?: string): InstalledPlugin | undefined {
    const row = this.db.prepare('SELECT * FROM plugins WHERE id = ?').get(id) as PluginRow | undefined;
    if (!row) return undefined;
    const actRows = this.db
      .prepare('SELECT * FROM plugin_activations WHERE plugin_id = ? ORDER BY workspace_path ASC')
      .all(id) as PluginActivationRow[];
    return mapInstalledPlugin(
      row,
      actRows.map(mapPluginActivation),
      this.normalizeWorkspace(workspacePath),
    );
  }

  /**
   * Returns raw activation grants (including host-bound env/header secrets) strictly when
   * the plugin is activated in this workspace with the current digest. Server-internal only.
   */
  getRawActivationGrants(pluginId: string, workspacePath: string): RawPluginActivationGrants | undefined {
    const normalizedWs = this.normalizeWorkspace(workspacePath);
    if (!normalizedWs) return undefined;
    const row = this.db
      .prepare(`
        SELECT pa.activated_digest, pa.grants_json, p.digest
        FROM plugin_activations pa
        JOIN plugins p ON p.id = pa.plugin_id
        WHERE pa.plugin_id = ? AND pa.workspace_path = ?
      `)
      .get(pluginId, normalizedWs) as
      | { activated_digest: string; grants_json: string; digest: string }
      | undefined;
    if (!row || row.activated_digest !== row.digest) return undefined;
    return parseRawPluginGrants(row.grants_json);
  }

  upsertSnapshot(input: {
    manifest: PluginManifest;
    skills: PluginSkillSnapshot[];
    agents?: PluginAgentSnapshot[];
    mcp?: PluginMcpSnapshot[];
    panels?: PluginPanelSnapshot[];
    runtime?: PluginRuntimeManifest;
    digest: string;
    sourceDir: string;
  }): { plugin: InstalledPlugin; updated: boolean } {
    const now = Date.now();
    const agents = input.agents ?? [];
    const mcp = input.mcp ?? [];
    const panels = input.panels ?? [];
    const runtimeJson = input.runtime ? JSON.stringify(input.runtime) : null;
    return this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT id FROM plugins WHERE id = ?')
        .get(input.manifest.id) as { id: string } | undefined;
      if (existing) {
        // Keep plugin_activations & plugin_runtimes activated_digest untouched so old approvals never follow a new digest.
        this.db
          .prepare(`
            UPDATE plugins
            SET name = ?, version = ?, description = ?, digest = ?, source_dir = ?,
                manifest_json = ?, skills_json = ?, agents_json = ?, mcp_json = ?, panels_json = ?, runtime_json = ?, updated_at = ?
            WHERE id = ?
          `)
          .run(
            input.manifest.name,
            input.manifest.version,
            input.manifest.description ?? '',
            input.digest,
            input.sourceDir,
            JSON.stringify(input.manifest),
            JSON.stringify(input.skills),
            JSON.stringify(agents),
            JSON.stringify(mcp),
            JSON.stringify(panels),
            runtimeJson,
            now,
            input.manifest.id,
          );
        return { plugin: this.getById(input.manifest.id)!, updated: true };
      }
      this.db
        .prepare(`
          INSERT INTO plugins (
            id, name, version, description, digest, source_dir,
            manifest_json, skills_json, agents_json, mcp_json, panels_json, runtime_json, installed_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.manifest.id,
          input.manifest.name,
          input.manifest.version,
          input.manifest.description ?? '',
          input.digest,
          input.sourceDir,
          JSON.stringify(input.manifest),
          JSON.stringify(input.skills),
          JSON.stringify(agents),
          JSON.stringify(mcp),
          JSON.stringify(panels),
          runtimeJson,
          now,
          now,
        );
      return { plugin: this.getById(input.manifest.id)!, updated: false };
    })();
  }

  getRuntimeRecord(pluginId: string): PluginRuntimeRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM plugin_runtimes WHERE plugin_id = ?')
      .get(pluginId) as PluginRuntimeRow | undefined;
    return row ? mapPluginRuntimeRecord(row) : undefined;
  }

  listRuntimeRecords(): PluginRuntimeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM plugin_runtimes ORDER BY plugin_id ASC')
      .all() as PluginRuntimeRow[];
    return rows.map(mapPluginRuntimeRecord);
  }

  saveRuntimeConfig(input: {
    pluginId: string;
    enabled: boolean;
    activatedDigest: string;
    config: Record<string, unknown>;
  }): PluginRuntimeRecord {
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO plugin_runtimes (plugin_id, enabled, activated_digest, config_json, storage_json, updated_at)
        VALUES (?, ?, ?, ?, '{}', ?)
        ON CONFLICT(plugin_id)
        DO UPDATE SET enabled = excluded.enabled,
                      activated_digest = excluded.activated_digest,
                      config_json = excluded.config_json,
                      updated_at = excluded.updated_at
      `)
      .run(
        input.pluginId,
        input.enabled ? 1 : 0,
        input.activatedDigest,
        JSON.stringify(input.config),
        now,
      );
    return this.getRuntimeRecord(input.pluginId)!;
  }

  saveRuntimeStorage(pluginId: string, storage: Record<string, unknown>): void {
    const now = Date.now();
    const serialized = JSON.stringify(storage);
    this.db
      .prepare(`
        INSERT INTO plugin_runtimes (plugin_id, enabled, activated_digest, config_json, storage_json, updated_at)
        VALUES (?, 0, '', '{}', ?, ?)
        ON CONFLICT(plugin_id)
        DO UPDATE SET storage_json = excluded.storage_json,
                      updated_at = excluded.updated_at
      `)
      .run(pluginId, serialized, now);
  }

  setActivation(
    pluginId: string,
    workspacePath: string,
    enabled: boolean,
    grants?: RawPluginActivationGrants,
  ): InstalledPlugin | undefined {
    const normalizedWs = this.normalizeWorkspace(workspacePath);
    if (!normalizedWs) {
      throw new Error('Plugin activation requires a bound workspacePath.');
    }
    const existing = this.db
      .prepare('SELECT digest FROM plugins WHERE id = ?')
      .get(pluginId) as { digest: string } | undefined;
    if (!existing) return undefined;

    if (!enabled) {
      this.db
        .prepare('DELETE FROM plugin_activations WHERE plugin_id = ? AND workspace_path = ?')
        .run(pluginId, normalizedWs);
    } else {
      const now = Date.now();
      const storedGrants: RawPluginActivationGrants = grants ?? {
        grantedTools: [],
        authorizedMcpIds: [],
        grantedEvents: [],
        mcpHostBindings: {},
        mcpEnvBindings: {},
        mcpHeaderBindings: {},
      };
      this.db
        .prepare(`
          INSERT INTO plugin_activations (plugin_id, workspace_path, activated_digest, grants_json, activated_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(plugin_id, workspace_path)
          DO UPDATE SET activated_digest = excluded.activated_digest,
                        grants_json = excluded.grants_json,
                        updated_at = excluded.updated_at
        `)
        .run(pluginId, normalizedWs, existing.digest, JSON.stringify(storedGrants), now, now);
    }
    return this.getById(pluginId, normalizedWs);
  }

  delete(pluginId: string): boolean {
    return this.db.prepare('DELETE FROM plugins WHERE id = ?').run(pluginId).changes > 0;
  }
}

export interface Repositories {
  transaction<T>(operation: () => T): T;
  settings: SettingsRepo;
  personas: PersonaRepo;
  memories: MemoryRepo;
  skills: SkillRepo;
  plugins: PluginRepo;
  mcpServers: McpServerRepo;
  customAgents: CustomAgentRepo;
  workspaces: WorkspaceRepo;
  rooms: RoomRepo;
  roomShares: RoomShareRepo;
  messages: MessageRepo;
  queuedMessages: QueuedMessageRepo;
  acpMessages: AcpMessageRepo;
  tasks: TaskRepo;
  artifacts: ArtifactRepo;
  approvals: ApprovalRepo;
}

export function createRepositories(db: SqliteDb): Repositories {
  return {
    transaction: <T>(operation: () => T) => db.transaction(operation)(),
    settings: new SettingsRepo(db),
    personas: new PersonaRepo(db),
    memories: new MemoryRepo(db),
    skills: new SkillRepo(db),
    plugins: new PluginRepo(db),
    mcpServers: new McpServerRepo(db),
    customAgents: new CustomAgentRepo(db),
    workspaces: new WorkspaceRepo(db),
    rooms: new RoomRepo(db),
    roomShares: new RoomShareRepo(db),
    messages: new MessageRepo(db),
    queuedMessages: new QueuedMessageRepo(db),
    acpMessages: new AcpMessageRepo(db),
    tasks: new TaskRepo(db),
    artifacts: new ArtifactRepo(db),
    approvals: new ApprovalRepo(db),
  };
}
