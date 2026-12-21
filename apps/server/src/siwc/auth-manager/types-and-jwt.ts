import type { SiwcAuthMode, SiwcAuthStatus } from '@l2y/shared';
import { CODEX_JWT_AUTH_CLAIM, CODEX_JWT_PROFILE_CLAIM } from '../constants.js';
import type { SiwcCredentialStore } from '../credential-store.js';
import {
  type SiwcEndpoints,
  SiwcError,
  type SiwcLogger,
  type SiwcProfileRecord,
  type SiwcStoreData,
  type SiwcTokenSet,
} from '../types.js';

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

export interface ActiveLoginAttempt {
  attemptId: string;
  authMode: SiwcAuthMode;
  controller: AbortController;
  closeServer: () => Promise<void>;
  submitManual?: (rawInput: string) => void;
  completion: Promise<SiwcAuthStatus>;
}

export type ConnectedProfile = SiwcProfileRecord & { tokens: SiwcTokenSet };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 254 && EMAIL_PATTERN.test(trimmed) ? trimmed : null;
}

export function decodeJwtPayload(token: string | null | undefined): Record<string, unknown> | null {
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

export function extractCodexClaims(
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

export function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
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

export function makeDistinctLabel(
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

export function sessionChanged(): SiwcError {
  return new SiwcError('SIWC_AUTH_EXPIRED', 'ChatGPT 登录状态已变化，请重试');
}

export function sameCredentials(current: SiwcProfileRecord | undefined, expected: ConnectedProfile): boolean {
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

export function assertRefreshCurrent(data: SiwcStoreData, profile: ConnectedProfile): void {
  const current = data.profiles.find((item) => item.profileId === profile.profileId);
  if (!sameCredentials(current, profile)) throw sessionChanged();
}

export function parseTokenResponse(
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
