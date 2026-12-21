import path from 'node:path';
import {
  PERSONAL_BUILTIN_COMMAND_SLUGS,
  RESERVED_AGENT_SLUGS,
  WORKBENCH_BUILTIN_TOOL_SLUGS,
  type CustomAgent,
  type InstalledPlugin,
  type McpServer,
  type Persona,
  type PluginAgentSnapshot,
  type PluginConflict,
  type PluginEventTopic,
  type PluginMcpSnapshot,
  type PluginPanelSnapshot,
  type ResolvedPluginPanel,
  type Skill,
} from '@l2y/shared';
import type {
  CustomAgentRepo,
  McpServerRepo,
  PluginRepo,
  RawPluginActivationGrants,
  SkillRepo,
} from '../db/repos.js';
import { discoverFilesystemSkills } from '../skills/loader.js';

const PLUGIN_AGENT_FORBIDDEN_TOOLS = new Set(['delegate_agent', 'ask_question']);

export function filterServersByAllowlist(
  servers: readonly McpServer[],
  allowlist?: readonly string[],
): McpServer[] {
  if (allowlist === undefined) return [...servers];
  const allowed = new Set(allowlist.map((item) => item.trim().toLowerCase()).filter(Boolean));
  return servers.filter(
    (s) => allowed.has(s.id.toLowerCase()) || allowed.has(s.slug.toLowerCase()),
  );
}

export function filterCustomAgentsByAllowlist(
  agents: readonly CustomAgent[],
  allowlist?: readonly string[],
): CustomAgent[] {
  if (allowlist === undefined) return [...agents];
  const allowed = new Set(allowlist.map((item) => item.trim().toLowerCase()).filter(Boolean));
  return agents.filter(
    (a) => allowed.has(a.id.toLowerCase()) || allowed.has(a.slug.toLowerCase()),
  );
}

export function extractLeadingSlashSlug(prompt: string): string | undefined {
  const trimmed = prompt.trim();
  if (!trimmed.startsWith('/')) return undefined;
  const match = /^\/([a-z0-9][a-z0-9_-]{0,63})(?:\s|$)/i.exec(trimmed);
  return match ? match[1].toLowerCase() : undefined;
}

export function pluginToSkills(
  plugin: InstalledPlugin,
  workspacePath: string,
  enabled: boolean,
): Skill[] {
  return plugin.skills.map((snapshot) => ({
    id: snapshot.id,
    slug: snapshot.slug,
    name: snapshot.name,
    description: snapshot.description,
    content: snapshot.content,
    scope: 'workspace',
    workspacePath,
    tags: snapshot.tags,
    enabled,
    source: 'plugin',
    pluginId: plugin.id,
    pluginName: plugin.name,
    pluginVersion: plugin.version,
    createdAt: plugin.installedAt,
    updatedAt: plugin.updatedAt,
  }));
}

function resolveSafePluginMcpCwd(workspacePath: string, declaredCwd?: string): string | undefined {
  const trimmed = declaredCwd?.trim();
  if (!trimmed) return workspacePath || undefined;
  if (!workspacePath) return undefined;
  const resolved = path.resolve(workspacePath, trimmed);
  const rel = path.relative(workspacePath, resolved);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    return undefined;
  }
  return resolved;
}

function buildRuntimeDeclaredMcpServer(
  plugin: InstalledPlugin,
  snapshot: PluginMcpSnapshot,
  workspacePath: string,
  rawGrants: RawPluginActivationGrants,
): McpServer {
  const declaredEnvKeys = new Set(snapshot.envKeys ?? []);
  const env: Record<string, string> = {};
  const rawEnv = rawGrants.mcpEnvBindings[snapshot.mcpId] ?? {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (declaredEnvKeys.has(key) && value.length > 0) {
      env[key] = value;
    }
  }

  const declaredHeaderKeys = new Set(snapshot.headerKeys ?? []);
  const headers: Record<string, string> = {};
  const rawHeaders = rawGrants.mcpHeaderBindings[snapshot.mcpId] ?? {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (declaredHeaderKeys.has(key) && value.length > 0) {
      headers[key] = value;
    }
  }

  const transport = snapshot.transport ?? 'stdio';
  return {
    id: snapshot.id,
    slug: snapshot.slug,
    name: snapshot.name,
    description: snapshot.description,
    transport,
    command: transport === 'stdio' ? snapshot.command : undefined,
    args: transport === 'stdio' ? [...(snapshot.args ?? [])] : [],
    env,
    cwd: transport === 'stdio' ? resolveSafePluginMcpCwd(workspacePath, snapshot.cwd) : undefined,
    url: transport !== 'stdio' ? snapshot.url : undefined,
    headers,
    enabled: true,
    approvalMode: snapshot.approvalMode === 'write_only' ? 'write_only' : 'always',
    timeoutMs: snapshot.timeoutMs ?? 30_000,
    source: 'plugin',
    pluginId: plugin.id,
    pluginName: plugin.name,
    createdAt: plugin.installedAt,
    updatedAt: plugin.updatedAt,
  };
}

function buildRuntimePluginAgent(
  plugin: InstalledPlugin,
  snapshot: PluginAgentSnapshot,
  rawGrants: RawPluginActivationGrants | undefined,
  activeSkillIdsAndSlugs: Map<string, string>,
  authorizedMcpServerIdByDeclId: Map<string, string>,
  enabled: boolean,
): CustomAgent {
  const grantedToolSet = new Set(rawGrants?.grantedTools ?? []);
  const effectiveTools = snapshot.allowedTools.filter(
    (t) => grantedToolSet.has(t) && !PLUGIN_AGENT_FORBIDDEN_TOOLS.has(t),
  );

  // Least privilege: omitted allowedSkills grants NO skills.
  const effectiveSkills: string[] = [];
  if (snapshot.allowedSkills && snapshot.allowedSkills.length > 0) {
    for (const ref of snapshot.allowedSkills) {
      const normalized = ref.trim().toLowerCase();
      if (!normalized) continue;
      const samePluginId = `plugin:${plugin.id}:skill:${normalized}`;
      if (activeSkillIdsAndSlugs.has(samePluginId)) {
        effectiveSkills.push(activeSkillIdsAndSlugs.get(samePluginId)!);
      } else if (activeSkillIdsAndSlugs.has(normalized)) {
        effectiveSkills.push(activeSkillIdsAndSlugs.get(normalized)!);
      }
    }
  }

  // Least privilege: omitted allowedMcp grants NO MCP servers; only authorized bindings pass.
  const effectiveMcpIds: string[] = [];
  if (snapshot.allowedMcp && snapshot.allowedMcp.length > 0) {
    for (const ref of snapshot.allowedMcp) {
      const trimmed = ref.trim();
      if (!trimmed) continue;
      const resolvedId =
        authorizedMcpServerIdByDeclId.get(trimmed)
        ?? authorizedMcpServerIdByDeclId.get(`plugin:${plugin.id}:mcp:${trimmed}`);
      if (resolvedId && !effectiveMcpIds.includes(resolvedId)) {
        effectiveMcpIds.push(resolvedId);
      }
    }
  }

  return {
    id: snapshot.id,
    slug: snapshot.slug,
    name: snapshot.name,
    avatar: snapshot.avatar,
    description: snapshot.description,
    systemPrompt: snapshot.systemPrompt,
    provider: undefined,
    model: undefined,
    baseUrl: undefined,
    maxSteps: Math.min(Math.max(1, snapshot.maxSteps ?? 15), 20),
    enabledTools: effectiveTools,
    enabledSkills: Array.from(new Set(effectiveSkills)),
    enabledMcpServerIds: effectiveMcpIds,
    enabled,
    source: 'plugin',
    pluginId: plugin.id,
    pluginName: plugin.name,
    pluginVersion: plugin.version,
    modelProfile: snapshot.modelProfile ?? 'room_persona',
    allowAutoHandoff: false,
    createdAt: plugin.installedAt,
    updatedAt: plugin.updatedAt,
  };
}

export interface DetectPluginConflictsParams {
  pluginSkills: readonly Skill[];
  dbSkills: readonly Skill[];
  fsSkills: readonly Skill[];
  otherActivePluginSkills: readonly Skill[];
  builtinSlugs?: readonly string[];
}

export function detectPluginConflictsForWorkspace(
  params: DetectPluginConflictsParams,
): PluginConflict[] {
  const builtinSet = new Set(
    (params.builtinSlugs ?? PERSONAL_BUILTIN_COMMAND_SLUGS).map((s) => s.toLowerCase()),
  );
  const conflicts: PluginConflict[] = [];
  const seenKey = new Set<string>();

  const pushConflict = (conflict: PluginConflict) => {
    const key = `${conflict.kind}:${conflict.pluginId}:${conflict.slug}:${conflict.conflictingSource}:${conflict.conflictingId}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    conflicts.push(conflict);
  };

  for (const pSkill of params.pluginSkills) {
    const slug = pSkill.slug.toLowerCase();
    const pluginId = pSkill.pluginId ?? pSkill.id;
    const pluginName = pSkill.pluginName ?? pluginId;

    if (builtinSet.has(slug)) {
      pushConflict({
        kind: 'skill',
        slug: pSkill.slug,
        pluginId,
        pluginName,
        skillId: pSkill.id,
        conflictingSource: 'builtin',
        conflictingId: `builtin:${slug}`,
        conflictingLabel: `内置命令 /${slug}`,
        reason: `命令 "/${pSkill.slug}" 与宿主内置命令冲突`,
      });
    }

    for (const dbSkill of params.dbSkills) {
      if (dbSkill.slug.toLowerCase() !== slug) continue;
      const scopeLabel = dbSkill.scope === 'workspace' ? '工作区数据库技能' : '全局数据库技能';
      const statusLabel = dbSkill.enabled ? '' : '（已停用）';
      pushConflict({
        kind: 'skill',
        slug: pSkill.slug,
        pluginId,
        pluginName,
        skillId: pSkill.id,
        conflictingSource: 'db',
        conflictingId: dbSkill.id,
        conflictingLabel: `${scopeLabel} /${dbSkill.slug} (${dbSkill.name})${statusLabel}`,
        reason: `命令 "/${pSkill.slug}" 与${scopeLabel} "${dbSkill.name}"${statusLabel} 冲突`,
      });
    }

    for (const fsSkill of params.fsSkills) {
      if (fsSkill.slug.toLowerCase() !== slug) continue;
      const scopeLabel = fsSkill.scope === 'workspace' ? '工作区本地 SKILL.md' : '全局本地 SKILL.md';
      pushConflict({
        kind: 'skill',
        slug: pSkill.slug,
        pluginId,
        pluginName,
        skillId: pSkill.id,
        conflictingSource: 'filesystem',
        conflictingId: fsSkill.id,
        conflictingLabel: `${scopeLabel} /${fsSkill.slug} (${fsSkill.name})`,
        reason: `命令 "/${pSkill.slug}" 与${scopeLabel} "${fsSkill.name}" 冲突`,
      });
    }

    for (const otherSkill of params.otherActivePluginSkills) {
      if (otherSkill.slug.toLowerCase() !== slug) continue;
      if (otherSkill.pluginId === pluginId) continue;
      const otherLabel = `插件 ${otherSkill.pluginName ?? otherSkill.pluginId} (${otherSkill.pluginId}) /${otherSkill.slug}`;
      pushConflict({
        kind: 'skill',
        slug: pSkill.slug,
        pluginId,
        pluginName,
        skillId: pSkill.id,
        conflictingSource: 'plugin',
        conflictingId: otherSkill.id,
        conflictingLabel: otherLabel,
        reason: `命令 "/${pSkill.slug}" 与已启用的${otherLabel} 冲突`,
      });
    }
  }

  return conflicts;
}

export interface DetectPluginEnableConflictsParams {
  pluginId: string;
  pluginName: string;
  pluginSkills: readonly Skill[];
  pluginAgents: readonly PluginAgentSnapshot[];
  pluginDeclaredMcp: readonly PluginMcpSnapshot[];
  dbSkills: readonly Skill[];
  fsSkills: readonly Skill[];
  dbAgents: readonly CustomAgent[];
  dbMcpServers: readonly McpServer[];
  otherActivePluginSkills: readonly Skill[];
  otherActivePluginAgents: ReadonlyArray<{ pluginId: string; pluginName: string; snapshot: PluginAgentSnapshot }>;
  otherActivePluginMcp: ReadonlyArray<{ pluginId: string; pluginName: string; snapshot: PluginMcpSnapshot }>;
  pluginPanels?: readonly PluginPanelSnapshot[];
  otherActivePluginPanels?: ReadonlyArray<{ pluginId: string; pluginName: string; snapshot: PluginPanelSnapshot }>;
  builtinSlugs?: readonly string[];
}

export function detectPluginEnableConflicts(
  params: DetectPluginEnableConflictsParams,
): PluginConflict[] {
  const conflicts = detectPluginConflictsForWorkspace({
    pluginSkills: params.pluginSkills,
    dbSkills: params.dbSkills,
    fsSkills: params.fsSkills,
    otherActivePluginSkills: params.otherActivePluginSkills,
    builtinSlugs: params.builtinSlugs,
  });

  const seenKey = new Set(
    conflicts.map((c) => `${c.kind}:${c.pluginId}:${c.slug}:${c.conflictingSource}:${c.conflictingId}`),
  );
  const push = (c: PluginConflict) => {
    const key = `${c.kind}:${c.pluginId}:${c.slug}:${c.conflictingSource}:${c.conflictingId}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    conflicts.push(c);
  };

  for (const agent of params.pluginAgents) {
    const slug = agent.slug.toLowerCase();
    if (RESERVED_AGENT_SLUGS.has(slug)) {
      push({
        kind: 'agent',
        slug: agent.slug,
        pluginId: params.pluginId,
        pluginName: params.pluginName,
        skillId: agent.id,
        conflictingSource: 'builtin',
        conflictingId: `builtin:agent:${slug}`,
        conflictingLabel: `内置智能体 @${slug}`,
        reason: `智能体 "@${agent.slug}" 与内置智能体冲突`,
      });
    }
    for (const dbAgent of params.dbAgents) {
      if (dbAgent.slug.toLowerCase() !== slug) continue;
      const statusLabel = dbAgent.enabled ? '' : '（已停用）';
      push({
        kind: 'agent',
        slug: agent.slug,
        pluginId: params.pluginId,
        pluginName: params.pluginName,
        skillId: agent.id,
        conflictingSource: 'db',
        conflictingId: dbAgent.id,
        conflictingLabel: `自定义 Agent @${dbAgent.slug} (${dbAgent.name})${statusLabel}`,
        reason: `智能体 "@${agent.slug}" 与现有自定义 Agent "${dbAgent.name}"${statusLabel} 冲突`,
      });
    }
    for (const other of params.otherActivePluginAgents) {
      if (other.pluginId === params.pluginId) continue;
      if (other.snapshot.slug.toLowerCase() !== slug) continue;
      push({
        kind: 'agent',
        slug: agent.slug,
        pluginId: params.pluginId,
        pluginName: params.pluginName,
        skillId: agent.id,
        conflictingSource: 'plugin',
        conflictingId: other.snapshot.id,
        conflictingLabel: `插件 ${other.pluginName} (${other.pluginId}) @${other.snapshot.slug}`,
        reason: `智能体 "@${agent.slug}" 与已启用插件 "${other.pluginName}" 冲突`,
      });
    }
  }

  for (const mcp of params.pluginDeclaredMcp) {
    if (mcp.mode !== 'declared') continue;
    const slug = mcp.slug.toLowerCase();
    for (const dbMcp of params.dbMcpServers) {
      if (dbMcp.slug.toLowerCase() !== slug) continue;
      const statusLabel = dbMcp.enabled ? '' : '（已停用）';
      push({
        kind: 'mcp',
        slug: mcp.slug,
        pluginId: params.pluginId,
        pluginName: params.pluginName,
        skillId: mcp.id,
        conflictingSource: 'db',
        conflictingId: dbMcp.id,
        conflictingLabel: `MCP 服务 ${dbMcp.slug} (${dbMcp.name})${statusLabel}`,
        reason: `MCP 服务 "${mcp.slug}" 与现有宿主 MCP 服务 "${dbMcp.name}"${statusLabel} 冲突`,
      });
    }
    for (const other of params.otherActivePluginMcp) {
      if (other.pluginId === params.pluginId) continue;
      if (other.snapshot.mode !== 'declared') continue;
      if (other.snapshot.slug.toLowerCase() !== slug) continue;
      push({
        kind: 'mcp',
        slug: mcp.slug,
        pluginId: params.pluginId,
        pluginName: params.pluginName,
        skillId: mcp.id,
        conflictingSource: 'plugin',
        conflictingId: other.snapshot.id,
        conflictingLabel: `插件 ${other.pluginName} (${other.pluginId}) MCP ${other.snapshot.slug}`,
        reason: `MCP 服务 "${mcp.slug}" 与已启用插件 "${other.pluginName}" 冲突`,
      });
    }
  }

  const builtinPanelSlugSet = new Set<string>(WORKBENCH_BUILTIN_TOOL_SLUGS);
  for (const panel of params.pluginPanels ?? []) {
    const slug = panel.slug.toLowerCase();
    if (builtinPanelSlugSet.has(slug)) {
      push({
        kind: 'panel',
        slug: panel.slug,
        pluginId: params.pluginId,
        pluginName: params.pluginName,
        skillId: panel.id,
        conflictingSource: 'builtin',
        conflictingId: `builtin:panel:${slug}`,
        conflictingLabel: `内置工作台工具 ${slug}`,
        reason: `工作台面板 "${panel.slug}" 与内置工具冲突`,
      });
    }
    for (const other of params.otherActivePluginPanels ?? []) {
      if (other.pluginId === params.pluginId) continue;
      if (other.snapshot.slug.toLowerCase() !== slug) continue;
      push({
        kind: 'panel',
        slug: panel.slug,
        pluginId: params.pluginId,
        pluginName: params.pluginName,
        skillId: panel.id,
        conflictingSource: 'plugin',
        conflictingId: other.snapshot.id,
        conflictingLabel: `插件 ${other.pluginName} (${other.pluginId}) 面板 ${other.snapshot.slug}`,
        reason: `工作台面板 "${panel.slug}" 与已启用插件 "${other.pluginName}" 冲突`,
      });
    }
  }

  return conflicts;
}

export interface ResolvePersonalCapabilitiesInput {
  workspacePath?: string;
  persona?: Persona;
  customAgent?: CustomAgent;
  repos: {
    skills?: SkillRepo;
    customAgents?: CustomAgentRepo;
    mcpServers?: McpServerRepo;
    plugins?: PluginRepo;
  };
  dataDir?: string;
  includeFilesystemSkills?: boolean;
  builtinSlugs?: readonly string[];
}

export interface ResolvedPersonalCapabilities {
  workspacePath: string;
  skills: Skill[];
  allSkills: Skill[];
  customAgents: CustomAgent[];
  allCustomAgents: CustomAgent[];
  /** Allowed MCP servers only — NEVER connects or calls collectTools(). */
  mcpServers: McpServer[];
  allMcpServers: McpServer[];
  panels: ResolvedPluginPanel[];
  allPanels: ResolvedPluginPanel[];
  conflicts: PluginConflict[];
  pausedSlugs: Set<string>;
}

/**
 * Unified capability resolver shared by PersonalAgentAdapter, ContextAnalysisService,
 * composer autocomplete, management pages, and RoomHub routing/queue re-validation.
 */
export function resolvePersonalCapabilities(
  input: ResolvePersonalCapabilitiesInput,
): ResolvedPersonalCapabilities {
  const includeFs = input.includeFilesystemSkills ?? true;
  const trimmedWs = input.workspacePath?.trim();
  const resolvedWs = trimmedWs ? path.resolve(trimmedWs) : '';

  const dbSkills = input.repos.skills
    ? input.repos.skills.list(resolvedWs ? { workspacePath: resolvedWs } : { scope: 'global' })
    : [];
  const fsSkills = includeFs
    ? discoverFilesystemSkills(input.dataDir, resolvedWs || undefined)
    : [];
  const dbAgents = input.repos.customAgents
    ? input.repos.customAgents.list({ enabledOnly: false })
    : [];
  const dbMcpServers = input.repos.mcpServers
    ? input.repos.mcpServers.list({ enabledOnly: false })
    : [];

  // Non-plugin skill precedence: workspace DB > workspace FS > global DB > global FS
  const orderedLocal: Skill[] = [
    ...dbSkills.filter((s) => s.scope === 'workspace'),
    ...fsSkills.filter((s) => s.scope === 'workspace'),
    ...dbSkills.filter((s) => s.scope === 'global'),
    ...fsSkills.filter((s) => s.scope === 'global'),
  ];
  const localBySlug = new Map<string, Skill>();
  for (const skill of orderedLocal) {
    const key = skill.slug.toLowerCase();
    if (!localBySlug.has(key)) localBySlug.set(key, skill);
  }
  const nonPluginMerged = Array.from(localBySlug.values());

  const activePluginSkills: Skill[] = [];
  const inactivePluginSkills: Skill[] = [];
  const activePluginAgents: CustomAgent[] = [];
  const inactivePluginAgents: CustomAgent[] = [];
  const activePluginDeclaredMcp: McpServer[] = [];
  const inactivePluginDeclaredMcp: McpServer[] = [];
  const activePluginPanels: ResolvedPluginPanel[] = [];
  const inactivePluginPanels: ResolvedPluginPanel[] = [];

  const conflicts: PluginConflict[] = [];
  const skillConflictReasonBySlug = new Map<string, string>();
  const agentConflictReasonBySlug = new Map<string, string>();
  const mcpConflictReasonBySlug = new Map<string, string>();
  const panelConflictReasonBySlug = new Map<string, string>();
  const pausedSlugs = new Set<string>();
  const pausedAgentSlugs = new Set<string>();
  const pausedMcpSlugs = new Set<string>();
  const pausedPanelSlugs = new Set<string>();

  if (resolvedWs && input.repos.plugins) {
    const installedPlugins = input.repos.plugins.listForWorkspace(resolvedWs);
    const activePlugins = installedPlugins.filter((p) => p.activatedInWorkspace);
    const activeSkillsByPlugin = new Map<string, Skill[]>();
    const allActiveAgentEntries: Array<{ pluginId: string; pluginName: string; snapshot: PluginAgentSnapshot }> = [];
    const allActiveMcpEntries: Array<{ pluginId: string; pluginName: string; snapshot: PluginMcpSnapshot }> = [];
    const allActivePanelEntries: Array<{ pluginId: string; pluginName: string; snapshot: PluginPanelSnapshot }> = [];

    for (const plugin of installedPlugins) {
      if (plugin.activatedInWorkspace) {
        const pSkills = pluginToSkills(plugin, resolvedWs, true);
        activeSkillsByPlugin.set(plugin.id, pSkills);
        activePluginSkills.push(...pSkills);
        for (const a of plugin.agents) {
          allActiveAgentEntries.push({ pluginId: plugin.id, pluginName: plugin.name, snapshot: a });
        }
        for (const m of plugin.mcp) {
          if (m.mode === 'declared') {
            allActiveMcpEntries.push({ pluginId: plugin.id, pluginName: plugin.name, snapshot: m });
          }
        }
        for (const p of plugin.panels) {
          allActivePanelEntries.push({ pluginId: plugin.id, pluginName: plugin.name, snapshot: p });
        }
      } else {
        inactivePluginSkills.push(...pluginToSkills(plugin, resolvedWs, false));
        for (const a of plugin.agents) {
          inactivePluginAgents.push(
            buildRuntimePluginAgent(plugin, a, undefined, new Map(), new Map(), false),
          );
        }
        for (const p of plugin.panels) {
          inactivePluginPanels.push({
            id: p.id,
            panelId: p.panelId,
            slug: p.slug,
            title: p.title,
            description: p.description,
            icon: p.icon,
            template: p.template,
            pluginId: plugin.id,
            pluginName: plugin.name,
            pluginVersion: plugin.version,
            requestedEvents: [...p.events],
            grantedEvents: [],
            enabled: false,
          });
        }
      }
    }

    // First detect conflicts across all active plugins (skills, agents, declared MCPs, panels)
    for (const plugin of activePlugins) {
      const pSkills = activeSkillsByPlugin.get(plugin.id) ?? [];
      const otherSkills = activePluginSkills.filter((s) => s.pluginId !== plugin.id);
      const pluginConflicts = detectPluginEnableConflicts({
        pluginId: plugin.id,
        pluginName: plugin.name,
        pluginSkills: pSkills,
        pluginAgents: plugin.agents,
        pluginDeclaredMcp: plugin.mcp.filter((m) => m.mode === 'declared'),
        pluginPanels: plugin.panels,
        dbSkills,
        fsSkills,
        dbAgents,
        dbMcpServers,
        otherActivePluginSkills: otherSkills,
        otherActivePluginAgents: allActiveAgentEntries,
        otherActivePluginMcp: allActiveMcpEntries,
        otherActivePluginPanels: allActivePanelEntries,
        builtinSlugs: input.builtinSlugs,
      });

      for (const conflict of pluginConflicts) {
        conflicts.push(conflict);
        const slugKey = conflict.slug.toLowerCase();
        if (conflict.kind === 'skill') {
          pausedSlugs.add(slugKey);
          if (!skillConflictReasonBySlug.has(slugKey)) skillConflictReasonBySlug.set(slugKey, conflict.reason);
        } else if (conflict.kind === 'agent') {
          pausedAgentSlugs.add(slugKey);
          if (!agentConflictReasonBySlug.has(slugKey)) agentConflictReasonBySlug.set(slugKey, conflict.reason);
        } else if (conflict.kind === 'mcp') {
          pausedMcpSlugs.add(slugKey);
          if (!mcpConflictReasonBySlug.has(slugKey)) mcpConflictReasonBySlug.set(slugKey, conflict.reason);
        } else if (conflict.kind === 'panel') {
          pausedPanelSlugs.add(slugKey);
          if (!panelConflictReasonBySlug.has(slugKey)) panelConflictReasonBySlug.set(slugKey, conflict.reason);
        }
      }
    }

    const activeSkillLookup = new Map<string, string>();
    for (const s of nonPluginMerged) {
      if (s.enabled && !pausedSlugs.has(s.slug.toLowerCase())) {
        activeSkillLookup.set(s.id.toLowerCase(), s.id);
        activeSkillLookup.set(s.slug.toLowerCase(), s.id);
      }
    }
    for (const s of activePluginSkills) {
      if (!pausedSlugs.has(s.slug.toLowerCase())) {
        activeSkillLookup.set(s.id.toLowerCase(), s.id);
        activeSkillLookup.set(s.slug.toLowerCase(), s.id);
      }
    }

    const enabledDbMcpById = new Map(
      dbMcpServers.filter((s) => s.enabled).map((s) => [s.id, s]),
    );

    // Build authorized plugin MCP servers and plugin custom agents
    for (const plugin of activePlugins) {
      const rawGrants = input.repos.plugins.getRawActivationGrants(plugin.id, resolvedWs);
      const authorizedSet = new Set(rawGrants?.authorizedMcpIds ?? []);
      const authorizedMcpServerIdByDeclId = new Map<string, string>();

      for (const mcpSnap of plugin.mcp) {
        const isAuthorized = authorizedSet.has(mcpSnap.mcpId) || authorizedSet.has(mcpSnap.id);
        if (mcpSnap.mode === 'declared') {
          const slugKey = mcpSnap.slug.toLowerCase();
          const conflictReason = mcpConflictReasonBySlug.get(slugKey);
          if (!isAuthorized) {
            if (rawGrants) {
              inactivePluginDeclaredMcp.push({
                ...buildRuntimeDeclaredMcpServer(plugin, mcpSnap, resolvedWs, rawGrants),
                enabled: false,
                ...(conflictReason ? { conflictReason } : {}),
              });
            }
            continue;
          }
          const server = buildRuntimeDeclaredMcpServer(plugin, mcpSnap, resolvedWs, rawGrants!);
          if (conflictReason) {
            activePluginDeclaredMcp.push({ ...server, enabled: false, conflictReason });
          } else {
            activePluginDeclaredMcp.push(server);
            authorizedMcpServerIdByDeclId.set(mcpSnap.mcpId, server.id);
            authorizedMcpServerIdByDeclId.set(mcpSnap.id, server.id);
          }
        } else if (isAuthorized && rawGrants) {
          const hostServerId = rawGrants.mcpHostBindings[mcpSnap.mcpId];
          if (hostServerId && enabledDbMcpById.has(hostServerId)) {
            authorizedMcpServerIdByDeclId.set(mcpSnap.mcpId, hostServerId);
            authorizedMcpServerIdByDeclId.set(mcpSnap.id, hostServerId);
          }
        }
      }

      for (const agentSnap of plugin.agents) {
        const conflictReason = agentConflictReasonBySlug.get(agentSnap.slug.toLowerCase());
        const built = buildRuntimePluginAgent(
          plugin,
          agentSnap,
          rawGrants,
          activeSkillLookup,
          authorizedMcpServerIdByDeclId,
          !conflictReason,
        );
        activePluginAgents.push(conflictReason ? { ...built, conflictReason } : built);
      }

      const grantedEventSet = new Set<PluginEventTopic>(rawGrants?.grantedEvents ?? []);
      for (const panelSnap of plugin.panels) {
        const conflictReason = panelConflictReasonBySlug.get(panelSnap.slug.toLowerCase());
        const grantedEvents = panelSnap.events.filter((ev) => grantedEventSet.has(ev));
        activePluginPanels.push({
          id: panelSnap.id,
          panelId: panelSnap.panelId,
          slug: panelSnap.slug,
          title: panelSnap.title,
          description: panelSnap.description,
          icon: panelSnap.icon,
          template: panelSnap.template,
          pluginId: plugin.id,
          pluginName: plugin.name,
          pluginVersion: plugin.version,
          requestedEvents: [...panelSnap.events],
          grantedEvents,
          enabled: !conflictReason,
          ...(conflictReason ? { conflictReason } : {}),
        });
      }
    }
  }

  const annotatedNonPluginSkills = nonPluginMerged.map((skill) => {
    const reason = skillConflictReasonBySlug.get(skill.slug.toLowerCase());
    return reason ? { ...skill, conflictReason: `因与已启用插件冲突已暂停：${reason}` } : skill;
  });
  const annotatedActivePluginSkills = activePluginSkills.map((skill) => {
    const reason = skillConflictReasonBySlug.get(skill.slug.toLowerCase());
    return reason ? { ...skill, enabled: false, conflictReason: reason } : skill;
  });
  const allSkills: Skill[] = [
    ...annotatedNonPluginSkills,
    ...annotatedActivePluginSkills,
    ...inactivePluginSkills,
  ];

  let activeSkills: Skill[] = [
    ...nonPluginMerged.filter((s) => s.enabled && !pausedSlugs.has(s.slug.toLowerCase())),
    ...activePluginSkills.filter((s) => !pausedSlugs.has(s.slug.toLowerCase())),
  ];
  const skillAllowlist = input.customAgent
    ? input.customAgent.enabledSkills
    : input.persona?.enabledSkills;
  if (skillAllowlist !== undefined) {
    const allowed = new Set(skillAllowlist.map((item) => item.trim().toLowerCase()).filter(Boolean));
    activeSkills = activeSkills.filter(
      (s) => allowed.has(s.slug.toLowerCase()) || allowed.has(s.id.toLowerCase()),
    );
  }

  const annotatedDbAgents = dbAgents.map((agent) => {
    const reason = agentConflictReasonBySlug.get(agent.slug.toLowerCase());
    return reason ? { ...agent, conflictReason: `因与已启用插件冲突已暂停：${reason}` } : agent;
  });
  const allCustomAgents: CustomAgent[] = [
    ...annotatedDbAgents,
    ...activePluginAgents,
    ...inactivePluginAgents,
  ];

  const mergedEnabledAgents: CustomAgent[] = [
    ...dbAgents.filter((a) => a.enabled && !pausedAgentSlugs.has(a.slug.toLowerCase())),
    ...activePluginAgents.filter((a) => a.enabled && !pausedAgentSlugs.has(a.slug.toLowerCase())),
  ];
  const customAgents = input.customAgent
    ? []
    : filterCustomAgentsByAllowlist(mergedEnabledAgents, input.persona?.enabledAgentIds);

  const annotatedDbMcp = dbMcpServers.map((server) => {
    const reason = mcpConflictReasonBySlug.get(server.slug.toLowerCase());
    return reason ? { ...server, conflictReason: `因与已启用插件冲突已暂停：${reason}` } : server;
  });
  const allMcpServers: McpServer[] = [
    ...annotatedDbMcp,
    ...activePluginDeclaredMcp,
    ...inactivePluginDeclaredMcp,
  ];
  const mergedEnabledMcp: McpServer[] = [
    ...dbMcpServers.filter((s) => s.enabled && !pausedMcpSlugs.has(s.slug.toLowerCase())),
    ...activePluginDeclaredMcp.filter((s) => s.enabled && !pausedMcpSlugs.has(s.slug.toLowerCase())),
  ];
  const mcpAllowlist = input.customAgent
    ? input.customAgent.enabledMcpServerIds
    : input.persona?.enabledMcpServerIds;
  const mcpServers = filterServersByAllowlist(mergedEnabledMcp, mcpAllowlist);

  const allPanels: ResolvedPluginPanel[] = [
    ...activePluginPanels,
    ...inactivePluginPanels,
  ];
  const panels = activePluginPanels.filter(
    (panel) => panel.enabled && !pausedPanelSlugs.has(panel.slug.toLowerCase()),
  );

  return {
    workspacePath: resolvedWs,
    skills: activeSkills,
    allSkills,
    customAgents,
    allCustomAgents,
    mcpServers,
    allMcpServers,
    panels,
    allPanels,
    conflicts,
    pausedSlugs,
  };
}
