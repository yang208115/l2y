export const SIWC_ISSUER = 'https://auth.openai.com';
export const SIWC_OPENID_CONFIG_URL = 'https://auth.openai.com/.well-known/openid-configuration';
export const SIWC_AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize';
export const SIWC_TOKEN_URL = 'https://auth.openai.com/api/accounts/oauth/token';
export const SIWC_REVOCATION_URL = 'https://auth.openai.com/api/accounts/oauth/revoke';
export const SIWC_JWKS_URL = 'https://auth.openai.com/.well-known/jwks.json';
export const SIWC_RESOURCE = 'https://api.openai.com/v1';
export const SIWC_API_BASE_URL = 'https://api.openai.com/v1';

export const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const CODEX_OAUTH_AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize';
export const CODEX_OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token';
export const CODEX_OAUTH_REDIRECT_PORT = 1455;
export const CODEX_OAUTH_REDIRECT_URI = 'http://localhost:1455/auth/callback';
export const CODEX_OAUTH_SCOPE = 'openid profile email offline_access';
export const CODEX_OAUTH_ORIGINATOR = 'pi';
export const CODEX_JWT_AUTH_CLAIM = 'https://api.openai.com/auth';
export const CODEX_JWT_PROFILE_CLAIM = 'https://api.openai.com/profile';
export const CODEX_BACKEND_BASE_URL = 'https://chatgpt.com/backend-api';
export const CODEX_MODELS_CLIENT_VERSION = '3.3.0';
export const CODEX_USER_AGENT = 'l2y/0.1.0';

export const SIWC_DYNAMIC_CLIENT_ID = 'dynamic_agent_client';
export const SIWC_AGENT_NAME_HINT = 'l2y';
export const SIWC_CALLBACK_HOST = '127.0.0.1';
export const SIWC_CALLBACK_PATH = '/auth/callback';

export const SIWC_DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
export const SIWC_REQUIRED_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'resource.invoke',
  SIWC_DIRECT_SCOPE,
] as const;
export const SIWC_SCOPE_STRING = SIWC_REQUIRED_SCOPES.join(' ');

/** Refresh tokens this far before nominal expiry to avoid mid-request expiration. */
export const SIWC_EXPIRY_REFRESH_SKEW_MS = 3 * 60 * 1000;
export const SIWC_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

export const SIWC_TERMINAL_REFRESH_ERRORS = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
  'invalid_client',
]);

/** Fields rejected by OpenAI's SIWC direct Responses API route. */
export const SIWC_UNSUPPORTED_RESPONSE_FIELDS = [
  'background',
  'conversation',
  'max_output_tokens',
  'max_tool_calls',
  'metadata',
  'moderation',
  'multi_agent',
  'prompt',
  'prompt_cache_retention',
  'prompt_cache_options',
  'safety_identifier',
  'temperature',
  'top_logprobs',
  'top_p',
  'truncation',
  'user',
  'previous_response_id',
] as const;

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}
