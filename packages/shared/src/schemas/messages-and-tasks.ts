import { z } from 'zod';
import {
  AgentKindSchema,
  ApprovalStatusSchema,
  ArtifactTypeSchema,
  SenderTypeSchema,
  TaskStatusSchema,
} from './common.js';

import { SubagentOriginSchema } from './teamwork.js';

const ToolCallSchema = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
  status: z.enum(['completed', 'error']),
  inputSummary: z.string().optional(),
  inputDetail: z.string().optional(),
  outputSummary: z.string().optional(),
  subagent: SubagentOriginSchema.optional(),
});

export const StreamingToolCallSchema = ToolCallSchema.extend({
  status: z.enum(['running', 'completed', 'error']),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
});

export const PlanStepStatusSchema = z.enum(['pending', 'in_progress', 'done', 'skipped', 'failed']);

export const PlanStepSchema = z.object({
  title: z.string().min(1),
  status: PlanStepStatusSchema,
});

export const MessageSegmentSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('reasoning'),
    content: z.string(),
    translatedContent: z.string().optional(),
    durationMs: z.number().nonnegative(),
    startedAt: z.number().optional(),
  }),
  z.object({
    type: z.literal('text'),
    content: z.string(),
  }),
  z.object({
    type: z.literal('tools'),
    calls: z.array(StreamingToolCallSchema),
  }),
  z.object({
    type: z.literal('plan_enter'),
    toolCallId: z.string().min(1),
    reason: z.string(),
  }),
  z.object({
    type: z.literal('plan_exit'),
    toolCallId: z.string().min(1),
    plan: z.string(),
    translatedPlan: z.string().optional(),
  }),
]);

export const ToolScopeSchema = z.enum(['always', 'workspace']);
export const ToolCategorySchema = z.enum([
  'workspace_read',
  'workspace_write',
  'memory',
  'interaction',
  'skills',
  'agents',
  'web',
  'media',
]);

export const ToolMetadataSchema = z.object({
  name: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1),
  scope: ToolScopeSchema,
  category: ToolCategorySchema,
  requiresApproval: z.boolean(),
});

export const MemoryScopeSchema = z.enum(['global', 'workspace']);
export const MemoryCategorySchema = z.enum(['preference', 'fact', 'project', 'instruction', 'note']);
export const MemorySourceSchema = z.enum(['agent', 'user']);

export const MemorySchema = z.object({
  id: z.string().min(1),
  scope: MemoryScopeSchema,
  workspacePath: z.string().default(''),
  category: MemoryCategorySchema.default('note'),
  key: z.string().max(120).optional(),
  content: z.string().min(1).max(2000),
  pinned: z.boolean().default(false),
  source: MemorySourceSchema.default('user'),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const CreateMemoryInputSchema = z.object({
  scope: MemoryScopeSchema.default('global'),
  workspacePath: z.string().trim().optional(),
  category: MemoryCategorySchema.default('note'),
  key: z.string().trim().max(120).optional(),
  content: z.string().trim().min(1).max(2000),
  pinned: z.boolean().default(false),
});

export const UpdateMemoryInputSchema = z.object({
  scope: MemoryScopeSchema.optional(),
  workspacePath: z.string().trim().optional(),
  category: MemoryCategorySchema.optional(),
  key: z.string().trim().max(120).nullable().optional(),
  content: z.string().trim().min(1).max(2000).optional(),
  pinned: z.boolean().optional(),
});

export const AskQuestionItemSchema = z.object({
  id: z.string().min(1).optional(),
  question: z.string().min(1),
  options: z.array(z.string().min(1)).default([]),
  isMultiSelect: z.boolean().default(false),
});

export const AskQuestionPromptSchema = z.object({
  toolCallId: z.string().min(1),
  questions: z.array(AskQuestionItemSchema).min(1),
});

export const AcpMessageRecordSchema = z.object({
  id: z.number().int().positive(),
  roomId: z.string().optional(),
  taskId: z.string().optional(),
  externalSessionId: z.string().optional(),
  direction: z.enum(['in', 'out']),
  method: z.string().optional(),
  sessionUpdate: z.string().optional(),
  payload: z.unknown(),
  createdAt: z.number().int().nonnegative(),
});

export const TaskStepTelemetrySchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative(),
  firstTokenAt: z.number().int().nonnegative().optional(),
  finishedAt: z.number().int().nonnegative(),
  modelTimeMs: z.number().int().nonnegative(),
  decodeTimeMs: z.number().int().nonnegative(),
  firstTokenMs: z.number().int().nonnegative().optional(),
  streamingMs: z.number().int().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  speedTokPerSec: z.number().nonnegative().optional(),
  wholeSpeedTokPerSec: z.number().nonnegative().optional(),
  tpsMode: z.enum(['stream', 'whole']).optional(),
  model: z.string().optional(),
  role: z.string().optional(),
  isAuxiliary: z.boolean().optional(),
});

export const TaskTelemetrySchema = z.object({
  model: z.string().optional(),
  provider: z.string().optional(),
  stepCount: z.number().int().nonnegative(),
  modelTimeMs: z.number().int().nonnegative(),
  decodeTimeMs: z.number().int().nonnegative(),
  toolTimeMs: z.number().int().nonnegative(),
  approvalWaitMs: z.number().int().nonnegative().optional(),
  firstTokenMs: z.number().int().nonnegative().optional(),
  peakSpeedTokPerSec: z.number().nonnegative().optional(),
  latestSpeedTokPerSec: z.number().nonnegative().optional(),
  steps: z.array(TaskStepTelemetrySchema).optional(),
});

export const SessionPerformanceStatsSchema = z.object({
  turnCount: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  measuredTaskCount: z.number().int().nonnegative(),
  averageSpeedTokPerSec: z.number().nonnegative().optional(),
  peakRequestSpeedTokPerSec: z.number().nonnegative().optional(),
  latestSpeedTokPerSec: z.number().nonnegative().optional(),
  cacheHitPercent: z.number().min(0).max(100).optional(),
  modelTimeMs: z.number().int().nonnegative(),
  decodeTimeMs: z.number().int().nonnegative(),
  toolTimeMs: z.number().int().nonnegative(),
  latestFirstTokenMs: z.number().int().nonnegative().optional(),
  averageFirstTokenMs: z.number().int().nonnegative().optional(),
  p50FirstTokenMs: z.number().int().nonnegative().optional(),
  p90FirstTokenMs: z.number().int().nonnegative().optional(),
  apiEquivalentUsd: z.number().nonnegative().optional(),
  cacheSavingsUsd: z.number().nonnegative().optional(),
  pricedTaskCount: z.number().int().nonnegative(),
  latestModel: z.string().optional(),
  telemetrySource: z.enum(['agy_db', 'codex_rollout', 'task_telemetry', 'mixed']).optional(),
});

export const StreamingDraftSchema = z.object({
  taskId: z.string(),
  agent: AgentKindSchema,
  startedAt: z.number(),
  status: TaskStatusSchema.optional(),
  content: z.string(),
  reasoning: z.string(),
  reasoningTranslated: z.string().optional(),
  reasoningStart: z.number().optional(),
  reasoningDurationMs: z.number(),
  statusDetail: z.string().optional(),
  toolCalls: z.array(StreamingToolCallSchema),
  segments: z.array(MessageSegmentSchema).optional(),
  steps: z.array(PlanStepSchema).optional(),
  questions: AskQuestionPromptSchema.optional(),
  telemetry: TaskTelemetrySchema.optional(),
});

export const ChatMessageSchema = z.object({
  id: z.string().min(1),
  roomId: z.string().min(1),
  seq: z.number().int().positive().optional(),
  senderType: SenderTypeSchema,
  senderName: z.string().min(1),
  targetAgent: AgentKindSchema.optional(),
  content: z.string(),
  reasoning: z.string().optional(),
  reasoningTranslated: z.string().optional(),
  reasoningDurationMs: z.number().int().nonnegative().optional(),
  toolCalls: z.array(ToolCallSchema).optional(),
  segments: z.array(MessageSegmentSchema).optional(),
  questions: AskQuestionPromptSchema.optional(),
  taskId: z.string().optional(),
  artifactIds: z.array(z.string()),
  createdAt: z.number().int().nonnegative(),
});

export const SendMessageInputSchema = z
  .object({
    content: z.string().trim().default(''),
    targetAgent: AgentKindSchema.optional(),
    customAgentId: z.string().trim().min(1).optional(),
    inputArtifactIds: z.array(z.string()).default([]),
  })
  .refine((val) => val.content.length > 0 || val.inputArtifactIds.length > 0, {
    message: 'Message content or at least one attachment is required.',
  });

export const EditMessageInputSchema = z.object({
  content: z.string().trim().default(''),
  targetAgent: AgentKindSchema.optional(),
  customAgentId: z.string().trim().min(1).optional(),
});

export const PERSONAL_BUILTIN_COMMAND_SLUGS = ['btw'] as const;

export const QueuedMessageSchema = z.object({
  id: z.string().min(1),
  roomId: z.string().min(1),
  content: z.string(),
  targetAgent: AgentKindSchema.optional(),
  customAgentId: z.string().optional(),
  inputArtifactIds: z.array(z.string()),
  pluginRefs: z.array(z.string()).default([]),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const UpdateQueuedMessageInputSchema = z.object({
  content: z.string().trim().optional(),
  targetAgent: AgentKindSchema.optional(),
  customAgentId: z.string().trim().min(1).nullable().optional(),
  inputArtifactIds: z.array(z.string()).optional(),
});

export const AgentHandoffSchema = z.object({
  sourceTaskId: z.string().min(1),
  sourceMessageId: z.string().min(1),
  sourceAgent: AgentKindSchema,
  targetAgent: AgentKindSchema,
  instruction: z.string().min(1),
  contextMessageIds: z.array(z.string()).default([]),
  artifactIds: z.array(z.string()).default([]),
  depth: z.number().int().positive(),
  resumedByUser: z.boolean().optional(),
});

export const PausedHandoffReasonSchema = z.enum(['queue', 'steer', 'uncertain', 'stagnation']);
export const PausedHandoffSchema = z.object({
  handoff: AgentHandoffSchema,
  reason: PausedHandoffReasonSchema,
});

export const TokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  contextUsed: z.number().int().nonnegative().optional(),
  contextSize: z.number().int().nonnegative().optional(),
});

export const TaskSchema = z.object({
  id: z.string().min(1),
  roomId: z.string().min(1),
  agent: AgentKindSchema,
  customAgentId: z.string().optional(),
  workspacePath: z.string().default(''),
  prompt: z.string(),
  inputArtifactIds: z.array(z.string()),
  externalSessionId: z.string().optional(),
  usage: TokenUsageSchema.optional(),
  telemetry: TaskTelemetrySchema.optional(),
  handoff: AgentHandoffSchema.optional(),
  treeBefore: z.string().optional(),
  treeAfter: z.string().optional(),
  headBefore: z.string().optional(),
  headAfter: z.string().optional(),
  // True only when both Git snapshots cover the repository. Not an approval.
  treeComplete: z.boolean().optional(),
  status: TaskStatusSchema,
  round: z.number().int().nonnegative(),
  summary: z.string().optional(),
  error: z.string().optional(),
  outputArtifactIds: z.array(z.string()),
  startedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative().optional(),
});

export const ExternalSessionBindingSchema = z.object({
  agent: z.enum(['codex', 'agy']),
  sessionId: z.string().min(1),
  workspacePath: z.string(),
  taskCount: z.number().int().nonnegative(),
  firstUsedAt: z.number().int().nonnegative(),
  lastUsedAt: z.number().int().nonnegative(),
});

export const AgentTokenStatsSchema = z.object({
  agent: AgentKindSchema,
  taskCount: z.number().int().nonnegative(),
  recordedTaskCount: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  latestContextUsed: z.number().int().nonnegative().optional(),
  latestContextSize: z.number().int().nonnegative().optional(),
  performance: SessionPerformanceStatsSchema.optional(),
});

export const TaskTokenSummarySchema = z.object({
  taskId: z.string(),
  round: z.number().int().nonnegative(),
  agent: AgentKindSchema,
  status: TaskStatusSchema,
  externalSessionId: z.string().optional(),
  usage: TokenUsageSchema.optional(),
  telemetry: TaskTelemetrySchema.optional(),
  model: z.string().optional(),
  estimatedCostUsd: z.number().nonnegative().optional(),
  startedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative().optional(),
});

export const RoomSessionStatsSchema = z.object({
  roomId: z.string(),
  externalSessions: z.object({
    codex: ExternalSessionBindingSchema.nullable(),
    agy: ExternalSessionBindingSchema.nullable(),
  }),
  externalSessionHistory: z.array(ExternalSessionBindingSchema),
  totals: z.object({
    taskCount: z.number().int().nonnegative(),
    recordedTaskCount: z.number().int().nonnegative(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    cachedInputTokens: z.number().int().nonnegative(),
    cacheWriteTokens: z.number().int().nonnegative(),
    reasoningTokens: z.number().int().nonnegative(),
    performance: SessionPerformanceStatsSchema.optional(),
  }),
  byAgent: z.array(AgentTokenStatsSchema),
  recentTasks: z.array(TaskTokenSummarySchema),
});

export const ModelTokenStatsSchema = z.object({
  modelId: z.string().min(1),
  model: z.string().min(1),
  provider: z.string().optional(),
  agents: z.array(AgentKindSchema),
  turnCount: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  cacheHitPercent: z.number().min(0).max(100).optional(),
  averageSpeedTokPerSec: z.number().nonnegative().optional(),
  peakSpeedTokPerSec: z.number().nonnegative().optional(),
  averageFirstTokenMs: z.number().nonnegative().optional(),
  apiEquivalentUsd: z.number().nonnegative().optional(),
  cacheSavingsUsd: z.number().nonnegative().optional(),
});

export const WorkspaceTokenStatsSchema = z.object({
  workspacePath: z.string(),
  roomCount: z.number().int().nonnegative(),
  taskCount: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  cacheHitPercent: z.number().min(0).max(100).optional(),
  apiEquivalentUsd: z.number().nonnegative().optional(),
  lastActiveAt: z.number().int().nonnegative(),
});

export const RoomTokenLeaderboardItemSchema = z.object({
  roomId: z.string().min(1),
  title: z.string(),
  workspacePath: z.string(),
  archived: z.boolean(),
  agents: z.array(AgentKindSchema),
  taskCount: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  cacheHitPercent: z.number().min(0).max(100).optional(),
  apiEquivalentUsd: z.number().nonnegative().optional(),
  lastActiveAt: z.number().int().nonnegative(),
});

export const DailyTokenStatsPointSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  taskCount: z.number().int().nonnegative(),
  stepCount: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  apiEquivalentUsd: z.number().nonnegative().optional(),
  byAgentTokens: z.object({
    personal: z.number().int().nonnegative(),
    codex: z.number().int().nonnegative(),
    agy: z.number().int().nonnegative(),
  }),
});

export const GlobalTokenStatsSchema = z.object({
  generatedAt: z.number().int().nonnegative(),
  sinceMs: z.number().int().nonnegative().optional(),
  workspaceFilter: z.string().optional(),
  availableWorkspaces: z.array(z.string()),
  hasAnyGlobalActivity: z.boolean(),
  totals: z.object({
    roomCount: z.number().int().nonnegative(),
    activeRoomCount: z.number().int().nonnegative(),
    archivedRoomCount: z.number().int().nonnegative(),
    workspaceCount: z.number().int().nonnegative(),
    taskCount: z.number().int().nonnegative(),
    recordedTaskCount: z.number().int().nonnegative(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    cachedInputTokens: z.number().int().nonnegative(),
    cacheWriteTokens: z.number().int().nonnegative(),
    reasoningTokens: z.number().int().nonnegative(),
    performance: SessionPerformanceStatsSchema.optional(),
  }),
  byAgent: z.array(AgentTokenStatsSchema),
  byModel: z.array(ModelTokenStatsSchema),
  byWorkspace: z.array(WorkspaceTokenStatsSchema),
  topRooms: z.array(RoomTokenLeaderboardItemSchema),
  daily: z.array(DailyTokenStatsPointSchema),
});

export const ContextCategoryKeySchema = z.enum([
  'messages',
  'system_prompt',
  'system_tools',
  'skills',
  'subagents',
  'plugins',
  'memories',
  'rules',
  'mcp_tools',
  'other',
]);

export const ContextBreakdownItemSchema = z.object({
  key: ContextCategoryKeySchema,
  label: z.string().min(1),
  tokens: z.number().int().nonnegative(),
  estimated: z.boolean().default(false),
  detail: z.string().optional(),
});

export const ContextCacheBreakdownSchema = z.object({
  cachedTokens: z.number().int().nonnegative(),
  newInputTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  cachedPercent: z.number().min(0).max(100),
  newInputPercent: z.number().min(0).max(100),
});

export const AgentContextSourceSchema = z.enum([
  'live_runtime',
  'acp_telemetry',
  'codex_session',
  'estimated',
  'none',
]);

export const AgentContextAnalysisSchema = z.object({
  agent: AgentKindSchema,
  model: z.string().optional(),
  hasData: z.boolean(),
  isEstimate: z.boolean(),
  source: AgentContextSourceSchema,
  usedTokens: z.number().int().nonnegative(),
  contextWindow: z.number().int().positive().optional(),
  freeTokens: z.number().int().nonnegative().optional(),
  usedPercent: z.number().min(0).max(100).optional(),
  categories: z.array(ContextBreakdownItemSchema),
  cache: ContextCacheBreakdownSchema.optional(),
  updatedAt: z.number().int().nonnegative().optional(),
  note: z.string().optional(),
});

export const RoomContextAnalysisSchema = z.object({
  roomId: z.string(),
  generatedAt: z.number().int().nonnegative(),
  agents: z.object({
    personal: AgentContextAnalysisSchema,
    codex: AgentContextAnalysisSchema,
    agy: AgentContextAnalysisSchema,
  }),
});

export const ArtifactSchema = z.object({
  id: z.string().min(1),
  roomId: z.string().min(1),
  taskId: z.string().min(1),
  producer: z.enum(['user', 'personal', 'codex', 'agy', 'external', 'system']),
  type: ArtifactTypeSchema,
  mimeType: z.string().optional(),
  title: z.string().min(1),
  summary: z.string(),
  filePath: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
});

export const ApprovalRequestSchema = z.object({
  id: z.string().min(1),
  roomId: z.string().min(1),
  taskId: z.string().min(1),
  agent: AgentKindSchema,
  toolName: z.string().min(1),
  description: z.string(),
  payload: z.record(z.string(), z.unknown()),
  status: ApprovalStatusSchema,
  createdAt: z.number().int().nonnegative(),
  resolvedAt: z.number().int().nonnegative().optional(),
});

export const ResolveApprovalInputSchema = z.object({
  approved: z.boolean(),
});
