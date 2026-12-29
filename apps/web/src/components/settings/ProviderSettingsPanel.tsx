import { useEffect, useState } from 'react';
import { copyTextToClipboard } from '../../lib/clipboard.js';
import type {
  Persona,
  ProviderConnectionTestResult,
  ProviderKind,
  ProviderSettings,
  ProviderSettingsStatus,
  SettingValueSource,
  SiwcAuthStatus,
} from '@l2y/shared';
import {
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Eye,
  EyeOff,
  Gem,
  Globe,
  Loader2,
  PlugZap,
  RotateCcw,
  Search,
  Sparkles,
  X,
  XCircle,
} from 'lucide-react';
import { testPersonalProvider, updateSettings } from '../../api/client.js';
import { cn } from '@/lib/utils';
import { SiwcCard } from '../SiwcCard.js';
import type { ProviderChannelId } from './types.js';

interface ApiChannelSpec {
  id: Exclude<ProviderChannelId, 'chatgpt-oauth'>;
  name: string;
  envName: string;
  testProvider: Exclude<ProviderKind, 'chatgpt-oauth'>;
  keyField: 'openaiApiKey' | 'anthropicApiKey' | 'googleApiKey';
  hasField: 'hasOpenaiApiKey' | 'hasAnthropicApiKey' | 'hasGoogleApiKey';
  hintField: 'openaiApiKeyHint' | 'anthropicApiKeyHint' | 'googleApiKeyHint';
  sourceField: 'openaiApiKeySource' | 'anthropicApiKeySource' | 'googleApiKeySource';
  description: string;
  Icon: typeof Globe;
}

const API_CHANNEL_SPECS: ReadonlyArray<ApiChannelSpec> = [
  {
    id: 'openai',
    name: 'OpenAI / 兼容接口',
    envName: 'OPENAI_API_KEY',
    testProvider: 'openai',
    keyField: 'openaiApiKey',
    hasField: 'hasOpenaiApiKey',
    hintField: 'openaiApiKeyHint',
    sourceField: 'openaiApiKeySource',
    description: '适用于 OpenAI 官方与支持 Chat Completions / OpenAI 兼容协议的服务商（可自定义 Base URL）。',
    Icon: Globe,
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    envName: 'ANTHROPIC_API_KEY',
    testProvider: 'anthropic',
    keyField: 'anthropicApiKey',
    hasField: 'hasAnthropicApiKey',
    hintField: 'anthropicApiKeyHint',
    sourceField: 'anthropicApiKeySource',
    description: '连接 Claude Sonnet / Opus / Haiku 系列模型。',
    Icon: Cpu,
  },
  {
    id: 'google',
    name: 'Google Gemini',
    envName: 'GOOGLE_GENERATIVE_AI_API_KEY',
    testProvider: 'google',
    keyField: 'googleApiKey',
    hasField: 'hasGoogleApiKey',
    hintField: 'googleApiKeyHint',
    sourceField: 'googleApiKeySource',
    description: '连接 Gemini 2.5 Pro / Flash 等 Google AI 模型。',
    Icon: Gem,
  },
];

function inferSource(
  explicit: SettingValueSource | undefined,
  hasValue: boolean,
): SettingValueSource {
  if (explicit) return explicit;
  return hasValue ? 'local' : 'none';
}

function sourceBadgeLabel(source: SettingValueSource, hint: string): string {
  if (source === 'local') return `本地覆盖 (${hint || '已保存'})`;
  if (source === 'env') return `环境变量回退 (${hint || '已设置'})`;
  return '未配置';
}

function siwcSummaryStatus(status: SiwcAuthStatus | null): {
  label: string;
  good: boolean;
} {
  if (!status) return { label: '检查中', good: false };
  if (!status.available) return { label: '非回环禁用', good: false };
  if (status.connected && status.sharingEnabled) return { label: '已连接', good: true };
  if (status.connected) return { label: '待授权', good: false };
  return { label: '未登录', good: false };
}

export function ApiKeyInlineControl({
  channel,
  status,
  onStatusUpdated,
}: {
  channel: Exclude<ProviderChannelId, 'chatgpt-oauth'>;
  status?: ProviderSettingsStatus;
  onStatusUpdated: (next: ProviderSettingsStatus) => void;
}) {
  const spec = API_CHANNEL_SPECS.find((item) => item.id === channel)!;
  const [draft, setDraft] = useState('');
  const [reveal, setReveal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  const configured = status ? status[spec.hasField] : false;
  const hint = status ? status[spec.hintField] : '';
  const source = status ? inferSource(status[spec.sourceField], configured) : 'none';

  async function submitKey(value: string) {
    setSaving(true);
    setError('');
    setNote('');
    try {
      const payload: ProviderSettings = { [spec.keyField]: value };
      const next = await updateSettings(payload);
      setDraft('');
      onStatusUpdated(next);
      setNote(
        value === ''
          ? next[spec.hasField]
            ? '已清空本地覆盖，当前回退使用环境变量'
            : '已清空本地覆盖密钥'
          : '本地覆盖密钥已保存',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存密钥失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[12px] text-ink-muted">
          环境变量 <code>{spec.envName}</code> · 本地保存值优先于环境变量
        </span>
        <span className={configured ? 'status-pill good' : 'status-pill'}>
          {sourceBadgeLabel(source, hint)}
        </span>
      </div>

      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!draft.trim() || saving) return;
          void submitKey(draft.trim());
        }}
      >
        <div className="relative min-w-[200px] flex-1">
          <input
            type={reveal ? 'text' : 'password'}
            autoComplete="new-password"
            aria-label={`${spec.name} API Key`}
            className="settings-text-input pr-9"
            disabled={saving || !status}
            value={draft}
            placeholder={configured ? '输入新密钥以本地覆盖（留空不变）' : `输入 ${spec.envName}`}
            onChange={(e) => {
              setNote('');
              setError('');
              setDraft(e.target.value);
            }}
          />
          <button
            type="button"
            className="absolute top-1/2 right-[5px] h-[26px] w-[26px] -translate-y-1/2 rounded-[6px] text-ink-muted hover:bg-hover hover:text-ink-primary"
            title={reveal ? '隐藏密钥' : '显示密钥'}
            aria-label={reveal ? '隐藏密钥' : '显示密钥'}
            onClick={() => setReveal((prev) => !prev)}
          >
            {reveal ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
        </div>

        <button
          type="submit"
          className="btn-primary shrink-0"
          disabled={saving || !status || !draft.trim()}
        >
          {saving ? '保存中...' : '保存密钥'}
        </button>

        {source === 'local' && (
          <button
            type="button"
            className="btn-secondary shrink-0"
            disabled={saving || !status}
            title="清空本地保存的密钥并回退至服务端环境变量"
            onClick={() => void submitKey('')}
          >
            <RotateCcw size={13} />
            <span>清空本地覆盖</span>
          </button>
        )}
      </form>

      {error && (
        <p role="alert" className="text-[12px]">
          {error}
        </p>
      )}
      {note && (
        <p role="status" className="success text-[12px] font-medium">
          {note}
        </p>
      )}
    </div>
  );
}

export function OpenaiBaseUrlInlineControl({
  status,
  onStatusUpdated,
}: {
  status?: ProviderSettingsStatus;
  onStatusUpdated: (next: ProviderSettingsStatus) => void;
}) {
  const committed = status?.openaiBaseUrl ?? '';
  const source = inferSource(status?.openaiBaseUrlSource, Boolean(committed));
  const [draft, setDraft] = useState(committed);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    setDraft(status?.openaiBaseUrl ?? '');
  }, [status?.openaiBaseUrl]);

  const dirty = draft.trim() !== committed.trim();

  async function saveUrl(nextValue: string) {
    setSaving(true);
    setError('');
    setNote('');
    try {
      const next = await updateSettings({ openaiBaseUrl: nextValue });
      setDraft(next.openaiBaseUrl);
      onStatusUpdated(next);
      setNote(
        nextValue === ''
          ? next.openaiBaseUrl
            ? '已清空本地覆盖，回退使用环境变量'
            : '已恢复默认 OpenAI 地址'
          : 'Base URL 已保存',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存 Base URL 失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[12px] text-[var(--ink-muted)]">
          环境变量 <code>OPENAI_BASE_URL</code> · 用于兼容代理、Ollama 或本地推理网关
        </span>
        <span className={source !== 'none' ? 'status-pill good' : 'status-pill'}>
          {source === 'local' ? '本地覆盖' : source === 'env' ? '环境变量' : '默认官方'}
        </span>
      </div>

      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!dirty || saving) return;
          void saveUrl(draft.trim());
        }}
      >
        <input
          type="url"
          aria-label="OPENAI_BASE_URL"
          className="settings-text-input min-w-[220px] flex-1"
          disabled={saving || !status}
          value={draft}
          placeholder="https://api.openai.com/v1"
          onChange={(e) => {
            setNote('');
            setError('');
            setDraft(e.target.value);
          }}
        />
        <button
          type="submit"
          className="btn-primary shrink-0"
          disabled={saving || !status || !dirty}
        >
          {saving ? '保存中...' : '保存 URL'}
        </button>
        {source === 'local' && (
          <button
            type="button"
            className="btn-secondary shrink-0"
            disabled={saving || !status}
            title="清空本地保存的 URL 覆盖并回退至服务端环境变量或默认地址"
            onClick={() => void saveUrl('')}
          >
            <RotateCcw size={13} />
            <span>清空本地覆盖</span>
          </button>
        )}
      </form>

      {error && (
        <p role="alert" className="text-[12px]">
          {error}
        </p>
      )}
      {note && (
        <p role="status" className="success text-[12px] font-medium">
          {note}
        </p>
      )}
    </div>
  );
}

interface ProviderSettingsPanelProps {
  status?: ProviderSettingsStatus;
  siwcStatus: SiwcAuthStatus | null;
  selectedChannel: ProviderChannelId;
  onSelectChannel: (channel: ProviderChannelId) => void;
  onStatusUpdated: (next: ProviderSettingsStatus) => void;
  onSiwcStatusChange: (next: SiwcAuthStatus) => void;
  onRefreshHealth: () => void | Promise<void>;
  personas: Persona[];
  currentId?: string;
  defaultId: string;
  onApplyModel: (persona: Persona, useHere: boolean, makeDefault: boolean) => Promise<void>;
}

/**
 * Master-Detail provider & model center: channel rail on the left, credential/OAuth/test panel on the right.
 */
export function ProviderSettingsPanel({
  status,
  siwcStatus,
  selectedChannel,
  onSelectChannel,
  onStatusUpdated,
  onSiwcStatusChange,
  onRefreshHealth,
  personas,
  currentId,
  defaultId,
  onApplyModel,
}: ProviderSettingsPanelProps) {
  const [testingByChannel, setTestingByChannel] = useState<Record<string, boolean>>({});
  const [testResults, setTestResults] = useState<Record<string, ProviderConnectionTestResult>>({});
  const [testErrors, setTestErrors] = useState<Record<string, string>>({});
  const [modelFilter, setModelFilter] = useState('');
  const [copiedModelId, setCopiedModelId] = useState('');

  useEffect(() => {
    setModelFilter('');
  }, [selectedChannel]);

  useEffect(() => {
    if (!copiedModelId) return;
    const timer = window.setTimeout(() => setCopiedModelId(''), 1400);
    return () => window.clearTimeout(timer);
  }, [copiedModelId]);

  const siwcBadge = siwcSummaryStatus(siwcStatus);

  const channels: ReadonlyArray<{
    id: ProviderChannelId;
    name: string;
    subtitle: string;
    good: boolean;
    badge: string;
    Icon: typeof Sparkles;
  }> = [
    {
      id: 'chatgpt-oauth',
      name: 'ChatGPT OAuth',
      subtitle: 'Sign in with ChatGPT',
      good: siwcBadge.good,
      badge: siwcBadge.label,
      Icon: Sparkles,
    },
    ...API_CHANNEL_SPECS.map((spec) => {
      const configured = Boolean(status?.[spec.hasField]);
      return {
        id: spec.id,
        name: spec.name,
        subtitle: spec.envName,
        good: configured,
        badge: configured ? '已配置' : '未配置',
        Icon: spec.Icon,
      };
    }),
  ];

  const activeApiSpec = API_CHANNEL_SPECS.find((item) => item.id === selectedChannel);

  async function runConnectionTest(spec: ApiChannelSpec) {
    setTestingByChannel((prev) => ({ ...prev, [spec.id]: true }));
    setTestErrors((prev) => ({ ...prev, [spec.id]: '' }));
    try {
      const result = await testPersonalProvider({
        provider: spec.testProvider,
        baseUrl: spec.id === 'openai' ? status?.openaiBaseUrl || undefined : undefined,
      });
      setTestResults((prev) => ({ ...prev, [spec.id]: result }));
    } catch (err) {
      setTestErrors((prev) => ({
        ...prev,
        [spec.id]: err instanceof Error ? err.message : '连接测试失败',
      }));
    } finally {
      setTestingByChannel((prev) => ({ ...prev, [spec.id]: false }));
    }
  }

  const activeTestResult = activeApiSpec ? testResults[activeApiSpec.id] : undefined;
  const activeTestError = activeApiSpec ? testErrors[activeApiSpec.id] : undefined;
  const activeTesting = activeApiSpec ? Boolean(testingByChannel[activeApiSpec.id]) : false;
  const filteredModels = activeTestResult
    ? activeTestResult.models.filter((m) => {
        const q = modelFilter.trim().toLowerCase();
        if (!q) return true;
        return m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q);
      })
    : [];

  return (
    <div className="grid grid-cols-[204px_minmax(0,1fr)] items-start gap-[18px] max-sm:grid-cols-1 max-sm:gap-3">
      <div
        className="flex flex-col gap-1 border-r border-border pr-3 max-sm:flex-row max-sm:overflow-x-auto max-sm:border-r-0 max-sm:border-b max-sm:pr-0 max-sm:pb-2"
        role="tablist"
        aria-label="模型渠道列表"
      >
        {channels.map((ch) => {
          const active = ch.id === selectedChannel;
          const Icon = ch.Icon;
          return (
            <button
              key={ch.id}
              type="button"
              role="tab"
              aria-selected={active}
              className="relative w-full justify-start gap-[9px] rounded-[9px] border border-transparent px-2.5 py-[9px] text-left text-ink-secondary hover:bg-subtle hover:text-ink-primary aria-selected:border-border aria-selected:bg-canvas aria-selected:text-ink-primary aria-selected:before:absolute aria-selected:before:top-2 aria-selected:before:bottom-2 aria-selected:before:left-0 aria-selected:before:rounded-r-[3px] aria-selected:before:border-s-[3px] aria-selected:before:border-brand aria-selected:before:content-[''] max-sm:w-auto max-sm:flex-none max-sm:aria-selected:before:top-auto max-sm:aria-selected:before:right-2.5 max-sm:aria-selected:before:bottom-0 max-sm:aria-selected:before:left-2.5 max-sm:aria-selected:before:rounded-none max-sm:aria-selected:before:border-s-0 max-sm:aria-selected:before:border-b-[2.5px]"
              onClick={() => onSelectChannel(ch.id)}
            >
              <span
                className={cn(
                  'inline-grid h-7 w-7 shrink-0 place-items-center rounded-[8px]',
                  active ? 'bg-brand-soft text-brand-ink' : 'bg-subtle text-ink-secondary',
                )}
                aria-hidden="true"
              >
                <Icon size={15} />
              </span>
              <span className="min-w-0 flex-1 text-left">
                <span className="flex items-center justify-between gap-1.5">
                  <span className="truncate text-[12.5px] font-semibold text-ink-primary">
                    {ch.name}
                  </span>
                  <span
                    className={ch.good ? 'presence-dot online' : 'presence-dot'}
                    title={ch.badge}
                    aria-label={ch.badge}
                  />
                </span>
                <span className="block truncate text-[11px] text-ink-muted">
                  {ch.subtitle}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      <div className="min-w-0" role="tabpanel" aria-label="渠道详情">
        {selectedChannel === 'chatgpt-oauth' ? (
          <SiwcCard
            embedded
            onStatusChange={onSiwcStatusChange}
            onAuthChanged={onRefreshHealth}
            personas={personas}
            currentId={currentId}
            defaultId={defaultId}
            onApplyModel={onApplyModel}
          />
        ) : activeApiSpec ? (
          <div className="flex flex-col">
            <div className="settings-row !pt-0">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-[15px] font-semibold text-ink-primary">
                      {activeApiSpec.name}
                    </h2>
                    <code className="rounded bg-subtle px-1.5 py-0.5 text-[11.5px] text-ink-secondary">
                      {activeApiSpec.envName}
                    </code>
                  </div>
                  <p className="mt-1 text-[12.5px] text-ink-muted">
                    {activeApiSpec.description}
                  </p>
                </div>
                <span
                  className={
                    status?.[activeApiSpec.hasField] ? 'status-pill good' : 'status-pill'
                  }
                >
                  {status?.[activeApiSpec.hasField] ? '已就绪' : '未配置'}
                </span>
              </div>
            </div>

            <div className="settings-row">
              <h3 className="settings-row-title">API 密钥</h3>
              <p className="settings-row-desc">
                密钥仅保存在本地 SQLite 中。清空本地覆盖后将自动回退使用服务端环境变量；模型分配请在「人设」页按角色设置。
              </p>
              <ApiKeyInlineControl
                key={activeApiSpec.id}
                channel={activeApiSpec.id}
                status={status}
                onStatusUpdated={(next) => {
                  onStatusUpdated(next);
                  void onRefreshHealth();
                }}
              />
            </div>

            {activeApiSpec.id === 'openai' && (
              <div className="settings-row">
                <h3 className="settings-row-title">接口地址 (OPENAI_BASE_URL)</h3>
                <p className="settings-row-desc">
                  仅对 OpenAI 与 OpenAI 兼容接口渠道生效，可用于代理或本地模型网关。
                </p>
                <OpenaiBaseUrlInlineControl
                  status={status}
                  onStatusUpdated={(next) => {
                    onStatusUpdated(next);
                    void onRefreshHealth();
                  }}
                />
              </div>
            )}

            <div className="settings-row !border-b-0 !pb-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="settings-row-title">连通性与可用模型</h3>
                  <p className="settings-row-desc">
                    使用当前已保存的密钥与地址实时探测模型接口，验证配置是否可用。
                  </p>
                </div>
                <button
                  type="button"
                  className="btn-secondary shrink-0"
                  disabled={activeTesting || !status}
                  onClick={() => void runConnectionTest(activeApiSpec)}
                >
                  {activeTesting ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <PlugZap size={14} />
                  )}
                  <span>{activeTesting ? '测试中...' : '测试连接 / 查看可用模型'}</span>
                </button>
              </div>

              {activeTestError && (
                <p role="alert" className="text-[12.5px]">
                  {activeTestError}
                </p>
              )}

              {activeTestResult && (
                <div className="flex flex-col gap-2 rounded-[10px] border border-border bg-canvas px-3 py-[11px]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-[12.5px] font-medium">
                      {activeTestResult.ok ? (
                        <>
                          <CheckCircle2 size={15} className="text-good" />
                          <span className="text-ink-primary">
                            连接成功 · {activeTestResult.models.length} 个可用模型
                          </span>
                        </>
                      ) : (
                        <>
                          <XCircle size={15} className="text-danger" />
                          <span className="text-danger">
                            {activeTestResult.error || '连接失败'}
                          </span>
                        </>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className="status-pill tabular-nums">
                        {activeTestResult.latencyMs} ms
                      </span>
                      <span className="status-pill">
                        {activeTestResult.source === 'live' ? '实时接口' : '推荐列表'}
                      </span>
                    </div>
                  </div>

                  {activeTestResult.warning && (
                    <p className="text-[12px] text-warn">{activeTestResult.warning}</p>
                  )}

                  {activeTestResult.models.length > 0 && (
                    <>
                      <div className="flex h-8 items-center gap-2 rounded-[9px] border border-border-strong bg-canvas px-2.5">
                        <Search size={13} className="shrink-0 text-ink-muted" />
                        <input
                          type="search"
                          aria-label="筛选可用模型"
                          placeholder="输入模型 ID 或名称过滤..."
                          value={modelFilter}
                          onChange={(e) => setModelFilter(e.target.value)}
                          className="!m-0 min-w-0 flex-1 !border-0 !bg-transparent !p-0 text-[13px] text-ink-primary focus:outline-none [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-cancel-button]:appearance-none"
                        />
                        {modelFilter && (
                          <button
                            type="button"
                            className="icon-btn !h-5 !w-5"
                            aria-label="清空模型筛选"
                            onClick={() => setModelFilter('')}
                          >
                            <X size={12} />
                          </button>
                        )}
                      </div>

                      <div className="max-h-[210px] divide-y divide-border overflow-y-auto rounded-[8px] border border-border bg-surface">
                        {filteredModels.length === 0 ? (
                          <p className="muted py-3 text-center text-[12px]">
                            没有匹配「{modelFilter}」的模型
                          </p>
                        ) : (
                          filteredModels.map((model) => {
                            const copied = copiedModelId === model.id;
                            return (
                              <div key={model.id} className="flex items-center justify-between gap-2.5 px-2.5 py-1.5">
                                <div className="min-w-0 flex-1">
                                  <div className="truncate text-[12.5px] font-medium text-ink-primary">
                                    {model.name}
                                  </div>
                                  {model.name !== model.id && (
                                    <code className="block truncate text-[11px] text-ink-muted">
                                      {model.id}
                                    </code>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  className="btn-secondary shrink-0 px-2 py-0.5 text-[11px]"
                                  onClick={() => {
                                    void copyTextToClipboard(model.id).then((ok) => {
                                      if (ok) setCopiedModelId(model.id);
                                    });
                                  }}
                                >
                                  {copied ? <Check size={11} /> : <Copy size={11} />}
                                  <span>{copied ? '已复制' : '复制 ID'}</span>
                                </button>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
