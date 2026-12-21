import type {
  AgyUsageSnapshot,
  SiwcAuthStatus,
  SiwcModel,
  SiwcUsageResponse,
} from '@l2y/shared';

const SIWC_CACHE_STORAGE_KEY = 'l2y.siwc.cache.v1';

export interface SiwcClientCacheState {
  status: SiwcAuthStatus | null;
  modelsByProfile: Record<string, SiwcModel[]>;
  usageByProfile: Record<string, SiwcUsageResponse>;
}

let siwcClientCache: SiwcClientCacheState | null = null;

export function emptySiwcClientCache(): SiwcClientCacheState {
  return {
    status: null,
    modelsByProfile: {},
    usageByProfile: {},
  };
}

export function readSiwcClientCache(): SiwcClientCacheState {
  if (siwcClientCache) return siwcClientCache;
  if (typeof window !== 'undefined') {
    try {
      const raw = window.sessionStorage.getItem(SIWC_CACHE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<SiwcClientCacheState> | null;
        if (parsed && typeof parsed === 'object') {
          siwcClientCache = {
            status: parsed.status && typeof parsed.status === 'object' ? parsed.status : null,
            modelsByProfile:
              parsed.modelsByProfile && typeof parsed.modelsByProfile === 'object'
                ? parsed.modelsByProfile
                : {},
            usageByProfile:
              parsed.usageByProfile && typeof parsed.usageByProfile === 'object'
                ? parsed.usageByProfile
                : {},
          };
          return siwcClientCache;
        }
      }
    } catch {
      /* Ignore storage access/parse failures. */
    }
  }
  siwcClientCache = emptySiwcClientCache();
  return siwcClientCache;
}

export function writeSiwcClientCache(next: SiwcClientCacheState): void {
  siwcClientCache = next;
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(SIWC_CACHE_STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* Ignore storage quota/security failures. */
    }
  }
}

export function resolveSiwcCacheKey(profileId?: string | null): string {
  const explicit = profileId?.trim();
  if (explicit) return explicit;
  return readSiwcClientCache().status?.activeProfileId ?? 'active';
}

export function getCachedSiwcStatus(): SiwcAuthStatus | null {
  return readSiwcClientCache().status;
}

export function getCachedSiwcModels(profileId?: string | null): SiwcModel[] {
  const cache = readSiwcClientCache();
  const key = resolveSiwcCacheKey(profileId);
  return cache.modelsByProfile[key] ?? [];
}

export function getCachedSiwcUsage(profileId?: string | null): SiwcUsageResponse | null {
  const cache = readSiwcClientCache();
  const key = resolveSiwcCacheKey(profileId);
  return cache.usageByProfile[key] ?? null;
}

export function clearCachedSiwcData(profileId?: string | null): void {
  const trimmed = profileId?.trim();
  if (!trimmed) {
    writeSiwcClientCache(emptySiwcClientCache());
    return;
  }
  const prev = readSiwcClientCache();
  const nextModels = { ...prev.modelsByProfile };
  const nextUsage = { ...prev.usageByProfile };
  delete nextModels[trimmed];
  delete nextUsage[trimmed];
  if (prev.status?.activeProfileId === trimmed) {
    delete nextModels.active;
    delete nextUsage.active;
  }
  writeSiwcClientCache({
    ...prev,
    modelsByProfile: nextModels,
    usageByProfile: nextUsage,
  });
}

const AGY_USAGE_CACHE_STORAGE_KEY = 'l2y.agy.usage.cache.v1';

let agyUsageClientCache: AgyUsageSnapshot | null | undefined;

export function getCachedAgyUsage(): AgyUsageSnapshot | null {
  if (agyUsageClientCache !== undefined) return agyUsageClientCache;
  if (typeof window !== 'undefined') {
    try {
      const raw = window.sessionStorage.getItem(AGY_USAGE_CACHE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as AgyUsageSnapshot | null;
        if (parsed && typeof parsed === 'object' && typeof parsed.fetchedAt === 'number' && Array.isArray(parsed.groups)) {
          agyUsageClientCache = parsed;
          return parsed;
        }
      }
    } catch {
      /* Ignore storage access/parse failures. */
    }
  }
  agyUsageClientCache = null;
  return null;
}

export function writeCachedAgyUsage(snapshot: AgyUsageSnapshot): void {
  agyUsageClientCache = snapshot;
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(AGY_USAGE_CACHE_STORAGE_KEY, JSON.stringify(snapshot));
    } catch {
      /* Ignore storage quota/security failures. */
    }
  }
}
