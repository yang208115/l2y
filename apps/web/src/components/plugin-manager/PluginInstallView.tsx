import type { Dispatch, SetStateAction } from 'react';
import type { PluginPreview } from '@l2y/shared';
import {
  BarChart3,
  Bot,
  ChevronDown,
  ChevronRight,
  Cpu,
  FolderOpen,
  Plug,
  ShieldCheck,
} from 'lucide-react';
import { formatBytes } from '../../format.js';
import { ConflictBanner } from './helpers.js';

export function PluginInstallView({
  sourceDir,
  setSourceDir,
  preview,
  previewing,
  installing,
  expandedItems,
  setExpandedItems,
  onRunPreview,
  onPickFolder,
  onConfirmInstall,
  onCancel,
}: {
  sourceDir: string;
  setSourceDir: (next: string) => void;
  preview: PluginPreview | null;
  previewing: boolean;
  installing: boolean;
  expandedItems: Record<string, boolean>;
  setExpandedItems: Dispatch<SetStateAction<Record<string, boolean>>>;
  onRunPreview: (targetDir: string) => void;
  onPickFolder: () => void;
  onConfirmInstall: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="grid gap-3">
      <form
        className="settings-card grid gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          onRunPreview(sourceDir);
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
              onClick={onPickFolder}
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
              onClick={onCancel}
            >
              取消
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={installing || Boolean(preview.installed?.sameDigest)}
              onClick={onConfirmInstall}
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
  );
}
