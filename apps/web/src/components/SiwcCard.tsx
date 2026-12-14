import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type Persona,
  type ReasoningEffort,
  SIWC_USAGE_SETTINGS_URL,
  type SiwcAuthMode,
  type SiwcAuthStatus,
  type SiwcModel,
  type SiwcQuotaWindow,
  type SiwcUsageResponse,
} from '@l2y/shared';
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  Gauge,
  Globe,
  Image as ImageIcon,
  LogOut,
  RefreshCw,
  Search,
  Sparkles,
  UserPlus,
  X,
} from 'lucide-react';
import { REASONING_EFFORT_OPTIONS } from '../reasoning.js';
import {
  cancelSiwcLogin,
  completeSiwcLogin,
  getCachedSiwcModels,
  getCachedSiwcStatus,
  getCachedSiwcUsage,
  getSiwcStatus,
  getSiwcUsage,
  listSiwcModels,
  logoutSiwc,
  selectSiwcProfile,
  startSiwcLogin,
  updatePersona,
} from '../api/client.js';

function storageLabel(backend: SiwcAuthStatus['storageBackend']): string {
  switch (backend) {
    case 'secret-service':
      return '系统钥匙串';
    case 'encrypted-file':
      return '本机加密存储 (AES-256-GCM)';
    default:
      return '内存会话';
  }
}

function formatWindowDuration(windowSeconds: number): string {
  if (windowSeconds <= 0) return '限额窗口';
  if (windowSeconds >= 86400) {
    const days = Math.round(windowSeconds / 86400);
    return days === 7 ? '7 天配额' : `${days} 天配额`;
  }
  if (windowSeconds >= 3600) {
    const hours = Math.round(windowSeconds / 3600);
    return `${hours} 小时配额`;
  }
  const minutes = Math.max(1, Math.round(windowSeconds / 60));
  return `${minutes} 分钟配额`;
}

function formatResetCountdown(resetsAtSeconds?: number): string {
  if (!resetsAtSeconds || !Number.isFinite(resetsAtSeconds)) return '';
  const diffSec = Math.max(0, Math.round(resetsAtSeconds - Date.now() / 1000));
  const absolute = new Date(resetsAtSeconds * 1000).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  if (diffSec < 60) return `即将重置 (${absolute})`;
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const minutes = Math.floor((diffSec % 3600) / 60);
  const relative =
    days > 0
      ? `${days}天${hours}小时后重置`
      : hours > 0
        ? `${hours}小时${minutes}分后重置`
        : `${minutes}分钟后重置`;
  return `${relative} (${absolute})`;
}

function quotaLevel(usedPercent: number): 'ok' | 'warn' | 'danger' {
  if (usedPercent >= 90) return 'danger';
  if (usedPercent >= 70) return 'warn';
  return 'ok';
}

function QuotaWindowRow({
  window: win,
  labelOverride,
}: {
  window: SiwcQuotaWindow;
  labelOverride?: string;
}) {
  const clampedUsed = Math.min(100, Math.max(0, win.usedPercent));
  const resetText = formatResetCountdown(win.resetsAt);
  return (
    <div className="siwc-quota-window">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
        <span className="font-medium text-[var(--ink-primary)]">
          {labelOverride ?? formatWindowDuration(win.windowSeconds)}
        </span>
        <span className="text-[var(--ink-secondary)]">
          已用 {Math.round(win.usedPercent)}% · 剩余 {Math.round(win.remainingPercent)}%
          {resetText ? ` · ${resetText}` : ''}
        </span>
      </div>
      <div className="siwc-quota-bar" aria-label={labelOverride ?? formatWindowDuration(win.windowSeconds)}>
        <div
          className="siwc-quota-fill"
          data-level={quotaLevel(win.usedPercent)}
          style={{ width: `${clampedUsed}%` }}
        />
      </div>
    </div>
  );
}

export function SiwcCard({
  onAuthChanged,
  onStatusChange,
  embedded = false,
  personas,
  currentId,
  defaultId,
  onApplyModel,
}: {
  onAuthChanged: () => void | Promise<void>;
  onStatusChange?: (status: SiwcAuthStatus) => void;
  embedded?: boolean;
  personas: Persona[];
  currentId?: string;
  defaultId: string;
  onApplyModel: (persona: Persona, useHere: boolean, makeDefault: boolean) => Promise<void>;
}) {
  const initialStatus = getCachedSiwcStatus();
  const initialModels = initialStatus?.connected
    ? getCachedSiwcModels(initialStatus.activeProfileId)
    : [];
  const [status, setStatus] = useState<SiwcAuthStatus | null>(initialStatus);
  const [models, setModels] = useState<SiwcModel[]>(initialModels);
  const [selectedModelSlug, setSelectedModelSlug] = useState(initialModels[0]?.slug ?? '');
  const [modelQuery, setModelQuery] = useState('');
  const [copiedSlug, setCopiedSlug] = useState('');
  const [targetPersonaId, setTargetPersonaId] = useState(currentId || defaultId);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort | ''>('');
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [callbackListening, setCallbackListening] = useState(true);
  const [manualCallbackInput, setManualCallbackInput] = useState('');
  const [usage, setUsage] = useState<SiwcUsageResponse | null>(() =>
    initialStatus?.codexReady ? getCachedSiwcUsage(initialStatus.activeProfileId) : null,
  );
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState('');
  const [busy, setBusy] = useState(false);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const modelsProfileRef = useRef<string | null>(initialStatus?.activeProfileId ?? null);

  useEffect(() => {
    if (!copiedSlug) return;
    const timer = window.setTimeout(() => setCopiedSlug(''), 1400);
    return () => window.clearTimeout(timer);
  }, [copiedSlug]);

  const applyStatus = useCallback(
    (next: SiwcAuthStatus) => {
      setStatus(next);
      onStatusChange?.(next);
    },
    [onStatusChange],
  );

  useEffect(() => {
    setTargetPersonaId((prev) =>
      personas.some((p) => p.id === prev) ? prev : (currentId || defaultId || personas[0]?.id || ''),
    );
  }, [personas, currentId, defaultId]);

  useEffect(() => {
    const target = personas.find((p) => p.id === targetPersonaId);
    setReasoningEffort(target?.reasoningEffort ?? '');
  }, [personas, targetPersonaId]);

  const loadModels = useCallback(async (profileId?: string | null, force = false) => {
    setModelsLoading(true);
    try {
      const list = await listSiwcModels(profileId ?? undefined, { force });
      modelsProfileRef.current = profileId ?? null;
      setModels(list);
      setSelectedModelSlug((current) =>
        list.some((item) => item.slug === current) ? current : (list[0]?.slug ?? ''),
      );
    } catch (err) {
      const targetKey = profileId ?? null;
      if (modelsProfileRef.current !== targetKey) {
        modelsProfileRef.current = targetKey;
        setModels([]);
        setSelectedModelSlug('');
      }
      setError(err instanceof Error ? err.message : '获取 ChatGPT 可用模型列表失败');
    } finally {
      setModelsLoading(false);
    }
  }, []);

  const loadUsage = useCallback(async (profileId?: string | null, force = false) => {
    setUsageLoading(true);
    setUsageError('');
    try {
      const res = await getSiwcUsage({
        ...(profileId ? { profileId } : {}),
        ...(force ? { force: true } : {}),
      });
      setUsage(res);
    } catch (err) {
      setUsageError(err instanceof Error ? err.message : '获取 Codex 订阅用量失败');
    } finally {
      setUsageLoading(false);
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    const next = await getSiwcStatus();
    applyStatus(next);
    if (next.loginState !== 'pending') {
      setAuthUrl(null);
      setCallbackListening(true);
    }
    if (next.connected && next.sharingEnabled) {
      if (!next.codexReady) {
        setUsage(null);
        setUsageError('');
      }
      await Promise.all([
        loadModels(next.activeProfileId),
        next.codexReady ? loadUsage(next.activeProfileId) : Promise.resolve(),
      ]);
    } else {
      modelsProfileRef.current = null;
      setModels([]);
      setSelectedModelSlug('');
      setUsage(null);
      setUsageError('');
    }
    return next;
  }, [applyStatus, loadModels, loadUsage]);

  useEffect(() => {
    void refreshStatus().catch((err: Error) => setError(err.message));
  }, [refreshStatus]);

  useEffect(() => {
    if (status?.loginState !== 'pending') return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void getSiwcStatus()
        .then(async (next) => {
          if (cancelled) return;
          applyStatus(next);
          if (next.loginState !== 'pending') {
            setAuthUrl(null);
            setManualCallbackInput('');
            setCallbackListening(true);
            await onAuthChanged();
            if (next.connected && next.sharingEnabled) {
              if (!next.codexReady) {
                setUsage(null);
                setUsageError('');
              }
              await Promise.all([
                loadModels(next.activeProfileId, true),
                next.codexReady ? loadUsage(next.activeProfileId, true) : Promise.resolve(),
              ]);
              setNote(next.codexReady ? '已连接 ChatGPT Codex 订阅账号' : '已连接 ChatGPT 账号');
            } else if (next.loginState === 'failed' && next.loginError) {
              setError(next.loginError);
            }
          }
        })
        .catch(() => {});
    }, 1200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [status?.loginState, applyStatus, loadModels, loadUsage, onAuthChanged]);

  async function runAction(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    setNote('');
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败');
    } finally {
      setBusy(false);
    }
  }

  async function beginLogin(
    options: {
      authMode?: SiwcAuthMode;
      newProfile?: boolean;
      profileId?: string;
      requestConsent?: boolean;
    } = {},
  ) {
    const started = await startSiwcLogin({
      authMode: options.authMode ?? 'codex',
      ...options,
    });
    setAuthUrl(started.authorizationUrl);
    setCallbackListening(started.callbackListening);
    setManualCallbackInput('');
    if (!started.browserOpened) {
      window.open(started.authorizationUrl, '_blank', 'noopener,noreferrer');
    }
    applyStatus(await getSiwcStatus());
  }

  const containerClass = embedded ? 'flex flex-col gap-3' : 'settings-card';

  if (!status) {
    return (
      <section className={containerClass} aria-label="Sign in with ChatGPT">
        <div className="flex items-center justify-between gap-2">
          <strong className="text-[14px] font-semibold text-[var(--ink-primary)]">
            Sign in with ChatGPT
          </strong>
        </div>
        {error ? (
          <p role="alert" className="text-[12.5px]">
            {error}
          </p>
        ) : (
          <p className="muted text-[12.5px]">正在检查 ChatGPT 登录状态...</p>
        )}
      </section>
    );
  }

  const statusBadge = !status.available
    ? { label: '非回环禁用', good: false }
    : status.connected && status.codexReady
      ? { label: 'Codex 订阅已连接', good: true }
      : status.connected && status.sharingEnabled
        ? { label: '仅基础对话（建议升级 Codex）', good: true }
        : status.connected
          ? { label: '未授订阅权', good: false }
          : { label: '未登录', good: false };

  const filteredModels = models.filter((model) => {
    const q = modelQuery.trim().toLowerCase();
    if (!q) return true;
    return model.slug.toLowerCase().includes(q) || model.displayName.toLowerCase().includes(q);
  });

  return (
    <section className={containerClass} aria-label="Sign in with ChatGPT">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <strong className="text-[13.5px] font-semibold text-[var(--ink-primary)]">
              Sign in with ChatGPT
            </strong>
            <span className={statusBadge.good ? 'status-pill good' : 'status-pill'}>
              {statusBadge.label}
            </span>
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-[var(--ink-muted)]">
            通过官方 OAuth 授权直接使用 ChatGPT Plus / Pro 订阅额度，无需配置 OpenAI API Key。
          </p>
        </div>

        {status.connected && status.sharingEnabled && (
          <a
            href={SIWC_USAGE_SETTINGS_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="btn-secondary shrink-0 px-2.5 py-1 text-[12px] no-underline"
          >
            <span>管理用量</span>
            <ExternalLink size={12} />
          </a>
        )}
      </div>

      {error && (
        <p role="alert" className="text-[12.5px]">
          {error}
        </p>
      )}
      {note && (
        <p role="status" className="success text-[12.5px] font-medium">
          {note}
        </p>
      )}

      {!status.available ? (
        <p className="muted text-[12.5px]">
          当前服务端未监听本地回环地址（127.0.0.1），基于安全限制已禁用 ChatGPT 本地 OAuth 登录。
        </p>
      ) : (
        <>
          {status.loginState === 'pending' && (
            <div
              role="status"
              className="flex flex-col gap-2 rounded-lg border border-[var(--warn-border)] bg-[var(--warn-soft)] px-3 py-2.5 text-[12.5px]"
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
                    onClick={() =>
                      void runAction(async () => {
                        const next = await cancelSiwcLogin();
                        applyStatus(next);
                        setAuthUrl(null);
                        setManualCallbackInput('');
                        setCallbackListening(true);
                        setNote('已取消 ChatGPT 登录');
                      })
                    }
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
                  onChange={(e) => setManualCallbackInput(e.target.value)}
                />
                <button
                  type="button"
                  className="btn-primary shrink-0 px-3 py-1.5 text-[12px]"
                  disabled={busy || !manualCallbackInput.trim()}
                  onClick={() =>
                    void runAction(async () => {
                      const next = await completeSiwcLogin(manualCallbackInput);
                      applyStatus(next);
                      setAuthUrl(null);
                      setManualCallbackInput('');
                      setCallbackListening(true);
                      await onAuthChanged();
                      if (next.connected && next.sharingEnabled) {
                        if (!next.codexReady) {
                          setUsage(null);
                          setUsageError('');
                        }
                        await Promise.all([
                          loadModels(next.activeProfileId, true),
                          next.codexReady ? loadUsage(next.activeProfileId, true) : Promise.resolve(),
                        ]);
                        setNote(next.codexReady ? '已完成 ChatGPT Codex 订阅授权' : '已完成 ChatGPT 登录');
                      }
                    })
                  }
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
                  onClick={() => void runAction(() => beginLogin())}
                >
                  <Sparkles size={14} />
                  <span>Continue with ChatGPT</span>
                </button>
                {status.profiles.length > 0 && (
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={busy || status.loginState === 'pending'}
                    onClick={() => void runAction(() => beginLogin({ newProfile: true }))}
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
                      void runAction(async () => {
                        const next = await selectSiwcProfile(profileId);
                        applyStatus(next);
                        const cachedModels = getCachedSiwcModels(next.activeProfileId);
                        modelsProfileRef.current = next.activeProfileId ?? null;
                        setModels(cachedModels);
                        setSelectedModelSlug((current) =>
                          cachedModels.some((item) => item.slug === current)
                            ? current
                            : (cachedModels[0]?.slug ?? ''),
                        );
                        setUsage(next.codexReady ? getCachedSiwcUsage(next.activeProfileId) : null);
                        setUsageError('');
                        await onAuthChanged();
                        if (next.connected && next.sharingEnabled) {
                          await Promise.all([
                            loadModels(next.activeProfileId),
                            next.codexReady ? loadUsage(next.activeProfileId) : Promise.resolve(),
                          ]);
                        } else {
                          modelsProfileRef.current = null;
                          setModels([]);
                          setSelectedModelSlug('');
                          setUsage(null);
                          setUsageError('');
                        }
                      });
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
                <div className="flex flex-col items-start gap-2 rounded-lg border border-[var(--warn-border)] bg-[var(--warn-soft)] px-3 py-2.5">
                  <p className="text-[12.5px] leading-relaxed text-[var(--ink-primary)]">
                    当前账号使用旧版 Sign in with ChatGPT 凭据（不支持 <code>wham/usage</code>{' '}
                    查用量、Codex 联网搜索及图片生成）。升级为 Codex 订阅授权后即可全部解锁。
                  </p>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={busy || status.loginState === 'pending'}
                    onClick={() =>
                      void runAction(() =>
                        beginLogin({
                          authMode: 'codex',
                          ...(status.activeProfileId ? { profileId: status.activeProfileId } : {}),
                        }),
                      )
                    }
                  >
                    升级为 Codex 订阅授权
                  </button>
                </div>
              )}

              {!status.sharingEnabled ? (
                <div className="flex flex-col items-start gap-2 rounded-lg border border-[var(--warn-border)] bg-[var(--warn-soft)] px-3 py-2.5">
                  <p className="text-[12.5px] text-[var(--ink-primary)]">
                    已验证 ChatGPT 身份，但尚未授予订阅额度调用权限。
                  </p>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={busy || status.loginState === 'pending'}
                    onClick={() =>
                      void runAction(() =>
                        beginLogin({
                          authMode: 'codex',
                          ...(status.activeProfileId ? { profileId: status.activeProfileId } : {}),
                          requestConsent: true,
                        }),
                      )
                    }
                  >
                    授权使用 ChatGPT Codex 订阅
                  </button>
                </div>
              ) : (
                <>
                  {status.codexReady && (
                    <>
                      <div className="siwc-capability-strip" aria-label="Codex 订阅已解锁能力">
                        <span className="siwc-capability-chip">
                          <Gauge size={12} />
                          <span>实时查用量</span>
                        </span>
                        <span className="siwc-capability-chip">
                          <Globe size={12} />
                          <span>联网搜索 / 读网页</span>
                        </span>
                        <span className="siwc-capability-chip">
                          <ImageIcon size={12} />
                          <span>图片生成与编辑</span>
                        </span>
                      </div>

                      <div className="siwc-quota-box" aria-label="Codex 订阅实时用量">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <strong className="text-[12.5px] font-semibold text-[var(--ink-primary)]">
                              Codex 订阅用量
                            </strong>
                            {usage?.usage.planType && (
                              <span className="status-pill good uppercase">{usage.usage.planType}</span>
                            )}
                          </div>
                          <div className="flex items-center gap-2">
                            {usage?.usage.fetchedAt && (
                              <span className="muted text-[11px]">
                                更新于{' '}
                                {new Date(usage.usage.fetchedAt).toLocaleTimeString('zh-CN', {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                  second: '2-digit',
                                })}
                              </span>
                            )}
                            <button
                              type="button"
                              className="btn-secondary px-2 py-1 text-[11.5px]"
                              disabled={busy || usageLoading}
                              onClick={() => void loadUsage(status.activeProfileId, true)}
                            >
                              <RefreshCw size={12} className={usageLoading ? 'animate-spin' : undefined} />
                              <span>刷新用量</span>
                            </button>
                          </div>
                        </div>

                        {usageError && (
                          <p role="alert" className="text-[12px]">
                            {usageError}
                          </p>
                        )}

                        {usageLoading && !usage && !usageError && (
                          <p className="muted text-[12px]">正在读取 ChatGPT 订阅实时用量...</p>
                        )}

                        {usage && (
                          <>
                            {(usage.usage.rateLimitReachedType || usage.usage.spendControlReached) && (
                              <div className="flex items-center gap-1.5 rounded-md border border-[var(--warn-border)] bg-[var(--warn-soft)] px-2.5 py-1.5 text-[12px] text-[var(--ink-primary)]">
                                <AlertTriangle size={13} className="shrink-0 text-[var(--warn)]" />
                                <span>
                                  {usage.usage.rateLimitReachedType
                                    ? `已触发订阅限流：${usage.usage.rateLimitReachedType}`
                                    : '已达到消费控制上限'}
                                </span>
                              </div>
                            )}

                            {usage.usage.rateLimits.length === 0 &&
                            !usage.usage.chatPass?.windows.length ? (
                              <p className="muted text-[12px]">当前订阅暂无窗口配额限制数据。</p>
                            ) : (
                              <>
                                {usage.usage.rateLimits.map((group, groupIdx) => (
                                  <div
                                    key={`${group.id}-${groupIdx}`}
                                    className="siwc-quota-group"
                                  >
                                    {(group.name || usage.usage.rateLimits.length > 1) && (
                                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] font-medium text-[var(--ink-muted)]">
                                        <span>{group.name ?? group.id}</span>
                                      </div>
                                    )}
                                    {group.windows.map((win, winIdx) => (
                                      <QuotaWindowRow
                                        key={`${group.id}-w-${win.windowSeconds}-${winIdx}`}
                                        window={win}
                                      />
                                    ))}
                                  </div>
                                ))}

                                {usage.usage.chatPass && usage.usage.chatPass.windows.length > 0 && (
                                  <div className="siwc-quota-group">
                                    <div className="text-[11.5px] font-medium text-[var(--ink-muted)]">
                                      Chat Pass 配额
                                    </div>
                                    {usage.usage.chatPass.windows.map((win, winIdx) => (
                                      <QuotaWindowRow
                                        key={`chatpass-${win.windowSeconds}-${winIdx}`}
                                        window={win}
                                        labelOverride={`Chat Pass (${formatWindowDuration(win.windowSeconds)})`}
                                      />
                                    ))}
                                  </div>
                                )}
                              </>
                            )}

                            {(usage.usage.credits ||
                              usage.usage.individualLimit ||
                              usage.usage.resetCredits) && (
                              <div className="flex flex-col gap-1 border-t border-[var(--border-subtle)] pt-2 text-[11.5px] text-[var(--ink-muted)]">
                                {usage.usage.credits && (
                                  <div>
                                    可用额度：
                                    <strong className="text-[var(--ink-primary)]">
                                      {usage.usage.credits.unlimited
                                        ? '无限制'
                                        : (usage.usage.credits.balance ?? '已启用')}
                                    </strong>
                                    {usage.usage.credits.approxLocalMessages
                                      ? ` · 本地约 ${usage.usage.credits.approxLocalMessages[0]}~${usage.usage.credits.approxLocalMessages[1]} 条`
                                      : ''}
                                    {usage.usage.credits.approxCloudMessages
                                      ? ` · 云端约 ${usage.usage.credits.approxCloudMessages[0]}~${usage.usage.credits.approxCloudMessages[1]} 条`
                                      : ''}
                                    {usage.usage.credits.expiresAt
                                      ? ` · 到期 ${new Date(usage.usage.credits.expiresAt).toLocaleDateString('zh-CN')}`
                                      : ''}
                                  </div>
                                )}
                                {usage.usage.individualLimit && (
                                  <div>
                                    个人限额：已用 {usage.usage.individualLimit.used} /{' '}
                                    {usage.usage.individualLimit.limit}（剩余{' '}
                                    {Math.round(usage.usage.individualLimit.remainingPercent)}%）
                                    {usage.usage.individualLimit.resetsAt
                                      ? ` · ${formatResetCountdown(usage.usage.individualLimit.resetsAt)}`
                                      : ''}
                                  </div>
                                )}
                                {usage.usage.resetCredits && (
                                  <div>
                                    可自动重置次数：{usage.usage.resetCredits.availableCount}
                                    {usage.usage.resetCredits.nextExpiresAt
                                      ? ` · 下次到期 ${new Date(usage.usage.resetCredits.nextExpiresAt).toLocaleDateString('zh-CN')}`
                                      : ''}
                                  </div>
                                )}
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    </>
                  )}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1.45fr)_minmax(0,0.85fr)_minmax(0,1fr)_auto] sm:items-end">
                    <label className="min-w-0 text-[12.5px]">
                      <span className="whitespace-nowrap">ChatGPT 可用模型</span>
                      <select
                        className="settings-inline-select mt-1"
                        disabled={busy || modelsLoading || models.length === 0}
                        value={selectedModelSlug}
                        onChange={(e) => setSelectedModelSlug(e.target.value)}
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
                        onChange={(e) => setReasoningEffort(e.target.value as ReasoningEffort | '')}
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
                        onChange={(e) => setTargetPersonaId(e.target.value)}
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
                        onClick={() =>
                          void runAction(async () => {
                            const updated = await updatePersona(targetPersonaId, {
                              provider: 'chatgpt-oauth',
                              model: selectedModelSlug,
                              reasoningEffort,
                              baseUrl: '',
                            });
                            await onApplyModel(
                              updated,
                              Boolean(currentId),
                              targetPersonaId === defaultId,
                            );
                            setNote(`已将人设「${updated.name}」切换为 ChatGPT (${selectedModelSlug})`);
                          })
                        }
                      >
                        应用到人设
                      </button>
                      <button
                        type="button"
                        className="btn-secondary shrink-0 px-2.5"
                        title="刷新 ChatGPT 可用模型"
                        aria-label="刷新 ChatGPT 可用模型"
                        disabled={busy || modelsLoading}
                        onClick={() =>
                          void runAction(async () => {
                            await loadModels(status.activeProfileId, true);
                            setNote('已刷新 ChatGPT 模型目录');
                          })
                        }
                      >
                        <RefreshCw size={13} className={modelsLoading ? 'animate-spin' : ''} />
                      </button>
                    </div>
                  </div>

                  {models.length > 0 && (
                    <div className="provider-test-box mt-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
                          可用订阅模型 ({models.length})
                        </span>
                        <div className="memory-search-bar !h-7 w-full sm:w-52">
                          <Search size={12} className="shrink-0 text-[var(--ink-muted)]" />
                          <input
                            type="search"
                            aria-label="筛选 ChatGPT 模型"
                            placeholder="筛选模型..."
                            value={modelQuery}
                            onChange={(e) => setModelQuery(e.target.value)}
                          />
                          {modelQuery && (
                            <button
                              type="button"
                              className="icon-btn !h-5 !w-5"
                              aria-label="清空模型筛选"
                              onClick={() => setModelQuery('')}
                            >
                              <X size={11} />
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="provider-model-list">
                        {filteredModels.length === 0 ? (
                          <p className="muted py-2 text-center text-[12px]">
                            没有匹配「{modelQuery}」的模型
                          </p>
                        ) : (
                          filteredModels.map((model) => {
                            const copied = copiedSlug === model.slug;
                            return (
                              <div key={model.slug} className="provider-model-row">
                                <button
                                  type="button"
                                  className="min-w-0 flex-1 justify-start text-left"
                                  onClick={() => setSelectedModelSlug(model.slug)}
                                >
                                  <span className="truncate text-[12.5px] font-medium text-[var(--ink-primary)]">
                                    {model.displayName}
                                  </span>
                                  <code className="truncate text-[11px] text-[var(--ink-muted)]">
                                    {model.slug}
                                  </code>
                                </button>
                                <button
                                  type="button"
                                  className="btn-secondary shrink-0 px-2 py-0.5 text-[11px]"
                                  onClick={() => {
                                    void navigator.clipboard
                                      .writeText(model.slug)
                                      .then(() => setCopiedSlug(model.slug))
                                      .catch(() => {});
                                  }}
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
                  onClick={() => void runAction(() => beginLogin({ newProfile: true }))}
                >
                  <UserPlus size={13} />
                  <span>添加其他账号</span>
                </button>
                <button
                  type="button"
                  className="btn-secondary text-[var(--danger)]"
                  disabled={busy}
                  onClick={() =>
                    void runAction(async () => {
                      const result = await logoutSiwc(status.activeProfileId ?? undefined);
                      applyStatus(result.status);
                      modelsProfileRef.current = result.status.activeProfileId ?? null;
                      setModels([]);
                      setSelectedModelSlug('');
                      setUsage(null);
                      setUsageError('');
                      await onAuthChanged();
                      if (result.status.connected && result.status.sharingEnabled) {
                        await Promise.all([
                          loadModels(result.status.activeProfileId),
                          result.status.codexReady
                            ? loadUsage(result.status.activeProfileId)
                            : Promise.resolve(),
                        ]);
                      }
                      setNote(
                        result.revokedRemotely
                          ? '已退出 ChatGPT 登录并撤销远程令牌'
                          : '已清除本机 ChatGPT 凭据',
                      );
                    })
                  }
                >
                  <LogOut size={13} />
                  <span>退出登录</span>
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
