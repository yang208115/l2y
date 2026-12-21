import type {
  InstalledPlugin,
  PluginConfigField,
  PluginConflict,
  PluginEventTopic,
  PluginRuntimeStatus,
} from '@l2y/shared';
import { AlertTriangle } from 'lucide-react';

export function formatExternalUrl(
  protocol: 'ws' | 'http',
  host: string,
  port: number,
  basePath: string,
): string {
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${protocol}://${formattedHost}:${port}${basePath}`;
}

export function ConflictBanner({ conflicts }: { conflicts: readonly PluginConflict[] }) {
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

export function pluginNeedsGrantDialog(plugin: InstalledPlugin): boolean {
  const hasTools = plugin.agents.some((a) => a.allowedTools.length > 0);
  const hasPanelEvents = plugin.panels.some((p) => p.events.length > 0);
  return hasTools || plugin.mcp.length > 0 || hasPanelEvents;
}

export function collectDeclaredEvents(plugin: InstalledPlugin): PluginEventTopic[] {
  const set = new Set<PluginEventTopic>();
  for (const panel of plugin.panels) {
    for (const topic of panel.events) {
      set.add(topic);
    }
  }
  return Array.from(set).sort();
}

export const EVENT_TOPIC_LABELS: Record<PluginEventTopic, { title: string; detail: string }> = {
  task_lifecycle: {
    title: '任务状态与耗时摘要 (task_lifecycle)',
    detail: '仅含任务状态、轮次、总耗时/模型耗时/工具耗时/TTFT 与步数，不含消息正文、提示词或错误信息。',
  },
  task_usage: {
    title: 'Token 用量与速度摘要 (task_usage)',
    detail: '仅含输入/输出/缓存 Token 统计、速度与模型名，不含消息正文或工具参数。',
  },
};

export function runtimeStatusBadge(status: PluginRuntimeStatus, needsReauth: boolean): {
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

export function pluginHasDeclarativeContributions(plugin: InstalledPlugin): boolean {
  return (
    plugin.skills.length > 0
    || plugin.agents.length > 0
    || plugin.mcp.length > 0
    || plugin.panels.length > 0
  );
}

export function formatConfigValueForInput(field: PluginConfigField, value: unknown): string {
  if (field.type === 'string_list') {
    if (Array.isArray(value)) return value.join(', ');
    if (typeof value === 'string') return value;
    return '';
  }
  if (value === undefined || value === null) return '';
  return String(value);
}

export function collectDeclaredTools(plugin: InstalledPlugin): string[] {
  const set = new Set<string>();
  for (const agent of plugin.agents) {
    for (const toolName of agent.allowedTools) {
      set.add(toolName);
    }
  }
  return Array.from(set).sort();
}

export function buildInitialRuntimeDraft(plugin: InstalledPlugin): Record<string, unknown> {
  const initial: Record<string, unknown> = {};
  if (!plugin.runtime) return initial;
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
  return initial;
}

export function buildRuntimeConfigPatch(
  schema: readonly PluginConfigField[],
  draft: Record<string, unknown>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const field of schema) {
    const val = draft[field.key];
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
  return patch;
}

