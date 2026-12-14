import type {
  SiwcCredits,
  SiwcIndividualLimit,
  SiwcQuotaWindow,
  SiwcRateLimitGroup,
  SiwcResetCredits,
  SiwcUsageResponse,
  SiwcUsageSnapshot,
} from '@l2y/shared';
import type { SiwcAuthManager } from './auth-manager.js';
import { CODEX_BACKEND_BASE_URL, CODEX_USER_AGENT } from './constants.js';
import { classifyCodexHttpFailure, readJsonWithin } from './http-error.js';
import { SiwcError } from './types.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_FAILURE_TTL_MS = 5_000;
const DEFAULT_MAX_USAGE_BYTES = 512 * 1024;
const ONE_SECOND_MS = 1_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseEpochSeconds(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null || value === 0) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Codex 返回了无效的 ${label}`);
  }
  return value;
}

function parseDecimal(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 64 ||
    !/^-?\d+(?:\.\d+)?$/u.test(value)
  ) {
    throw new Error(`Codex 返回了无效的 ${label}`);
  }
  return value;
}

function parseMessageRange(value: unknown): [number, number] | undefined {
  if (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'number' &&
    typeof value[1] === 'number' &&
    Number.isSafeInteger(value[0]) &&
    Number.isSafeInteger(value[1]) &&
    value[0] >= 0 &&
    value[1] >= 0
  ) {
    return [value[0], value[1]];
  }
  return undefined;
}

function parseExpiryMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return raw * ONE_SECOND_MS;
  }
  if (typeof raw === 'string' && raw.length <= 64) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function parseWindow(value: unknown, nowSeconds: number): SiwcQuotaWindow | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error('Codex 返回的限流窗口格式无效');
  const used = value.used_percent;
  const seconds = value.limit_window_seconds;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) {
    throw new Error('Codex 返回了无效的使用百分比');
  }
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds <= 0) {
    throw new Error('Codex 返回了无效的额度窗口时长');
  }
  const resetAt = parseEpochSeconds(value.reset_at, '限流重置时间');
  const resetAfter =
    typeof value.reset_after_seconds === 'number' &&
    Number.isInteger(value.reset_after_seconds) &&
    value.reset_after_seconds > 0 &&
    Number.isFinite(nowSeconds)
      ? nowSeconds + value.reset_after_seconds
      : undefined;
  const resetsAt = resetAt ?? resetAfter;
  return {
    usedPercent: used,
    remainingPercent: Math.max(0, Math.min(100, 100 - used)),
    windowSeconds: seconds,
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

function parseLimitGroup(
  id: string,
  name: string | undefined,
  value: unknown,
  nowSeconds: number,
): SiwcRateLimitGroup | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error('Codex 返回的限流详情格式无效');
  const windows = [
    parseWindow(value.primary_window, nowSeconds),
    parseWindow(value.secondary_window, nowSeconds),
  ].filter((w): w is SiwcQuotaWindow => w !== undefined);
  return windows.length === 0 ? undefined : { id, ...(name ? { name } : {}), windows };
}

function parseCredits(value: unknown): SiwcCredits | undefined {
  if (value === undefined || value === null) return undefined;
  if (
    !isRecord(value) ||
    typeof value.has_credits !== 'boolean' ||
    typeof value.unlimited !== 'boolean'
  ) {
    throw new Error('Codex 返回的 Credits 详情格式无效');
  }
  if (!value.has_credits) return undefined;
  const balance =
    value.balance === undefined || value.balance === null
      ? undefined
      : parseDecimal(value.balance, 'Credits 余额');
  const expiresAt = value.unlimited ? undefined : parseExpiryMs(value.expires_at);
  const approxLocalMessages = parseMessageRange(value.approx_local_messages);
  const approxCloudMessages = parseMessageRange(value.approx_cloud_messages);
  return {
    unlimited: value.unlimited,
    ...(balance === undefined ? {} : { balance }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(approxLocalMessages === undefined ? {} : { approxLocalMessages }),
    ...(approxCloudMessages === undefined ? {} : { approxCloudMessages }),
  };
}

function parseIndividualLimit(value: unknown): SiwcIndividualLimit | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error('Codex 返回的消费控制详情格式无效');
  const item = value.individual_limit;
  if (item === undefined || item === null) return undefined;
  if (
    !isRecord(item) ||
    typeof item.remaining_percent !== 'number' ||
    !Number.isFinite(item.remaining_percent) ||
    item.remaining_percent < 0 ||
    item.remaining_percent > 100
  ) {
    throw new Error('Codex 返回了无效的个人限额百分比');
  }
  const resetsAt = parseEpochSeconds(item.reset_at, '个人限额重置时间');
  return {
    limit: parseDecimal(item.limit, '个人限额上限'),
    used: parseDecimal(item.used, '个人已用额度'),
    remainingPercent: item.remaining_percent,
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

function parseResetCredits(value: unknown): SiwcResetCredits | undefined {
  if (value === undefined || value === null) return undefined;
  if (
    !isRecord(value) ||
    typeof value.available_count !== 'number' ||
    !Number.isSafeInteger(value.available_count) ||
    value.available_count < 0
  ) {
    throw new Error('Codex 返回的重置券详情格式无效');
  }
  if (value.credits !== undefined && value.credits !== null && !Array.isArray(value.credits)) {
    throw new Error('Codex 返回的重置券列表格式无效');
  }
  const expirations: number[] = [];
  for (const credit of (value.credits ?? []) as unknown[]) {
    if (!isRecord(credit)) continue;
    const status = typeof credit.status === 'string' ? credit.status.toLowerCase() : '';
    if (status !== 'available') continue;
    const exp = parseExpiryMs(credit.expires_at);
    if (exp !== undefined) expirations.push(exp);
  }
  const nextExpiresAt = expirations.length > 0 ? Math.min(...expirations) : undefined;
  return {
    availableCount: value.available_count,
    ...(nextExpiresAt === undefined ? {} : { nextExpiresAt }),
  };
}

export function highestUsedPercent(windows: readonly SiwcQuotaWindow[] | undefined): number | undefined {
  const values = (windows ?? [])
    .map((w) => w.usedPercent)
    .filter((v) => Number.isFinite(v));
  return values.length === 0 ? undefined : Math.max(...values);
}

export function quotaRefreshMs(highestUsed?: number): number {
  if (highestUsed !== undefined && highestUsed >= 95) return 15_000;
  if (highestUsed !== undefined && highestUsed >= 80) return 30_000;
  return 60_000;
}

export function parseCodexUsage(value: unknown, nowMs = Date.now()): SiwcUsageSnapshot {
  if (!isRecord(value)) {
    throw new Error('Codex 返回了无效的用量响应');
  }
  const nowSeconds = Math.floor(nowMs / 1000);
  const rateLimits: SiwcRateLimitGroup[] = [];
  const seenIds = new Set<string>();
  const addLimit = (limit: SiwcRateLimitGroup | undefined) => {
    if (!limit || seenIds.has(limit.id)) return;
    seenIds.add(limit.id);
    rateLimits.push(limit);
  };

  addLimit(parseLimitGroup('codex', 'Codex', value.rate_limit, nowSeconds));

  if (
    value.additional_rate_limits !== undefined &&
    value.additional_rate_limits !== null &&
    !Array.isArray(value.additional_rate_limits)
  ) {
    throw new Error('Codex 返回了无效的附加额度列表');
  }
  for (const entry of (value.additional_rate_limits ?? []) as unknown[]) {
    if (!isRecord(entry) || typeof entry.metered_feature !== 'string' || !entry.metered_feature) {
      throw new Error('Codex 返回了无效的附加额度项');
    }
    if (
      entry.limit_name !== undefined &&
      entry.limit_name !== null &&
      typeof entry.limit_name !== 'string'
    ) {
      throw new Error('Codex 返回了无效的附加额度名称');
    }
    addLimit(
      parseLimitGroup(
        entry.metered_feature,
        typeof entry.limit_name === 'string' && entry.limit_name ? entry.limit_name : undefined,
        entry.rate_limit,
        nowSeconds,
      ),
    );
  }

  addLimit(parseLimitGroup('code_review', 'Code review', value.code_review_rate_limit, nowSeconds));

  let chatPass: { windows: SiwcQuotaWindow[] } | undefined;
  if (isRecord(value.chatpass) && Array.isArray(value.chatpass.windows)) {
    const windows = value.chatpass.windows
      .map((w) => parseWindow(w, nowSeconds))
      .filter((w): w is SiwcQuotaWindow => w !== undefined);
    if (windows.length > 0) chatPass = { windows };
  }

  const credits = parseCredits(value.credits);
  const individualLimit = parseIndividualLimit(value.spend_control);
  let spendControlReached: boolean | undefined;
  if (isRecord(value.spend_control) && value.spend_control.reached !== undefined && value.spend_control.reached !== null) {
    if (typeof value.spend_control.reached !== 'boolean') {
      throw new Error('Codex 返回了无效的消费控制状态');
    }
    spendControlReached = value.spend_control.reached;
  }
  const resetCredits = parseResetCredits(value.rate_limit_reset_credits);
  const planType =
    typeof value.plan_type === 'string' && /^[a-z][a-z_]{0,31}$/u.test(value.plan_type)
      ? value.plan_type
      : undefined;

  const reached = value.rate_limit_reached_type;
  const reachedRaw =
    typeof reached === 'string'
      ? reached
      : isRecord(reached) && typeof reached.type === 'string'
        ? reached.type
        : undefined;
  const rateLimitReachedType =
    typeof reachedRaw === 'string' && /^[a-z][a-z_]{0,63}$/u.test(reachedRaw)
      ? reachedRaw
      : undefined;

  return {
    fetchedAt: nowMs,
    rateLimits,
    ...(rateLimitReachedType ? { rateLimitReachedType } : {}),
    ...(planType ? { planType } : {}),
    ...(chatPass ? { chatPass } : {}),
    ...(credits ? { credits } : {}),
    ...(individualLimit ? { individualLimit } : {}),
    ...(spendControlReached !== undefined ? { spendControlReached } : {}),
    ...(resetCredits ? { resetCredits } : {}),
  };
}

interface CachedEntry {
  response: SiwcUsageResponse;
  fetchedAt: number;
}

interface FailureEntry {
  error: Error;
  retryAt: number;
}

interface InFlightEntry {
  force: boolean;
  promise: Promise<SiwcUsageResponse>;
}

export class SiwcUsageService {
  private readonly fetcher: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly fixedTtlMs: number | undefined;
  private readonly failureTtlMs: number;
  private readonly cache = new Map<string, CachedEntry>();
  private readonly failures = new Map<string, FailureEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private generation = 0;

  constructor(
    private readonly siwc: SiwcAuthManager,
    options: {
      fetch?: typeof globalThis.fetch;
      now?: () => number;
      ttlMs?: number;
      failureTtlMs?: number;
    } = {},
  ) {
    this.fetcher = options.fetch ?? siwc.fetcher;
    this.now = options.now ?? (() => Date.now());
    this.fixedTtlMs = options.ttlMs;
    this.failureTtlMs = options.failureTtlMs ?? DEFAULT_FAILURE_TTL_MS;
    this.siwc.onChange(() => this.clear());
  }

  clear(profileId?: string): void {
    this.generation += 1;
    if (profileId) {
      this.cache.delete(profileId);
      this.failures.delete(profileId);
      this.inFlight.delete(profileId);
      return;
    }
    this.cache.clear();
    this.failures.clear();
    this.inFlight.clear();
  }

  private ttlFor(snapshot: SiwcUsageSnapshot): number {
    if (this.fixedTtlMs !== undefined) return this.fixedTtlMs;
    const codexGroup = snapshot.rateLimits.find((limit) => limit.id === 'codex');
    return quotaRefreshMs(highestUsedPercent(codexGroup?.windows));
  }

  async read(
    options: {
      profileId?: string;
      force?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<SiwcUsageResponse> {
    options.signal?.throwIfAborted();
    const reference = options.profileId ? `siwc:${options.profileId}` : 'siwc:active';
    const creds = await this.siwc.getCodexCredentials(reference, options.signal);
    const cacheKey = creds.profileId;
    const force = Boolean(options.force);

    if (!force) {
      const recentFailure = this.failures.get(cacheKey);
      if (recentFailure && this.now() < recentFailure.retryAt) {
        throw recentFailure.error;
      }
      const cached = this.cache.get(cacheKey);
      if (cached && this.now() - cached.fetchedAt < this.ttlFor(cached.response.usage)) {
        return structuredClone(cached.response);
      }
    }

    const active = this.inFlight.get(cacheKey);
    if (active) {
      if (force && !active.force) {
        const prevGeneration = this.generation;
        await active.promise.catch(() => undefined);
        options.signal?.throwIfAborted();
        if (this.generation === prevGeneration) {
          return this.read({ ...options, force: true });
        }
      } else {
        return structuredClone(await active.promise);
      }
    }

    const requestGen = this.generation;
    const promise = this.loadFromRemote(reference, cacheKey, options.signal)
      .then((result) => {
        if (this.generation === requestGen) {
          this.cache.set(cacheKey, { response: structuredClone(result), fetchedAt: result.usage.fetchedAt });
          this.failures.delete(cacheKey);
        }
        return result;
      })
      .catch((err) => {
        if (this.generation === requestGen && !(err instanceof Error && err.name === 'AbortError')) {
          const retryAfterMs = (err as { retryAfterMs?: number } | null)?.retryAfterMs;
          const delay =
            typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs)
              ? retryAfterMs
              : this.failureTtlMs;
          const error = err instanceof Error ? err : new Error('查询 ChatGPT 订阅用量失败');
          this.failures.set(cacheKey, { error, retryAt: this.now() + delay });
        }
        throw err;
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

  private async loadFromRemote(
    reference: string,
    _profileKey: string,
    signal?: AbortSignal,
  ): Promise<SiwcUsageResponse> {
    let creds = await this.siwc.getCodexCredentials(reference, signal);
    const baseUrl = (this.siwc.endpoints.codexBackendBaseUrl || CODEX_BACKEND_BASE_URL).replace(
      /\/+$/,
      '',
    );
    const usageUrl = `${baseUrl}/wham/usage`;

    for (let attempt = 0; attempt < 2; attempt++) {
      let response: Response;
      try {
        const fetchSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_TIMEOUT_MS)])
          : AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
        response = await this.fetcher(usageUrl, {
          method: 'GET',
          redirect: 'error',
          headers: {
            authorization: `Bearer ${creds.accessToken}`,
            'chatgpt-account-id': creds.accountId,
            accept: 'application/json',
            'cache-control': 'no-store',
            'user-agent': CODEX_USER_AGENT,
          },
          signal: fetchSignal,
        });
      } catch (err) {
        if (signal?.aborted) throw signal.reason;
        throw new SiwcError(
          'SIWC_TRANSIENT_NETWORK_ERROR',
          err instanceof Error && err.name === 'TimeoutError'
            ? '查询 ChatGPT 订阅用量超时，请稍后重试'
            : '无法连接 ChatGPT 用量服务，请检查网络或代理设置',
          true,
          503,
        );
      }

      if (response.status === 401 && attempt === 0) {
        try {
          await this.siwc.refreshAccessToken(reference, signal);
          creds = await this.siwc.getCodexCredentials(reference, signal);
          continue;
        } catch (refreshErr) {
          if (signal?.aborted) throw signal.reason;
          if (
            refreshErr instanceof SiwcError &&
            refreshErr.code === 'SIWC_TRANSIENT_NETWORK_ERROR'
          ) {
            throw refreshErr;
          }
          throw new SiwcError('SIWC_AUTH_EXPIRED', 'ChatGPT 订阅授权已失效，请重新登录', false, 401);
        }
      }

      if (!response.ok) {
        const failure = await classifyCodexHttpFailure(response, this.now());
        if (failure.kind === 'renew') {
          throw new SiwcError('SIWC_AUTH_EXPIRED', failure.message, false, 401);
        }
        if (failure.kind === 'denied') {
          throw new SiwcError('SIWC_AUTH_EXPIRED', failure.message, false, 403);
        }
        const err = new SiwcError(
          'SIWC_TRANSIENT_NETWORK_ERROR',
          failure.message,
          true,
          response.status === 429 ? 429 : 503,
        );
        if (failure.retryAfterMs !== undefined) {
          Object.defineProperty(err, 'retryAfterMs', { value: failure.retryAfterMs });
        }
        throw err;
      }

      const rawPayload = await readJsonWithin(response, DEFAULT_MAX_USAGE_BYTES);
      const usage = parseCodexUsage(rawPayload, this.now());
      return {
        profileId: creds.profileId,
        email: creds.email,
        authMode: 'codex',
        usage,
      };
    }

    throw new SiwcError('SIWC_AUTH_EXPIRED', 'ChatGPT 订阅授权已失效，请重新登录', false, 401);
  }
}
