import { useMemo } from 'react';
import type { ToolCategory, ToolMetadata } from '@l2y/shared';

const CATEGORY_ORDER: ReadonlyArray<{ category: ToolCategory; title: string }> = [
  { category: 'workspace_read', title: '工作区读取 · 自动执行' },
  { category: 'workspace_write', title: '工作区写入与执行 · 需审批' },
  { category: 'web', title: '联网搜索与网页读取 · ChatGPT 订阅' },
  { category: 'media', title: '图片生成与编辑 · ChatGPT 订阅' },
  { category: 'memory', title: '跨会话记忆 · 独立对话可用' },
  { category: 'skills', title: '技能调用 · 自动执行' },
  { category: 'agents', title: '自定义智能体委派' },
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
    <fieldset className="tool-perm-section">
      <div className="tool-perm-topbar">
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
            <div key={category} className="tool-perm-group">
              <div className="tool-perm-group-head">
                <span className="tool-perm-group-title">{groupTitle}</span>
                <div className="flex items-center gap-2">
                  <span className="tool-perm-count">
                    {groupEnabledCount}/{items.length}
                  </span>
                  <button
                    type="button"
                    className="tool-perm-mini-btn"
                    disabled={groupEnabledCount === items.length}
                    onClick={() => selectGroup(items)}
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    className="tool-perm-mini-btn"
                    disabled={groupEnabledCount === 0}
                    onClick={() => clearGroup(items)}
                  >
                    清空
                  </button>
                </div>
              </div>

              <div className="tool-perm-list">
                {items.map((name) => {
                  const meta = toolMetaByName.get(name);
                  const checked = enabledSet.has(name);
                  return (
                    <label
                      key={name}
                      className="tool-perm-row"
                      title={meta?.description}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[12.5px] font-medium text-[var(--ink-primary)]">
                            {meta?.label ?? name}
                          </span>
                          <code className="truncate text-[11px] text-[var(--ink-muted)]">
                            {name}
                          </code>
                        </div>
                        {meta?.description && (
                          <div className="truncate text-[11.5px] text-[var(--ink-muted)]">
                            {meta.description}
                          </div>
                        )}
                      </div>
                      <input
                        type="checkbox"
                        role="switch"
                        className="toggle-switch"
                        aria-label={meta?.label ?? name}
                        checked={checked}
                        onChange={() => toggleTool(name)}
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
