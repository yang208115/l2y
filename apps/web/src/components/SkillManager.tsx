import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { ScannedSkillPreview, Skill, SkillScope } from '@l2y/shared';
import {
  Copy,
  FileCode2,
  FolderSearch,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  createSkill,
  deleteSkill,
  importSkill,
  listSkills,
  scanSkillsDirectory,
  updateSkill,
} from '../api/client.js';
import { folderName } from '../format.js';
import { FilterPillBar } from './settings/FilterPillBar.js';
import type { SettingsSubView } from './settings/types.js';

interface SkillTemplate {
  slug: string;
  name: string;
  description: string;
  tags: string[];
  content: string;
}

const SKILL_TEMPLATES: ReadonlyArray<SkillTemplate> = [
  {
    slug: 'code-review',
    name: '代码审查指南',
    description: '对工作区改动或指定文件执行边界条件、并发安全、错误处理与测试覆盖审查。',
    tags: ['review', 'quality'],
    content: `# 代码审查规范

1. 先使用 \`git_status_diff\` 或 \`read_file\` 完整读取变更上下文，不要仅凭猜测下结论。
2. 重点检查以下维度：
   - **正确性与边界条件**：空值、越界、并发竞争、资源泄漏、异常路径。
   - **安全边界**：路径穿越、命令注入、未校验输入、密钥泄露。
   - **可维护性与测试**：是否存在重复逻辑，核心路径是否有对应单测覆盖。
3. 输出格式：按严重程度（P0 阻断 / P1 建议修复 / P2 优化）列出具体文件、行号与可执行的修改建议。`,
  },
  {
    slug: 'commit-msg',
    name: 'Conventional Commits',
    description: '读取 git diff 并生成规范的 Conventional Commits 提交信息与变更摘要。',
    tags: ['git', 'commit'],
    content: `# Commit 规范生成指南

1. 调用 \`git_status_diff\` 检查暂存区与工作区改动；如果暂存区为空，提示主人或基于未暂存改动起草。
2. 遵循 Conventional Commits 格式：\`<type>(<scope>): <subject>\`
   - 常用 type：\`feat\`, \`fix\`, \`refactor\`, \`docs\`, \`test\`, \`chore\`, \`perf\`
   - subject 使用简洁动词开头，不超过 50 字（英文）或 30 字（中文）。
3. 如有破坏性变更或关键设计取舍，补充简短正文说明。`,
  },
  {
    slug: 'arch-explore',
    name: '项目架构梳理',
    description: '快速探索陌生代码库，绘制模块依赖、核心入口与数据流说明。',
    tags: ['architecture', 'docs'],
    content: `# 项目架构梳理流程

1. 先使用 \`list_dir\` 与 \`find_files\` 了解目录结构、包管理文件（package.json / pyproject.toml）与文档。
2. 阅读入口文件、路由表、核心状态管理与持久化层，确认真实调用链路。
3. 结合实际读到的符号与路径输出结构化总结：模块职责、核心数据流、Mermaid 流程图以及扩展点。`,
  },
  {
    slug: 'tech-polish',
    name: '技术文档润色',
    description: '将零散笔记或草稿整理为结构清晰、术语准确的技术文档或 RFC。',
    tags: ['writing', 'docs'],
    content: `# 技术文档润色标准

1. 先提炼核心结论（TL;DR）与适用范围，再展开背景、方案对比与具体步骤。
2. 统一术语、代码块语言标识与命令示例，删除冗余废话，保留真实约束与边界条件。
3. 如涉及多方案权衡，使用清晰的对比表帮助快速决策。`,
  },
];

export function SkillManager({
  workspacePath,
  onChanged,
  onSubViewChange,
}: {
  workspacePath?: string;
  onChanged?: () => void;
  onSubViewChange?: (subView: SettingsSubView | null) => void;
}) {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [scopeFilter, setScopeFilter] = useState<'all' | 'global' | 'workspace' | 'filesystem' | 'plugin'>('all');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Form state (create / edit)
  const [formMode, setFormMode] = useState<'closed' | 'create' | 'edit'>('closed');
  const [editingSkill, setEditingSkill] = useState<Skill | undefined>();
  const [slugDraft, setSlugDraft] = useState('');
  const [nameDraft, setNameDraft] = useState('');
  const [descDraft, setDescDraft] = useState('');
  const [scopeDraft, setScopeDraft] = useState<SkillScope>('global');
  const [tagsDraft, setTagsDraft] = useState('');
  const [contentDraft, setContentDraft] = useState('');
  const [enabledDraft, setEnabledDraft] = useState(true);
  const [saving, setSaving] = useState(false);

  // Import state
  const [importingOpen, setImportingOpen] = useState(false);
  const [importMd, setImportMd] = useState('');
  const [importScope, setImportScope] = useState<SkillScope>('global');
  const [scanDir, setScanDir] = useState('');
  const [scanned, setScanned] = useState<ScannedSkillPreview[]>([]);
  const [scanning, setScanning] = useState(false);
  const [importingBusy, setImportingBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const list = await listSkills({
        workspacePath: workspacePath || undefined,
        query: query.trim() || undefined,
      });
      setSkills(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载技能列表失败');
    } finally {
      setLoading(false);
    }
  }, [workspacePath, query]);

  useEffect(() => {
    void load();
  }, [load]);

  const inSubView = importingOpen || formMode !== 'closed';
  useEffect(() => {
    if (!onSubViewChange) return;
    if (!inSubView) {
      onSubViewChange(null);
      return;
    }
    onSubViewChange({
      title: importingOpen
        ? '导入 SKILL.md'
        : formMode === 'edit'
          ? `编辑技能 /${editingSkill?.slug ?? ''}`
          : '新建技能',
      onBack: () => {
        setImportingOpen(false);
        setFormMode('closed');
        setEditingSkill(undefined);
      },
    });
  }, [inSubView, importingOpen, formMode, editingSkill?.slug, onSubViewChange]);

  useEffect(() => {
    return () => onSubViewChange?.(null);
  }, [onSubViewChange]);

  function openCreate(tpl?: SkillTemplate) {
    setFormMode('create');
    setEditingSkill(undefined);
    setImportingOpen(false);
    setError('');
    setNotice('');
    setSlugDraft(tpl?.slug ?? '');
    setNameDraft(tpl?.name ?? '');
    setDescDraft(tpl?.description ?? '');
    setScopeDraft(workspacePath && scopeFilter === 'workspace' ? 'workspace' : 'global');
    setTagsDraft(tpl ? tpl.tags.join(', ') : '');
    setContentDraft(tpl?.content ?? '');
    setEnabledDraft(true);
  }

  function openEdit(skill: Skill) {
    setFormMode('edit');
    setEditingSkill(skill);
    setImportingOpen(false);
    setError('');
    setNotice('');
    setSlugDraft(skill.slug);
    setNameDraft(skill.name);
    setDescDraft(skill.description);
    setScopeDraft(skill.scope);
    setTagsDraft(skill.tags.join(', '));
    setContentDraft(skill.content);
    setEnabledDraft(skill.enabled);
  }

  function copyFsToDb(skill: Skill) {
    setFormMode('create');
    setEditingSkill(undefined);
    setImportingOpen(false);
    setError('');
    setNotice(`已加载本地技能「${skill.name}」为模板，保存后将存入数据库覆盖同名本地文件`);
    setSlugDraft(skill.slug);
    setNameDraft(skill.name);
    setDescDraft(skill.description);
    setScopeDraft(skill.scope === 'workspace' && workspacePath ? 'workspace' : 'global');
    setTagsDraft(skill.tags.join(', '));
    setContentDraft(skill.content);
    setEnabledDraft(true);
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!slugDraft.trim() || !nameDraft.trim() || !contentDraft.trim() || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    const tags = tagsDraft
      .split(/[,，]/)
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 20);
    const targetWs = scopeDraft === 'workspace' ? (editingSkill?.workspacePath || workspacePath) : undefined;

    try {
      if (formMode === 'edit' && editingSkill) {
        await updateSkill(editingSkill.id, {
          slug: slugDraft.trim().toLowerCase(),
          name: nameDraft.trim(),
          description: descDraft.trim(),
          content: contentDraft.trim(),
          scope: scopeDraft,
          workspacePath: targetWs,
          tags,
          enabled: enabledDraft,
        });
        setNotice(`已更新技能 /${slugDraft.trim().toLowerCase()}`);
      } else {
        await createSkill({
          slug: slugDraft.trim().toLowerCase(),
          name: nameDraft.trim(),
          description: descDraft.trim(),
          content: contentDraft.trim(),
          scope: scopeDraft,
          workspacePath: targetWs,
          tags,
          enabled: enabledDraft,
        });
        setNotice(`已创建技能 /${slugDraft.trim().toLowerCase()}`);
      }
      setFormMode('closed');
      setEditingSkill(undefined);
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存技能失败');
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleEnabled(skill: Skill) {
    if (skill.source === 'filesystem' || skill.source === 'plugin') return;
    setError('');
    try {
      await updateSkill(skill.id, { enabled: !skill.enabled });
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换技能状态失败');
    }
  }

  async function handleDelete(skill: Skill) {
    if (skill.source === 'filesystem' || skill.source === 'plugin') return;
    setError('');
    try {
      await deleteSkill(skill.id);
      if (editingSkill?.id === skill.id) {
        setFormMode('closed');
        setEditingSkill(undefined);
      }
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除技能失败');
    }
  }

  async function handleImportMarkdown(e: FormEvent) {
    e.preventDefault();
    if (!importMd.trim() || importingBusy) return;
    setImportingBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await importSkill({
        markdown: importMd,
        scope: importScope,
        workspacePath: importScope === 'workspace' ? workspacePath : undefined,
        overwrite: true,
      });
      setImportMd('');
      setNotice(`${res.updated ? '已更新' : '已导入'}技能 /${res.skill.slug}`);
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '导入 Markdown 失败');
    } finally {
      setImportingBusy(false);
    }
  }

  async function handleScanDir() {
    if (scanning) return;
    setScanning(true);
    setError('');
    try {
      const res = await scanSkillsDirectory(scanDir.trim() || undefined);
      setScanDir(res.dir);
      setScanned(res.skills);
      if (res.skills.length === 0) {
        setNotice(`目录 ${res.dir} 下未发现 */SKILL.md 文件`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '扫描目录失败');
    } finally {
      setScanning(false);
    }
  }

  async function handleImportScanned(item: ScannedSkillPreview) {
    if (importingBusy) return;
    setImportingBusy(true);
    setError('');
    try {
      const res = await importSkill({
        filePath: item.filePath,
        slug: item.slug,
        scope: importScope,
        workspacePath: importScope === 'workspace' ? workspacePath : undefined,
        overwrite: true,
      });
      setNotice(`${res.updated ? '已更新' : '已导入'}本地技能 /${res.skill.slug}`);
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '导入本地技能失败');
    } finally {
      setImportingBusy(false);
    }
  }

  const globalCount = skills.filter((item) => item.scope === 'global').length;
  const workspaceCount = skills.filter((item) => item.scope === 'workspace').length;
  const filesystemCount = skills.filter((item) => item.source === 'filesystem').length;
  const pluginCount = skills.filter((item) => item.source === 'plugin').length;

  const visibleSkills = skills.filter((item) => {
    if (scopeFilter === 'global') return item.scope === 'global';
    if (scopeFilter === 'workspace') return item.scope === 'workspace';
    if (scopeFilter === 'filesystem') return item.source === 'filesystem';
    if (scopeFilter === 'plugin') return item.source === 'plugin';
    return true;
  });

  return (
    <div className="fields">
      {!inSubView && (
        <>
          <p className="text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
            技能（Skill）采用渐进式披露：系统提示仅注入目录索引，个人助手按需调用 <code>use_skill</code> 加载全文；你也可以在输入框以{' '}
            <code>/slug</code> 开头直接激活技能。支持自动扫描工作区 <code>.l2y/skills</code>、<code>.agents/skills</code>、<code>.claude/skills</code> 下的 <code>SKILL.md</code>。
          </p>

          <FilterPillBar
            query={query}
            onQueryChange={setQuery}
            searchPlaceholder="搜索技能 slug、名称、描述或标签..."
            searchAriaLabel="搜索技能"
            clearAriaLabel="清除技能搜索"
            filterAriaLabel="技能筛选"
            activeFilter={scopeFilter}
            onFilterChange={setScopeFilter}
            pills={[
              { value: 'all', label: '全部', count: skills.length },
              { value: 'global', label: '全局', count: globalCount },
              {
                value: 'workspace',
                label: '当前工作区',
                count: workspaceCount,
                disabled: !workspacePath,
              },
              { value: 'filesystem', label: '本地发现', count: filesystemCount },
              { value: 'plugin', label: '插件', count: pluginCount },
            ]}
            actions={
              <>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    setImportingOpen(true);
                    setFormMode('closed');
                    setImportScope(workspacePath && scopeFilter === 'workspace' ? 'workspace' : 'global');
                  }}
                >
                  <Upload size={14} />
                  <span>导入 SKILL.md</span>
                </button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => openCreate()}
                >
                  <Plus size={14} />
                  <span>新建技能</span>
                </button>
              </>
            }
          />
        </>
      )}

      {error && <p role="alert">{error}</p>}
      {notice && (
        <p role="status" className="success text-[12px] font-medium">
          {notice}
        </p>
      )}

      {importingOpen && (
        <div className="settings-card">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-[13px] text-[var(--ink-primary)]">导入 SKILL.md</strong>
            <select
              aria-label="导入作用域"
              className="!mt-0 !w-auto text-[12px]"
              value={importScope}
              onChange={(e) => setImportScope(e.target.value as SkillScope)}
            >
              <option value="global">全局技能</option>
              {workspacePath && (
                <option value="workspace">当前工作区 ({folderName(workspacePath)})</option>
              )}
            </select>
          </div>

          <div className="grid gap-2">
            <div className="text-[12px] font-medium text-[var(--ink-secondary)]">方式一：扫描本地目录</div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                className="!mt-0 flex-1"
                value={scanDir}
                onChange={(e) => setScanDir(e.target.value)}
                placeholder="留空默认扫描 ~/.agents/skills"
              />
              <button
                type="button"
                className="btn-secondary shrink-0"
                disabled={scanning}
                onClick={() => void handleScanDir()}
              >
                <FolderSearch size={14} />
                <span>{scanning ? '扫描中...' : '扫描目录'}</span>
              </button>
            </div>
            {scanned.length > 0 && (
              <div className="grid gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2">
                {scanned.map((item) => (
                  <div
                    key={item.filePath}
                    className="flex items-center justify-between gap-2 rounded-md bg-[var(--bg-surface)] px-2.5 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <code className="text-[11.5px] text-[var(--accent-ink)]">/{item.slug}</code>
                        <span className="truncate text-[12.5px] font-medium text-[var(--ink-primary)]">
                          {item.name}
                        </span>
                      </div>
                      {item.description && (
                        <div className="truncate text-[11px] text-[var(--ink-muted)]">
                          {item.description}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="btn-secondary shrink-0 px-2.5 py-1 text-[11.5px]"
                      disabled={importingBusy}
                      onClick={() => void handleImportScanned(item)}
                    >
                      导入
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <form className="grid gap-2" onSubmit={(e) => void handleImportMarkdown(e)}>
            <label>
              方式二：粘贴 SKILL.md（支持 YAML Frontmatter）
              <textarea
                rows={5}
                value={importMd}
                onChange={(e) => setImportMd(e.target.value)}
                placeholder={'---\nname: code-review\ndescription: 严格代码审查规范\n---\n\n# 步骤...'}
              />
            </label>
            <div className="flex justify-end">
              <button
                type="submit"
                className="btn-primary"
                disabled={importingBusy || !importMd.trim()}
              >
                {importingBusy ? '导入中...' : '解析并导入'}
              </button>
            </div>
          </form>
        </div>
      )}

      {formMode !== 'closed' && (
        <form className="settings-card" onSubmit={(e) => void handleSave(e)}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-[13px] text-[var(--ink-primary)]">
              {formMode === 'edit' ? `编辑技能 /${editingSkill?.slug}` : '新建技能'}
            </strong>
            {formMode === 'create' && (
              <div className="flex flex-wrap items-center gap-1">
                <span className="inline-flex items-center gap-1 text-[11px] text-[var(--ink-muted)]">
                  <Sparkles size={11} />
                  <span>模板：</span>
                </span>
                {SKILL_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.slug}
                    type="button"
                    className="h-[26px] max-w-[170px] rounded-full border border-border bg-canvas px-[9px] text-[12px] text-ink-secondary hover:bg-subtle hover:text-ink-primary"
                    onClick={() => openCreate(tpl)}
                  >
                    {tpl.name}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <label>
              标识 Slug（用于 /slug）
              <input
                required
                pattern="^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$"
                value={slugDraft}
                onChange={(e) => setSlugDraft(e.target.value.toLowerCase())}
                placeholder="如 code-review"
              />
            </label>
            <label>
              名称
              <input
                required
                maxLength={80}
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                placeholder="技能显示名称"
              />
            </label>
            <label>
              作用域
              <select
                value={scopeDraft}
                onChange={(e) => setScopeDraft(e.target.value as SkillScope)}
              >
                <option value="global">全局（跨工作区）</option>
                {workspacePath && (
                  <option value="workspace">当前工作区 ({folderName(workspacePath)})</option>
                )}
              </select>
            </label>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[2fr_1fr]">
            <label>
              简短描述（用于渐进式目录索引）
              <input
                maxLength={400}
                value={descDraft}
                onChange={(e) => setDescDraft(e.target.value)}
                placeholder="说明什么时候该调用这个技能..."
              />
            </label>
            <label>
              标签（逗号分隔）
              <input
                value={tagsDraft}
                onChange={(e) => setTagsDraft(e.target.value)}
                placeholder="git, review"
              />
            </label>
          </div>

          <label>
            技能指令正文 (Markdown)
            <textarea
              required
              rows={6}
              value={contentDraft}
              onChange={(e) => setContentDraft(e.target.value)}
              placeholder="输入具体的执行步骤、约束规则和输出格式要求..."
            />
          </label>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="check">
              <input
                type="checkbox"
                checked={enabledDraft}
                onChange={(e) => setEnabledDraft(e.target.checked)}
              />
              <span>启用此技能</span>
            </label>

            <div className="flex items-center gap-2">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setFormMode('closed');
                  setEditingSkill(undefined);
                }}
              >
                取消
              </button>
              <button
                type="submit"
                className="btn-primary"
                disabled={saving || !slugDraft.trim() || !nameDraft.trim() || !contentDraft.trim()}
              >
                {saving ? '保存中...' : '保存技能'}
              </button>
            </div>
          </div>
        </form>
      )}

      {!inSubView && (
        loading ? (
          <p className="muted text-[12.5px]">正在加载技能...</p>
        ) : visibleSkills.length === 0 ? (
          <div className="settings-card items-center py-6 text-center text-[12.5px] text-[var(--ink-muted)]">
            {query
              ? '没有匹配的技能。'
              : '还没有配置技能。点击右上角「新建技能」或「导入 SKILL.md」开始。'}
          </div>
        ) : (
          <div className="grid gap-2.5">
            {visibleSkills.map((skill) => {
            const isFs = skill.source === 'filesystem';
            const isPlugin = skill.source === 'plugin';
            return (
              <section key={skill.id} className="settings-card">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[11.5px] font-semibold text-[var(--accent-ink)]">
                        /{skill.slug}
                      </code>
                      <strong className="text-[13.5px] text-[var(--ink-primary)]">{skill.name}</strong>
                      <span className="status-pill">
                        {skill.scope === 'global'
                          ? '全局'
                          : `工作区 · ${folderName(skill.workspacePath) || '当前'}`}
                      </span>
                      {isFs && (
                        <span className="status-pill">
                          <FileCode2 size={11} />
                          <span>SKILL.md 只读</span>
                        </span>
                      )}
                      {isPlugin && (
                        <span className="status-pill">
                          <span>插件 · {skill.pluginName ?? skill.pluginId ?? '未知'}</span>
                        </span>
                      )}
                      {skill.conflictReason && (
                        <span className="status-pill text-[var(--danger)]">冲突暂停</span>
                      )}
                      {!skill.enabled && !skill.conflictReason && (
                        <span className="status-pill">已停用</span>
                      )}
                    </div>
                    {skill.conflictReason && (
                      <p className="mt-1 text-[11.5px] text-[var(--danger)]">
                        {skill.conflictReason}
                      </p>
                    )}
                    {skill.description && (
                      <p className="mt-1 text-[12px] text-[var(--ink-secondary)]">
                        {skill.description}
                      </p>
                    )}
                    {skill.tags.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {skill.tags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--ink-muted)]"
                          >
                            #{tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {isPlugin ? (
                      <span className="status-pill">由插件管理</span>
                    ) : isFs ? (
                      <button
                        type="button"
                        className="btn-secondary px-2 py-1 text-[11.5px]"
                        title="复制为可编辑的数据库技能"
                        onClick={() => copyFsToDb(skill)}
                      >
                        <Copy size={12} />
                        <span>复制为可编辑</span>
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn-secondary px-2 py-1 text-[11.5px]"
                          onClick={() => void handleToggleEnabled(skill)}
                        >
                          {skill.enabled ? '停用' : '启用'}
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title="编辑技能"
                          aria-label={`编辑技能 ${skill.name}`}
                          onClick={() => openEdit(skill)}
                        >
                          <Pencil size={13} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn text-[var(--danger)]"
                          title="删除技能"
                          aria-label={`删除技能 ${skill.name}`}
                          onClick={() => void handleDelete(skill)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </section>
            );
          })}
        </div>
        )
      )}
    </div>
  );
}
