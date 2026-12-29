import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { copyTextToClipboard } from '../lib/clipboard.js';
import type {
  InstalledPlugin,
  Persona,
  PluginIngressStatus,
  PluginPreview,
  PluginRuntimeLogEntry,
  PluginSessionMessage,
  PluginSessionSummary,
} from '@l2y/shared';
import {
  ArrowLeft,
  Check,
  Copy,
  Cpu,
  Globe,
  PanelLeftOpen,
  Play,
  RefreshCw,
  RotateCw,
  Settings,
  Square,
  Trash2,
} from 'lucide-react';
import {
  checkPluginRuntimeResult,
  clearAllPluginSessions,
  clearPluginSession,
  getPluginIngress,
  getPluginRuntimeLogs,
  getPluginSessionMessages,
  installPlugin,
  listPluginSessions,
  listPlugins,
  previewPlugin,
  restartPluginRuntime,
  updatePluginIngress,
  updatePluginRuntime,
} from '../api/client.js';
import { resolveWorkspaceScopedPlugins } from '../app/state/stores.js';
import {
  executeCheckPluginUpdate,
  executeConfirmPluginUpdate,
  isSamePluginActionContext,
  resolveVisiblePendingUpdate,
  type PluginActionContext,
  type ScopedPendingUpdate,
} from './plugin-console-guards.js';
import { cn } from '@/lib/utils';
import { PluginUiFrame } from './PluginUiFrame.js';

interface PluginConsoleViewProps {
  workspacePath: string;
  personas: Persona[];
  dark: boolean;
  collapsed: boolean;
  selectedPluginId?: string;
  sourceRoomWaiting?: boolean;
  sourceRoomInvalid?: boolean;
  sourceRoomError?: string;
  onClearSourceRoom?: () => void;
  onRetrySourceRoom?: () => void;
  onSelectPlugin: (pluginId: string, options?: { replace?: boolean }) => void;
  onExpandSidebar: () => void;
  onBackToChat: () => void;
  onOpenPluginSettings: () => void;
  onExtensionsChanged: () => void;
}

function formatExternalUrl(
  protocol: 'ws' | 'http',
  host: string,
  port: number,
  basePath: string,
): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${protocol}://${formattedHost}:${port}${basePath}`;
}

function statusDotClass(plugin: InstalledPlugin): string {
  const status = plugin.runtimeState?.status ?? 'stopped';
  if (plugin.runtimeState?.needsReauthorization) return 'bg-warn';
  if (status === 'error') return 'bg-danger';
  if (status === 'running') {
    if (plugin.runtimeState?.meta.connected === false) return 'bg-warn';
    return 'bg-good';
  }
  return 'bg-ink-muted';
}

function GenericPluginConsole({
  plugin,
  ingress,
  onPluginChanged,
}: {
  plugin: InstalledPlugin;
  ingress: PluginIngressStatus | null;
  onPluginChanged: (next: InstalledPlugin) => void;
}) {
  const [sessions, setSessions] = useState<PluginSessionSummary[]>([]);
  const [selectedSession, setSelectedSession] = useState('');
  const [messages, setMessages] = useState<PluginSessionMessage[]>([]);
  const [logs, setLogs] = useState<PluginRuntimeLogEntry[]>([]);
  const [logLevel, setLogLevel] = useState<'all' | 'info' | 'warn' | 'error'>('all');
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try {
      const [sessList, logRes] = await Promise.all([
        listPluginSessions(plugin.id).catch(() => [] as PluginSessionSummary[]),
        getPluginRuntimeLogs(plugin.id).catch(() => null),
      ]);
      setSessions(sessList);
      if (logRes) {
        setLogs(logRes.logs);
        onPluginChanged({ ...plugin, runtimeState: logRes.state });
      }
      if (selectedSession && sessList.some((s) => s.sessionKey === selectedSession)) {
        const msgs = await getPluginSessionMessages(plugin.id, selectedSession).catch(() => []);
        setMessages(msgs);
      } else if (selectedSession) {
        setSelectedSession('');
        setMessages([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '刷新插件状态失败');
    }
  }, [plugin, selectedSession, onPluginChanged]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  async function handleCopy(url: string) {
    if (await copyTextToClipboard(url)) {
      setCopiedUrl(url);
      window.setTimeout(() => setCopiedUrl((prev) => (prev === url ? null : prev)), 1500);
    } else {
      setError('复制失败，请手动复制。');
    }
  }

  async function handleClearOne(key: string) {
    setBusy(true);
    try {
      await clearPluginSession(plugin.id, key);
      if (selectedSession === key) {
        setSelectedSession('');
        setMessages([]);
      }
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  async function handleClearAll() {
    setBusy(true);
    try {
      await clearAllPluginSessions(plugin.id);
      setSelectedSession('');
      setMessages([]);
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  const filteredLogs = logs.filter((item) => logLevel === 'all' || item.level === logLevel);

  return (
    <div className="mx-auto grid max-w-[1180px] gap-3">
      {error && (
        <div className="rounded-lg border border-danger/35 bg-danger/10 px-3 py-2 text-[12px] text-danger">
          {error}
        </div>
      )}

      <section className="settings-card grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Cpu size={14} />
            <strong className="text-[13px] text-ink-primary">通用运行总览</strong>
            <span className="status-pill">{plugin.runtimeState?.status ?? 'stopped'}</span>
          </div>
          <button
            type="button"
            className="btn-secondary px-2 py-1 text-[11.5px]"
            onClick={() => void refresh()}
          >
            <RefreshCw size={12} />
            <span>刷新</span>
          </button>
        </div>
        <p className="text-[12px] text-ink-muted">
          此插件未声明自定义 <code>runtime.ui</code> 界面，已自动挂载宿主通用控制台。
        </p>
        {ingress?.running && ingress.listeningPort && plugin.runtimeState?.wsBasePath && (
          <div className="flex flex-wrap gap-1.5">
            {ingress.reachableHosts.map((host) => {
              const url = formatExternalUrl('ws', host, ingress.listeningPort!, plugin.runtimeState!.wsBasePath!);
              return (
                <button
                  key={host}
                  type="button"
                  className="status-pill cursor-pointer font-mono text-[11px]"
                  onClick={() => void handleCopy(url)}
                >
                  <span>{url}</span>
                  {copiedUrl === url ? <Check size={11} /> : <Copy size={11} />}
                </button>
              );
            })}
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <section className="settings-card grid gap-2">
          <div className="flex items-center justify-between gap-2">
            <strong className="text-[12.5px] text-ink-primary">
              脱房会话 ({sessions.length})
            </strong>
            <button
              type="button"
              className="btn-secondary px-2 py-1 text-[11px] text-danger"
              disabled={busy || sessions.length === 0}
              onClick={() => void handleClearAll()}
            >
              清空全部
            </button>
          </div>
          {sessions.length === 0 ? (
            <p className="text-[12px] text-ink-muted">暂无活跃会话</p>
          ) : (
            <div className="grid gap-1.5">
              {sessions.map((s) => (
                <div
                  key={s.sessionKey}
                  className="flex items-center justify-between gap-2 rounded-lg border border-border bg-subtle px-2.5 py-2 text-[12px]"
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 justify-start truncate text-left"
                    onClick={() => {
                      setSelectedSession(s.sessionKey);
                      void getPluginSessionMessages(plugin.id, s.sessionKey).then(setMessages);
                    }}
                  >
                    <code className="truncate">{s.sessionKey}</code>
                    <span className="ml-2 text-[11px] text-ink-muted">({s.messageCount})</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn text-danger"
                    disabled={busy}
                    aria-label={`清空会话 ${s.sessionKey}`}
                    onClick={() => void handleClearOne(s.sessionKey)}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {selectedSession && messages.length > 0 && (
            <div className="max-h-60 overflow-auto rounded-lg border border-border bg-canvas p-2 text-[11.5px]">
              {messages.map((m, idx) => (
                <div key={idx} className="border-b border-border py-1.5 last:border-b-0">
                  <strong className="text-ink-muted">{m.role}</strong>
                  <div className="whitespace-pre-wrap break-words text-ink-primary">{m.text}</div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="settings-card grid gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-[12.5px] text-ink-primary">运行日志</strong>
            <div className="flex gap-1">
              {(['all', 'info', 'warn', 'error'] as const).map((lvl) => (
                <button
                  key={lvl}
                  type="button"
                  className={cn(
                    'status-pill cursor-pointer',
                    logLevel === lvl && 'border border-brand bg-brand-soft text-brand-ink',
                  )}
                  onClick={() => setLogLevel(lvl)}
                >
                  {lvl}
                </button>
              ))}
            </div>
          </div>
          {filteredLogs.length === 0 ? (
            <p className="text-[12px] text-ink-muted">暂无日志</p>
          ) : (
            <div className="max-h-80 overflow-auto rounded-lg bg-subtle p-2 font-mono text-[11px]">
              {filteredLogs.slice().reverse().map((entry) => (
                <div
                  key={entry.id}
                  className={cn(
                    'py-0.5',
                    entry.level === 'error'
                      ? 'text-danger'
                      : entry.level === 'warn'
                        ? 'text-warn'
                        : 'text-ink-secondary',
                  )}
                >
                  [{new Date(entry.timestamp).toLocaleTimeString()}] [{entry.level}] {entry.message}
                  {entry.detail ? ` — ${entry.detail}` : ''}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

/**
 * Full-stage universal Plugin Console Center: hosts a shared control bar (plugin switcher,
 * ingress popover, start/stop/restart/update actions) above either the plugin's sandboxed
 * WebUI (`runtime.ui`) or the host's built-in generic runtime console.
 */
export function PluginConsoleView({
  workspacePath,
  personas,
  dark,
  collapsed,
  selectedPluginId,
  sourceRoomWaiting = false,
  sourceRoomInvalid = false,
  sourceRoomError,
  onClearSourceRoom,
  onRetrySourceRoom,
  onSelectPlugin,
  onExpandSidebar,
  onBackToChat,
  onOpenPluginSettings,
  onExtensionsChanged,
}: PluginConsoleViewProps) {
  const [loadedPlugins, setLoadedPlugins] = useState<{
    workspacePath: string;
    items: InstalledPlugin[];
  }>({ workspacePath, items: [] });
  const [ingress, setIngress] = useState<PluginIngressStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<{ key: string; seq: number } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pendingUpdate, setPendingUpdate] = useState<ScopedPendingUpdate | null>(null);
  const [ingressPanelOpen, setIngressPanelOpen] = useState(false);
  const [ingressHost, setIngressHost] = useState('0.0.0.0');
  const [ingressPort, setIngressPort] = useState('4322');
  const loadSeqRef = useRef(0);
  const actionSeqRef = useRef(0);
  const prevWorkspaceRef = useRef(workspacePath);
  const onExtensionsChangedRef = useRef(onExtensionsChanged);
  onExtensionsChangedRef.current = onExtensionsChanged;
  const contextRef = useRef<PluginActionContext>({
    workspacePath,
    pluginId: selectedPluginId ?? '',
  });
  contextRef.current = {
    workspacePath,
    pluginId: selectedPluginId ?? '',
  };
  const currentActionKey = `${workspacePath}\0${selectedPluginId ?? ''}`;
  const busy = Boolean(busyAction && busyAction.key === currentActionKey);
  const plugins = resolveWorkspaceScopedPlugins(loadedPlugins, workspacePath);

  useEffect(() => {
    const workspaceChanged = prevWorkspaceRef.current !== workspacePath;
    prevWorkspaceRef.current = workspacePath;
    actionSeqRef.current += 1;
    setPendingUpdate(null);
    setNotice('');
    if (!workspaceChanged) {
      setError('');
    }
  }, [workspacePath, selectedPluginId]);

  const loadAll = useCallback(async () => {
    if (sourceRoomWaiting) {
      setLoading(true);
      return;
    }
    const targetWorkspacePath = workspacePath;
    const reqSeq = ++loadSeqRef.current;
    setLoading(true);
    setError('');
    try {
      const [pluginRes, ingressRes] = await Promise.all([
        listPlugins(targetWorkspacePath || undefined),
        getPluginIngress().catch(() => null),
      ]);
      if (reqSeq !== loadSeqRef.current) return;
      const runtimeOnly = pluginRes.plugins.filter((p) => Boolean(p.runtime));
      setLoadedPlugins({ workspacePath: targetWorkspacePath, items: runtimeOnly });
      setIngress(ingressRes);
      if (ingressRes) {
        setIngressHost(ingressRes.host);
        setIngressPort(String(ingressRes.port));
      }
    } catch (err) {
      if (reqSeq !== loadSeqRef.current) return;
      setLoadedPlugins({ workspacePath: targetWorkspacePath, items: [] });
      setError(err instanceof Error ? err.message : '加载插件控制台失败');
    } finally {
      if (reqSeq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [workspacePath, sourceRoomWaiting]);

  useEffect(() => {
    void loadAll();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [loadAll]);

  useEffect(() => {
    if (!sourceRoomWaiting && !loading && !error && !selectedPluginId && plugins.length > 0) {
      onSelectPlugin(plugins[0].id, { replace: true });
    }
  }, [sourceRoomWaiting, loading, error, selectedPluginId, plugins, onSelectPlugin]);

  const activePlugin = selectedPluginId
    ? plugins.find((p) => p.id === selectedPluginId)
    : undefined;
  const visiblePendingUpdate = resolveVisiblePendingUpdate(
    pendingUpdate,
    activePlugin ? { workspacePath, pluginId: activePlugin.id } : undefined,
  );
  const pluginNotFound = Boolean(
    !loading && !sourceRoomWaiting && !error && selectedPluginId && !activePlugin,
  );

  const replacePlugin = useCallback(
    (updated: InstalledPlugin, targetWorkspacePath = workspacePath) => {
      setLoadedPlugins((prev) =>
        prev.workspacePath === targetWorkspacePath
          ? {
              workspacePath: prev.workspacePath,
              items: prev.items.map((item) => (item.id === updated.id ? updated : item)),
            }
          : prev,
      );
      onExtensionsChangedRef.current();
    },
    [workspacePath],
  );

  async function handleToggleRun(plugin: InstalledPlugin) {
    if (busy) return;
    const originCtx: PluginActionContext = { workspacePath, pluginId: plugin.id };
    const actionKey = `${originCtx.workspacePath}\0${originCtx.pluginId}`;
    const reqSeq = ++actionSeqRef.current;
    setBusyAction({ key: actionKey, seq: reqSeq });
    setError('');
    setNotice('');
    try {
      const targetEnabled = !plugin.runtimeState?.enabled;
      const updated = await updatePluginRuntime(plugin.id, { enabled: targetEnabled });
      replacePlugin(updated, originCtx.workspacePath);
      checkPluginRuntimeResult(updated);
      if (reqSeq === actionSeqRef.current && isSamePluginActionContext(originCtx, contextRef.current)) {
        setNotice(targetEnabled ? `已启动「${plugin.name}」。` : `已停用「${plugin.name}」。`);
      }
    } catch (err) {
      if (reqSeq === actionSeqRef.current && isSamePluginActionContext(originCtx, contextRef.current)) {
        setError(err instanceof Error ? err.message : '切换插件状态失败');
      }
    } finally {
      setBusyAction((curr) => (curr?.seq === reqSeq ? null : curr));
    }
  }

  async function handleRestart(plugin: InstalledPlugin) {
    if (busy) return;
    const originCtx: PluginActionContext = { workspacePath, pluginId: plugin.id };
    const actionKey = `${originCtx.workspacePath}\0${originCtx.pluginId}`;
    const reqSeq = ++actionSeqRef.current;
    setBusyAction({ key: actionKey, seq: reqSeq });
    setError('');
    setNotice('');
    try {
      const updated = await restartPluginRuntime(plugin.id);
      replacePlugin(updated, originCtx.workspacePath);
      checkPluginRuntimeResult(updated);
      if (reqSeq === actionSeqRef.current && isSamePluginActionContext(originCtx, contextRef.current)) {
        setNotice(`已重启「${plugin.name}」。`);
      }
    } catch (err) {
      if (reqSeq === actionSeqRef.current && isSamePluginActionContext(originCtx, contextRef.current)) {
        setError(err instanceof Error ? err.message : '重启插件失败');
      }
    } finally {
      setBusyAction((curr) => (curr?.seq === reqSeq ? null : curr));
    }
  }

  async function handleCheckUpdate(plugin: InstalledPlugin) {
    if (busy) return;
    const originCtx: PluginActionContext = { workspacePath, pluginId: plugin.id };
    const actionKey = `${originCtx.workspacePath}\0${originCtx.pluginId}`;
    const reqSeq = ++actionSeqRef.current;
    setBusyAction({ key: actionKey, seq: reqSeq });
    setError('');
    setNotice('');
    setPendingUpdate(null);
    try {
      const result = await executeCheckPluginUpdate({
        plugin,
        workspacePath: originCtx.workspacePath,
        seq: reqSeq,
        getCurrentContext: () => contextRef.current,
        getCurrentSeq: () => actionSeqRef.current,
        previewPluginFn: previewPlugin,
      });
      if (result.kind === 'up_to_date') {
        setNotice(result.message);
      } else if (result.kind === 'update_available') {
        setPendingUpdate(result.pending);
      }
    } catch (err) {
      if (reqSeq === actionSeqRef.current && isSamePluginActionContext(originCtx, contextRef.current)) {
        setError(err instanceof Error ? err.message : '检查插件更新失败');
      }
    } finally {
      setBusyAction((curr) => (curr?.seq === reqSeq ? null : curr));
    }
  }

  async function handleConfirmUpdate() {
    if (!visiblePendingUpdate || busy) return;
    const originCtx: PluginActionContext = {
      workspacePath: visiblePendingUpdate.workspacePath,
      pluginId: visiblePendingUpdate.pluginId,
    };
    const actionKey = `${originCtx.workspacePath}\0${originCtx.pluginId}`;
    const reqSeq = ++actionSeqRef.current;
    setBusyAction({ key: actionKey, seq: reqSeq });
    setError('');
    setNotice('');
    try {
      const result = await executeConfirmPluginUpdate({
        pending: visiblePendingUpdate,
        currentContext: activePlugin ? { workspacePath, pluginId: activePlugin.id } : undefined,
        seq: reqSeq,
        getCurrentContext: () => contextRef.current,
        getCurrentSeq: () => actionSeqRef.current,
        installPluginFn: installPlugin,
      });
      if (result.kind === 'aborted') return;
      if (result.isStillCurrent) {
        setPendingUpdate(null);
        setNotice(
          `已更新「${result.plugin.name}」到 v${result.plugin.version}，如运行状态停用请重新确认启动。`,
        );
      }
      if (result.sameWorkspace) {
        await loadAll();
      }
      onExtensionsChangedRef.current();
    } catch (err) {
      if (reqSeq === actionSeqRef.current && isSamePluginActionContext(originCtx, contextRef.current)) {
        setError(err instanceof Error ? err.message : '更新插件失败');
      }
    } finally {
      setBusyAction((curr) => (curr?.seq === reqSeq ? null : curr));
    }
  }

  async function handleSaveIngress(enabled: boolean, e?: FormEvent) {
    e?.preventDefault();
    if (busy) return;
    const originCtx = contextRef.current;
    const actionKey = `${originCtx.workspacePath}\0${originCtx.pluginId}`;
    const reqSeq = ++actionSeqRef.current;
    setBusyAction({ key: actionKey, seq: reqSeq });
    setError('');
    setNotice('');
    try {
      const parsedPort = Number.parseInt(ingressPort.trim(), 10);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        setError('外部入口端口必须是 1~65535 之间的整数。');
        return;
      }
      const next = await updatePluginIngress({
        enabled,
        host: ingressHost.trim() || '0.0.0.0',
        port: parsedPort,
      });
      setIngress(next);
      setIngressHost(next.host);
      setIngressPort(String(next.port));
      if (reqSeq === actionSeqRef.current && isSamePluginActionContext(originCtx, contextRef.current)) {
        setNotice(
          next.running
            ? `外部入口已监听 ${next.listeningAddress ?? next.host}:${next.listeningPort ?? next.port}。`
            : '外部入口已停用（仅本机回环可访问）。',
        );
      }
    } catch (err) {
      if (reqSeq === actionSeqRef.current && isSamePluginActionContext(originCtx, contextRef.current)) {
        setError(err instanceof Error ? err.message : '更新外部入口失败');
      }
    } finally {
      setBusyAction((curr) => (curr?.seq === reqSeq ? null : curr));
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-border bg-surface px-4 pt-[max(10px,env(safe-area-inset-top))] pb-2.5 max-[780px]:px-3">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          {collapsed && (
            <button
              type="button"
              className="icon-btn"
              title="展开侧边栏"
              aria-label="展开侧边栏"
              onClick={onExpandSidebar}
            >
              <PanelLeftOpen size={17} />
            </button>
          )}
          <strong className="shrink-0 text-[14px] text-ink-primary">插件控制台</strong>

          {plugins.length > 0 && (
            <div
              className="flex max-w-full items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              role="tablist"
              aria-label="运行时插件切换"
            >
              {plugins.map((plugin) => {
                const selected = plugin.id === activePlugin?.id;
                return (
                  <button
                    key={plugin.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={cn(
                      'inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-subtle px-2.5 py-1 text-[12px] font-semibold whitespace-nowrap text-ink-secondary',
                      selected &&
                        'border-[color-mix(in_srgb,var(--accent)_45%,transparent)] bg-brand-soft text-brand-ink',
                    )}
                    onClick={() => {
                      if (plugin.id === selectedPluginId) return;
                      setPendingUpdate(null);
                      setNotice('');
                      onSelectPlugin(plugin.id);
                    }}
                  >
                    <span className={cn('size-[7px] shrink-0 rounded-full', statusDotClass(plugin))} aria-hidden="true" />
                    <span>{plugin.name}</span>
                    <span className="text-[10.5px] opacity-70">v{plugin.version}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {ingress && (
            <button
              type="button"
              className={cn('btn-secondary px-2.5 py-1 text-[11.5px]', ingress.running && 'text-good')}
              onClick={() => setIngressPanelOpen((prev) => !prev)}
            >
              <Globe size={13} />
              <span>
                {ingress.running
                  ? `外部入口 :${ingress.listeningPort ?? ingress.port}`
                  : '外部入口未开'}
              </span>
            </button>
          )}

          {activePlugin && (
            <>
              <button
                type="button"
                className="btn-secondary px-2.5 py-1 text-[11.5px]"
                disabled={busy}
                onClick={() => void handleToggleRun(activePlugin)}
              >
                {activePlugin.runtimeState?.enabled ? <Square size={12} /> : <Play size={12} />}
                <span>{activePlugin.runtimeState?.enabled ? '停用' : '启动'}</span>
              </button>
              <button
                type="button"
                className="btn-secondary px-2.5 py-1 text-[11.5px]"
                disabled={busy || !activePlugin.runtimeState?.enabled}
                onClick={() => void handleRestart(activePlugin)}
              >
                <RotateCw size={12} />
                <span>重启</span>
              </button>
              <button
                type="button"
                className="btn-secondary px-2.5 py-1 text-[11.5px]"
                disabled={busy}
                onClick={() => void handleCheckUpdate(activePlugin)}
              >
                <RefreshCw size={12} />
                <span>检查更新</span>
              </button>
            </>
          )}

          <button
            type="button"
            className="btn-secondary px-2.5 py-1 text-[11.5px]"
            onClick={onOpenPluginSettings}
          >
            <Settings size={12} />
            <span>插件设置</span>
          </button>
          <button
            type="button"
            className="btn-secondary px-2.5 py-1 text-[11.5px]"
            onClick={onBackToChat}
          >
            <ArrowLeft size={12} />
            <span>返回对话</span>
          </button>
        </div>
      </header>

      {ingressPanelOpen && ingress && (
        <form
          className="flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-2 border-b border-border bg-subtle px-4 py-2 text-ink-primary"
          onSubmit={(e) => void handleSaveIngress(true, e)}
        >
          <span className="text-[12px] font-semibold text-ink-primary">
            插件外部入口（仅开放 <code>/ws/plugins/*</code> 与 <code>/api/plugins/*/ext/*</code>）
          </span>
          <input
            type="text"
            className="rounded-[7px] border border-border-strong bg-canvas px-2 py-1 font-mono text-[12px] text-ink-primary max-[780px]:text-[16px]"
            value={ingressHost}
            placeholder="0.0.0.0"
            aria-label="外部入口监听地址"
            onChange={(e) => setIngressHost(e.target.value)}
          />
          <input
            type="number"
            className="w-24 rounded-[7px] border border-border-strong bg-canvas px-2 py-1 font-mono text-[12px] text-ink-primary max-[780px]:text-[16px]"
            min={1}
            max={65535}
            value={ingressPort}
            aria-label="外部入口端口"
            onChange={(e) => setIngressPort(e.target.value)}
          />
          <button type="submit" className="btn-primary px-2.5 py-1 text-[11.5px]" disabled={busy}>
            {ingress.running ? '保存并应用' : '开启并监听'}
          </button>
          {(ingress.enabled || ingress.running) && (
            <button
              type="button"
              className="btn-secondary px-2.5 py-1 text-[11.5px] text-danger"
              disabled={busy}
              onClick={() => void handleSaveIngress(false)}
            >
              停用
            </button>
          )}
          {ingress.running && ingress.listeningPort && ingress.reachableHosts[0] && (
            <code className="text-[11px] text-ink-muted">
              {formatExternalUrl('ws', ingress.reachableHosts[0], ingress.listeningPort, `/ws/plugins/${activePlugin?.id || 'onebot-v11'}`)}
            </code>
          )}
        </form>
      )}

      {visiblePendingUpdate && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2.5 gap-y-2 border-b border-warn-border bg-warn-soft px-4 py-2 text-warn">
          <span className="text-[12px]">
            检测到新版本：<strong>{visiblePendingUpdate.preview.manifest.name}</strong> v{visiblePendingUpdate.preview.manifest.version}
            （摘要 {visiblePendingUpdate.preview.digest.slice(0, 10)}…），更新后需重新确认启动。
          </span>
          <div className="flex gap-1.5">
            <button
              type="button"
              className="btn-primary px-2.5 py-1 text-[11.5px]"
              disabled={busy}
              onClick={() => void handleConfirmUpdate()}
            >
              确认更新
            </button>
            <button
              type="button"
              className="btn-secondary px-2.5 py-1 text-[11.5px]"
              onClick={() => setPendingUpdate(null)}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {sourceRoomInvalid && (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-x-2.5 gap-y-2 border-b border-warn-border bg-warn-soft px-4 py-2 text-warn"
          role="status"
        >
          <span className="text-[12px]">
            来源会话已不存在，当前已切换为全局工作区上下文。
          </span>
          <div className="flex gap-1.5">
            {onClearSourceRoom && (
              <button
                type="button"
                className="btn-secondary px-2.5 py-1 text-[11.5px]"
                onClick={onClearSourceRoom}
              >
                清除来源标记
              </button>
            )}
            <button
              type="button"
              className="btn-secondary px-2.5 py-1 text-[11.5px]"
              onClick={onBackToChat}
            >
              返回对话
            </button>
          </div>
        </div>
      )}
      {sourceRoomError && (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-x-2.5 gap-y-2 border-b border-border bg-danger-soft px-4 py-2 text-danger"
          role="alert"
        >
          <span className="text-[12px]">
            无法恢复来源会话上下文：{sourceRoomError}
          </span>
          <div className="flex gap-1.5">
            {onRetrySourceRoom && (
              <button
                type="button"
                className="btn-secondary px-2.5 py-1 text-[11.5px]"
                onClick={onRetrySourceRoom}
              >
                重试
              </button>
            )}
            <button
              type="button"
              className="btn-secondary px-2.5 py-1 text-[11.5px]"
              onClick={onBackToChat}
            >
              返回对话
            </button>
          </div>
        </div>
      )}
      {error && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-2 border-b border-border bg-danger-soft px-4 py-2 text-danger" role="alert">
          <span className="text-[12px]">{error}</span>
        </div>
      )}
      {notice && !error && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-2 border-b border-border bg-brand-soft px-4 py-2 text-brand-ink">
          <span className="text-[12px]">{notice}</span>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden">
        {loading || sourceRoomWaiting ? (
          <p className="muted p-6 text-center text-[13px]">正在加载插件控制台…</p>
        ) : error && !activePlugin ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
            <Cpu size={28} className="text-danger" />
            <strong className="text-[14px] text-ink-primary">无法加载插件控制台</strong>
            <p className="max-w-md text-[12.5px] text-ink-muted">{error}</p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button type="button" className="btn-primary" onClick={() => void loadAll()}>
                <RefreshCw size={14} />
                <span>重试</span>
              </button>
              <button type="button" className="btn-secondary" onClick={onBackToChat}>
                返回对话
              </button>
            </div>
          </div>
        ) : pluginNotFound ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
            <Cpu size={28} className="text-ink-muted" />
            <strong className="text-[14px] text-ink-primary">插件不存在</strong>
            <p className="max-w-md text-[12.5px] text-ink-muted">
              未找到可运行的插件{' '}
              <code className="rounded bg-subtle px-1.5 py-0.5">{selectedPluginId}</code>
              ，可能未安装、未声明运行入口或已被卸载。
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {plugins[0] && (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => onSelectPlugin(plugins[0].id, { replace: true })}
                >
                  打开 {plugins[0].name}
                </button>
              )}
              <button type="button" className="btn-secondary" onClick={onOpenPluginSettings}>
                前往插件设置
              </button>
              <button type="button" className="btn-secondary" onClick={onBackToChat}>
                返回对话
              </button>
            </div>
          </div>
        ) : !activePlugin ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
            <Cpu size={28} className="text-ink-muted" />
            <strong className="text-[14px] text-ink-primary">还没有安装可运行的插件</strong>
            <p className="max-w-md text-[12.5px] text-ink-muted">
              安装带有 <code>runtime</code> 的扩展插件（例如 <code>examples/plugins/onebot-v11</code>）后，即可在此打开其专属控制面板。
            </p>
            <button type="button" className="btn-primary" onClick={onOpenPluginSettings}>
              前往设置安装插件
            </button>
          </div>
        ) : activePlugin.runtimeState?.uiEntryUrl ? (
          <PluginUiFrame
            key={activePlugin.id}
            plugin={activePlugin}
            ingress={ingress}
            personas={personas}
            dark={dark}
            onPluginChanged={replacePlugin}
            onIngressChanged={setIngress}
          />
        ) : (
          <div className="h-full overflow-auto p-4">
            <GenericPluginConsole
              key={activePlugin.id}
              plugin={activePlugin}
              ingress={ingress}
              onPluginChanged={replacePlugin}
            />
          </div>
        )}
      </div>
    </div>
  );
}
