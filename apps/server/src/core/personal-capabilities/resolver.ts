import path from 'node:path';
import type {
  CustomAgent,
  McpServer,
  Persona,
  PluginAgentSnapshot,
  PluginConflict,
  PluginEventTopic,
  PluginMcpSnapshot,
  PluginPanelSnapshot,
  ResolvedPluginPanel,
  Skill,
} from '@l2y/shared';
import type {
  CustomAgentRepo,
  McpServerRepo,
  PluginRepo,
  SkillRepo,
} from '../../db/repos.js';
import { discoverFilesystemSkills } from '../../skills/loader.js';
import {
  buildRuntimeDeclaredMcpServer,
  buildRuntimePluginAgent,
  filterCustomAgentsByAllowlist,
  filterServersByAllowlist,
  pluginToSkills,
} from './allowlists-and-builders.js';
import { detectPluginEnableConflicts } from './conflict-detection.js';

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
