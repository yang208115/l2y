import { z } from 'zod';

export const AgentKindSchema = z.enum(['personal', 'codex', 'agy']);

export const ProviderKindSchema = z.enum([
  'openai',
  'anthropic',
  'google',
  'openai-compatible',
  'chatgpt-oauth',
]);

export const ReasoningEffortSchema = z.enum([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

export const SenderTypeSchema = z.enum([
  'user',
  'personal',
  'codex',
  'agy',
  'external',
  'system',
]);

export const TaskStatusSchema = z.enum([
  'queued',
  'running',
  'waiting_approval',
  'completed',
  'failed',
  'cancelled',
]);

export const ArtifactTypeSchema = z.enum([
  'git_diff',
  'command_log',
  'file_snapshot',
  'structured_json',
  'markdown_report',
  'uploaded_file',
  'generated_image',
]);

export const MAX_UPLOAD_FILES_PER_REQUEST = 10;
export const MAX_UPLOAD_FILE_BYTES = 15 * 1024 * 1024;
export const MAX_UPLOAD_TOTAL_BYTES = 40 * 1024 * 1024;
export const MAX_SHARE_UPLOAD_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_SHARE_MESSAGE_CHARS = 4000;

export const ApprovalStatusSchema = z.enum([
  'pending',
  'approved',
  'denied',
  'timeout',
]);

export const DEFAULT_PERSONAL_TOOLS = [
  'read_file',
  'list_dir',
  'find_files',
  'search_text',
  'git_status_diff',
  'edit_file',
  'write_file',
  'run_command',
  'ask_question',
  'remember',
  'recall_memory',
  'forget_memory',
  'search_personal_archive',
  'propose_profile_memory',
  'use_skill',
  'delegate_agent',
  'web_search',
  'web_fetch',
  'generate_image',
] as const;

export const DEFAULT_PERSONAL_MAX_STEPS = 20;
export const MIN_PERSONAL_MAX_STEPS = 1;
export const MAX_PERSONAL_MAX_STEPS = 50;

export const PersonaSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(64),
  avatar: z.string().max(128).optional(),
  systemPrompt: z.string(),
  provider: ProviderKindSchema,
  model: z.string().min(1),
  baseUrl: z.string().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxSteps: z.number().int().min(MIN_PERSONAL_MAX_STEPS).max(MAX_PERSONAL_MAX_STEPS).optional(),
  enabledTools: z.array(z.string()),
  enabledSkills: z.array(z.string()).optional(),
  enabledMcpServerIds: z.array(z.string()).optional(),
  enabledAgentIds: z.array(z.string()).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const CreatePersonaInputSchema = z.object({
  name: z.string().trim().min(1).max(64),
  avatar: z.string().trim().max(128).optional(),
  systemPrompt: z.string().default(''),
  provider: ProviderKindSchema.default('openai-compatible'),
  model: z.string().trim().min(1).default('gpt-4o-mini'),
  baseUrl: z.string().trim().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxSteps: z.number().int().min(MIN_PERSONAL_MAX_STEPS).max(MAX_PERSONAL_MAX_STEPS).optional(),
  enabledTools: z
    .array(z.string())
    .default([...DEFAULT_PERSONAL_TOOLS]),
  enabledSkills: z.array(z.string()).optional(),
  enabledMcpServerIds: z.array(z.string()).optional(),
  enabledAgentIds: z.array(z.string()).optional(),
});

export const UpdatePersonaInputSchema = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  avatar: z.string().trim().max(128).optional(),
  systemPrompt: z.string().optional(),
  provider: ProviderKindSchema.optional(),
  model: z.string().trim().min(1).optional(),
  baseUrl: z.string().trim().optional(),
  reasoningEffort: z.union([ReasoningEffortSchema, z.literal('')]).optional(),
  temperature: z.number().min(0).max(2).nullable().optional(),
  maxSteps: z.number().int().min(MIN_PERSONAL_MAX_STEPS).max(MAX_PERSONAL_MAX_STEPS).nullable().optional(),
  enabledTools: z.array(z.string()).optional(),
  enabledSkills: z.array(z.string()).nullable().optional(),
  enabledMcpServerIds: z.array(z.string()).nullable().optional(),
  enabledAgentIds: z.array(z.string()).nullable().optional(),
});

export const ApprovalModeSchema = z.enum(['manual', 'ai_guard', 'auto']);

export const DEFAULT_APPROVAL_MODE = 'manual' as const;

export const SafetyGuardActionSchema = z.enum(['allow', 'ask_user', 'block']);

export const SafetyGuardUtilityReviewDecisionSchema = z.enum(['allow', 'ask_user']);

export const SafetyGuardUtilityReviewSchema = z.object({
  decision: SafetyGuardUtilityReviewDecisionSchema,
  reason: z.string(),
  model: z.string().optional(),
  provider: ProviderKindSchema.optional(),
  latencyMs: z.number().nonnegative().default(0),
  failed: z.boolean().default(false),
});

export const SafetyGuardVerdictSchema = z.object({
  action: SafetyGuardActionSchema,
  reason: z.string(),
  maxRiskScore: z.number().min(0).max(1),
  topRisk: z.string().optional(),
  overallAction: SafetyGuardActionSchema.optional(),
  overallActionProbs: z.record(z.string(), z.number()).optional(),
  riskLevelScore: z.number().min(0).max(3).optional(),
  staticSignals: z.array(z.string()).default([]),
  degraded: z.boolean().default(false),
  inputTokens: z.number().int().nonnegative().default(0),
  latencyMs: z.number().nonnegative().default(0),
  requestId: z.string().optional(),
  utilityReview: SafetyGuardUtilityReviewSchema.optional(),
});

export const RoomSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).max(120),
  workspacePath: z.string().default(''),
  defaultPersonaId: z.string().min(1),
  participants: z.array(AgentKindSchema).min(1),
  approvalMode: ApprovalModeSchema.default('manual'),
  autoApprove: z.boolean().default(false),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const CreateRoomInputSchema = z.object({
  title: z.string().trim().min(1).max(120).default('New session'),
  workspacePath: z.string().trim().optional(),
  defaultPersonaId: z.string().trim().min(1).optional(),
  participants: z.array(AgentKindSchema).min(1).default(['personal', 'codex', 'agy']),
  approvalMode: ApprovalModeSchema.optional(),
  autoApprove: z.boolean().optional(),
});

export const UpdateRoomInputSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  workspacePath: z.string().trim().optional(),
  defaultPersonaId: z.string().trim().min(1).optional(),
  participants: z.array(AgentKindSchema).min(1).optional(),
  approvalMode: ApprovalModeSchema.optional(),
  autoApprove: z.boolean().optional(),
});

export const WorkspaceSchema = z.object({
  path: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const AddWorkspaceInputSchema = z.object({
  path: z.string().trim().min(1),
});

export const DEFAULT_MAX_HANDOFFS = 3;
export const MIN_MAX_HANDOFFS = 0;
export const MAX_MAX_HANDOFFS = 20;

export const ProviderSettingsSchema = z.object({
  openaiApiKey: z.string().trim().optional(),
  openaiBaseUrl: z.string().trim().optional(),
  anthropicApiKey: z.string().trim().optional(),
  googleApiKey: z.string().trim().optional(),
});

export const UpdateProviderSettingsInputSchema = ProviderSettingsSchema.extend({
  maxHandoffs: z.number().int().min(MIN_MAX_HANDOFFS).max(MAX_MAX_HANDOFFS).optional(),
  defaultApprovalMode: ApprovalModeSchema.optional(),
}).strict();

export const SettingValueSourceSchema = z.enum(['local', 'env', 'none']);

export const ProviderSettingsStatusSchema = z.object({
  openaiBaseUrl: z.string(),
  hasOpenaiApiKey: z.boolean(),
  openaiApiKeyHint: z.string(),
  hasAnthropicApiKey: z.boolean(),
  anthropicApiKeyHint: z.string(),
  hasGoogleApiKey: z.boolean(),
  googleApiKeyHint: z.string(),
  maxHandoffs: z.number().int().min(MIN_MAX_HANDOFFS).max(MAX_MAX_HANDOFFS),
  defaultApprovalMode: ApprovalModeSchema,
  openaiApiKeySource: SettingValueSourceSchema.optional(),
  openaiBaseUrlSource: SettingValueSourceSchema.optional(),
  anthropicApiKeySource: SettingValueSourceSchema.optional(),
  googleApiKeySource: SettingValueSourceSchema.optional(),
});

export const UtilityAiKeySourceSchema = z.enum([
  'dedicated',
  'global',
  'env',
  'oauth',
  'none',
]);

export const UtilityAiSettingsStatusSchema = z.object({
  provider: ProviderKindSchema,
  model: z.string(),
  baseUrl: z.string(),
  hasDedicatedApiKey: z.boolean(),
  apiKeyHint: z.string(),
  apiKeySource: UtilityAiKeySourceSchema,
  configured: z.boolean(),
  targetLanguage: z.string(),
  translateReasoning: z.boolean(),
  translatePlan: z.boolean(),
  autoTitleOnPlan: z.boolean(),
  safetyGuardAskUserReview: z.boolean(),
  safetyGuardReady: z.boolean().optional(),
});

export const UpdateUtilityAiSettingsInputSchema = z.strictObject({
  provider: ProviderKindSchema.optional(),
  model: z.string().trim().max(160).optional(),
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().trim().optional(),
  targetLanguage: z.string().trim().min(1).max(40).optional(),
  translateReasoning: z.boolean().optional(),
  translatePlan: z.boolean().optional(),
  autoTitleOnPlan: z.boolean().optional(),
  safetyGuardAskUserReview: z.boolean().optional(),
});

export const UtilityAiModelsRequestSchema = z.object({
  provider: ProviderKindSchema.optional(),
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().trim().optional(),
});

export const UtilityAiTestRequestSchema = z.object({
  provider: ProviderKindSchema.optional(),
  model: z.string().trim().max(160).optional(),
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().trim().optional(),
});

export const UtilityAiTestResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  reply: z.string().optional(),
  error: z.string().optional(),
});

export const TranslateMessageInputSchema = z.object({
  target: z.enum(['reasoning', 'plan']),
  segmentIndex: z.number().int().nonnegative().optional(),
  toolCallId: z.string().min(1).optional(),
  force: z.boolean().default(true),
});

export const TranslateDraftInputSchema = z.object({
  target: z.literal('plan'),
  toolCallId: z.string().min(1),
  force: z.boolean().default(true),
});

const ToolCallSchema = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
  status: z.enum(['completed', 'error']),
  inputSummary: z.string().optional(),
  inputDetail: z.string().optional(),
  outputSummary: z.string().optional(),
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

export const ProviderModelOptionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  provider: ProviderKindSchema,
});

export const ProviderConnectionTestResultSchema = z.object({
  ok: z.boolean(),
  provider: ProviderKindSchema,
  source: z.enum(['live', 'preset']),
  models: z.array(ProviderModelOptionSchema),
  latencyMs: z.number().int().nonnegative(),
  error: z.string().optional(),
  warning: z.string().optional(),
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

export const AgyCapabilitiesSchema = z.object({
  available: z.boolean(),
  defaultModel: z.string().optional(),
  defaultThoughtLevel: z.string().optional(),
  selectedModel: z.string().optional(),
  selectedThoughtLevel: z.string().optional(),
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

export const CodexCapabilitiesSchema = z.object({
  available: z.boolean(),
  commands: z.array(AgentSlashCommandSchema),
  model: z.string().optional(),
  selectedModel: z.string().optional(),
  models: z.array(z.object({
    value: z.string().min(1),
    name: z.string().min(1),
  })).default([]),
  modelsError: z.string().optional(),
  reasoningEffort: z.string().optional(),
  error: z.string().optional(),
});

export const UpdateCodexConfigInputSchema = z.strictObject({
  model: z.string().trim().min(1).max(256).nullable(),
});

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
  }),
  z.object({
    type: z.literal('tool_output'),
    toolCallId: z.string(),
    toolName: z.string(),
    output: z.string(),
    mode: z.enum(['append', 'replace']).optional(),
  }),
  z.object({
    type: z.literal('tool_end'),
    toolCallId: z.string(),
    toolName: z.string(),
    outputSummary: z.string(),
    isError: z.boolean().optional(),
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

// --- Skills ---

export const SkillScopeSchema = z.enum(['global', 'workspace']);
export const SkillSourceSchema = z.enum(['db', 'filesystem', 'plugin']);
export const SkillSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'Skill slug must start with alphanumeric and contain only a-z, 0-9, -, _ (max 64 chars)');

export const SkillSchema = z.object({
  id: z.string().min(1),
  slug: SkillSlugSchema,
  name: z.string().min(1).max(80),
  description: z.string().max(400),
  content: z.string().min(1).max(262_144),
  scope: SkillScopeSchema,
  workspacePath: z.string().default(''),
  tags: z.array(z.string()).default([]),
  enabled: z.boolean().default(true),
  source: SkillSourceSchema.default('db'),
  filePath: z.string().optional(),
  pluginId: z.string().min(1).optional(),
  pluginName: z.string().min(1).optional(),
  pluginVersion: z.string().min(1).optional(),
  conflictReason: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const CreateSkillInputSchema = z.object({
  slug: SkillSlugSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).default(''),
  content: z.string().trim().min(1).max(64_000),
  scope: SkillScopeSchema.default('global'),
  workspacePath: z.string().trim().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  enabled: z.boolean().default(true),
});

export const UpdateSkillInputSchema = z.object({
  slug: SkillSlugSchema.optional(),
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(400).optional(),
  content: z.string().trim().min(1).max(64_000).optional(),
  scope: SkillScopeSchema.optional(),
  workspacePath: z.string().trim().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  enabled: z.boolean().optional(),
});

export const ImportSkillInputSchema = z
  .object({
    markdown: z.string().trim().min(1).max(80_000).optional(),
    filePath: z.string().trim().min(1).optional(),
    slug: SkillSlugSchema.optional(),
    scope: SkillScopeSchema.default('global'),
    workspacePath: z.string().trim().optional(),
    enabled: z.boolean().default(true),
    overwrite: z.boolean().default(true),
  })
  .refine((val) => Boolean(val.markdown || val.filePath), {
    message: 'Either markdown or filePath is required.',
  });

export const ScannedSkillPreviewSchema = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  tags: z.array(z.string()),
  filePath: z.string(),
  content: z.string(),
});

// --- MCP Servers ---

export const McpTransportSchema = z.enum(['stdio', 'http', 'sse']);
export const McpApprovalModeSchema = z.enum(['always', 'write_only', 'never']);
export const McpServerSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, 'MCP slug must start with alphanumeric and contain only a-z, 0-9, -, _ (max 48 chars)');

export const McpToolInfoSchema = z.object({
  name: z.string(),
  exposedName: z.string().optional(),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
});

export const McpServerSchema = z.object({
  id: z.string().min(1),
  slug: McpServerSlugSchema,
  name: z.string().min(1).max(80),
  description: z.string().max(400).default(''),
  transport: McpTransportSchema,
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  cwd: z.string().optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).default({}),
  enabled: z.boolean().default(true),
  approvalMode: McpApprovalModeSchema.default('always'),
  timeoutMs: z.number().int().min(1000).max(300_000).default(30_000),
  source: z.enum(['db', 'plugin']).default('db'),
  pluginId: z.string().min(1).optional(),
  pluginName: z.string().min(1).optional(),
  conflictReason: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

function validateMcpServerFields(
  val: { transport?: 'stdio' | 'http' | 'sse'; command?: string | null; url?: string | null },
  ctx: z.RefinementCtx,
): void {
  if (val.transport === 'stdio' && !val.command?.trim()) {
    ctx.addIssue({
      code: 'custom',
      path: ['command'],
      message: 'stdio transport requires a non-empty command.',
    });
  }
  if ((val.transport === 'http' || val.transport === 'sse')) {
    const rawUrl = val.url?.trim();
    if (!rawUrl) {
      ctx.addIssue({
        code: 'custom',
        path: ['url'],
        message: `${val.transport} transport requires a url.`,
      });
    } else {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          ctx.addIssue({
            code: 'custom',
            path: ['url'],
            message: 'MCP URL must use http:// or https://.',
          });
        }
      } catch {
        ctx.addIssue({
          code: 'custom',
          path: ['url'],
          message: 'Invalid MCP URL.',
        });
      }
    }
  }
}

export const CreateMcpServerInputSchema = z
  .object({
    slug: McpServerSlugSchema,
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(400).default(''),
    transport: McpTransportSchema.default('stdio'),
    command: z.string().trim().optional(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
    cwd: z.string().trim().optional(),
    url: z.string().trim().optional(),
    headers: z.record(z.string(), z.string()).default({}),
    enabled: z.boolean().default(true),
    approvalMode: McpApprovalModeSchema.default('always'),
    timeoutMs: z.number().int().min(1000).max(300_000).default(30_000),
  })
  .superRefine((val, ctx) => validateMcpServerFields(val, ctx));

export const UpdateMcpServerInputSchema = z
  .object({
    slug: McpServerSlugSchema.optional(),
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(400).optional(),
    transport: McpTransportSchema.optional(),
    command: z.string().trim().nullable().optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().trim().nullable().optional(),
    url: z.string().trim().nullable().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().optional(),
    approvalMode: McpApprovalModeSchema.optional(),
    timeoutMs: z.number().int().min(1000).max(300_000).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.transport) {
      validateMcpServerFields(val, ctx);
    }
  });

export const McpServerTestResultSchema = z.object({
  ok: z.boolean(),
  serverId: z.string(),
  serverSlug: z.string(),
  tools: z.array(McpToolInfoSchema),
  latencyMs: z.number().nonnegative(),
  error: z.string().optional(),
});

export const ImportMcpJsonInputSchema = z.object({
  json: z.string().trim().min(1).max(200_000),
  approvalMode: McpApprovalModeSchema.default('always'),
  overwrite: z.boolean().default(true),
});

// --- Custom Agents ---

export const RESERVED_AGENT_SLUGS = new Set(['personal', 'codex', 'agy']);

export const CustomAgentSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, 'Agent slug must start with alphanumeric and contain only a-z, 0-9, -, _ (max 48 chars)')
  .refine((slug) => !RESERVED_AGENT_SLUGS.has(slug), {
    message: 'Slug cannot be a built-in agent name (personal, codex, agy).',
  });

export const CustomAgentSchema = z.object({
  id: z.string().min(1),
  slug: CustomAgentSlugSchema,
  name: z.string().min(1).max(64),
  avatar: z.string().max(128).optional(),
  description: z.string().max(400).default(''),
  systemPrompt: z.string(),
  provider: ProviderKindSchema.optional(),
  model: z.string().min(1).optional(),
  baseUrl: z.string().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxSteps: z.number().int().min(MIN_PERSONAL_MAX_STEPS).max(MAX_PERSONAL_MAX_STEPS).optional(),
  enabledTools: z.array(z.string()).default([]),
  enabledSkills: z.array(z.string()).optional(),
  enabledMcpServerIds: z.array(z.string()).optional(),
  enabled: z.boolean().default(true),
  source: z.enum(['db', 'plugin']).default('db'),
  pluginId: z.string().min(1).optional(),
  pluginName: z.string().min(1).optional(),
  pluginVersion: z.string().min(1).optional(),
  modelProfile: z.enum(['room_persona', 'utility']).optional(),
  allowAutoHandoff: z.boolean().optional(),
  conflictReason: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

// --- Local Declarative Plugins ---

export const PluginIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, 'Plugin id must be lowercase alphanumeric with - or _ (max 48 chars)');

export const PluginSkillIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, 'Plugin skill id must be lowercase alphanumeric with - or _ (max 48 chars)');

export const PluginVersionSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/, 'Invalid plugin version');

export const PluginModelProfileSchema = z.enum(['room_persona', 'utility']);

export const WORKBENCH_BUILTIN_TOOL_SLUGS = ['review', 'file', 'terminal', 'launcher'] as const;

export const PluginEventTopicSchema = z.enum(['task_lifecycle', 'task_usage']);

export const PluginPanelTemplateSchema = z.enum(['room_task_stats']);

export const PluginPanelIconSchema = z.enum(['activity', 'bar_chart', 'clock', 'gauge', 'sparkles']);

export const PluginPanelContributionSchema = z.strictObject({
  id: PluginSkillIdSchema,
  title: z.string().trim().min(1).max(48),
  description: z.string().trim().max(240).default(''),
  icon: PluginPanelIconSchema.default('bar_chart'),
  template: PluginPanelTemplateSchema,
  events: z.array(PluginEventTopicSchema).max(4).default(['task_lifecycle', 'task_usage']),
});

export const PluginSkillContributionSchema = z.strictObject({
  id: PluginSkillIdSchema,
  path: z.string().min(1).max(260),
});

export const PluginAgentContributionSchema = z.strictObject({
  id: PluginSkillIdSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).default(''),
  avatar: z.string().trim().max(16).optional(),
  promptPath: z.string().min(1).max(260),
  allowedTools: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
  allowedSkills: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  allowedMcp: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  maxSteps: z.number().int().min(1).max(20).optional(),
  modelProfile: PluginModelProfileSchema.optional(),
});

export const PluginMcpContributionSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('bind_host'),
    id: PluginSkillIdSchema,
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(400).default(''),
    suggestedHostSlug: z.string().trim().min(1).max(48).optional(),
  }),
  z.strictObject({
    mode: z.literal('declared'),
    id: PluginSkillIdSchema,
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(400).default(''),
    transport: McpTransportSchema,
    command: z.string().trim().min(1).max(240).optional(),
    args: z.array(z.string().max(400)).max(32).default([]),
    cwd: z.string().trim().max(260).optional(),
    envKeys: z.array(z.string().trim().regex(/^[A-Z_][A-Z0-9_]{0,63}$/)).max(32).default([]),
    url: z.string().trim().max(500).optional(),
    headerKeys: z.array(z.string().trim().regex(/^[A-Za-z0-9-]{1,64}$/)).max(16).default([]),
    approvalMode: z.enum(['always', 'write_only']).default('always'),
    timeoutMs: z.number().int().min(1000).max(60_000).default(30_000),
  }),
]);

export const PluginRuntimeCapabilitySchema = z.enum([
  'agent',
  'http',
  'ws',
  'tools',
  'storage',
  'network',
]);

export const PluginConfigFieldTypeSchema = z.enum([
  'string',
  'secret',
  'number',
  'boolean',
  'select',
  'persona',
  'string_list',
]);

export const PluginConfigOptionSchema = z.strictObject({
  value: z.string().min(1).max(120),
  label: z.string().trim().min(1).max(120),
});

export const PluginConfigFieldSchema = z.strictObject({
  key: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  label: z.string().trim().min(1).max(80),
  type: PluginConfigFieldTypeSchema,
  description: z.string().trim().max(300).optional(),
  required: z.boolean().default(false),
  default: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).optional(),
  placeholder: z.string().max(200).optional(),
  options: z.array(PluginConfigOptionSchema).max(50).optional(),
});

export const PluginRuntimeUiManifestSchema = z.strictObject({
  entry: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(300).optional(),
});

export const PluginRuntimeManifestSchema = z.strictObject({
  entry: z.string().trim().min(1).max(260),
  scope: z.enum(['global']).default('global'),
  capabilities: z.array(PluginRuntimeCapabilitySchema).max(10).default(['agent']),
  configSchema: z.array(PluginConfigFieldSchema).max(40).default([]),
  ui: PluginRuntimeUiManifestSchema.optional(),
});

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

export const PluginContributesSchema = z
  .strictObject({
    skills: z.array(PluginSkillContributionSchema).max(50).default([]),
    agents: z.array(PluginAgentContributionSchema).max(20).default([]),
    mcp: z.array(PluginMcpContributionSchema).max(10).default([]),
    panels: z.array(PluginPanelContributionSchema).max(10).default([]),
  })
  .superRefine((val, ctx) => {
    const seenSkills = new Set<string>();
    val.skills.forEach((skill, idx) => {
      if (seenSkills.has(skill.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['skills', idx, 'id'],
          message: `Duplicate plugin skill id "${skill.id}".`,
        });
      }
      seenSkills.add(skill.id);
    });

    const seenAgents = new Set<string>();
    val.agents.forEach((agent, idx) => {
      if (seenAgents.has(agent.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['agents', idx, 'id'],
          message: `Duplicate plugin agent id "${agent.id}".`,
        });
      }
      seenAgents.add(agent.id);
    });

    const seenPanels = new Set<string>();
    val.panels.forEach((panel, idx) => {
      if (seenPanels.has(panel.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['panels', idx, 'id'],
          message: `Duplicate plugin panel id "${panel.id}".`,
        });
      }
      seenPanels.add(panel.id);
    });

    const seenMcp = new Set<string>();
    val.mcp.forEach((mcp, idx) => {
      if (seenMcp.has(mcp.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['mcp', idx, 'id'],
          message: `Duplicate plugin MCP id "${mcp.id}".`,
        });
      }
      seenMcp.add(mcp.id);

      if (mcp.mode === 'declared') {
        if (mcp.transport === 'stdio') {
          if (!mcp.command?.trim()) {
            ctx.addIssue({
              code: 'custom',
              path: ['mcp', idx, 'command'],
              message: `Declared stdio MCP "${mcp.id}" requires command.`,
            });
          }
          if (mcp.url?.trim()) {
            ctx.addIssue({
              code: 'custom',
              path: ['mcp', idx, 'url'],
              message: `Declared stdio MCP "${mcp.id}" must not specify url.`,
            });
          }
        } else {
          if (!mcp.url?.trim()) {
            ctx.addIssue({
              code: 'custom',
              path: ['mcp', idx, 'url'],
              message: `Declared ${mcp.transport} MCP "${mcp.id}" requires url.`,
            });
          } else {
            try {
              const parsedUrl = new URL(mcp.url);
              if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
                throw new Error('protocol');
              }
            } catch {
              ctx.addIssue({
                code: 'custom',
                path: ['mcp', idx, 'url'],
                message: `Declared ${mcp.transport} MCP "${mcp.id}" url must use http:// or https://.`,
              });
            }
          }
          if (mcp.command?.trim()) {
            ctx.addIssue({
              code: 'custom',
              path: ['mcp', idx, 'command'],
              message: `Declared ${mcp.transport} MCP "${mcp.id}" must not specify command.`,
            });
          }
        }
      }
    });
  });

export const PluginManifestSchema = z
  .strictObject({
    apiVersion: z.literal(1),
    id: PluginIdSchema,
    name: z.string().trim().min(1).max(80),
    version: PluginVersionSchema,
    description: z.string().trim().max(400).optional(),
    contributes: PluginContributesSchema.default({
      skills: [],
      agents: [],
      mcp: [],
      panels: [],
    }),
    runtime: PluginRuntimeManifestSchema.optional(),
  })
  .superRefine((manifest, ctx) => {
    if (
      manifest.contributes.skills.length === 0
      && manifest.contributes.agents.length === 0
      && manifest.contributes.mcp.length === 0
      && manifest.contributes.panels.length === 0
      && !manifest.runtime
    ) {
      ctx.addIssue({
        code: 'custom',
        path: [],
        message: 'Plugin must declare at least one contribution (skills/agents/mcp/panels) or runtime.',
      });
    }
    if (manifest.runtime) {
      const seenKeys = new Set<string>();
      manifest.runtime.configSchema.forEach((field, idx) => {
        if (seenKeys.has(field.key)) {
          ctx.addIssue({
            code: 'custom',
            path: ['runtime', 'configSchema', idx, 'key'],
            message: `Duplicate runtime config field key "${field.key}".`,
          });
        }
        seenKeys.add(field.key);
      });
    }
    manifest.contributes.skills.forEach((skill, idx) => {
      const combined = `${manifest.id}-${skill.id}`;
      const parsed = SkillSlugSchema.safeParse(combined);
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          path: ['contributes', 'skills', idx, 'id'],
          message: `Combined command slug "${combined}" is invalid or exceeds 64 characters.`,
        });
      }
    });
    manifest.contributes.agents.forEach((agent, idx) => {
      const combined = `${manifest.id}-${agent.id}`;
      const parsed = CustomAgentSlugSchema.safeParse(combined);
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          path: ['contributes', 'agents', idx, 'id'],
          message: `Combined agent slug "${combined}" is invalid, reserved, or exceeds 48 characters.`,
        });
      }
    });
    manifest.contributes.mcp.forEach((mcp, idx) => {
      if (mcp.mode !== 'declared') return;
      const combined = `${manifest.id}-${mcp.id}`;
      const parsed = McpServerSlugSchema.safeParse(combined);
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          path: ['contributes', 'mcp', idx, 'id'],
          message: `Combined MCP slug "${combined}" is invalid or exceeds 48 characters.`,
        });
      }
    });
    const builtinPanelSlugSet = new Set<string>(WORKBENCH_BUILTIN_TOOL_SLUGS);
    manifest.contributes.panels.forEach((panel, idx) => {
      const combined = `${manifest.id}-${panel.id}`;
      const parsed = SkillSlugSchema.safeParse(combined);
      if (!parsed.success) {
        ctx.addIssue({
          code: 'custom',
          path: ['contributes', 'panels', idx, 'id'],
          message: `Combined panel slug "${combined}" is invalid or exceeds 64 characters.`,
        });
      } else if (builtinPanelSlugSet.has(parsed.data)) {
        ctx.addIssue({
          code: 'custom',
          path: ['contributes', 'panels', idx, 'id'],
          message: `Combined panel slug "${combined}" conflicts with a built-in workbench tool.`,
        });
      }
    });
  });

export const PluginSkillSnapshotSchema = z.object({
  id: z.string().min(1),
  skillId: PluginSkillIdSchema,
  slug: SkillSlugSchema,
  relativePath: z.string().min(1),
  name: z.string().min(1).max(80),
  description: z.string().max(400),
  content: z.string().min(1).max(262_144),
  tags: z.array(z.string()).default([]),
  byteSize: z.number().int().positive(),
});

export const PluginAgentSnapshotSchema = z.object({
  id: z.string().min(1),
  agentId: PluginSkillIdSchema,
  slug: CustomAgentSlugSchema,
  relativePath: z.string().min(1),
  name: z.string().min(1).max(80),
  description: z.string().max(400).default(''),
  avatar: z.string().max(16).optional(),
  systemPrompt: z.string().min(1).max(262_144),
  allowedTools: z.array(z.string()).default([]),
  allowedSkills: z.array(z.string()).optional(),
  allowedMcp: z.array(z.string()).optional(),
  maxSteps: z.number().int().min(1).max(20).optional(),
  modelProfile: PluginModelProfileSchema.optional(),
  byteSize: z.number().int().positive(),
});

export const PluginMcpSnapshotSchema = z.object({
  id: z.string().min(1),
  mcpId: PluginSkillIdSchema,
  slug: McpServerSlugSchema,
  mode: z.enum(['bind_host', 'declared']),
  name: z.string().min(1).max(80),
  description: z.string().max(400).default(''),
  suggestedHostSlug: z.string().optional(),
  transport: McpTransportSchema.optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  envKeys: z.array(z.string()).optional(),
  url: z.string().optional(),
  headerKeys: z.array(z.string()).optional(),
  approvalMode: z.enum(['always', 'write_only']).optional(),
  timeoutMs: z.number().int().min(1000).max(60_000).optional(),
});

export const PluginPanelSnapshotSchema = z.object({
  id: z.string().min(1),
  panelId: PluginSkillIdSchema,
  slug: SkillSlugSchema,
  title: z.string().min(1).max(48),
  description: z.string().max(240).default(''),
  icon: PluginPanelIconSchema.default('bar_chart'),
  template: PluginPanelTemplateSchema,
  events: z.array(PluginEventTopicSchema).default([]),
});

export const ResolvedPluginPanelSchema = z.object({
  id: z.string().min(1),
  panelId: PluginSkillIdSchema,
  slug: SkillSlugSchema,
  title: z.string().min(1).max(48),
  description: z.string().max(240).default(''),
  icon: PluginPanelIconSchema.default('bar_chart'),
  template: PluginPanelTemplateSchema,
  pluginId: PluginIdSchema,
  pluginName: z.string().min(1).max(80),
  pluginVersion: PluginVersionSchema,
  requestedEvents: z.array(PluginEventTopicSchema).default([]),
  grantedEvents: z.array(PluginEventTopicSchema).default([]),
  enabled: z.boolean().default(true),
  conflictReason: z.string().optional(),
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

export const CreateCustomAgentInputSchema = z.object({
  slug: CustomAgentSlugSchema,
  name: z.string().trim().min(1).max(64),
  avatar: z.string().trim().max(128).optional(),
  description: z.string().trim().max(400).default(''),
  systemPrompt: z.string().default(''),
  provider: ProviderKindSchema.optional(),
  model: z.string().trim().min(1).optional(),
  baseUrl: z.string().trim().optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxSteps: z.number().int().min(MIN_PERSONAL_MAX_STEPS).max(MAX_PERSONAL_MAX_STEPS).optional(),
  enabledTools: z.array(z.string()).default(['read_file', 'list_dir', 'find_files', 'search_text', 'git_status_diff', 'recall_memory']),
  enabledSkills: z.array(z.string()).optional(),
  enabledMcpServerIds: z.array(z.string()).optional(),
  enabled: z.boolean().default(true),
});

export const UpdateCustomAgentInputSchema = z.object({
  slug: CustomAgentSlugSchema.optional(),
  name: z.string().trim().min(1).max(64).optional(),
  avatar: z.string().trim().max(128).nullable().optional(),
  description: z.string().trim().max(400).optional(),
  systemPrompt: z.string().optional(),
  provider: ProviderKindSchema.nullable().optional(),
  model: z.string().trim().min(1).nullable().optional(),
  baseUrl: z.string().trim().nullable().optional(),
  reasoningEffort: z.union([ReasoningEffortSchema, z.literal('')]).nullable().optional(),
  temperature: z.number().min(0).max(2).nullable().optional(),
  maxSteps: z.number().int().min(MIN_PERSONAL_MAX_STEPS).max(MAX_PERSONAL_MAX_STEPS).nullable().optional(),
  enabledTools: z.array(z.string()).optional(),
  enabledSkills: z.array(z.string()).nullable().optional(),
  enabledMcpServerIds: z.array(z.string()).nullable().optional(),
  enabled: z.boolean().optional(),
});

export const ProfileAtomCategorySchema = z.enum(['fact', 'preference', 'project', 'style']);

export const ProfileCapsuleSchema = z.object({
  id: z.string().trim().min(1),
  category: z.string().trim().min(1),
  trigger: z.string().trim().min(1),
  content: z.string().trim().min(1),
  updated_at: z.string().trim().min(1),
});

export const ProfileAtomSchema = z.object({
  id: z.string().trim().min(1),
  category: ProfileAtomCategorySchema.optional(),
  topic: z.string().trim().optional(),
  statement: z.string().trim().min(1),
  current_state: z.string().trim().optional(),
  evolution: z.string().trim().optional(),
  key_entities: z.array(z.string().trim().min(1)).optional(),
  confidence: z.string().trim().optional(),
  latest_month: z.string().trim().optional(),
  month: z.string().trim().optional(),
  updated_at: z.string().trim().optional(),
  source: z.string().trim().optional(),
});

export const ProfileMemoryProposalSchema = z.object({
  proposal_id: z.string().min(1),
  created_at: z.string().min(1),
  month: z.string().regex(/^\d{4}-\d{2}$/),
  category: ProfileAtomCategorySchema,
  topic: z.string().min(1),
  statement: z.string().min(1),
  target_capsule_id: z.string().optional(),
  source: z.string().optional(),
  archived_at: z.string().optional(),
});

export const ProfileValidationIssueSchema = z.object({
  code: z.string().min(1),
  severity: z.enum(['error', 'warning']),
  field: z.string().min(1),
  message: z.string().min(1),
});

export const ProfileBundleValidationSchema = z.object({
  ok: z.boolean(),
  errors: z.array(ProfileValidationIssueSchema),
  warnings: z.array(ProfileValidationIssueSchema),
});

export const ProfilePathSourceSchema = z.enum(['settings', 'env', 'default']);
export const ProfileArchiveSourceSchema = z.enum(['settings', 'env', 'bundle']);

export const ProfileFileStateSchema = z.object({
  exists: z.boolean(),
  bytes: z.number().int().nonnegative().optional(),
  chars: z.number().int().nonnegative().optional(),
  count: z.number().int().nonnegative().optional(),
  parseError: z.string().optional(),
});

export const ProfileMemoryStatusSchema = z.object({
  enabled: z.boolean(),
  dir: z.string(),
  dirSource: ProfilePathSourceSchema,
  dirExists: z.boolean(),
  defaultDir: z.string(),
  archiveDbPath: z.string(),
  archiveDbSource: ProfileArchiveSourceSchema,
  archiveAvailable: z.boolean(),
  archiveEntryCount: z.number().int().nonnegative().optional(),
  files: z.object({
    coreProfile: ProfileFileStateSchema,
    capsules: ProfileFileStateSchema,
    atomsReduced: ProfileFileStateSchema,
    preferenceRubric: ProfileFileStateSchema,
    archiveDb: ProfileFileStateSchema,
    inbox: ProfileFileStateSchema,
    inboxArchived: ProfileFileStateSchema,
    localPrivacyTerms: ProfileFileStateSchema,
    c2cAliasMap: ProfileFileStateSchema,
  }),
  coreProfileChars: z.number().int().nonnegative(),
  coreProfilePreview: z.string(),
  atomCounts: z.object({
    fact: z.number().int().nonnegative(),
    preference: z.number().int().nonnegative(),
    project: z.number().int().nonnegative(),
    style: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  capsules: z.array(ProfileCapsuleSchema),
  inbox: z.array(ProfileMemoryProposalSchema),
  validation: ProfileBundleValidationSchema,
});

export const UpdateProfileMemoryConfigInputSchema = z.object({
  profileMemoryDir: z.string().trim().max(1000).optional(),
  profileArchiveDbPath: z.string().trim().max(1000).optional(),
});

export const ImportProfileMemoryInputSchema = z.object({
  sourceDir: z.string().trim().min(1).max(1000),
  mode: z.enum(['copy', 'bind']).default('copy'),
  overwrite: z.boolean().default(true),
});

export const ProfileAtomUpsertSchema = z
  .object({
    id: z.string().trim().min(1).optional(),
    category: ProfileAtomCategorySchema,
    topic: z.string().trim().max(160).optional(),
    statement: z.string().trim().min(1).max(2000).optional(),
    current_state: z.string().trim().min(1).max(2000).optional(),
    evolution: z.string().trim().max(2000).optional(),
    key_entities: z.array(z.string().trim().min(1).max(120)).optional(),
    confidence: z.string().trim().max(40).optional(),
    latest_month: z.string().trim().regex(/^\d{4}-\d{2}$/).optional(),
    month: z.string().trim().regex(/^\d{4}-\d{2}$/).optional(),
    updated_at: z.string().trim().optional(),
  })
  .refine((val) => Boolean(val.statement?.trim() || val.current_state?.trim()), {
    message: 'Either statement or current_state is required.',
  });

export const ProfileCapsuleUpsertSchema = z.object({
  id: z.string().trim().min(1).max(120),
  category: z.string().trim().min(1).max(80),
  trigger: z.string().trim().min(1).max(600),
  content: z.string().trim().min(1).max(2000),
  updated_at: z.string().trim().optional(),
});

export const ProfileMemoryPatchSchema = z.object({
  atoms_upsert: z.array(ProfileAtomUpsertSchema).optional(),
  atoms_delete: z.array(z.string().trim().min(1)).optional(),
  capsules_upsert: z.array(ProfileCapsuleUpsertSchema).optional(),
  capsules_delete: z.array(z.string().trim().min(1)).optional(),
  core_profile_markdown: z.string().optional(),
  consumed_proposal_ids: z.array(z.string().trim().min(1)).optional(),
});

export const ApplyProfileMemoryPatchInputSchema = z.object({
  dryRun: z.boolean().default(false),
  allowDelete: z.boolean().default(false),
  archiveInbox: z.boolean().default(true),
  patch: ProfileMemoryPatchSchema.optional(),
  atoms_upsert: z.array(ProfileAtomUpsertSchema).optional(),
  atoms_delete: z.array(z.string().trim().min(1)).optional(),
  capsules_upsert: z.array(ProfileCapsuleUpsertSchema).optional(),
  capsules_delete: z.array(z.string().trim().min(1)).optional(),
  core_profile_markdown: z.string().optional(),
  consumed_proposal_ids: z.array(z.string().trim().min(1)).optional(),
});

export const ApplyProfileMemoryPatchResultSchema = z.object({
  ok: z.boolean(),
  dryRun: z.boolean(),
  applied: z.boolean(),
  snapshotDir: z.string().optional(),
  archivedCount: z.number().int().nonnegative(),
  validation: ProfileBundleValidationSchema,
  diff: z.string(),
  diffs: z.record(z.string(), z.string()),
  summary: z.object({
    coreProfileChanged: z.boolean(),
    atomsUpserted: z.number().int().nonnegative(),
    atomsDeleted: z.number().int().nonnegative(),
    capsulesUpserted: z.number().int().nonnegative(),
    capsulesDeleted: z.number().int().nonnegative(),
    inboxArchived: z.number().int().nonnegative(),
  }),
  error: z.string().optional(),
});

export const CompileSyncPromptInputSchema = z.object({
  proposalIds: z.array(z.string().trim().min(1)).optional(),
});

export const CompileSyncPromptResultSchema = z.object({
  prompt: z.string(),
  proposalCount: z.number().int().nonnegative(),
  capsuleCount: z.number().int().nonnegative(),
  atomCount: z.number().int().nonnegative(),
});
