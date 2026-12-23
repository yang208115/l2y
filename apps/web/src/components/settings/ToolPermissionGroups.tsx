import { useMemo } from 'react';
import type { ToolCategory, ToolMetadata } from '@l2y/shared';
import { Switch } from '@/components/ui/switch';

const CATEGORY_ORDER: ReadonlyArray<{ category: ToolCategory; title: string }> = [
  { category: 'workspace_read', title: '工作区读取 · 自动执行' },
  { category: 'workspace_write', title: '工作区写入与执行 · 需审批' },
  { category: 'web', title: '联网搜索与网页读取 · ChatGPT 订阅' },
  { category: 'media', title: '图片生成与编辑 · ChatGPT 订阅' },
  { category: 'memory', title: '跨会话记忆 · 独立对话可用' },
  { category: 'skills', title: '技能调用 · 自动执行' },
  { category: 'agents', title: '子智能体委派 · 临时 / 插件' },
  { category: 'interaction', title: '用户交互 · 独立对话可用' },
];

interface ToolPermissionGroupsProps {
  title?: string;
  allToolNames: string[];
  enabledTools: string[];
  toolDefinitions: ToolMetadata[];
  onChange: (nextTools: string[]) => void;
}

/**
 * Grouped tool-permission toggle list with per-group enabled counters and select/clear shortcuts.
 */
export function ToolPermissionGroups({
  title = '能力与本地工具',
  allToolNames,
  enabledTools,
  toolDefinitions,
  onChange,
}: ToolPermissionGroupsProps) {
  const toolMetaByName = useMemo(
    () => new Map(toolDefinitions.map((item) => [item.name, item])),
    [toolDefinitions],
  );

  const readOnlyToolNames = useMemo(
    () =>
      allToolNames.filter((name) => {
        const meta = toolMetaByName.get(name);
        return meta ? !meta.requiresApproval : !['edit_file', 'write_file', 'run_command'].includes(name);
      }),
    [allToolNames, toolMetaByName],
  );

  const enabledSet = useMemo(() => new Set(enabledTools), [enabledTools]);

  function toggleTool(toolName: string) {
    if (enabledSet.has(toolName)) {
      onChange(enabledTools.filter((item) => item !== toolName));
    } else {
      onChange([...enabledTools, toolName]);
    }
  }

  function selectGroup(items: string[]) {
    const merged = new Set(enabledTools);
    for (const item of items) merged.add(item);
    onChange(Array.from(merged));
  }

  function clearGroup(items: string[]) {
    const removeSet = new Set(items);
    onChange(enabledTools.filter((item) => !removeSet.has(item)));
  }

  const totalEnabled = allToolNames.filter((name) => enabledSet.has(name)).length;

  return (
    <fieldset className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <legend className="!mb-0">{title}</legend>
          <span className="status-pill tabular-nums">
            {totalEnabled}/{allToolNames.length}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
          <button
            type="button"
            className="btn-secondary px-2 py-0.5 text-[11.5px]"
            onClick={() => onChange([...allToolNames])}
          >
            全选
          </button>
          <button
            type="button"
            className="btn-secondary px-2 py-0.5 text-[11.5px]"
            onClick={() => onChange([...readOnlyToolNames])}
          >
            仅只读
          </button>
          <button
            type="button"
            className="btn-secondary px-2 py-0.5 text-[11.5px]"
            onClick={() => onChange([])}
          >
            清空
          </button>
        </div>
      </div>

      <div className="grid gap-3">
        {CATEGORY_ORDER.map(({ category, title: groupTitle }) => {
          const items = allToolNames.filter((name) => {
            const meta = toolMetaByName.get(name);
            return meta ? meta.category === category : category === 'workspace_read';
          });
          if (items.length === 0) return null;
          const groupEnabledCount = items.filter((name) => enabledSet.has(name)).length;

          return (
            <div key={category} className="overflow-hidden rounded-[10px] border border-border bg-canvas">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-subtle px-[11px] py-[7px]">
                <span className="text-[11.5px] font-semibold text-ink-secondary">{groupTitle}</span>
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-semibold text-ink-muted tabular-nums">
                    {groupEnabledCount}/{items.length}
                  </span>
                  <button
                    type="button"
                    className="h-[22px] rounded-[6px] px-[7px] text-[11px] font-[550] text-ink-secondary hover:enabled:bg-surface hover:enabled:text-ink-primary"
                    disabled={groupEnabledCount === items.length}
                    onClick={() => selectGroup(items)}
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    className="h-[22px] rounded-[6px] px-[7px] text-[11px] font-[550] text-ink-secondary hover:enabled:bg-surface hover:enabled:text-ink-primary"
                    disabled={groupEnabledCount === 0}
                    onClick={() => clearGroup(items)}
                  >
                    清空
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 max-sm:grid-cols-1">
                {items.map((name) => {
                  const meta = toolMetaByName.get(name);
                  const checked = enabledSet.has(name);
                  return (
                    <label
                      key={name}
                      className="flex cursor-pointer items-center justify-between gap-2.5 border-b border-border px-[11px] py-2 odd:border-r odd:border-border hover:bg-[color-mix(in_srgb,var(--bg-subtle)_55%,transparent)] max-sm:odd:border-r-0"
                      title={meta?.description}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[12.5px] font-medium text-ink-primary">
                            {meta?.label ?? name}
                          </span>
                          <code className="truncate text-[11px] text-ink-muted">
                            {name}
                          </code>
                        </div>
                        {meta?.description && (
                          <div className="truncate text-[11.5px] text-ink-muted">
                            {meta.description}
                          </div>
                        )}
                      </div>
                      <Switch
                        className="shrink-0"
                        aria-label={meta?.label ?? name}
                        checked={checked}
                        onCheckedChange={() => toggleTool(name)}
                      />
                    </label>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </fieldset>
  );
}
