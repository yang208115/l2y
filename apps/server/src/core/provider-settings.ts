import {
  DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_ENABLED,
  DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_MIN_5H_PERCENT,
  DEFAULT_APPROVAL_MODE,
  DEFAULT_MAX_HANDOFFS,
  MAX_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT,
  MAX_MAX_HANDOFFS,
  MIN_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT,
  MIN_MAX_HANDOFFS,
  type ApprovalMode,
  type ProviderSettings,
  type ProviderSettingsStatus,
  type SettingValueSource,
} from '@l2y/shared';
import type { SettingsRepo } from '../db/repos.js';

export function resolveAgyQuotaCircuitBreakerEnabled(
  repo?: SettingsRepo,
  fallback = DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_ENABLED,
): boolean {
  const raw = repo?.get('agyQuotaCircuitBreakerEnabled')?.trim().toLowerCase();
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  return fallback;
}

export function resolveAgyQuotaCircuitBreakerMin5hPercent(
  repo?: SettingsRepo,
  fallback = DEFAULT_AGY_QUOTA_CIRCUIT_BREAKER_MIN_5H_PERCENT,
): number {
  const raw = repo?.get('agyQuotaCircuitBreakerMin5hPercent');
  if (raw !== undefined) {
    const n = Number(raw);
    if (
      Number.isInteger(n)
      && n >= MIN_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT
      && n <= MAX_AGY_QUOTA_CIRCUIT_BREAKER_PERCENT
    ) {
      return n;
    }
  }
  return fallback;
}

export function resolveMaxHandoffs(
  repo?: SettingsRepo,
  fallback = DEFAULT_MAX_HANDOFFS,
): number {
  const raw = repo?.get('maxHandoffs');
  if (raw !== undefined) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= MIN_MAX_HANDOFFS && n <= MAX_MAX_HANDOFFS) {
      return n;
    }
  }
  return fallback;
}

export function resolveDefaultApprovalMode(
  repo?: SettingsRepo,
  fallback: ApprovalMode = DEFAULT_APPROVAL_MODE,
): ApprovalMode {
  const raw = repo?.get('defaultApprovalMode');
  if (raw === 'manual' || raw === 'ai_guard' || raw === 'auto') {
    return raw;
  }
  return fallback;
}

export function resolveProviderSettings(repo?: SettingsRepo): ProviderSettings {
  const saved = repo?.getAll() ?? {};
  return {
    openaiApiKey: saved.openaiApiKey || process.env.OPENAI_API_KEY?.trim(),
    openaiBaseUrl: saved.openaiBaseUrl || process.env.OPENAI_BASE_URL?.trim(),
    anthropicApiKey: saved.anthropicApiKey || process.env.ANTHROPIC_API_KEY?.trim(),
    googleApiKey: saved.googleApiKey || process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim(),
  };
}

function hint(key?: string): string {
  if (!key) return '';
  return key.length > 8 ? '••••' + key.slice(-4) : '••••';
}

function valueSource(localVal?: string, envVal?: string): SettingValueSource {
  if (localVal?.trim()) return 'local';
  if (envVal?.trim()) return 'env';
  return 'none';
}

export function providerStatus(repo: SettingsRepo): ProviderSettingsStatus {
  const saved = repo.getAll();
  const { openaiApiKey, openaiBaseUrl, anthropicApiKey, googleApiKey } = resolveProviderSettings(repo);
  return {
    openaiBaseUrl: openaiBaseUrl ?? '',
    hasOpenaiApiKey: Boolean(openaiApiKey),
    openaiApiKeyHint: hint(openaiApiKey),
    hasAnthropicApiKey: Boolean(anthropicApiKey),
    anthropicApiKeyHint: hint(anthropicApiKey),
    hasGoogleApiKey: Boolean(googleApiKey),
    googleApiKeyHint: hint(googleApiKey),
    maxHandoffs: resolveMaxHandoffs(repo),
    defaultApprovalMode: resolveDefaultApprovalMode(repo),
    agyQuotaCircuitBreakerEnabled: resolveAgyQuotaCircuitBreakerEnabled(repo),
    agyQuotaCircuitBreakerMin5hPercent: resolveAgyQuotaCircuitBreakerMin5hPercent(repo),
    openaiApiKeySource: valueSource(saved.openaiApiKey, process.env.OPENAI_API_KEY),
    openaiBaseUrlSource: valueSource(saved.openaiBaseUrl, process.env.OPENAI_BASE_URL),
    anthropicApiKeySource: valueSource(saved.anthropicApiKey, process.env.ANTHROPIC_API_KEY),
    googleApiKeySource: valueSource(saved.googleApiKey, process.env.GOOGLE_GENERATIVE_AI_API_KEY),
  };
}
