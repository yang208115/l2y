import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import type {
  CustomAgent,
  McpServer,
  ProviderKind,
  ReasoningEffort,
  Skill,
  ToolMetadata,
} from '@l2y/shared';
import {
  DEFAULT_PERSONAL_MAX_STEPS,
  MAX_PERSONAL_MAX_STEPS,
  MIN_PERSONAL_MAX_STEPS,
} from '@l2y/shared';
import { Bot, Copy, Pencil, Plus, Sparkles, Trash2 } from 'lucide-react';
import {
  createCustomAgent,
  deleteCustomAgent,
  listCustomAgents,
  listMcpServers,
  listSkills,
  updateCustomAgent,
} from '../api/client.js';
import { REASONING_EFFORT_OPTIONS } from '../reasoning.js';
import { FilterPillBar } from './settings/FilterPillBar.js';
import { ToolPermissionGroups } from './settings/ToolPermissionGroups.js';
import type { SettingsSubView } from './settings/types.js';

interface AgentTemplate {
  slug: string;
  name: string;
  avatar: string;
  description: string;
  systemPrompt: string;
  temperature?: number;
  maxSteps?: number;
  tools: string[];
}

const AGENT_TEMPLATES: ReadonlyArray<AgentTemplate> = [
  {
    slug: 'reviewer',
    name: '代码审查专家',
    avatar: '🔍',
    description: '只读审查代码变更、边界条件、安全隐患与测试覆盖，输出可执行报告。',
    systemPrompt:
      '你是严谨的代码审查专家。仅使用只读工具检查改动与上下文，重点排查并发竞争、路径边界、空值异常与测试遗漏，按 P0/P1/P2 分级给出具体文件与行号建议。',
    temperature: 0.1,
    maxSteps: 15,
    tools: ['read_file', 'list_dir', 'find_files', 'search_text', 'git_status_diff', 'recall_memory'],
  },
  {
    slug: 'researcher',
    name: '代码库研究员',
    avatar: '🧭',
    description: '深入探索工作区实现细节、调用链与外部依赖，整理结构化调研结论。',
    systemPrompt:
      '你是专注的代码库研究员。通过 find_files、search_text、read_file 快速定位关键模块，汇总准确的文件路径、符号名称与调用链路，只陈述实际读取到的事实。',
    temperature: 0.2,
    maxSteps: 20,
    tools: ['read_file', 'list_dir', 'find_files', 'search_text', 'git_status_diff', 'use_skill', 'recall_memory'],
  },
  {
    slug: 'tester',
    name: '测试工程师',
    avatar: '🧪',
    description: '编写与运行单元测试、排查失败用例并验证边界场景。',
    systemPrompt:
      '你是严谨的测试工程师。先阅读被测实现和现有测试风格，再使用 edit_file/write_file 补充测试并通过 run_command 执行验证。',
    temperature: 0.2,
    maxSteps: 20,
    tools: ['read_file', 'list_dir', 'find_files', 'search_text', 'edit_file', 'write_file', 'run_command'],
  },
  {
    slug: 'translator',
    name: '技术写作与翻译',
    avatar: '✍️',
    description: '高质量撰写技术文档、README、Release Notes 与中英互译。',
    systemPrompt:
      '你是专业的技术写作与双语翻译专家。保留代码标识符与专业术语准确性，行文简洁、结构清晰。',
    temperature: 0.6,
    maxSteps: 10,
    tools: ['read_file', 'list_dir', 'recall_memory', 'use_skill'],
  },
];

const PROVIDER_LABELS: ReadonlyArray<[ProviderKind, string]> = [
  ['chatgpt-oauth', 'ChatGPT 订阅 (OAuth)'],
  ['openai-compatible', 'OpenAI 兼容接口'],
  ['openai', 'OpenAI API'],
  ['anthropic', 'Anthropic'],
  ['google', 'Google Gemini'],
];

const SUBAGENT_EXCLUDED_TOOLS = new Set(['delegate_agent', 'ask_question']);

export function CustomAgentManager({
  workspacePath,
  toolDefinitions = [],
  tools = [],
  onChanged,
  onSubViewChange,
}: {
  workspacePath?: string;
  toolDefinitions?: ToolMetadata[];
  tools?: string[];
  onChanged?: () => void;
  onSubViewChange?: (subView: SettingsSubView | null) => void;
}) {
  const [agents, setAgents] = useState<CustomAgent[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServer[]>([]);
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'disabled'>('all');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [formMode, setFormMode] = useState<'closed' | 'create' | 'edit'>('closed');
  const [editing, setEditing] = useState<CustomAgent | undefined>();

  const [slugDraft, setSlugDraft] = useState('');
  const [nameDraft, setNameDraft] = useState('');
  const [avatarDraft, setAvatarDraft] = useState('🤖');
  const [descDraft, setDescDraft] = useState('');
  const [promptDraft, setPromptDraft] = useState('');
  const [inheritModel, setInheritModel] = useState(true);
  const [providerDraft, setProviderDraft] = useState<ProviderKind>('openai-compatible');
  const [modelDraft, setModelDraft] = useState('gpt-4o-mini');
  const [baseUrlDraft, setBaseUrlDraft] = useState('');
  const [effortDraft, setEffortDraft] = useState<ReasoningEffort | ''>('');
  const [tempDraft, setTempDraft] = useState('');
  const [maxStepsDraft, setMaxStepsDraft] = useState('15');
  const [toolsDraft, setToolsDraft] = useState<string[]>([
    'read_file',
    'list_dir',
    'find_files',
    'search_text',
    'git_status_diff',
    'recall_memory',
  ]);
  const [allSkillsAllowed, setAllSkillsAllowed] = useState(true);
  const [skillsDraft, setSkillsDraft] = useState<string[]>([]);
  const [allMcpAllowed, setAllMcpAllowed] = useState(true);
  const [mcpDraft, setMcpDraft] = useState<string[]>([]);
  const [enabledDraft, setEnabledDraft] = useState(true);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [agentList, skillList, mcpList] = await Promise.all([
        listCustomAgents(workspacePath || undefined),
        listSkills({ workspacePath: workspacePath || undefined }),
        listMcpServers(workspacePath || undefined),
      ]);
      setAgents(agentList);
      setSkills(skillList);
      setMcpServers(mcpList);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载自定义 Agent 失败');
    } finally {
      setLoading(false);
    }
  }, [workspacePath]);

  useEffect(() => {
    void load();
  }, [load]);

  const availableTools = useMemo(() => {
    const names = Array.from(new Set([...toolDefinitions.map((d) => d.name), ...tools]));
    return names.filter((n) => !SUBAGENT_EXCLUDED_TOOLS.has(n));
  }, [toolDefinitions, tools]);

  useEffect(() => {
    if (!onSubViewChange) return;
    if (formMode === 'closed') {
      onSubViewChange(null);
    } else {
      onSubViewChange({
        title: formMode === 'edit' ? `编辑 @${editing?.slug ?? ''}` : '新建自定义 Agent',
        onBack: () => {
          setFormMode('closed');
          setEditing(undefined);
        },
      });
    }
  }, [formMode, editing?.slug, onSubViewChange]);

  useEffect(() => {
    return () => onSubViewChange?.(null);
  }, [onSubViewChange]);

  function openCreate(tpl?: AgentTemplate) {
    setFormMode('create');
    setEditing(undefined);
    setError('');
    setNotice('');
    setSlugDraft(tpl?.slug ?? '');
    setNameDraft(tpl?.name ?? '');
    setAvatarDraft(tpl?.avatar ?? '🤖');
    setDescDraft(tpl?.description ?? '');
    setPromptDraft(tpl?.systemPrompt ?? '');
    setInheritModel(true);
    setProviderDraft('openai-compatible');
    setModelDraft('gpt-4o-mini');
    setBaseUrlDraft('');
    setEffortDraft('');
    setTempDraft(tpl?.temperature !== undefined ? String(tpl.temperature) : '');
    setMaxStepsDraft(tpl?.maxSteps !== undefined ? String(tpl.maxSteps) : '15');
    setToolsDraft(tpl ? [...tpl.tools] : ['read_file', 'list_dir', 'find_files', 'search_text', 'git_status_diff', 'recall_memory']);
    setAllSkillsAllowed(true);
    setSkillsDraft([]);
    setAllMcpAllowed(true);
    setMcpDraft([]);
    setEnabledDraft(true);
  }

  function openEdit(agent: CustomAgent, duplicate = false) {
    setFormMode(duplicate ? 'create' : 'edit');
    setEditing(duplicate ? undefined : agent);
    setError('');
    setNotice('');
    setSlugDraft(duplicate ? `${agent.slug}-copy`.slice(0, 48) : agent.slug);
    setNameDraft(duplicate ? `${agent.name} 副本`.slice(0, 64) : agent.name);
    setAvatarDraft(agent.avatar ?? '🤖');
    setDescDraft(agent.description);
    setPromptDraft(agent.systemPrompt);
    const hasCustomModel = Boolean(agent.provider && agent.model);
    setInheritModel(!hasCustomModel);
    setProviderDraft(agent.provider ?? 'openai-compatible');
    setModelDraft(agent.model ?? 'gpt-4o-mini');
    setBaseUrlDraft(agent.baseUrl ?? '');
    setEffortDraft(agent.reasoningEffort ?? '');
    setTempDraft(agent.temperature !== undefined ? String(agent.temperature) : '');
    setMaxStepsDraft(agent.maxSteps !== undefined ? String(agent.maxSteps) : '15');
    setToolsDraft(agent.enabledTools.filter((t) => !SUBAGENT_EXCLUDED_TOOLS.has(t)));
    setAllSkillsAllowed(agent.enabledSkills === undefined);
    setSkillsDraft(agent.enabledSkills ?? []);
    setAllMcpAllowed(agent.enabledMcpServerIds === undefined);
    setMcpDraft(agent.enabledMcpServerIds ?? []);
    setEnabledDraft(agent.enabled);
  }

  function toggleItem(list: string[], setList: (next: string[]) => void, value: string) {
    setList(list.includes(value) ? list.filter((x) => x !== value) : [...list, value]);
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!slugDraft.trim() || !nameDraft.trim() || saving) return;

    const trimmedTemp = tempDraft.trim();
    const parsedTemp = trimmedTemp === '' ? null : Number(trimmedTemp);
    if (parsedTemp !== null && (!Number.isFinite(parsedTemp) || parsedTemp < 0 || parsedTemp > 2)) {
      setError('Temperature 需在 0 到 2 之间');
      return;
    }

    const trimmedSteps = maxStepsDraft.trim();
    const parsedSteps = trimmedSteps === '' ? null : Number(trimmedSteps);
    if (
      parsedSteps !== null
      && (!Number.isInteger(parsedSteps)
        || parsedSteps < MIN_PERSONAL_MAX_STEPS
        || parsedSteps > MAX_PERSONAL_MAX_STEPS)
    ) {
      setError(`最大步数需为 ${MIN_PERSONAL_MAX_STEPS} 到 ${MAX_PERSONAL_MAX_STEPS} 的整数`);
      return;
    }

    if (!inheritModel && !modelDraft.trim()) {
      setError('自定义模型时必须填写模型 ID');
      return;
    }

    setSaving(true);
    setError('');
    setNotice('');
    try {
      if (formMode === 'edit' && editing) {
        await updateCustomAgent(editing.id, {
          slug: slugDraft.trim().toLowerCase(),
          name: nameDraft.trim(),
          avatar: avatarDraft.trim() || null,
          description: descDraft.trim(),
          systemPrompt: promptDraft,
          provider: inheritModel ? null : providerDraft,
          model: inheritModel ? null : modelDraft.trim(),
          baseUrl: inheritModel || providerDraft === 'chatgpt-oauth' ? null : (baseUrlDraft.trim() || null),
          reasoningEffort: effortDraft || null,
          temperature: parsedTemp,
          maxSteps: parsedSteps,
          enabledTools: toolsDraft,
          enabledSkills: allSkillsAllowed ? null : skillsDraft,
          enabledMcpServerIds: allMcpAllowed ? null : mcpDraft,
          enabled: enabledDraft,
        });
        setNotice(`已更新自定义 Agent @${slugDraft.trim().toLowerCase()}`);
      } else {
        await createCustomAgent({
          slug: slugDraft.trim().toLowerCase(),
          name: nameDraft.trim(),
          avatar: avatarDraft.trim() || undefined,
          description: descDraft.trim(),
          systemPrompt: promptDraft,
          provider: inheritModel ? undefined : providerDraft,
          model: inheritModel ? undefined : modelDraft.trim(),
          baseUrl: inheritModel || providerDraft === 'chatgpt-oauth' ? undefined : (baseUrlDraft.trim() || undefined),
          reasoningEffort: effortDraft || undefined,
          temperature: parsedTemp ?? undefined,
          maxSteps: parsedSteps ?? undefined,
          enabledTools: toolsDraft,
          enabledSkills: allSkillsAllowed ? undefined : skillsDraft,
          enabledMcpServerIds: allMcpAllowed ? undefined : mcpDraft,
          enabled: enabledDraft,
        });
        setNotice(`已创建自定义 Agent @${slugDraft.trim().toLowerCase()}`);
      }
      setFormMode('closed');
      setEditing(undefined);
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存自定义 Agent 失败');
    } finally {
      setSaving(false);
    }
  }

  async function handleToggle(agent: CustomAgent) {
    setError('');
    try {
      await updateCustomAgent(agent.id, { enabled: !agent.enabled });
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '切换状态失败');
    }
  }

  async function handleDelete(agent: CustomAgent) {
    setError('');
    try {
      await deleteCustomAgent(agent.id);
      if (editing?.id === agent.id) {
        setFormMode('closed');
        setEditing(undefined);
      }
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除自定义 Agent 失败');
    }
  }

  const q = query.trim().toLowerCase();
  const matchedByQuery = q
    ? agents.filter(
        (a) =>
          a.slug.toLowerCase().includes(q) ||
          a.name.toLowerCase().includes(q) ||
          a.description.toLowerCase().includes(q) ||
          (a.model ?? '').toLowerCase().includes(q),
      )
    : agents;
  const enabledCount = matchedByQuery.filter((a) => a.enabled).length;
  const disabledCount = matchedByQuery.length - enabledCount;
  const visibleAgents = matchedByQuery.filter((a) => {
    if (statusFilter === 'enabled') return a.enabled;
    if (statusFilter === 'disabled') return !a.enabled;
    return true;
  });

  return (
    <div className="fields">
      {formMode === 'closed' && (
        <>
          <p className="text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
            自定义 Agent 既可以作为个人助手的<strong>子智能体</strong>（由主助手通过 <code>delegate_agent</code> 自动分派），也可以在聊天框以 <code>@slug</code> 开头直接召唤独立执行（例如 <code>@reviewer 帮我检查这次 diff</code>）。
          </p>

          <FilterPillBar
            query={query}
            onQueryChange={setQuery}
            searchPlaceholder="搜索 Agent 名称、@slug、简介或模型..."
            searchAriaLabel="搜索自定义 Agent"
            clearAriaLabel="清除 Agent 搜索"
            filterAriaLabel="Agent 状态筛选"
            activeFilter={statusFilter}
            onFilterChange={setStatusFilter}
            pills={[
              { value: 'all', label: '全部', count: matchedByQuery.length },
              { value: 'enabled', label: '已启用', count: enabledCount },
              { value: 'disabled', label: '已停用', count: disabledCount },
            ]}
            actions={
              <button
                type="button"
                className="btn-primary"
                onClick={() => openCreate()}
              >
                <Plus size={14} />
                <span>新建自定义 Agent</span>
              </button>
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

      {formMode !== 'closed' && (
        <form className="settings-card" onSubmit={(e) => void handleSave(e)}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-[13px] text-[var(--ink-primary)]">
              {formMode === 'edit' ? `编辑 @${editing?.slug}` : '新建自定义 Agent'}
            </strong>
            {formMode === 'create' && (
              <div className="flex flex-wrap items-center gap-1">
                <span className="inline-flex items-center gap-1 text-[11px] text-[var(--ink-muted)]">
                  <Sparkles size={11} />
                  <span>模板：</span>
                </span>
                {AGENT_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.slug}
                    type="button"
                    className="h-[26px] max-w-[170px] rounded-full border border-border bg-canvas px-[9px] text-[12px] text-ink-secondary hover:bg-subtle hover:text-ink-primary"
                    onClick={() => openCreate(tpl)}
                  >
                    <span>{tpl.avatar}</span>
                    <span>{tpl.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[90px_1fr_1fr]">
            <label>
              头像
              <input
                maxLength={128}
                value={avatarDraft}
                onChange={(e) => setAvatarDraft(e.target.value)}
                placeholder="🤖"
              />
            </label>
            <label>
              名称
              <input
                required
                maxLength={64}
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                placeholder="如 代码审查专家"
              />
            </label>
            <label>
              召唤标识 Slug（不可为 personal/codex/agy）
              <input
                required
                pattern="^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$"
                value={slugDraft}
                onChange={(e) => setSlugDraft(e.target.value.toLowerCase())}
                placeholder="如 reviewer"
              />
            </label>
          </div>

          <label>
            职责简介（主助手据此判断是否委派给它）
            <input
              maxLength={400}
              value={descDraft}
              onChange={(e) => setDescDraft(e.target.value)}
              placeholder="描述该 Agent 擅长处理的任务类型..."
            />
          </label>

          <label>
            系统提示词
            <textarea
              rows={4}
              value={promptDraft}
              onChange={(e) => setPromptDraft(e.target.value)}
              placeholder="定义该子 Agent 的角色定位、工作流程与输出标准..."
            />
          </label>

          <div className="rounded-lg border border-border bg-subtle p-2.5">
            <label className="check">
              <input
                type="checkbox"
                checked={inheritModel}
                onChange={(e) => setInheritModel(e.target.checked)}
              />
              <span className="font-medium text-ink-primary">
                默认继承当前房间人设的 Provider 与模型
              </span>
            </label>

            {!inheritModel && (
              <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label>
                  服务商
                  <select
                    value={providerDraft}
                    onChange={(e) => setProviderDraft(e.target.value as ProviderKind)}
                  >
                    {PROVIDER_LABELS.map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  模型 ID
                  <input
                    required
                    value={modelDraft}
                    onChange={(e) => setModelDraft(e.target.value)}
                    placeholder="如 gpt-4o-mini / claude-sonnet-4-5"
                  />
                </label>
                {providerDraft !== 'chatgpt-oauth' && (
                  <label className="sm:col-span-2">
                    自定义 Base URL（可选）
                    <input
                      type="url"
                      value={baseUrlDraft}
                      onChange={(e) => setBaseUrlDraft(e.target.value)}
                      placeholder="留空则沿用服务商设置"
                    />
                  </label>
                )}
              </div>
            )}

            <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <label>
                思考强度
                <select
                  value={effortDraft}
                  onChange={(e) => setEffortDraft(e.target.value as ReasoningEffort | '')}
                >
                  {REASONING_EFFORT_OPTIONS.map((opt) => (
                    <option key={opt.value || 'inherit'} value={opt.value}>
                      {opt.value ? opt.label : '默认 / 继承'}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Temperature (0-2)
                <input
                  type="number"
                  min={0}
                  max={2}
                  step={0.1}
                  placeholder="默认"
                  value={tempDraft}
                  onChange={(e) => setTempDraft(e.target.value)}
                />
              </label>
              <label>
                最大步数 (1-50)
                <input
                  type="number"
                  min={MIN_PERSONAL_MAX_STEPS}
                  max={MAX_PERSONAL_MAX_STEPS}
                  step={1}
                  placeholder={`默认 ${DEFAULT_PERSONAL_MAX_STEPS}`}
                  value={maxStepsDraft}
                  onChange={(e) => setMaxStepsDraft(e.target.value)}
                />
              </label>
            </div>
          </div>

          <ToolPermissionGroups
            title="允许使用的本地工具"
            allToolNames={availableTools}
            enabledTools={toolsDraft}
            toolDefinitions={toolDefinitions}
            onChange={setToolsDraft}
          />

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="rounded-lg border border-border p-2.5">
              <label className="check">
                <input
                  type="checkbox"
                  checked={allSkillsAllowed}
                  onChange={(e) => setAllSkillsAllowed(e.target.checked)}
                />
                <span className="text-[12.5px] font-medium text-ink-primary">
                  可用全部已启用技能 ({skills.filter((s) => s.enabled).length})
                </span>
              </label>
              {!allSkillsAllowed && (
                <div className="mt-2 grid max-h-32 gap-1 overflow-y-auto">
                  {skills.map((s) => (
                    <label key={s.id} className="check text-[12px]">
                      <input
                        type="checkbox"
                        checked={skillsDraft.includes(s.slug)}
                        onChange={() => toggleItem(skillsDraft, setSkillsDraft, s.slug)}
                      />
                      <span>
                        /{s.slug} · {s.name}
                      </span>
                    </label>
                  ))}
                  {skills.length === 0 && <span className="text-[11px] text-ink-muted">暂无技能</span>}
                </div>
              )}
            </div>

            <div className="rounded-lg border border-border p-2.5">
              <label className="check">
                <input
                  type="checkbox"
                  checked={allMcpAllowed}
                  onChange={(e) => setAllMcpAllowed(e.target.checked)}
                />
                <span className="text-[12.5px] font-medium text-ink-primary">
                  可用全部已启用 MCP ({mcpServers.filter((m) => m.enabled).length})
                </span>
              </label>
              {!allMcpAllowed && (
                <div className="mt-2 grid max-h-32 gap-1 overflow-y-auto">
                  {mcpServers.map((m) => (
                    <label key={m.id} className="check text-[12px]">
                      <input
                        type="checkbox"
                        checked={mcpDraft.includes(m.id)}
                        onChange={() => toggleItem(mcpDraft, setMcpDraft, m.id)}
                      />
                      <span>
                        {m.slug} · {m.name}
                      </span>
                    </label>
                  ))}
                  {mcpServers.length === 0 && (
                    <span className="text-[11px] text-ink-muted">暂无 MCP 服务</span>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="check">
              <input
                type="checkbox"
                checked={enabledDraft}
                onChange={(e) => setEnabledDraft(e.target.checked)}
              />
              <span>启用此自定义 Agent</span>
            </label>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setFormMode('closed');
                  setEditing(undefined);
                }}
              >
                取消
              </button>
              <button type="submit" className="btn-primary" disabled={saving}>
                {saving ? '保存中...' : '保存 Agent'}
              </button>
            </div>
          </div>
        </form>
      )}

      {formMode === 'closed' && (
        loading ? (
          <p className="muted text-[12.5px]">正在加载自定义 Agent...</p>
        ) : visibleAgents.length === 0 ? (
          <div className="settings-card items-center py-6 text-center text-[12.5px] text-[var(--ink-muted)]">
            {agents.length === 0
              ? '尚未创建自定义 Agent。点击右上角「新建自定义 Agent」或从模板快速创建。'
              : '没有符合当前筛选条件的自定义 Agent。'}
          </div>
        ) : (
          <div className="grid gap-2.5">
            {visibleAgents.map((agent) => {
            const isPlugin = agent.source === 'plugin';
            return (
            <section key={agent.id} className="settings-card">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[16px]" aria-hidden="true">
                      {agent.avatar || <Bot size={15} />}
                    </span>
                    <strong className="text-[13.5px] text-[var(--ink-primary)]">{agent.name}</strong>
                    <code className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[11.5px] font-semibold text-[var(--accent-ink)]">
                      @{agent.slug}
                    </code>
                    {isPlugin && (
                      <span className="status-pill">插件 · {agent.pluginName ?? agent.pluginId}</span>
                    )}
                    <span className="status-pill">
                      {agent.provider && agent.model
                        ? `${agent.provider} · ${agent.model}`
                        : agent.modelProfile === 'utility'
                          ? '辅助 AI 模型档位'
                          : '继承主助手模型'}
                    </span>
                    <span className="status-pill">{agent.enabledTools.length} 个工具</span>
                    {agent.conflictReason && (
                      <span className="status-pill text-[var(--danger)]">冲突暂停</span>
                    )}
                    {!agent.enabled && !agent.conflictReason && (
                      <span className="status-pill">已停用</span>
                    )}
                  </div>
                  {agent.conflictReason && (
                    <p className="mt-1 text-[11.5px] text-[var(--danger)]">
                      {agent.conflictReason}
                    </p>
                  )}
                  {agent.description && (
                    <p className="mt-1 text-[12px] text-[var(--ink-secondary)]">
                      {agent.description}
                    </p>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {isPlugin ? (
                    <span className="status-pill">由插件管理</span>
                  ) : (
                  <>
                  <button
                    type="button"
                    className="btn-secondary px-2 py-1 text-[11.5px]"
                    onClick={() => void handleToggle(agent)}
                  >
                    {agent.enabled ? '停用' : '启用'}
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="复制新建"
                    aria-label={`复制 ${agent.name}`}
                    onClick={() => openEdit(agent, true)}
                  >
                    <Copy size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="编辑"
                    aria-label={`编辑 ${agent.name}`}
                    onClick={() => openEdit(agent, false)}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn text-[var(--danger)]"
                    title="删除"
                    aria-label={`删除 ${agent.name}`}
                    onClick={() => void handleDelete(agent)}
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
