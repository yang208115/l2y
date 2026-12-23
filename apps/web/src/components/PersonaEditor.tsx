import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Copy, Plus, Sparkles, Trash2 } from 'lucide-react';
import {
  DEFAULT_PERSONAL_TOOLS,
  MAX_PERSONAL_MAX_STEPS,
  MIN_PERSONAL_MAX_STEPS,
  type McpServer,
  type Persona,
  type ProviderKind,
  type ProviderModelOption,
  type ReasoningEffort,
  type SiwcAuthStatus,
  type SiwcModel,
  type Skill,
} from '@l2y/shared';
import {
  createPersona,
  deletePersona,
  getCachedSiwcModels,
  getCachedSiwcStatus,
  getPersonalModels,
  getSiwcStatus,
  listMcpServers,
  listPlugins,
  listSiwcModels,
  listSkills,
  updatePersona,
} from '../api/client.js';
import { Avatar } from './Avatar.js';
import { CapabilityScopesSection } from './persona-editor/CapabilityScopesSection.js';
import { ProviderModelFields } from './persona-editor/ProviderModelFields.js';
import {
  PERSONA_TEMPLATES,
  type PersonaOptions,
  type PersonaTemplate,
} from './persona-editor/templates.js';

export type { PersonaOptions };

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
  const [availablePluginAgents, setAvailablePluginAgents] = useState<
    Array<{ id: string; slug: string; name: string; enabled: boolean }>
  >([]);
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
      listPlugins(workspacePath || undefined).catch(() => null),
    ]).then(([skillList, mcpList, pluginRes]) => {
      if (cancelled) return;
      setAvailableSkills(skillList);
      setAvailableMcpServers(mcpList);
      const agents = (pluginRes?.plugins ?? []).flatMap((plugin) =>
        plugin.agents.map((agent) => ({
          id: agent.id,
          slug: agent.slug,
          name: agent.name,
          enabled: Boolean(plugin.activatedInWorkspace),
        })),
      );
      setAvailablePluginAgents(agents);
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

  function handleChangeProvider(nextProvider: ProviderKind) {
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
          <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-muted">
            <Sparkles size={12} />
            <span>预设模板：</span>
          </span>
          {PERSONA_TEMPLATES.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              className="h-[26px] max-w-[170px] rounded-full border border-border bg-canvas px-[9px] text-[12px] text-ink-secondary hover:bg-subtle hover:text-ink-primary"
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

        <ProviderModelFields
          providerDraft={providerDraft}
          onChangeProvider={handleChangeProvider}
          modelDraft={modelDraft}
          onChangeModel={setModelDraft}
          baseUrlDraft={baseUrlDraft}
          onChangeBaseUrl={setBaseUrlDraft}
          effortDraft={effortDraft}
          onChangeEffort={setEffortDraft}
          tempDraft={tempDraft}
          onChangeTemp={setTempDraft}
          maxStepsDraft={maxStepsDraft}
          onChangeMaxSteps={setMaxStepsDraft}
          siwcStatus={siwcStatus}
          siwcModels={siwcModels}
          siwcLoading={siwcLoading}
          siwcError={siwcError}
          onRefreshSiwc={() => void loadSiwcData(true)}
          fetchedModels={fetchedModels}
          fetchingModels={fetchingModels}
          modelHint={modelHint}
          onFetchPersonalModels={() => void handleFetchPersonalModels()}
        />

        <CapabilityScopesSection
          allToolNames={allToolNames}
          enabledToolsDraft={enabledToolsDraft}
          toolDefinitions={toolDefinitions}
          onChangeEnabledTools={setEnabledToolsDraft}
          availableSkills={availableSkills}
          allSkillsAllowed={allSkillsAllowed}
          onChangeAllSkillsAllowed={setAllSkillsAllowed}
          enabledSkillsDraft={enabledSkillsDraft}
          onToggleSkill={(slug) => toggleScopeItem(enabledSkillsDraft, setEnabledSkillsDraft, slug)}
          availableMcpServers={availableMcpServers}
          allMcpAllowed={allMcpAllowed}
          onChangeAllMcpAllowed={setAllMcpAllowed}
          enabledMcpDraft={enabledMcpDraft}
          onToggleMcp={(id) => toggleScopeItem(enabledMcpDraft, setEnabledMcpDraft, id)}
          availablePluginAgents={availablePluginAgents}
          allAgentsAllowed={allAgentsAllowed}
          onChangeAllAgentsAllowed={setAllAgentsAllowed}
          enabledAgentsDraft={enabledAgentsDraft}
          onToggleAgent={(id) => toggleScopeItem(enabledAgentsDraft, setEnabledAgentsDraft, id)}
        />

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
              <span className="text-[12px] text-danger">确认删除「{persona?.name}」？</span>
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
                className="btn-primary !bg-danger px-2.5 py-1 text-[12px]"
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
