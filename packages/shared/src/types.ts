import type { z } from 'zod';
import type {
  AcpAutoReviewSchema,
  AcpMessageRecordSchema,
  AddWorkspaceInputSchema,
  AgentEventSchema,
  AgentSlashCommandSchema,
  AgentHandoffSchema,
  AgentHealthSchema,
  AgentKindSchema,
  AgentTokenStatsSchema,
  AgentContextAnalysisSchema,
  AgentContextSourceSchema,
  AgyCapabilitiesSchema,
  AgyModelOptionSchema,
  AgyQuotaBucketSchema,
  AgyQuotaGroupSchema,
  AgyQuotaWindowSchema,
  AgyThoughtLevelOptionSchema,
  AgyTierInfoSchema,
  AgyUsageSnapshotSchema,
  CodexCapabilitiesSchema,
  SlashCommandCategorySchema,
  ApplyProfileMemoryPatchInputSchema,
  ApplyProfileMemoryPatchResultSchema,
  ApprovalModeSchema,
  ApprovalRequestSchema,
  ApprovalStatusSchema,
  ArtifactSchema,
  ArtifactTypeSchema,
  AskBtwInputSchema,
  AskQuestionItemSchema,
  AskQuestionPromptSchema,
  BtwStateSchema,
  BtwStatusSchema,
  BtwTurnSchema,
  ChatMessageSchema,
  CompileSyncPromptInputSchema,
  CompileSyncPromptResultSchema,
  ContextBreakdownItemSchema,
  ContextCacheBreakdownSchema,
  ContextCategoryKeySchema,
  CreateMemoryInputSchema,
  CreatePersonaInputSchema,
  CreateRoomInputSchema,
  CreateSkillInputSchema,
  CreateMcpServerInputSchema,
  PluginAgentSchema,
  EditMessageInputSchema,
  ExternalSessionBindingSchema,
  ImportMcpJsonInputSchema,
  ImportProfileMemoryInputSchema,
  ImportSkillInputSchema,
  McpApprovalModeSchema,
  McpServerSchema,
  McpServerTestResultSchema,
  McpToolInfoSchema,
  McpTransportSchema,
  MemoryCategorySchema,
  MemorySchema,
  MemoryScopeSchema,
  MemorySourceSchema,
  MessageSegmentSchema,
  PausedHandoffReasonSchema,
  PausedHandoffSchema,
  PersonaSchema,
  PersonalCapabilitiesResponseSchema,
  PlanStepSchema,
  PlanStepStatusSchema,
  PluginActivationGrantsInputSchema,
  PluginActivationGrantsStatusSchema,
  PluginActivationSchema,
  PluginAgentContributionSchema,
  PluginAgentSnapshotSchema,
  PluginConflictSchema,
  PluginConfigFieldSchema,
  PluginConfigFieldTypeSchema,
  PluginConfigOptionSchema,
  PluginEventTopicSchema,
  PluginIngressConfigSourceSchema,
  PluginIngressStatusSchema,
  PluginManifestSchema,
  PluginMcpContributionSchema,
  PluginMcpSnapshotSchema,
  PluginModelProfileSchema,
  PluginPanelContributionSchema,
  PluginPanelIconSchema,
  PluginPanelSnapshotSchema,
  PluginPanelTemplateSchema,
  PluginPreviewSchema,
  PluginRoomEventSchema,
  PluginRoomTaskEntrySchema,
  PluginRoomTaskStatsSnapshotSchema,
  PluginRuntimeCapabilitySchema,
  PluginRuntimeLogEntrySchema,
  PluginRuntimeLogLevelSchema,
  PluginRuntimeManifestSchema,
  PluginRuntimeStateSchema,
  PluginRuntimeStatusSchema,
  PluginRuntimeUiManifestSchema,
  PluginSessionMessageSchema,
  PluginSessionSummarySchema,
  PluginSkillContributionSchema,
  PluginSkillSnapshotSchema,
  PluginTaskTimingSummarySchema,
  PluginTaskUsageSummarySchema,
  PreviewPluginInputSchema,
  InstallPluginInputSchema,
  InstalledPluginSchema,
  ResolvedPluginPanelSchema,
  TogglePluginActivationInputSchema,
  UpdatePluginIngressInputSchema,
  UpdatePluginRuntimeInputSchema,
  ProfileArchiveSourceSchema,
  ProfileAtomCategorySchema,
  ProfileAtomSchema,
  ProfileAtomUpsertSchema,
  ProfileBundleValidationSchema,
  ProfileCapsuleSchema,
  ProfileCapsuleUpsertSchema,
  ProfileFileStateSchema,
  ProfileMemoryPatchSchema,
  ProfileMemoryProposalSchema,
  ProfileMemoryStatusSchema,
  ProfilePathSourceSchema,
  ProfileValidationIssueSchema,
  ProviderKindSchema,
  ProviderModelOptionSchema,
  ProviderConnectionTestResultSchema,
  ProviderSettingsSchema,
  ProviderSettingsStatusSchema,
  QueuedMessageSchema,
  DailyTokenStatsPointSchema,
  GlobalTokenStatsSchema,
  ModelTokenStatsSchema,
  RoomSessionStatsSchema,
  RoomTokenLeaderboardItemSchema,
  SessionPerformanceStatsSchema,
  WorkspaceTokenStatsSchema,
  SettingValueSourceSchema,
  ReasoningEffortSchema,
  SafetyGuardActionSchema,
  SafetyGuardUtilityReviewDecisionSchema,
  SafetyGuardUtilityReviewSchema,
  SafetyGuardVerdictSchema,
  UpdateProfileMemoryConfigInputSchema,
  UpdateProviderSettingsInputSchema,
  ResolveApprovalInputSchema,
  RoomSchema,
  RoomContextAnalysisSchema,
  RoomShareGuestKindSchema,
  RoomShareGuestSchema,
  RoomShareGuestStatusSchema,
  RoomSharePermissionSchema,
  RoomShareSchema,
  RoomShareStatusSchema,
  RoomStreamEventSchema,
  CatalogStreamEventSchema,
  CreateRoomShareInputSchema,
  UpdateRoomShareInputSchema,
  ShareSettingsStatusSchema,
  UpdateShareSettingsInputSchema,
  RemoteAccessInterfaceKindSchema,
  RemoteAccessInterfaceSchema,
  RemoteAccessConfigSourceSchema,
  RemoteAccessStatusSchema,
  UpdateRemoteAccessInputSchema,
  UiColorSchemeSchema,
  PetSizeSchema,
  CustomPetTemplateSchema,
  PetInstanceConfigSchema,
  UiPetsSettingsSchema,
  UiPreferencesSchema,
  UpdateUiPreferencesInputSchema,
  ImportArtifactToWorkspaceInputSchema,
  ImportArtifactToWorkspaceResultSchema,
  ScannedSkillPreviewSchema,
  SenderTypeSchema,
  SendMessageInputSchema,
  SkillSchema,
  SkillScopeSchema,
  SkillSourceSchema,
  StreamingDraftSchema,
  StreamingToolCallSchema,
  SubagentOriginSchema,
  TaskSchema,
  TaskStatusSchema,
  TaskStepTelemetrySchema,
  TaskTelemetrySchema,
  TaskTokenSummarySchema,
  TeamworkAgentNodeSchema,
  TeamworkAgentStateSchema,
  TeamworkFilePreviewSchema,
  TeamworkMessageKindSchema,
  TeamworkMessageSchema,
  TeamworkParticipantRefSchema,
  TeamworkSessionKeepAliveSchema,
  TeamworkSnapshotSchema,
  TeamworkTranscriptResponseSchema,
  TeamworkTranscriptStepSchema,
  TeamworkTranscriptToolCallSchema,
  TeamworkWorkspaceFileSchema,
  TokenUsageSchema,
  ToolCategorySchema,
  ToolMetadataSchema,
  ToolScopeSchema,
  TranslateDraftInputSchema,
  TranslateMessageInputSchema,
  UpdateAgyConfigInputSchema,
  UpdateCodexConfigInputSchema,
  UpdateMcpServerInputSchema,
  UpdateMemoryInputSchema,
  UpdatePersonaInputSchema,
  UpdateQueuedMessageInputSchema,
  UpdateRoomInputSchema,
  UpdateSkillInputSchema,
  UpdateUtilityAiSettingsInputSchema,
  UtilityAiKeySourceSchema,
  UtilityAiModelsRequestSchema,
  UtilityAiSettingsStatusSchema,
  UtilityAiTestRequestSchema,
  UtilityAiTestResultSchema,
  WorkspaceSchema,
} from './schemas.js';

export type AgentKind = z.infer<typeof AgentKindSchema>;
export type AgentHandoff = z.infer<typeof AgentHandoffSchema>;
export type PausedHandoffReason = z.infer<typeof PausedHandoffReasonSchema>;
export type PausedHandoff = z.infer<typeof PausedHandoffSchema>;
export type ProviderKind = z.infer<typeof ProviderKindSchema>;
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;
export type SenderType = z.infer<typeof SenderTypeSchema>;
export type TaskStatus = z.infer<typeof TaskStatusSchema>;
export type ArtifactType = z.infer<typeof ArtifactTypeSchema>;
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export type Persona = z.infer<typeof PersonaSchema>;
export type CreatePersonaInput = z.input<typeof CreatePersonaInputSchema>;
export type UpdatePersonaInput = z.infer<typeof UpdatePersonaInputSchema>;

export type SkillScope = z.infer<typeof SkillScopeSchema>;
export type SkillSource = z.infer<typeof SkillSourceSchema>;
export type Skill = z.infer<typeof SkillSchema>;
export type CreateSkillInput = z.input<typeof CreateSkillInputSchema>;
export type UpdateSkillInput = z.infer<typeof UpdateSkillInputSchema>;
export type ImportSkillInput = z.input<typeof ImportSkillInputSchema>;
export type ScannedSkillPreview = z.infer<typeof ScannedSkillPreviewSchema>;

export type PluginModelProfile = z.infer<typeof PluginModelProfileSchema>;
export type PluginRuntimeCapability = z.infer<typeof PluginRuntimeCapabilitySchema>;
export type PluginConfigFieldType = z.infer<typeof PluginConfigFieldTypeSchema>;
export type PluginConfigOption = z.infer<typeof PluginConfigOptionSchema>;
export type PluginConfigField = z.infer<typeof PluginConfigFieldSchema>;
export type PluginRuntimeManifest = z.infer<typeof PluginRuntimeManifestSchema>;
export type PluginRuntimeUiManifest = z.infer<typeof PluginRuntimeUiManifestSchema>;
export type PluginSessionMessage = z.infer<typeof PluginSessionMessageSchema>;
export type PluginSessionSummary = z.infer<typeof PluginSessionSummarySchema>;
export type PluginRuntimeStatus = z.infer<typeof PluginRuntimeStatusSchema>;
export type PluginRuntimeLogLevel = z.infer<typeof PluginRuntimeLogLevelSchema>;
export type PluginRuntimeLogEntry = z.infer<typeof PluginRuntimeLogEntrySchema>;
export type PluginRuntimeState = z.infer<typeof PluginRuntimeStateSchema>;
export type UpdatePluginRuntimeInput = z.infer<typeof UpdatePluginRuntimeInputSchema>;
export type PluginIngressConfigSource = z.infer<typeof PluginIngressConfigSourceSchema>;
export type PluginIngressStatus = z.infer<typeof PluginIngressStatusSchema>;
export type UpdatePluginIngressInput = z.infer<typeof UpdatePluginIngressInputSchema>;
export type PluginEventTopic = z.infer<typeof PluginEventTopicSchema>;
export type PluginPanelTemplate = z.infer<typeof PluginPanelTemplateSchema>;
export type PluginPanelIcon = z.infer<typeof PluginPanelIconSchema>;
export type PluginSkillContribution = z.infer<typeof PluginSkillContributionSchema>;
export type PluginAgentContribution = z.infer<typeof PluginAgentContributionSchema>;
export type PluginMcpContribution = z.infer<typeof PluginMcpContributionSchema>;
export type PluginPanelContribution = z.infer<typeof PluginPanelContributionSchema>;
export type PluginManifest = z.infer<typeof PluginManifestSchema>;
export type PluginSkillSnapshot = z.infer<typeof PluginSkillSnapshotSchema>;
export type PluginAgentSnapshot = z.infer<typeof PluginAgentSnapshotSchema>;
export type PluginMcpSnapshot = z.infer<typeof PluginMcpSnapshotSchema>;
export type PluginPanelSnapshot = z.infer<typeof PluginPanelSnapshotSchema>;
export type ResolvedPluginPanel = z.infer<typeof ResolvedPluginPanelSchema>;
export type PluginTaskTimingSummary = z.infer<typeof PluginTaskTimingSummarySchema>;
export type PluginTaskUsageSummary = z.infer<typeof PluginTaskUsageSummarySchema>;
export type PluginRoomTaskEntry = z.infer<typeof PluginRoomTaskEntrySchema>;
export type PluginRoomTaskStatsSnapshot = z.infer<typeof PluginRoomTaskStatsSnapshotSchema>;
export type PluginRoomEvent = z.infer<typeof PluginRoomEventSchema>;
export type PluginActivationGrantsInput = z.infer<typeof PluginActivationGrantsInputSchema>;
export type PluginActivationGrantsStatus = z.infer<typeof PluginActivationGrantsStatusSchema>;
export type PluginConflict = z.infer<typeof PluginConflictSchema>;
export type PluginActivation = z.infer<typeof PluginActivationSchema>;
export type InstalledPlugin = z.infer<typeof InstalledPluginSchema>;
export type PluginPreview = z.infer<typeof PluginPreviewSchema>;
export type PreviewPluginInput = z.infer<typeof PreviewPluginInputSchema>;
export type InstallPluginInput = z.infer<typeof InstallPluginInputSchema>;
export type TogglePluginActivationInput = z.infer<typeof TogglePluginActivationInputSchema>;
export type PersonalCapabilitiesResponse = z.infer<typeof PersonalCapabilitiesResponseSchema>;

export type McpTransport = z.infer<typeof McpTransportSchema>;
export type McpApprovalMode = z.infer<typeof McpApprovalModeSchema>;
export type McpToolInfo = z.infer<typeof McpToolInfoSchema>;
export type McpServer = z.infer<typeof McpServerSchema>;
export type CreateMcpServerInput = z.input<typeof CreateMcpServerInputSchema>;
export type UpdateMcpServerInput = z.infer<typeof UpdateMcpServerInputSchema>;
export type McpServerTestResult = z.infer<typeof McpServerTestResultSchema>;
export type ImportMcpJsonInput = z.input<typeof ImportMcpJsonInputSchema>;

export type PluginAgent = z.infer<typeof PluginAgentSchema>;

export type ToolScope = z.infer<typeof ToolScopeSchema>;
export type ToolCategory = z.infer<typeof ToolCategorySchema>;
export type ToolMetadata = z.infer<typeof ToolMetadataSchema>;

export type MemoryScope = z.infer<typeof MemoryScopeSchema>;
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;
export type MemorySource = z.infer<typeof MemorySourceSchema>;
export type Memory = z.infer<typeof MemorySchema>;
export type CreateMemoryInput = z.input<typeof CreateMemoryInputSchema>;
export type UpdateMemoryInput = z.infer<typeof UpdateMemoryInputSchema>;

export type ProviderModelOption = z.infer<typeof ProviderModelOptionSchema>;
export type ProviderConnectionTestResult = z.infer<typeof ProviderConnectionTestResultSchema>;

export type SettingValueSource = z.infer<typeof SettingValueSourceSchema>;
export type ProviderSettings = z.infer<typeof ProviderSettingsSchema>;
export type ProviderSettingsStatus = z.infer<typeof ProviderSettingsStatusSchema>;
export type UpdateProviderSettingsInput = z.infer<typeof UpdateProviderSettingsInputSchema>;
export type UtilityAiKeySource = z.infer<typeof UtilityAiKeySourceSchema>;
export type UtilityAiSettingsStatus = z.infer<typeof UtilityAiSettingsStatusSchema>;
export type UpdateUtilityAiSettingsInput = z.infer<typeof UpdateUtilityAiSettingsInputSchema>;
export type UtilityAiModelsRequest = z.infer<typeof UtilityAiModelsRequestSchema>;
export type UtilityAiTestRequest = z.infer<typeof UtilityAiTestRequestSchema>;
export type UtilityAiTestResult = z.infer<typeof UtilityAiTestResultSchema>;
export type TranslateMessageInput = z.infer<typeof TranslateMessageInputSchema>;
export type TranslateDraftInput = z.infer<typeof TranslateDraftInputSchema>;

export type Room = z.infer<typeof RoomSchema>;
export type CreateRoomInput = z.input<typeof CreateRoomInputSchema>;
export type UpdateRoomInput = z.infer<typeof UpdateRoomInputSchema>;
export type Workspace = z.infer<typeof WorkspaceSchema>;
export type AddWorkspaceInput = z.infer<typeof AddWorkspaceInputSchema>;

export type ChatMessage = z.infer<typeof ChatMessageSchema>;
export type MessageSegment = z.infer<typeof MessageSegmentSchema>;
export type PlanStepStatus = z.infer<typeof PlanStepStatusSchema>;
export type PlanStep = z.infer<typeof PlanStepSchema>;
export type StreamingToolCall = z.infer<typeof StreamingToolCallSchema>;
export type AskQuestionItem = z.infer<typeof AskQuestionItemSchema>;
export type AskQuestionPrompt = z.infer<typeof AskQuestionPromptSchema>;
export type AcpMessageRecord = z.infer<typeof AcpMessageRecordSchema>;
export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;
export type EditMessageInput = z.infer<typeof EditMessageInputSchema>;
export type QueuedMessage = z.infer<typeof QueuedMessageSchema>;
export type UpdateQueuedMessageInput = z.infer<typeof UpdateQueuedMessageInputSchema>;

export type StreamingDraft = z.infer<typeof StreamingDraftSchema>;
export type TokenUsage = z.infer<typeof TokenUsageSchema>;
export type Task = z.infer<typeof TaskSchema>;
export type TaskStepTelemetry = z.infer<typeof TaskStepTelemetrySchema>;
export type TaskTelemetry = z.infer<typeof TaskTelemetrySchema>;
export type SessionPerformanceStats = z.infer<typeof SessionPerformanceStatsSchema>;
export type ExternalSessionBinding = z.infer<typeof ExternalSessionBindingSchema>;
export type AgentTokenStats = z.infer<typeof AgentTokenStatsSchema>;
export type TaskTokenSummary = z.infer<typeof TaskTokenSummarySchema>;
export type RoomSessionStats = z.infer<typeof RoomSessionStatsSchema>;
export type ModelTokenStats = z.infer<typeof ModelTokenStatsSchema>;
export type WorkspaceTokenStats = z.infer<typeof WorkspaceTokenStatsSchema>;
export type RoomTokenLeaderboardItem = z.infer<typeof RoomTokenLeaderboardItemSchema>;
export type DailyTokenStatsPoint = z.infer<typeof DailyTokenStatsPointSchema>;
export type GlobalTokenStats = z.infer<typeof GlobalTokenStatsSchema>;
export type ContextCategoryKey = z.infer<typeof ContextCategoryKeySchema>;
export type ContextBreakdownItem = z.infer<typeof ContextBreakdownItemSchema>;
export type ContextCacheBreakdown = z.infer<typeof ContextCacheBreakdownSchema>;
export type AgentContextSource = z.infer<typeof AgentContextSourceSchema>;
export type AgentContextAnalysis = z.infer<typeof AgentContextAnalysisSchema>;
export type RoomContextAnalysis = z.infer<typeof RoomContextAnalysisSchema>;
export type Artifact = z.infer<typeof ArtifactSchema>;
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;
export type SafetyGuardAction = z.infer<typeof SafetyGuardActionSchema>;
export type SafetyGuardUtilityReviewDecision = z.infer<typeof SafetyGuardUtilityReviewDecisionSchema>;
export type SafetyGuardUtilityReview = z.infer<typeof SafetyGuardUtilityReviewSchema>;
export type SafetyGuardVerdict = z.infer<typeof SafetyGuardVerdictSchema>;
export type ResolveApprovalInput = z.infer<typeof ResolveApprovalInputSchema>;

export type AgentHealth = z.infer<typeof AgentHealthSchema>;
export type SlashCommandCategory = z.infer<typeof SlashCommandCategorySchema>;
export type AgentSlashCommand = z.infer<typeof AgentSlashCommandSchema>;
export type AgyThoughtLevelOption = z.infer<typeof AgyThoughtLevelOptionSchema>;
export type AgyModelOption = z.infer<typeof AgyModelOptionSchema>;
export type AgyTierInfo = z.infer<typeof AgyTierInfoSchema>;
export type AcpAutoReview = z.infer<typeof AcpAutoReviewSchema>;
export type AgyCapabilities = z.infer<typeof AgyCapabilitiesSchema>;
export type AgyQuotaWindow = z.infer<typeof AgyQuotaWindowSchema>;
export type AgyQuotaBucket = z.infer<typeof AgyQuotaBucketSchema>;
export type AgyQuotaGroup = z.infer<typeof AgyQuotaGroupSchema>;
export type AgyUsageSnapshot = z.infer<typeof AgyUsageSnapshotSchema>;
export type CodexCapabilities = z.infer<typeof CodexCapabilitiesSchema>;
export type UpdateAgyConfigInput = z.infer<typeof UpdateAgyConfigInputSchema>;
export type UpdateCodexConfigInput = z.infer<typeof UpdateCodexConfigInputSchema>;
export type AgentEvent = z.infer<typeof AgentEventSchema>;
export type BtwStatus = z.infer<typeof BtwStatusSchema>;
export type BtwTurn = z.infer<typeof BtwTurnSchema>;
export type BtwState = z.infer<typeof BtwStateSchema>;
export type AskBtwInput = z.infer<typeof AskBtwInputSchema>;
export type RoomStreamEvent = z.infer<typeof RoomStreamEventSchema>;
export type CatalogStreamEvent = z.infer<typeof CatalogStreamEventSchema>;

export type ProfileAtomCategory = z.infer<typeof ProfileAtomCategorySchema>;
export type ProfileCapsule = z.infer<typeof ProfileCapsuleSchema>;
export type ProfileAtom = z.infer<typeof ProfileAtomSchema>;
export type ProfileMemoryProposal = z.infer<typeof ProfileMemoryProposalSchema>;
export type ProfileValidationIssue = z.infer<typeof ProfileValidationIssueSchema>;
export type ProfileBundleValidation = z.infer<typeof ProfileBundleValidationSchema>;
export type ProfilePathSource = z.infer<typeof ProfilePathSourceSchema>;
export type ProfileArchiveSource = z.infer<typeof ProfileArchiveSourceSchema>;
export type ProfileFileState = z.infer<typeof ProfileFileStateSchema>;
export type ProfileMemoryStatus = z.infer<typeof ProfileMemoryStatusSchema>;
export type UpdateProfileMemoryConfigInput = z.infer<typeof UpdateProfileMemoryConfigInputSchema>;
export type ImportProfileMemoryInput = z.input<typeof ImportProfileMemoryInputSchema>;
export type ProfileAtomUpsert = z.infer<typeof ProfileAtomUpsertSchema>;
export type ProfileCapsuleUpsert = z.infer<typeof ProfileCapsuleUpsertSchema>;
export type ProfileMemoryPatch = z.infer<typeof ProfileMemoryPatchSchema>;
export type ApplyProfileMemoryPatchInput = z.input<typeof ApplyProfileMemoryPatchInputSchema>;
export type ApplyProfileMemoryPatchResult = z.infer<typeof ApplyProfileMemoryPatchResultSchema>;
export type CompileSyncPromptInput = z.input<typeof CompileSyncPromptInputSchema>;
export type CompileSyncPromptResult = z.infer<typeof CompileSyncPromptResultSchema>;

export type RoomShareStatus = z.infer<typeof RoomShareStatusSchema>;
export type RoomSharePermission = z.infer<typeof RoomSharePermissionSchema>;
export type RoomShareGuestKind = z.infer<typeof RoomShareGuestKindSchema>;
export type RoomShareGuestStatus = z.infer<typeof RoomShareGuestStatusSchema>;
export type RoomShareGuest = z.infer<typeof RoomShareGuestSchema>;
export type RoomShare = z.infer<typeof RoomShareSchema>;
export type CreateRoomShareInput = z.input<typeof CreateRoomShareInputSchema>;
export type UpdateRoomShareInput = z.infer<typeof UpdateRoomShareInputSchema>;
export type ShareSettingsStatus = z.infer<typeof ShareSettingsStatusSchema>;
export type UpdateShareSettingsInput = z.infer<typeof UpdateShareSettingsInputSchema>;
export type RemoteAccessInterfaceKind = z.infer<typeof RemoteAccessInterfaceKindSchema>;
export type RemoteAccessInterface = z.infer<typeof RemoteAccessInterfaceSchema>;
export type RemoteAccessConfigSource = z.infer<typeof RemoteAccessConfigSourceSchema>;
export type RemoteAccessStatus = z.infer<typeof RemoteAccessStatusSchema>;
export type UpdateRemoteAccessInput = z.infer<typeof UpdateRemoteAccessInputSchema>;
export type UiColorScheme = z.infer<typeof UiColorSchemeSchema>;
export type PetSize = z.infer<typeof PetSizeSchema>;
export type CustomPetTemplate = z.infer<typeof CustomPetTemplateSchema>;
export type PetInstanceConfig = z.infer<typeof PetInstanceConfigSchema>;
export type UiPetsSettings = z.infer<typeof UiPetsSettingsSchema>;
export type UiPreferences = z.infer<typeof UiPreferencesSchema>;
export type UpdateUiPreferencesInput = z.infer<typeof UpdateUiPreferencesInputSchema>;
export type ImportArtifactToWorkspaceInput = z.input<typeof ImportArtifactToWorkspaceInputSchema>;
export type ImportArtifactToWorkspaceResult = z.infer<typeof ImportArtifactToWorkspaceResultSchema>;

export type SubagentOrigin = z.infer<typeof SubagentOriginSchema>;
export type TeamworkAgentState = z.infer<typeof TeamworkAgentStateSchema>;
export type TeamworkAgentNode = z.infer<typeof TeamworkAgentNodeSchema>;
export type TeamworkMessageKind = z.infer<typeof TeamworkMessageKindSchema>;
export type TeamworkParticipantRef = z.infer<typeof TeamworkParticipantRefSchema>;
export type TeamworkMessage = z.infer<typeof TeamworkMessageSchema>;
export type TeamworkWorkspaceFile = z.infer<typeof TeamworkWorkspaceFileSchema>;
export type TeamworkSessionKeepAlive = z.infer<typeof TeamworkSessionKeepAliveSchema>;
export type TeamworkSnapshot = z.infer<typeof TeamworkSnapshotSchema>;
export type TeamworkTranscriptToolCall = z.infer<typeof TeamworkTranscriptToolCallSchema>;
export type TeamworkTranscriptStep = z.infer<typeof TeamworkTranscriptStepSchema>;
export type TeamworkTranscriptResponse = z.infer<typeof TeamworkTranscriptResponseSchema>;
export type TeamworkFilePreview = z.infer<typeof TeamworkFilePreviewSchema>;
