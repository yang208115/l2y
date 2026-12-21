import fs from 'node:fs';
import path from 'node:path';
import type {
  InstalledPlugin,
  InstallPluginInput,
  PluginAgentSnapshot,
  PluginConflict,
  PluginEventTopic,
  PluginMcpSnapshot,
  PluginPanelSnapshot,
  PluginPreview,
  PluginRuntimeLogEntry,
  PluginRuntimeState,
  PreviewPluginInput,
  ResolvedPluginPanel,
  Skill,
  TogglePluginActivationInput,
  UpdatePluginRuntimeInput,
} from '@l2y/shared';
import {
  detectPluginEnableConflicts,
  pluginToSkills,
  resolvePersonalCapabilities,
} from '../core/personal-capabilities.js';
import {
  maskPluginRuntimeConfig,
  mergePluginRuntimeConfig,
  type CustomAgentRepo,
  type McpServerRepo,
  type PluginRepo,
  type RawPluginActivationGrants,
  type RoomRepo,
  type SkillRepo,
} from '../db/repos.js';
import type { McpManager } from '../mcp/manager.js';
import { discoverFilesystemSkills } from '../skills/loader.js';
import type { PluginPanelStreamRegistry } from './event-bridge.js';
import {
  loadLocalPluginDirectory,
  PLUGIN_AGENT_FORBIDDEN_TOOLS,
  PluginValidationError,
} from './loader.js';
import type { PluginRuntimeManager } from './runtime-manager.js';

export interface PluginServiceOptions {
  plugins: PluginRepo;
  skills: SkillRepo;
  customAgents?: CustomAgentRepo;
  mcpServers?: McpServerRepo;
  mcpManager?: McpManager;
  rooms?: RoomRepo;
  streamRegistry?: PluginPanelStreamRegistry;
  runtimeManager?: PluginRuntimeManager;
  dataDir?: string;
  builtinSlugs?: readonly string[];
}

export class PluginService {
  constructor(private readonly options: PluginServiceOptions) {}

  private normalizeWorkspace(workspacePath?: string): string {
    const trimmed = workspacePath?.trim();
    return trimmed ? path.resolve(trimmed) : '';
  }

  private collectWorkspaceConflicts(params: {
    pluginId: string;
    pluginName: string;
    pluginSkills: readonly Skill[];
    pluginAgents: readonly PluginAgentSnapshot[];
    pluginDeclaredMcp: readonly PluginMcpSnapshot[];
    pluginPanels: readonly PluginPanelSnapshot[];
    normalizedWs: string;
  }): PluginConflict[] {
    const { normalizedWs, pluginId } = params;
    if (!normalizedWs) return [];

    const dbSkills = this.options.skills.list({
      workspacePath: normalizedWs,
      enabledOnly: false,
    });
    const fsSkills = discoverFilesystemSkills(this.options.dataDir, normalizedWs);
    const dbAgents = this.options.customAgents?.list({ enabledOnly: false }) ?? [];
    const dbMcpServers = this.options.mcpServers?.list({ enabledOnly: false }) ?? [];
    const otherActive = this.options.plugins
      .listForWorkspace(normalizedWs)
      .filter((item) => item.id !== pluginId && item.activatedInWorkspace);

    const otherActivePluginSkills = otherActive.flatMap((item) =>
      pluginToSkills(item, normalizedWs, true),
    );
    const otherActivePluginAgents = otherActive.flatMap((item) =>
      item.agents.map((snapshot) => ({
        pluginId: item.id,
        pluginName: item.name,
        snapshot,
      })),
    );
    const otherActivePluginMcp = otherActive.flatMap((item) =>
      item.mcp
        .filter((m) => m.mode === 'declared')
        .map((snapshot) => ({
          pluginId: item.id,
          pluginName: item.name,
          snapshot,
        })),
    );
    const otherActivePluginPanels = otherActive.flatMap((item) =>
      item.panels.map((snapshot) => ({
        pluginId: item.id,
        pluginName: item.name,
        snapshot,
      })),
    );

    return detectPluginEnableConflicts({
      pluginId,
      pluginName: params.pluginName,
      pluginSkills: params.pluginSkills,
      pluginAgents: params.pluginAgents,
      pluginDeclaredMcp: params.pluginDeclaredMcp,
      pluginPanels: params.pluginPanels,
      dbSkills,
      fsSkills,
      dbAgents,
      dbMcpServers,
      otherActivePluginSkills,
      otherActivePluginAgents,
      otherActivePluginMcp,
      otherActivePluginPanels,
      builtinSlugs: this.options.builtinSlugs,
    });
  }

  private sanitizeActivationGrants(
    plugin: InstalledPlugin,
    inputGrants: TogglePluginActivationInput['grants'],
  ): RawPluginActivationGrants {
    if (!inputGrants) {
      return {
        grantedTools: [],
        authorizedMcpIds: [],
        grantedEvents: [],
        mcpHostBindings: {},
        mcpEnvBindings: {},
        mcpHeaderBindings: {},
      };
    }

    // Strict intersection: only tools declared by this plugin's agents and never forbidden tools.
    const declaredTools = new Set<string>();
    for (const agent of plugin.agents) {
      for (const toolName of agent.allowedTools) {
        if (!PLUGIN_AGENT_FORBIDDEN_TOOLS.has(toolName)) {
          declaredTools.add(toolName);
        }
      }
    }
    const grantedTools = Array.from(
      new Set(inputGrants.grantedTools.filter((t) => declaredTools.has(t))),
    );

    const declaredEvents = new Set<PluginEventTopic>();
    for (const panel of plugin.panels) {
      for (const ev of panel.events) {
        declaredEvents.add(ev);
      }
    }
    const grantedEvents = Array.from(
      new Set((inputGrants.grantedEvents ?? []).filter((ev) => declaredEvents.has(ev))),
    );

    const mcpById = new Map(plugin.mcp.map((m) => [m.mcpId, m]));
    const authorizedMcpIds: string[] = [];
    const mcpHostBindings: Record<string, string> = {};
    const mcpEnvBindings: Record<string, Record<string, string>> = {};
    const mcpHeaderBindings: Record<string, Record<string, string>> = {};

    for (const rawMcpId of new Set(inputGrants.authorizedMcpIds)) {
      const snap = mcpById.get(rawMcpId);
      if (!snap) {
        throw new PluginValidationError(400, `插件未声明 MCP 服务 "${rawMcpId}"。`);
      }
      if (snap.mode === 'bind_host') {
        const hostId = inputGrants.mcpHostBindings[snap.mcpId]?.trim();
        if (!hostId) {
          throw new PluginValidationError(
            400,
            `启用 MCP 绑定 "${snap.name}" 时必须选择一个已配置的宿主 MCP 服务。`,
          );
        }
        const hostServer = this.options.mcpServers?.getById(hostId);
        if (!hostServer) {
          throw new PluginValidationError(400, `绑定的宿主 MCP 服务不存在：${hostId}`);
        }
        mcpHostBindings[snap.mcpId] = hostServer.id;
      } else {
        const allowedEnvKeys = new Set(snap.envKeys ?? []);
        const rawEnv = inputGrants.mcpEnvBindings[snap.mcpId] ?? {};
        const filteredEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawEnv)) {
          if (allowedEnvKeys.has(k) && typeof v === 'string' && v.length > 0) {
            filteredEnv[k] = v;
          }
        }
        if (Object.keys(filteredEnv).length > 0) {
          mcpEnvBindings[snap.mcpId] = filteredEnv;
        }

        const allowedHeaderKeys = new Set(snap.headerKeys ?? []);
        const rawHeaders = inputGrants.mcpHeaderBindings[snap.mcpId] ?? {};
        const filteredHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawHeaders)) {
          if (allowedHeaderKeys.has(k) && typeof v === 'string' && v.length > 0) {
            filteredHeaders[k] = v;
          }
        }
        if (Object.keys(filteredHeaders).length > 0) {
          mcpHeaderBindings[snap.mcpId] = filteredHeaders;
        }
      }
      authorizedMcpIds.push(snap.mcpId);
    }

    return {
      grantedTools,
      authorizedMcpIds,
      grantedEvents,
      mcpHostBindings,
      mcpEnvBindings,
      mcpHeaderBindings,
    };
  }

  private async invalidateExclusiveMcp(
    plugin: InstalledPlugin,
    workspacePath?: string,
  ): Promise<void> {
    if (!this.options.mcpManager) return;
    // Never invalidate user-shared host servers referenced via bind_host.
    const declaredIds = plugin.mcp
      .filter((m) => m.mode === 'declared')
      .map((m) => m.id);
    await Promise.all(
      declaredIds.map((id) => this.options.mcpManager!.invalidate(id, workspacePath)),
    );
  }

  private attachRuntimeState(plugin: InstalledPlugin): InstalledPlugin {
    if (!plugin.runtime) return plugin;
    if (this.options.runtimeManager) {
      const state = this.options.runtimeManager.getRuntimeState(plugin.id);
      return state ? { ...plugin, runtimeState: state } : plugin;
    }
    const record = this.options.plugins.getRuntimeRecord(plugin.id);
    const { maskedConfig, secretKeysSet } = maskPluginRuntimeConfig(
      plugin.runtime.configSchema,
      record?.config ?? {},
    );
    const enabled = Boolean(record?.enabled);
    const needsReauthorization = Boolean(
      enabled && record && record.activatedDigest !== plugin.digest,
    );
    return {
      ...plugin,
      runtimeState: {
        enabled,
        status: 'stopped',
        needsReauthorization,
        config: maskedConfig,
        secretKeysSet,
        meta: {},
        httpBasePath: `/api/plugins/${encodeURIComponent(plugin.id)}/ext`,
        wsBasePath: `/ws/plugins/${encodeURIComponent(plugin.id)}`,
        ...(plugin.runtime.ui
          ? {
              uiEntryUrl: `/api/plugins/${encodeURIComponent(plugin.id)}/ui/${encodeURIComponent(path.basename(plugin.runtime.ui.entry))}`,
            }
          : {}),
      },
    };
  }

  getById(pluginId: string): InstalledPlugin | undefined {
    const plugin = this.options.plugins.getById(pluginId);
    return plugin ? this.attachRuntimeState(plugin) : undefined;
  }

  list(workspacePath?: string): { plugins: InstalledPlugin[]; conflicts: PluginConflict[] } {
    const normalizedWs = this.normalizeWorkspace(workspacePath);
    const plugins = this.options.plugins
      .listForWorkspace(normalizedWs || undefined)
      .map((plugin) => this.attachRuntimeState(plugin));
    if (!normalizedWs) {
      return { plugins, conflicts: [] };
    }

    const capabilities = resolvePersonalCapabilities({
      workspacePath: normalizedWs,
      repos: {
        skills: this.options.skills,
        plugins: this.options.plugins,
        customAgents: this.options.customAgents,
        mcpServers: this.options.mcpServers,
      },
      dataDir: this.options.dataDir,
      builtinSlugs: this.options.builtinSlugs,
    });

    const conflictsByPlugin = new Map<string, PluginConflict[]>();
    for (const conflict of capabilities.conflicts) {
      const list = conflictsByPlugin.get(conflict.pluginId) ?? [];
      list.push(conflict);
      conflictsByPlugin.set(conflict.pluginId, list);
    }

    return {
      plugins: plugins.map((plugin) => ({
        ...plugin,
        conflicts: conflictsByPlugin.get(plugin.id) ?? [],
      })),
      conflicts: capabilities.conflicts,
    };
  }

  preview(input: PreviewPluginInput): PluginPreview {
    const loaded = loadLocalPluginDirectory(input.sourceDir);
    const existing = this.options.plugins.getById(loaded.manifest.id);
    const normalizedWs = this.normalizeWorkspace(input.workspacePath);

    const previewSkills: Skill[] = loaded.skills.map((snapshot) => ({
      id: snapshot.id,
      slug: snapshot.slug,
      name: snapshot.name,
      description: snapshot.description,
      content: snapshot.content,
      scope: 'workspace',
      workspacePath: normalizedWs,
      tags: snapshot.tags,
      enabled: true,
      source: 'plugin',
      pluginId: loaded.manifest.id,
      pluginName: loaded.manifest.name,
      pluginVersion: loaded.manifest.version,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }));

    const conflicts = normalizedWs
      ? this.collectWorkspaceConflicts({
          pluginId: loaded.manifest.id,
          pluginName: loaded.manifest.name,
          pluginSkills: previewSkills,
          pluginAgents: loaded.agents,
          pluginDeclaredMcp: loaded.mcp.filter((m) => m.mode === 'declared'),
          pluginPanels: loaded.panels,
          normalizedWs,
        })
      : [];

    return {
      sourceDir: loaded.sourceDir,
      digest: loaded.digest,
      manifest: loaded.manifest,
      skills: loaded.skills,
      agents: loaded.agents,
      mcp: loaded.mcp,
      panels: loaded.panels,
      ...(loaded.runtime ? { runtime: loaded.runtime } : {}),
      permissions: loaded.permissions,
      totalBytes: loaded.totalBytes,
      fileCount: loaded.fileCount,
      ...(existing
        ? {
            installed: {
              version: existing.version,
              digest: existing.digest,
              sameDigest: existing.digest === loaded.digest,
            },
          }
        : {}),
      conflicts,
    };
  }

  async installOrUpdate(input: InstallPluginInput): Promise<{ plugin: InstalledPlugin; updated: boolean }> {
    const loaded = loadLocalPluginDirectory(input.sourceDir);
    if (loaded.digest !== input.expectedDigest) {
      throw new PluginValidationError(409, '插件内容在预览后发生变动，请重新预览确认。');
    }
    const previous = this.options.plugins.getById(loaded.manifest.id);
    const result = this.options.plugins.upsertSnapshot({
      manifest: loaded.manifest,
      skills: loaded.skills,
      agents: loaded.agents,
      mcp: loaded.mcp,
      panels: loaded.panels,
      ...(loaded.runtime ? { runtime: loaded.runtime } : {}),
      digest: loaded.digest,
      sourceDir: loaded.sourceDir,
    });
    if (previous && previous.digest !== loaded.digest) {
      await this.invalidateExclusiveMcp(previous);
      this.options.streamRegistry?.revoke(previous.id);
      await this.options.runtimeManager?.stop(previous.id);
    }
    return { plugin: this.attachRuntimeState(result.plugin), updated: result.updated };
  }

  async configureRuntime(pluginId: string, input: UpdatePluginRuntimeInput): Promise<InstalledPlugin> {
    const plugin = this.options.plugins.getById(pluginId);
    if (!plugin) {
      throw new PluginValidationError(404, `未找到插件：${pluginId}`);
    }
    if (!plugin.runtime) {
      throw new PluginValidationError(400, `插件「${plugin.name}」不包含可执行 runtime。`);
    }

    const existingRecord = this.options.plugins.getRuntimeRecord(pluginId);
    const mergedConfig = mergePluginRuntimeConfig(
      plugin.runtime.configSchema,
      existingRecord?.config ?? {},
      input.config,
      input.clearSecretKeys,
    );
    const nextEnabled = input.enabled ?? existingRecord?.enabled ?? false;

    if (nextEnabled) {
      if (existingRecord?.activatedDigest !== plugin.digest && input.enabled !== true) {
        throw new PluginValidationError(409, '插件内容已更新，请重新确认信任并启动。');
      }
      for (const field of plugin.runtime.configSchema) {
        if (!field.required) continue;
        const val = mergedConfig[field.key];
        const missing =
          val === undefined
          || val === null
          || (typeof val === 'string' && !val.trim())
          || (Array.isArray(val) && val.length === 0);
        if (missing) {
          throw new PluginValidationError(400, `缺少必填配置项：${field.label} (${field.key})`);
        }
      }
    }

    this.options.plugins.saveRuntimeConfig({
      pluginId,
      enabled: nextEnabled,
      activatedDigest: plugin.digest,
      config: mergedConfig,
    });

    if (nextEnabled) {
      await this.options.runtimeManager?.restart(pluginId);
    } else {
      await this.options.runtimeManager?.stop(pluginId);
    }

    return this.attachRuntimeState(this.options.plugins.getById(pluginId)!);
  }

  async restartRuntime(pluginId: string): Promise<InstalledPlugin> {
    const plugin = this.options.plugins.getById(pluginId);
    if (!plugin) {
      throw new PluginValidationError(404, `未找到插件：${pluginId}`);
    }
    if (!plugin.runtime) {
      throw new PluginValidationError(400, `插件「${plugin.name}」不包含可执行 runtime。`);
    }
    if (!this.options.runtimeManager) {
      throw new PluginValidationError(400, '插件运行时管理器不可用。');
    }
    try {
      await this.options.runtimeManager.restart(pluginId);
    } catch (err) {
      throw new PluginValidationError(409, err instanceof Error ? err.message : String(err));
    }
    return this.attachRuntimeState(this.options.plugins.getById(pluginId)!);
  }

  getRuntimeLogs(pluginId: string): {
    state: PluginRuntimeState;
    logs: PluginRuntimeLogEntry[];
  } {
    const plugin = this.options.plugins.getById(pluginId);
    if (!plugin) {
      throw new PluginValidationError(404, `未找到插件：${pluginId}`);
    }
    if (!plugin.runtime) {
      throw new PluginValidationError(400, `插件「${plugin.name}」不包含可执行 runtime。`);
    }
    const attached = this.attachRuntimeState(plugin);
    return {
      state: attached.runtimeState!,
      logs: this.options.runtimeManager?.getLogs(pluginId) ?? [],
    };
  }

  async setActivation(pluginId: string, input: TogglePluginActivationInput): Promise<InstalledPlugin> {
    const normalizedWs = this.normalizeWorkspace(input.workspacePath);
    if (!normalizedWs) {
      throw new PluginValidationError(400, '请先绑定工作区后再启停插件。');
    }

    const plugin = this.options.plugins.getById(pluginId, normalizedWs);
    if (!plugin) {
      throw new PluginValidationError(404, `未找到插件：${pluginId}`);
    }

    if (!input.enabled) {
      const updated = this.options.plugins.setActivation(pluginId, normalizedWs, false)!;
      await this.invalidateExclusiveMcp(plugin, normalizedWs);
      this.options.streamRegistry?.revoke(pluginId, normalizedWs);
      return updated;
    }

    if (!fs.existsSync(normalizedWs) || !fs.statSync(normalizedWs).isDirectory()) {
      throw new PluginValidationError(400, `工作区目录无效：${normalizedWs}`);
    }

    const conflicts = this.collectWorkspaceConflicts({
      pluginId: plugin.id,
      pluginName: plugin.name,
      pluginSkills: pluginToSkills(plugin, normalizedWs, true),
      pluginAgents: plugin.agents,
      pluginDeclaredMcp: plugin.mcp.filter((m) => m.mode === 'declared'),
      pluginPanels: plugin.panels,
      normalizedWs,
    });
    if (conflicts.length > 0) {
      const detail = conflicts.map((c) => c.reason).join('；');
      throw new PluginValidationError(409, `无法启用插件，存在冲突：${detail}`, conflicts);
    }

    const sanitizedGrants = this.sanitizeActivationGrants(plugin, input.grants);
    const updated = this.options.plugins.setActivation(pluginId, normalizedWs, true, sanitizedGrants)!;
    // Drop any previous exclusive connection and panel streams so updated grants apply cleanly.
    await this.invalidateExclusiveMcp(plugin, normalizedWs);
    this.options.streamRegistry?.revoke(pluginId, normalizedWs);
    return updated;
  }

  resolveAuthorizedPanelForWorkspace(
    pluginId: string,
    panelId: string,
    workspacePath: string,
  ): { ok: true; panel: ResolvedPluginPanel } | { ok: false; status: 403; error: string } {
    const normalizedWs = this.normalizeWorkspace(workspacePath);
    if (!normalizedWs) {
      return { ok: false, status: 403, error: '当前房间尚未绑定工作区，无法加载插件面板。' };
    }
    const capabilities = resolvePersonalCapabilities({
      workspacePath: normalizedWs,
      repos: {
        skills: this.options.skills,
        plugins: this.options.plugins,
        customAgents: this.options.customAgents,
        mcpServers: this.options.mcpServers,
      },
      dataDir: this.options.dataDir,
      builtinSlugs: this.options.builtinSlugs,
    });
    const fullId = `plugin:${pluginId}:panel:${panelId}`;
    const panel = capabilities.panels.find((item) => item.id === fullId);
    if (!panel) {
      return { ok: false, status: 403, error: '该插件面板未在当前工作区启用或存在冲突。' };
    }
    if (panel.grantedEvents.length === 0) {
      return {
        ok: false,
        status: 403,
        error: '该插件面板未获房间事件订阅授权，请在插件设置中勾选事件权限。',
      };
    }
    return { ok: true, panel };
  }

  async uninstall(pluginId: string): Promise<boolean> {
    const existing = this.options.plugins.getById(pluginId);
    if (!existing) return false;
    await this.options.runtimeManager?.stop(pluginId);
    const deleted = this.options.plugins.delete(pluginId);
    if (deleted) {
      await this.invalidateExclusiveMcp(existing);
      this.options.streamRegistry?.revoke(pluginId);
    }
    return deleted;
  }
}
