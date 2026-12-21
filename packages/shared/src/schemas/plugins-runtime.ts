import { z } from 'zod';
import { AgentKindSchema, TaskStatusSchema } from './common.js';
import {
  CustomAgentSchema,
  McpServerSchema,
  SkillSchema,
} from './skills-mcp-agents.js';
import {
  PluginAgentSnapshotSchema,
  PluginEventTopicSchema,
  PluginIdSchema,
  PluginManifestSchema,
  PluginMcpSnapshotSchema,
  PluginPanelSnapshotSchema,
  PluginRuntimeManifestSchema,
  PluginSkillSnapshotSchema,
  PluginVersionSchema,
  ResolvedPluginPanelSchema,
} from './plugins-manifest.js';

export const PluginRuntimeStatusSchema = z.enum(['stopped', 'starting', 'running', 'error']);

export const PluginRuntimeLogLevelSchema = z.enum(['debug', 'info', 'warn', 'error']);

export const PluginRuntimeLogEntrySchema = z.object({
  id: z.number().int().positive(),
  timestamp: z.number().int().nonnegative(),
  level: PluginRuntimeLogLevelSchema,
  message: z.string(),
  detail: z.string().optional(),
});

export const PluginRuntimeStateSchema = z.object({
  enabled: z.boolean(),
  status: PluginRuntimeStatusSchema,
  needsReauthorization: z.boolean().default(false),
  config: z.record(z.string(), z.unknown()).default({}),
  secretKeysSet: z.array(z.string()).default([]),
  startedAt: z.number().int().nonnegative().optional(),
  lastError: z.string().optional(),
  meta: z.record(z.string(), z.unknown()).default({}),
  httpBasePath: z.string().optional(),
  wsBasePath: z.string().optional(),
  uiEntryUrl: z.string().optional(),
});

export const UpdatePluginRuntimeInputSchema = z.object({
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  clearSecretKeys: z.array(z.string().min(1)).optional(),
});

export const PluginIngressConfigSourceSchema = z.enum(['local', 'env', 'default']);

export const PluginIngressStatusSchema = z.object({
  enabled: z.boolean(),
  running: z.boolean(),
  host: z.string(),
  port: z.number().int().min(1).max(65535),
  source: PluginIngressConfigSourceSchema,
  listeningAddress: z.string().optional(),
  listeningPort: z.number().int().min(1).max(65535).optional(),
  reachableHosts: z.array(z.string()).default([]),
  lastError: z.string().optional(),
});

export const UpdatePluginIngressInputSchema = z.object({
  enabled: z.boolean().optional(),
  host: z.string().trim().min(1).max(255).optional(),
  port: z.number().int().min(1).max(65535).optional(),
});

export const PluginSessionMessageSchema = z.object({
  role: z.enum(['user', 'assistant', 'system', 'tool']),
  text: z.string(),
  imageCount: z.number().int().nonnegative().default(0),
});

export const PluginSessionSummarySchema = z.object({
  sessionKey: z.string(),
  messageCount: z.number().int().nonnegative(),
  lastText: z.string(),
  updatedAt: z.number().int().nonnegative(),
});

export const PluginTaskTimingSummarySchema = z.object({
  status: TaskStatusSchema,
  startedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative(),
  modelTimeMs: z.number().int().nonnegative().optional(),
  decodeTimeMs: z.number().int().nonnegative().optional(),
  toolTimeMs: z.number().int().nonnegative().optional(),
  approvalWaitMs: z.number().int().nonnegative().optional(),
  firstTokenMs: z.number().int().nonnegative().optional(),
  stepCount: z.number().int().nonnegative().optional(),
});

export const PluginTaskUsageSummarySchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  latestSpeedTokPerSec: z.number().nonnegative().optional(),
  peakSpeedTokPerSec: z.number().nonnegative().optional(),
  model: z.string().optional(),
});

export const PluginRoomTaskEntrySchema = z.object({
  taskId: z.string().min(1),
  agent: AgentKindSchema,
  round: z.number().int().nonnegative(),
  lifecycle: PluginTaskTimingSummarySchema.optional(),
  usage: PluginTaskUsageSummarySchema.optional(),
});

export const PluginRoomTaskStatsSnapshotSchema = z.object({
  roomId: z.string().min(1),
  generatedAt: z.number().int().nonnegative(),
  grantedEvents: z.array(PluginEventTopicSchema),
  totals: z.object({
    taskCount: z.number().int().nonnegative(),
    activeCount: z.number().int().nonnegative().optional(),
    completedCount: z.number().int().nonnegative().optional(),
    failedCount: z.number().int().nonnegative().optional(),
    cancelledCount: z.number().int().nonnegative().optional(),
    totalDurationMs: z.number().int().nonnegative().optional(),
    totalModelTimeMs: z.number().int().nonnegative().optional(),
    totalToolTimeMs: z.number().int().nonnegative().optional(),
    totalApprovalWaitMs: z.number().int().nonnegative().optional(),
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative().optional(),
    cachedInputTokens: z.number().int().nonnegative().optional(),
  }),
  tasks: z.array(PluginRoomTaskEntrySchema),
});

export const PluginRoomEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('snapshot'),
    roomId: z.string().min(1),
    timestamp: z.number().int().nonnegative(),
    snapshot: PluginRoomTaskStatsSnapshotSchema,
  }),
  z.object({
    type: z.literal('task_lifecycle'),
    roomId: z.string().min(1),
    timestamp: z.number().int().nonnegative(),
    taskId: z.string().min(1),
    agent: AgentKindSchema,
    round: z.number().int().nonnegative(),
    lifecycle: PluginTaskTimingSummarySchema,
  }),
  z.object({
    type: z.literal('task_usage'),
    roomId: z.string().min(1),
    timestamp: z.number().int().nonnegative(),
    taskId: z.string().min(1),
    agent: AgentKindSchema,
    round: z.number().int().nonnegative(),
    usage: PluginTaskUsageSummarySchema,
  }),
  z.object({
    type: z.literal('overflow'),
    roomId: z.string().min(1),
    timestamp: z.number().int().nonnegative(),
    droppedCount: z.number().int().positive(),
  }),
]);

export const PluginActivationGrantsInputSchema = z.object({
  grantedTools: z.array(z.string().trim().min(1).max(64)).default([]),
  authorizedMcpIds: z.array(z.string().trim().min(1).max(64)).default([]),
  grantedEvents: z.array(PluginEventTopicSchema).default([]),
  mcpHostBindings: z.record(z.string(), z.string()).default({}),
  mcpEnvBindings: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  mcpHeaderBindings: z.record(z.string(), z.record(z.string(), z.string())).default({}),
});

export const PluginActivationGrantsStatusSchema = z.object({
  grantedTools: z.array(z.string()).default([]),
  authorizedMcpIds: z.array(z.string()).default([]),
  grantedEvents: z.array(PluginEventTopicSchema).default([]),
  mcpHostBindings: z.record(z.string(), z.string()).default({}),
  boundEnvKeys: z.record(z.string(), z.array(z.string())).default({}),
  boundHeaderKeys: z.record(z.string(), z.array(z.string())).default({}),
});

export const PluginConflictSchema = z.object({
  kind: z.enum(['skill', 'agent', 'mcp', 'panel']).default('skill'),
  slug: z.string().min(1),
  pluginId: z.string().min(1),
  pluginName: z.string().min(1),
  skillId: z.string().min(1),
  conflictingSource: z.enum(['builtin', 'db', 'filesystem', 'plugin']),
  conflictingId: z.string().min(1),
  conflictingLabel: z.string().min(1),
  reason: z.string().min(1),
});

export const PluginActivationSchema = z.object({
  pluginId: z.string().min(1),
  workspacePath: z.string().min(1),
  activatedDigest: z.string().min(1),
  activatedAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  grants: PluginActivationGrantsStatusSchema.default({
    grantedTools: [],
    authorizedMcpIds: [],
    grantedEvents: [],
    mcpHostBindings: {},
    boundEnvKeys: {},
    boundHeaderKeys: {},
  }),
});

export const InstalledPluginSchema = z.object({
  id: PluginIdSchema,
  name: z.string().min(1).max(80),
  version: PluginVersionSchema,
  description: z.string().max(400).default(''),
  digest: z.string().min(1),
  sourceDir: z.string().min(1),
  manifest: PluginManifestSchema,
  skills: z.array(PluginSkillSnapshotSchema),
  agents: z.array(PluginAgentSnapshotSchema).default([]),
  mcp: z.array(PluginMcpSnapshotSchema).default([]),
  panels: z.array(PluginPanelSnapshotSchema).default([]),
  runtime: PluginRuntimeManifestSchema.optional(),
  runtimeState: PluginRuntimeStateSchema.optional(),
  installedAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  activatedInWorkspace: z.boolean().default(false),
  needsReauthorization: z.boolean().default(false),
  workspaceGrants: PluginActivationGrantsStatusSchema.optional(),
  conflicts: z.array(PluginConflictSchema).default([]),
  activations: z.array(PluginActivationSchema).default([]),
});

export const PluginPreviewSchema = z.object({
  sourceDir: z.string().min(1),
  digest: z.string().min(1),
  manifest: PluginManifestSchema,
  skills: z.array(PluginSkillSnapshotSchema),
  agents: z.array(PluginAgentSnapshotSchema).default([]),
  mcp: z.array(PluginMcpSnapshotSchema).default([]),
  panels: z.array(PluginPanelSnapshotSchema).default([]),
  runtime: PluginRuntimeManifestSchema.optional(),
  permissions: z.array(z.string()),
  totalBytes: z.number().int().nonnegative(),
  fileCount: z.number().int().positive(),
  installed: z
    .object({
      version: z.string(),
      digest: z.string(),
      sameDigest: z.boolean(),
    })
    .optional(),
  conflicts: z.array(PluginConflictSchema).default([]),
});

export const PreviewPluginInputSchema = z.object({
  sourceDir: z.string().trim().min(1),
  workspacePath: z.string().trim().optional(),
});

export const InstallPluginInputSchema = z.object({
  sourceDir: z.string().trim().min(1),
  expectedDigest: z.string().trim().min(1),
});

export const TogglePluginActivationInputSchema = z.object({
  workspacePath: z.string().trim().min(1),
  enabled: z.boolean(),
  grants: PluginActivationGrantsInputSchema.optional(),
});

export const PersonalCapabilitiesResponseSchema = z.object({
  workspacePath: z.string(),
  personaId: z.string().optional(),
  skills: z.array(SkillSchema),
  customAgents: z.array(CustomAgentSchema).default([]),
  mcpServers: z.array(McpServerSchema).default([]),
  panels: z.array(ResolvedPluginPanelSchema).default([]),
  conflicts: z.array(PluginConflictSchema).default([]),
});
