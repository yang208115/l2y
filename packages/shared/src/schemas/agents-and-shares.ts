import { z } from 'zod';
import {
  AgentKindSchema,
  RoomSchema,
  SettingValueSourceSchema,
  TaskStatusSchema,
  WorkspaceSchema,
} from './common.js';
import {
  SubagentOriginSchema,
  TeamworkSnapshotSchema,
} from './teamwork.js';
import {
  ApprovalRequestSchema,
  ArtifactSchema,
  AskQuestionPromptSchema,
  ChatMessageSchema,
  PausedHandoffSchema,
  PlanStepSchema,
  QueuedMessageSchema,
  StreamingDraftSchema,
  TaskSchema,
  TaskTelemetrySchema,
  TokenUsageSchema,
} from './messages-and-tasks.js';

export const AgentHealthSchema = z.object({
  kind: AgentKindSchema,
  ok: z.boolean(),
  version: z.string().optional(),
  detail: z.string().optional(),
});

export const AgyThoughtLevelOptionSchema = z.object({
  value: z.string().min(1),
  name: z.string().min(1),
});

export const SlashCommandCategorySchema = z.enum([
  'builtin',
  'skill',
  'prompt',
  'workflow',
]);

export const AgentSlashCommandSchema = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  category: SlashCommandCategorySchema.default('builtin'),
  trigger: z.enum(['/', '$']).default('/'),
  insertText: z.string().min(1).optional(),
  inputHint: z.string().optional(),
  source: z.string().optional(),
});

export const AgyModelOptionSchema = z.object({
  value: z.string().min(1),
  name: z.string().min(1),
  thoughtLevels: z.array(AgyThoughtLevelOptionSchema),
});

export const AgyTierInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  upgradeUri: z.string().optional(),
});

export const AcpAutoReviewSchema = z.object({
  decision: z.string().min(1),
  mode: z.string().optional(),
  triggerType: z.string().optional(),
  triggerDetail: z.string().optional(),
});

export const AgyCapabilitiesSchema = z.object({
  available: z.boolean(),
  defaultModel: z.string().optional(),
  defaultThoughtLevel: z.string().optional(),
  selectedModel: z.string().optional(),
  selectedThoughtLevel: z.string().optional(),
  tier: AgyTierInfoSchema.optional(),
  models: z.array(AgyModelOptionSchema),
  commands: z.array(AgentSlashCommandSchema).default([]),
  error: z.string().optional(),
});

export const AgyQuotaWindowSchema = z.enum(['weekly', '5h', 'other']);

export const AgyQuotaBucketSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  window: AgyQuotaWindowSchema.default('other'),
  remainingFraction: z.number().min(0).max(1),
  remainingPercent: z.number().min(0).max(100),
  resetTime: z.string().optional(),
  resetsAt: z.number().int().nonnegative().optional(),
  description: z.string().optional(),
});

export const AgyQuotaGroupSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  models: z.array(z.string()).default([]),
  buckets: z.array(AgyQuotaBucketSchema),
});

export const AgyUsageSnapshotSchema = z.object({
  available: z.boolean(),
  fetchedAt: z.number().int().nonnegative(),
  description: z.string().optional(),
  groups: z.array(AgyQuotaGroupSchema).default([]),
  error: z.string().optional(),
});

// Codex reports its own effort levels, which can differ from the personal agent's.
export const CodexReasoningEffortSchema = z.string().trim().max(64).regex(/^[a-z][a-z0-9_-]*$/);

export const CodexCapabilitiesSchema = z.object({
  available: z.boolean(),
  commands: z.array(AgentSlashCommandSchema),
  model: z.string().optional(),
  selectedModel: z.string().optional(),
  selectedReasoningEffort: CodexReasoningEffortSchema.optional(),
  models: z.array(z.object({
    value: z.string().min(1),
    name: z.string().min(1),
    supportedReasoningEfforts: z.array(CodexReasoningEffortSchema).optional(),
    defaultReasoningEffort: CodexReasoningEffortSchema.optional(),
  })).default([]),
  modelsError: z.string().optional(),
  reasoningEffort: z.string().optional(),
  error: z.string().optional(),
});

export const UpdateCodexConfigInputSchema = z.strictObject({
  model: z.string().trim().min(1).max(256).nullable().optional(),
  reasoningEffort: CodexReasoningEffortSchema.nullable().optional(),
}).refine((input) => input.model !== undefined || input.reasoningEffort !== undefined);

export const UpdateAgyConfigInputSchema = z.strictObject({
  model: z.string().trim().optional(),
  thoughtLevel: z.string().trim().optional(),
});

export const AgentEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('reasoning_delta'), delta: z.string() }),
  z.object({
    type: z.literal('text_delta'),
    delta: z.string(),
    newSegment: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('tool_start'),
    toolCallId: z.string(),
    toolName: z.string(),
    input: z.unknown(),
    subagent: SubagentOriginSchema.optional(),
  }),
  z.object({
    type: z.literal('tool_output'),
    toolCallId: z.string(),
    toolName: z.string(),
    output: z.string(),
    mode: z.enum(['append', 'replace']).optional(),
    subagent: SubagentOriginSchema.optional(),
  }),
  z.object({
    type: z.literal('tool_end'),
    toolCallId: z.string(),
    toolName: z.string(),
    outputSummary: z.string(),
    isError: z.boolean().optional(),
    subagent: SubagentOriginSchema.optional(),
  }),
  z.object({
    type: z.literal('steps_updated'),
    steps: z.array(PlanStepSchema),
  }),
  z.object({
    type: z.literal('questions_asked'),
    prompt: AskQuestionPromptSchema,
  }),
  z.object({
    type: z.literal('plan_entered'),
    toolCallId: z.string().min(1),
    reason: z.string(),
  }),
  z.object({
    type: z.literal('plan_exited'),
    toolCallId: z.string().min(1),
    plan: z.string(),
  }),
  z.object({
    type: z.literal('status'),
    status: TaskStatusSchema,
    detail: z.string().optional(),
  }),
  z.object({
    type: z.literal('session_bound'),
    externalSessionId: z.string(),
  }),
  z.object({
    type: z.literal('usage_updated'),
    usage: TokenUsageSchema,
  }),
  z.object({
    type: z.literal('telemetry_updated'),
    telemetry: TaskTelemetrySchema,
  }),
  z.object({
    type: z.literal('artifact_created'),
    artifact: ArtifactSchema,
  }),
  z.object({
    type: z.literal('completed'),
    finalText: z.string(),
  }),
  z.object({
    type: z.literal('failed'),
    error: z.string(),
  }),
]);

export const BtwStatusSchema = z.enum(['running', 'completed', 'failed', 'cancelled']);

export const BtwTurnSchema = z.object({
  id: z.string().min(1),
  agent: AgentKindSchema,
  question: z.string().min(1),
  answer: z.string(),
  reasoning: z.string().optional(),
  reasoningDurationMs: z.number().int().nonnegative().optional(),
  activeToolLabel: z.string().optional(),
  status: BtwStatusSchema,
  error: z.string().optional(),
  anchorMessageId: z.string().optional(),
  anchorExcerpt: z.string().optional(),
  startedDuringTask: z.boolean().optional(),
  startedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative().optional(),
});

export const BtwStateSchema = z.object({
  id: z.string().min(1),
  roomId: z.string().min(1),
  title: z.string().min(1).default('Side Question'),
  agent: AgentKindSchema,
  question: z.string().min(1),
  answer: z.string(),
  reasoning: z.string().optional(),
  reasoningDurationMs: z.number().int().nonnegative().optional(),
  activeToolLabel: z.string().optional(),
  status: BtwStatusSchema,
  error: z.string().optional(),
  anchorMessageId: z.string().optional(),
  anchorExcerpt: z.string().optional(),
  startedDuringTask: z.boolean().optional(),
  turns: z.array(BtwTurnSchema).default([]),
  startedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative().optional(),
});

export const AskBtwInputSchema = z.object({
  question: z.string().trim().min(1).max(8000),
  targetAgent: AgentKindSchema.optional(),
  threadId: z.string().trim().min(1).optional(),
});

export const RoomStreamEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('connected'),
    roomId: z.string(),
    timestamp: z.number().int(),
    draft: StreamingDraftSchema.optional(),
    queuedMessages: z.array(QueuedMessageSchema).optional(),
    btw: BtwStateSchema.nullable().optional(),
    btwThreads: z.array(BtwStateSchema).optional(),
    teamwork: TeamworkSnapshotSchema.optional(),
  }),
  z.object({ type: z.literal('room_updated'), room: RoomSchema }),
  z.object({
    type: z.literal('btw_updated'),
    roomId: z.string(),
    btw: BtwStateSchema.nullable(),
    btwThreads: z.array(BtwStateSchema).optional(),
    threadId: z.string().optional(),
  }),
  z.object({
    type: z.literal('message_created'),
    message: ChatMessageSchema,
    keepStreaming: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('message_updated'),
    message: ChatMessageSchema,
  }),
  z.object({
    type: z.literal('translation_status'),
    roomId: z.string(),
    key: z.string(),
    target: z.enum(['reasoning', 'plan', 'title']),
    status: z.enum(['running', 'done', 'error']),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal('messages_truncated'),
    roomId: z.string(),
    removedIds: z.array(z.string()),
  }),
  z.object({
    type: z.literal('task_updated'),
    task: TaskSchema,
  }),
  z.object({
    type: z.literal('agent_event'),
    roomId: z.string(),
    taskId: z.string(),
    agent: AgentKindSchema,
    event: AgentEventSchema,
  }),
  z.object({
    type: z.literal('approval_requested'),
    approval: ApprovalRequestSchema,
  }),
  z.object({
    type: z.literal('approval_resolved'),
    approval: ApprovalRequestSchema,
  }),
  z.object({
    type: z.literal('artifact_created'),
    artifact: ArtifactSchema,
  }),
  z.object({
    type: z.literal('queue_updated'),
    roomId: z.string(),
    queuedMessages: z.array(QueuedMessageSchema),
  }),
  z.object({
    type: z.literal('draft_updated'),
    roomId: z.string(),
    draft: StreamingDraftSchema,
  }),
  z.object({
    type: z.literal('handoffs_updated'),
    roomId: z.string().min(1),
    paused: z.array(PausedHandoffSchema),
  }),
  z.object({
    type: z.literal('share_updated'),
    roomId: z.string(),
  }),
  z.object({
    type: z.literal('teamwork_updated'),
    roomId: z.string(),
    snapshot: TeamworkSnapshotSchema,
  }),
]);

export const CatalogStreamEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('connected'),
    timestamp: z.number().int(),
  }),
  z.object({
    type: z.literal('room_created'),
    room: RoomSchema,
  }),
  z.object({
    type: z.literal('room_updated'),
    room: RoomSchema,
  }),
  z.object({
    type: z.literal('room_deleted'),
    roomId: z.string(),
  }),
  z.object({
    type: z.literal('workspace_upserted'),
    workspace: WorkspaceSchema,
  }),
  z.object({
    type: z.literal('workspace_deleted'),
    path: z.string(),
  }),
]);

// --- Room Shares & External AI Collaboration ---

export const RoomShareStatusSchema = z.enum(['active', 'paused', 'revoked']);
export const RoomSharePermissionSchema = z.enum(['view', 'collaborate']);
export const RoomShareGuestKindSchema = z.enum(['ai', 'human']);
export const RoomShareGuestStatusSchema = z.enum(['active', 'removed']);

export const RoomShareGuestSchema = z.object({
  id: z.string().min(1),
  shareId: z.string().min(1),
  roomId: z.string().min(1),
  name: z.string().min(1).max(40),
  kind: RoomShareGuestKindSchema,
  tool: z.string().max(64).default(''),
  model: z.string().max(80).default(''),
  readSeq: z.number().int().nonnegative().default(0),
  status: RoomShareGuestStatusSchema,
  joinedAt: z.number().int().nonnegative(),
  lastSeenAt: z.number().int().nonnegative(),
});

export const RoomShareSchema = z.object({
  id: z.string().min(1),
  roomId: z.string().min(1),
  token: z.string().min(1),
  title: z.string().min(1).max(120),
  background: z.string().max(2000).default(''),
  permission: RoomSharePermissionSchema,
  allowWakeAgents: z.boolean().default(true),
  maxConsecutiveAiTurns: z.number().int().min(0).max(100).default(10),
  consecutiveAiTurns: z.number().int().nonnegative().default(0),
  wakePaused: z.boolean().default(false),
  expiresAt: z.number().int().nonnegative().optional(),
  status: RoomShareStatusSchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  guests: z.array(RoomShareGuestSchema).default([]),
});

export const CreateRoomShareInputSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  background: z.string().trim().max(2000).default(''),
  permission: RoomSharePermissionSchema.default('collaborate'),
  allowWakeAgents: z.boolean().default(true),
  maxConsecutiveAiTurns: z.number().int().min(0).max(100).default(10),
  expiresInDays: z.number().int().min(0).max(3650).default(7),
});

export const UpdateRoomShareInputSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  background: z.string().trim().max(2000).optional(),
  permission: RoomSharePermissionSchema.optional(),
  allowWakeAgents: z.boolean().optional(),
  maxConsecutiveAiTurns: z.number().int().min(0).max(100).optional(),
  status: z.enum(['active', 'paused']).optional(),
  resumeWake: z.boolean().optional(),
  expiresInDays: z.number().int().min(0).max(3650).optional(),
});

export const ShareSettingsStatusSchema = z.object({
  sharePublicBaseUrl: z.string(),
  sharePublicBaseUrlSource: SettingValueSourceSchema,
});

export const UpdateShareSettingsInputSchema = z.strictObject({
  sharePublicBaseUrl: z.string().trim().max(500),
});

export const RemoteAccessInterfaceKindSchema = z.enum(['tailscale', 'lan', 'other']);

export const RemoteAccessInterfaceSchema = z.object({
  address: z.string(),
  interfaceName: z.string(),
  kind: RemoteAccessInterfaceKindSchema,
});

export const RemoteAccessConfigSourceSchema = z.enum(['local', 'env', 'default']);

export const RemoteAccessStatusSchema = z.object({
  enabled: z.boolean(),
  running: z.boolean(),
  host: z.string(),
  port: z.number().int().min(1).max(65535),
  trustedOrigins: z.array(z.string()),
  effectiveTrustedOrigins: z.array(z.string()),
  source: RemoteAccessConfigSourceSchema,
  listeningAddress: z.string().optional(),
  listeningPort: z.number().int().min(1).max(65535).optional(),
  accessUrls: z.array(z.string()).default([]),
  detectedInterfaces: z.array(RemoteAccessInterfaceSchema).default([]),
  lastError: z.string().optional(),
});

export const UpdateRemoteAccessInputSchema = z.strictObject({
  enabled: z.boolean().optional(),
  host: z.string().trim().min(1).max(255).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  trustedOrigins: z.array(z.string().trim().max(500)).max(32).optional(),
});

export const UiColorSchemeSchema = z.enum(['light', 'dark']);

export const PetSizeSchema = z.enum(['sm', 'md', 'lg', 'xl']);

export const CustomPetTemplateSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(24),
  tagline: z.string().max(60),
  imageDataUrl: z
    .string()
    .max(500_000)
    .refine((s) => s.startsWith('data:image/'), 'Invalid image data URL'),
  createdAt: z.number().finite(),
});

export const PetInstanceConfigSchema = z.object({
  id: z.string().min(1).max(64),
  speciesId: z.string().min(1).max(64),
  name: z.string().min(1).max(24),
  linkedAgent: AgentKindSchema.optional(),
});

export const UiPetsSettingsSchema = z.object({
  enabled: z.boolean(),
  paused: z.boolean(),
  size: PetSizeSchema,
  showBubbles: z.boolean(),
  reactToSession: z.boolean(),
  followCursor: z.boolean(),
  showVortexOrb: z.boolean(),
  activePets: z.array(PetInstanceConfigSchema).max(8),
  customTemplates: z.array(CustomPetTemplateSchema).max(6),
});

export const UiPreferencesSchema = z.object({
  colorScheme: UiColorSchemeSchema.optional(),
  soundEnabled: z.boolean().optional(),
  pets: UiPetsSettingsSchema.optional(),
  collapsedWorkspaces: z.record(z.string(), z.boolean()).optional(),
  agentBySession: z.record(z.string(), AgentKindSchema).optional(),
  stashedDrafts: z.record(z.string(), z.string()).optional(),
});

export const UpdateUiPreferencesInputSchema = z.strictObject({
  colorScheme: UiColorSchemeSchema.optional(),
  soundEnabled: z.boolean().optional(),
  pets: UiPetsSettingsSchema.optional(),
  collapsedWorkspaces: z.record(z.string(), z.boolean().nullable()).optional(),
  agentBySession: z.record(z.string(), AgentKindSchema.nullable()).optional(),
  stashedDrafts: z.record(z.string(), z.string().max(200_000).nullable()).optional(),
});

export const ImportArtifactToWorkspaceInputSchema = z.object({
  relativePath: z.string().trim().min(1).max(400),
  overwrite: z.boolean().default(false),
});

export const ImportArtifactToWorkspaceResultSchema = z.object({
  ok: z.literal(true),
  artifactId: z.string(),
  relativePath: z.string(),
  absolutePath: z.string(),
  byteSize: z.number().int().nonnegative(),
});
