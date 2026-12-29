import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  AgyQuotaBucket,
  AgyQuotaGroup,
  AgyQuotaWindow,
  AgyUsageSnapshot,
} from '@l2y/shared';

const execFileAsync = promisify(execFile);

const DEFAULT_USAGE_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_FAILURE_TTL_MS = 10_000;
const MAX_ERROR_LENGTH = 240;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function truncateText(text: string, maxLen = MAX_ERROR_LENGTH): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1)}…`;
}

function inferWindow(rawWindow: unknown, id: string, name: string): AgyQuotaWindow {
  const normalized = typeof rawWindow === 'string' ? rawWindow.trim().toLowerCase() : '';
  if (normalized === 'weekly') return 'weekly';
  if (normalized === '5h' || normalized === 'five_hour' || normalized === 'five-hour') return '5h';

  const probe = `${id} ${name}`;
  if (/weekly/i.test(probe)) return 'weekly';
  if (/\b5\s*h\b|five\s*hour/i.test(probe)) return '5h';
  return 'other';
}

function parseModelsFromDescription(description?: string): string[] {
  if (!description) return [];
  const match = /Models within this group:\s*(.+)$/i.exec(description);
  if (!match) return [];
  return match[1]
    .replace(/\.+$/, '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseResetTimestamp(resetTime?: string): number | undefined {
  if (!resetTime) return undefined;
  const parsed = Date.parse(resetTime);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.trunc(parsed);
}

function defaultBucketName(window: AgyQuotaWindow): string {
  if (window === 'weekly') return 'Weekly Limit Remaining';
  if (window === '5h') return 'Five Hour Limit Remaining';
  return 'Limit Remaining';
}

function extractJsonObject(rawStdout: string): unknown {
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    throw new Error('agy usage returned empty output');
  }
  try {
    return JSON.parse(trimmed);
  } catch (directError) {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw directError;
  }
}

function parseStructuredGroups(rawGroups: unknown): AgyQuotaGroup[] {
  if (!Array.isArray(rawGroups)) return [];
  const groups: AgyQuotaGroup[] = [];

  for (let groupIdx = 0; groupIdx < rawGroups.length; groupIdx++) {
    const rawGroup = rawGroups[groupIdx];
    if (!isRecord(rawGroup)) continue;

    const name = typeof rawGroup.name === 'string' ? rawGroup.name.trim() : '';
    if (!name) continue;

    const description =
      typeof rawGroup.description === 'string' && rawGroup.description.trim()
        ? rawGroup.description.trim()
        : undefined;

    const explicitModels = Array.isArray(rawGroup.models)
      ? rawGroup.models
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean)
      : [];
    const models = explicitModels.length > 0 ? explicitModels : parseModelsFromDescription(description);

    const rawBuckets = Array.isArray(rawGroup.buckets) ? rawGroup.buckets : [];
    const buckets: AgyQuotaBucket[] = [];

    for (let bucketIdx = 0; bucketIdx < rawBuckets.length; bucketIdx++) {
      const rawBucket = rawBuckets[bucketIdx];
      if (!isRecord(rawBucket)) continue;

      const fractionCandidate =
        typeof rawBucket.remaining_fraction === 'number'
          ? rawBucket.remaining_fraction
          : typeof rawBucket.remainingFraction === 'number'
            ? rawBucket.remainingFraction
            : undefined;
      if (fractionCandidate === undefined || !Number.isFinite(fractionCandidate)) continue;

      const remainingFraction = clamp(fractionCandidate, 0, 1);
      const remainingPercent = clamp(Number((remainingFraction * 100).toFixed(2)), 0, 100);
      const rawId = typeof rawBucket.id === 'string' ? rawBucket.id.trim() : '';
      const rawName = typeof rawBucket.name === 'string' ? rawBucket.name.trim() : '';
      const window = inferWindow(rawBucket.window, rawId, rawName);
      const id = rawId || `${groupIdx}-${window}-${bucketIdx}`;
      const bucketName = rawName || defaultBucketName(window);

      const resetTimeRaw =
        typeof rawBucket.reset_time === 'string'
          ? rawBucket.reset_time.trim()
          : typeof rawBucket.resetTime === 'string'
            ? rawBucket.resetTime.trim()
            : '';
      const resetTime = resetTimeRaw || undefined;
      const resetsAt = parseResetTimestamp(resetTime);
      const bucketDescription =
        typeof rawBucket.description === 'string' && rawBucket.description.trim()
          ? rawBucket.description.trim()
          : undefined;

      buckets.push({
        id,
        name: bucketName,
        window,
        remainingFraction,
        remainingPercent,
        ...(resetTime ? { resetTime } : {}),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(bucketDescription ? { description: bucketDescription } : {}),
      });
    }

    if (buckets.length > 0) {
      groups.push({
        name,
        ...(description ? { description } : {}),
        models,
        buckets,
      });
    }
  }

  return groups;
}

function parseTsvFallbackGroups(rawResponse: string): AgyQuotaGroup[] {
  const groupMap = new Map<string, AgyQuotaGroup>();
  const lines = rawResponse.split(/\r?\n/);

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx].trim();
    if (!line) continue;
    const parts = lines[lineIdx].split('\t');
    if (parts.length < 3) continue;

    const groupName = parts[0]?.trim() ?? '';
    const bucketName = parts[1]?.trim() ?? '';
    const pctRaw = parts[2]?.trim() ?? '';
    const resetRaw = parts[3]?.trim() ?? '';

    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(pctRaw);
    if (!groupName || !pctMatch) continue;

    const parsedPct = Number.parseFloat(pctMatch[1]);
    if (!Number.isFinite(parsedPct)) continue;

    const remainingPercent = clamp(Number(parsedPct.toFixed(2)), 0, 100);
    const remainingFraction = clamp(remainingPercent / 100, 0, 1);
    const window = inferWindow(undefined, '', bucketName);
    const resetTime = resetRaw || undefined;
    const resetsAt = parseResetTimestamp(resetTime);

    let group = groupMap.get(groupName);
    if (!group) {
      group = { name: groupName, models: [], buckets: [] };
      groupMap.set(groupName, group);
    }

    group.buckets.push({
      id: `${groupMap.size - 1}-${window}-${group.buckets.length}`,
      name: bucketName || defaultBucketName(window),
      window,
      remainingFraction,
      remainingPercent,
      ...(resetTime ? { resetTime } : {}),
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }

  return [...groupMap.values()];
}

export function parseAgyUsagePayload(rawStdout: string, nowMs = Date.now()): AgyUsageSnapshot {
  let parsed: unknown;
  try {
    parsed = extractJsonObject(rawStdout);
  } catch (err) {
    return {
      available: false,
      fetchedAt: nowMs,
      groups: [],
      error: `解析 agy usage 输出失败：${truncateText(err instanceof Error ? err.message : String(err))}`,
    };
  }

  if (!isRecord(parsed)) {
    return {
      available: false,
      fetchedAt: nowMs,
      groups: [],
      error: 'agy usage 返回了无效的 JSON 结构',
    };
  }

  if (typeof parsed.status === 'string' && parsed.status.trim().toUpperCase() !== 'SUCCESS') {
    const rawMsg =
      (typeof parsed.error === 'string' && parsed.error.trim())
      || (typeof parsed.message === 'string' && parsed.message.trim())
      || (typeof parsed.response === 'string' && parsed.response.trim())
      || `agy usage 返回状态 ${parsed.status}`;
    return {
      available: false,
      fetchedAt: nowMs,
      groups: [],
      error: truncateText(rawMsg),
    };
  }

  const command = isRecord(parsed.command) ? parsed.command : undefined;
  const data = command && isRecord(command.data) ? command.data : undefined;
  const description =
    data && typeof data.description === 'string' && data.description.trim()
      ? data.description.trim()
      : undefined;

  let groups = data ? parseStructuredGroups(data.groups) : [];
  if (groups.length === 0 && typeof parsed.response === 'string' && parsed.response.trim()) {
    groups = parseTsvFallbackGroups(parsed.response);
  }

  return {
    available: true,
    fetchedAt: nowMs,
    ...(description ? { description } : {}),
    groups,
  };
}

export function agyQuotaRefreshMs(groups: readonly AgyQuotaGroup[]): number {
  let minRemaining: number | undefined;
  for (const group of groups) {
    for (const bucket of group.buckets) {
      if (!Number.isFinite(bucket.remainingPercent)) continue;
      if (minRemaining === undefined || bucket.remainingPercent < minRemaining) {
        minRemaining = bucket.remainingPercent;
      }
    }
  }
  if (minRemaining !== undefined && minRemaining <= 5) return 15_000;
  if (minRemaining !== undefined && minRemaining <= 20) return 30_000;
  return 60_000;
}

export function formatAgyUsageError(err: unknown): string {
  const rec = isRecord(err) ? err : undefined;
  const code = typeof rec?.code === 'string' ? rec.code : '';
  if (code === 'ENOENT') {
    return '未检测到 agy CLI，请先安装并登录 Antigravity';
  }

  const killed = rec?.killed === true;
  const signal = typeof rec?.signal === 'string' ? rec.signal : '';
  const stderr = typeof rec?.stderr === 'string' ? rec.stderr.trim() : '';
  const stdout = typeof rec?.stdout === 'string' ? rec.stdout.trim() : '';
  const message = err instanceof Error ? err.message : String(err);
  const combined = `${message}\n${stderr}\n${stdout}`;

  if (killed || signal === 'SIGTERM' || /timed out|timeout/i.test(message)) {
    return '查询 Antigravity 额度超时，请稍后重试';
  }
  if (/not logged in|unauthenticated|sign in|login/i.test(combined)) {
    return 'Antigravity 尚未登录或授权已过期，请在终端执行 agy login';
  }

  const detail = stderr || message || '查询 Antigravity 额度失败';
  return truncateText(detail);
}

export interface AgyUsageServiceOptions {
  execUsage?: () => Promise<{ stdout: string; stderr: string }>;
  now?: () => number;
  ttlMs?: number;
  failureTtlMs?: number;
}

export class AgyUsageService {
  private readonly execUsage: () => Promise<{ stdout: string; stderr: string }>;
  private readonly now: () => number;
  private readonly fixedTtlMs: number | undefined;
  private readonly failureTtlMs: number;
  private cached?: AgyUsageSnapshot;
  private staleCache = false;
  private lastFailure?: { snapshot: AgyUsageSnapshot; retryAt: number };
  private inFlight?: Promise<AgyUsageSnapshot>;
  private generation = 0;

  constructor(options: AgyUsageServiceOptions = {}) {
    this.execUsage =
      options.execUsage
      ?? (async () => {
        const result = await execFileAsync('agy', ['usage', '--json'], {
          timeout: DEFAULT_USAGE_TIMEOUT_MS,
          maxBuffer: DEFAULT_MAX_BUFFER_BYTES,
        });
        return {
          stdout: typeof result.stdout === 'string' ? result.stdout : String(result.stdout),
          stderr: typeof result.stderr === 'string' ? result.stderr : String(result.stderr),
        };
      });
    this.now = options.now ?? (() => Date.now());
    this.fixedTtlMs = options.ttlMs;
    this.failureTtlMs = options.failureTtlMs ?? DEFAULT_FAILURE_TTL_MS;
  }

  invalidateCache(): void {
    this.staleCache = true;
    this.lastFailure = undefined;
  }

  clear(): void {
    this.generation += 1;
    this.cached = undefined;
    this.staleCache = false;
    this.lastFailure = undefined;
    this.inFlight = undefined;
  }

  private ttlFor(snapshot: AgyUsageSnapshot): number {
    if (this.fixedTtlMs !== undefined) return this.fixedTtlMs;
    return agyQuotaRefreshMs(snapshot.groups);
  }

  peekCache(): { snapshot: AgyUsageSnapshot; fresh: boolean } | undefined {
    if (!this.cached) return undefined;
    const fresh = !this.staleCache && this.now() - this.cached.fetchedAt < this.ttlFor(this.cached);
    return { snapshot: structuredClone(this.cached), fresh };
  }

  async read(options: { refresh?: boolean; maxAgeMs?: number } = {}): Promise<AgyUsageSnapshot> {
    const refresh = Boolean(options.refresh);

    if (!refresh) {
      if (this.cached && !this.staleCache) {
        const baseTtl = this.ttlFor(this.cached);
        const effectiveTtl = options.maxAgeMs !== undefined
          ? Math.min(baseTtl, Math.max(0, options.maxAgeMs))
          : baseTtl;
        if (this.now() - this.cached.fetchedAt < effectiveTtl) {
          return structuredClone(this.cached);
        }
      }
      if (this.lastFailure && this.now() < this.lastFailure.retryAt) {
        return structuredClone(this.lastFailure.snapshot);
      }
    }

    if (this.inFlight) {
      return structuredClone(await this.inFlight);
    }

    const requestGen = this.generation;
    const promise = this.execUsage()
      .then(({ stdout }) => {
        const snapshot = parseAgyUsagePayload(stdout, this.now());
        if (this.generation === requestGen) {
          if (snapshot.available) {
            this.cached = structuredClone(snapshot);
            this.staleCache = false;
            this.lastFailure = undefined;
          } else {
            this.lastFailure = {
              snapshot: structuredClone(snapshot),
              retryAt: this.now() + this.failureTtlMs,
            };
          }
        }
        return snapshot;
      })
      .catch((err) => {
        const snapshot: AgyUsageSnapshot = {
          available: false,
          fetchedAt: this.now(),
          groups: [],
          error: formatAgyUsageError(err),
        };
        if (this.generation === requestGen) {
          this.lastFailure = {
            snapshot: structuredClone(snapshot),
            retryAt: this.now() + this.failureTtlMs,
          };
        }
        return snapshot;
      })
      .finally(() => {
        if (this.inFlight === promise) {
          this.inFlight = undefined;
        }
      });

    this.inFlight = promise;
    return structuredClone(await promise);
  }
}
