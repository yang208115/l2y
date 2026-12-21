import { randomUUID } from 'node:crypto';
import type {
  SiwcAuthMode,
  SiwcAuthStatus,
  SiwcLoginInput,
  SiwcLogoutResult,
} from '@l2y/shared';
import {
  CODEX_BACKEND_BASE_URL,
  CODEX_OAUTH_AUTHORIZE_URL,
  CODEX_OAUTH_REDIRECT_PORT,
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
  SIWC_REVOCATION_URL,
  SIWC_TOKEN_URL,
} from './constants.js';
import { JwksCache } from './id-token.js';
import { generateOAuthRandom, generatePkce, openSystemBrowser } from './oauth.js';
import {
  type SiwcAuthContext,
  type SiwcEndpoints,
  SiwcError,
  type SiwcLogger,
  type SiwcProfileRecord,
  type SiwcSession,
} from './types.js';
import {
  type LoginFlowDeps,
  startCodexLoginFlow,
  startSiwcLoginFlow,
} from './auth-manager/login-flow.js';
import {
  buildAuthStatusSnapshot,
  isCodexReadySyncState,
  isProfileReadySyncState,
  performProfileRefresh,
  type RefreshProfileDeps,
  revokeProfileRefreshToken,
} from './auth-manager/refresh-and-profiles.js';
import {
  type ActiveLoginAttempt,
  type ConnectedProfile,
  extractCodexAccountId,
  resolveProfileIdFromRef,
  sameCredentials,
  sessionChanged,
  type SiwcAuthManagerOptions,
  type SiwcStartedLogin,
  waitWithSignal,
} from './auth-manager/types-and-jwt.js';

export {
  extractCodexAccountId,
  resolveProfileIdFromRef,
  type SiwcAuthManagerOptions,
  type SiwcStartedLogin,
};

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

  private getLoginFlowDeps(): LoginFlowDeps {
    return {
      store: this.options.store,
      fetcher: this.fetcher,
      endpoints: this.endpoints,
      agentNameHint: this.agentNameHint,
      logger: this.logger,
      openBrowser: this.openBrowser,
      loginTimeoutMs: this.loginTimeoutMs,
      callbackPort: this.callbackPort,
      codexCallbackPort: this.codexCallbackPort,
      clock: this.clock,
      jwksCache: this.jwksCache,
      getActiveLogin: () => this.activeLogin,
      setActiveLogin: (attempt) => {
        this.activeLogin = attempt;
      },
      setLoginStatus: (state, error) => {
        this.loginState = state;
        this.loginError = error;
      },
      notifyChange: () => this.notifyChange(),
      getAuthStatus: () => this.getAuthStatus(),
    };
  }

  private getRefreshDeps(): RefreshProfileDeps {
    return {
      store: this.options.store,
      fetcher: this.fetcher,
      endpoints: this.endpoints,
      customRevocationUrl: Boolean(
        this.options.endpoints?.revocationUrl && !this.options.endpoints?.openidConfigUrl,
      ),
      logger: this.logger,
      refreshRetryDelaysMs: this.refreshRetryDelaysMs,
      clock: this.clock,
      getDiscoveredRevocationUrl: () => this.discoveredRevocationUrl,
      setDiscoveredRevocationUrl: (url) => {
        this.discoveredRevocationUrl = url;
      },
      notifyChange: () => this.notifyChange(),
    };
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
      return startCodexLoginFlow(this.getLoginFlowDeps(), {
        input,
        targetProfile,
        pkce,
        state,
        attemptId,
        controller,
      });
    }

    return startSiwcLoginFlow(this.getLoginFlowDeps(), {
      input,
      storeData,
      targetProfile,
      pkce,
      state,
      attemptId,
      controller,
    });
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
      revokedRemotely = await revokeProfileRefreshToken(
        this.getRefreshDeps(),
        target.tokens.refreshToken,
        target.clientId,
      );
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
      const promise = performProfileRefresh(this.getRefreshDeps(), profile).finally(() => {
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
    return buildAuthStatusSnapshot({
      available: this.available,
      store: this.options.store,
      loginState: this.loginState,
      loginError: this.loginError,
    });
  }

  isProfileReadySync(reference = 'siwc:active'): boolean {
    return isProfileReadySyncState(this.available, this.options.store, reference);
  }

  isCodexReadySync(reference = 'siwc:active'): boolean {
    return isCodexReadySyncState(this.available, this.options.store, reference);
  }
}
