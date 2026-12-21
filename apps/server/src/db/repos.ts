import type { SqliteDb } from './sqlite.js';
import { CustomAgentRepo, McpServerRepo } from './repos/mcp-custom-agent.js';
import { MemoryRepo, SkillRepo } from './repos/memory-skill.js';
import {
  AcpMessageRepo,
  MAX_MESSAGE_PAGE_SIZE,
  MessageRepo,
  QueuedMessageRepo,
} from './repos/messages-queue.js';
import {
  PersonaRepo,
  RoomRepo,
  SettingsRepo,
  WorkspaceRepo,
} from './repos/persona-workspace-room.js';
import { PluginRepo } from './repos/plugins.js';
import { RoomShareRepo } from './repos/shares.js';
import {
  ApprovalRepo,
  ArtifactRepo,
  TaskRepo,
} from './repos/tasks-artifacts-approvals.js';

export {
  hydrateLegacyPlanExitMessages,
  hydrateLegacyToolCallDetails,
  hydrateSubagentToolCallOrigins,
} from './repos/legacy-hydration.js';
export { CustomAgentRepo, McpServerRepo } from './repos/mcp-custom-agent.js';
export { MemoryRepo, SkillRepo } from './repos/memory-skill.js';
export {
  AcpMessageRepo,
  MAX_MESSAGE_PAGE_SIZE,
  MessageRepo,
  QueuedMessageRepo,
} from './repos/messages-queue.js';
export {
  PersonaRepo,
  RoomRepo,
  SettingsRepo,
  WorkspaceRepo,
} from './repos/persona-workspace-room.js';
export {
  maskPluginRuntimeConfig,
  mergePluginRuntimeConfig,
} from './repos/plugin-mappers.js';
export { PluginRepo } from './repos/plugins.js';
export {
  isDefaultRoomTitle,
  type PluginRuntimeRecord,
  type RawPluginActivationGrants,
  type RoomTitleSource,
} from './repos/row-types.js';
export { RoomShareRepo } from './repos/shares.js';
export {
  ApprovalRepo,
  ArtifactRepo,
  TaskRepo,
  type ResolveApprovalResult,
  type UpdateTaskResult,
} from './repos/tasks-artifacts-approvals.js';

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
