import { z } from 'zod';
import {
  CustomAgentSlugSchema,
  McpServerSlugSchema,
  McpTransportSchema,
  SkillSlugSchema,
} from './skills-mcp-agents.js';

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
