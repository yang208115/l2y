import path from 'node:path';
import type { MemoryScope, PluginActivationGrantsInput } from '@l2y/shared';

export interface PersonaRow {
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

export interface SkillRow {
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

export interface McpServerRow {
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

export interface CustomAgentRow {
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

export interface MemoryRow {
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

export interface RoomRow {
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

export interface WorkspaceRow {
  path: string;
  created_at: number;
  updated_at: number;
}

export interface MessageRow {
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

export interface QueuedMessageRow {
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

export interface PluginRow {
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

export interface PluginRuntimeRow {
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

export interface PluginActivationRow {
  plugin_id: string;
  workspace_path: string;
  activated_digest: string;
  grants_json: string;
  activated_at: number;
  updated_at: number;
}

/** Server-internal plugin activation grants containing raw host-bound env/header values. */
export type RawPluginActivationGrants = PluginActivationGrantsInput;

export interface AcpMessageRow {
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

export interface TaskRow {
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

export interface ArtifactRow {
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

export interface ApprovalRow {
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

export interface RoomShareRow {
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

export interface RoomShareGuestRow {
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

export function parseOptionalStringArray(raw: string | null): string[] | undefined {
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

export function normalizeMemoryWorkspacePath(scope: MemoryScope, workspacePath?: string): string {
  if (scope === 'global') return '';
  const trimmed = workspacePath?.trim();
  return trimmed ? path.resolve(trimmed) : '';
}

export function escapeLikePattern(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

export function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT';
}
