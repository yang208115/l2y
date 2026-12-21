import type {
  Persona,
  ReasoningEffort,
  SiwcAuthMode,
  SiwcAuthStatus,
  SiwcModel,
  SiwcUsageResponse,
} from '@l2y/shared';
import {
  Check,
  Copy,
  LogOut,
  RefreshCw,
  Search,
  Sparkles,
  UserPlus,
  X,
} from 'lucide-react';
import { REASONING_EFFORT_OPTIONS } from '../../reasoning.js';
import { CodexQuotaSection, storageLabel } from './QuotaDisplay.js';

export function AuthAndModelsSection({
  status,
  busy,
  authUrl,
  callbackListening,
  manualCallbackInput,
  onChangeManualCallbackInput,
  onCancelLogin,
  onCompleteLogin,
  onBeginLogin,
  onSelectProfile,
  onLogout,
  usage,
  usageLoading,
  usageError,
  onRefreshUsage,
  models,
  filteredModels,
  modelsLoading,
  selectedModelSlug,
  onSelectModelSlug,
  modelQuery,
  onChangeModelQuery,
  copiedSlug,
  onCopySlug,
  reasoningEffort,
  onChangeReasoningEffort,
  targetPersonaId,
  onChangeTargetPersonaId,
  personas,
  defaultId,
  onApplyToPersona,
  onRefreshModels,
}: {
  status: SiwcAuthStatus;
  busy: boolean;
  authUrl: string | null;
  callbackListening: boolean;
  manualCallbackInput: string;
  onChangeManualCallbackInput: (next: string) => void;
  onCancelLogin: () => void;
  onCompleteLogin: () => void;
  onBeginLogin: (options?: {
    authMode?: SiwcAuthMode;
    newProfile?: boolean;
    profileId?: string;
    requestConsent?: boolean;
  }) => void;
  onSelectProfile: (profileId: string) => void;
  onLogout: () => void;
  usage: SiwcUsageResponse | null;
  usageLoading: boolean;
  usageError: string;
  onRefreshUsage: (profileId?: string | null) => void;
  models: SiwcModel[];
  filteredModels: SiwcModel[];
  modelsLoading: boolean;
  selectedModelSlug: string;
  onSelectModelSlug: (slug: string) => void;
  modelQuery: string;
  onChangeModelQuery: (q: string) => void;
  copiedSlug: string;
  onCopySlug: (slug: string) => void;
  reasoningEffort: ReasoningEffort | '';
  onChangeReasoningEffort: (effort: ReasoningEffort | '') => void;
  targetPersonaId: string;
  onChangeTargetPersonaId: (personaId: string) => void;
  personas: Persona[];
  defaultId: string;
  onApplyToPersona: () => void;
  onRefreshModels: () => void;
}) {
  return (
    <>
      {status.loginState === 'pending' && (
        <div
          role="status"
          className="flex flex-col gap-2 rounded-lg border border-warn-border bg-warn-soft px-3 py-2.5 text-[12.5px]"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {callbackListening
                ? '请在浏览器中完成 ChatGPT 授权并等待回调返回...'
                : '本地回调端口 1455 已被占用，完成浏览器授权后请将跳转的回调 URL（或 code#state）粘贴到下方完成登录。'}
            </span>
            <div className="flex items-center gap-2">
              {authUrl && (
                <a
                  href={authUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn-secondary px-2.5 py-1 text-[12px] no-underline"
                >
                  打开授权页
                </a>
              )}
              <button
                type="button"
                className="btn-secondary px-2.5 py-1 text-[12px]"
                disabled={busy}
                onClick={onCancelLogin}
              >
                取消登录
              </button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              className="settings-text-input min-w-0 flex-1"
              value={manualCallbackInput}
              disabled={busy}
              placeholder="如果浏览器未自动跳回，请粘贴完整回调 URL 或 code#state"
              aria-label="手动粘贴 OAuth 回调地址或 code#state"
              onChange={(e) => onChangeManualCallbackInput(e.target.value)}
            />
            <button
              type="button"
              className="btn-primary shrink-0 px-3 py-1.5 text-[12px]"
              disabled={busy || !manualCallbackInput.trim()}
              onClick={onCompleteLogin}
            >
              完成回调登录
            </button>
          </div>
        </div>
      )}

      {!status.connected ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn-primary"
              disabled={busy || status.loginState === 'pending'}
              onClick={() => onBeginLogin()}
            >
              <Sparkles size={14} />
              <span>Continue with ChatGPT</span>
            </button>
            {status.profiles.length > 0 && (
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || status.loginState === 'pending'}
                onClick={() => onBeginLogin({ newProfile: true })}
              >
                <UserPlus size={14} />
                <span>使用其他 ChatGPT 账号</span>
              </button>
            )}
          </div>
          {status.needsReauth && (
            <p role="alert" className="text-[12.5px]">
              {status.lastAuthError === 'invalid_grant'
                ? 'ChatGPT 授权已失效或已被撤销，请重新登录。'
                : 'ChatGPT 凭据需要重新授权。'}
            </p>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
            <span>
              当前账号：<strong>{status.email ?? status.name ?? '已连接 ChatGPT'}</strong>
              {status.accountId ? (
                <span className="muted ml-1.5 text-[11.5px]">({status.accountId})</span>
              ) : null}
            </span>
            <span className="muted">存储：{storageLabel(status.storageBackend)}</span>
          </div>

          {status.profiles.length > 1 && (
            <label className="text-[12.5px]">
              切换已保存账号
              <select
                className="settings-inline-select mt-1"
                disabled={busy}
                value={status.activeProfileId ?? ''}
                onChange={(e) => {
                  const profileId = e.target.value;
                  if (!profileId) return;
                  onSelectProfile(profileId);
                }}
              >
                {status.profiles.map((profile) => (
                  <option key={profile.profileId} value={profile.profileId}>
                    {profile.label}
                    {profile.authMode === 'codex'
                      ? '（Codex 订阅 · 查用量/联网/生图）'
                      : profile.sharingEnabled
                        ? '（旧版 SIWC · 仅对话）'
                        : '（未开启订阅调用）'}
                  </option>
                ))}
              </select>
            </label>
          )}

          {status.authMode !== 'codex' && (
            <div className="flex flex-col items-start gap-2 rounded-lg border border-warn-border bg-warn-soft px-3 py-2.5">
              <p className="text-[12.5px] leading-relaxed text-ink-primary">
                当前账号使用旧版 Sign in with ChatGPT 凭据（不支持 <code>wham/usage</code>{' '}
                查用量、Codex 联网搜索及图片生成）。升级为 Codex 订阅授权后即可全部解锁。
              </p>
              <button
                type="button"
                className="btn-primary"
                disabled={busy || status.loginState === 'pending'}
                onClick={() =>
                  onBeginLogin({
                    authMode: 'codex',
                    ...(status.activeProfileId ? { profileId: status.activeProfileId } : {}),
                  })
                }
              >
                升级为 Codex 订阅授权
              </button>
            </div>
          )}

          {!status.sharingEnabled ? (
            <div className="flex flex-col items-start gap-2 rounded-lg border border-warn-border bg-warn-soft px-3 py-2.5">
              <p className="text-[12.5px] text-ink-primary">
                已验证 ChatGPT 身份，但尚未授予订阅额度调用权限。
              </p>
              <button
                type="button"
                className="btn-primary"
                disabled={busy || status.loginState === 'pending'}
                onClick={() =>
                  onBeginLogin({
                    authMode: 'codex',
                    ...(status.activeProfileId ? { profileId: status.activeProfileId } : {}),
                    requestConsent: true,
                  })
                }
              >
                授权使用 ChatGPT Codex 订阅
              </button>
            </div>
          ) : (
            <>
              {status.codexReady && (
                <CodexQuotaSection
                  activeProfileId={status.activeProfileId}
                  usage={usage}
                  usageLoading={usageLoading}
                  usageError={usageError}
                  busy={busy}
                  onRefreshUsage={onRefreshUsage}
                />
              )}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1.45fr)_minmax(0,0.85fr)_minmax(0,1fr)_auto] sm:items-end">
                <label className="min-w-0 text-[12.5px]">
                  <span className="whitespace-nowrap">ChatGPT 可用模型</span>
                  <select
                    className="settings-inline-select mt-1"
                    disabled={busy || modelsLoading || models.length === 0}
                    value={selectedModelSlug}
                    onChange={(e) => onSelectModelSlug(e.target.value)}
                  >
                    {models.length === 0 && <option value="">暂无可用模型</option>}
                    {models.map((model) => (
                      <option key={model.slug} value={model.slug}>
                        {model.displayName.toLowerCase() === model.slug.toLowerCase()
                          ? model.displayName
                          : `${model.displayName} (${model.slug})`}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="min-w-0 text-[12.5px]">
                  <span className="whitespace-nowrap">思考强度</span>
                  <select
                    className="settings-inline-select mt-1"
                    disabled={busy}
                    value={reasoningEffort}
                    onChange={(e) => onChangeReasoningEffort(e.target.value as ReasoningEffort | '')}
                  >
                    {REASONING_EFFORT_OPTIONS.map((opt) => (
                      <option key={opt.value || 'default'} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="min-w-0 text-[12.5px]">
                  <span className="whitespace-nowrap">目标人设</span>
                  <select
                    className="settings-inline-select mt-1"
                    disabled={busy || personas.length === 0}
                    value={targetPersonaId}
                    onChange={(e) => onChangeTargetPersonaId(e.target.value)}
                  >
                    {personas.map((persona) => (
                      <option key={persona.id} value={persona.id}>
                        {persona.name}
                        {persona.id === defaultId ? '（默认）' : ''}
                      </option>
                    ))}
                  </select>
                </label>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    className="btn-primary shrink-0"
                    disabled={busy || modelsLoading || !selectedModelSlug || !targetPersonaId}
                    onClick={onApplyToPersona}
                  >
                    应用到人设
                  </button>
                  <button
                    type="button"
                    className="btn-secondary shrink-0 px-2.5"
                    title="刷新 ChatGPT 可用模型"
                    aria-label="刷新 ChatGPT 可用模型"
                    disabled={busy || modelsLoading}
                    onClick={onRefreshModels}
                  >
                    <RefreshCw size={13} className={modelsLoading ? 'animate-spin' : ''} />
                  </button>
                </div>
              </div>

              {models.length > 0 && (
                <div className="mt-1 flex flex-col gap-2 rounded-[10px] border border-border bg-canvas px-3 py-[11px]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[12px] font-medium text-ink-secondary">
                      可用订阅模型 ({models.length})
                    </span>
                    <div className="flex h-7 w-full items-center gap-2 rounded-[9px] border border-border-strong bg-canvas px-2.5 sm:w-52">
                      <Search size={12} className="shrink-0 text-ink-muted" />
                      <input
                        type="search"
                        aria-label="筛选 ChatGPT 模型"
                        placeholder="筛选模型..."
                        value={modelQuery}
                        onChange={(e) => onChangeModelQuery(e.target.value)}
                        className="!m-0 min-w-0 flex-1 !border-0 !bg-transparent !p-0 text-[13px] text-ink-primary focus:outline-none [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-cancel-button]:appearance-none"
                      />
                      {modelQuery && (
                        <button
                          type="button"
                          className="icon-btn !h-5 !w-5"
                          aria-label="清空模型筛选"
                          onClick={() => onChangeModelQuery('')}
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="max-h-[210px] divide-y divide-border overflow-y-auto rounded-[8px] border border-border bg-surface">
                    {filteredModels.length === 0 ? (
                      <p className="muted py-2 text-center text-[12px]">
                        没有匹配「{modelQuery}」的模型
                      </p>
                    ) : (
                      filteredModels.map((model) => {
                        const copied = copiedSlug === model.slug;
                        return (
                          <div key={model.slug} className="flex items-center justify-between gap-2.5 px-2.5 py-1.5">
                            <button
                              type="button"
                              className="min-w-0 flex-1 justify-start text-left"
                              onClick={() => onSelectModelSlug(model.slug)}
                            >
                              <span className="truncate text-[12.5px] font-medium text-ink-primary">
                                {model.displayName}
                              </span>
                              <code className="truncate text-[11px] text-ink-muted">
                                {model.slug}
                              </code>
                            </button>
                            <button
                              type="button"
                              className="btn-secondary shrink-0 px-2 py-0.5 text-[11px]"
                              onClick={() => onCopySlug(model.slug)}
                            >
                              {copied ? <Check size={11} /> : <Copy size={11} />}
                              <span>{copied ? '已复制' : '复制'}</span>
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              className="btn-secondary"
              disabled={busy || status.loginState === 'pending'}
              onClick={() => onBeginLogin({ newProfile: true })}
            >
              <UserPlus size={13} />
              <span>添加其他账号</span>
            </button>
            <button
              type="button"
              className="btn-secondary text-danger"
              disabled={busy}
              onClick={onLogout}
            >
              <LogOut size={13} />
              <span>退出登录</span>
            </button>
          </div>
        </div>
      )}
    </>
  );
}
