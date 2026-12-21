import {
  DEFAULT_PERSONAL_MAX_STEPS,
  MAX_PERSONAL_MAX_STEPS,
  MIN_PERSONAL_MAX_STEPS,
  type ProviderKind,
  type ProviderModelOption,
  type ReasoningEffort,
  type SiwcAuthStatus,
  type SiwcModel,
} from '@l2y/shared';
import { RefreshCw } from 'lucide-react';
import { REASONING_EFFORT_OPTIONS } from '../../reasoning.js';
import { providerLabels } from './templates.js';

export function ProviderModelFields({
  providerDraft,
  onChangeProvider,
  modelDraft,
  onChangeModel,
  baseUrlDraft,
  onChangeBaseUrl,
  effortDraft,
  onChangeEffort,
  tempDraft,
  onChangeTemp,
  maxStepsDraft,
  onChangeMaxSteps,
  siwcStatus,
  siwcModels,
  siwcLoading,
  siwcError,
  onRefreshSiwc,
  fetchedModels,
  fetchingModels,
  modelHint,
  onFetchPersonalModels,
}: {
  providerDraft: ProviderKind;
  onChangeProvider: (next: ProviderKind) => void;
  modelDraft: string;
  onChangeModel: (next: string) => void;
  baseUrlDraft: string;
  onChangeBaseUrl: (next: string) => void;
  effortDraft: ReasoningEffort | '';
  onChangeEffort: (next: ReasoningEffort | '') => void;
  tempDraft: string;
  onChangeTemp: (next: string) => void;
  maxStepsDraft: string;
  onChangeMaxSteps: (next: string) => void;
  siwcStatus: SiwcAuthStatus | null;
  siwcModels: SiwcModel[];
  siwcLoading: boolean;
  siwcError: string;
  onRefreshSiwc: () => void;
  fetchedModels: ProviderModelOption[];
  fetchingModels: boolean;
  modelHint: string;
  onFetchPersonalModels: () => void;
}) {
  return (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label>
          服务商
          <select
            name="provider"
            value={providerDraft}
            onChange={(e) => onChangeProvider(e.target.value as ProviderKind)}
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
                onChange={(e) => onChangeModel(e.target.value)}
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
                onClick={onRefreshSiwc}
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
                onChange={(e) => onChangeModel(e.target.value)}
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
                onClick={onFetchPersonalModels}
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
            onChange={(e) => onChangeBaseUrl(e.target.value)}
          />
        </label>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <label>
          思考强度
          <select
            name="reasoningEffort"
            value={effortDraft}
            onChange={(e) => onChangeEffort(e.target.value as ReasoningEffort | '')}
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
            onChange={(e) => onChangeTemp(e.target.value)}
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
            onChange={(e) => onChangeMaxSteps(e.target.value)}
          />
        </label>
      </div>
    </>
  );
}
