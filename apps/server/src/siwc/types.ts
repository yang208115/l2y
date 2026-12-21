import type { SiwcAuthMode, SiwcStorageBackend } from '@l2y/shared';

export type SiwcErrorCode =
  | 'SIWC_NOT_CONNECTED'
  | 'SIWC_PLAN_USAGE_NOT_ENABLED'
  | 'SIWC_CODEX_AUTH_REQUIRED'
  | 'SIWC_AUTH_EXPIRED'
  | 'SIWC_TRANSIENT_NETWORK_ERROR'
  | 'SIWC_LOGIN_IN_PROGRESS'
  | 'SIWC_LOGIN_CANCELLED'
  | 'SIWC_LOGIN_TIMEOUT'
  | 'SIWC_OAUTH_ERROR'
  | 'SIWC_INVALID_ID_TOKEN'
  | 'SIWC_CALLBACK_ERROR'
  | 'SIWC_STORAGE_ERROR'
  | 'SIWC_UNAVAILABLE_REMOTE_HOST';

export class SiwcError extends Error {
  constructor(
    readonly code: SiwcErrorCode,
    message: string,
    readonly retryable = false,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'SiwcError';
  }
}

export interface SiwcLogger {
  info?(meta: Record<string, unknown>): void;
  error?(meta: Record<string, unknown>): void;
}

export interface SiwcTokenSet {
  accessToken: string;
  refreshToken: string | null;
  idToken: string | null;
  tokenType: string;
  expiresAt: number;
  scopes: string[];
  savedAt: string;
}

export interface SiwcSession {
  profileId: string;
  /** Stable across token rotation. Profiles saved before session tracking omit this. */
  sessionId?: string;
}

export interface SiwcProfileRecord extends SiwcSession {
  label: string;
  authMode?: SiwcAuthMode;
  accountId?: string | null;
  issuer: string;
  subject: string;
  email: string | null;
  name: string | null;
  clientId: string;
  needsReauth: boolean;
  lastAuthError: string | null;
  tokens: SiwcTokenSet | null;
}

export interface SiwcStoreData {
  version: 1;
  extAgentHostId: string;
  activeProfileId: string | null;
  profiles: SiwcProfileRecord[];
}

export interface SiwcValidatedIdentity {
  issuer: string;
  subject: string;
  email: string | null;
  name: string | null;
}

export interface SiwcEndpoints {
  issuer: string;
  openidConfigUrl: string;
  authorizeUrl: string;
  tokenUrl: string;
  revocationUrl: string;
  jwksUrl: string;
  apiBaseUrl: string;
  codexAuthorizeUrl: string;
  codexTokenUrl: string;
  codexBackendBaseUrl: string;
}

export type SiwcAuthContext = SiwcSession & (
  | {
      authMode: 'codex';
      accessToken: string;
      accountId: string;
      email: string | null;
    }
  | {
      authMode: 'siwc';
      accessToken: string;
      accountId: null;
      email: string | null;
    }
);

export interface SiwcSecretBackend {
  readonly kind: SiwcStorageBackend;
  read(): Promise<string | null>;
  write(payload: string): Promise<void>;
  clear(): Promise<void>;
}
