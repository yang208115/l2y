import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type Persona,
  type ReasoningEffort,
  SIWC_USAGE_SETTINGS_URL,
  type SiwcAuthMode,
  type SiwcAuthStatus,
  type SiwcModel,
  type SiwcUsageResponse,
} from '@l2y/shared';
import { ExternalLink } from 'lucide-react';
import { copyTextToClipboard } from '../lib/clipboard.js';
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
import { AuthAndModelsSection } from './siwc/AuthAndModelsSection.js';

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
          <strong className="text-[14px] font-semibold text-ink-primary">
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
            <strong className="text-[13.5px] font-semibold text-ink-primary">
              Sign in with ChatGPT
            </strong>
            <span className={statusBadge.good ? 'status-pill good' : 'status-pill'}>
              {statusBadge.label}
            </span>
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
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
        <AuthAndModelsSection
          status={status}
          busy={busy}
          authUrl={authUrl}
          callbackListening={callbackListening}
          manualCallbackInput={manualCallbackInput}
          onChangeManualCallbackInput={setManualCallbackInput}
          onCancelLogin={() =>
            void runAction(async () => {
              const next = await cancelSiwcLogin();
              applyStatus(next);
              setAuthUrl(null);
              setManualCallbackInput('');
              setCallbackListening(true);
              setNote('已取消 ChatGPT 登录');
            })
          }
          onCompleteLogin={() =>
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
          onBeginLogin={(opts) => void runAction(() => beginLogin(opts))}
          onSelectProfile={(profileId) =>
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
            })
          }
          onLogout={() =>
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
          usage={usage}
          usageLoading={usageLoading}
          usageError={usageError}
          onRefreshUsage={(profileId) => void loadUsage(profileId, true)}
          models={models}
          filteredModels={filteredModels}
          modelsLoading={modelsLoading}
          selectedModelSlug={selectedModelSlug}
          onSelectModelSlug={setSelectedModelSlug}
          modelQuery={modelQuery}
          onChangeModelQuery={setModelQuery}
          copiedSlug={copiedSlug}
          onCopySlug={(slug) => {
            void copyTextToClipboard(slug).then((ok) => {
              if (ok) setCopiedSlug(slug);
            });
          }}
          reasoningEffort={reasoningEffort}
          onChangeReasoningEffort={setReasoningEffort}
          targetPersonaId={targetPersonaId}
          onChangeTargetPersonaId={setTargetPersonaId}
          personas={personas}
          defaultId={defaultId}
          onApplyToPersona={() =>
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
          onRefreshModels={() =>
            void runAction(async () => {
              await loadModels(status.activeProfileId, true);
              setNote('已刷新 ChatGPT 模型目录');
            })
          }
        />
      )}
    </section>
  );
}
