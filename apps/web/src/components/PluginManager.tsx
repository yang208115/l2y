import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type {
  InstalledPlugin,
  McpServer,
  Persona,
  PluginActivationGrantsInput,
  PluginEventTopic,
  PluginIngressStatus,
  PluginPreview,
  PluginRuntimeLogEntry,
} from '@l2y/shared';
import { FolderOpen, Package } from 'lucide-react';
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
import { folderName } from '../format.js';
import type { SettingsSubView } from './settings/types.js';
import {
  buildInitialRuntimeDraft,
  buildRuntimeConfigPatch,
  collectDeclaredEvents,
  collectDeclaredTools,
  pluginNeedsGrantDialog,
} from './plugin-manager/helpers.js';
import { PluginAuthDialog } from './plugin-manager/PluginAuthDialog.js';
import { PluginIngressCard } from './plugin-manager/PluginIngressCard.js';
import { PluginInstallView } from './plugin-manager/PluginInstallView.js';
import { PluginListItem } from './plugin-manager/PluginListItem.js';
import { PluginRuntimeView } from './plugin-manager/PluginRuntimeView.js';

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
    setRuntimeDraft(buildInitialRuntimeDraft(plugin));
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
      const patch = buildRuntimeConfigPatch(runtimePlugin.runtime.configSchema, runtimeDraft);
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
            <PluginIngressCard
              ingress={ingress}
              ingressOpen={ingressOpen}
              onToggleOpen={() => setIngressOpen((prev) => !prev)}
              ingressHost={ingressHost}
              onChangeHost={setIngressHost}
              ingressPort={ingressPort}
              onChangePort={setIngressPort}
              ingressBusy={ingressBusy}
              onSaveIngress={(targetEnabled) => void handleSaveIngress(targetEnabled)}
            />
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
        <PluginRuntimeView
          runtimePlugin={runtimePlugin}
          ingress={ingress}
          personas={personas}
          runtimeDraft={runtimeDraft}
          setRuntimeDraft={setRuntimeDraft}
          runtimeClearSecrets={runtimeClearSecrets}
          setRuntimeClearSecrets={setRuntimeClearSecrets}
          runtimeLogs={runtimeLogs}
          runtimeBusy={runtimeBusy}
          copiedUrl={copiedUrl}
          onOpenConsole={onOpenConsole}
          onRestartRuntime={() => void handleRestartRuntime()}
          onSaveRuntime={(targetEnabled) => void saveRuntime(targetEnabled)}
          onRefreshLogs={(pluginId) => void refreshRuntimeLogs(pluginId)}
          onCopyUrl={(url) => void handleCopyUrl(url)}
        />
      ) : authPlugin ? (
        <PluginAuthDialog
          authPlugin={authPlugin}
          hostMcpServers={hostMcpServers}
          grantTools={grantTools}
          setGrantTools={setGrantTools}
          grantEvents={grantEvents}
          setGrantEvents={setGrantEvents}
          authMcp={authMcp}
          setAuthMcp={setAuthMcp}
          hostBindings={hostBindings}
          setHostBindings={setHostBindings}
          envBindings={envBindings}
          setEnvBindings={setEnvBindings}
          headerBindings={headerBindings}
          setHeaderBindings={setHeaderBindings}
          activating={activating}
          onCancel={() => setAuthPlugin(null)}
          onSubmit={(e) => void handleConfirmAuthorization(e)}
        />
      ) : installOpen ? (
        <PluginInstallView
          sourceDir={sourceDir}
          setSourceDir={setSourceDir}
          preview={preview}
          previewing={previewing}
          installing={installing}
          expandedItems={expandedItems}
          setExpandedItems={setExpandedItems}
          onRunPreview={(dir) => void runPreview(dir)}
          onPickFolder={() => void handlePickFolder()}
          onConfirmInstall={() => void handleConfirmInstall()}
          onCancel={() => {
            setPreview(null);
            setInstallOpen(false);
          }}
        />
      ) : loading ? (
        <p className="muted text-[12.5px]">正在加载插件...</p>
      ) : plugins.length === 0 ? (
        <div className="settings-card items-center py-6 text-center text-[12.5px] text-[var(--ink-muted)]">
          尚未安装任何插件。点击右上角「从本地目录安装」预览并导入插件。
        </div>
      ) : (
        <div className="grid gap-2.5">
          {plugins.map((plugin) => (
            <PluginListItem
              key={plugin.id}
              plugin={plugin}
              busy={busyId === plugin.id}
              workspacePath={workspacePath}
              confirmUninstall={confirmUninstallId === plugin.id}
              onOpenConsole={onOpenConsole}
              onOpenRuntimeConfig={openRuntimeConfig}
              onOpenAuthorization={openAuthorization}
              onToggle={(p, enabled) => void handleToggle(p, enabled)}
              onCheckUpdate={(p) => void handleCheckUpdate(p)}
              onConfirmUninstall={(p) => void handleUninstall(p)}
              onCancelUninstall={() => setConfirmUninstallId(undefined)}
              onRequestUninstall={setConfirmUninstallId}
            />
          ))}
        </div>
      )}
    </div>
  );
}
