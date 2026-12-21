import { useEffect, useId, useState } from 'react';
import type {
  ProviderKind,
  ProviderModelOption,
  UtilityAiKeySource,
  UtilityAiSettingsStatus,
  UtilityAiTestResult,
} from '@l2y/shared';
import {
  CheckCircle2,
  Eye,
  EyeOff,
  Languages,
  Loader2,
  PlugZap,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react';
import {
  fetchUtilityAiModels,
  testUtilityAiConnection,
  updateUtilityAiSettings,
} from '../../api/client.js';

const PROVIDER_LABELS: ReadonlyArray<[ProviderKind, string]> = [
  ['openai-compatible', 'OpenAI 兼容接口 (openai-compatible)'],
  ['openai', 'OpenAI API (openai)'],
  ['anthropic', 'Anthropic (anthropic)'],
  ['google', 'Google Gemini (google)'],
  ['chatgpt-oauth', 'ChatGPT 订阅 (OAuth)'],
];

const TARGET_LANGUAGE_PRESETS = ['简体中文', '繁體中文', 'English', '日本語'] as const;

function keySourceLabel(source: UtilityAiKeySource, hint: string): {
  label: string;
  good: boolean;
} {
  switch (source) {
    case 'dedicated':
      return { label: `独立密钥 (${hint || '已保存'})`, good: true };
    case 'global':
      return { label: `复用全局密钥 (${hint || '已配置'})`, good: true };
    case 'env':
      return { label: `复用环境变量 (${hint || '已设置'})`, good: true };
    case 'oauth':
      return { label: 'ChatGPT OAuth 已授权', good: true };
    case 'none':
    default:
      return { label: '未配置密钥', good: false };
  }
}

interface UtilityAiSettingsPanelProps {
  status?: UtilityAiSettingsStatus;
  onStatusUpdated: (next: UtilityAiSettingsStatus) => void;
}

export function UtilityAiSettingsPanel({
  status,
  onStatusUpdated,
}: UtilityAiSettingsPanelProps) {
  const modelListId = useId();
  const [provider, setProvider] = useState<ProviderKind>(status?.provider ?? 'openai-compatible');
  const [model, setModel] = useState(status?.model ?? '');
  const [baseUrl, setBaseUrl] = useState(status?.baseUrl ?? '');
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [revealKey, setRevealKey] = useState(false);
  const [targetLanguage, setTargetLanguage] = useState(status?.targetLanguage ?? '简体中文');

  const [models, setModels] = useState<ProviderModelOption[]>([]);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelNote, setModelNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [togglingKey, setTogglingKey] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<UtilityAiTestResult | null>(null);
  const [saveNote, setSaveNote] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!status) return;
    setProvider(status.provider);
    setModel(status.model);
    setBaseUrl(status.baseUrl);
    setTargetLanguage(status.targetLanguage);
  }, [status]);

  const anyAutoEnabled = Boolean(
    status?.translateReasoning || status?.translatePlan || status?.autoTitleOnPlan,
  );
  const sourceBadge = keySourceLabel(
    status?.apiKeySource ?? 'none',
    status?.apiKeyHint ?? '',
  );

  async function handleSaveConfig(e?: React.FormEvent) {
    e?.preventDefault();
    if (!status || saving) return;
    setSaving(true);
    setError('');
    setSaveNote('');
    try {
      const next = await updateUtilityAiSettings({
        provider,
        model: model.trim(),
        baseUrl: provider === 'chatgpt-oauth' ? undefined : baseUrl.trim(),
        ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
        targetLanguage: targetLanguage.trim() || '简体中文',
      });
      setApiKeyDraft('');
      onStatusUpdated(next);
      setSaveNote('辅助 AI 配置已保存');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存配置失败');
    } finally {
      setSaving(false);
    }
  }

  async function handleClearDedicatedKey() {
    if (!status || saving) return;
    setSaving(true);
    setError('');
    setSaveNote('');
    try {
      const next = await updateUtilityAiSettings({ apiKey: '' });
      setApiKeyDraft('');
      onStatusUpdated(next);
      setSaveNote(
        next.apiKeySource !== 'none'
          ? '已清空独立密钥，当前自动复用全局/环境变量配置'
          : '已清空独立密钥',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '清空密钥失败');
    } finally {
      setSaving(false);
    }
  }

  async function handleFetchModels() {
    if (fetchingModels) return;
    setFetchingModels(true);
    setError('');
    setModelNote('');
    try {
      const res = await fetchUtilityAiModels({
        provider,
        baseUrl: provider === 'chatgpt-oauth' ? undefined : baseUrl.trim() || undefined,
        apiKey: apiKeyDraft.trim() || undefined,
      });
      setModels(res.models);
      if (res.warning) {
        setModelNote(res.warning);
      } else if (res.models.length > 0) {
        setModelNote(`已获取 ${res.models.length} 个可用模型`);
      }
      if (!model.trim() && res.models.length > 0) {
        setModel(res.models[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '获取模型列表失败');
    } finally {
      setFetchingModels(false);
    }
  }

  async function handleTestConnection() {
    if (testing) return;
    setTesting(true);
    setError('');
    setTestResult(null);
    try {
      const res = await testUtilityAiConnection({
        provider,
        model: model.trim() || undefined,
        baseUrl: provider === 'chatgpt-oauth' ? undefined : baseUrl.trim() || undefined,
        apiKey: apiKeyDraft.trim() || undefined,
      });
      setTestResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '连通性测试失败');
    } finally {
      setTesting(false);
    }
  }

  async function handleToggle(
    field: 'translateReasoning' | 'translatePlan' | 'autoTitleOnPlan' | 'safetyGuardAskUserReview',
    checked: boolean,
  ) {
    if (!status || togglingKey) return;
    setTogglingKey(field);
    setError('');
    setSaveNote('');
    try {
      const next = await updateUtilityAiSettings({ [field]: checked });
      onStatusUpdated(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : '更新开关失败');
    } finally {
      setTogglingKey(null);
    }
  }

  return (
    <div className="settings-section-list">
      <section className="settings-row !pt-0">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <Languages size={16} className="text-[var(--accent)]" aria-hidden="true" />
              <h2 className="text-[15px] font-semibold text-[var(--ink-primary)]">
                专业辅助 AI（翻译与会话标题）
              </h2>
            </div>
            <p className="mt-1 text-[12.5px] text-[var(--ink-muted)]">
              配置一个轻量快速的专用模型，用于在后台异步翻译 AI 思考过程与 Agy 输出的计划、在 Agy 生成计划后结合完整上下文自动提炼会话标题，并在「AI 安全风控」转人工确认时结合上下文进行二次复审。此处的 API 密钥与 Base URL 也会同步供工作区「AI 安全风控（Qwen decision-model）」复用。
            </p>
          </div>
          <span className={status?.configured ? 'status-pill good' : 'status-pill'}>
            {status?.configured ? '已就绪' : '未配置'}
          </span>
        </div>

        {anyAutoEnabled && status && !status.configured && (
          <div className="mt-3 rounded-lg border border-[var(--warn)]/40 bg-[var(--warn-soft)] px-3 py-2 text-[12.5px] text-[var(--ink-primary)]">
            已开启自动功能，但辅助 AI 尚未就绪：请先填写模型名称并确认密钥可用。
          </div>
        )}
      </section>

      <section className="settings-row">
        <div className="settings-row-head">
          <div>
            <h3 className="settings-row-title">模型与凭证配置</h3>
            <p className="settings-row-desc">
              若留空独立密钥或接口地址，将自动复用「接口与模型」中的全局配置或服务端环境变量。
            </p>
          </div>
          <span className={sourceBadge.good ? 'status-pill good' : 'status-pill'}>
            {sourceBadge.label}
          </span>
        </div>

        <form className="flex flex-col gap-3" onSubmit={(e) => void handleSaveConfig(e)}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className="text-[12px] font-medium text-[var(--ink-secondary)]">服务商</span>
              <select
                aria-label="辅助 AI 服务商"
                className="settings-inline-select"
                disabled={!status || saving}
                value={provider}
                onChange={(e) => {
                  setProvider(e.target.value as ProviderKind);
                  setModels([]);
                  setModelNote('');
                  setTestResult(null);
                  setSaveNote('');
                }}
              >
                {PROVIDER_LABELS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[12px] font-medium text-[var(--ink-secondary)]">目标语言</span>
              <input
                type="text"
                aria-label="辅助 AI 目标语言"
                className="settings-text-input"
                disabled={!status || saving}
                value={targetLanguage}
                placeholder="简体中文"
                onChange={(e) => {
                  setTargetLanguage(e.target.value);
                  setSaveNote('');
                }}
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11.5px] text-[var(--ink-muted)]">常用目标语言：</span>
            {TARGET_LANGUAGE_PRESETS.map((lang) => (
              <button
                key={lang}
                type="button"
                className="recent-ws-chip"
                data-active={targetLanguage === lang ? 'true' : undefined}
                onClick={() => {
                  setTargetLanguage(lang);
                  setSaveNote('');
                }}
              >
                {lang}
              </button>
            ))}
          </div>

          <div className="flex flex-col gap-1">
            <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
              模型名称（建议选用快且便宜的模型，如 gpt-4o-mini / gemini-2.5-flash / deepseek-chat）
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                list={modelListId}
                aria-label="辅助 AI 模型名称"
                className="settings-text-input min-w-[220px] flex-1"
                disabled={!status || saving}
                value={model}
                placeholder="输入或选择模型 ID"
                onChange={(e) => {
                  setModel(e.target.value);
                  setTestResult(null);
                  setSaveNote('');
                }}
              />
              <datalist id={modelListId}>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </datalist>
              <button
                type="button"
                className="btn-secondary shrink-0"
                disabled={!status || fetchingModels}
                onClick={() => void handleFetchModels()}
              >
                {fetchingModels ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <RefreshCw size={14} />
                )}
                <span>{fetchingModels ? '拉取中...' : '拉取模型'}</span>
              </button>
            </div>
            {models.length > 0 && (
              <select
                aria-label="快速选择已拉取的模型"
                className="settings-inline-select mt-1"
                value={models.some((m) => m.id === model) ? model : ''}
                onChange={(e) => {
                  if (e.target.value) {
                    setModel(e.target.value);
                    setSaveNote('');
                  }
                }}
              >
                <option value="">从可用列表快速填入模型 ({models.length} 个)…</option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name === m.id ? m.id : `${m.name} (${m.id})`}
                  </option>
                ))}
              </select>
            )}
            {modelNote && (
              <p className="text-[12px] text-[var(--ink-muted)]">{modelNote}</p>
            )}
          </div>

          {provider !== 'chatgpt-oauth' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
                  独立 Base URL（可选，留空复用全局）
                </span>
                <input
                  type="url"
                  aria-label="辅助 AI Base URL"
                  className="settings-text-input"
                  disabled={!status || saving}
                  value={baseUrl}
                  placeholder="https://api.openai.com/v1"
                  onChange={(e) => {
                    setBaseUrl(e.target.value);
                    setTestResult(null);
                    setSaveNote('');
                  }}
                />
              </label>

              <div className="flex flex-col gap-1">
                <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
                  独立 API Key（可选，留空复用全局）
                </span>
                <div className="flex items-center gap-1.5">
                  <div className="relative min-w-0 flex-1">
                    <input
                      type={revealKey ? 'text' : 'password'}
                      autoComplete="new-password"
                      aria-label="辅助 AI 独立 API Key"
                      className="settings-text-input pr-9"
                      disabled={!status || saving}
                      value={apiKeyDraft}
                      placeholder={
                        status?.hasDedicatedApiKey
                          ? '输入新密钥以覆盖（留空不变）'
                          : '留空将复用全局或环境变量密钥'
                      }
                      onChange={(e) => {
                        setApiKeyDraft(e.target.value);
                        setTestResult(null);
                        setSaveNote('');
                      }}
                    />
                    <button
                      type="button"
                      className="settings-input-eye"
                      title={revealKey ? '隐藏密钥' : '显示密钥'}
                      aria-label={revealKey ? '隐藏密钥' : '显示密钥'}
                      onClick={() => setRevealKey((prev) => !prev)}
                    >
                      {revealKey ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                  {status?.hasDedicatedApiKey && (
                    <button
                      type="button"
                      className="btn-secondary shrink-0 px-2.5"
                      title="清空独立密钥"
                      disabled={saving}
                      onClick={() => void handleClearDedicatedKey()}
                    >
                      <RotateCcw size={13} />
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="submit"
              className="btn-primary"
              disabled={!status || saving}
            >
              {saving ? '保存中...' : '保存配置'}
            </button>
            <button
              type="button"
              className="btn-secondary"
              disabled={!status || testing}
              onClick={() => void handleTestConnection()}
            >
              {testing ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <PlugZap size={14} />
              )}
              <span>{testing ? '测试中...' : '测试连接'}</span>
            </button>

            {saveNote && (
              <span role="status" className="success text-[12px] font-medium">
                {saveNote}
              </span>
            )}
          </div>

          {error && (
            <p role="alert" className="text-[12.5px]">
              {error}
            </p>
          )}

          {testResult && (
            <div className="provider-test-box">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-[12.5px] font-medium">
                  {testResult.ok ? (
                    <>
                      <CheckCircle2 size={15} className="text-[var(--good)]" />
                      <span className="text-[var(--ink-primary)]">
                        连接成功{testResult.reply ? ` · 返回「${testResult.reply}」` : ''}
                      </span>
                    </>
                  ) : (
                    <>
                      <XCircle size={15} className="text-[var(--danger)]" />
                      <span className="text-[var(--danger)]">
                        {testResult.error || '连接失败'}
                      </span>
                    </>
                  )}
                </div>
                <span className="status-pill tabular-nums">{testResult.latencyMs} ms</span>
              </div>
            </div>
          )}
        </form>
      </section>

      <section className="settings-row !border-b-0 !pb-0">
        <div className="settings-row-head">
          <div>
            <h3 className="settings-row-title">自动化工作流</h3>
            <p className="settings-row-desc">
              以下开关均在后台异步执行，即使辅助 AI 失败也绝不影响主智能体对话。此外你随时可在思考块、计划弹窗与标题栏手动触发。
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <label className="flex cursor-pointer items-start justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[var(--ink-primary)]">
                自动翻译 AI 思考内容
              </div>
              <div className="mt-0.5 text-[12px] text-[var(--ink-muted)]">
                当 Personal / Agy 输出非目标语言的思考段落时，自动翻译并保留「译文 / 原文 / 双语」切换。
              </div>
            </div>
            <input
              type="checkbox"
              role="switch"
              className="toggle-switch mt-0.5 shrink-0"
              aria-label="自动翻译 AI 思考内容"
              disabled={!status || togglingKey === 'translateReasoning'}
              checked={Boolean(status?.translateReasoning)}
              onChange={(e) => void handleToggle('translateReasoning', e.target.checked)}
            />
          </label>

          <label className="flex cursor-pointer items-start justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[var(--ink-primary)]">
                自动翻译 Agy 输出的计划
              </div>
              <div className="mt-0.5 text-[12px] text-[var(--ink-muted)]">
                当 Agy 退出计划模式并输出实现计划时，自动翻译 Markdown 计划（保留代码与文件路径不译）。
              </div>
            </div>
            <input
              type="checkbox"
              role="switch"
              className="toggle-switch mt-0.5 shrink-0"
              aria-label="自动翻译 Agy 输出的计划"
              disabled={!status || togglingKey === 'translatePlan'}
              checked={Boolean(status?.translatePlan)}
              onChange={(e) => void handleToggle('translatePlan', e.target.checked)}
            />
          </label>

          <label className="flex cursor-pointer items-start justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[13px] font-medium text-[var(--ink-primary)]">
                <Sparkles size={13} className="text-[var(--accent)]" aria-hidden="true" />
                <span>自动生成会话标题</span>
              </div>
              <div className="mt-0.5 text-[12px] text-[var(--ink-muted)]">
                Agy 输出计划后，或任意智能体（Personal / Codex / Agy）完成首轮有效回复后，自动将对话上下文传给辅助 AI 提炼会话标题（不会覆盖手动重命名的标题）。
              </div>
            </div>
            <input
              type="checkbox"
              role="switch"
              className="toggle-switch mt-0.5 shrink-0"
              aria-label="自动生成会话标题"
              disabled={!status || togglingKey === 'autoTitleOnPlan'}
              checked={Boolean(status?.autoTitleOnPlan)}
              onChange={(e) => void handleToggle('autoTitleOnPlan', e.target.checked)}
            />
          </label>

          <label className="flex cursor-pointer items-start justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[13px] font-medium text-[var(--ink-primary)]">
                <ShieldCheck size={13} className="text-[var(--accent)]" aria-hidden="true" />
                <span>AI 风控转人工时自动复审</span>
              </div>
              <div className="mt-0.5 text-[12px] text-[var(--ink-muted)]">
                在「AI 安全风控」模式下，当初审判定需询问用户时，将近期对话、当前计划与命令上下文传给辅助 AI 二次判断；确认安全且符合意图则自动放行，否则附带复审意见弹窗由你确认（高危拦截项仍强制拦截）。
              </div>
              {status && !status.configured && status.safetyGuardAskUserReview && (
                <div className="mt-1 text-[11.5px] text-[var(--warn)]">
                  需先在上方配置辅助 AI 模型与密钥后生效
                </div>
              )}
            </div>
            <input
              type="checkbox"
              role="switch"
              className="toggle-switch mt-0.5 shrink-0"
              aria-label="AI 风控转人工时自动复审"
              disabled={!status || togglingKey === 'safetyGuardAskUserReview'}
              checked={Boolean(status?.safetyGuardAskUserReview)}
              onChange={(e) => void handleToggle('safetyGuardAskUserReview', e.target.checked)}
            />
          </label>
        </div>
      </section>
    </div>
  );
}
