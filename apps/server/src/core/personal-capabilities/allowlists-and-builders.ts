import path from 'node:path';
import type {
  CustomAgent,
  InstalledPlugin,
  McpServer,
  PluginAgentSnapshot,
  PluginMcpSnapshot,
  Skill,
} from '@l2y/shared';
import type { RawPluginActivationGrants } from '../../db/repos.js';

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

export function resolveSafePluginMcpCwd(
  workspacePath: string,
  declaredCwd?: string,
): string | undefined {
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

export function buildRuntimeDeclaredMcpServer(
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

export function buildRuntimePluginAgent(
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
