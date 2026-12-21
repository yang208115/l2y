import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { Memory, MemoryCategory, MemoryScope } from '@l2y/shared';
import { Pencil, Pin, Plus, Trash2, X } from 'lucide-react';
import { createMemory, deleteMemory, listMemories, updateMemory } from '../api/client.js';
import { folderName, formatRelativeTime } from '../format.js';
import { FilterPillBar } from './settings/FilterPillBar.js';
import { ProfileMemoryPanel } from './ProfileMemoryPanel.js';

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  preference: '偏好',
  fact: '事实',
  project: '项目约定',
  instruction: '指令',
  note: '笔记',
};

const CATEGORIES: ReadonlyArray<[MemoryCategory, string]> = [
  ['preference', '偏好'],
  ['project', '项目约定'],
  ['fact', '事实'],
  ['instruction', '指令'],
  ['note', '笔记'],
];

function normalizePathForMatch(value?: string): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) return '';
  return trimmed.length > 1 ? trimmed.replace(/[\\/]+$/, '') : trimmed;
}

export function MemoryManager({ workspacePath }: { workspacePath?: string }) {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [scopeFilter, setScopeFilter] = useState<'all' | 'global' | 'workspace'>('all');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [creating, setCreating] = useState(false);
  const [newScope, setNewScope] = useState<MemoryScope>('global');
  const [newCategory, setNewCategory] = useState<MemoryCategory>('preference');
  const [newKey, setNewKey] = useState('');
  const [newContent, setNewContent] = useState('');
  const [newPinned, setNewPinned] = useState(false);
  const [savingNew, setSavingNew] = useState(false);

  const [editingId, setEditingId] = useState<string>();
  const [editScope, setEditScope] = useState<MemoryScope>('global');
  const [editCategory, setEditCategory] = useState<MemoryCategory>('note');
  const [editKey, setEditKey] = useState('');
  const [editContent, setEditContent] = useState('');
  const [editPinned, setEditPinned] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await listMemories({
        query: query.trim() || undefined,
      });
      setMemories(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载记忆失败');
    } finally {
      setLoading(false);
    }
  }, [query]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (!newContent.trim() || savingNew) return;
    setSavingNew(true);
    setError('');
    try {
      await createMemory({
        scope: newScope,
        workspacePath: newScope === 'workspace' ? workspacePath : undefined,
        category: newCategory,
        key: newKey.trim() || undefined,
        content: newContent.trim(),
        pinned: newPinned,
      });
      setNewContent('');
      setNewKey('');
      setNewPinned(false);
      setCreating(false);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存记忆失败');
    } finally {
      setSavingNew(false);
    }
  }

  function startEdit(item: Memory) {
    setEditingId(item.id);
    setEditScope(item.scope);
    setEditCategory(item.category);
    setEditKey(item.key ?? '');
    setEditContent(item.content);
    setEditPinned(item.pinned);
  }

  async function handleSaveEdit(item: Memory) {
    if (!editContent.trim() || savingEdit) return;
    setSavingEdit(true);
    setError('');
    try {
      const nextWs =
        editScope === 'workspace'
          ? (item.workspacePath || workspacePath)
          : '';
      const updated = await updateMemory(item.id, {
        scope: editScope,
        workspacePath: editScope === 'workspace' ? nextWs : undefined,
        category: editCategory,
        key: editKey.trim() ? editKey.trim() : null,
        content: editContent.trim(),
        pinned: editPinned,
      });
      setMemories((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
      setEditingId(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新记忆失败');
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleTogglePin(item: Memory) {
    setError('');
    try {
      const updated = await updateMemory(item.id, { pinned: !item.pinned });
      setMemories((prev) =>
        prev
          .map((m) => (m.id === updated.id ? updated : m))
          .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新置顶状态失败');
    }
  }

  async function handleDelete(id: string) {
    setError('');
    try {
      await deleteMemory(id);
      setMemories((prev) => prev.filter((m) => m.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除记忆失败');
    }
  }

  const normalizedWs = normalizePathForMatch(workspacePath);
  const globalMemories = memories.filter((item) => item.scope === 'global');
  const workspaceMemories = normalizedWs
    ? memories.filter(
        (item) =>
          item.scope === 'workspace' && normalizePathForMatch(item.workspacePath) === normalizedWs,
      )
    : [];
  const allMemories = normalizedWs
    ? memories.filter(
        (item) =>
          item.scope === 'global' || normalizePathForMatch(item.workspacePath) === normalizedWs,
      )
    : memories;

  const visibleMemories =
    scopeFilter === 'global'
      ? globalMemories
      : scopeFilter === 'workspace'
        ? workspaceMemories
        : allMemories;

  return (
    <div className="fields">
      <ProfileMemoryPanel />

      <p className="text-[12.5px] leading-relaxed text-ink-muted">
        个人助手会自动将偏好、事实与项目约定写入长期记忆，并在后续对话中自动注入上下文。你可以随时检索、置顶、编辑或删除。
      </p>

      <FilterPillBar
        query={query}
        onQueryChange={setQuery}
        searchPlaceholder="搜索记忆内容、key 或分类..."
        searchAriaLabel="搜索长期记忆"
        clearAriaLabel="清除记忆搜索"
        filterAriaLabel="记忆作用域筛选"
        activeFilter={scopeFilter}
        onFilterChange={setScopeFilter}
        pills={[
          { value: 'all', label: '全部', count: allMemories.length },
          { value: 'global', label: '全局', count: globalMemories.length },
          {
            value: 'workspace',
            label: '当前工作区',
            count: workspaceMemories.length,
            disabled: !workspacePath,
            title: workspacePath || '绑定本地目录后可筛选当前工作区记忆',
          },
        ]}
        actions={
          <button
            type="button"
            className={creating ? 'btn-secondary' : 'btn-primary'}
            onClick={() => {
              setCreating((prev) => !prev);
              setNewScope(workspacePath && scopeFilter === 'workspace' ? 'workspace' : 'global');
            }}
          >
            {creating ? <X size={14} /> : <Plus size={14} />}
            <span>{creating ? '收起' : '新建记忆'}</span>
          </button>
        }
      />

      {creating && (
        <form className="settings-card" onSubmit={(e) => void handleCreate(e)}>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <label>
              作用域
              <select
                value={newScope}
                onChange={(e) => setNewScope(e.target.value as MemoryScope)}
              >
                <option value="global">全局（跨工作区）</option>
                {workspacePath && (
                  <option value="workspace">当前工作区 ({folderName(workspacePath)})</option>
                )}
              </select>
            </label>
            <label>
              分类
              <select
                value={newCategory}
                onChange={(e) => setNewCategory(e.target.value as MemoryCategory)}
              >
                {CATEGORIES.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Key（可选，同 Key 自动覆盖）
              <input
                maxLength={120}
                value={newKey}
                onChange={(e) => setNewKey(e.target.value)}
                placeholder="如 code-style / pkg-manager"
              />
            </label>
          </div>
          <label>
            记忆内容
            <textarea
              rows={2}
              required
              maxLength={2000}
              value={newContent}
              onChange={(e) => setNewContent(e.target.value)}
              placeholder="例如：本仓库统一使用 pnpm 管理依赖，测试命令为 pnpm --filter @l2y/server test。"
            />
          </label>
          <div className="flex items-center justify-between gap-2">
            <label className="check">
              <input
                type="checkbox"
                checked={newPinned}
                onChange={(e) => setNewPinned(e.target.checked)}
              />
              <span>置顶（优先注入上下文）</span>
            </label>
            <button type="submit" className="btn-primary" disabled={savingNew || !newContent.trim()}>
              {savingNew ? '保存中...' : '保存记忆'}
            </button>
          </div>
        </form>
      )}

      {error && <p role="alert">{error}</p>}

      {loading ? (
        <p className="muted text-[12.5px]">正在加载记忆...</p>
      ) : visibleMemories.length === 0 ? (
        <div className="settings-card py-6 text-center text-[12.5px] text-ink-muted">
          {query ? '没有匹配的记忆条目' : '暂无长期记忆。对话中告诉个人助手需要记住的习惯，或点击上方「新建记忆」。'}
        </div>
      ) : (
        <div className="grid gap-2.5">
          {visibleMemories.map((item) => {
            const isEditing = editingId === item.id;
            return (
              <article
                key={item.id}
                className="flex flex-col gap-2 rounded-[12px] border border-border bg-canvas px-[13px] py-3"
              >
                {isEditing ? (
                  <div className="fields">
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      <label>
                        作用域
                        <select
                          value={editScope}
                          disabled={editScope === 'global' && !workspacePath && !item.workspacePath}
                          onChange={(e) => setEditScope(e.target.value as MemoryScope)}
                        >
                          <option value="global">全局</option>
                          {(item.workspacePath || workspacePath) && (
                            <option value="workspace">
                              工作区 ({folderName(item.workspacePath || workspacePath || '')})
                            </option>
                          )}
                        </select>
                      </label>
                      <label>
                        分类
                        <select
                          value={editCategory}
                          onChange={(e) => setEditCategory(e.target.value as MemoryCategory)}
                        >
                          {CATEGORIES.map(([value, label]) => (
                            <option key={value} value={value}>
                              {label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Key
                        <input
                          maxLength={120}
                          value={editKey}
                          onChange={(e) => setEditKey(e.target.value)}
                          placeholder="留空则清除 Key"
                        />
                      </label>
                    </div>
                    <label>
                      内容
                      <textarea
                        rows={2}
                        maxLength={2000}
                        value={editContent}
                        onChange={(e) => setEditContent(e.target.value)}
                      />
                    </label>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="check">
                        <input
                          type="checkbox"
                          checked={editPinned}
                          onChange={(e) => setEditPinned(e.target.checked)}
                        />
                        <span>置顶</span>
                      </label>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={savingEdit}
                          onClick={() => setEditingId(undefined)}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="btn-primary"
                          disabled={savingEdit || !editContent.trim()}
                          onClick={() => void handleSaveEdit(item)}
                        >
                          {savingEdit ? '保存中...' : '保存'}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        {item.pinned && (
                          <span className="status-pill good">
                            <Pin size={10} />
                            <span>置顶</span>
                          </span>
                        )}
                        <span className="status-pill">
                          {item.scope === 'global'
                            ? '全局'
                            : `工作区 · ${folderName(item.workspacePath)}`}
                        </span>
                        <span className="status-pill">{CATEGORY_LABELS[item.category]}</span>
                        <span className="text-[11px] text-ink-muted">
                          {item.source === 'agent' ? '助手记录' : '手动'}
                        </span>
                        {item.key && (
                          <code className="rounded bg-subtle px-1.5 py-0.5 text-[11px] text-ink-secondary">
                            {item.key}
                          </code>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <span className="mr-1 text-[11px] text-ink-muted">
                          {formatRelativeTime(item.updatedAt)}
                        </span>
                        <button
                          type="button"
                          className="icon-btn data-[pinned=true]:bg-brand-soft data-[pinned=true]:text-brand-ink"
                          data-pinned={item.pinned}
                          title={item.pinned ? '取消置顶' : '置顶此记忆'}
                          aria-label={item.pinned ? '取消置顶' : '置顶此记忆'}
                          onClick={() => void handleTogglePin(item)}
                        >
                          <Pin size={13} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title="编辑记忆"
                          aria-label="编辑记忆"
                          onClick={() => startEdit(item)}
                        >
                          <Pencil size={13} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn text-danger"
                          title="删除记忆"
                          aria-label="删除记忆"
                          onClick={() => void handleDelete(item.id)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                    <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink-primary">
                      {item.content}
                    </p>
                  </>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
