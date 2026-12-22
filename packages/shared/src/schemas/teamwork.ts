import { z } from 'zod';

export const SubagentOriginSchema = z.object({
  conversationId: z.string().min(1),
  role: z.string().optional(),
  typeName: z.string().optional(),
});

export const TeamworkAgentStateSchema = z.enum(['alive', 'idle', 'stopped', 'killed', 'unknown']);

export const TeamworkAgentNodeSchema = z.object({
  conversationId: z.string().min(1),
  parentId: z.string().nullable(),
  depth: z.number().int().nonnegative(),
  role: z.string().min(1),
  typeName: z.string().optional(),
  state: TeamworkAgentStateSchema,
  spawnStepIndex: z.number().int().nonnegative().optional(),
  lastActivityAt: z.number().int().nonnegative().optional(),
  messageCount: z.number().int().nonnegative().default(0),
  unreadCount: z.number().int().nonnegative().default(0),
  workspaceUris: z.array(z.string()).optional(),
});

export const TeamworkMessageKindSchema = z.enum([
  'agent_message',
  'background_task',
  'system_notice',
]);

export const TeamworkParticipantRefSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  role: z.string().optional(),
  typeName: z.string().optional(),
  isRoot: z.boolean().optional(),
});

export const TeamworkMessageSchema = z.object({
  id: z.string().min(1),
  timestamp: z.string(),
  timestampMs: z.number().int().nonnegative(),
  kind: TeamworkMessageKindSchema,
  sender: TeamworkParticipantRefSchema,
  recipient: TeamworkParticipantRefSchema,
  title: z.string().optional(),
  hideFromUser: z.boolean().default(false),
  readByRecipient: z.boolean().default(false),
  delivered: z.boolean().default(true),
  preview: z.string(),
  fullLength: z.number().int().nonnegative(),
  truncated: z.boolean().default(false),
});

export const TeamworkWorkspaceFileSchema = z.object({
  relativePath: z.string().min(1),
  byteSize: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  ownerConversationId: z.string().min(1),
});

export const TeamworkSessionKeepAliveSchema = z.object({
  state: z.enum(['none', 'active_turn', 'idle_warm', 'background_teamwork']),
  sessionId: z.string().optional(),
  expiresAt: z.number().int().nonnegative().optional(),
  aliveSubagentCount: z.number().int().nonnegative().default(0),
});

export const TeamworkSnapshotSchema = z.object({
  roomId: z.string().min(1),
  rootSessionId: z.string().optional(),
  generatedAt: z.number().int().nonnegative(),
  revision: z.string(),
  hasTeamwork: z.boolean(),
  aliveSubagentCount: z.number().int().nonnegative(),
  agents: z.array(TeamworkAgentNodeSchema),
  messages: z.array(TeamworkMessageSchema),
  totalMessages: z.number().int().nonnegative(),
  files: z.array(TeamworkWorkspaceFileSchema),
  keepAlive: TeamworkSessionKeepAliveSchema,
});

export const TeamworkTranscriptToolCallSchema = z.object({
  name: z.string(),
  argsPreview: z.string().optional(),
});

export const TeamworkTranscriptStepSchema = z.object({
  stepIndex: z.number().int().nonnegative(),
  type: z.string(),
  source: z.string().optional(),
  status: z.string().optional(),
  createdAt: z.string().optional(),
  model: z.string().optional(),
  thinking: z.string().optional(),
  content: z.string().optional(),
  toolCalls: z.array(TeamworkTranscriptToolCallSchema).optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  exitCode: z.number().int().optional(),
  hasTruncatedFields: z.boolean().optional(),
});

export const TeamworkTranscriptResponseSchema = z.object({
  conversationId: z.string().min(1),
  role: z.string().optional(),
  typeName: z.string().optional(),
  totalSteps: z.number().int().nonnegative(),
  steps: z.array(TeamworkTranscriptStepSchema),
  hasMore: z.boolean(),
});

export const TeamworkFilePreviewSchema = z.object({
  relativePath: z.string().min(1),
  content: z.string(),
  byteSize: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
