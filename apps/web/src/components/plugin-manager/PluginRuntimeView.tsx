import type { Dispatch, SetStateAction } from 'react';
import type {
  InstalledPlugin,
  Persona,
  PluginIngressStatus,
  PluginRuntimeLogEntry,
} from '@l2y/shared';
import { Check, Copy, Cpu, RefreshCw } from 'lucide-react';
import {
  formatConfigValueForInput,
  formatExternalUrl,
  runtimeStatusBadge,
} from './helpers.js';

export function PluginRuntimeView({
  runtimePlugin,
  ingress,
  personas,
  runtimeDraft,
  setRuntimeDraft,
  runtimeClearSecrets,
  setRuntimeClearSecrets,
  runtimeLogs,
  runtimeBusy,
  copiedUrl,
  onOpenConsole,
  onRestartRuntime,
  onSaveRuntime,
  onRefreshLogs,
  onCopyUrl,
}: {
  runtimePlugin: InstalledPlugin;
  ingress: PluginIngressStatus | null;
  personas: Persona[];
  runtimeDraft: Record<string, unknown>;
  setRuntimeDraft: Dispatch<SetStateAction<Record<string, unknown>>>;
  runtimeClearSecrets: Record<string, boolean>;
  setRuntimeClearSecrets: Dispatch<SetStateAction<Record<string, boolean>>>;
  runtimeLogs: PluginRuntimeLogEntry[];
  runtimeBusy: boolean;
  copiedUrl: string | null;
  onOpenConsole?: (pluginId: string) => void;
  onRestartRuntime: () => void;
  onSaveRuntime: (targetEnabled?: boolean) => void;
  onRefreshLogs: (pluginId: string) => void;
  onCopyUrl: (url: string) => void;
}) {
  if (!runtimePlugin.runtime) return null;

  return (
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
                          onClick={() => onCopyUrl(wsUrl)}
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
                  onClick={onRestartRuntime}
                >
                  重启
                </button>
                <button
                  type="button"
                  className="btn-secondary px-2.5 py-1 text-[11.5px] text-[var(--danger)]"
                  disabled={runtimeBusy}
                  onClick={() => onSaveRuntime(false)}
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
            onSaveRuntime(true);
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
              onClick={() => onSaveRuntime(false)}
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
            onClick={() => onRefreshLogs(runtimePlugin.id)}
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
  );
}
