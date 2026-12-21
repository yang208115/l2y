import fs from 'node:fs';
import path from 'node:path';
import type { SiwcModel } from '@l2y/shared';
import type { SiwcAuthManager } from './auth-manager.js';
import {
  CODEX_BACKEND_BASE_URL,
  CODEX_MODELS_CLIENT_VERSION,
  CODEX_OAUTH_ORIGINATOR,
  CODEX_USER_AGENT,
  SIWC_API_BASE_URL,
} from './constants.js';
import { classifyCodexHttpFailure } from './http-error.js';
import { SiwcError, type SiwcSession } from './types.js';

interface RawModelsPayload {
  models?: {
    slug?: unknown;
    display_name?: unknown;
    description?: unknown;
    visibility?: unknown;
    priority?: unknown;
    supported_in_api?: unknown;
  }[];
}

export async function listSiwcModels(
  auth: SiwcAuthManager,
  options: {
    reference?: string | SiwcSession;
    apiBaseUrl?: string;
    fetch?: typeof globalThis.fetch;
    signal?: AbortSignal;
  } = {},
): Promise<SiwcModel[]> {
  const reference = options.reference ?? 'siwc:active';
  const fetcher = options.fetch ?? auth.fetcher;

  const authCtx = await auth.getAuthContext(reference, options.signal);
  let response: Response;

  for (let attempt = 0; attempt < 2; attempt++) {
    const isCodex = authCtx.authMode === 'codex';
    const requestUrl =
      authCtx.authMode === 'codex'
        ? `${(options.apiBaseUrl ?? auth.endpoints.codexBackendBaseUrl ?? CODEX_BACKEND_BASE_URL).replace(/\/+$/, '')}/codex/models?client_version=${encodeURIComponent(CODEX_MODELS_CLIENT_VERSION)}`
        : `${(options.apiBaseUrl ?? auth.endpoints.apiBaseUrl ?? SIWC_API_BASE_URL).replace(/\/+$/, '')}/models`;
    const headers: Record<string, string> =
      authCtx.authMode === 'codex'
        ? {
            authorization: `Bearer ${authCtx.accessToken}`,
            'chatgpt-account-id': authCtx.accountId,
            originator: CODEX_OAUTH_ORIGINATOR,
            'user-agent': CODEX_USER_AGENT,
            accept: 'application/json',
          }
        : {
            authorization: `Bearer ${authCtx.accessToken}`,
            accept: 'application/json',
          };

    try {
      const fetchSignal = options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000);
      response = await fetcher(requestUrl, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: fetchSignal,
      });
    } catch {
      if (options.signal?.aborted) throw options.signal.reason;
      throw new SiwcError(
        'SIWC_TRANSIENT_NETWORK_ERROR',
        '无法连接 OpenAI 模型目录接口，请稍后重试',
        true,
        503,
      );
    }

    if (response.status === 401 && attempt === 0) {
      try {
        authCtx.accessToken = await auth.refreshAccessToken(authCtx, options.signal);
        continue;
      } catch (refreshError) {
        if (options.signal?.aborted) throw options.signal.reason;
        if (
          refreshError instanceof SiwcError &&
          refreshError.code === 'SIWC_TRANSIENT_NETWORK_ERROR'
        ) {
          throw refreshError;
        }
        throw new SiwcError('SIWC_AUTH_EXPIRED', 'ChatGPT 授权已失效，请重新登录', false, 401);
      }
    }

    if (!response.ok) {
      if (isCodex) {
        const failure = await classifyCodexHttpFailure(response);
        if (failure.kind === 'renew') {
          throw new SiwcError('SIWC_AUTH_EXPIRED', failure.message, false, 401);
        }
        if (failure.kind === 'denied') {
          throw new SiwcError('SIWC_AUTH_EXPIRED', failure.message, false, 403);
        }
        throw new SiwcError(
          'SIWC_TRANSIENT_NETWORK_ERROR',
          failure.message,
          true,
          response.status === 429 ? 429 : 503,
        );
      }
      if (response.status === 401 || response.status === 403) {
        throw new SiwcError(
          'SIWC_AUTH_EXPIRED',
          'ChatGPT 账号无权获取可用模型目录，请检查登录状态或权限',
          false,
          response.status,
        );
      }
      if (response.status === 429) {
        throw new SiwcError(
          'SIWC_TRANSIENT_NETWORK_ERROR',
          '请求 OpenAI 模型列表过于频繁，请稍后重试',
          true,
          429,
        );
      }
      throw new SiwcError(
        'SIWC_TRANSIENT_NETWORK_ERROR',
        `获取 ChatGPT 可用模型列表失败（HTTP ${response.status}）`,
        true,
        503,
      );
    }

    let data: RawModelsPayload;
    try {
      data = (await response.json()) as RawModelsPayload;
    } catch {
      throw new SiwcError('SIWC_OAUTH_ERROR', 'OpenAI 模型列表响应格式无效', false, 503);
    }
    if (!data || !Array.isArray(data.models)) {
      throw new SiwcError('SIWC_OAUTH_ERROR', 'OpenAI 模型列表缺少 models 字段', false, 503);
    }

    const filtered = data.models
      .filter(
        (item) =>
          item &&
          typeof item === 'object' &&
          item.visibility === 'list' &&
          (!isCodex || item.supported_in_api !== false) &&
          typeof item.slug === 'string' &&
          item.slug.trim().length > 0,
      )
      .map((item, index) => ({
        item,
        index,
        priority: typeof item.priority === 'number' && Number.isFinite(item.priority) ? item.priority : null,
      }));

    if (isCodex) {
      filtered.sort((a, b) => {
        if (a.priority !== null && b.priority !== null && a.priority !== b.priority) {
          return a.priority - b.priority;
        }
        if (a.priority !== null && b.priority === null) return -1;
        if (a.priority === null && b.priority !== null) return 1;
        return a.index - b.index;
      });
    }

    const seen = new Set<string>();
    const results: SiwcModel[] = [];
    for (const { item } of filtered) {
      const slug = String(item.slug).trim();
      if (seen.has(slug)) continue;
      seen.add(slug);
      const displayName =
        typeof item.display_name === 'string' && item.display_name.trim()
          ? item.display_name.trim()
          : slug;
      const description =
        typeof item.description === 'string' && item.description.trim()
          ? item.description.trim().slice(0, 1000)
          : undefined;
      results.push({
        slug,
        displayName,
        ...(description ? { description } : {}),
      });
    }
    return results;
  }

  throw new SiwcError('SIWC_AUTH_EXPIRED', 'ChatGPT 授权已失效，请重新登录', false, 401);
}

const DEFAULT_MODELS_CACHE_TTL_MS = 10 * 60_000;

interface CachedModelsEntry {
  models: SiwcModel[];
  fetchedAt: number;
}

interface InFlightModelsEntry {
  force: boolean;
  promise: Promise<SiwcModel[]>;
}

function isValidSiwcModel(value: unknown): value is SiwcModel {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.slug === 'string' &&
    item.slug.length > 0 &&
    typeof item.displayName === 'string' &&
    item.displayName.length > 0 &&
    (item.description === undefined || typeof item.description === 'string')
  );
}

export class SiwcModelsService {
  private readonly fetcher: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly cacheFilePath: string | undefined;
  private readonly cache = new Map<string, CachedModelsEntry>();
  private readonly inFlight = new Map<string, InFlightModelsEntry>();
  private generation = 0;
  private diskLoaded = false;

  constructor(
    private readonly siwc: SiwcAuthManager,
    options: {
      fetch?: typeof globalThis.fetch;
      now?: () => number;
      ttlMs?: number;
      cacheFilePath?: string;
    } = {},
  ) {
    this.fetcher = options.fetch ?? siwc.fetcher;
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? DEFAULT_MODELS_CACHE_TTL_MS;
    this.cacheFilePath = options.cacheFilePath;
    this.siwc.onChange(() => this.clear());
  }

  private ensureDiskLoaded(): void {
    if (this.diskLoaded || !this.cacheFilePath) return;
    this.diskLoaded = true;
    try {
      const raw = fs.readFileSync(this.cacheFilePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const obj = parsed as Record<string, unknown>;
      if (obj.version !== 1 || obj.profiles === null || typeof obj.profiles !== 'object' || Array.isArray(obj.profiles)) {
        return;
      }
      for (const [profileId, entryRaw] of Object.entries(obj.profiles as Record<string, unknown>)) {
        if (!profileId || entryRaw === null || typeof entryRaw !== 'object' || Array.isArray(entryRaw)) continue;
        const entry = entryRaw as Record<string, unknown>;
        if (
          typeof entry.fetchedAt !== 'number' ||
          !Number.isFinite(entry.fetchedAt) ||
          !Array.isArray(entry.models)
        ) {
          continue;
        }
        const validModels = entry.models.filter(isValidSiwcModel);
        if (validModels.length > 0 && !this.cache.has(profileId)) {
          this.cache.set(profileId, {
            models: structuredClone(validModels),
            fetchedAt: entry.fetchedAt,
          });
        }
      }
    } catch {
      /* Missing or unreadable cache file is non-fatal. */
    }
  }

  private persistToDisk(): void {
    if (!this.cacheFilePath) return;
    try {
      fs.mkdirSync(path.dirname(this.cacheFilePath), { recursive: true });
      if (this.cache.size === 0) {
        fs.rmSync(this.cacheFilePath, { force: true });
        return;
      }
      const payload = JSON.stringify({
        version: 1,
        profiles: Object.fromEntries(this.cache.entries()),
      });
      const tmpPath = `${this.cacheFilePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, payload, { mode: 0o600 });
      fs.renameSync(tmpPath, this.cacheFilePath);
    } catch {
      /* Non-fatal: disk cache persistence is best-effort. */
    }
  }

  clear(profileId?: string): void {
    this.generation += 1;
    const trimmed = profileId?.trim();
    if (trimmed) {
      this.ensureDiskLoaded();
      this.cache.delete(trimmed);
      this.inFlight.delete(trimmed);
      this.persistToDisk();
      return;
    }
    this.diskLoaded = true;
    this.cache.clear();
    this.inFlight.clear();
    this.persistToDisk();
  }

  private resolveCacheKey(profileId?: string): string | null {
    if (profileId && profileId !== 'active') return profileId;
    const status = this.siwc.getAuthStatusSync();
    return status.connected ? status.activeProfileId : null;
  }

  async read(
    options: {
      profileId?: string;
      force?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<SiwcModel[]> {
    options.signal?.throwIfAborted();
    const profileId = options.profileId?.trim() || undefined;
    const cacheKey = this.resolveCacheKey(profileId);
    if (!cacheKey) {
      return listSiwcModels(this.siwc, {
        fetch: this.fetcher,
        signal: options.signal,
      });
    }

    const force = Boolean(options.force);
    this.ensureDiskLoaded();

    if (!force) {
      const cached = this.cache.get(cacheKey);
      if (cached && cached.models.length > 0 && this.now() - cached.fetchedAt < this.ttlMs) {
        return structuredClone(cached.models);
      }
    }

    let reference: string | SiwcSession = `siwc:${cacheKey}`;
    const active = this.inFlight.get(cacheKey);
    if (active) {
      if (force && !active.force) {
        reference = this.siwc.getSession(reference);
        const prevGen = this.generation;
        await active.promise.catch(() => undefined);
        options.signal?.throwIfAborted();
        if (this.generation === prevGen) {
          return this.read({ ...options, profileId: cacheKey, force: true });
        }
      } else {
        return structuredClone(await active.promise);
      }
    }

    const requestGen = this.generation;
    const promise = listSiwcModels(this.siwc, {
      reference,
      fetch: this.fetcher,
      signal: options.signal,
    })
      .then((models) => {
        if (this.generation === requestGen && models.length > 0) {
          this.cache.set(cacheKey, {
            models: structuredClone(models),
            fetchedAt: this.now(),
          });
          this.persistToDisk();
        }
        return models;
      })
      .finally(() => {
        const current = this.inFlight.get(cacheKey);
        if (current?.promise === promise) {
          this.inFlight.delete(cacheKey);
        }
      });

    this.inFlight.set(cacheKey, { force, promise });
    return structuredClone(await promise);
  }
}
