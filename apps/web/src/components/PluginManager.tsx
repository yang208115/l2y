import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type {
  InstalledPlugin,
  McpServer,
  Persona,
  PluginActivationGrantsInput,
  PluginConfigField,
  PluginConflict,
  PluginEventTopic,
  PluginIngressStatus,
  PluginPreview,
  PluginRuntimeLogEntry,
  PluginRuntimeStatus,
} from '@l2y/shared';
import {
  AlertTriangle,
  BarChart3,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  FolderOpen,
  Globe,
  Package,
  Plug,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import {
  checkPluginRuntimeResult,
  getPluginIngress,
  getPluginRuntimeLogs,
  installPlugin,
  listMcpServers,
  listPersonas,
  listPlugins,
  pickDirectory,
  previewPlugin,
  restartPluginRuntime,
  setPluginActivation,
  uninstallPlugin,
  updatePluginIngress,
  updatePluginRuntime,
  type ApiRequestError,
} from '../api/client.js';
import { folderName, formatBytes } from '../format.js';
import type { SettingsSubView } from './settings/types.js';

function formatExternalUrl(
  protocol: 'ws' | 'http',
  host: string,
  port: number,
  basePath: string,
): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${protocol}://${formattedHost}:${port}${basePath}`;
}

function ConflictBanner({ conflicts }: { conflicts: readonly PluginConflict[] }) {
  if (conflicts.length === 0) return null;
  return (
    <div className="mt-2 rounded-lg border border-[var(--danger)]/35 bg-[var(--danger)]/10 px-3 py-2 text-[12px] text-[var(--danger)]">
      <div className="flex items-center gap-1.5 font-semibold">
        <AlertTriangle size={13} />
        <span>存在冲突</span>
      </div>
      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11.5px]">
        {conflicts.map((conflict, idx) => (
          <li key={`${conflict.kind}:${conflict.pluginId}:${conflict.slug}:${conflict.conflictingId}:${idx}`}>
            {conflict.reason}
          </li>
        ))}
      </ul>
    </div>
  );
}

function pluginNeedsGrantDialog(plugin: InstalledPlugin): boolean {
  const hasTools = plugin.agents.some((a) => a.allowedTools.length > 0);
  const hasPanelEvents = plugin.panels.some((p) => p.events.length > 0);
  return hasTools || plugin.mcp.length > 0 || hasPanelEvents;
}

function collectDeclaredEvents(plugin: InstalledPlugin): PluginEventTopic[] {
  const set = new Set<PluginEventTopic>();
  for (const panel of plugin.panels) {
    for (const topic of panel.events) {
      set.add(topic);
    }
  }
  return Array.from(set).sort();
}

const EVENT_TOPIC_LABELS: Record<PluginEventTopic, { title: string; detail: string }> = {
  task_lifecycle: {
    title: '任务状态与耗时摘要 (task_lifecycle)',
    detail: '仅含任务状态、轮次、总耗时/模型耗时/工具耗时/TTFT 与步数，不含消息正文、提示词或错误信息。',
  },
  task_usage: {
    title: 'Token 用量与速度摘要 (task_usage)',
    detail: '仅含输入/输出/缓存 Token 统计、速度与模型名，不含消息正文或工具参数。',
  },
};

function runtimeStatusBadge(status: PluginRuntimeStatus, needsReauth: boolean): {
  label: string;
  className: string;
} {
  if (needsReauth) {
    return { label: '已更新，需重新启用', className: 'text-amber-600 dark:text-amber-400' };
  }
  switch (status) {
    case 'running':
      return { label: '运行中', className: 'text-emerald-600 dark:text-emerald-400' };
    case 'starting':
      return { label: '启动中', className: 'text-[var(--accent-ink)]' };
    case 'error':
      return { label: '运行错误', className: 'text-[var(--danger)]' };
    case 'stopped':
    default:
      return { label: '已停止', className: 'text-[var(--ink-muted)]' };
  }
}

function pluginHasDeclarativeContributions(plugin: InstalledPlugin): boolean {
  return (
    plugin.skills.length > 0
    || plugin.agents.length > 0
    || plugin.mcp.length > 0
    || plugin.panels.length > 0
  );
}

function formatConfigValueForInput(field: PluginConfigField, value: unknown): string {
  if (field.type === 'string_list') {
    if (Array.isArray(value)) return value.join(', ');
    if (typeof value === 'string') return value;
    return '';
  }
  if (value === undefined || value === null) return '';
  return String(value);
}

function collectDeclaredTools(plugin: InstalledPlugin): string[] {
  const set = new Set<string>();
  for (const agent of plugin.agents) {
    for (const toolName of agent.allowedTools) {
      set.add(toolName);
    }
  }
  return Array.from(set).sort();
}

export function PluginManager({
  workspacePath,
  onChanged,
  onOpenConsole,
  onSubViewChange,
}: {
  workspacePath?: string;
  onChanged?: () => void;
  onOpenConsole?: (pluginId: string) => void;
  onSubViewChange?: (subView: SettingsSubView | null) => void;
}) {
  const [plugins, setPlugins] = useState<InstalledPlugin[]>([]);
  const [hostMcpServers, setHostMcpServers] = useState<McpServer[]>([]);
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busyId, setBusyId] = useState<string>();

  // Install / Update preview sub-view state
  const [installOpen, setInstallOpen] = useState(false);
  const [sourceDir, setSourceDir] = useState('');
  const [preview, setPreview] = useState<PluginPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [expandedItems, setExpandedItems] = useState<Record<string, boolean>>({});
  const [confirmUninstallId, setConfirmUninstallId] = useState<string>();

  // Authorization sub-view state (least privilege: all unchecked by default)
  const [authPlugin, setAuthPlugin] = useState<InstalledPlugin | null>(null);
  const [grantTools, setGrantTools] = useState<Record<string, boolean>>({});
  const [grantEvents, setGrantEvents] = useState<Record<string, boolean>>({});
  const [authMcp, setAuthMcp] = useState<Record<string, boolean>>({});
  const [hostBindings, setHostBindings] = useState<Record<string, string>>({});
  const [envBindings, setEnvBindings] = useState<Record<string, Record<string, string>>>({});
  const [headerBindings, setHeaderBindings] = useState<Record<string, Record<string, string>>>({});
  const [activating, setActivating] = useState(false);

  // Executable runtime config & logs sub-view state
  const [runtimePlugin, setRuntimePlugin] = useState<InstalledPlugin | null>(null);
  const [runtimeDraft, setRuntimeDraft] = useState<Record<string, unknown>>({});
  const [runtimeClearSecrets, setRuntimeClearSecrets] = useState<Record<string, boolean>>({});
  const [runtimeLogs, setRuntimeLogs] = useState<PluginRuntimeLogEntry[]>([]);
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const [ingress, setIngress] = useState<PluginIngressStatus | null>(null);
  const [ingressOpen, setIngressOpen] = useState(false);
  const [ingressHost, setIngressHost] = useState('0.0.0.0');
  const [ingressPort, setIngressPort] = useState('4322');
  const [ingressBusy, setIngressBusy] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [res, mcpList, personaRes, ingressRes] = await Promise.all([
        listPlugins(workspacePath || undefined),
        listMcpServers().catch(() => [] as McpServer[]),
        listPersonas().catch(() => ({ personas: [] as Persona[], defaultPersonaId: '' })),
        getPluginIngress().catch(() => null),
      ]);
      setPlugins(res.plugins);
      setHostMcpServers(mcpList.filter((s) => s.source !== 'plugin'));
      setPersonas(personaRes.personas);
      setIngress(ingressRes);
      if (ingressRes) {
        setIngressHost(ingressRes.host);
        setIngressPort(String(ingressRes.port));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载插件列表失败');
    } finally {
      setLoading(false);
    }
  }, [workspacePath]);

  useEffect(() => {
    void load();
  }, [load]);

  const inSubView = installOpen || Boolean(authPlugin) || Boolean(runtimePlugin);
  useEffect(() => {
    if (!onSubViewChange) return;
    if (!inSubView) {
      onSubViewChange(null);
      return;
    }
    if (runtimePlugin) {
      onSubViewChange({
        title: `运行与配置：${runtimePlugin.name}`,
        onBack: () => {
          setRuntimePlugin(null);
          setError('');
        },
      });
    } else if (authPlugin) {
      onSubViewChange({
        title: `授权并启用插件：${authPlugin.name}`,
        onBack: () => {
          setAuthPlugin(null);
          setError('');
        },
      });
    } else {
      onSubViewChange({
        title: preview?.installed ? `更新插件 ${preview.manifest.name}` : '从本地目录安装插件',
        onBack: () => {
          setInstallOpen(false);
          setPreview(null);
          setError('');
        },
      });
    }
    return () => onSubViewChange(null);
  }, [inSubView, runtimePlugin, authPlugin, preview?.installed, preview?.manifest.name, onSubViewChange]);

  const refreshRuntimeLogs = useCallback(async (pluginId: string) => {
    try {
      const res = await getPluginRuntimeLogs(pluginId);
      setRuntimeLogs(res.logs);
      setRuntimePlugin((prev) => (prev && prev.id === pluginId ? { ...prev, runtimeState: res.state } : prev));
    } catch {
      // Non-fatal log refresh failure
    }
  }, []);

  function openRuntimeConfig(plugin: InstalledPlugin) {
    if (!plugin.runtime) return;
    setError('');
    setNotice('');
    setInstallOpen(false);
    setAuthPlugin(null);
    const initial: Record<string, unknown> = {};
    const saved = plugin.runtimeState?.config ?? {};
    for (const field of plugin.runtime.configSchema) {
      if (field.type === 'secret') {
        initial[field.key] = '';
      } else if (field.key in saved) {
        initial[field.key] = saved[field.key];
      } else if (field.default !== undefined) {
        initial[field.key] = Array.isArray(field.default) ? [...field.default] : field.default;
      } else if (field.type === 'boolean') {
        initial[field.key] = false;
      } else {
        initial[field.key] = '';
      }
    }
    setRuntimeDraft(initial);
    setRuntimeClearSecrets({});
    setRuntimeLogs([]);
    setRuntimePlugin(plugin);
    void refreshRuntimeLogs(plugin.id);
  }

  async function saveRuntime(targetEnabled?: boolean) {
    if (!runtimePlugin?.runtime || runtimeBusy) return;
    setRuntimeBusy(true);
    setError('');
    setNotice('');
    try {
      const patch: Record<string, unknown> = {};
      for (const field of runtimePlugin.runtime.configSchema) {
        const val = runtimeDraft[field.key];
        if (field.type === 'secret') {
          if (typeof val === 'string' && val.length > 0) patch[field.key] = val;
        } else if (field.type === 'string_list') {
          patch[field.key] = Array.isArray(val)
            ? val
            : String(val ?? '')
                .split(/[,\n]/)
                .map((s) => s.trim())
                .filter(Boolean);
        } else if (field.type === 'number') {
          if (val !== '' && val !== undefined && val !== null) {
            patch[field.key] = Number(val);
          }
        } else {
          patch[field.key] = val;
        }
      }
      const clearSecretKeys = Object.entries(runtimeClearSecrets)
        .filter(([, shouldClear]) => shouldClear)
        .map(([key]) => key);

      const updated = await updatePluginRuntime(runtimePlugin.id, {
        ...(targetEnabled !== undefined ? { enabled: targetEnabled } : {}),
        config: patch,
        ...(clearSecretKeys.length > 0 ? { clearSecretKeys } : {}),
      });
      setRuntimePlugin(updated);
      setRuntimeClearSecrets({});
      setRuntimeDraft((prev) => {
        const next = { ...prev };
        for (const field of runtimePlugin.runtime!.configSchema) {
          if (field.type === 'secret') next[field.key] = '';
        }
        return next;
      });
      await refreshRuntimeLogs(updated.id);
      await load();
      onChanged?.();
      checkPluginRuntimeResult(updated);
      if (targetEnabled === false) {
        setNotice(`已停用插件「${updated.name}」运行时。`);
      } else if (updated.runtimeState?.status === 'running') {
        setNotice(`已保存配置并启动插件「${updated.name}」。`);
      } else {
        setNotice(`已保存插件「${updated.name}」配置。`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存运行时配置失败');
    } finally {
      setRuntimeBusy(false);
    }
  }

  async function handleRestartRuntime() {
    if (!runtimePlugin || runtimeBusy) return;
    setRuntimeBusy(true);
    setError('');
    setNotice('');
    try {
      const updated = await restartPluginRuntime(runtimePlugin.id);
      setRuntimePlugin(updated);
      await refreshRuntimeLogs(updated.id);
      await load();
      checkPluginRuntimeResult(updated);
      setNotice(`已重启插件「${updated.name}」。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '重启插件失败');
    } finally {
      setRuntimeBusy(false);
    }
  }

  function openAuthorization(plugin: InstalledPlugin) {
    setError('');
    setNotice('');
    setInstallOpen(false);
    const existing = plugin.workspaceGrants;
    const nextTools: Record<string, boolean> = {};
    for (const toolName of collectDeclaredTools(plugin)) {
      nextTools[toolName] = Boolean(existing?.grantedTools.includes(toolName));
    }
    const nextEvents: Record<string, boolean> = {};
    for (const topic of collectDeclaredEvents(plugin)) {
      nextEvents[topic] = Boolean(existing?.grantedEvents?.includes(topic));
    }
    const nextMcp: Record<string, boolean> = {};
    const nextHostBindings: Record<string, string> = {};
    for (const mcp of plugin.mcp) {
      nextMcp[mcp.mcpId] = Boolean(existing?.authorizedMcpIds.includes(mcp.mcpId));
      if (mcp.mode === 'bind_host') {
        nextHostBindings[mcp.mcpId] =
          existing?.mcpHostBindings[mcp.mcpId]
          ?? hostMcpServers.find((s) => s.slug === mcp.suggestedHostSlug)?.id
          ?? '';
      }
    }
    setGrantTools(nextTools);
    setGrantEvents(nextEvents);
    setAuthMcp(nextMcp);
    setHostBindings(nextHostBindings);
    setEnvBindings({});
    setHeaderBindings({});
    setAuthPlugin(plugin);
  }

  async function runPreview(targetDir: string) {
    const trimmed = targetDir.trim();
    if (!trimmed) {
      setError('请输入或选择本地插件目录。');
      return;
    }
    setPreviewing(true);
    setError('');
    setNotice('');
    setPreview(null);
    setExpandedItems({});
    try {
      const next = await previewPlugin({
        sourceDir: trimmed,
        workspacePath: workspacePath || undefined,
      });
      setPreview(next);
      setSourceDir(next.sourceDir);
    } catch (err) {
      setError(err instanceof Error ? err.message : '预览插件失败');
    } finally {
      setPreviewing(false);
    }
  }

  async function handlePickFolder() {
    setError('');
    try {
      const result = await pickDirectory(sourceDir || workspacePath || undefined);
      if (!result.cancelled && result.path) {
        setSourceDir(result.path);
        await runPreview(result.path);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '选择目录失败');
    }
  }

  async function handleConfirmInstall() {
    if (!preview || installing) return;
    setInstalling(true);
    setError('');
    setNotice('');
    try {
      const res = await installPlugin({
        sourceDir: preview.sourceDir,
        expectedDigest: preview.digest,
      });
      setNotice(
        res.updated
          ? `已更新插件「${res.plugin.name}」至 v${res.plugin.version}；旧授权未延续，请重新授权启用。`
          : `已安装插件「${res.plugin.name}」v${res.plugin.version}（默认停用，可在列表中按工作区启用）。`,
      );
      setInstallOpen(false);
      setPreview(null);
      setSourceDir('');
      await load();
      onChanged?.();
    } catch (err) {
      const apiErr = err as ApiRequestError;
      setError(
        apiErr.status === 409
          ? `${apiErr.message}（请重新点击「预览插件」核对最新内容）`
          : (apiErr.message || '安装插件失败'),
      );
    } finally {
      setInstalling(false);
    }
  }

  async function handleToggle(plugin: InstalledPlugin, enabled: boolean) {
    if (!workspacePath) {
      setError('请先在当前会话绑定工作区后再启停插件。');
      return;
    }
    if (enabled && pluginNeedsGrantDialog(plugin)) {
      openAuthorization(plugin);
      return;
    }
    setBusyId(plugin.id);
    setError('');
    setNotice('');
    try {
      await setPluginActivation(plugin.id, { workspacePath, enabled });
      setNotice(
        enabled
          ? `已在当前工作区启用插件「${plugin.name}」。`
          : `已在当前工作区停用插件「${plugin.name}」，插件独占 MCP 连接已释放。`,
      );
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换插件状态失败');
    } finally {
      setBusyId(undefined);
    }
  }

  async function handleConfirmAuthorization(e: FormEvent) {
    e.preventDefault();
    if (!authPlugin || !workspacePath || activating) return;
    setActivating(true);
    setError('');
    setNotice('');
    try {
      const grants: PluginActivationGrantsInput = {
        grantedTools: Object.entries(grantTools)
          .filter(([, allowed]) => allowed)
          .map(([toolName]) => toolName),
        authorizedMcpIds: Object.entries(authMcp)
          .filter(([, allowed]) => allowed)
          .map(([mcpId]) => mcpId),
        grantedEvents: Object.entries(grantEvents)
          .filter(([, allowed]) => allowed)
          .map(([topic]) => topic as PluginEventTopic),
        mcpHostBindings: hostBindings,
        mcpEnvBindings: envBindings,
        mcpHeaderBindings: headerBindings,
      };
      await setPluginActivation(authPlugin.id, {
        workspacePath,
        enabled: true,
        grants,
      });
      setNotice(`已在当前工作区授权并启用插件「${authPlugin.name}」。`);
      setAuthPlugin(null);
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '授权启用失败');
    } finally {
      setActivating(false);
    }
  }

  async function handleCheckUpdate(plugin: InstalledPlugin) {
    setAuthPlugin(null);
    setInstallOpen(true);
    setSourceDir(plugin.sourceDir);
    await runPreview(plugin.sourceDir);
  }

  async function handleSaveIngress(targetEnabled: boolean) {
    if (ingressBusy) return;
    setIngressBusy(true);
    setError('');
    setNotice('');
    try {
      const parsedPort = Number.parseInt(ingressPort.trim(), 10);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        setError('插件外部入口端口必须是 1 到 65535 之间的整数。');
        return;
      }
      const nextHost = ingressHost.trim() || '0.0.0.0';
      const updated = await updatePluginIngress({
        enabled: targetEnabled,
        host: nextHost,
        port: parsedPort,
      });
      setIngress(updated);
      setIngressHost(updated.host);
      setIngressPort(String(updated.port));
      setNotice(
        updated.running
          ? `插件外部入口已开启并监听 ${updated.listeningAddress ?? updated.host}:${updated.listeningPort ?? updated.port}。`
          : '插件外部入口已停用（仅本机回环可访问）。',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新插件外部入口配置失败');
    } finally {
      setIngressBusy(false);
    }
  }

  async function handleCopyUrl(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(url);
      window.setTimeout(() => {
        setCopiedUrl((prev) => (prev === url ? null : prev));
      }, 1600);
    } catch {
      setError('复制失败，请手动选中地址复制。');
    }
  }

  async function handleUninstall(plugin: InstalledPlugin) {
    setBusyId(plugin.id);
    setError('');
    setNotice('');
    try {
      await uninstallPlugin(plugin.id);
      setConfirmUninstallId(undefined);
      setNotice(`已卸载插件「${plugin.name}」（源目录、用户技能、共享 MCP、对话与产物均保留）。`);
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '卸载插件失败');
    } finally {
      setBusyId(undefined);
    }
  }

  return (
    <div className="fields">
      {!inSubView && (
        <>
          <p className="text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
            支持声明式插件（<code>skills</code>、<code>agents</code>、受控 <code>mcp</code>、宿主渲染 <code>panels</code>）以及同进程 Node ESM 可执行插件（<code>runtime</code>，如 OneBot v11 QQ 适配器）。预览绝不执行代码，安装默认停用。
          </p>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="status-pill">
              <Package size={12} />
              <span>
                {workspacePath
                  ? `当前工作区：${folderName(workspacePath) || workspacePath}`
                  : '未绑定工作区（仅浏览，不加载插件）'}
              </span>
            </span>
            <button
              type="button"
              className="btn-primary"
              onClick={() => {
                setAuthPlugin(null);
                setInstallOpen(true);
                setPreview(null);
                setError('');
                setNotice('');
              }}
            >
              <FolderOpen size={14} />
              <span>从本地目录安装</span>
            </button>
          </div>

          {ingress && (
            <section className="settings-card grid gap-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <Globe size={14} />
                  <strong className="text-[12.5px] text-[var(--ink-primary)]">
                    插件外部入口（局域网 / 反向 WS）
                  </strong>
                  {ingress.running ? (
                    <span className="status-pill text-emerald-600 dark:text-emerald-400">
                      运行中 · {ingress.listeningAddress ?? ingress.host}:{ingress.listeningPort ?? ingress.port}
                    </span>
                  ) : ingress.lastError ? (
                    <span className="status-pill text-[var(--danger)]">配置异常</span>
                  ) : (
                    <span className="status-pill">未开启（仅本机）</span>
                  )}
                </div>
                <button
                  type="button"
                  className="btn-secondary px-2 py-1 text-[11.5px]"
                  onClick={() => setIngressOpen((prev) => !prev)}
                >
                  {ingressOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>{ingressOpen ? '收起' : '配置外部入口'}</span>
                </button>
              </div>

              {ingress.lastError && (
                <div className="rounded-lg border border-[var(--danger)]/35 bg-[var(--danger)]/10 px-3 py-2 text-[11.5px] text-[var(--danger)]">
                  {ingress.lastError}
                </div>
              )}

              {ingressOpen && (
                <form
                  className="grid gap-2.5 border-t border-[var(--border)] pt-2.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSaveIngress(true);
                  }}
                >
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_140px]">
                    <label className="grid gap-1 text-[12px]">
                      <span className="font-medium text-[var(--ink-primary)]">监听地址</span>
                      <input
                        type="text"
                        value={ingressHost}
                        placeholder="0.0.0.0 或具体局域网 IP"
                        onChange={(e) => setIngressHost(e.target.value)}
                      />
                    </label>
                    <label className="grid gap-1 text-[12px]">
                      <span className="font-medium text-[var(--ink-primary)]">端口</span>
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        value={ingressPort}
                        placeholder="4322"
                        onChange={(e) => setIngressPort(e.target.value)}
                      />
                    </label>
                  </div>

                  <p className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11.5px] text-[var(--ink-primary)]">
                    安全说明：独立端口仅开放 <code>/ws/plugins/*</code> 和 <code>/api/plugins/*/ext/*</code>，主服务继续锁定在 <code>127.0.0.1</code>，不影响工作台、本地文件与插件管理。开启后请务必为 OneBot 等插件设置强 Access Token。
                  </p>

                  {ingress.running && ingress.listeningPort && ingress.reachableHosts.length > 0 && (
                    <div className="grid gap-1 text-[11.5px] text-[var(--ink-secondary)]">
                      <span>检测到的可达地址（反向 WS 示例）：</span>
                      <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
                        {ingress.reachableHosts.map((host) => {
                          const sampleUrl = formatExternalUrl(
                            'ws',
                            host,
                            ingress.listeningPort!,
                            '/ws/plugins/onebot-v11',
                          );
                          return (
                            <span key={host} className="status-pill">
                              {sampleUrl}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {(ingress.enabled || ingress.running) && (
                      <button
                        type="button"
                        className="btn-secondary text-[var(--danger)]"
                        disabled={ingressBusy}
                        onClick={() => void handleSaveIngress(false)}
                      >
                        停用外部入口
                      </button>
                    )}
                    <button type="submit" className="btn-primary" disabled={ingressBusy}>
                      {ingressBusy
                        ? '应用中...'
                        : ingress.running
                          ? '保存并应用'
                          : '开启并监听'}
                    </button>
                  </div>
                </form>
              )}
            </section>
          )}
        </>
      )}

      {error && (
        <div className="rounded-lg border border-[var(--danger)]/35 bg-[var(--danger)]/10 px-3 py-2 text-[12.5px] text-[var(--danger)]">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-lg border border-[var(--accent)]/35 bg-[var(--accent-soft)] px-3 py-2 text-[12.5px] text-[var(--accent-ink)]">
          {notice}
        </div>
      )}

      {runtimePlugin?.runtime ? (
        <div className="grid gap-3">
          <section className="settings-card grid gap-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Cpu size={14} />
                  <strong className="text-[13.5px] text-[var(--ink-primary)]">
                    {runtimePlugin.name} (v{runtimePlugin.version})
                  </strong>
                  {(() => {
                    const st = runtimeStatusBadge(
                      runtimePlugin.runtimeState?.status ?? 'stopped',
                      Boolean(runtimePlugin.runtimeState?.needsReauthorization),
                    );
                    return <span className={`status-pill ${st.className}`}>{st.label}</span>;
                  })()}
                </div>
                <p className="mt-1 font-mono text-[11px] text-[var(--ink-muted)]">
                  入口：{runtimePlugin.runtime.entry} · 能力：[{runtimePlugin.runtime.capabilities.join(', ')}]
                </p>
                <div className="mt-1.5 flex flex-wrap gap-2 font-mono text-[10.5px] text-[var(--ink-secondary)]">
                  {runtimePlugin.runtimeState?.wsBasePath && (
                    <span className="status-pill">WS: {runtimePlugin.runtimeState.wsBasePath}</span>
                  )}
                  {runtimePlugin.runtimeState?.httpBasePath && (
                    <span className="status-pill">HTTP: {runtimePlugin.runtimeState.httpBasePath}/*</span>
                  )}
                </div>
                {runtimePlugin.runtimeState?.wsBasePath && (
                  ingress?.running && ingress.listeningPort ? (
                    <div className="mt-2 grid gap-1 text-[11px] text-[var(--ink-secondary)]">
                      <span className="font-medium text-[var(--ink-primary)]">
                        外部反向 WS 地址（可点击复制）：
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {ingress.reachableHosts.map((host) => {
                          const wsUrl = formatExternalUrl(
                            'ws',
                            host,
                            ingress.listeningPort!,
                            runtimePlugin.runtimeState!.wsBasePath!,
                          );
                          const isCopied = copiedUrl === wsUrl;
                          return (
                            <button
                              key={host}
                              type="button"
                              className="status-pill cursor-pointer font-mono text-[10.5px] hover:border-[var(--accent)]"
                              onClick={() => void handleCopyUrl(wsUrl)}
                              title="点击复制反向 WS 地址"
                            >
                              <span>{wsUrl}</span>
                              {isCopied ? <Check size={11} className="text-emerald-600 dark:text-emerald-400" /> : <Copy size={11} />}
                            </button>
                          );
                        })}
                      </div>
                      {runtimePlugin.runtimeState?.httpBasePath && ingress.reachableHosts[0] && (
                        <span className="font-mono text-[10.5px] text-[var(--ink-muted)]">
                          外部 HTTP：{formatExternalUrl('http', ingress.reachableHosts[0], ingress.listeningPort, runtimePlugin.runtimeState.httpBasePath)}/*
                        </span>
                      )}
                    </div>
                  ) : (
                    <p className="mt-1.5 text-[11px] text-[var(--ink-muted)]">
                      反向 WS 当前仅监听本机回环；如需局域网设备接入，请返回插件列表开启「插件外部入口」。
                    </p>
                  )
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {onOpenConsole && (
                  <button
                    type="button"
                    className="btn-secondary px-2.5 py-1 text-[11.5px]"
                    onClick={() => onOpenConsole(runtimePlugin.id)}
                  >
                    打开控制台
                  </button>
                )}
                {runtimePlugin.runtimeState?.enabled && (
                  <>
                    <button
                      type="button"
                      className="btn-secondary px-2.5 py-1 text-[11.5px]"
                      disabled={runtimeBusy}
                      onClick={() => void handleRestartRuntime()}
                    >
                      重启
                    </button>
                    <button
                      type="button"
                      className="btn-secondary px-2.5 py-1 text-[11.5px] text-[var(--danger)]"
                      disabled={runtimeBusy}
                      onClick={() => void saveRuntime(false)}
                    >
                      停用
                    </button>
                  </>
                )}
              </div>
            </div>

            {runtimePlugin.runtimeState?.lastError && (
              <div className="rounded-lg border border-[var(--danger)]/35 bg-[var(--danger)]/10 px-3 py-2 text-[12px] text-[var(--danger)]">
                {runtimePlugin.runtimeState.lastError}
              </div>
            )}

            <form
              className="grid gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                void saveRuntime(true);
              }}
            >
              {runtimePlugin.runtime.configSchema.map((field) => {
                const rawValue = runtimeDraft[field.key];
                const isSecretSet = Boolean(
                  field.type === 'secret' && runtimePlugin.runtimeState?.secretKeysSet.includes(field.key),
                );
                return (
                  <label key={field.key} className="grid gap-1 text-[12px]">
                    <span className="font-medium text-[var(--ink-primary)]">
                      {field.label}
                      {field.required && <span className="ml-1 text-[var(--danger)]">*</span>}
                    </span>
                    {field.description && (
                      <span className="text-[11px] text-[var(--ink-muted)]">{field.description}</span>
                    )}
                    {field.type === 'boolean' ? (
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={Boolean(rawValue)}
                          onChange={(e) =>
                            setRuntimeDraft((prev) => ({ ...prev, [field.key]: e.target.checked }))
                          }
                        />
                        <span className="text-[11.5px] text-[var(--ink-secondary)]">
                          {rawValue ? '已开启' : '已关闭'}
                        </span>
                      </div>
                    ) : field.type === 'select' ? (
                      <select
                        value={String(rawValue ?? '')}
                        onChange={(e) =>
                          setRuntimeDraft((prev) => ({ ...prev, [field.key]: e.target.value }))
                        }
                      >
                        {(field.options ?? []).map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    ) : field.type === 'persona' ? (
                      <select
                        value={String(rawValue ?? '')}
                        onChange={(e) =>
                          setRuntimeDraft((prev) => ({ ...prev, [field.key]: e.target.value }))
                        }
                      >
                        <option value="">默认人设</option>
                        {personas.map((persona) => (
                          <option key={persona.id} value={persona.id}>
                            {persona.name} ({persona.model})
                          </option>
                        ))}
                      </select>
                    ) : field.type === 'secret' ? (
                      <div className="grid gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="password"
                            className="min-w-[200px] flex-1"
                            value={String(rawValue ?? '')}
                            placeholder={
                              isSecretSet ? '已保存（留空保留原值，输入新值可覆盖）' : (field.placeholder ?? '输入凭据')
                            }
                            onChange={(e) =>
                              setRuntimeDraft((prev) => ({ ...prev, [field.key]: e.target.value }))
                            }
                          />
                          {isSecretSet && (
                            <label className="flex items-center gap-1 text-[11px] text-[var(--danger)]">
                              <input
                                type="checkbox"
                                checked={Boolean(runtimeClearSecrets[field.key])}
                                onChange={(e) =>
                                  setRuntimeClearSecrets((prev) => ({
                                    ...prev,
                                    [field.key]: e.target.checked,
                                  }))
                                }
                              />
                              <span>清除已保存值</span>
                            </label>
                          )}
                        </div>
                      </div>
                    ) : field.type === 'number' ? (
                      <input
                        type="number"
                        value={formatConfigValueForInput(field, rawValue)}
                        placeholder={field.placeholder}
                        onChange={(e) =>
                          setRuntimeDraft((prev) => ({ ...prev, [field.key]: e.target.value }))
                        }
                      />
                    ) : (
                      <input
                        type="text"
                        value={formatConfigValueForInput(field, rawValue)}
                        placeholder={
                          field.type === 'string_list'
                            ? (field.placeholder ?? '用逗号分隔多个值')
                            : field.placeholder
                        }
                        onChange={(e) =>
                          setRuntimeDraft((prev) => ({ ...prev, [field.key]: e.target.value }))
                        }
                      />
                    )}
                  </label>
                );
              })}

              <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11.5px] text-[var(--ink-primary)]">
                安全提示：此插件为同进程 Node ESM 插件，启用后将在 l2y 主服务进程内运行并拥有其声明的能力。请仅启用您完全信任的本地代码。
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={runtimeBusy}
                  onClick={() => void saveRuntime(false)}
                >
                  仅保存（停用）
                </button>
                <button type="submit" className="btn-primary" disabled={runtimeBusy}>
                  {runtimeBusy
                    ? '处理中...'
                    : runtimePlugin.runtimeState?.status === 'running'
                      ? '保存并重载'
                      : '确认信任并启动'}
                </button>
              </div>
            </form>
          </section>

          <section className="settings-card grid gap-2">
            <div className="flex items-center justify-between gap-2">
              <strong className="text-[12.5px] text-[var(--ink-primary)]">运行日志</strong>
              <button
                type="button"
                className="btn-secondary px-2 py-1 text-[11px]"
                onClick={() => void refreshRuntimeLogs(runtimePlugin.id)}
              >
                <RefreshCw size={11} />
                <span>刷新日志</span>
              </button>
            </div>
            {runtimeLogs.length === 0 ? (
              <p className="text-[11.5px] text-[var(--ink-muted)]">暂无日志</p>
            ) : (
              <div className="max-h-60 overflow-auto rounded-lg bg-[var(--bg-subtle)] p-2 font-mono text-[11px]">
                {runtimeLogs.map((entry) => (
                  <div
                    key={entry.id}
                    className={`py-0.5 ${
                      entry.level === 'error'
                        ? 'text-[var(--danger)]'
                        : entry.level === 'warn'
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-[var(--ink-secondary)]'
                    }`}
                  >
                    [{new Date(entry.timestamp).toLocaleTimeString()}] [{entry.level}] {entry.message}
                    {entry.detail ? ` — ${entry.detail}` : ''}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      ) : authPlugin ? (
        <form className="settings-card grid gap-4" onSubmit={(e) => void handleConfirmAuthorization(e)}>
          <div>
            <strong className="text-[13.5px] text-[var(--ink-primary)]">
              授权配置 · {authPlugin.name} (v{authPlugin.version})
            </strong>
            <p className="mt-1 text-[12px] text-[var(--ink-muted)]">
              缺省不授予任何额外工具或 MCP 连接权限；房间自动审批不能替代此处的安装授权。
            </p>
          </div>

          {collectDeclaredTools(authPlugin).length > 0 && (
            <div className="grid gap-1.5">
              <span className="text-[12px] font-medium text-[var(--ink-primary)]">
                子智能体工具授权（仅限插件声明范围，与宿主授权取交集）
              </span>
              <div className="flex flex-wrap gap-2">
                {collectDeclaredTools(authPlugin).map((toolName) => (
                  <label
                    key={toolName}
                    className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[12px]"
                  >
                    <input
                      type="checkbox"
                      checked={Boolean(grantTools[toolName])}
                      onChange={(e) =>
                        setGrantTools((prev) => ({ ...prev, [toolName]: e.target.checked }))
                      }
                    />
                    <code>{toolName}</code>
                  </label>
                ))}
              </div>
            </div>
          )}

          {collectDeclaredEvents(authPlugin).length > 0 && (
            <div className="grid gap-2">
              <span className="text-[12px] font-medium text-[var(--ink-primary)]">
                房间事件订阅授权（工作台面板仅接收获授权摘要，切换房间或停用立即释放）
              </span>
              {collectDeclaredEvents(authPlugin).map((topic) => {
                const meta = EVENT_TOPIC_LABELS[topic];
                return (
                  <label
                    key={topic}
                    className="flex cursor-pointer items-start gap-2 rounded-lg border border-[var(--border)] bg-[var(--bg-subtle)] px-3 py-2 text-[12px]"
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={Boolean(grantEvents[topic])}
                      onChange={(e) =>
                        setGrantEvents((prev) => ({ ...prev, [topic]: e.target.checked }))
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-[var(--ink-primary)]">{meta.title}</div>
                      <p className="mt-0.5 text-[11.5px] text-[var(--ink-muted)]">{meta.detail}</p>
                    </div>
                  </label>
                );
              })}
            </div>
          )}

          {authPlugin.mcp.length > 0 && (
            <div className="grid gap-2.5">
              <span className="text-[12px] font-medium text-[var(--ink-primary)]">
                MCP 服务授权（未勾选绝不连接或启动进程）
              </span>
              {authPlugin.mcp.map((mcp) => {
                const checked = Boolean(authMcp[mcp.mcpId]);
                const existingEnvKeys = new Set(authPlugin.workspaceGrants?.boundEnvKeys[mcp.mcpId] ?? []);
                const existingHeaderKeys = new Set(authPlugin.workspaceGrants?.boundHeaderKeys[mcp.mcpId] ?? []);
                return (
                  <div
                    key={mcp.id}
                    className="rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] p-3"
                  >
                    <label className="flex cursor-pointer items-start gap-2 text-[12.5px]">
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={checked}
                        onChange={(e) =>
                          setAuthMcp((prev) => ({ ...prev, [mcp.mcpId]: e.target.checked }))
                        }
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <strong className="text-[var(--ink-primary)]">{mcp.name}</strong>
                          <span className="status-pill">
                            {mcp.mode === 'bind_host' ? '绑定宿主 MCP' : `随包声明 ${mcp.transport}`}
                          </span>
                        </div>
                        {mcp.mode === 'declared' && mcp.transport === 'stdio' && (
                          <p className="mt-1 font-mono text-[11px] break-all text-[var(--ink-muted)]">
                            {[mcp.command ?? '', ...(mcp.args ?? [])].join(' ')}
                            {mcp.cwd ? ` (cwd: ${mcp.cwd})` : ''}
                          </p>
                        )}
                        {mcp.mode === 'declared' && mcp.transport !== 'stdio' && (
                          <p className="mt-1 font-mono text-[11px] break-all text-[var(--ink-muted)]">
                            {mcp.url}
                          </p>
                        )}
                      </div>
                    </label>

                    {checked && mcp.mode === 'bind_host' && (
                      <label className="mt-2 grid gap-1 text-[12px]">
                        <span className="text-[var(--ink-secondary)]">选择宿主已有 MCP 服务</span>
                        <select
                          value={hostBindings[mcp.mcpId] ?? ''}
                          onChange={(e) =>
                            setHostBindings((prev) => ({ ...prev, [mcp.mcpId]: e.target.value }))
                          }
                        >
                          <option value="">请选择...</option>
                          {hostMcpServers.map((srv) => (
                            <option key={srv.id} value={srv.id}>
                              {srv.name} ({srv.slug})
                            </option>
                          ))}
                        </select>
                      </label>
                    )}

                    {checked && mcp.mode === 'declared' && (mcp.envKeys?.length ?? 0) > 0 && (
                      <div className="mt-2 grid gap-1.5">
                        <span className="text-[11.5px] text-[var(--ink-secondary)]">
                          绑定环境变量（凭据仅保存在宿主，不会回传原文）
                        </span>
                        {mcp.envKeys!.map((envKey) => (
                          <label key={envKey} className="grid gap-1 text-[11.5px]">
                            <code>
                              {envKey}
                              {existingEnvKeys.has(envKey) ? '（当前已绑定，留空可重新输入）' : ''}
                            </code>
                            <input
                              type="password"
                              value={envBindings[mcp.mcpId]?.[envKey] ?? ''}
                              placeholder={existingEnvKeys.has(envKey) ? '重新输入以更新' : '输入值'}
                              onChange={(e) =>
                                setEnvBindings((prev) => ({
                                  ...prev,
                                  [mcp.mcpId]: {
                                    ...(prev[mcp.mcpId] ?? {}),
                                    [envKey]: e.target.value,
                                  },
                                }))
                              }
                            />
                          </label>
                        ))}
                      </div>
                    )}

                    {checked && mcp.mode === 'declared' && (mcp.headerKeys?.length ?? 0) > 0 && (
                      <div className="mt-2 grid gap-1.5">
                        <span className="text-[11.5px] text-[var(--ink-secondary)]">
                          绑定请求头（凭据仅保存在宿主）
                        </span>
                        {mcp.headerKeys!.map((headerKey) => (
                          <label key={headerKey} className="grid gap-1 text-[11.5px]">
                            <code>
                              {headerKey}
                              {existingHeaderKeys.has(headerKey) ? '（当前已绑定）' : ''}
                            </code>
                            <input
                              type="password"
                              value={headerBindings[mcp.mcpId]?.[headerKey] ?? ''}
                              placeholder="输入值"
                              onChange={(e) =>
                                setHeaderBindings((prev) => ({
                                  ...prev,
                                  [mcp.mcpId]: {
                                    ...(prev[mcp.mcpId] ?? {}),
                                    [headerKey]: e.target.value,
                                  },
                                }))
                              }
                            />
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setAuthPlugin(null)}
            >
              取消
            </button>
            <button type="submit" className="btn-primary" disabled={activating}>
              {activating ? '启用中...' : '确认授权并启用'}
            </button>
          </div>
        </form>
      ) : installOpen ? (
        <div className="grid gap-3">
          <form
            className="settings-card grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void runPreview(sourceDir);
            }}
          >
            <label className="grid gap-1.5 text-[12.5px]">
              <span className="font-medium text-[var(--ink-primary)]">本地插件目录</span>
              <div className="flex flex-wrap gap-2">
                <input
                  type="text"
                  value={sourceDir}
                  onChange={(e) => setSourceDir(e.target.value)}
                  placeholder="/path/to/my-plugin"
                  className="min-w-[220px] flex-1"
                />
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => void handlePickFolder()}
                  disabled={previewing || installing}
                >
                  <FolderOpen size={14} />
                  <span>选择目录</span>
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={previewing || installing || !sourceDir.trim()}
                >
                  {previewing ? '预览中...' : '预览插件'}
                </button>
              </div>
            </label>
          </form>

          {preview && (
            <section className="settings-card grid gap-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <strong className="text-[14px] text-[var(--ink-primary)]">
                      {preview.manifest.name}
                    </strong>
                    <span className="status-pill">v{preview.manifest.version}</span>
                    <span className="status-pill">{preview.manifest.id}</span>
                    {preview.installed && (
                      <span className="status-pill">
                        {preview.installed.sameDigest
                          ? `已安装相同内容 (v${preview.installed.version})`
                          : `将从 v${preview.installed.version} 更新`}
                      </span>
                    )}
                  </div>
                  {preview.manifest.description && (
                    <p className="mt-1 text-[12px] text-[var(--ink-secondary)]">
                      {preview.manifest.description}
                    </p>
                  )}
                </div>
                <span className="text-[11.5px] text-[var(--ink-muted)]">
                  {preview.fileCount} 个文件 · {formatBytes(preview.totalBytes)}
                </span>
              </div>

              <div className="rounded-lg bg-[var(--bg-subtle)] px-3 py-2 text-[11.5px] text-[var(--ink-secondary)]">
                <div className="flex items-center gap-1.5 font-medium text-[var(--ink-primary)]">
                  <ShieldCheck size={13} />
                  <span>权限与摘要</span>
                </div>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  {preview.permissions.map((perm) => (
                    <li key={perm}>{perm}</li>
                  ))}
                </ul>
                <p className="mt-1.5 font-mono text-[11px] break-all text-[var(--ink-muted)]">
                  SHA-256: {preview.digest}
                </p>
              </div>

              {preview.installed && !preview.installed.sameDigest && (
                <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[12px] text-[var(--ink-primary)]">
                  更新插件后，旧授权（工具与 MCP）不会自动跟随新摘要；请在安装后重新授权启用。
                </div>
              )}

              <ConflictBanner conflicts={preview.conflicts} />

              {preview.skills.length > 0 && (
                <div className="grid gap-2">
                  <span className="text-[12px] font-medium text-[var(--ink-primary)]">
                    提供的技能命令（{preview.skills.length}）
                  </span>
                  {preview.skills.map((skill) => {
                    const open = Boolean(expandedItems[skill.id]);
                    return (
                      <div
                        key={skill.id}
                        className="rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-3 py-2"
                      >
                        <button
                          type="button"
                          className="flex w-full items-center justify-between gap-2 text-left"
                          onClick={() =>
                            setExpandedItems((prev) => ({ ...prev, [skill.id]: !open }))
                          }
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            <code className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[11.5px] font-semibold text-[var(--accent-ink)]">
                              /{skill.slug}
                            </code>
                            <span className="text-[12.5px] font-medium text-[var(--ink-primary)]">
                              {skill.name}
                            </span>
                            <span className="text-[11px] text-[var(--ink-muted)]">
                              {skill.relativePath} · {formatBytes(skill.byteSize)}
                            </span>
                          </div>
                        </button>
                        {open && (
                          <pre className="mt-2 max-h-56 overflow-auto rounded bg-[var(--bg-subtle)] p-2 text-[11.5px] whitespace-pre-wrap text-[var(--ink-secondary)]">
                            {skill.content}
                          </pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {preview.agents.length > 0 && (
                <div className="grid gap-2">
                  <span className="text-[12px] font-medium text-[var(--ink-primary)]">
                    提供的自定义 Agent（{preview.agents.length}）
                  </span>
                  {preview.agents.map((agent) => {
                    const open = Boolean(expandedItems[agent.id]);
                    return (
                      <div
                        key={agent.id}
                        className="rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-3 py-2"
                      >
                        <button
                          type="button"
                          className="flex w-full items-center justify-between gap-2 text-left"
                          onClick={() =>
                            setExpandedItems((prev) => ({ ...prev, [agent.id]: !open }))
                          }
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            <Bot size={13} />
                            <code className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[11.5px] font-semibold text-[var(--accent-ink)]">
                              @{agent.slug}
                            </code>
                            <span className="text-[12.5px] font-medium text-[var(--ink-primary)]">
                              {agent.name}
                            </span>
                            <span className="status-pill">
                              {agent.allowedTools.length} 个申请工具
                            </span>
                            <span className="status-pill">
                              {agent.modelProfile ?? 'room_persona'}
                            </span>
                          </div>
                        </button>
                        {open && (
                          <pre className="mt-2 max-h-56 overflow-auto rounded bg-[var(--bg-subtle)] p-2 text-[11.5px] whitespace-pre-wrap text-[var(--ink-secondary)]">
                            {agent.systemPrompt}
                          </pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {preview.mcp.length > 0 && (
                <div className="grid gap-2">
                  <span className="text-[12px] font-medium text-[var(--ink-primary)]">
                    声明的 MCP 服务（{preview.mcp.length}）
                  </span>
                  {preview.mcp.map((mcp) => (
                    <div
                      key={mcp.id}
                      className="rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-3 py-2 text-[12px]"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Plug size={13} />
                        <strong>{mcp.name}</strong>
                        <span className="status-pill">
                          {mcp.mode === 'bind_host' ? '绑定宿主 MCP' : `随包声明 ${mcp.transport}`}
                        </span>
                      </div>
                      {mcp.mode === 'declared' && (
                        <p className="mt-1 font-mono text-[11px] break-all text-[var(--ink-muted)]">
                          {mcp.transport === 'stdio'
                            ? [mcp.command ?? '', ...(mcp.args ?? [])].join(' ')
                            : mcp.url}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {preview.panels.length > 0 && (
                <div className="grid gap-2">
                  <span className="text-[12px] font-medium text-[var(--ink-primary)]">
                    提供的工作台面板（{preview.panels.length}）
                  </span>
                  {preview.panels.map((panel) => (
                    <div
                      key={panel.id}
                      className="rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-3 py-2 text-[12px]"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <BarChart3 size={13} />
                        <strong>{panel.title}</strong>
                        <span className="status-pill">模板 {panel.template}</span>
                        {panel.events.map((ev) => (
                          <span key={ev} className="status-pill">
                            {ev}
                          </span>
                        ))}
                      </div>
                      {panel.description && (
                        <p className="mt-1 text-[11.5px] text-[var(--ink-secondary)]">
                          {panel.description}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {preview.runtime && (
                <div className="grid gap-2">
                  <span className="text-[12px] font-medium text-[var(--ink-primary)]">
                    可执行运行时（同进程 Node ESM）
                  </span>
                  <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[12px]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Cpu size={13} />
                      <code className="font-mono text-[11.5px]">{preview.runtime.entry}</code>
                      {preview.runtime.capabilities.map((cap) => (
                        <span key={cap} className="status-pill">
                          {cap}
                        </span>
                      ))}
                      <span className="status-pill">
                        {preview.runtime.configSchema.length} 个配置项
                      </span>
                    </div>
                    <p className="mt-1 text-[11.5px] text-[var(--ink-secondary)]">
                      预览不执行入口代码；安装后请点「配置与运行」确认信任并启动。
                    </p>
                  </div>
                </div>
              )}

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    setPreview(null);
                    setInstallOpen(false);
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={installing || Boolean(preview.installed?.sameDigest)}
                  onClick={() => void handleConfirmInstall()}
                >
                  {installing
                    ? '写入中...'
                    : preview.installed
                      ? '确认更新'
                      : '确认安装'}
                </button>
              </div>
            </section>
          )}
        </div>
      ) : loading ? (
        <p className="muted text-[12.5px]">正在加载插件...</p>
      ) : plugins.length === 0 ? (
        <div className="settings-card items-center py-6 text-center text-[12.5px] text-[var(--ink-muted)]">
          尚未安装任何插件。点击右上角「从本地目录安装」预览并导入插件。
        </div>
      ) : (
        <div className="grid gap-2.5">
          {plugins.map((plugin) => {
            const busy = busyId === plugin.id;
            const hasConflicts = plugin.conflicts.length > 0;
            const hasDeclarative = pluginHasDeclarativeContributions(plugin);
            const grantedCount = plugin.workspaceGrants?.grantedTools.length ?? 0;
            const mcpAuthCount = plugin.workspaceGrants?.authorizedMcpIds.length ?? 0;
            const eventAuthCount = plugin.workspaceGrants?.grantedEvents?.length ?? 0;
            const rtBadge = plugin.runtime
              ? runtimeStatusBadge(
                  plugin.runtimeState?.status ?? 'stopped',
                  Boolean(plugin.runtimeState?.needsReauthorization),
                )
              : undefined;
            return (
              <section key={plugin.id} className="settings-card">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <strong className="text-[13.5px] text-[var(--ink-primary)]">
                        {plugin.name}
                      </strong>
                      <span className="status-pill">v{plugin.version}</span>
                      <span className="status-pill">{plugin.id}</span>
                      {rtBadge && (
                        <span className={`status-pill ${rtBadge.className}`}>
                          <Cpu size={10} />
                          <span>{rtBadge.label}</span>
                        </span>
                      )}
                      {hasDeclarative && (
                        plugin.activatedInWorkspace ? (
                          hasConflicts ? (
                            <span className="status-pill text-[var(--danger)]">存在冲突已暂停</span>
                          ) : (
                            <span className="status-pill">当前工作区已启用</span>
                          )
                        ) : plugin.needsReauthorization ? (
                          <span className="status-pill">已更新，需重新授权</span>
                        ) : (
                          <span className="status-pill">工作区未启用</span>
                        )
                      )}
                      {plugin.activatedInWorkspace && pluginNeedsGrantDialog(plugin) && (
                        <span className="status-pill">
                          已授权 {grantedCount} 工具 · {mcpAuthCount} MCP · {eventAuthCount} 事件
                        </span>
                      )}
                    </div>
                    {plugin.description && (
                      <p className="mt-1 text-[12px] text-[var(--ink-secondary)]">
                        {plugin.description}
                      </p>
                    )}
                    {plugin.runtimeState?.wsBasePath && (
                      <div className="mt-1 flex flex-wrap gap-1.5 font-mono text-[10.5px] text-[var(--ink-muted)]">
                        <span className="status-pill">WS: {plugin.runtimeState.wsBasePath}</span>
                        {plugin.runtimeState.meta.connected === true && (
                          <span className="status-pill text-emerald-600 dark:text-emerald-400">
                            已连接
                            {plugin.runtimeState.meta.selfId ? ` · QQ ${String(plugin.runtimeState.meta.selfId)}` : ''}
                          </span>
                        )}
                      </div>
                    )}
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {plugin.skills.map((skill) => (
                        <code
                          key={skill.id}
                          className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--accent-ink)]"
                          title={skill.description || skill.name}
                        >
                          /{skill.slug}
                        </code>
                      ))}
                      {plugin.agents.map((agent) => (
                        <code
                          key={agent.id}
                          className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--ink-primary)]"
                          title={agent.description || agent.name}
                        >
                          @{agent.slug}
                        </code>
                      ))}
                      {plugin.mcp.map((mcp) => (
                        <span key={mcp.id} className="status-pill">
                          <Plug size={10} />
                          <span>{mcp.name}</span>
                        </span>
                      ))}
                      {plugin.panels.map((panel) => (
                        <span key={panel.id} className="status-pill" title={panel.description || panel.title}>
                          <BarChart3 size={10} />
                          <span>{panel.title}</span>
                        </span>
                      ))}
                    </div>
                    <p className="mt-1.5 font-mono text-[10.5px] text-[var(--ink-muted)]">
                      摘要 {plugin.digest.slice(0, 12)}… · 源目录：{plugin.sourceDir}
                    </p>
                    <ConflictBanner conflicts={plugin.conflicts} />
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {plugin.runtime && onOpenConsole && (
                      <button
                        type="button"
                        className="btn-secondary px-2 py-1 text-[11.5px]"
                        disabled={busy}
                        onClick={() => onOpenConsole(plugin.id)}
                      >
                        打开控制台
                      </button>
                    )}
                    {plugin.runtime && (
                      <button
                        type="button"
                        className="btn-secondary px-2 py-1 text-[11.5px]"
                        disabled={busy}
                        onClick={() => openRuntimeConfig(plugin)}
                      >
                        配置与运行
                      </button>
                    )}
                    {plugin.activatedInWorkspace && pluginNeedsGrantDialog(plugin) && workspacePath && (
                      <button
                        type="button"
                        className="btn-secondary px-2 py-1 text-[11.5px]"
                        disabled={busy}
                        onClick={() => openAuthorization(plugin)}
                      >
                        权限
                      </button>
                    )}
                    {hasDeclarative && (
                      <button
                        type="button"
                        className="btn-secondary px-2 py-1 text-[11.5px]"
                        disabled={busy || !workspacePath}
                        title={!workspacePath ? '请先绑定工作区' : undefined}
                        onClick={() => void handleToggle(plugin, !plugin.activatedInWorkspace)}
                      >
                        {plugin.activatedInWorkspace
                          ? '停用'
                          : plugin.needsReauthorization
                            ? '重新授权'
                            : '启用'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-btn"
                      title="检查更新"
                      aria-label={`检查插件 ${plugin.name} 更新`}
                      disabled={busy}
                      onClick={() => void handleCheckUpdate(plugin)}
                    >
                      <RefreshCw size={13} />
                    </button>
                    {confirmUninstallId === plugin.id ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          className="btn-secondary px-2 py-1 text-[11px] text-[var(--danger)]"
                          disabled={busy}
                          onClick={() => void handleUninstall(plugin)}
                        >
                          确认卸载
                        </button>
                        <button
                          type="button"
                          className="btn-secondary px-2 py-1 text-[11px]"
                          onClick={() => setConfirmUninstallId(undefined)}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="icon-btn text-[var(--danger)]"
                        title="卸载插件"
                        aria-label={`卸载插件 ${plugin.name}`}
                        disabled={busy}
                        onClick={() => setConfirmUninstallId(plugin.id)}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
