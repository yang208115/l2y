import { randomUUID } from 'node:crypto';
import type {
  SiwcAuthMode,
  SiwcAuthStatus,
  SiwcLoginInput,
  SiwcLogoutResult,
  SiwcProfileSummary,
} from '@l2y/shared';
import {
  CODEX_BACKEND_BASE_URL,
  CODEX_JWT_AUTH_CLAIM,
  CODEX_JWT_PROFILE_CLAIM,
  CODEX_OAUTH_AUTHORIZE_URL,
  CODEX_OAUTH_CLIENT_ID,
  CODEX_OAUTH_REDIRECT_PORT,
  CODEX_OAUTH_SCOPE,
  CODEX_OAUTH_TOKEN_URL,
  SIWC_AGENT_NAME_HINT,
  SIWC_API_BASE_URL,
  SIWC_AUTHORIZE_URL,
  SIWC_DIRECT_SCOPE,
  SIWC_DYNAMIC_CLIENT_ID,
  SIWC_EXPIRY_REFRESH_SKEW_MS,
  SIWC_ISSUER,
  SIWC_JWKS_URL,
  SIWC_LOGIN_TIMEOUT_MS,
  SIWC_OPENID_CONFIG_URL,
  SIWC_RESOURCE,
  SIWC_REVOCATION_URL,
  SIWC_TERMINAL_REFRESH_ERRORS,
  SIWC_TOKEN_URL,
} from './constants.js';
import type { SiwcCredentialStore } from './credential-store.js';
import { JwksCache, verifyIdToken } from './id-token.js';
import {
  buildAuthorizationUrl,
  buildCodexAuthorizationUrl,
  generateOAuthRandom,
  generatePkce,
  openSystemBrowser,
  startCallbackServer,
  startCodexCallbackSession,
} from './oauth.js';
import {
  type SiwcAuthContext,
  type SiwcEndpoints,
  SiwcError,
  type SiwcLogger,
  type SiwcProfileRecord,
  type SiwcSession,
  type SiwcStoreData,
  type SiwcTokenSet,
} from './types.js';

export interface SiwcAuthManagerOptions {
  store: SiwcCredentialStore;
  available?: boolean;
  agentNameHint?: string;
  fetch?: typeof globalThis.fetch;
  logger?: SiwcLogger;
  openBrowser?: (url: string) => Promise<boolean>;
  endpoints?: Partial<SiwcEndpoints>;
  loginTimeoutMs?: number;
  callbackPort?: number;
  codexCallbackPort?: number;
  refreshRetryDelaysMs?: readonly number[];
  clock?: { now(): number };
}

export interface SiwcStartedLogin {
  attemptId: string;
  authMode: SiwcAuthMode;
  authorizationUrl: string;
  redirectUri: string;
  browserOpened: boolean;
  callbackListening: boolean;
  completion: Promise<SiwcAuthStatus>;
}

interface ActiveLoginAttempt {
  attemptId: string;
  authMode: SiwcAuthMode;
  controller: AbortController;
  closeServer: () => Promise<void>;
  submitManual?: (rawInput: string) => void;
  completion: Promise<SiwcAuthStatus>;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 254 && EMAIL_PATTERN.test(trimmed) ? trimmed : null;
}

function decodeJwtPayload(token: string | null | undefined): Record<string, unknown> | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function extractCodexAccountId(token: string | null | undefined): string | null {
  const payload = decodeJwtPayload(token);
  const claim = payload && isPlainObject(payload[CODEX_JWT_AUTH_CLAIM]) ? payload[CODEX_JWT_AUTH_CLAIM] : null;
  const accountId = claim?.chatgpt_account_id;
  return typeof accountId === 'string' && accountId.trim() ? accountId.trim() : null;
}

function extractCodexClaims(
  accessToken: string,
  idToken: string | null,
): { accountId: string; subject: string; email: string | null; name: string | null } {
  const accessPayload = decodeJwtPayload(accessToken);
  const idPayload = decodeJwtPayload(idToken);
  const authClaim =
    (accessPayload && isPlainObject(accessPayload[CODEX_JWT_AUTH_CLAIM])
      ? accessPayload[CODEX_JWT_AUTH_CLAIM]
      : null) ??
    (idPayload && isPlainObject(idPayload[CODEX_JWT_AUTH_CLAIM]) ? idPayload[CODEX_JWT_AUTH_CLAIM] : null);
  const accountId =
    typeof authClaim?.chatgpt_account_id === 'string' && authClaim.chatgpt_account_id.trim()
      ? authClaim.chatgpt_account_id.trim()
      : null;
  if (!accountId) {
    throw new SiwcError(
      'SIWC_OAUTH_ERROR',
      '无法从 ChatGPT 订阅令牌中提取 accountId，请确认当前账号已开通 ChatGPT/Codex 订阅',
    );
  }
  const profileClaim =
    accessPayload && isPlainObject(accessPayload[CODEX_JWT_PROFILE_CLAIM])
      ? accessPayload[CODEX_JWT_PROFILE_CLAIM]
      : null;
  const email =
    normalizeEmail(profileClaim?.email) ??
    normalizeEmail(idPayload?.email) ??
    normalizeEmail(accessPayload?.email);
  const name =
    typeof idPayload?.name === 'string' && idPayload.name.trim()
      ? idPayload.name.trim()
      : typeof profileClaim?.name === 'string' && profileClaim.name.trim()
        ? profileClaim.name.trim()
        : null;
  const subject =
    typeof authClaim?.chatgpt_user_id === 'string' && authClaim.chatgpt_user_id.trim()
      ? authClaim.chatgpt_user_id.trim()
      : typeof idPayload?.sub === 'string' && idPayload.sub.trim()
        ? idPayload.sub.trim()
        : typeof accessPayload?.sub === 'string' && accessPayload.sub.trim()
          ? accessPayload.sub.trim()
          : accountId;

  return { accountId, subject, email, name };
}

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function makeDistinctLabel(
  profiles: readonly SiwcProfileRecord[],
  email: string | null,
  name: string | null,
  excludeProfileId?: string,
): string {
  const base = email || name || 'ChatGPT 账号';
  const existing = new Set(
    profiles.filter((item) => item.profileId !== excludeProfileId).map((item) => item.label),
  );
  if (!existing.has(base)) return base;
  for (let index = 2; ; index++) {
    const candidate = `${base} (${index})`;
    if (!existing.has(candidate)) return candidate;
  }
}

export function resolveProfileIdFromRef(
  data: SiwcStoreData,
  reference?: string,
): SiwcProfileRecord | undefined {
  if (!reference || reference === 'siwc:active') {
    return data.activeProfileId
      ? data.profiles.find((profile) => profile.profileId === data.activeProfileId)
      : data.profiles[0];
  }
  if (!reference.startsWith('siwc:')) return undefined;
  const targetId = reference.slice('siwc:'.length);
  return data.profiles.find((profile) => profile.profileId === targetId);
}

type ConnectedProfile = SiwcProfileRecord & { tokens: SiwcTokenSet };

function sessionChanged(): SiwcError {
  return new SiwcError('SIWC_AUTH_EXPIRED', 'ChatGPT 登录状态已变化，请重试');
}

function sameCredentials(current: SiwcProfileRecord | undefined, expected: ConnectedProfile): boolean {
  return Boolean(
    current?.tokens &&
    !current.needsReauth &&
    current.sessionId === expected.sessionId &&
    current.authMode === expected.authMode &&
    current.accountId === expected.accountId &&
    current.subject === expected.subject &&
    current.tokens.refreshToken === expected.tokens.refreshToken &&
    current.tokens.accessToken === expected.tokens.accessToken &&
    current.tokens.savedAt === expected.tokens.savedAt,
  );
}

function assertRefreshCurrent(data: SiwcStoreData, profile: ConnectedProfile): void {
  const current = data.profiles.find((item) => item.profileId === profile.profileId);
  if (!sameCredentials(current, profile)) throw sessionChanged();
}

export class SiwcAuthManager {
  readonly endpoints: SiwcEndpoints;
  readonly available: boolean;
  readonly fetcher: typeof globalThis.fetch;
  private readonly agentNameHint: string;
  private readonly logger: SiwcLogger | undefined;
  private readonly openBrowser: (url: string) => Promise<boolean>;
  private readonly loginTimeoutMs: number;
  private readonly callbackPort: number;
  private readonly codexCallbackPort: number;
  private readonly refreshRetryDelaysMs: readonly number[];
  private readonly clock: { now(): number };
  private readonly jwksCache: JwksCache;
  private readonly inFlightRefreshes = new Map<
    string,
    { profile: ConnectedProfile; promise: Promise<string> }
  >();
  private readonly changeListeners = new Set<() => void>();
  private activeLogin: ActiveLoginAttempt | null = null;
  private loginState: 'idle' | 'pending' | 'failed' | 'cancelled' = 'idle';
  private loginError: string | null = null;
  private discoveredRevocationUrl: string | null = null;
  private closed = false;

  constructor(private readonly options: SiwcAuthManagerOptions) {
    this.available = options.available ?? true;
    this.agentNameHint = options.agentNameHint ?? SIWC_AGENT_NAME_HINT;
    this.fetcher = options.fetch ?? globalThis.fetch;
    this.logger = options.logger;
    this.openBrowser = options.openBrowser ?? openSystemBrowser;
    this.loginTimeoutMs = options.loginTimeoutMs ?? SIWC_LOGIN_TIMEOUT_MS;
    this.callbackPort = options.callbackPort ?? 0;
    this.codexCallbackPort = options.codexCallbackPort ?? CODEX_OAUTH_REDIRECT_PORT;
    this.refreshRetryDelaysMs = options.refreshRetryDelaysMs ?? [200, 500];
    this.clock = options.clock ?? { now: () => Date.now() };
    this.endpoints = {
      issuer: options.endpoints?.issuer ?? SIWC_ISSUER,
      openidConfigUrl: options.endpoints?.openidConfigUrl ?? SIWC_OPENID_CONFIG_URL,
      authorizeUrl: options.endpoints?.authorizeUrl ?? SIWC_AUTHORIZE_URL,
      tokenUrl: options.endpoints?.tokenUrl ?? SIWC_TOKEN_URL,
      revocationUrl: options.endpoints?.revocationUrl ?? SIWC_REVOCATION_URL,
      jwksUrl: options.endpoints?.jwksUrl ?? SIWC_JWKS_URL,
      apiBaseUrl: options.endpoints?.apiBaseUrl ?? SIWC_API_BASE_URL,
      codexAuthorizeUrl: options.endpoints?.codexAuthorizeUrl ?? CODEX_OAUTH_AUTHORIZE_URL,
      codexTokenUrl: options.endpoints?.codexTokenUrl ?? CODEX_OAUTH_TOKEN_URL,
      codexBackendBaseUrl: options.endpoints?.codexBackendBaseUrl ?? CODEX_BACKEND_BASE_URL,
    };
    this.jwksCache = new JwksCache(this.endpoints.jwksUrl, this.fetcher, this.clock);
  }

  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChange(): void {
    for (const listener of [...this.changeListeners]) {
      try {
        listener();
      } catch {
        /* Keep auth state transitions resilient against observer errors. */
      }
    }
  }

  async init(): Promise<void> {
    await this.options.store.init();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.cancelLogin();
  }

  async startLogin(input: SiwcLoginInput = {}): Promise<SiwcStartedLogin> {
    if (!this.available || this.closed) {
      throw new SiwcError(
        'SIWC_UNAVAILABLE_REMOTE_HOST',
        'Sign in with ChatGPT 仅支持在本地回环地址（127.0.0.1）模式下使用',
      );
    }
    if (this.activeLogin) {
      throw new SiwcError(
        'SIWC_LOGIN_IN_PROGRESS',
        '已有正在进行的 ChatGPT 登录流程，请先完成或取消当前登录',
      );
    }

    await this.init();
    const authMode: SiwcAuthMode = input.authMode ?? 'siwc';
    const storeData = this.options.store.getSnapshot();
    let targetProfile: SiwcProfileRecord | undefined;
    if (input.profileId) {
      targetProfile = storeData.profiles.find((item) => item.profileId === input.profileId);
      if (!targetProfile) throw new SiwcError('SIWC_OAUTH_ERROR', '指定的 ChatGPT 账号档案不存在');
    } else if (!input.newProfile && storeData.activeProfileId) {
      targetProfile = storeData.profiles.find(
        (item) => item.profileId === storeData.activeProfileId,
      );
    }

    const pkce = generatePkce();
    const state = generateOAuthRandom();
    const attemptId = randomUUID();
    const controller = new AbortController();

    if (authMode === 'codex') {
      const codexSession = await startCodexCallbackSession({
        expectedState: state,
        timeoutMs: this.loginTimeoutMs,
        port: this.codexCallbackPort,
        signal: controller.signal,
      });

      const authorizationUrl = buildCodexAuthorizationUrl({
        authorizeUrl: this.endpoints.codexAuthorizeUrl,
        redirectUri: codexSession.redirectUri,
        state,
        codeChallenge: pkce.challenge,
      });

      this.loginState = 'pending';
      this.loginError = null;
      this.logger?.info?.({ event: 'siwc.codex_login_started' });

      const completion = (async (): Promise<SiwcAuthStatus> => {
        try {
          const callback = await codexSession.result;
          const tokenData = await this.exchangeAuthorizationCode({
            tokenUrl: this.endpoints.codexTokenUrl,
            clientId: CODEX_OAUTH_CLIENT_ID,
            code: callback.code,
            codeVerifier: pkce.verifier,
            redirectUri: codexSession.redirectUri,
            includeResource: false,
            requireIdToken: false,
            signal: controller.signal,
          });
          const claims = extractCodexClaims(tokenData.accessToken, tokenData.idToken);

          if (targetProfile) {
            if (targetProfile.authMode === 'codex') {
              if (targetProfile.accountId && targetProfile.accountId !== claims.accountId) {
                throw new SiwcError(
                  'SIWC_OAUTH_ERROR',
                  '新登录的 ChatGPT 账号与目标账号档案不一致，请先选择添加其他账号',
                );
              }
            } else if (
              targetProfile.email &&
              claims.email &&
              targetProfile.email.toLowerCase() !== claims.email.toLowerCase()
            ) {
              throw new SiwcError(
                'SIWC_OAUTH_ERROR',
                '新登录的 ChatGPT 账号与待升级账号邮箱不一致，请先选择添加其他账号',
              );
            }
          }

          const savedAt = new Date(this.clock.now()).toISOString();
          const expiresAt = this.clock.now() + tokenData.expiresIn * 1000;

          await this.options.store.update((current) => {
            const matchedExisting = targetProfile
              ? current.profiles.find((item) => item.profileId === targetProfile.profileId)
              : current.profiles.find(
                  (item) =>
                    item.authMode === 'codex' &&
                    item.accountId === claims.accountId &&
                    item.subject === claims.subject,
                );
            const profileId = matchedExisting?.profileId ?? randomUUID();
            const email = claims.email ?? matchedExisting?.email ?? null;
            const name = claims.name ?? matchedExisting?.name ?? null;
            const label =
              matchedExisting?.label ??
              makeDistinctLabel(current.profiles, email, name, profileId);

            const nextRecord: SiwcProfileRecord = {
              profileId,
              sessionId: attemptId,
              label,
              authMode: 'codex',
              accountId: claims.accountId,
              issuer: this.endpoints.issuer,
              subject: claims.subject,
              email,
              name,
              clientId: CODEX_OAUTH_CLIENT_ID,
              needsReauth: false,
              lastAuthError: null,
              tokens: {
                accessToken: tokenData.accessToken,
                refreshToken: tokenData.refreshToken,
                idToken: tokenData.idToken,
                tokenType: tokenData.tokenType,
                expiresAt,
                scopes:
                  tokenData.scopes.length > 0 ? tokenData.scopes : CODEX_OAUTH_SCOPE.split(' '),
                savedAt,
              },
            };

            const profiles = matchedExisting
              ? current.profiles.map((item) => (item.profileId === profileId ? nextRecord : item))
              : [...current.profiles, nextRecord];

            return {
              ...current,
              activeProfileId: profileId,
              profiles,
            };
          });

          this.loginState = 'idle';
          this.loginError = null;
          this.notifyChange();
          this.logger?.info?.({ event: 'siwc.codex_login_succeeded' });
          return await this.getAuthStatus();
        } catch (error) {
          const message = error instanceof Error ? error.message : 'ChatGPT 订阅登录失败';
          if (error instanceof SiwcError && error.code === 'SIWC_LOGIN_CANCELLED') {
            this.loginState = 'cancelled';
            this.loginError = message;
            this.logger?.info?.({ event: 'siwc.login_cancelled' });
          } else {
            this.loginState = 'failed';
            this.loginError = message;
            this.logger?.error?.({ event: 'siwc.login_failed' });
          }
          throw error;
        } finally {
          await codexSession.close();
          if (this.activeLogin?.attemptId === attemptId) this.activeLogin = null;
        }
      })();

      completion.catch(() => {});

      this.activeLogin = {
        attemptId,
        authMode: 'codex',
        controller,
        closeServer: () => codexSession.close(),
        submitManual: codexSession.submitManual,
        completion,
      };

      const browserOpened =
        input.openBrowser === false ? false : await this.openBrowser(authorizationUrl);
      return {
        attemptId,
        authMode: 'codex',
        authorizationUrl,
        redirectUri: codexSession.redirectUri,
        browserOpened,
        callbackListening: codexSession.callbackListening,
        completion,
      };
    }

    const existingClientId =
      targetProfile &&
      targetProfile.authMode !== 'codex' &&
      targetProfile.clientId !== SIWC_DYNAMIC_CLIENT_ID
        ? targetProfile.clientId
        : null;
    const nonce = generateOAuthRandom();

    const callbackServer = await startCallbackServer({
      expectedState: state,
      existingClientId,
      timeoutMs: this.loginTimeoutMs,
      port: this.callbackPort,
      signal: controller.signal,
    });

    const authorizationUrl = buildAuthorizationUrl({
      authorizeUrl: this.endpoints.authorizeUrl,
      existingClientId,
      agentNameHint: this.agentNameHint,
      extAgentHostId: storeData.extAgentHostId,
      redirectUri: callbackServer.redirectUri,
      state,
      nonce,
      codeChallenge: pkce.challenge,
      idTokenHint: existingClientId ? (targetProfile?.tokens?.idToken ?? null) : null,
      loginHint: existingClientId ? (targetProfile?.email ?? null) : null,
      requestConsent: input.requestConsent ?? false,
    });

    this.loginState = 'pending';
    this.loginError = null;
    this.logger?.info?.({ event: 'siwc.login_started' });

    const completion = (async (): Promise<SiwcAuthStatus> => {
      try {
        const callback = await callbackServer.result;
        const tokenData = await this.exchangeAuthorizationCode({
          tokenUrl: this.endpoints.tokenUrl,
          clientId: callback.clientId,
          code: callback.code,
          codeVerifier: pkce.verifier,
          redirectUri: callbackServer.redirectUri,
          includeResource: true,
          requireIdToken: true,
          signal: controller.signal,
        });

        const identity = await verifyIdToken({
          idToken: tokenData.idToken!,
          expectedIssuer: this.endpoints.issuer,
          expectedClientId: callback.clientId,
          expectedNonce: nonce,
          jwksCache: this.jwksCache,
          nowSeconds: Math.floor(this.clock.now() / 1000),
          signal: controller.signal,
        });

        if (targetProfile && identity.subject !== targetProfile.subject) {
          throw new SiwcError(
            'SIWC_OAUTH_ERROR',
            '新登录的 ChatGPT 账号与目标账号档案不一致，请先选择添加新账号',
          );
        }

        const savedAt = new Date(this.clock.now()).toISOString();
        const expiresAt = this.clock.now() + tokenData.expiresIn * 1000;

        await this.options.store.update((current) => {
          const matchedExisting = targetProfile
            ? current.profiles.find((item) => item.profileId === targetProfile.profileId)
            : undefined;
          const profileId = matchedExisting?.profileId ?? randomUUID();
          const label =
            matchedExisting?.label ??
            makeDistinctLabel(current.profiles, identity.email, identity.name, profileId);

          const nextRecord: SiwcProfileRecord = {
            profileId,
            sessionId: attemptId,
            label,
            authMode: 'siwc',
            accountId: null,
            issuer: identity.issuer,
            subject: identity.subject,
            email: identity.email,
            name: identity.name,
            clientId: callback.clientId,
            needsReauth: false,
            lastAuthError: null,
            tokens: {
              accessToken: tokenData.accessToken,
              refreshToken: tokenData.refreshToken,
              idToken: tokenData.idToken,
              tokenType: tokenData.tokenType,
              expiresAt,
              scopes: tokenData.scopes,
              savedAt,
            },
          };

          const profiles = matchedExisting
            ? current.profiles.map((item) => (item.profileId === profileId ? nextRecord : item))
            : [...current.profiles, nextRecord];

          return {
            ...current,
            activeProfileId: profileId,
            profiles,
          };
        });

        this.loginState = 'idle';
        this.loginError = null;
        this.notifyChange();
        this.logger?.info?.({ event: 'siwc.login_succeeded' });
        return await this.getAuthStatus();
      } catch (error) {
        const message = error instanceof Error ? error.message : 'ChatGPT 登录失败';
        if (error instanceof SiwcError && error.code === 'SIWC_LOGIN_CANCELLED') {
          this.loginState = 'cancelled';
          this.loginError = message;
          this.logger?.info?.({ event: 'siwc.login_cancelled' });
        } else {
          this.loginState = 'failed';
          this.loginError = message;
          this.logger?.error?.({ event: 'siwc.login_failed' });
        }
        throw error;
      } finally {
        await callbackServer.close();
        if (this.activeLogin?.attemptId === attemptId) this.activeLogin = null;
      }
    })();

    // Prevent unhandled rejections if the HTTP caller only observes `startLogin()`.
    completion.catch(() => {});

    this.activeLogin = {
      attemptId,
      authMode: 'siwc',
      controller,
      closeServer: () => callbackServer.close(),
      completion,
    };

    const browserOpened =
      input.openBrowser === false ? false : await this.openBrowser(authorizationUrl);
    return {
      attemptId,
      authMode: 'siwc',
      authorizationUrl,
      redirectUri: callbackServer.redirectUri,
      browserOpened,
      callbackListening: true,
      completion,
    };
  }

  async completeLogin(callbackInput: string): Promise<SiwcAuthStatus> {
    const active = this.activeLogin;
    if (!active || active.authMode !== 'codex' || !active.submitManual) {
      throw new SiwcError('SIWC_CALLBACK_ERROR', '当前没有正在等待手动回调的 ChatGPT 订阅登录流程');
    }
    active.submitManual(callbackInput);
    return await active.completion;
  }

  async login(input: SiwcLoginInput = {}): Promise<SiwcAuthStatus> {
    const started = await this.startLogin(input);
    return await started.completion;
  }

  async cancelLogin(): Promise<void> {
    const active = this.activeLogin;
    if (!active) return;
    active.controller.abort(new SiwcError('SIWC_LOGIN_CANCELLED', 'ChatGPT 登录已取消'));
    await active.closeServer();
    await active.completion.catch(() => {});
  }

  async logout(profileId?: string): Promise<SiwcLogoutResult> {
    await this.init();
    if (this.activeLogin) await this.cancelLogin();

    const snapshot = this.options.store.getSnapshot();
    const target = profileId
      ? snapshot.profiles.find((item) => item.profileId === profileId)
      : resolveProfileIdFromRef(snapshot);

    if (!target?.tokens) {
      return {
        loggedOut: false,
        revokedRemotely: false,
        status: await this.getAuthStatus(),
      };
    }

    await this.options.store.update((current) => ({
      ...current,
      profiles: current.profiles.map((item) =>
        item.profileId === target.profileId
          ? {
              ...item,
              needsReauth: false,
              lastAuthError: null,
              tokens: null,
            }
          : item,
      ),
    }));

    this.loginState = 'idle';
    this.loginError = null;
    this.notifyChange();
    this.logger?.info?.({ event: 'siwc.logout' });

    let revokedRemotely = false;
    if (
      target.authMode !== 'codex' &&
      target.tokens.refreshToken &&
      target.clientId !== SIWC_DYNAMIC_CLIENT_ID
    ) {
      revokedRemotely = await this.revokeRefreshToken(target.tokens.refreshToken, target.clientId);
    }

    return {
      loggedOut: true,
      revokedRemotely,
      status: await this.getAuthStatus(),
    };
  }

  private getConnectedProfile(reference: string | SiwcSession): ConnectedProfile {
    if (!this.available) {
      throw new SiwcError(
        'SIWC_UNAVAILABLE_REMOTE_HOST',
        'Sign in with ChatGPT 仅支持本地回环模式',
      );
    }
    const data = this.options.store.getSnapshot();
    const profile =
      typeof reference === 'string'
        ? resolveProfileIdFromRef(data, reference)
        : data.profiles.find((item) => item.profileId === reference.profileId);
    if (profile?.needsReauth) {
      throw new SiwcError('SIWC_AUTH_EXPIRED', 'ChatGPT 授权已失效，请重新登录');
    }
    if (!profile?.tokens) throw new SiwcError('SIWC_NOT_CONNECTED', '尚未登录 ChatGPT');
    if (typeof reference !== 'string' && profile.sessionId !== reference.sessionId) {
      throw sessionChanged();
    }
    return { ...profile, tokens: profile.tokens };
  }

  getSession(reference = 'siwc:active'): SiwcSession {
    const { profileId, sessionId } = this.getConnectedProfile(reference);
    return { profileId, sessionId };
  }

  async getAccessToken(
    reference = 'siwc:active',
    signal?: AbortSignal,
    options: { requireActive?: boolean } = {},
  ): Promise<string> {
    const context = await this.getAuthContext(reference, signal);
    if (options.requireActive) {
      const active = this.getSession();
      if (active.profileId !== context.profileId || active.sessionId !== context.sessionId) {
        throw sessionChanged();
      }
    }
    return context.accessToken;
  }

  async getAuthContext(
    reference: string | SiwcSession = 'siwc:active',
    signal?: AbortSignal,
  ): Promise<SiwcAuthContext> {
    signal?.throwIfAborted();
    if (!this.options.store.isInitialized) await this.init();
    const profile = this.getConnectedProfile(reference);
    const session = { profileId: profile.profileId, sessionId: profile.sessionId };
    const expired = this.clock.now() + SIWC_EXPIRY_REFRESH_SKEW_MS >= profile.tokens.expiresAt;
    const accountId =
      profile.authMode === 'codex'
        ? profile.accountId || extractCodexAccountId(profile.tokens.accessToken)
        : null;
    if (profile.authMode === 'codex' && !accountId) {
      throw new SiwcError('SIWC_AUTH_EXPIRED', 'ChatGPT 订阅令牌缺少 accountId，请重新登录');
    }
    if (profile.authMode !== 'codex' && !profile.tokens.scopes.includes(SIWC_DIRECT_SCOPE)) {
      throw new SiwcError(
        'SIWC_PLAN_USAGE_NOT_ENABLED',
        '当前 ChatGPT 登录未开启订阅额度调用权限，请在模型设置中重新授权',
      );
    }

    const accessToken = expired
      ? await this.refreshAccessToken(session, signal)
      : profile.tokens.accessToken;
    const credentials = { ...session, accessToken, email: profile.email };
    return accountId
      ? { ...credentials, authMode: 'codex', accountId }
      : { ...credentials, authMode: 'siwc', accountId: null };
  }

  async getCodexCredentials(
    reference: string | SiwcSession = 'siwc:active',
    signal?: AbortSignal,
  ): Promise<SiwcSession & { accessToken: string; accountId: string; email: string | null }> {
    const context = await this.getAuthContext(reference, signal);
    if (context.authMode !== 'codex') {
      throw new SiwcError(
        'SIWC_CODEX_AUTH_REQUIRED',
        '当前账号为旧版 SIWC 登录，请先在「接口与模型 → ChatGPT OAuth」中点击「升级为 Codex 订阅登录」以使用查用量、联网搜索和图片生成。',
      );
    }
    return {
      accessToken: context.accessToken,
      accountId: context.accountId,
      profileId: context.profileId,
      sessionId: context.sessionId,
      email: context.email,
    };
  }

  getResponsesBaseUrl(reference: string | SiwcSession = 'siwc:active'): string {
    const profile =
      typeof reference === 'string'
        ? resolveProfileIdFromRef(this.options.store.getSnapshot(), reference)
        : this.getConnectedProfile(reference);
    if (profile?.authMode === 'codex') {
      return `${this.endpoints.codexBackendBaseUrl.replace(/\/+$/, '')}/codex`;
    }
    return this.endpoints.apiBaseUrl;
  }

  async refreshAccessToken(
    reference: string | SiwcSession = 'siwc:active',
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    if (!this.options.store.isInitialized) await this.init();
    const profile = this.getConnectedProfile(reference);
    let refresh = this.inFlightRefreshes.get(profile.profileId);
    if (!refresh || !sameCredentials(profile, refresh.profile)) {
      const promise = this.performRefresh(profile).finally(() => {
        if (this.inFlightRefreshes.get(profile.profileId)?.promise === promise) {
          this.inFlightRefreshes.delete(profile.profileId);
        }
      });
      refresh = { profile, promise };
      this.inFlightRefreshes.set(profile.profileId, refresh);
    }

    const token = await waitWithSignal(refresh.promise, signal);
    if (this.getConnectedProfile(profile).tokens.accessToken !== token) throw sessionChanged();
    return token;
  }

  async selectProfile(profileId: string): Promise<SiwcAuthStatus> {
    await this.init();
    const snapshot = this.options.store.getSnapshot();
    if (!snapshot.profiles.some((item) => item.profileId === profileId)) {
      throw new SiwcError('SIWC_OAUTH_ERROR', '指定的 ChatGPT 账号档案不存在');
    }
    await this.options.store.update((current) => ({
      ...current,
      activeProfileId: profileId,
    }));
    this.notifyChange();
    return await this.getAuthStatus();
  }

  async getAuthStatus(): Promise<SiwcAuthStatus> {
    await this.init();
    return this.getAuthStatusSync();
  }

  getAuthStatusSync(): SiwcAuthStatus {
    const snapshot = this.options.store.getSnapshot();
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
      available: this.available,
      connected: activeSummary?.connected ?? false,
      authMode: activeAuthMode,
      accountId: activeSummary?.accountId ?? null,
      codexReady: this.isCodexReadySync(),
      sharingEnabled: activeSummary?.sharingEnabled ?? false,
      needsReauth: active?.needsReauth ?? false,
      lastAuthError: active?.lastAuthError ?? null,
      activeProfileId: active?.profileId ?? null,
      email: active?.email ?? null,
      name: active?.name ?? null,
      expiresAt: active?.tokens ? new Date(active.tokens.expiresAt).toISOString() : null,
      storageBackend: this.options.store.backendKind,
      loginState: this.loginState,
      loginError: this.loginError,
      profiles,
    };
  }

  isProfileReadySync(reference = 'siwc:active'): boolean {
    if (!this.available) return false;
    const profile = resolveProfileIdFromRef(this.options.store.getSnapshot(), reference);
    if (!profile?.tokens || profile.needsReauth) return false;
    if (profile.authMode === 'codex') {
      return Boolean(profile.accountId || extractCodexAccountId(profile.tokens.accessToken));
    }
    return profile.tokens.scopes.includes(SIWC_DIRECT_SCOPE);
  }

  isCodexReadySync(reference = 'siwc:active'): boolean {
    if (!this.available) return false;
    const profile = resolveProfileIdFromRef(this.options.store.getSnapshot(), reference);
    if (!profile?.tokens || profile.needsReauth || profile.authMode !== 'codex') return false;
    return Boolean(profile.accountId || extractCodexAccountId(profile.tokens.accessToken));
  }

  private async performRefresh(profile: ConnectedProfile): Promise<string> {
    const isCodex = profile.authMode === 'codex';
    const clientId = isCodex ? CODEX_OAUTH_CLIENT_ID : profile.clientId;
    if (!clientId || (!isCodex && clientId === SIWC_DYNAMIC_CLIENT_ID)) {
      await this.markAuthInvalid(profile, 'invalid_client');
      throw new SiwcError('SIWC_AUTH_EXPIRED', 'ChatGPT 客户端注册信息无效，请重新登录');
    }
    if (!profile.tokens.refreshToken) {
      await this.markAuthInvalid(profile, 'missing_refresh_token');
      throw new SiwcError('SIWC_AUTH_EXPIRED', '缺少 Refresh Token，请重新登录 ChatGPT');
    }

    const requestBody = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: profile.tokens.refreshToken,
      ...(isCodex ? {} : { resource: SIWC_RESOURCE }),
    });
    const tokenUrl = isCodex ? this.endpoints.codexTokenUrl : this.endpoints.tokenUrl;

    const maxAttempts = this.refreshRetryDelaysMs.length + 1;
    let lastTransientError: SiwcError | undefined;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) assertRefreshCurrent(this.options.store.getSnapshot(), profile);
      try {
        const response = await this.fetcher(tokenUrl, {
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
        assertRefreshCurrent(this.options.store.getSnapshot(), profile);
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
            await this.markAuthInvalid(profile, errorCode ?? `http_${response.status}`);
            this.logger?.error?.({ event: 'siwc.refresh_invalidated' });
            throw new SiwcError('SIWC_AUTH_EXPIRED', 'ChatGPT 授权已失效或被撤销，请重新登录');
          }

          lastTransientError = new SiwcError(
            'SIWC_TRANSIENT_NETWORK_ERROR',
            `刷新 ChatGPT 令牌暂时失败（HTTP ${response.status}）`,
            true,
          );
          const delay = this.refreshRetryDelaysMs[attempt];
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
        const expiresAt = this.clock.now() + parsed.expiresIn * 1000;
        const savedAt = new Date(this.clock.now()).toISOString();

        let nextAccountId = profile.accountId ?? null;
        let nextEmail = profile.email;
        let nextName = profile.name;
        if (isCodex) {
          const extractedAccountId = extractCodexAccountId(parsed.accessToken);
          const accountId = profile.accountId || extractCodexAccountId(profile.tokens.accessToken);
          if (extractedAccountId && accountId && extractedAccountId !== accountId) {
            await this.markAuthInvalid(profile, 'account_id_mismatch');
            throw new SiwcError('SIWC_AUTH_EXPIRED', '刷新后的 ChatGPT 账号不一致，请重新登录');
          }
          nextAccountId = extractedAccountId ?? accountId;
          if (!nextAccountId) {
            await this.markAuthInvalid(profile, 'missing_account_id');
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

        await this.updateRefreshedProfile(profile, (item) => ({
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

        this.logger?.info?.({ event: 'siwc.refresh_succeeded' });
        return parsed.accessToken;
      } catch (error) {
        if (error instanceof SiwcError && !error.retryable) throw error;
        assertRefreshCurrent(this.options.store.getSnapshot(), profile);
        lastTransientError =
          error instanceof SiwcError
            ? error
            : new SiwcError('SIWC_TRANSIENT_NETWORK_ERROR', '刷新 ChatGPT 令牌时网络异常', true);
        const delay = this.refreshRetryDelaysMs[attempt];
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

  private async updateRefreshedProfile(
    profile: ConnectedProfile,
    update: (item: SiwcProfileRecord) => SiwcProfileRecord,
  ): Promise<void> {
    await this.options.store.update((current) => {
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

  private async markAuthInvalid(profile: ConnectedProfile, errorCode: string): Promise<void> {
    await this.updateRefreshedProfile(profile, (item) => ({
      ...item,
      needsReauth: true,
      lastAuthError: errorCode,
      tokens: null,
    }));
    this.notifyChange();
  }

  private async exchangeAuthorizationCode(params: {
    tokenUrl?: string;
    clientId: string;
    code: string;
    codeVerifier: string;
    redirectUri: string;
    includeResource?: boolean;
    requireIdToken?: boolean;
    signal: AbortSignal;
  }) {
    const includeResource = params.includeResource ?? true;
    const requireIdToken = params.requireIdToken ?? true;
    let response: Response;
    try {
      response = await this.fetcher(params.tokenUrl ?? this.endpoints.tokenUrl, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: params.clientId,
          code: params.code,
          code_verifier: params.codeVerifier,
          redirect_uri: params.redirectUri,
          ...(includeResource ? { resource: SIWC_RESOURCE } : {}),
        }),
        redirect: 'error',
        signal: AbortSignal.any([params.signal, AbortSignal.timeout(15_000)]),
      });
    } catch {
      if (params.signal.aborted) throw params.signal.reason;
      throw new SiwcError('SIWC_TRANSIENT_NETWORK_ERROR', '连接 OpenAI Token 接口失败', true);
    }

    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok) {
      const errorCode =
        payload && typeof payload.error === 'string' ? payload.error : 'token_error';
      throw new SiwcError(
        'SIWC_OAUTH_ERROR',
        `授权码换取令牌失败（HTTP ${response.status}: ${errorCode}）`,
      );
    }

    const parsed = parseTokenResponse(payload, { requireIdToken });
    if (requireIdToken && !parsed.idToken) {
      throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'Token 响应缺少 ID Token');
    }
    return parsed;
  }

  private async resolveRevocationUrl(): Promise<string> {
    if (this.discoveredRevocationUrl) return this.discoveredRevocationUrl;
    if (this.options.endpoints?.revocationUrl && !this.options.endpoints?.openidConfigUrl) {
      this.discoveredRevocationUrl = this.options.endpoints.revocationUrl;
      return this.discoveredRevocationUrl;
    }
    try {
      const response = await this.fetcher(this.endpoints.openidConfigUrl, {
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
          this.discoveredRevocationUrl = metadata.revocation_endpoint;
          return this.discoveredRevocationUrl;
        }
      }
    } catch {
      /* Fall back to verified default revocation endpoint. */
    }
    return this.endpoints.revocationUrl;
  }

  private async revokeRefreshToken(refreshToken: string, clientId: string): Promise<boolean> {
    const revocationUrl = await this.resolveRevocationUrl();
    const delays = [0, ...this.refreshRetryDelaysMs];
    for (const delay of delays) {
      if (delay > 0) await sleep(delay);
      try {
        const response = await this.fetcher(revocationUrl, {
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
}

function parseTokenResponse(
  payload: unknown,
  options: { requireIdToken: boolean },
): {
  accessToken: string;
  refreshToken: string | null;
  idToken: string | null;
  tokenType: string;
  expiresIn: number;
  scopes: string[];
} {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new SiwcError('SIWC_OAUTH_ERROR', 'Token 响应格式无效');
  }
  const obj = payload as Record<string, unknown>;
  if (typeof obj.access_token !== 'string' || !obj.access_token.trim()) {
    throw new SiwcError('SIWC_OAUTH_ERROR', 'Token 响应缺少有效的 access_token');
  }
  if (
    typeof obj.expires_in !== 'number' ||
    !Number.isFinite(obj.expires_in) ||
    obj.expires_in <= 0
  ) {
    throw new SiwcError('SIWC_OAUTH_ERROR', 'Token 响应缺少有效的 expires_in');
  }
  const idToken = typeof obj.id_token === 'string' && obj.id_token.trim() ? obj.id_token : null;
  if (options.requireIdToken && !idToken) {
    throw new SiwcError('SIWC_INVALID_ID_TOKEN', 'Token 响应缺少 id_token');
  }
  const refreshToken =
    typeof obj.refresh_token === 'string' && obj.refresh_token.trim() ? obj.refresh_token : null;
  const scopeText = typeof obj.scope === 'string' ? obj.scope : '';
  const scopes = scopeText
    .trim()
    .split(/\s+/)
    .filter((item) => item.length > 0);
  const tokenType =
    typeof obj.token_type === 'string' && obj.token_type.trim() ? obj.token_type : 'Bearer';

  return {
    accessToken: obj.access_token,
    refreshToken,
    idToken,
    tokenType,
    expiresIn: obj.expires_in,
    scopes,
  };
}
