import { z } from 'zod';
import {
  MAX_PERSONAL_MAX_STEPS,
  MIN_PERSONAL_MAX_STEPS,
  ProviderKindSchema,
  ReasoningEffortSchema,
} from './common.js';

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
