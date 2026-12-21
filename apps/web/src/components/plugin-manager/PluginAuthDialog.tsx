import type { Dispatch, FormEvent, SetStateAction } from 'react';
import type { InstalledPlugin, McpServer } from '@l2y/shared';
import {
  EVENT_TOPIC_LABELS,
  collectDeclaredEvents,
  collectDeclaredTools,
} from './helpers.js';

export function PluginAuthDialog({
  authPlugin,
  hostMcpServers,
  grantTools,
  setGrantTools,
  grantEvents,
  setGrantEvents,
  authMcp,
  setAuthMcp,
  hostBindings,
  setHostBindings,
  envBindings,
  setEnvBindings,
  headerBindings,
  setHeaderBindings,
  activating,
  onCancel,
  onSubmit,
}: {
  authPlugin: InstalledPlugin;
  hostMcpServers: McpServer[];
  grantTools: Record<string, boolean>;
  setGrantTools: Dispatch<SetStateAction<Record<string, boolean>>>;
  grantEvents: Record<string, boolean>;
  setGrantEvents: Dispatch<SetStateAction<Record<string, boolean>>>;
  authMcp: Record<string, boolean>;
  setAuthMcp: Dispatch<SetStateAction<Record<string, boolean>>>;
  hostBindings: Record<string, string>;
  setHostBindings: Dispatch<SetStateAction<Record<string, string>>>;
  envBindings: Record<string, Record<string, string>>;
  setEnvBindings: Dispatch<SetStateAction<Record<string, Record<string, string>>>>;
  headerBindings: Record<string, Record<string, string>>;
  setHeaderBindings: Dispatch<SetStateAction<Record<string, Record<string, string>>>>;
  activating: boolean;
  onCancel: () => void;
  onSubmit: (e: FormEvent) => void;
}) {
  return (
    <form className="settings-card grid gap-4" onSubmit={onSubmit}>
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
          onClick={onCancel}
        >
          取消
        </button>
        <button type="submit" className="btn-primary" disabled={activating}>
          {activating ? '启用中...' : '确认授权并启用'}
        </button>
      </div>
    </form>
  );
}
