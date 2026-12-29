import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  resolveRequestSpeed,
  type PerformanceRequestSample,
} from '@l2y/shared';

const AGY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TRANSCRIPT_BYTES = 24 * 1024 * 1024;
const DATABASE_CACHE_LIMIT = 256;

/**
 * Verified Antigravity model enum mapping ported from `agy-powertools/lib/database.mjs`.
 */
export const AGY_KNOWN_MODEL_ENUMS: ReadonlyMap<number, string> = new Map([
  [342, 'GPT-OSS 120B (Medium)'],
  [1016, 'Gemini 3.1 Pro (High)'],
  [1026, 'Claude Opus 4.6 (Thinking)'],
  [1035, 'Claude Sonnet 4.6 (Thinking)'],
  [1071, 'Gemini 3.6 Flash (High)'],
  [1132, 'Gemini 3.5 Flash (High)'],
  [1298, 'Gemini 3.7 Flash'],
  [1318, 'Gemini 3.8 Flash (High)'],
  [1319, 'Gemini 3.8 Flash (Medium)'],
  [1320, 'Gemini 3.8 Flash'],
  [1401, 'Claude Opus 5.5 (Medium)'],
  [1402, 'Claude Opus 5.5 (High)'],
  [1417, 'Gemini 4 Argon (High)'],
  [1418, 'Gemini 4 Argon (Medium)'],
  [1419, 'Gemini 4 Argon (Low)'],
  [1427, 'Gemini 4 Carbon (High)'],
  [1437, 'Gemini 4 Carbon (Medium)'],
  [1525, 'Gemini 4 Hydrogen (High)'],
  [1526, 'Gemini 4 Hydrogen (Medium)'],
  [1527, 'Gemini 4 Hydrogen (Low)'],
  [1528, 'Gemini 4 Hydrogen (XHigh)'],
  [1530, 'Gemini 4 Hydrogen (High)'],
  [1531, 'Gemini 4 Hydrogen (XHigh)'],
  [1532, 'Gemini 4 Neon (High)'],
  [1533, 'Gemini 4 Neon (Medium)'],
  [1535, 'Gemini 4 Neon (XHigh)'],
  [1537, 'Orchestrator (Neon)'],
  [1667, 'Orchestrator (Carbon)'],
  [1668, 'Orchestrator (Argon)'],
  [1669, 'Gemini 4 Hydrogen (Orchestrator)'],
]);

type ProtoValue = number | Buffer;
export type ProtoFieldMap = Map<number, ProtoValue[]>;

/** Decodes raw protobuf wire bytes into a field-number -> values map (unknown fields skipped). */
export function decodeProtobufFields(bytes?: Uint8Array | Buffer | null): ProtoFieldMap {
  const data = bytes ? Buffer.from(bytes) : Buffer.alloc(0);
  const result: ProtoFieldMap = new Map();
  let offset = 0;

  const varint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < data.length; shift += 7n) {
      const byte = data[offset++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
    }
    throw new Error('Invalid protobuf varint');
  };

  while (offset < data.length) {
    const key = Number(varint());
    const fieldNo = key >>> 3;
    const wireType = key & 7;
    if (!fieldNo) throw new Error('Invalid protobuf field');

    let value: ProtoValue;
    if (wireType === 0) {
      value = Number(BigInt.asIntN(64, varint()));
    } else if (wireType === 1 || wireType === 2 || wireType === 5) {
      const length = wireType === 2 ? Number(varint()) : wireType === 1 ? 8 : 4;
      if (length < 0 || offset + length > data.length) {
        throw new Error('Truncated protobuf field');
      }
      value = data.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
    }

    let list = result.get(fieldNo);
    if (!list) {
      list = [];
      result.set(fieldNo, list);
    }
    list.push(value);
  }

  return result;
}

function firstProtoNumber(map: ProtoFieldMap, fieldNo: number, fallback = 0): number {
  const val = map.get(fieldNo)?.[0];
  return typeof val === 'number' ? val : fallback;
}

function firstProtoBytes(map: ProtoFieldMap, fieldNo: number): Buffer | undefined {
  const val = map.get(fieldNo)?.[0];
  return Buffer.isBuffer(val) ? val : undefined;
}

function nestedProtoFields(map: ProtoFieldMap, fieldNo: number): ProtoFieldMap {
  return decodeProtobufFields(firstProtoBytes(map, fieldNo));
}

function protoString(map: ProtoFieldMap, fieldNo: number): string {
  const buf = firstProtoBytes(map, fieldNo);
  return buf ? buf.toString('utf8') : '';
}

function protoDurationMs(bytes?: Buffer): number | undefined {
  if (!bytes || bytes.length === 0) return undefined;
  const map = decodeProtobufFields(bytes);
  const seconds = firstProtoNumber(map, 1, 0);
  const nanos = firstProtoNumber(map, 2, 0);
  const ms = seconds * 1000 + nanos / 1e6;
  return Number.isFinite(ms) ? ms : undefined;
}

export interface DecodedAgyContextCategory {
  label: string;
  tokens: number;
  children?: Array<{ label: string; tokens: number }>;
}

export interface DecodedAgyContextMetadata {
  usedTokens: number;
  maxTokens: number;
  categories: DecodedAgyContextCategory[];
}

export interface AgyLatestContextSnapshot {
  modelName?: string;
  role?: string;
  stepMaxIndex: number;
  providerInputTokens?: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  estimatedUsedTokens?: number;
  maxTokens?: number;
  categories: DecodedAgyContextCategory[];
  compactedPending: boolean;
  postCompactSummaryTokens?: number;
}

export interface DecodedAgyGeneration {
  index: number;
  executionId: string;
  error: string;
  stepIndices: number[];
  modelName: string;
  responseModel: string;
  modelEnum?: number;
  executionModelEnum?: number;
  role: string;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  responseTokens: number;
  requestId: string;
  ttftMs?: number;
  streamingMs?: number;
  context?: DecodedAgyContextMetadata;
}

/** Decodes a `gen_metadata.data` protobuf record using field numbers from Antigravity 2.31+. */
export function decodeAgyGeneration(bytes: Buffer, index = 0): DecodedAgyGeneration {
  const gen = decodeProtobufFields(bytes);
  const chat = nestedProtoFields(gen, 1); // CortexStepGeneratorMetadata.chat_model
  const plannerConfig = nestedProtoFields(gen, 3); // CascadePlannerConfig
  const planExecute = nestedProtoFields(plannerConfig, 60); // PlanExecuteConfig
  const usage = nestedProtoFields(chat, 4); // ChatModelMetadata.usage
  const modelEnum = firstProtoNumber(chat, 3, 0) || undefined;
  const executionModelEnum = firstProtoNumber(planExecute, 1, 0) || undefined;

  const stepIndices: number[] = [];
  for (const rawVal of gen.get(2) ?? []) {
    if (typeof rawVal === 'number') {
      stepIndices.push(rawVal);
      continue;
    }
    let idx = 0;
    let shift = 0;
    for (const byte of rawVal) {
      idx |= (byte & 127) << shift;
      if (byte & 128) {
        shift += 7;
      } else {
        stepIndices.push(idx);
        idx = 0;
        shift = 0;
      }
    }
  }

  let requestId = '';
  for (const rawEntry of chat.get(20) ?? []) {
    if (!Buffer.isBuffer(rawEntry)) continue;
    const entry = decodeProtobufFields(rawEntry);
    if (protoString(entry, 1) === 'request_id') {
      requestId = protoString(entry, 2);
      break;
    }
  }

  const responseModel = protoString(chat, 19);
  const modelName =
    protoString(chat, 21)
    || responseModel
    || (modelEnum ? AGY_KNOWN_MODEL_ENUMS.get(modelEnum) ?? '' : '');

  const role = executionModelEnum
    ? (modelEnum === executionModelEnum ? 'execution' : 'planner')
    : '';

  let context: DecodedAgyContextMetadata | undefined;
  try {
    const start = nestedProtoFields(chat, 9);
    const ctx = nestedProtoFields(start, 10); // ChatStartMetadata.context_window_metadata
    const maxTokens = firstProtoNumber(ctx, 4, 0);
    if (maxTokens > 0) {
      const breakdown = nestedProtoFields(ctx, 3);
      const categories: DecodedAgyContextCategory[] = [];
      for (const rawGroup of breakdown.get(1) ?? []) {
        if (!Buffer.isBuffer(rawGroup)) continue;
        const group = decodeProtobufFields(rawGroup);
        const children: Array<{ label: string; tokens: number }> = [];
        for (const rawChild of group.get(5) ?? []) {
          if (!Buffer.isBuffer(rawChild)) continue;
          const child = decodeProtobufFields(rawChild);
          children.push({
            label: protoString(child, 1),
            tokens: firstProtoNumber(child, 3, 0),
          });
        }
        categories.push({
          label: protoString(group, 1),
          tokens: firstProtoNumber(group, 4, 0),
          ...(children.length > 0 ? { children } : {}),
        });
      }
      context = {
        usedTokens: firstProtoNumber(ctx, 1, 0),
        maxTokens,
        categories,
      };
    }
  } catch {
    // Ignore optional context_window_metadata decode errors on partial records.
  }

  return {
    index,
    executionId: protoString(gen, 4),
    error: protoString(gen, 5),
    stepIndices,
    modelName,
    responseModel,
    modelEnum,
    executionModelEnum,
    role,
    uncachedInputTokens: firstProtoNumber(usage, 2, 0),
    cacheReadTokens: firstProtoNumber(usage, 5, 0),
    outputTokens: firstProtoNumber(usage, 3, 0),
    thinkingTokens: firstProtoNumber(usage, 9, 0),
    responseTokens: firstProtoNumber(usage, 10, 0),
    requestId,
    ttftMs: protoDurationMs(firstProtoBytes(chat, 11)),
    streamingMs: protoDurationMs(firstProtoBytes(chat, 12)),
    ...(context ? { context } : {}),
  };
}

interface StepTiming {
  stepType?: number;
  createdMs?: number;
  viewableMs?: number;
  finishedMs?: number;
  completedMs?: number;
  startedMs?: number;
  toolCallId?: string;
}

interface CheckpointRequest {
  stepIndex: number;
  modelName: string;
  requestId: string;
  timestampMs?: number;
  durationMs?: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  isCompaction: boolean;
}

export interface AgyConversationTelemetry {
  sessionId: string;
  turnCount: number;
  stepCount: number;
  modelTimeMs: number;
  toolTimeMs: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  latestModel?: string;
  latestContext?: AgyLatestContextSnapshot;
  samples: PerformanceRequestSample[];
}

function estimateRoughCheckpointTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3000 && code <= 0x303f)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 1.15 + other / 3.8);
}

function decodeCheckpointSummaryTokens(stepPayload: Buffer | null): number {
  if (!stepPayload || stepPayload.length === 0) return 0;
  try {
    const payload = decodeProtobufFields(stepPayload);
    const cp = nestedProtoFields(payload, 30);
    if (!cp || cp.size === 0) return 0;
    let tokens = estimateRoughCheckpointTokens(protoString(cp, 5));
    for (const reqBuf of cp.get(30) ?? []) {
      if (!Buffer.isBuffer(reqBuf)) continue;
      tokens += estimateRoughCheckpointTokens(protoString(decodeProtobufFields(reqBuf), 1));
    }
    const artifactCount = (cp.get(14) ?? []).length;
    tokens += Math.min(artifactCount, 200) * 35;
    return tokens > 0 ? Math.max(500, tokens) : 0;
  } catch {
    return 0;
  }
}

function classifyCheckpoint(
  stepPayload: Buffer | null,
  status: number | null,
  hasStatus: boolean,
  hasPayload: boolean,
): boolean {
  if (!hasPayload) {
    return !hasStatus || status === 3 || status === 5;
  }
  if (stepPayload && stepPayload.length > 0) {
    try {
      const payload = decodeProtobufFields(stepPayload);
      const cp = nestedProtoFields(payload, 30);
      if (cp.size > 0) {
        return Boolean(protoString(cp, 5));
      }
      if (hasStatus && status === 5) return true;
      return false;
    } catch {
      return false;
    }
  }
  return Boolean(hasStatus && status === 5);
}

function positiveElapsed(start?: number, end?: number): number | undefined {
  if (start === undefined || end === undefined || !Number.isFinite(start) || !Number.isFinite(end)) {
    return undefined;
  }
  return end > start ? end - start : undefined;
}

function mergeIntervalsMs(intervals: Array<[number, number]>): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = sorted[0][0];
  let curEnd = sorted[0][1];
  for (let i = 1; i < sorted.length; i++) {
    const [nextStart, nextEnd] = sorted[i];
    if (nextStart > curEnd) {
      total += curEnd - curStart;
      curStart = nextStart;
      curEnd = nextEnd;
    } else if (nextEnd > curEnd) {
      curEnd = nextEnd;
    }
  }
  total += curEnd - curStart;
  return total;
}

function safeFileStamp(filePath: string): string {
  try {
    const stat = fs.statSync(filePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return '';
  }
}

function isInsideDir(parentDir: string, targetPath: string): boolean {
  const rel = path.relative(parentDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function readTranscriptTurnCount(agyHomeDir: string, sessionId: string): number {
  const brainRoot = path.join(agyHomeDir, 'antigravity-cli', 'brain');
  const transcriptPath = path.join(brainRoot, sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  try {
    const realBrain = fs.realpathSync(brainRoot);
    const realTranscript = fs.realpathSync(transcriptPath);
    if (!isInsideDir(realBrain, realTranscript)) return 0;
    const stat = fs.statSync(realTranscript);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_TRANSCRIPT_BYTES) return 0;
    const raw = fs.readFileSync(realTranscript, 'utf8');
    let turns = 0;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== 'object') continue;
      const rec = obj as { type?: unknown; content?: unknown };
      if (rec.type === 'USER_INPUT') {
        const content = typeof rec.content === 'string' ? rec.content : '';
        if (!/^Error: The stream was interrupted/i.test(content)) {
          turns += 1;
        }
      }
    }
    return turns;
  } catch {
    return 0;
  }
}

const telemetryCache = new Map<string, { stamp: string; value: AgyConversationTelemetry }>();

/**
 * Clears cached Antigravity SQLite telemetry entries (useful in unit tests).
 */
export function clearAgyTelemetryCache(): void {
  telemetryCache.clear();
}

/**
 * Reads ground-truth generation, step timing, tool interval union, and checkpoint usage
 * telemetry directly from Antigravity's local SQLite database at
 * `<agyHomeDir>/antigravity-cli/conversations/<sessionId>.db`.
 * Returns `null` when the session database does not exist or cannot be safely parsed.
 */
export function readAgyConversationTelemetry(
  agyHomeDir: string,
  sessionId: string,
): AgyConversationTelemetry | null {
  if (!sessionId || !AGY_UUID_RE.test(sessionId)) return null;

  const conversationsRoot = path.join(agyHomeDir, 'antigravity-cli', 'conversations');
  const candidateDbPath = path.join(conversationsRoot, `${sessionId}.db`);
  if (!fs.existsSync(candidateDbPath)) return null;

  let realDbPath: string;
  try {
    const realRoot = fs.realpathSync(conversationsRoot);
    realDbPath = fs.realpathSync(candidateDbPath);
    if (!isInsideDir(realRoot, realDbPath)) return null;
  } catch {
    return null;
  }

  const transcriptPath = path.join(
    agyHomeDir,
    'antigravity-cli',
    'brain',
    sessionId,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  const stamp = [
    safeFileStamp(realDbPath),
    safeFileStamp(`${realDbPath}-wal`),
    safeFileStamp(transcriptPath),
  ].join('|');

  if (stamp !== '||') {
    const cached = telemetryCache.get(realDbPath);
    if (cached && cached.stamp === stamp) {
      telemetryCache.delete(realDbPath);
      telemetryCache.set(realDbPath, cached);
      return cached.value;
    }
  }

  let db: Database.Database | undefined;
  try {
    db = new Database(realDbPath, { readonly: true, fileMustExist: true });
    db.pragma('query_only = ON');
    db.pragma('busy_timeout = 1000');

    const generations: DecodedAgyGeneration[] = [];
    const coveredSteps = new Set<number>();
    const coveredRequestIds = new Set<string>();

    const genRows = db
      .prepare('SELECT idx, data FROM gen_metadata ORDER BY idx')
      .all() as Array<{ idx: number; data: Buffer }>;

    for (const row of genRows) {
      try {
        const g = decodeAgyGeneration(row.data, row.idx);
        generations.push(g);
        for (const si of g.stepIndices) coveredSteps.add(si);
        if (g.requestId) coveredRequestIds.add(g.requestId);
      } catch {
        // Ignore malformed or incomplete generation record.
      }
    }

    const genModelsByStep: Array<{
      step: number;
      genIndex: number;
      modelEnum?: number;
      modelName: string;
    }> = [];
    for (const g of generations) {
      const resolved = g.modelName || (g.modelEnum ? AGY_KNOWN_MODEL_ENUMS.get(g.modelEnum) : undefined);
      if (!resolved) continue;
      const maxStep = g.stepIndices.length > 0 ? Math.max(...g.stepIndices) : -1;
      genModelsByStep.push({
        step: maxStep,
        genIndex: g.index,
        modelEnum: g.modelEnum,
        modelName: resolved,
      });
    }

    const resolvePrecedingModel = (stepIdx: number, modelEnum?: number): string => {
      let best: typeof genModelsByStep[number] | undefined;
      let matchingEnum: typeof genModelsByStep[number] | undefined;
      const later = (a: typeof genModelsByStep[number], b?: typeof genModelsByStep[number]) =>
        !b || a.step > b.step || (a.step === b.step && a.genIndex > b.genIndex);
      for (const item of genModelsByStep) {
        if (item.step < 0 || item.step >= stepIdx) continue;
        if (later(item, best)) best = item;
        if (modelEnum && item.modelEnum === modelEnum && later(item, matchingEnum)) matchingEnum = item;
      }
      return (
        matchingEnum?.modelName
        || (modelEnum ? AGY_KNOWN_MODEL_ENUMS.get(modelEnum) : undefined)
        || best?.modelName
        || ''
      );
    };

    const cols = (db.prepare('PRAGMA table_info(steps)').all() as Array<{ name: string }>).map(
      (col) => col.name,
    );
    const hasStepType = cols.includes('step_type');
    const hasStatus = cols.includes('status');
    const hasPayload = cols.includes('step_payload');

    const stepQuery = hasStepType
      ? `SELECT idx, step_type${hasStatus ? ', status' : ''}, metadata FROM steps ORDER BY idx`
      : 'SELECT idx, metadata FROM steps ORDER BY idx';

    const times = new Map<number, StepTiming>();
    const toolIntervals: Array<[number, number]> = [];
    const checkpointRows: Array<{
      idx: number;
      status: number | null;
      metaFields: ProtoFieldMap | null;
      createdMs?: number;
      finishedMs?: number;
      completedMs?: number;
      startedMs?: number;
    }> = [];

    const stepRows = db.prepare(stepQuery).all() as Array<{
      idx: number;
      step_type?: number;
      status?: number | null;
      metadata: Buffer | null;
    }>;

    for (const row of stepRows) {
      try {
        const f = decodeProtobufFields(row.metadata);
        const createdMs = protoDurationMs(firstProtoBytes(f, 1));
        const viewableMs = protoDurationMs(firstProtoBytes(f, 6));
        const finishedMs = protoDurationMs(firstProtoBytes(f, 7));
        const completedMs = protoDurationMs(firstProtoBytes(f, 8));
        const startedMs = protoDurationMs(firstProtoBytes(f, 32));
        const toolCallId = f.has(4) ? protoString(nestedProtoFields(f, 4), 1) : '';
        const timing: StepTiming = {
          stepType: row.step_type,
          createdMs,
          viewableMs,
          finishedMs,
          completedMs,
          startedMs,
          ...(toolCallId ? { toolCallId } : {}),
        };
        times.set(row.idx, timing);

        if (
          toolCallId
          && (!hasStepType || (row.step_type !== 15 && row.step_type !== 23))
          && startedMs !== undefined
          && completedMs !== undefined
          && completedMs >= startedMs
        ) {
          toolIntervals.push([startedMs, completedMs]);
        }

        if (hasStepType && row.step_type === 23) {
          checkpointRows.push({
            idx: row.idx,
            status: hasStatus ? (row.status ?? null) : null,
            metaFields: f,
            createdMs,
            finishedMs,
            completedMs,
            startedMs,
          });
        }
      } catch {
        times.set(row.idx, { stepType: row.step_type });
        if (hasStepType && row.step_type === 23) {
          checkpointRows.push({
            idx: row.idx,
            status: hasStatus ? (row.status ?? null) : null,
            metaFields: null,
          });
        }
      }
    }

    const checkpointRequests: CheckpointRequest[] = [];
    let latestCompactionCheckpoint: { stepIndex: number; summaryTokens: number } | undefined;
    const payloadStmt =
      hasPayload && checkpointRows.length > 0
        ? db.prepare('SELECT step_payload FROM steps WHERE idx = ?')
        : null;

    for (const row of checkpointRows) {
      let stepPayload: Buffer | null = null;
      if (payloadStmt) {
        try {
          const payloadRow = payloadStmt.get(row.idx) as { step_payload?: Buffer | null } | undefined;
          stepPayload = payloadRow?.step_payload ?? null;
        } catch {
          stepPayload = null;
        }
      }
      const isCompaction = classifyCheckpoint(stepPayload, row.status, hasStatus, hasPayload);
      if (
        isCompaction
        && (!hasStatus || row.status === 3)
        && (!latestCompactionCheckpoint || row.idx > latestCompactionCheckpoint.stepIndex)
      ) {
        latestCompactionCheckpoint = {
          stepIndex: row.idx,
          summaryTokens: decodeCheckpointSummaryTokens(stepPayload),
        };
      }
      const f = row.metaFields;
      if (f && !coveredSteps.has(row.idx)) {
        const usage9 = f.has(9) ? nestedProtoFields(f, 9) : undefined;
        const hasUsage9 = Boolean(
          usage9
          && usage9.size > 0
          && (firstProtoNumber(usage9, 2, 0) > 0
            || firstProtoNumber(usage9, 3, 0) > 0
            || firstProtoNumber(usage9, 5, 0) > 0),
        );
        const usage = hasUsage9 ? usage9! : nestedProtoFields(nestedProtoFields(f, 28), 2);
        if (usage.size > 0) {
          const modelEnum = firstProtoNumber(usage, 1, 0) || undefined;
          const inputTokens = firstProtoNumber(usage, 2, 0);
          const outputTokens = firstProtoNumber(usage, 3, 0);
          const cacheReadTokens = firstProtoNumber(usage, 5, 0);
          const thinkingTokens = firstProtoNumber(usage, 9, 0);
          const requestId =
            protoString(usage, 7) || protoString(usage, 11) || protoString(f, 35) || '';
          if (
            (inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0)
            && (!requestId || !coveredRequestIds.has(requestId))
          ) {
            const endMs = row.completedMs ?? row.finishedMs;
            const startAnchorMs = row.createdMs ?? row.startedMs;
            const durationMs =
              startAnchorMs !== undefined && endMs !== undefined && endMs >= startAnchorMs
                ? endMs - startAnchorMs
                : undefined;
            if (requestId) coveredRequestIds.add(requestId);
            checkpointRequests.push({
              stepIndex: row.idx,
              modelName: resolvePrecedingModel(row.idx, modelEnum),
              requestId,
              timestampMs: startAnchorMs ?? endMs,
              durationMs,
              inputTokens,
              cacheReadTokens,
              outputTokens,
              thinkingTokens,
              isCompaction,
            });
          }
        }
      }
    }

    const filteredGens = generations.filter(
      (g) => g.modelName || g.error || g.outputTokens > 0 || g.uncachedInputTokens > 0 || g.cacheReadTokens > 0,
    );
    const knownExecutionEnum = filteredGens.find((g) => g.executionModelEnum)?.executionModelEnum;
    const resolveGenRole = (g: DecodedAgyGeneration): string =>
      g.role
      || (knownExecutionEnum && g.modelEnum
        ? g.modelEnum === knownExecutionEnum
          ? 'execution'
          : 'planner'
        : '');

    const samples: PerformanceRequestSample[] = [];
    let modelTimeMs = 0;
    let sumUncached = 0;
    let sumCache = 0;
    let sumOutput = 0;
    let sumThinking = 0;

    for (const g of filteredGens) {
      const stepTimes = g.stepIndices
        .map((idx) => times.get(idx))
        .filter((t): t is StepTiming => t !== undefined);
      const createdCandidates = stepTimes
        .map((t) => t.createdMs)
        .filter((v): v is number => v !== undefined && Number.isFinite(v));
      const timestampMs = createdCandidates.length > 0 ? Math.min(...createdCandidates) : undefined;
      const role = resolveGenRole(g);

      const singleTiming =
        g.stepIndices.length === 1 && (g.ttftMs === undefined || g.streamingMs === undefined)
          ? stepTimes[0]
          : undefined;
      const start = singleTiming?.createdMs ?? singleTiming?.startedMs;
      const end = singleTiming?.finishedMs ?? singleTiming?.completedMs;
      const ttftMs = g.ttftMs ?? positiveElapsed(start, singleTiming?.viewableMs);
      const streamingMs = g.streamingMs ?? positiveElapsed(singleTiming?.viewableMs, end);
      const stepDurationMs = positiveElapsed(start, end);
      const resolved = resolveRequestSpeed({
        outputTokens: g.outputTokens,
        ttftMs,
        streamingMs,
        durationMs: stepDurationMs,
      });

      const genDurationMs =
        stepDurationMs
        ?? resolved.durationMs
        ?? (ttftMs !== undefined || streamingMs !== undefined
          ? (ttftMs ?? 0) + (streamingMs ?? 0)
          : undefined);
      if (genDurationMs !== undefined && genDurationMs > 0) {
        modelTimeMs += genDurationMs;
      }

      sumUncached += Math.max(0, g.uncachedInputTokens);
      sumCache += Math.max(0, g.cacheReadTokens);
      sumOutput += Math.max(0, g.outputTokens);
      sumThinking += Math.max(0, g.thinkingTokens);

      samples.push({
        timestampMs,
        turnKey: `${sessionId}:gen:${g.index}`,
        model: g.modelName || undefined,
        provider: 'google',
        role: role || undefined,
        isAuxiliary: false,
        uncachedInputTokens: Math.max(0, g.uncachedInputTokens),
        cacheReadTokens: Math.max(0, g.cacheReadTokens),
        cacheWriteTokens: 0,
        outputTokens: Math.max(0, g.outputTokens),
        thinkingTokens: Math.max(0, g.thinkingTokens),
        ttftMs,
        streamingMs,
        durationMs: genDurationMs,
        tpsDurationMs: resolved.tpsDurationMs,
        tps: resolved.tps,
        wholeTps: resolved.wholeTps,
        tpsMode: resolved.tpsMode,
      });
    }

    for (const cp of checkpointRequests) {
      if (cp.durationMs !== undefined && cp.durationMs > 0) {
        modelTimeMs += cp.durationMs;
      }
      sumUncached += Math.max(0, cp.inputTokens);
      sumCache += Math.max(0, cp.cacheReadTokens);
      sumOutput += Math.max(0, cp.outputTokens);
      sumThinking += Math.max(0, cp.thinkingTokens);

      samples.push({
        timestampMs: cp.timestampMs,
        turnKey: `${sessionId}:cp:${cp.stepIndex}`,
        model: cp.modelName || undefined,
        provider: 'google',
        role: cp.isCompaction ? 'compaction' : 'checkpoint',
        isAuxiliary: true,
        uncachedInputTokens: Math.max(0, cp.inputTokens),
        cacheReadTokens: Math.max(0, cp.cacheReadTokens),
        cacheWriteTokens: 0,
        outputTokens: Math.max(0, cp.outputTokens),
        thinkingTokens: Math.max(0, cp.thinkingTokens),
        durationMs: cp.durationMs,
      });
    }

    samples.sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0));

    const toolTimeMs = Math.round(mergeIntervalsMs(toolIntervals));
    const latestMainGen =
      filteredGens
        .filter(
          (g) =>
            g.modelName
            && resolveGenRole(g) !== 'execution'
            && !/\(orchestrator\)|worker/i.test(g.modelName),
        )
        .at(-1)
      ?? filteredGens.filter((g) => g.modelName && resolveGenRole(g) !== 'execution').at(-1)
      ?? filteredGens.filter((g) => g.modelName).at(-1);
    const latestContextGen = filteredGens
      .filter((g) => (g.uncachedInputTokens + g.cacheReadTokens > 0) || Boolean(g.context && g.context.usedTokens > 0))
      .at(-1);
    let latestContext: AgyLatestContextSnapshot | undefined;
    if (latestContextGen) {
      const stepMaxIndex =
        latestContextGen.stepIndices.length > 0 ? Math.max(...latestContextGen.stepIndices) : -1;
      const compactedPending = Boolean(
        latestCompactionCheckpoint
        && stepMaxIndex >= 0
        && latestCompactionCheckpoint.stepIndex > stepMaxIndex,
      );
      const providerIn =
        Math.max(0, latestContextGen.uncachedInputTokens)
        + Math.max(0, latestContextGen.cacheReadTokens);
      const estimatedUsedTokens =
        latestContextGen.context?.usedTokens && latestContextGen.context.usedTokens > 0
          ? latestContextGen.context.usedTokens
          : undefined;
      const maxTokens =
        latestContextGen.context?.maxTokens && latestContextGen.context.maxTokens > 0
          ? latestContextGen.context.maxTokens
          : undefined;
      const contextModelName = latestMainGen?.modelName || latestContextGen.modelName || undefined;
      const contextRole = resolveGenRole(latestContextGen);
      const postCompactSummaryTokens =
        compactedPending && latestCompactionCheckpoint && latestCompactionCheckpoint.summaryTokens > 0
          ? latestCompactionCheckpoint.summaryTokens
          : undefined;
      latestContext = {
        ...(contextModelName ? { modelName: contextModelName } : {}),
        ...(contextRole ? { role: contextRole } : {}),
        stepMaxIndex,
        ...(providerIn > 0 ? { providerInputTokens: providerIn } : {}),
        uncachedInputTokens: Math.max(0, latestContextGen.uncachedInputTokens),
        cacheReadTokens: Math.max(0, latestContextGen.cacheReadTokens),
        outputTokens: Math.max(0, latestContextGen.outputTokens),
        ...(estimatedUsedTokens !== undefined ? { estimatedUsedTokens } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
        categories: latestContextGen.context?.categories ?? [],
        compactedPending,
        ...(postCompactSummaryTokens !== undefined ? { postCompactSummaryTokens } : {}),
      };
    }
    const turnCount = readTranscriptTurnCount(agyHomeDir, sessionId);
    const inputTokens = sumUncached + sumCache;
    const result: AgyConversationTelemetry = {
      sessionId,
      turnCount,
      stepCount: times.size,
      modelTimeMs: Math.round(modelTimeMs),
      toolTimeMs,
      inputTokens,
      cachedInputTokens: sumCache,
      outputTokens: sumOutput,
      reasoningTokens: sumThinking,
      totalTokens: inputTokens + sumOutput,
      ...(latestMainGen?.modelName ? { latestModel: latestMainGen.modelName } : {}),
      ...(latestContext ? { latestContext } : {}),
      samples,
    };

    if (stamp !== '||') {
      telemetryCache.delete(realDbPath);
      if (telemetryCache.size >= DATABASE_CACHE_LIMIT) {
        const oldestKey = telemetryCache.keys().next().value;
        if (oldestKey) telemetryCache.delete(oldestKey);
      }
      telemetryCache.set(realDbPath, { stamp, value: result });
    }

    return result;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on readonly inspection handle.
    }
  }
}
