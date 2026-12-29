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

export const DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_ENABLED = true;
export const DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_MIN_5H_PERCENT = 5;
export const MIN_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT = 1;
export const MAX_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT = 50;

export const ProviderSettingsSchema = z.object({
  openaiApiKey: z.string().trim().optional(),
  openaiBaseUrl: z.string().trim().optional(),
  anthropicApiKey: z.string().trim().optional(),
  googleApiKey: z.string().trim().optional(),
});

export const UpdateProviderSettingsInputSchema = ProviderSettingsSchema.extend({
  maxHandoffs: z.number().int().min(MIN_MAX_HANDOFFS).max(MAX_MAX_HANDOFFS).optional(),
  defaultApprovalMode: ApprovalModeSchema.optional(),
  agyQuotaCircuitBreakerEnabled: z.boolean().optional(),
  agyQuotaCircuitBreakerMin5hPercent: z
    .number()
    .int()
    .min(MIN_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT)
    .max(MAX_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT)
    .optional(),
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
  agyQuotaCircuitBreakerEnabled: z.boolean(),
  agyQuotaCircuitBreakerMin5hPercent: z
    .number()
    .int()
    .min(MIN_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT)
    .max(MAX_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT),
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
