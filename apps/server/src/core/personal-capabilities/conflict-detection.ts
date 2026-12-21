import {
  PERSONAL_BUILTIN_COMMAND_SLUGS,
  RESERVED_AGENT_SLUGS,
  WORKBENCH_BUILTIN_TOOL_SLUGS,
  type CustomAgent,
  type McpServer,
  type PluginAgentSnapshot,
  type PluginConflict,
  type PluginMcpSnapshot,
  type PluginPanelSnapshot,
  type Skill,
} from '@l2y/shared';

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
