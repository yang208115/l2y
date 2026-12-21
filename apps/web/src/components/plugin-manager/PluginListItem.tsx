import type { InstalledPlugin } from '@l2y/shared';
import { BarChart3, Cpu, Plug, RefreshCw, Trash2 } from 'lucide-react';
import {
  ConflictBanner,
  pluginHasDeclarativeContributions,
  pluginNeedsGrantDialog,
  runtimeStatusBadge,
} from './helpers.js';

export function PluginListItem({
  plugin,
  busy,
  workspacePath,
  confirmUninstall,
  onOpenConsole,
  onOpenRuntimeConfig,
  onOpenAuthorization,
  onToggle,
  onCheckUpdate,
  onConfirmUninstall,
  onCancelUninstall,
  onRequestUninstall,
}: {
  plugin: InstalledPlugin;
  busy: boolean;
  workspacePath?: string;
  confirmUninstall: boolean;
  onOpenConsole?: (pluginId: string) => void;
  onOpenRuntimeConfig: (plugin: InstalledPlugin) => void;
  onOpenAuthorization: (plugin: InstalledPlugin) => void;
  onToggle: (plugin: InstalledPlugin, enabled: boolean) => void;
  onCheckUpdate: (plugin: InstalledPlugin) => void;
  onConfirmUninstall: (plugin: InstalledPlugin) => void;
  onCancelUninstall: () => void;
  onRequestUninstall: (pluginId: string) => void;
}) {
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
    <section className="settings-card">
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
              onClick={() => onOpenRuntimeConfig(plugin)}
            >
              配置与运行
            </button>
          )}
          {plugin.activatedInWorkspace && pluginNeedsGrantDialog(plugin) && workspacePath && (
            <button
              type="button"
              className="btn-secondary px-2 py-1 text-[11.5px]"
              disabled={busy}
              onClick={() => onOpenAuthorization(plugin)}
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
              onClick={() => onToggle(plugin, !plugin.activatedInWorkspace)}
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
            onClick={() => onCheckUpdate(plugin)}
          >
            <RefreshCw size={13} />
          </button>
          {confirmUninstall ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                className="btn-secondary px-2 py-1 text-[11px] text-[var(--danger)]"
                disabled={busy}
                onClick={() => onConfirmUninstall(plugin)}
              >
                确认卸载
              </button>
              <button
                type="button"
                className="btn-secondary px-2 py-1 text-[11px]"
                onClick={onCancelUninstall}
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
              onClick={() => onRequestUninstall(plugin.id)}
            >
              <Trash2 size={13} />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
