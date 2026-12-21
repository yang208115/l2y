import { randomUUID } from 'node:crypto';
import type { SiwcAuthStatus, SiwcLoginInput } from '@l2y/shared';
import {
  CODEX_OAUTH_CLIENT_ID,
  CODEX_OAUTH_SCOPE,
  SIWC_DYNAMIC_CLIENT_ID,
  SIWC_RESOURCE,
} from '../constants.js';
import type { SiwcCredentialStore } from '../credential-store.js';
import { type JwksCache, verifyIdToken } from '../id-token.js';
import {
  buildAuthorizationUrl,
  buildCodexAuthorizationUrl,
  generateOAuthRandom,
  startCallbackServer,
  startCodexCallbackSession,
} from '../oauth.js';
import {
  type SiwcEndpoints,
  SiwcError,
  type SiwcLogger,
  type SiwcProfileRecord,
  type SiwcStoreData,
} from '../types.js';
import {
  type ActiveLoginAttempt,
  extractCodexClaims,
  makeDistinctLabel,
  parseTokenResponse,
  type SiwcStartedLogin,
} from './types-and-jwt.js';

export interface LoginFlowDeps {
  readonly store: SiwcCredentialStore;
  readonly fetcher: typeof globalThis.fetch;
  readonly endpoints: SiwcEndpoints;
  readonly agentNameHint: string;
  readonly logger: SiwcLogger | undefined;
  readonly openBrowser: (url: string) => Promise<boolean>;
  readonly loginTimeoutMs: number;
  readonly callbackPort: number;
  readonly codexCallbackPort: number;
  readonly clock: { now(): number };
  readonly jwksCache: JwksCache;
  readonly getActiveLogin: () => ActiveLoginAttempt | null;
  readonly setActiveLogin: (attempt: ActiveLoginAttempt | null) => void;
  readonly setLoginStatus: (state: 'idle' | 'pending' | 'failed' | 'cancelled', error: string | null) => void;
  readonly notifyChange: () => void;
  readonly getAuthStatus: () => Promise<SiwcAuthStatus>;
}

async function exchangeAuthorizationCode(
  deps: Pick<LoginFlowDeps, 'fetcher' | 'endpoints'>,
  params: {
    tokenUrl?: string;
    clientId: string;
    code: string;
    codeVerifier: string;
    redirectUri: string;
    includeResource?: boolean;
    requireIdToken?: boolean;
    signal: AbortSignal;
  },
) {
  const includeResource = params.includeResource ?? true;
  const requireIdToken = params.requireIdToken ?? true;
  let response: Response;
  try {
    response = await deps.fetcher(params.tokenUrl ?? deps.endpoints.tokenUrl, {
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

export async function startCodexLoginFlow(
  deps: LoginFlowDeps,
  params: {
    input: SiwcLoginInput;
    targetProfile: SiwcProfileRecord | undefined;
    pkce: { verifier: string; challenge: string };
    state: string;
    attemptId: string;
    controller: AbortController;
  },
): Promise<SiwcStartedLogin> {
  const { input, targetProfile, pkce, state, attemptId, controller } = params;
  const codexSession = await startCodexCallbackSession({
    expectedState: state,
    timeoutMs: deps.loginTimeoutMs,
    port: deps.codexCallbackPort,
    signal: controller.signal,
  });

  const authorizationUrl = buildCodexAuthorizationUrl({
    authorizeUrl: deps.endpoints.codexAuthorizeUrl,
    redirectUri: codexSession.redirectUri,
    state,
    codeChallenge: pkce.challenge,
  });

  deps.setLoginStatus('pending', null);
  deps.logger?.info?.({ event: 'siwc.codex_login_started' });

  const completion = (async (): Promise<SiwcAuthStatus> => {
    try {
      const callback = await codexSession.result;
      const tokenData = await exchangeAuthorizationCode(deps, {
        tokenUrl: deps.endpoints.codexTokenUrl,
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

      const savedAt = new Date(deps.clock.now()).toISOString();
      const expiresAt = deps.clock.now() + tokenData.expiresIn * 1000;

      await deps.store.update((current) => {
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
          issuer: deps.endpoints.issuer,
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

      deps.setLoginStatus('idle', null);
      deps.notifyChange();
      deps.logger?.info?.({ event: 'siwc.codex_login_succeeded' });
      return await deps.getAuthStatus();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'ChatGPT 订阅登录失败';
      if (error instanceof SiwcError && error.code === 'SIWC_LOGIN_CANCELLED') {
        deps.setLoginStatus('cancelled', message);
        deps.logger?.info?.({ event: 'siwc.login_cancelled' });
      } else {
        deps.setLoginStatus('failed', message);
        deps.logger?.error?.({ event: 'siwc.login_failed' });
      }
      throw error;
    } finally {
      await codexSession.close();
      if (deps.getActiveLogin()?.attemptId === attemptId) deps.setActiveLogin(null);
    }
  })();

  completion.catch(() => {});

  deps.setActiveLogin({
    attemptId,
    authMode: 'codex',
    controller,
    closeServer: () => codexSession.close(),
    submitManual: codexSession.submitManual,
    completion,
  });

  const browserOpened =
    input.openBrowser === false ? false : await deps.openBrowser(authorizationUrl);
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

export async function startSiwcLoginFlow(
  deps: LoginFlowDeps,
  params: {
    input: SiwcLoginInput;
    storeData: SiwcStoreData;
    targetProfile: SiwcProfileRecord | undefined;
    pkce: { verifier: string; challenge: string };
    state: string;
    attemptId: string;
    controller: AbortController;
  },
): Promise<SiwcStartedLogin> {
  const { input, storeData, targetProfile, pkce, state, attemptId, controller } = params;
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
    timeoutMs: deps.loginTimeoutMs,
    port: deps.callbackPort,
    signal: controller.signal,
  });

  const authorizationUrl = buildAuthorizationUrl({
    authorizeUrl: deps.endpoints.authorizeUrl,
    existingClientId,
    agentNameHint: deps.agentNameHint,
    extAgentHostId: storeData.extAgentHostId,
    redirectUri: callbackServer.redirectUri,
    state,
    nonce,
    codeChallenge: pkce.challenge,
    idTokenHint: existingClientId ? (targetProfile?.tokens?.idToken ?? null) : null,
    loginHint: existingClientId ? (targetProfile?.email ?? null) : null,
    requestConsent: input.requestConsent ?? false,
  });

  deps.setLoginStatus('pending', null);
  deps.logger?.info?.({ event: 'siwc.login_started' });

  const completion = (async (): Promise<SiwcAuthStatus> => {
    try {
      const callback = await callbackServer.result;
      const tokenData = await exchangeAuthorizationCode(deps, {
        tokenUrl: deps.endpoints.tokenUrl,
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
        expectedIssuer: deps.endpoints.issuer,
        expectedClientId: callback.clientId,
        expectedNonce: nonce,
        jwksCache: deps.jwksCache,
        nowSeconds: Math.floor(deps.clock.now() / 1000),
        signal: controller.signal,
      });

      if (targetProfile && identity.subject !== targetProfile.subject) {
        throw new SiwcError(
          'SIWC_OAUTH_ERROR',
          '新登录的 ChatGPT 账号与目标账号档案不一致，请先选择添加新账号',
        );
      }

      const savedAt = new Date(deps.clock.now()).toISOString();
      const expiresAt = deps.clock.now() + tokenData.expiresIn * 1000;

      await deps.store.update((current) => {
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

      deps.setLoginStatus('idle', null);
      deps.notifyChange();
      deps.logger?.info?.({ event: 'siwc.login_succeeded' });
      return await deps.getAuthStatus();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'ChatGPT 登录失败';
      if (error instanceof SiwcError && error.code === 'SIWC_LOGIN_CANCELLED') {
        deps.setLoginStatus('cancelled', message);
        deps.logger?.info?.({ event: 'siwc.login_cancelled' });
      } else {
        deps.setLoginStatus('failed', message);
        deps.logger?.error?.({ event: 'siwc.login_failed' });
      }
      throw error;
    } finally {
      await callbackServer.close();
      if (deps.getActiveLogin()?.attemptId === attemptId) deps.setActiveLogin(null);
    }
  })();

  // Prevent unhandled rejections if the HTTP caller only observes `startLogin()`.
  completion.catch(() => {});

  deps.setActiveLogin({
    attemptId,
    authMode: 'siwc',
    controller,
    closeServer: () => callbackServer.close(),
    completion,
  });

  const browserOpened =
    input.openBrowser === false ? false : await deps.openBrowser(authorizationUrl);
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
