import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Copy, Plus, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import {
  DEFAULT_PERSONAL_MAX_STEPS,
  DEFAULT_PERSONAL_TOOLS,
  MAX_PERSONAL_MAX_STEPS,
  MIN_PERSONAL_MAX_STEPS,
  type CustomAgent,
  type McpServer,
  type Persona,
  type ProviderKind,
  type ProviderModelOption,
  type ReasoningEffort,
  type SiwcAuthStatus,
  type SiwcModel,
  type Skill,
  type ToolMetadata,
} from '@l2y/shared';
import {
  createPersona,
  deletePersona,
  getCachedSiwcModels,
  getCachedSiwcStatus,
  getPersonalModels,
  getSiwcStatus,
  listCustomAgents,
  listMcpServers,
  listSiwcModels,
  listSkills,
  updatePersona,
} from '../api/client.js';
import { REASONING_EFFORT_OPTIONS } from '../reasoning.js';
import { Avatar } from './Avatar.js';
import { ToolPermissionGroups } from './settings/ToolPermissionGroups.js';

const providerLabels: ReadonlyArray<[ProviderKind, string]> = [
  ['chatgpt-oauth', 'ChatGPT 订阅 (OAuth)'],
  ['openai-compatible', 'OpenAI 兼容接口 (openai-compatible)'],
  ['openai', 'OpenAI API (openai)'],
  ['anthropic', 'Anthropic (anthropic)'],
  ['google', 'Google Gemini (google)'],
];

interface PersonaTemplate {
  id: string;
  label: string;
  name: string;
  avatar: string;
  systemPrompt: string;
  temperature?: number;
  maxSteps?: number;
  tools: string[];
}

const PERSONA_TEMPLATES: ReadonlyArray<PersonaTemplate> = [
  {
    id: 'general',
    label: '全能助手',
    name: '全能助手',
    avatar: '✨',
    systemPrompt:
      '你是主人的全能个人助手。清晰、诚实、有条理地协助日常思考、写作与本地工作区任务；善用长期记忆记录重要偏好，遇到关键分歧时用 ask_question 确认。',
    maxSteps: 20,
    tools: [...DEFAULT_PERSONAL_TOOLS],
  },
  {
    id: 'architect',
    label: '代码架构师',
    name: '架构师',
    avatar: '🛠️',
    systemPrompt:
      '你是主人的本地工程架构师。分析代码库时先通过 find_files、search_text、read_file 掌握上下文，局部改动优先使用 edit_file，并主动把大型编码或批量重构交给 @codex 或 @agy 协同。',
    temperature: 0.2,
    maxSteps: 30,
    tools: [...DEFAULT_PERSONAL_TOOLS],
  },
  {
    id: 'writer',
    label: '写作与润色',
    name: '文字助手',
    avatar: '✍️',
    systemPrompt:
      '你是主人的写作与表达顾问。擅长结构梳理、技术文档撰稿、措辞润色与多语言翻译，注重简洁、准确与可读性。',
    temperature: 0.7,
    maxSteps: 12,
    tools: ['read_file', 'ask_question', 'remember', 'recall_memory', 'forget_memory'],
  },
  {
    id: 'reviewer',
    label: '冷静审查员',
    name: '代码审查员',
    avatar: '🔍',
    systemPrompt:
      '你是严谨的代码与方案审查员。仅使用只读工具检查 diff、边界条件、安全隐患与测试覆盖，指出具体文件与行号，给出可执行的改进建议。',
    temperature: 0.1,
    maxSteps: 25,
    tools: [
      'read_file',
      'list_dir',
      'find_files',
      'search_text',
      'git_status_diff',
      'ask_question',
      'recall_memory',
    ],
  },
];

export interface PersonaOptions {
  personas: Persona[];
  currentId?: string;
  initialPersonaId?: string;
  defaultId: string;
  workspacePath?: string;
  tools: string[];
  toolDefinitions?: ToolMetadata[];
  onSave: (persona: Persona, useHere: boolean, makeDefault: boolean) => Promise<void>;
  onDelete?: (id: string, fallbackPersonaId: string) => void;
}

export function PersonaEditor({
  personas,
  currentId,
  initialPersonaId,
  defaultId,
  workspacePath,
  tools,
  toolDefinitions = [],
  onSave,
  onDelete,
}: PersonaOptions) {
  const [selected, setSelected] = useState(initialPersonaId || currentId || defaultId);
  const persona = personas.find((p) => p.id === selected);

  const [nameDraft, setNameDraft] = useState(persona?.name ?? '');
  const [avatarDraft, setAvatarDraft] = useState(persona?.avatar ?? '🐱');
  const [promptDraft, setPromptDraft] = useState(persona?.systemPrompt ?? '');
  const [providerDraft, setProviderDraft] = useState<ProviderKind>(
    persona?.provider ?? 'openai-compatible',
  );
  const [modelDraft, setModelDraft] = useState(persona?.model ?? 'gpt-4o-mini');
  const [baseUrlDraft, setBaseUrlDraft] = useState(persona?.baseUrl ?? '');
  const [effortDraft, setEffortDraft] = useState<ReasoningEffort | ''>(
    persona?.reasoningEffort ?? '',
  );
  const [tempDraft, setTempDraft] = useState(
    persona?.temperature !== undefined ? String(persona.temperature) : '',
  );
  const [maxStepsDraft, setMaxStepsDraft] = useState(
    persona?.maxSteps !== undefined ? String(persona.maxSteps) : '',
  );
  const [enabledToolsDraft, setEnabledToolsDraft] = useState<string[]>(
    persona?.enabledTools ?? [...DEFAULT_PERSONAL_TOOLS],
  );
  const [allSkillsAllowed, setAllSkillsAllowed] = useState(persona?.enabledSkills === undefined);
  const [enabledSkillsDraft, setEnabledSkillsDraft] = useState<string[]>(
    persona?.enabledSkills ?? [],
  );
  const [allMcpAllowed, setAllMcpAllowed] = useState(persona?.enabledMcpServerIds === undefined);
  const [enabledMcpDraft, setEnabledMcpDraft] = useState<string[]>(
    persona?.enabledMcpServerIds ?? [],
  );
  const [allAgentsAllowed, setAllAgentsAllowed] = useState(persona?.enabledAgentIds === undefined);
  const [enabledAgentsDraft, setEnabledAgentsDraft] = useState<string[]>(
    persona?.enabledAgentIds ?? [],
  );
  const [availableSkills, setAvailableSkills] = useState<Skill[]>([]);
  const [availableMcpServers, setAvailableMcpServers] = useState<McpServer[]>([]);
  const [availableCustomAgents, setAvailableCustomAgents] = useState<CustomAgent[]>([]);
  const [useHereDraft, setUseHereDraft] = useState(Boolean(currentId));
  const [makeDefaultDraft, setMakeDefaultDraft] = useState(!currentId || selected === defaultId);

  const initialSiwcStatus = getCachedSiwcStatus();
  const [siwcStatus, setSiwcStatus] = useState<SiwcAuthStatus | null>(initialSiwcStatus);
  const [siwcModels, setSiwcModels] = useState<SiwcModel[]>(() =>
    initialSiwcStatus?.connected ? getCachedSiwcModels(initialSiwcStatus.activeProfileId) : [],
  );
  const [siwcLoading, setSiwcLoading] = useState(false);
  const [siwcError, setSiwcError] = useState('');

  const [fetchedModels, setFetchedModels] = useState<ProviderModelOption[]>([]);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelHint, setModelHint] = useState('');

  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState('');

  const savedChatgptModelRef = useRef<string | null>(null);
  savedChatgptModelRef.current =
    persona && persona.provider === 'chatgpt-oauth' ? persona.model : null;

  const syncFromPersona = useCallback(
    (target: Persona | undefined, targetKey: string) => {
      setConfirmDelete(false);
      setError('');
      setModelHint('');
      setFetchedModels([]);
      if (target) {
        setNameDraft(target.name);
        setAvatarDraft(target.avatar ?? '🐱');
        setPromptDraft(target.systemPrompt);
        setProviderDraft(target.provider);
        setModelDraft(target.model);
        setBaseUrlDraft(target.baseUrl ?? '');
        setEffortDraft(target.reasoningEffort ?? '');
        setTempDraft(target.temperature !== undefined ? String(target.temperature) : '');
        setMaxStepsDraft(target.maxSteps !== undefined ? String(target.maxSteps) : '');
        setEnabledToolsDraft(target.enabledTools);
        setAllSkillsAllowed(target.enabledSkills === undefined);
        setEnabledSkillsDraft(target.enabledSkills ?? []);
        setAllMcpAllowed(target.enabledMcpServerIds === undefined);
        setEnabledMcpDraft(target.enabledMcpServerIds ?? []);
        setAllAgentsAllowed(target.enabledAgentIds === undefined);
        setEnabledAgentsDraft(target.enabledAgentIds ?? []);
        setUseHereDraft(Boolean(currentId));
        setMakeDefaultDraft(target.id === defaultId);
      } else if (targetKey === 'new') {
        setNameDraft('');
        setAvatarDraft('🐱');
        setPromptDraft('');
        setProviderDraft('openai-compatible');
        setModelDraft('gpt-4o-mini');
        setBaseUrlDraft('');
        setEffortDraft('');
        setTempDraft('');
        setMaxStepsDraft('');
        setEnabledToolsDraft(tools.length > 0 ? [...tools] : [...DEFAULT_PERSONAL_TOOLS]);
        setAllSkillsAllowed(true);
        setEnabledSkillsDraft([]);
        setAllMcpAllowed(true);
        setEnabledMcpDraft([]);
        setAllAgentsAllowed(true);
        setEnabledAgentsDraft([]);
        setUseHereDraft(Boolean(currentId));
        setMakeDefaultDraft(!currentId);
      }
    },
    [currentId, defaultId, tools],
  );

  useEffect(() => {
    if (initialPersonaId && personas.some((p) => p.id === initialPersonaId)) {
      setSelected(initialPersonaId);
    }
  }, [initialPersonaId, personas]);

  useEffect(() => {
    if (selected === 'new') return;
    const match = personas.find((p) => p.id === selected);
    if (match) {
      syncFromPersona(match, selected);
    } else if (personas.length > 0) {
      const fallback = personas.find((p) => p.id === (currentId || defaultId)) ?? personas[0];
      setSelected(fallback.id);
    }
  }, [selected, personas, currentId, defaultId, syncFromPersona]);

  const loadSiwcData = useCallback(async (force = false) => {
    setSiwcLoading(true);
    setSiwcError('');
    try {
      const status = await getSiwcStatus();
      setSiwcStatus(status);
      if (status.connected && status.sharingEnabled) {
        const list = await listSiwcModels(status.activeProfileId ?? undefined, { force });
        setSiwcModels(list);
        if (list.length > 0) {
          setModelDraft((current) => {
            if (current && list.some((item) => item.slug === current)) return current;
            if (current && savedChatgptModelRef.current === current) return current;
            return list[0].slug;
          });
        }
      } else {
        setSiwcModels([]);
      }
    } catch (err) {
      setSiwcModels([]);
      setSiwcError(err instanceof Error ? err.message : '加载 ChatGPT 模型列表失败');
    } finally {
      setSiwcLoading(false);
    }
  }, []);

  useEffect(() => {
    if (providerDraft === 'chatgpt-oauth') {
      void loadSiwcData();
    }
  }, [providerDraft, loadSiwcData]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      listSkills({ workspacePath: workspacePath || undefined }).catch(() => []),
      listMcpServers().catch(() => []),
      listCustomAgents().catch(() => []),
    ]).then(([skillList, mcpList, agentList]) => {
      if (cancelled) return;
      setAvailableSkills(skillList);
      setAvailableMcpServers(mcpList);
      setAvailableCustomAgents(agentList);
    });
    return () => {
      cancelled = true;
    };
  }, [workspacePath]);

  async function handleFetchPersonalModels() {
    if (fetchingModels) return;
    setFetchingModels(true);
    setModelHint('');
    setError('');
    try {
      const res = await getPersonalModels({
        provider: providerDraft,
        baseUrl: baseUrlDraft.trim() || undefined,
      });
      setFetchedModels(res.models);
      if (res.warning) {
        setModelHint(res.warning);
      } else if (res.models.length > 0) {
        setModelHint(
          res.source === 'live'
            ? `已从接口获取 ${res.models.length} 个可用模型`
            : `已加载 ${res.models.length} 个推荐模型`,
        );
      } else {
        setModelHint('未返回可用模型');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '拉取模型列表失败');
    } finally {
      setFetchingModels(false);
    }
  }

  function startNewBlank() {
    setSelected('new');
    syncFromPersona(undefined, 'new');
  }

  function handleDuplicate() {
    if (!persona) return;
    setSelected('new');
    setConfirmDelete(false);
    setError('');
    setNameDraft(`${persona.name} 副本`.slice(0, 64));
    setAvatarDraft(persona.avatar ?? '🐱');
    setPromptDraft(persona.systemPrompt);
    setProviderDraft(persona.provider);
    setModelDraft(persona.model);
    setBaseUrlDraft(persona.baseUrl ?? '');
    setEffortDraft(persona.reasoningEffort ?? '');
    setTempDraft(persona.temperature !== undefined ? String(persona.temperature) : '');
    setMaxStepsDraft(persona.maxSteps !== undefined ? String(persona.maxSteps) : '');
    setEnabledToolsDraft([...persona.enabledTools]);
    setAllSkillsAllowed(persona.enabledSkills === undefined);
    setEnabledSkillsDraft([...(persona.enabledSkills ?? [])]);
    setAllMcpAllowed(persona.enabledMcpServerIds === undefined);
    setEnabledMcpDraft([...(persona.enabledMcpServerIds ?? [])]);
    setAllAgentsAllowed(persona.enabledAgentIds === undefined);
    setEnabledAgentsDraft([...(persona.enabledAgentIds ?? [])]);
    setUseHereDraft(Boolean(currentId));
    setMakeDefaultDraft(false);
  }

  function applyTemplate(tpl: PersonaTemplate) {
    setNameDraft(tpl.name);
    setAvatarDraft(tpl.avatar);
    setPromptDraft(tpl.systemPrompt);
    setTempDraft(tpl.temperature !== undefined ? String(tpl.temperature) : '');
    setMaxStepsDraft(tpl.maxSteps !== undefined ? String(tpl.maxSteps) : '');
    setEnabledToolsDraft([...tpl.tools]);
  }

  function toggleScopeItem(list: string[], setList: (next: string[]) => void, value: string) {
    setList(list.includes(value) ? list.filter((item) => item !== value) : [...list, value]);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedName = nameDraft.trim();
    const trimmedModel = modelDraft.trim();
    if (!trimmedName || !trimmedModel) return;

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
      setError(`最大工具步数需为 ${MIN_PERSONAL_MAX_STEPS} 到 ${MAX_PERSONAL_MAX_STEPS} 的整数`);
      return;
    }

    setSaving(true);
    setError('');
    try {
      const saved = persona
        ? await updatePersona(persona.id, {
            name: trimmedName,
            avatar: avatarDraft.trim(),
            systemPrompt: promptDraft,
            provider: providerDraft,
            model: trimmedModel,
            baseUrl: providerDraft === 'chatgpt-oauth' ? '' : baseUrlDraft.trim(),
            reasoningEffort: effortDraft,
            temperature: parsedTemp,
            maxSteps: parsedSteps,
            enabledTools: enabledToolsDraft,
            enabledSkills: allSkillsAllowed ? null : enabledSkillsDraft,
            enabledMcpServerIds: allMcpAllowed ? null : enabledMcpDraft,
            enabledAgentIds: allAgentsAllowed ? null : enabledAgentsDraft,
          })
        : await createPersona({
            name: trimmedName,
            avatar: avatarDraft.trim() || undefined,
            systemPrompt: promptDraft,
            provider: providerDraft,
            model: trimmedModel,
            baseUrl: providerDraft === 'chatgpt-oauth' ? undefined : baseUrlDraft.trim() || undefined,
            reasoningEffort: effortDraft || undefined,
            temperature: parsedTemp ?? undefined,
            maxSteps: parsedSteps ?? undefined,
            enabledTools: enabledToolsDraft,
            enabledSkills: allSkillsAllowed ? undefined : enabledSkillsDraft,
            enabledMcpServerIds: allMcpAllowed ? undefined : enabledMcpDraft,
            enabledAgentIds: allAgentsAllowed ? undefined : enabledAgentsDraft,
          });
      setSelected(saved.id);
      await onSave(saved, useHereDraft, makeDefaultDraft);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!persona || deleting) return;
    setDeleting(true);
    setError('');
    try {
      const res = await deletePersona(persona.id);
      setConfirmDelete(false);
      setSelected(res.fallbackPersonaId);
      onDelete?.(persona.id, res.fallbackPersonaId);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setDeleting(false);
    }
  }

  const previewPersona: Persona = {
    id: persona?.id ?? 'new',
    name: nameDraft || '新建人设',
    avatar: avatarDraft,
    systemPrompt: promptDraft,
    provider: providerDraft,
    model: modelDraft,
    enabledTools: enabledToolsDraft,
    createdAt: persona?.createdAt ?? 0,
    updatedAt: persona?.updatedAt ?? 0,
  };

  const allToolNames = useMemo(
    () =>
      Array.from(
        new Set([
          ...toolDefinitions.map((d) => d.name),
          ...tools,
          ...(persona?.enabledTools ?? []),
        ]),
      ),
    [toolDefinitions, tools, persona?.enabledTools],
  );

  const canDelete = Boolean(
    persona && persona.id !== 'default-personal' && persona.id !== defaultId,
  );

  return (
    <div className="fields">
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="选择人设"
          className="!mt-0 min-w-[180px] flex-1"
          value={selected}
          onChange={(e) => {
            const val = e.target.value;
            setSelected(val);
            if (val === 'new') syncFromPersona(undefined, 'new');
          }}
        >
          {personas.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.id === defaultId ? '（默认）' : ''}
            </option>
          ))}
          {!persona && <option value="new">新建人设</option>}
        </select>

        {persona && (
          <button
            type="button"
            className="btn-secondary shrink-0"
            title="基于当前人设复制新建"
            onClick={handleDuplicate}
          >
            <Copy size={14} />
            <span>复制</span>
          </button>
        )}

        <button
          type="button"
          className="btn-secondary shrink-0"
          onClick={startNewBlank}
        >
          <Plus size={14} />
          <span>新建人设</span>
        </button>
      </div>

      {!persona && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-[11.5px] text-[var(--ink-muted)]">
            <Sparkles size={12} />
            <span>预设模板：</span>
          </span>
          {PERSONA_TEMPLATES.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              className="recent-ws-chip"
              onClick={() => applyTemplate(tpl)}
            >
              <span>{tpl.avatar}</span>
              <span>{tpl.label}</span>
            </button>
          ))}
        </div>
      )}

      <form className="fields" onSubmit={(e) => void save(e)}>
        <div className="flex items-end gap-3">
          <Avatar persona={previewPersona} size={46} />
          <div className="grid flex-1 grid-cols-1 gap-3 sm:grid-cols-[120px_1fr]">
            <label>
              头像
              <input
                name="avatar"
                maxLength={128}
                value={avatarDraft}
                onChange={(e) => setAvatarDraft(e.target.value)}
                placeholder="🐱 或图片链接"
              />
            </label>
            <label>
              名称
              <input
                name="name"
                required
                maxLength={64}
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                placeholder="给助手起个名字"
              />
            </label>
          </div>
        </div>

        <label>
          系统提示词
          <textarea
            name="prompt"
            rows={3}
            value={promptDraft}
            onChange={(e) => setPromptDraft(e.target.value)}
            placeholder="定义助手性格、职责边界与回答风格..."
          />
        </label>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label>
            服务商
            <select
              name="provider"
              value={providerDraft}
              onChange={(e) => {
                const nextProvider = e.target.value as ProviderKind;
                setProviderDraft(nextProvider);
                setFetchedModels([]);
                setModelHint('');
                if (nextProvider === 'chatgpt-oauth') {
                  if (siwcModels.length > 0 && !siwcModels.some((m) => m.slug === modelDraft)) {
                    setModelDraft(siwcModels[0].slug);
                  } else if (!modelDraft || modelDraft === 'gpt-4o-mini') {
                    setModelDraft('gpt-5');
                  }
                }
              }}
            >
              {providerLabels.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            模型
            {providerDraft === 'chatgpt-oauth' && siwcModels.length > 0 ? (
              <div className="flex items-center gap-1.5">
                <select
                  name="model"
                  className="!mt-0 flex-1"
                  value={modelDraft}
                  onChange={(e) => setModelDraft(e.target.value)}
                >
                  {modelDraft &&
                    !siwcModels.some((item) => item.slug === modelDraft) && (
                      <option value={modelDraft}>{modelDraft}（当前）</option>
                    )}
                  {siwcModels.map((item) => (
                    <option key={item.slug} value={item.slug}>
                      {item.displayName} ({item.slug})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn-secondary shrink-0 px-2.5"
                  title="刷新 ChatGPT 模型"
                  aria-label="刷新 ChatGPT 模型"
                  disabled={siwcLoading}
                  onClick={() => void loadSiwcData(true)}
                >
                  <RefreshCw size={13} />
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-1.5">
                <input
                  name="model"
                  className="!mt-0 flex-1"
                  list="personal-model-suggestions"
                  required
                  value={modelDraft}
                  onChange={(e) => setModelDraft(e.target.value)}
                  placeholder="输入或拉取模型 ID"
                />
                <datalist id="personal-model-suggestions">
                  {fetchedModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name !== m.id ? m.name : undefined}
                    </option>
                  ))}
                </datalist>
                <button
                  type="button"
                  className="btn-secondary shrink-0 px-2.5"
                  title="拉取可用/推荐模型列表"
                  aria-label="拉取可用模型列表"
                  disabled={fetchingModels}
                  onClick={() => void handleFetchPersonalModels()}
                >
                  <RefreshCw size={13} className={fetchingModels ? 'animate-spin' : ''} />
                </button>
              </div>
            )}
          </label>
        </div>

        {modelHint && <p className="muted text-[12px]">{modelHint}</p>}

        {providerDraft === 'chatgpt-oauth' ? (
          siwcStatus && (!siwcStatus.connected || !siwcStatus.sharingEnabled) ? (
            <p className="rounded-lg border border-[var(--warn-border)] bg-[var(--warn-soft)] px-3 py-2 text-[12.5px] text-[var(--ink-primary)]">
              尚未完成 ChatGPT 订阅授权，请先切换到「接口与模型」标签页点击 Continue with ChatGPT 登录。
            </p>
          ) : siwcError ? (
            <p role="alert" className="text-[12.5px]">
              {siwcError}
            </p>
          ) : null
        ) : (
          <label>
            自定义 Base URL
            <input
              name="url"
              type="url"
              placeholder="可选，留空则沿用服务商设置"
              value={baseUrlDraft}
              onChange={(e) => setBaseUrlDraft(e.target.value)}
            />
          </label>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label>
            思考强度
            <select
              name="reasoningEffort"
              value={effortDraft}
              onChange={(e) => setEffortDraft(e.target.value as ReasoningEffort | '')}
            >
              {REASONING_EFFORT_OPTIONS.map((opt) => (
                <option key={opt.value || 'default'} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label>
            Temperature (0-2)
            <input
              name="temperature"
              type="number"
              min={0}
              max={2}
              step={0.1}
              disabled={providerDraft === 'chatgpt-oauth'}
              title={
                providerDraft === 'chatgpt-oauth'
                  ? 'ChatGPT OAuth Responses API 不支持自定义 Temperature'
                  : '采样温度（留空使用模型默认）'
              }
              placeholder={providerDraft === 'chatgpt-oauth' ? 'OAuth 不支持' : '默认'}
              value={providerDraft === 'chatgpt-oauth' ? '' : tempDraft}
              onChange={(e) => setTempDraft(e.target.value)}
            />
          </label>

          <label>
            最大工具步数 (1-50)
            <input
              name="maxSteps"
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

        <div className="border-t border-[var(--border-subtle)] pt-3">
          <ToolPermissionGroups
            title="能力与本地工具"
            allToolNames={allToolNames}
            enabledTools={enabledToolsDraft}
            toolDefinitions={toolDefinitions}
            onChange={setEnabledToolsDraft}
          />
        </div>

        {(availableSkills.length > 0 || availableMcpServers.length > 0 || availableCustomAgents.length > 0) && (
          <details className="settings-card">
            <summary className="flex items-center justify-between text-[13px] font-semibold text-[var(--ink-primary)]">
              <span>扩展能力范围（Skills / MCP / 自定义 Agent）</span>
              <span className="text-[11.5px] font-normal text-[var(--ink-muted)]">
                默认继承全部已启用项
              </span>
            </summary>

            <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="rounded-lg border border-[var(--border-subtle)] p-2.5">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={allSkillsAllowed}
                    onChange={(e) => setAllSkillsAllowed(e.target.checked)}
                  />
                  <span className="text-[12px] font-medium text-[var(--ink-primary)]">
                    全部技能 ({availableSkills.filter((s) => s.enabled).length})
                  </span>
                </label>
                {!allSkillsAllowed && (
                  <div className="mt-2 grid max-h-32 gap-1 overflow-y-auto">
                    {availableSkills.map((s) => (
                      <label key={s.id} className="check text-[11.5px]">
                        <input
                          type="checkbox"
                          checked={enabledSkillsDraft.includes(s.slug)}
                          onChange={() => toggleScopeItem(enabledSkillsDraft, setEnabledSkillsDraft, s.slug)}
                        />
                        <span className="truncate">/{s.slug}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-[var(--border-subtle)] p-2.5">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={allMcpAllowed}
                    onChange={(e) => setAllMcpAllowed(e.target.checked)}
                  />
                  <span className="text-[12px] font-medium text-[var(--ink-primary)]">
                    全部 MCP ({availableMcpServers.filter((m) => m.enabled).length})
                  </span>
                </label>
                {!allMcpAllowed && (
                  <div className="mt-2 grid max-h-32 gap-1 overflow-y-auto">
                    {availableMcpServers.map((m) => (
                      <label key={m.id} className="check text-[11.5px]">
                        <input
                          type="checkbox"
                          checked={enabledMcpDraft.includes(m.id)}
                          onChange={() => toggleScopeItem(enabledMcpDraft, setEnabledMcpDraft, m.id)}
                        />
                        <span className="truncate">{m.slug}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-[var(--border-subtle)] p-2.5">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={allAgentsAllowed}
                    onChange={(e) => setAllAgentsAllowed(e.target.checked)}
                  />
                  <span className="text-[12px] font-medium text-[var(--ink-primary)]">
                    全部自定义 Agent ({availableCustomAgents.filter((a) => a.enabled).length})
                  </span>
                </label>
                {!allAgentsAllowed && (
                  <div className="mt-2 grid max-h-32 gap-1 overflow-y-auto">
                    {availableCustomAgents.map((a) => (
                      <label key={a.id} className="check text-[11.5px]">
                        <input
                          type="checkbox"
                          checked={enabledAgentsDraft.includes(a.id)}
                          onChange={() => toggleScopeItem(enabledAgentsDraft, setEnabledAgentsDraft, a.id)}
                        />
                        <span className="truncate">@{a.slug}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </details>
        )}

        <div className="flex flex-wrap gap-x-6 gap-y-2">
          {currentId && (
            <label className="check">
              <input
                type="checkbox"
                name="here"
                checked={useHereDraft}
                onChange={(e) => setUseHereDraft(e.target.checked)}
              />
              <span>在当前会话使用</span>
            </label>
          )}
          <label className="check">
            <input
              type="checkbox"
              name="default"
              checked={makeDefaultDraft}
              onChange={(e) => setMakeDefaultDraft(e.target.checked)}
            />
            <span>设为新会话默认</span>
          </label>
        </div>

        {error && <p role="alert">{error}</p>}

        <div className="actions">
          {canDelete && !confirmDelete && (
            <button
              type="button"
              className="btn-danger-ghost mr-auto"
              disabled={saving || deleting}
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 size={14} />
              <span>删除人设</span>
            </button>
          )}
          {canDelete && confirmDelete && (
            <div className="mr-auto flex items-center gap-2">
              <span className="text-[12px] text-[var(--danger)]">确认删除「{persona?.name}」？</span>
              <button
                type="button"
                className="btn-secondary px-2.5 py-1 text-[12px]"
                disabled={deleting}
                onClick={() => setConfirmDelete(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn-primary !bg-[var(--danger)] px-2.5 py-1 text-[12px]"
                disabled={deleting}
                onClick={() => void handleDelete()}
              >
                {deleting ? '删除中...' : '确认删除'}
              </button>
            </div>
          )}
          <button type="submit" className="btn-primary" disabled={saving || deleting}>
            {saving ? '保存中...' : '保存人设'}
          </button>
        </div>
      </form>
    </div>
  );
}
