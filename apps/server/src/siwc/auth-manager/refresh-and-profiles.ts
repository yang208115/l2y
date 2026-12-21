import type { SiwcAuthMode, SiwcAuthStatus, SiwcProfileSummary } from '@l2y/shared';
import {
  CODEX_JWT_PROFILE_CLAIM,
  CODEX_OAUTH_CLIENT_ID,
  SIWC_DIRECT_SCOPE,
  SIWC_DYNAMIC_CLIENT_ID,
  SIWC_RESOURCE,
  SIWC_TERMINAL_REFRESH_ERRORS,
} from '../constants.js';
import type { SiwcCredentialStore } from '../credential-store.js';
import {
  type SiwcEndpoints,
  SiwcError,
  type SiwcLogger,
  type SiwcProfileRecord,
} from '../types.js';
import {
  assertRefreshCurrent,
  type ConnectedProfile,
  decodeJwtPayload,
  extractCodexAccountId,
  isPlainObject,
  normalizeEmail,
  parseTokenResponse,
  resolveProfileIdFromRef,
  sleep,
} from './types-and-jwt.js';

export interface RefreshProfileDeps {
  readonly store: SiwcCredentialStore;
  readonly fetcher: typeof globalThis.fetch;
  readonly endpoints: SiwcEndpoints;
  readonly customRevocationUrl: boolean;
  readonly logger: SiwcLogger | undefined;
  readonly refreshRetryDelaysMs: readonly number[];
  readonly clock: { now(): number };
  readonly getDiscoveredRevocationUrl: () => string | null;
  readonly setDiscoveredRevocationUrl: (url: string) => void;
  readonly notifyChange: () => void;
}

export function isProfileReadySyncState(
  available: boolean,
  store: SiwcCredentialStore,
  reference = 'siwc:active',
): boolean {
  if (!available) return false;
  const profile = resolveProfileIdFromRef(store.getSnapshot(), reference);
  if (!profile?.tokens || profile.needsReauth) return false;
  if (profile.authMode === 'codex') {
    return Boolean(profile.accountId || extractCodexAccountId(profile.tokens.accessToken));
  }
  return profile.tokens.scopes.includes(SIWC_DIRECT_SCOPE);
}

export function isCodexReadySyncState(
  available: boolean,
  store: SiwcCredentialStore,
  reference = 'siwc:active',
): boolean {
  if (!available) return false;
  const profile = resolveProfileIdFromRef(store.getSnapshot(), reference);
  if (!profile?.tokens || profile.needsReauth || profile.authMode !== 'codex') return false;
  return Boolean(profile.accountId || extractCodexAccountId(profile.tokens.accessToken));
}

export function buildAuthStatusSnapshot(params: {
  available: boolean;
  store: SiwcCredentialStore;
  loginState: 'idle' | 'pending' | 'failed' | 'cancelled';
  loginError: string | null;
}): SiwcAuthStatus {
  const snapshot = params.store.getSnapshot();
  const active = resolveProfileIdFromRef(snapshot);
  const profiles: SiwcProfileSummary[] = snapshot.profiles.map((profile) => {
    const authMode: SiwcAuthMode = profile.authMode === 'codex' ? 'codex' : 'siwc';
    const accountId = profile.accountId ?? null;
    const connected =
      Boolean(profile.tokens) &&
      !profile.needsReauth &&
      (authMode === 'siwc' || Boolean(accountId));
    return {
      profileId: profile.profileId,
      label: profile.label,
      email: profile.email,
      name: profile.name,
      authMode,
      accountId,
      connected,
      sharingEnabled:
        authMode === 'codex'
          ? connected
          : Boolean(profile.tokens?.scopes.includes(SIWC_DIRECT_SCOPE)),
      needsReauth: profile.needsReauth,
      active: active?.profileId === profile.profileId,
    };
  });

  const activeSummary = profiles.find((item) => item.active);
  const activeAuthMode: SiwcAuthMode | null = active
    ? active.authMode === 'codex'
      ? 'codex'
      : 'siwc'
    : null;

  return {
    available: params.available,
    connected: activeSummary?.connected ?? false,
    authMode: activeAuthMode,
    accountId: activeSummary?.accountId ?? null,
    codexReady: isCodexReadySyncState(params.available, params.store),
    sharingEnabled: activeSummary?.sharingEnabled ?? false,
    needsReauth: active?.needsReauth ?? false,
    lastAuthError: active?.lastAuthError ?? null,
    activeProfileId: active?.profileId ?? null,
    email: active?.email ?? null,
    name: active?.name ?? null,
    expiresAt: active?.tokens ? new Date(active.tokens.expiresAt).toISOString() : null,
    storageBackend: params.store.backendKind,
    loginState: params.loginState,
    loginError: params.loginError,
    profiles,
  };
}

async function updateRefreshedProfile(
  store: SiwcCredentialStore,
  profile: ConnectedProfile,
  update: (item: SiwcProfileRecord) => SiwcProfileRecord,
): Promise<void> {
  await store.update((current) => {
    // Check inside the serialized write, after any queued logout or login.
    assertRefreshCurrent(current, profile);
    return {
      ...current,
      profiles: current.profiles.map((item) =>
        item.profileId === profile.profileId ? update(item) : item,
      ),
    };
  });
}

async function markAuthInvalid(
  deps: Pick<RefreshProfileDeps, 'store' | 'notifyChange'>,
  profile: ConnectedProfile,
  errorCode: string,
): Promise<void> {
  await updateRefreshedProfile(deps.store, profile, (item) => ({
    ...item,
    needsReauth: true,
    lastAuthError: errorCode,
    tokens: null,
  }));
  deps.notifyChange();
}

export async function performProfileRefresh(
  deps: RefreshProfileDeps,
  profile: ConnectedProfile,
): Promise<string> {
  const isCodex = profile.authMode === 'codex';
  const clientId = isCodex ? CODEX_OAUTH_CLIENT_ID : profile.clientId;
  if (!clientId || (!isCodex && clientId === SIWC_DYNAMIC_CLIENT_ID)) {
    await markAuthInvalid(deps, profile, 'invalid_client');
    throw new SiwcError('SIWC_AUTH_EXPIRED', 'ChatGPT 客户端注册信息无效，请重新登录');
  }
  if (!profile.tokens.refreshToken) {
    await markAuthInvalid(deps, profile, 'missing_refresh_token');
    throw new SiwcError('SIWC_AUTH_EXPIRED', '缺少 Refresh Token，请重新登录 ChatGPT');
  }

  const requestBody = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: profile.tokens.refreshToken,
    ...(isCodex ? {} : { resource: SIWC_RESOURCE }),
  });
  const tokenUrl = isCodex ? deps.endpoints.codexTokenUrl : deps.endpoints.tokenUrl;

  const maxAttempts = deps.refreshRetryDelaysMs.length + 1;
  let lastTransientError: SiwcError | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) assertRefreshCurrent(deps.store.getSnapshot(), profile);
    try {
      const response = await deps.fetcher(tokenUrl, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: requestBody,
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });

      const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      assertRefreshCurrent(deps.store.getSnapshot(), profile);
      if (!response.ok) {
        const errorCode =
          payload && typeof payload.error === 'string'
            ? payload.error
            : payload &&
                typeof payload.error === 'object' &&
                payload.error !== null &&
                typeof (payload.error as { code?: unknown }).code === 'string'
              ? (payload.error as { code: string }).code
              : undefined;

        if (
          response.status === 400 ||
          response.status === 401 ||
          (errorCode && SIWC_TERMINAL_REFRESH_ERRORS.has(errorCode))
        ) {
          await markAuthInvalid(deps, profile, errorCode ?? `http_${response.status}`);
          deps.logger?.error?.({ event: 'siwc.refresh_invalidated' });
          throw new SiwcError('SIWC_AUTH_EXPIRED', 'ChatGPT 授权已失效或被撤销，请重新登录');
        }

        lastTransientError = new SiwcError(
          'SIWC_TRANSIENT_NETWORK_ERROR',
          `刷新 ChatGPT 令牌暂时失败（HTTP ${response.status}）`,
          true,
        );
        const delay = deps.refreshRetryDelaysMs[attempt];
        if (delay !== undefined) {
          await sleep(delay);
          continue;
        }
        throw lastTransientError;
      }

      const parsed = parseTokenResponse(payload, { requireIdToken: false });
      const effectiveRefreshToken = parsed.refreshToken ?? profile.tokens.refreshToken;
      const effectiveScopes = parsed.scopes.length > 0 ? parsed.scopes : profile.tokens.scopes;
      const effectiveIdToken = parsed.idToken ?? profile.tokens.idToken;
      const expiresAt = deps.clock.now() + parsed.expiresIn * 1000;
      const savedAt = new Date(deps.clock.now()).toISOString();

      let nextAccountId = profile.accountId ?? null;
      let nextEmail = profile.email;
      let nextName = profile.name;
      if (isCodex) {
        const extractedAccountId = extractCodexAccountId(parsed.accessToken);
        const accountId = profile.accountId || extractCodexAccountId(profile.tokens.accessToken);
        if (extractedAccountId && accountId && extractedAccountId !== accountId) {
          await markAuthInvalid(deps, profile, 'account_id_mismatch');
          throw new SiwcError('SIWC_AUTH_EXPIRED', '刷新后的 ChatGPT 账号不一致，请重新登录');
        }
        nextAccountId = extractedAccountId ?? accountId;
        if (!nextAccountId) {
          await markAuthInvalid(deps, profile, 'missing_account_id');
          throw new SiwcError('SIWC_AUTH_EXPIRED', '刷新后的令牌缺少 accountId，请重新登录');
        }
        const accessPayload = decodeJwtPayload(parsed.accessToken);
        const profileClaim =
          accessPayload && isPlainObject(accessPayload[CODEX_JWT_PROFILE_CLAIM])
            ? accessPayload[CODEX_JWT_PROFILE_CLAIM]
            : null;
        nextEmail =
          normalizeEmail(profileClaim?.email) ??
          normalizeEmail(accessPayload?.email) ??
          profile.email;
        if (typeof profileClaim?.name === 'string' && profileClaim.name.trim()) {
          nextName = profileClaim.name.trim();
        }
      }

      await updateRefreshedProfile(deps.store, profile, (item) => ({
        ...item,
        authMode: isCodex ? 'codex' : 'siwc',
        accountId: nextAccountId,
        email: nextEmail,
        name: nextName,
        needsReauth: false,
        lastAuthError: null,
        tokens: {
          accessToken: parsed.accessToken,
          refreshToken: effectiveRefreshToken,
          idToken: effectiveIdToken,
          tokenType: parsed.tokenType,
          expiresAt,
          scopes: effectiveScopes,
          savedAt,
        },
      }));

      if (!isCodex && !effectiveScopes.includes(SIWC_DIRECT_SCOPE)) {
        throw new SiwcError(
          'SIWC_PLAN_USAGE_NOT_ENABLED',
          '当前 ChatGPT 登录未包含订阅额度调用权限，请重新授权',
        );
      }

      deps.logger?.info?.({ event: 'siwc.refresh_succeeded' });
      return parsed.accessToken;
    } catch (error) {
      if (error instanceof SiwcError && !error.retryable) throw error;
      assertRefreshCurrent(deps.store.getSnapshot(), profile);
      lastTransientError =
        error instanceof SiwcError
          ? error
          : new SiwcError('SIWC_TRANSIENT_NETWORK_ERROR', '刷新 ChatGPT 令牌时网络异常', true);
      const delay = deps.refreshRetryDelaysMs[attempt];
      if (
        delay !== undefined &&
        !(error instanceof SiwcError && error.code === 'SIWC_AUTH_EXPIRED')
      ) {
        await sleep(delay);
        continue;
      }
      throw lastTransientError;
    }
  }

  throw (
    lastTransientError ??
    new SiwcError('SIWC_TRANSIENT_NETWORK_ERROR', '刷新 ChatGPT 令牌暂时不可用', true)
  );
}

async function resolveRevocationUrl(deps: RefreshProfileDeps): Promise<string> {
  const cached = deps.getDiscoveredRevocationUrl();
  if (cached) return cached;
  if (deps.customRevocationUrl) {
    deps.setDiscoveredRevocationUrl(deps.endpoints.revocationUrl);
    return deps.endpoints.revocationUrl;
  }
  try {
    const response = await deps.fetcher(deps.endpoints.openidConfigUrl, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    if (response.ok) {
      const metadata = (await response.json().catch(() => null)) as {
        revocation_endpoint?: unknown;
      } | null;
      if (
        metadata &&
        typeof metadata.revocation_endpoint === 'string' &&
        /^https?:\/\//.test(metadata.revocation_endpoint)
      ) {
        deps.setDiscoveredRevocationUrl(metadata.revocation_endpoint);
        return metadata.revocation_endpoint;
      }
    }
  } catch {
    /* Fall back to verified default revocation endpoint. */
  }
  return deps.endpoints.revocationUrl;
}

export async function revokeProfileRefreshToken(
  deps: RefreshProfileDeps,
  refreshToken: string,
  clientId: string,
): Promise<boolean> {
  const revocationUrl = await resolveRevocationUrl(deps);
  const delays = [0, ...deps.refreshRetryDelaysMs];
  for (const delay of delays) {
    if (delay > 0) await sleep(delay);
    try {
      const response = await deps.fetcher(revocationUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: refreshToken,
          token_type_hint: 'refresh_token',
          client_id: clientId,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) return true;
      if (response.status >= 400 && response.status < 500) return false;
    } catch {
      /* Retry bounded transient failures before returning false. */
    }
  }
  return false;
}
