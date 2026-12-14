import { z } from 'zod';

export const SIWC_CREDENTIAL_PREFIX = 'siwc:';
export const SIWC_USAGE_SETTINGS_URL = 'https://chatgpt.com/settings/usage';

export function isSiwcCredentialRef(ref: string | null | undefined): ref is string {
  return typeof ref === 'string' && ref.startsWith(SIWC_CREDENTIAL_PREFIX);
}

export const SiwcAuthModeSchema = z.enum(['codex', 'siwc']);
export const SiwcStorageBackendSchema = z.enum(['secret-service', 'encrypted-file', 'memory']);
export const SiwcLoginStateSchema = z.enum(['idle', 'pending', 'failed', 'cancelled']);

export const DEFAULT_CODEX_IMAGE_MODEL = 'gpt-image-2' as const;
export const CODEX_IMAGE_MODELS = [
  'gpt-image-2',
  'gpt-image-2.5-flare',
  'gpt-image-2.5-sunburst',
  'gpt-image-2.6-flare',
  'gpt-image-2.6-sunburst',
] as const;

export const CodexImageModelSchema = z.enum(CODEX_IMAGE_MODELS);
export const CodexImageQualitySchema = z.enum(['auto', 'low', 'medium', 'high', 'xhigh', 'max']);
export const CodexImageBackgroundSchema = z.enum(['auto', 'transparent', 'opaque']);

export type CodexImageModel = z.infer<typeof CodexImageModelSchema>;
export type CodexImageQuality = z.infer<typeof CodexImageQualitySchema>;
export type CodexImageBackground = z.infer<typeof CodexImageBackgroundSchema>;

export const CODEX_IMAGE_MODEL_QUALITIES: Record<CodexImageModel, ReadonlyArray<CodexImageQuality>> = {
  'gpt-image-2': ['auto', 'low', 'medium', 'high'],
  'gpt-image-2.5-flare': ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-image-2.5-sunburst': ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-image-2.6-flare': ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-image-2.6-sunburst': ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
};

export const SiwcQuotaWindowSchema = z.strictObject({
  usedPercent: z.number().min(0).max(100),
  remainingPercent: z.number().min(0).max(100),
  windowSeconds: z.number().int().positive(),
  resetsAt: z.number().int().nonnegative().optional(),
});

export const SiwcRateLimitGroupSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  windows: z.array(SiwcQuotaWindowSchema),
});

export const SiwcCreditsSchema = z.strictObject({
  unlimited: z.boolean(),
  balance: z.string().optional(),
  expiresAt: z.number().int().positive().optional(),
  approxLocalMessages: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).optional(),
  approxCloudMessages: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).optional(),
});

export const SiwcIndividualLimitSchema = z.strictObject({
  limit: z.string(),
  used: z.string(),
  remainingPercent: z.number().min(0).max(100),
  resetsAt: z.number().int().nonnegative().optional(),
});

export const SiwcResetCreditsSchema = z.strictObject({
  availableCount: z.number().int().nonnegative(),
  nextExpiresAt: z.number().int().positive().optional(),
});

export const SiwcUsageSnapshotSchema = z.strictObject({
  fetchedAt: z.number().int().nonnegative(),
  planType: z.string().optional(),
  rateLimitReachedType: z.string().optional(),
  rateLimits: z.array(SiwcRateLimitGroupSchema),
  chatPass: z.strictObject({ windows: z.array(SiwcQuotaWindowSchema) }).optional(),
  credits: SiwcCreditsSchema.optional(),
  individualLimit: SiwcIndividualLimitSchema.optional(),
  spendControlReached: z.boolean().optional(),
  resetCredits: SiwcResetCreditsSchema.optional(),
});

export const SiwcUsageResponseSchema = z.strictObject({
  profileId: z.string().min(1),
  email: z.string().nullable(),
  authMode: SiwcAuthModeSchema,
  usage: SiwcUsageSnapshotSchema,
});

export const SiwcProfileSummarySchema = z.strictObject({
  profileId: z.string().min(1),
  label: z.string().min(1).max(200),
  email: z.string().nullable(),
  name: z.string().nullable(),
  authMode: SiwcAuthModeSchema,
  accountId: z.string().nullable(),
  connected: z.boolean(),
  sharingEnabled: z.boolean(),
  needsReauth: z.boolean(),
  active: z.boolean(),
});

export const SiwcAuthStatusSchema = z.strictObject({
  available: z.boolean(),
  connected: z.boolean(),
  authMode: SiwcAuthModeSchema.nullable(),
  accountId: z.string().nullable(),
  codexReady: z.boolean(),
  sharingEnabled: z.boolean(),
  needsReauth: z.boolean(),
  lastAuthError: z.string().nullable(),
  activeProfileId: z.string().min(1).nullable(),
  email: z.string().nullable(),
  name: z.string().nullable(),
  expiresAt: z.string().nullable(),
  storageBackend: SiwcStorageBackendSchema,
  loginState: SiwcLoginStateSchema,
  loginError: z.string().nullable(),
  profiles: z.array(SiwcProfileSummarySchema),
});

export const SiwcLoginInputSchema = z.strictObject({
  authMode: SiwcAuthModeSchema.optional(),
  profileId: z.string().min(1).optional(),
  newProfile: z.boolean().optional(),
  requestConsent: z.boolean().optional(),
  openBrowser: z.boolean().optional(),
});

export const SiwcLoginStartSchema = z.strictObject({
  attemptId: z.string().min(1),
  status: z.literal('pending'),
  authMode: SiwcAuthModeSchema,
  authorizationUrl: z.url(),
  browserOpened: z.boolean(),
  callbackListening: z.boolean(),
});

export const SiwcCompleteLoginInputSchema = z.strictObject({
  callbackInput: z.string().trim().min(1).max(4096),
});

export const SiwcLogoutInputSchema = z.strictObject({
  profileId: z.string().min(1).optional(),
});

export const SiwcLogoutResultSchema = z.strictObject({
  loggedOut: z.boolean(),
  revokedRemotely: z.boolean(),
  status: SiwcAuthStatusSchema,
});

export const SiwcModelSchema = z.strictObject({
  slug: z.string().min(1).max(200),
  displayName: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
});

export const SiwcModelListSchema = z.array(SiwcModelSchema);

export const SiwcSelectProfileInputSchema = z.strictObject({
  profileId: z.string().min(1),
});

export type SiwcAuthMode = z.infer<typeof SiwcAuthModeSchema>;
export type SiwcStorageBackend = z.infer<typeof SiwcStorageBackendSchema>;
export type SiwcLoginState = z.infer<typeof SiwcLoginStateSchema>;
export type SiwcQuotaWindow = z.infer<typeof SiwcQuotaWindowSchema>;
export type SiwcRateLimitGroup = z.infer<typeof SiwcRateLimitGroupSchema>;
export type SiwcCredits = z.infer<typeof SiwcCreditsSchema>;
export type SiwcIndividualLimit = z.infer<typeof SiwcIndividualLimitSchema>;
export type SiwcResetCredits = z.infer<typeof SiwcResetCreditsSchema>;
export type SiwcUsageSnapshot = z.infer<typeof SiwcUsageSnapshotSchema>;
export type SiwcUsageResponse = z.infer<typeof SiwcUsageResponseSchema>;
export type SiwcProfileSummary = z.infer<typeof SiwcProfileSummarySchema>;
export type SiwcAuthStatus = z.infer<typeof SiwcAuthStatusSchema>;
export type SiwcLoginInput = z.infer<typeof SiwcLoginInputSchema>;
export type SiwcLoginStart = z.infer<typeof SiwcLoginStartSchema>;
export type SiwcCompleteLoginInput = z.infer<typeof SiwcCompleteLoginInputSchema>;
export type SiwcLogoutInput = z.infer<typeof SiwcLogoutInputSchema>;
export type SiwcLogoutResult = z.infer<typeof SiwcLogoutResultSchema>;
export type SiwcModel = z.infer<typeof SiwcModelSchema>;
export type SiwcSelectProfileInput = z.infer<typeof SiwcSelectProfileInputSchema>;
