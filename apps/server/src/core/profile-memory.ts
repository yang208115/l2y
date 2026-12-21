import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ApplyProfileMemoryPatchInput,
  ApplyProfileMemoryPatchResult,
  CompileSyncPromptResult,
  ImportProfileMemoryInput,
  ProfileArchiveSource,
  ProfileAtom,
  ProfileAtomCategory,
  ProfileBundleValidation,
  ProfileCapsule,
  ProfileFileState,
  ProfileMemoryPatch,
  ProfileMemoryProposal,
  ProfileMemoryStatus,
  ProfilePathSource,
  ProfileValidationIssue,
  UpdateProfileMemoryConfigInput,
} from '@l2y/shared';
import Database from 'better-sqlite3';
import type { SettingsRepo } from '../db/repos.js';

export const PROFILE_L0_MIN_CHARS = 1500;
export const PROFILE_L0_MAX_CHARS = 2200;
export const PROFILE_CAPSULES_MIN = 15;
export const PROFILE_CAPSULES_MAX = 22;
export const PROFILE_CAPSULE_CONTENT_MIN_CHARS = 250;
export const PROFILE_CAPSULE_CONTENT_MAX_CHARS = 500;

export const SETTING_KEY_PROFILE_MEMORY_DIR = 'profileMemoryDir';
export const SETTING_KEY_PROFILE_ARCHIVE_DB_PATH = 'profileArchiveDbPath';

export const PROFILE_EXCLUSION_MARKER_RE =
  /(?:排除|不触发|除外|避免)\s*[：:]|\bexclude\s*:/i;

const ATOM_CATEGORIES: readonly ProfileAtomCategory[] = [
  'fact',
  'preference',
  'project',
  'style',
];

const CORE_PROFILE_FILE = 'core_profile.md';
const CAPSULES_FILE = 'capsules.json';
const ATOMS_FILE = 'atoms_reduced.json';
const RUBRIC_FILE = 'preference_rubric.md';
const ARCHIVE_DB_FILE = 'archive.db';
const INBOX_FILE = 'inbox.jsonl';
const INBOX_ARCHIVED_FILE = 'inbox_archived.jsonl';
const LOCAL_PRIVACY_TERMS_FILE = '.local_privacy_terms.txt';
const LOCAL_ALIAS_MAP_FILE = '.c2c_alias_map.local.json';

const IMPORTABLE_FILES = new Set<string>([
  CORE_PROFILE_FILE,
  CAPSULES_FILE,
  ATOMS_FILE,
  RUBRIC_FILE,
  ARCHIVE_DB_FILE,
  INBOX_FILE,
  INBOX_ARCHIVED_FILE,
  LOCAL_PRIVACY_TERMS_FILE,
  LOCAL_ALIAS_MAP_FILE,
]);

export type PrivacyCategory =
  | 'private_key'
  | 'secret'
  | 'email'
  | 'phone'
  | 'ipv4'
  | 'private_contact'
  | 'account_id'
  | 'age_kinship'
  | 'local_term';

export interface PrivacyViolation {
  category: PrivacyCategory;
  label: string;
  count: number;
}

export interface PrivacyScanResult {
  clean: boolean;
  redacted: string;
  violations: PrivacyViolation[];
}

export interface ResolvedProfileMemoryPaths {
  dir: string;
  dirSource: ProfilePathSource;
  dirExists: boolean;
  defaultDir: string;
  archiveDbPath: string;
  archiveDbSource: ProfileArchiveSource;
  archiveAvailable: boolean;
}

export interface ProfileArchiveSearchParams {
  query: string;
  source?: string;
  sinceMonth?: string;
  limit?: number;
}

export interface ProfileArchiveHit {
  id: string;
  source: string;
  month: string;
  title: string;
  excerpt: string;
  rank?: number;
}

export interface ProfileArchiveSearchResult {
  query: string;
  usedFallbackPhrase: boolean;
  hits: ProfileArchiveHit[];
}

export interface AppendProposalInput {
  category: ProfileAtomCategory;
  topic: string;
  statement: string;
  target_capsule_id?: string;
  source?: string;
}

export interface AppendProposalResult {
  accepted: boolean;
  proposal?: ProfileMemoryProposal;
  reason?: string;
  violations?: PrivacyViolation[];
}

interface FileCacheEntry<T> {
  filePath: string;
  mtimeMs: number;
  size: number;
  ino: number;
  value: T;
}

type AtomsFileFormat = 'root' | 'atoms' | 'categories';

interface ParsedAtomsData {
  buckets: Record<ProfileAtomCategory, ProfileAtom[]>;
  format: AtomsFileFormat;
  rootMeta?: Record<string, unknown>;
  parseError?: string;
}

interface ParsedCapsulesData {
  capsules: ProfileCapsule[];
  parseError?: string;
}

interface ParsedInboxData {
  entries: ProfileMemoryProposal[];
  parseError?: string;
}

interface NormalizedPatch {
  atomsUpsert: NonNullable<ProfileMemoryPatch['atoms_upsert']>;
  atomsDelete: string[];
  capsulesUpsert: NonNullable<ProfileMemoryPatch['capsules_upsert']>;
  capsulesDelete: string[];
  coreProfileMarkdown?: string;
  consumedProposalIds?: string[];
}

export function countChars(text: string): number {
  return Array.from(text.trim()).length;
}

export function formatUtcPlus8Timestamp(date = new Date()): {
  iso: string;
  month: string;
  compact: string;
} {
  const shifted = new Date(date.getTime() + 8 * 3600 * 1000);
  const yyyy = String(shifted.getUTCFullYear()).padStart(4, '0');
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const min = String(shifted.getUTCMinutes()).padStart(2, '0');
  const ss = String(shifted.getUTCSeconds()).padStart(2, '0');
  const ms = String(shifted.getUTCMilliseconds()).padStart(3, '0');
  return {
    iso: `${yyyy}-${mm}-${dd}T${hh}:${min}:${ss}+08:00`,
    month: `${yyyy}-${mm}`,
    compact: `${yyyy}${mm}${dd}-${hh}${min}${ss}-${ms}`,
  };
}

export function expandUserPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function isInsideDir(baseRealPath: string, candidateRealPath: string): boolean {
  const rel = path.relative(baseRealPath, candidateRealPath);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function temporaryFilePath(filePath: string): string {
  return `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
}

export function writeFileAtomic(filePath: string, content: string | Buffer): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = temporaryFilePath(filePath);
  try {
    fs.writeFileSync(tmpPath, content, typeof content === 'string' ? 'utf8' : undefined);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface RedactionRule {
  category: PrivacyCategory;
  label: string;
  token: string;
  patterns: readonly RegExp[];
}

const REDACTION_RULES: readonly RedactionRule[] = [
  {
    category: 'private_key',
    label: '私钥文本 (PEM Private Key)',
    token: '[REDACTED_PRIVATE_KEY]',
    patterns: [
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
    ],
  },
  {
    category: 'secret',
    label: 'API Key / Token / 密钥凭据',
    token: '[REDACTED_SECRET]',
    patterns: [
      /\bsk-(?:proj-|ant-|live-|test-|or-v1-)?[A-Za-z0-9_-]{16,}\b/g,
      /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g,
      /\bAIza[0-9A-Za-z_-]{35}\b/g,
      /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
      /\b(?:xox[baprs]-[0-9A-Za-z-]{10,}|hf_[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,})\b/g,
      /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/g,
      /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd|private[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}["']?/gi,
    ],
  },
  {
    category: 'email',
    label: '电子邮箱地址',
    token: '[REDACTED_EMAIL]',
    patterns: [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  },
  {
    category: 'phone',
    label: '电话/手机号码',
    token: '[REDACTED_PHONE]',
    patterns: [
      /(?<!\d)(?:\+?86[- ]?)?1[3-9]\d(?:[- ]?\d{4}){2}(?!\d)/g,
      /(?<!\d)\+\d{1,3}[- ]\d{2,4}[- ]\d{3,4}[- ]\d{3,4}(?!\d)/g,
    ],
  },
  {
    category: 'ipv4',
    label: 'IPv4 地址',
    token: '[REDACTED_IP]',
    patterns: [
      /(?<![vV\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/g,
    ],
  },
  {
    category: 'private_contact',
    label: '私聊好友标识',
    token: '[REDACTED_CONTACT]',
    patterns: [/私聊好友_\d+/g],
  },
  {
    category: 'account_id',
    label: '7~11位疑似个人账号',
    token: '[REDACTED_ACCOUNT]',
    patterns: [/(?<![\dA-Za-z_.-])[1-9]\d{6,10}(?![\dA-Za-z_.-])/g],
  },
  {
    category: 'age_kinship',
    label: '个人年龄/出生年份/亲属关系隐私词',
    token: '[REDACTED_PERSONAL]',
    patterns: [
      /(?:今年|现年|目前|已经|刚满|满|才|只有|快)?\d{1,2}\s*岁/g,
      /(?:19[5-9]\d|20[0-2]\d)\s*年\s*(?:生|出生)/g,
      /(?:出生(?:于|在)?|生日(?:是|为)?)\s*(?:19[5-9]\d|20[0-2]\d)[年./-]\d{1,2}(?:[月./-]\d{1,2}日?)?/g,
      /\b(?:age|aged)\s*[:：]?\s*\d{1,2}\b/gi,
      /(?:爸爸|妈妈|父亲|母亲|爸妈|父母|老爸|老妈|爷爷|奶奶|外公|外婆|姥姥|姥爷|妻子|老婆|丈夫|老公|女朋友|男朋友|未婚妻|未婚夫|岳父|岳母|丈母娘|公公|婆婆|亲姐|亲哥|亲弟|亲妹|表哥|表姐|表弟|表妹|堂哥|堂姐|堂弟|堂妹)/g,
    ],
  },
];

function buildLocalTermsRegex(localTerms: readonly string[]): RegExp | null {
  const cleaned = Array.from(
    new Set(
      localTerms
        .map((term) => term.trim())
        .filter((term) => term.length >= 2 && !/^私聊好友_\d+$/.test(term)),
    ),
  ).sort((a, b) => b.length - a.length);

  if (cleaned.length === 0) return null;
  const alts = cleaned.map((term) => {
    const escaped = escapeRegExp(term);
    return /^[A-Za-z0-9_]+$/.test(term) ? `\\b${escaped}\\b` : escaped;
  });
  return new RegExp(alts.join('|'), 'gi');
}

export function scanPrivacyAndSecrets(
  text: string,
  localTerms: readonly string[] = [],
): PrivacyScanResult {
  if (!text) {
    return { clean: true, redacted: text, violations: [] };
  }

  let current = text;
  const violations: PrivacyViolation[] = [];

  for (const rule of REDACTION_RULES) {
    let matches = 0;
    for (const pattern of rule.patterns) {
      const re = new RegExp(pattern.source, pattern.flags);
      current = current.replace(re, () => {
        matches++;
        return rule.token;
      });
    }
    if (matches > 0) {
      violations.push({
        category: rule.category,
        label: rule.label,
        count: matches,
      });
    }
  }

  const localRe = buildLocalTermsRegex(localTerms);
  if (localRe) {
    let localMatches = 0;
    current = current.replace(localRe, () => {
      localMatches++;
      return '[REDACTED_LOCAL_TERM]';
    });
    if (localMatches > 0) {
      violations.push({
        category: 'local_term',
        label: '本地敏感词表命中词条',
        count: localMatches,
      });
    }
  }

  return {
    clean: violations.length === 0,
    redacted: current,
    violations,
  };
}

export function redactPrivacyAndSecrets(
  text: string,
  localTerms: readonly string[] = [],
): string {
  return scanPrivacyAndSecrets(text, localTerms).redacted;
}

export function buildUnifiedDiff(
  fileName: string,
  beforeText: string,
  afterText: string,
  contextLines = 3,
): string {
  const normBefore = beforeText.replace(/\r\n/g, '\n');
  const normAfter = afterText.replace(/\r\n/g, '\n');
  if (normBefore === normAfter) return '';

  const a = normBefore === '' ? [] : normBefore.split('\n');
  const b = normAfter === '' ? [] : normAfter.split('\n');
  const n = a.length;
  const m = b.length;

  // Guard LCS DP memory on very large text inputs by falling back to a single hunk.
  type DiffOp = { type: 'eq' | 'del' | 'add'; line: string };
  const ops: DiffOp[] = [];

  if (n * m > 250_000) {
    let prefix = 0;
    while (prefix < n && prefix < m && a[prefix] === b[prefix]) {
      ops.push({ type: 'eq', line: a[prefix] });
      prefix++;
    }
    let suffix = 0;
    while (
      suffix < n - prefix
      && suffix < m - prefix
      && a[n - 1 - suffix] === b[m - 1 - suffix]
    ) {
      suffix++;
    }
    for (let i = prefix; i < n - suffix; i++) {
      ops.push({ type: 'del', line: a[i] });
    }
    for (let j = prefix; j < m - suffix; j++) {
      ops.push({ type: 'add', line: b[j] });
    }
    for (let k = n - suffix; k < n; k++) {
      ops.push({ type: 'eq', line: a[k] });
    }
  } else {
    const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        ops.push({ type: 'eq', line: a[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'del', line: a[i] });
        i++;
      } else {
        ops.push({ type: 'add', line: b[j] });
        j++;
      }
    }
    while (i < n) ops.push({ type: 'del', line: a[i++] });
    while (j < m) ops.push({ type: 'add', line: b[j++] });
  }

  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type !== 'eq') changedIndices.push(idx);
  }
  if (changedIndices.length === 0) return '';

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const last = hunks.at(-1);
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const beforeLinePrefix = new Int32Array(ops.length + 1);
  const afterLinePrefix = new Int32Array(ops.length + 1);
  for (let idx = 0; idx < ops.length; idx++) {
    beforeLinePrefix[idx + 1] = beforeLinePrefix[idx] + (ops[idx].type !== 'add' ? 1 : 0);
    afterLinePrefix[idx + 1] = afterLinePrefix[idx] + (ops[idx].type !== 'del' ? 1 : 0);
  }

  const lines: string[] = [`--- a/${fileName}`, `+++ b/${fileName}`];
  for (const hunk of hunks) {
    const oldCount = beforeLinePrefix[hunk.end + 1] - beforeLinePrefix[hunk.start];
    const newCount = afterLinePrefix[hunk.end + 1] - afterLinePrefix[hunk.start];
    const oldStart = oldCount === 0 ? beforeLinePrefix[hunk.start] : beforeLinePrefix[hunk.start] + 1;
    const newStart = newCount === 0 ? afterLinePrefix[hunk.start] : afterLinePrefix[hunk.start] + 1;
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let idx = hunk.start; idx <= hunk.end; idx++) {
      const op = ops[idx];
      const prefix = op.type === 'eq' ? ' ' : op.type === 'del' ? '-' : '+';
      lines.push(`${prefix}${op.line}`);
    }
  }

  return lines.join('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function emptyAtomBuckets(): Record<ProfileAtomCategory, ProfileAtom[]> {
  return { fact: [], preference: [], project: [], style: [] };
}

function cloneAtomItem(item: ProfileAtom): ProfileAtom {
  return {
    ...item,
    ...(item.key_entities ? { key_entities: [...item.key_entities] } : {}),
  };
}

function cloneAtomBuckets(
  source: Record<ProfileAtomCategory, ProfileAtom[]>,
): Record<ProfileAtomCategory, ProfileAtom[]> {
  return {
    fact: source.fact.map(cloneAtomItem),
    preference: source.preference.map(cloneAtomItem),
    project: source.project.map(cloneAtomItem),
    style: source.style.map(cloneAtomItem),
  };
}

function normalizeAtomItem(
  raw: unknown,
  fallbackCategory?: ProfileAtomCategory,
): ProfileAtom | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const currentState = typeof raw.current_state === 'string' ? raw.current_state.trim() : '';
  const statementField = typeof raw.statement === 'string'
    ? raw.statement.trim()
    : typeof raw.content === 'string'
      ? raw.content.trim()
      : '';
  const statement = currentState || statementField;
  if (!id || !statement) return null;

  const rawCategory = typeof raw.category === 'string' ? raw.category.trim() : '';
  const category = ATOM_CATEGORIES.includes(rawCategory as ProfileAtomCategory)
    ? (rawCategory as ProfileAtomCategory)
    : fallbackCategory;

  const rawMonth = typeof raw.latest_month === 'string' && raw.latest_month.trim()
    ? raw.latest_month.trim()
    : typeof raw.month === 'string' && raw.month.trim()
      ? raw.month.trim()
      : undefined;

  const keyEntities = Array.isArray(raw.key_entities)
    ? raw.key_entities
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : undefined;

  return {
    id,
    ...(category ? { category } : {}),
    ...(typeof raw.topic === 'string' && raw.topic.trim() ? { topic: raw.topic.trim() } : {}),
    statement,
    ...(currentState ? { current_state: currentState } : {}),
    ...(typeof raw.evolution === 'string' && raw.evolution.trim()
      ? { evolution: raw.evolution.trim() }
      : {}),
    ...(keyEntities && keyEntities.length > 0 ? { key_entities: keyEntities } : {}),
    ...(typeof raw.confidence === 'string' && raw.confidence.trim()
      ? { confidence: raw.confidence.trim() }
      : {}),
    ...(typeof raw.latest_month === 'string' && raw.latest_month.trim()
      ? { latest_month: raw.latest_month.trim() }
      : {}),
    ...(rawMonth ? { month: rawMonth } : {}),
    ...(typeof raw.updated_at === 'string' && raw.updated_at.trim()
      ? { updated_at: raw.updated_at.trim() }
      : {}),
    ...(typeof raw.source === 'string' && raw.source.trim() ? { source: raw.source.trim() } : {}),
  };
}

function parseAtomsJson(rawText: string): ParsedAtomsData {
  try {
    const parsed: unknown = JSON.parse(rawText);
    const buckets = emptyAtomBuckets();
    let format: AtomsFileFormat = 'root';
    let rootMeta: Record<string, unknown> | undefined;

    let sourceObj: Record<string, unknown> | undefined;
    if (isRecord(parsed)) {
      if (isRecord(parsed.categories)) {
        format = 'categories';
        sourceObj = parsed.categories;
        const meta: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(parsed)) {
          if (key !== 'categories') meta[key] = val;
        }
        rootMeta = meta;
      } else if (isRecord(parsed.atoms)) {
        format = 'atoms';
        sourceObj = parsed.atoms;
        const meta: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(parsed)) {
          if (key !== 'atoms') meta[key] = val;
        }
        rootMeta = meta;
      } else {
        sourceObj = parsed;
      }
    }

    if (sourceObj) {
      for (const category of ATOM_CATEGORIES) {
        const list = sourceObj[category];
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          const normalized = normalizeAtomItem(item, category);
          if (normalized) buckets[category].push(normalized);
        }
      }
      return { buckets, format, ...(rootMeta ? { rootMeta } : {}) };
    }

    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const normalized = normalizeAtomItem(item, 'fact');
        if (normalized) {
          const cat = normalized.category ?? 'fact';
          buckets[cat].push(normalized);
        }
      }
      return { buckets, format: 'root' };
    }

    return {
      buckets,
      format: 'root',
      parseError: 'atoms_reduced.json 根节点必须为对象或数组',
    };
  } catch (err) {
    return {
      buckets: emptyAtomBuckets(),
      format: 'root',
      parseError: err instanceof Error ? err.message : 'atoms_reduced.json JSON 解析失败',
    };
  }
}

function serializeAtomForCategoriesFormat(atom: ProfileAtom): Record<string, unknown> {
  const latestMonth = atom.latest_month ?? atom.month;
  const currentState = atom.current_state ?? atom.statement;
  return {
    ...(atom.confidence ? { confidence: atom.confidence } : {}),
    current_state: currentState,
    ...(atom.evolution ? { evolution: atom.evolution } : {}),
    id: atom.id,
    ...(atom.key_entities ? { key_entities: atom.key_entities } : {}),
    ...(latestMonth ? { latest_month: latestMonth } : {}),
    ...(atom.topic ? { topic: atom.topic } : {}),
    ...(atom.updated_at ? { updated_at: atom.updated_at } : {}),
    ...(atom.source ? { source: atom.source } : {}),
  };
}

function serializeAtomsBuckets(
  buckets: Record<ProfileAtomCategory, ProfileAtom[]>,
  format: AtomsFileFormat,
  rootMeta?: Record<string, unknown>,
): string {
  if (format === 'categories') {
    const reducedCounts = {
      fact: buckets.fact.length,
      preference: buckets.preference.length,
      project: buckets.project.length,
      style: buckets.style.length,
    };
    const reducedTotal =
      reducedCounts.fact + reducedCounts.preference + reducedCounts.project + reducedCounts.style;
    const categories = {
      fact: buckets.fact.map(serializeAtomForCategoriesFormat),
      preference: buckets.preference.map(serializeAtomForCategoriesFormat),
      project: buckets.project.map(serializeAtomForCategoriesFormat),
      style: buckets.style.map(serializeAtomForCategoriesFormat),
    };
    const payload: Record<string, unknown> = {
      ...(rootMeta ?? {}),
      reduced_counts: reducedCounts,
      reduced_total: reducedTotal,
      categories,
    };
    return `${JSON.stringify(payload, null, 2)}\n`;
  }

  if (format === 'atoms') {
    const payload: Record<string, unknown> = {
      ...(rootMeta ?? {}),
      atoms: buckets,
    };
    return `${JSON.stringify(payload, null, 2)}\n`;
  }

  return `${JSON.stringify(buckets, null, 2)}\n`;
}

function parseCapsulesJson(rawText: string): ParsedCapsulesData {
  try {
    const parsed: unknown = JSON.parse(rawText);
    const items: unknown[] | undefined = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.capsules)
        ? parsed.capsules
        : undefined;
    if (!items) {
      return { capsules: [], parseError: 'capsules.json 必须为数组或包含 capsules 数组' };
    }

    const capsules: ProfileCapsule[] = [];
    for (const item of items) {
      if (!isRecord(item)) continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      const category = typeof item.category === 'string' ? item.category.trim() : 'general';
      const trigger = typeof item.trigger === 'string' ? item.trigger.trim() : '';
      const content = typeof item.content === 'string' ? item.content.trim() : '';
      const updatedAt = typeof item.updated_at === 'string' ? item.updated_at.trim() : '';
      if (!id && !content && !trigger) continue;
      capsules.push({
        id: id || `capsule-${capsules.length + 1}`,
        category: category || 'general',
        trigger,
        content,
        updated_at: updatedAt,
      });
    }
    return { capsules };
  } catch (err) {
    return {
      capsules: [],
      parseError: err instanceof Error ? err.message : 'capsules.json JSON 解析失败',
    };
  }
}

function parseInboxJsonl(rawText: string): ParsedInboxData {
  const entries: ProfileMemoryProposal[] = [];
  const lines = rawText.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx].trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) {
        return { entries, parseError: `inbox.jsonl 第 ${idx + 1} 行不是合法 JSON 对象` };
      }
      const proposalId = typeof parsed.proposal_id === 'string' ? parsed.proposal_id.trim() : '';
      const createdAt = typeof parsed.created_at === 'string' ? parsed.created_at.trim() : '';
      const month = typeof parsed.month === 'string' ? parsed.month.trim() : '';
      const rawCat = typeof parsed.category === 'string' ? parsed.category.trim() : 'fact';
      const category: ProfileAtomCategory = ATOM_CATEGORIES.includes(rawCat as ProfileAtomCategory)
        ? (rawCat as ProfileAtomCategory)
        : 'fact';
      const topic = typeof parsed.topic === 'string' ? parsed.topic.trim() : '';
      const statement = typeof parsed.statement === 'string' ? parsed.statement.trim() : '';
      if (!proposalId || !statement) continue;
      entries.push({
        proposal_id: proposalId,
        created_at: createdAt || formatUtcPlus8Timestamp().iso,
        month: /^\d{4}-\d{2}$/.test(month) ? month : formatUtcPlus8Timestamp().month,
        category,
        topic: topic || 'general',
        statement,
        ...(typeof parsed.target_capsule_id === 'string' && parsed.target_capsule_id.trim()
          ? { target_capsule_id: parsed.target_capsule_id.trim() }
          : {}),
        ...(typeof parsed.source === 'string' && parsed.source.trim()
          ? { source: parsed.source.trim() }
          : {}),
        ...(typeof parsed.archived_at === 'string' && parsed.archived_at.trim()
          ? { archived_at: parsed.archived_at.trim() }
          : {}),
      });
    } catch (err) {
      return {
        entries,
        parseError: `inbox.jsonl 第 ${idx + 1} 行解析失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { entries };
}

function collectStringsFromJson(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length >= 2) out.add(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringsFromJson(item, out);
    return;
  }
  if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      const key = k.trim();
      if (key.length >= 2) out.add(key);
      collectStringsFromJson(v, out);
    }
  }
}

function normalizePatchInput(input: ApplyProfileMemoryPatchInput): NormalizedPatch {
  const nested = input.patch;
  return {
    atomsUpsert: nested?.atoms_upsert ?? input.atoms_upsert ?? [],
    atomsDelete: nested?.atoms_delete ?? input.atoms_delete ?? [],
    capsulesUpsert: nested?.capsules_upsert ?? input.capsules_upsert ?? [],
    capsulesDelete: nested?.capsules_delete ?? input.capsules_delete ?? [],
    coreProfileMarkdown: nested?.core_profile_markdown ?? input.core_profile_markdown,
    consumedProposalIds: nested?.consumed_proposal_ids ?? input.consumed_proposal_ids,
  };
}

function escapeFtsPhraseTokens(rawQuery: string): string {
  const tokens = rawQuery
    .trim()
    .split(/[\s"()*:,;!?{}[\]]+/)
    .map((tok) => tok.replace(/^[-+^~]+/, '').trim())
    .filter((tok) => tok.length > 0 && !/^(?:AND|OR|NOT|NEAR)$/i.test(tok));
  if (tokens.length === 0) return '';
  return tokens.map((tok) => `"${tok.replace(/"/g, '""')}"`).join(' ');
}

function isFtsSyntaxError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /fts5|syntax error|malformed MATCH|no such column|unterminated string/i.test(msg);
}

function clipExcerpt(text: string, maxChars = 480): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars)}…`;
}

export interface ProfileMemoryServiceOptions {
  dataDir: string;
  settings?: SettingsRepo;
  env?: Record<string, string | undefined>;
}

export class ProfileMemoryService {
  private readonly textCache = new Map<string, FileCacheEntry<string>>();
  private readonly capsulesCache = new Map<string, FileCacheEntry<ParsedCapsulesData>>();
  private readonly atomsCache = new Map<string, FileCacheEntry<ParsedAtomsData>>();
  private readonly inboxCache = new Map<string, FileCacheEntry<ParsedInboxData>>();
  private readonly termsCache = new Map<string, FileCacheEntry<string[]>>();

  constructor(private readonly options: ProfileMemoryServiceOptions) {}

  private getEnv(key: string): string | undefined {
    const source = this.options.env ?? process.env;
    return source[key];
  }

  getDefaultDir(): string {
    return path.join(this.options.dataDir, 'profile-memory');
  }

  resolvePaths(): ResolvedProfileMemoryPaths {
    const defaultDir = this.getDefaultDir();
    const settingDir = this.options.settings?.get(SETTING_KEY_PROFILE_MEMORY_DIR)?.trim();
    const envDir = this.getEnv('L2Y_PROFILE_MEMORY_DIR')?.trim();

    let dir = defaultDir;
    let dirSource: ProfilePathSource = 'default';
    if (settingDir) {
      dir = expandUserPath(settingDir);
      dirSource = 'settings';
    } else if (envDir) {
      dir = expandUserPath(envDir);
      dirSource = 'env';
    }

    let dirExists = false;
    try {
      dirExists = fs.statSync(dir).isDirectory();
    } catch {
      dirExists = false;
    }

    const settingDb = this.options.settings?.get(SETTING_KEY_PROFILE_ARCHIVE_DB_PATH)?.trim();
    const envDb = this.getEnv('L2Y_ARCHIVE_DB_PATH')?.trim();
    let archiveDbPath = path.join(dir, ARCHIVE_DB_FILE);
    let archiveDbSource: ProfileArchiveSource = 'bundle';
    if (settingDb) {
      archiveDbPath = expandUserPath(settingDb);
      archiveDbSource = 'settings';
    } else if (envDb) {
      archiveDbPath = expandUserPath(envDb);
      archiveDbSource = 'env';
    }

    let archiveAvailable = false;
    try {
      archiveAvailable = fs.statSync(archiveDbPath).isFile();
    } catch {
      archiveAvailable = false;
    }

    return {
      dir,
      dirSource,
      dirExists,
      defaultDir,
      archiveDbPath,
      archiveDbSource,
      archiveAvailable,
    };
  }

  isEnabled(): boolean {
    return this.resolvePaths().dirExists;
  }

  isArchiveAvailable(): boolean {
    return this.resolvePaths().archiveAvailable;
  }

  private readCached<T>(
    cache: Map<string, FileCacheEntry<T>>,
    filePath: string,
    parser: (rawText: string) => T,
  ): T | undefined {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      cache.delete(filePath);
      return undefined;
    }
    if (!stat.isFile()) {
      cache.delete(filePath);
      return undefined;
    }
    const existing = cache.get(filePath);
    if (
      existing
      && existing.filePath === filePath
      && existing.mtimeMs === stat.mtimeMs
      && existing.size === stat.size
      && existing.ino === stat.ino
    ) {
      return existing.value;
    }
    const rawText = fs.readFileSync(filePath, 'utf8');
    const parsed = parser(rawText);
    cache.set(filePath, {
      filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
      value: parsed,
    });
    return parsed;
  }

  invalidateCacheForDir(dir: string): void {
    const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
    for (const map of [
      this.textCache,
      this.capsulesCache,
      this.atomsCache,
      this.inboxCache,
      this.termsCache,
    ]) {
      for (const key of map.keys()) {
        if (key.startsWith(prefix)) {
          map.delete(key);
        }
      }
    }
  }

  getCoreProfile(): string {
    const { dir, dirExists } = this.resolvePaths();
    if (!dirExists) return '';
    const filePath = path.join(dir, CORE_PROFILE_FILE);
    return this.readCached(this.textCache, filePath, (raw) => raw.trim()) ?? '';
  }

  getCapsules(): ProfileCapsule[] {
    const { dir, dirExists } = this.resolvePaths();
    if (!dirExists) return [];
    const filePath = path.join(dir, CAPSULES_FILE);
    const parsed = this.readCached(this.capsulesCache, filePath, parseCapsulesJson);
    return parsed?.capsules ?? [];
  }

  getAtoms(): ParsedAtomsData {
    const { dir, dirExists } = this.resolvePaths();
    if (!dirExists) return { buckets: emptyAtomBuckets(), format: 'root' };
    const filePath = path.join(dir, ATOMS_FILE);
    return (
      this.readCached(this.atomsCache, filePath, parseAtomsJson) ?? {
        buckets: emptyAtomBuckets(),
        format: 'root',
      }
    );
  }

  getInbox(): ProfileMemoryProposal[] {
    const { dir, dirExists } = this.resolvePaths();
    if (!dirExists) return [];
    const filePath = path.join(dir, INBOX_FILE);
    return this.readCached(this.inboxCache, filePath, parseInboxJsonl)?.entries ?? [];
  }

  getLocalPrivacyTerms(): string[] {
    const { dir, dirExists } = this.resolvePaths();
    if (!dirExists) return [];

    const terms = new Set<string>();
    const termsPath = path.join(dir, LOCAL_PRIVACY_TERMS_FILE);
    const plainTerms = this.readCached(this.termsCache, termsPath, (raw) =>
      raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length >= 2 && !line.startsWith('#')),
    );
    if (plainTerms) {
      for (const item of plainTerms) terms.add(item);
    }

    const aliasPath = path.join(dir, LOCAL_ALIAS_MAP_FILE);
    const aliasTerms = this.readCached(this.termsCache, aliasPath, (raw) => {
      try {
        const parsed: unknown = JSON.parse(raw);
        const collected = new Set<string>();
        collectStringsFromJson(parsed, collected);
        return Array.from(collected);
      } catch {
        return [];
      }
    });
    if (aliasTerms) {
      for (const item of aliasTerms) terms.add(item);
    }

    return Array.from(terms);
  }

  private getFileState(filePath: string, extra?: Partial<ProfileFileState>): ProfileFileState {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return { exists: false };
      return {
        exists: true,
        bytes: stat.size,
        ...extra,
      };
    } catch {
      return { exists: false };
    }
  }

  validateBundle(candidate?: {
    coreProfileText?: string;
    hasCoreProfile?: boolean;
    capsules?: readonly ProfileCapsule[];
    hasCapsules?: boolean;
    capsulesParseError?: string;
    atoms?: Record<ProfileAtomCategory, ProfileAtom[]>;
    atomsParseError?: string;
    inbox?: readonly ProfileMemoryProposal[];
    inboxParseError?: string;
    localTerms?: readonly string[];
  }): ProfileBundleValidation {
    const errors: ProfileValidationIssue[] = [];
    const warnings: ProfileValidationIssue[] = [];
    const paths = this.resolvePaths();

    const localTerms = candidate?.localTerms ?? this.getLocalPrivacyTerms();

    const corePath = path.join(paths.dir, CORE_PROFILE_FILE);
    const coreText = candidate?.coreProfileText ?? this.getCoreProfile();
    const hasCore = candidate?.hasCoreProfile ?? fs.existsSync(corePath);

    const capsulesPath = path.join(paths.dir, CAPSULES_FILE);
    const parsedCapsules = this.readCached(this.capsulesCache, capsulesPath, parseCapsulesJson);
    const capsules = candidate?.capsules ?? parsedCapsules?.capsules ?? [];
    const hasCapsules = candidate?.hasCapsules ?? fs.existsSync(capsulesPath);
    const capsulesParseError = candidate?.capsulesParseError ?? parsedCapsules?.parseError;

    const atomsData = this.getAtoms();
    const atoms = candidate?.atoms ?? atomsData.buckets;
    const atomsParseError = candidate?.atomsParseError ?? atomsData.parseError;

    const inboxPath = path.join(paths.dir, INBOX_FILE);
    const parsedInbox = this.readCached(this.inboxCache, inboxPath, parseInboxJsonl);
    const inbox = candidate?.inbox ?? parsedInbox?.entries ?? [];
    const inboxParseError = candidate?.inboxParseError ?? parsedInbox?.parseError;

    if (capsulesParseError) {
      errors.push({
        code: 'CAPSULES_PARSE_ERROR',
        severity: 'error',
        field: CAPSULES_FILE,
        message: capsulesParseError,
      });
    }
    if (atomsParseError) {
      errors.push({
        code: 'ATOMS_PARSE_ERROR',
        severity: 'error',
        field: ATOMS_FILE,
        message: atomsParseError,
      });
    }
    if (inboxParseError) {
      errors.push({
        code: 'INBOX_PARSE_ERROR',
        severity: 'error',
        field: INBOX_FILE,
        message: inboxParseError,
      });
    }

    if (!hasCore) {
      warnings.push({
        code: 'CORE_PROFILE_MISSING',
        severity: 'warning',
        field: CORE_PROFILE_FILE,
        message: '未检测到 core_profile.md（L0 静态画像未注入）',
      });
    } else {
      const coreChars = countChars(coreText);
      if (coreChars < PROFILE_L0_MIN_CHARS || coreChars > PROFILE_L0_MAX_CHARS) {
        errors.push({
          code: 'CORE_PROFILE_LENGTH',
          severity: 'error',
          field: CORE_PROFILE_FILE,
          message: `L0 画像字数 (${coreChars}) 必须介于 ${PROFILE_L0_MIN_CHARS} ~ ${PROFILE_L0_MAX_CHARS} 字符之间`,
        });
      }
      const scan = scanPrivacyAndSecrets(coreText, localTerms);
      if (!scan.clean) {
        errors.push({
          code: 'PRIVACY_OR_SECRET_LEAK',
          severity: 'error',
          field: CORE_PROFILE_FILE,
          message: `core_profile.md 触发隐私/密钥拦截: ${scan.violations.map((v) => v.label).join('、')}`,
        });
      }
    }

    if (!hasCapsules) {
      warnings.push({
        code: 'CAPSULES_MISSING',
        severity: 'warning',
        field: CAPSULES_FILE,
        message: '未检测到 capsules.json（L1 前置路由未激活）',
      });
    } else if (!capsulesParseError) {
      if (capsules.length < PROFILE_CAPSULES_MIN || capsules.length > PROFILE_CAPSULES_MAX) {
        errors.push({
          code: 'CAPSULES_COUNT',
          severity: 'error',
          field: CAPSULES_FILE,
          message: `L1 胶囊数量 (${capsules.length}) 必须介于 ${PROFILE_CAPSULES_MIN} ~ ${PROFILE_CAPSULES_MAX} 颗之间`,
        });
      }
      const seenIds = new Set<string>();
      for (const cap of capsules) {
        if (!cap.id.trim()) {
          errors.push({
            code: 'CAPSULE_EMPTY_ID',
            severity: 'error',
            field: CAPSULES_FILE,
            message: '存在缺少 id 的记忆胶囊',
          });
        } else if (seenIds.has(cap.id)) {
          errors.push({
            code: 'CAPSULE_DUPLICATE_ID',
            severity: 'error',
            field: `${CAPSULES_FILE}#${cap.id}`,
            message: `胶囊 id "${cap.id}" 重复`,
          });
        } else {
          seenIds.add(cap.id);
        }

        const contentChars = countChars(cap.content);
        if (
          contentChars < PROFILE_CAPSULE_CONTENT_MIN_CHARS
          || contentChars > PROFILE_CAPSULE_CONTENT_MAX_CHARS
        ) {
          errors.push({
            code: 'CAPSULE_CONTENT_LENGTH',
            severity: 'error',
            field: `${CAPSULES_FILE}#${cap.id}`,
            message: `胶囊 "${cap.id}" 正文字数 (${contentChars}) 必须介于 ${PROFILE_CAPSULE_CONTENT_MIN_CHARS} ~ ${PROFILE_CAPSULE_CONTENT_MAX_CHARS} 字符之间`,
          });
        }

        if (!cap.trigger.trim() || !PROFILE_EXCLUSION_MARKER_RE.test(cap.trigger)) {
          errors.push({
            code: 'CAPSULE_TRIGGER_EXCLUSION_MISSING',
            severity: 'error',
            field: `${CAPSULES_FILE}#${cap.id}`,
            message: `胶囊 "${cap.id}" 的 trigger 必须包含“排除：…”等明确负向边界`,
          });
        }

        const capScan = scanPrivacyAndSecrets(`${cap.trigger}\n${cap.content}`, localTerms);
        if (!capScan.clean) {
          errors.push({
            code: 'PRIVACY_OR_SECRET_LEAK',
            severity: 'error',
            field: `${CAPSULES_FILE}#${cap.id}`,
            message: `胶囊 "${cap.id}" 触发隐私/密钥拦截: ${capScan.violations.map((v) => v.label).join('、')}`,
          });
        }
      }
    }

    for (const category of ATOM_CATEGORIES) {
      for (const atom of atoms[category]) {
        const textParts = [
          atom.topic,
          atom.statement,
          atom.current_state && atom.current_state !== atom.statement ? atom.current_state : undefined,
          atom.evolution,
          ...(atom.key_entities ?? []),
        ].filter((part): part is string => Boolean(part));
        const atomScan = scanPrivacyAndSecrets(
          textParts.join('\n'),
          localTerms,
        );
        if (!atomScan.clean) {
          errors.push({
            code: 'PRIVACY_OR_SECRET_LEAK',
            severity: 'error',
            field: `${ATOMS_FILE}#${atom.id}`,
            message: `原子记忆 "${atom.id}" 触发隐私/密钥拦截: ${atomScan.violations.map((v) => v.label).join('、')}`,
          });
        }
      }
    }

    for (const proposal of inbox) {
      const inboxScan = scanPrivacyAndSecrets(
        `${proposal.topic}\n${proposal.statement}\n${proposal.target_capsule_id ?? ''}`,
        localTerms,
      );
      if (!inboxScan.clean) {
        errors.push({
          code: 'PRIVACY_OR_SECRET_LEAK',
          severity: 'error',
          field: `${INBOX_FILE}#${proposal.proposal_id}`,
          message: `待合并提案 "${proposal.proposal_id}" 触发隐私/密钥拦截: ${inboxScan.violations.map((v) => v.label).join('、')}`,
        });
      }
    }

    return {
      ok: errors.length === 0,
      errors,
      warnings,
    };
  }

  private readArchiveEntryCount(archiveDbPath: string): number | undefined {
    let db: Database.Database | undefined;
    try {
      db = new Database(archiveDbPath, { readonly: true, fileMustExist: true });
      const row = db
        .prepare("SELECT COUNT(*) AS count FROM entries")
        .get() as { count: number } | undefined;
      return typeof row?.count === 'number' ? row.count : undefined;
    } catch {
      return undefined;
    } finally {
      db?.close();
    }
  }

  getStatus(): ProfileMemoryStatus {
    const paths = this.resolvePaths();
    const coreText = this.getCoreProfile();
    const coreChars = countChars(coreText);

    const capsulesPath = path.join(paths.dir, CAPSULES_FILE);
    const capsulesData = paths.dirExists
      ? this.readCached(this.capsulesCache, capsulesPath, parseCapsulesJson)
      : undefined;
    const capsules = capsulesData?.capsules ?? [];

    const atomsData = this.getAtoms();
    const atomCounts = {
      fact: atomsData.buckets.fact.length,
      preference: atomsData.buckets.preference.length,
      project: atomsData.buckets.project.length,
      style: atomsData.buckets.style.length,
      total:
        atomsData.buckets.fact.length
        + atomsData.buckets.preference.length
        + atomsData.buckets.project.length
        + atomsData.buckets.style.length,
    };

    const inboxPath = path.join(paths.dir, INBOX_FILE);
    const inboxData = paths.dirExists
      ? this.readCached(this.inboxCache, inboxPath, parseInboxJsonl)
      : undefined;
    const inbox = inboxData?.entries ?? [];

    const inboxArchivedPath = path.join(paths.dir, INBOX_ARCHIVED_FILE);
    const inboxArchivedCount = paths.dirExists && fs.existsSync(inboxArchivedPath)
      ? parseInboxJsonl(fs.readFileSync(inboxArchivedPath, 'utf8')).entries.length
      : undefined;

    const localTerms = this.getLocalPrivacyTerms();
    const archiveEntryCount = paths.archiveAvailable
      ? this.readArchiveEntryCount(paths.archiveDbPath)
      : undefined;

    const validation = this.validateBundle({
      coreProfileText: coreText,
      hasCoreProfile: paths.dirExists && fs.existsSync(path.join(paths.dir, CORE_PROFILE_FILE)),
      capsules,
      hasCapsules: paths.dirExists && fs.existsSync(capsulesPath),
      capsulesParseError: capsulesData?.parseError,
      atoms: atomsData.buckets,
      atomsParseError: atomsData.parseError,
      inbox,
      inboxParseError: inboxData?.parseError,
      localTerms,
    });

    return {
      enabled: paths.dirExists,
      dir: paths.dir,
      dirSource: paths.dirSource,
      dirExists: paths.dirExists,
      defaultDir: paths.defaultDir,
      archiveDbPath: paths.archiveDbPath,
      archiveDbSource: paths.archiveDbSource,
      archiveAvailable: paths.archiveAvailable,
      ...(archiveEntryCount !== undefined ? { archiveEntryCount } : {}),
      files: {
        coreProfile: this.getFileState(path.join(paths.dir, CORE_PROFILE_FILE), {
          chars: coreChars,
        }),
        capsules: this.getFileState(capsulesPath, {
          count: capsules.length,
          ...(capsulesData?.parseError ? { parseError: capsulesData.parseError } : {}),
        }),
        atomsReduced: this.getFileState(path.join(paths.dir, ATOMS_FILE), {
          count: atomCounts.total,
          ...(atomsData.parseError ? { parseError: atomsData.parseError } : {}),
        }),
        preferenceRubric: this.getFileState(path.join(paths.dir, RUBRIC_FILE)),
        archiveDb: this.getFileState(paths.archiveDbPath, {
          ...(archiveEntryCount !== undefined ? { count: archiveEntryCount } : {}),
        }),
        inbox: this.getFileState(inboxPath, {
          count: inbox.length,
          ...(inboxData?.parseError ? { parseError: inboxData.parseError } : {}),
        }),
        inboxArchived: this.getFileState(inboxArchivedPath, {
          ...(inboxArchivedCount !== undefined ? { count: inboxArchivedCount } : {}),
        }),
        localPrivacyTerms: this.getFileState(path.join(paths.dir, LOCAL_PRIVACY_TERMS_FILE), {
          count: localTerms.length,
        }),
        c2cAliasMap: this.getFileState(path.join(paths.dir, LOCAL_ALIAS_MAP_FILE)),
      },
      coreProfileChars: coreChars,
      coreProfilePreview: coreText.slice(0, 600),
      atomCounts,
      capsules,
      inbox,
      validation,
    };
  }

  updateConfig(input: UpdateProfileMemoryConfigInput): ProfileMemoryStatus {
    if (!this.options.settings) {
      throw new Error('Settings repository is not available.');
    }
    const updates: Record<string, string | undefined> = {};

    if (input.profileMemoryDir !== undefined) {
      const raw = input.profileMemoryDir.trim();
      if (!raw) {
        updates[SETTING_KEY_PROFILE_MEMORY_DIR] = '';
      } else {
        const resolved = expandUserPath(raw);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(resolved);
        } catch {
          throw new Error(`记忆包目录不存在: ${resolved}`);
        }
        if (!stat.isDirectory()) {
          throw new Error(`记忆包路径不是有效目录: ${resolved}`);
        }
        updates[SETTING_KEY_PROFILE_MEMORY_DIR] = resolved;
      }
    }

    if (input.profileArchiveDbPath !== undefined) {
      const raw = input.profileArchiveDbPath.trim();
      if (!raw) {
        updates[SETTING_KEY_PROFILE_ARCHIVE_DB_PATH] = '';
      } else {
        const resolved = expandUserPath(raw);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(resolved);
        } catch {
          throw new Error(`L2 归档数据库文件不存在: ${resolved}`);
        }
        if (!stat.isFile()) {
          throw new Error(`L2 归档数据库路径不是有效文件: ${resolved}`);
        }
        updates[SETTING_KEY_PROFILE_ARCHIVE_DB_PATH] = resolved;
      }
    }

    const prevPaths = this.resolvePaths();
    this.options.settings.setMany(updates);
    this.invalidateCacheForDir(prevPaths.dir);
    const nextPaths = this.resolvePaths();
    this.invalidateCacheForDir(nextPaths.dir);
    return this.getStatus();
  }

  importBundle(input: ImportProfileMemoryInput): {
    status: ProfileMemoryStatus;
    importedFiles: string[];
    snapshotDir?: string;
    mode: 'copy' | 'bind';
  } {
    const sourceResolved = expandUserPath(input.sourceDir);
    let sourceStat: fs.Stats;
    try {
      sourceStat = fs.statSync(sourceResolved);
    } catch {
      throw new Error(`源记忆目录不存在: ${sourceResolved}`);
    }
    if (!sourceStat.isDirectory()) {
      throw new Error(`源路径不是有效目录: ${sourceResolved}`);
    }
    const sourceReal = fs.realpathSync(sourceResolved);

    const foundFiles: string[] = [];
    for (const fileName of IMPORTABLE_FILES) {
      const candidate = path.join(sourceResolved, fileName);
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(candidate);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) {
        const real = fs.realpathSync(candidate);
        if (!isInsideDir(sourceReal, real)) {
          throw new Error(`拒绝导入指向源目录外部的符号链接: ${fileName}`);
        }
        if (!fs.statSync(real).isFile()) continue;
      } else if (!lstat.isFile()) {
        continue;
      }
      foundFiles.push(fileName);
    }

    if (foundFiles.length === 0) {
      throw new Error(
        `源目录中未找到任何标准记忆文件（需至少包含 core_profile.md、capsules.json、atoms_reduced.json 或 archive.db 之一）`,
      );
    }

    if (foundFiles.includes(CAPSULES_FILE)) {
      const capCheck = parseCapsulesJson(
        fs.readFileSync(path.join(sourceResolved, CAPSULES_FILE), 'utf8'),
      );
      if (capCheck.parseError) {
        throw new Error(`源目录 capsules.json 校验失败: ${capCheck.parseError}`);
      }
    }
    if (foundFiles.includes(ATOMS_FILE)) {
      const atomCheck = parseAtomsJson(
        fs.readFileSync(path.join(sourceResolved, ATOMS_FILE), 'utf8'),
      );
      if (atomCheck.parseError) {
        throw new Error(`源目录 atoms_reduced.json 校验失败: ${atomCheck.parseError}`);
      }
    }

    const mode = input.mode ?? 'copy';
    if (mode === 'bind') {
      const status = this.updateConfig({ profileMemoryDir: sourceResolved });
      return { status, importedFiles: foundFiles, mode: 'bind' };
    }

    const defaultDir = this.getDefaultDir();
    fs.mkdirSync(defaultDir, { recursive: true });
    const defaultReal = fs.realpathSync(defaultDir);
    if (sourceReal === defaultReal) {
      throw new Error('源目录与默认托管目录相同，无需重复导入。');
    }

    const overwrite = input.overwrite ?? true;
    const existingToBackup: string[] = [];
    for (const fileName of foundFiles) {
      const destPath = path.join(defaultDir, fileName);
      if (fs.existsSync(destPath)) {
        if (!overwrite) {
          throw new Error(`目标目录已存在 ${fileName}（overwrite=false，已取消导入）`);
        }
        existingToBackup.push(fileName);
      }
    }

    let snapshotDir: string | undefined;
    if (existingToBackup.length > 0) {
      const { compact, iso } = formatUtcPlus8Timestamp();
      snapshotDir = path.join(defaultDir, '.snapshots', `import-${compact}`);
      fs.mkdirSync(snapshotDir, { recursive: true });
      for (const fileName of existingToBackup) {
        fs.copyFileSync(path.join(defaultDir, fileName), path.join(snapshotDir, fileName));
      }
      writeFileAtomic(
        path.join(snapshotDir, 'meta.json'),
        JSON.stringify({ reason: 'import_overwrite', created_at: iso, files: existingToBackup }, null, 2),
      );
    }

    for (const fileName of foundFiles) {
      const srcPath = path.join(sourceResolved, fileName);
      const destPath = path.join(defaultDir, fileName);
      const tmpPath = `${destPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.copyFileSync(srcPath, tmpPath);
      fs.renameSync(tmpPath, destPath);
    }

    if (this.options.settings) {
      const updates: Record<string, string> = {
        [SETTING_KEY_PROFILE_MEMORY_DIR]: '',
      };
      if (foundFiles.includes(ARCHIVE_DB_FILE)) {
        updates[SETTING_KEY_PROFILE_ARCHIVE_DB_PATH] = '';
      }
      this.options.settings.setMany(updates);
    }

    this.invalidateCacheForDir(defaultDir);
    return {
      status: this.getStatus(),
      importedFiles: foundFiles,
      ...(snapshotDir ? { snapshotDir } : {}),
      mode: 'copy',
    };
  }

  searchArchive(params: ProfileArchiveSearchParams): ProfileArchiveSearchResult {
    const { archiveDbPath, archiveAvailable } = this.resolvePaths();
    if (!archiveAvailable) {
      throw new Error('archive.db is not available.');
    }

    const rawQuery = params.query.trim();
    if (!rawQuery) {
      return { query: rawQuery, usedFallbackPhrase: false, hits: [] };
    }

    const limit = Math.min(20, Math.max(1, Math.round(params.limit ?? 6)));
    const sourceFilter = params.source?.trim() || undefined;
    const sinceMonth = params.sinceMonth?.trim() || undefined;
    const localTerms = this.getLocalPrivacyTerms();

    const db = new Database(archiveDbPath, { readonly: true, fileMustExist: true });
    try {
      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')")
        .all() as Array<{ name: string }>;
      const tableNames = new Set(tableRows.map((row) => row.name));
      if (!tableNames.has('entries_fts')) {
        throw new Error('archive.db 缺少 entries_fts 全文索引表');
      }

      const hasEntriesTable = tableNames.has('entries');
      const entryCols = hasEntriesTable
        ? new Set(
            (db.pragma('table_info(entries)') as Array<{ name: string }>).map((c) => c.name),
          )
        : new Set<string>();
      const ftsCols = new Set(
        (db.pragma('table_info(entries_fts)') as Array<{ name: string }>).map((c) => c.name),
      );

      const useJoin = hasEntriesTable && entryCols.size > 0;
      const prefix = useJoin ? 'e' : 'f';
      const activeCols = useJoin ? entryCols : ftsCols;

      const idExpr = activeCols.has('id') ? `${prefix}.id` : `CAST(${prefix}.rowid AS TEXT)`;
      const sourceCol = activeCols.has('source') ? `${prefix}.source` : undefined;
      const monthCol = activeCols.has('month')
        ? `${prefix}.month`
        : activeCols.has('year_month')
          ? `${prefix}.year_month`
          : activeCols.has('date')
            ? `${prefix}.date`
            : activeCols.has('created_at')
              ? `${prefix}.created_at`
              : undefined;
      const titleCol = activeCols.has('title')
        ? `${prefix}.title`
        : activeCols.has('topic')
          ? `${prefix}.topic`
          : ftsCols.has('title')
            ? 'f.title'
            : undefined;
      const contentCol = activeCols.has('content')
        ? `${prefix}.content`
        : activeCols.has('text')
          ? `${prefix}.text`
          : activeCols.has('body')
            ? `${prefix}.body`
            : ftsCols.has('content')
              ? 'f.content'
              : Array.from(ftsCols).find((c) => c !== 'id' && c !== 'source' && c !== 'month')
                ? `f.${Array.from(ftsCols).find((c) => c !== 'id' && c !== 'source' && c !== 'month')}`
                : "''";

      const whereClauses: string[] = ['entries_fts MATCH ?'];
      const extraArgs: Array<string | number> = [];
      if (sourceFilter && sourceCol) {
        whereClauses.push(`${sourceCol} = ?`);
        extraArgs.push(sourceFilter);
      }
      if (sinceMonth && monthCol) {
        whereClauses.push(`substr(${monthCol}, 1, 7) >= ?`);
        extraArgs.push(sinceMonth.slice(0, 7));
      }

      const fromClause = useJoin
        ? 'FROM entries_fts f JOIN entries e ON e.rowid = f.rowid'
        : 'FROM entries_fts f';
      const sql = `
        SELECT
          ${idExpr} AS row_id,
          ${sourceCol ? `${sourceCol}` : "''"} AS source_val,
          ${monthCol ? `${monthCol}` : "''"} AS month_val,
          ${titleCol ? `${titleCol}` : "''"} AS title_val,
          ${contentCol} AS content_val,
          bm25(entries_fts) AS rank_val
        ${fromClause}
        WHERE ${whereClauses.join(' AND ')}
        ORDER BY rank_val ASC
        LIMIT ?
      `;

      const runQuery = (ftsQuery: string) =>
        db.prepare(sql).all(ftsQuery, ...extraArgs, limit) as Array<{
          row_id: unknown;
          source_val: unknown;
          month_val: unknown;
          title_val: unknown;
          content_val: unknown;
          rank_val: unknown;
        }>;

      let usedFallbackPhrase = false;
      let rows: ReturnType<typeof runQuery>;
      try {
        rows = runQuery(rawQuery);
      } catch (err) {
        if (!isFtsSyntaxError(err)) throw err;
        const safePhrase = escapeFtsPhraseTokens(rawQuery);
        if (!safePhrase) {
          return { query: rawQuery, usedFallbackPhrase: true, hits: [] };
        }
        usedFallbackPhrase = true;
        try {
          rows = runQuery(safePhrase);
        } catch (retryErr) {
          if (isFtsSyntaxError(retryErr)) {
            return { query: rawQuery, usedFallbackPhrase: true, hits: [] };
          }
          throw retryErr;
        }
      }

      const hits: ProfileArchiveHit[] = rows.map((row) => {
        const rawTitle = typeof row.title_val === 'string' ? row.title_val : '';
        const rawContent = typeof row.content_val === 'string' ? row.content_val : '';
        const rawSource = typeof row.source_val === 'string' ? row.source_val : '';
        const rawMonth = typeof row.month_val === 'string' ? row.month_val.slice(0, 10) : '';

        return {
          id: String(row.row_id ?? ''),
          source: redactPrivacyAndSecrets(rawSource, localTerms),
          month: rawMonth,
          title: redactPrivacyAndSecrets(rawTitle, localTerms),
          excerpt: clipExcerpt(redactPrivacyAndSecrets(rawContent, localTerms)),
          ...(typeof row.rank_val === 'number' && Number.isFinite(row.rank_val)
            ? { rank: Number(row.rank_val.toFixed(4)) }
            : {}),
        };
      });

      return {
        query: rawQuery,
        usedFallbackPhrase,
        hits,
      };
    } finally {
      db.close();
    }
  }

  appendProposal(input: AppendProposalInput): AppendProposalResult {
    const paths = this.resolvePaths();
    if (!paths.dirExists) {
      return {
        accepted: false,
        reason: `个人记忆包目录未启用或不存在: ${paths.dir}`,
      };
    }

    const topic = input.topic.trim();
    const statement = input.statement.trim();
    const targetCapsuleId = input.target_capsule_id?.trim() || undefined;
    if (!topic || !statement) {
      return {
        accepted: false,
        reason: '提案的 topic 与 statement 均不能为空。',
      };
    }

    const localTerms = this.getLocalPrivacyTerms();
    const combined = `${topic}\n${statement}\n${targetCapsuleId ?? ''}`;
    const scan = scanPrivacyAndSecrets(combined, localTerms);
    if (!scan.clean) {
      return {
        accepted: false,
        reason: `提案包含敏感密钥或现实个人隐私信息，已被本地安全门禁拦截（命中：${scan.violations.map((v) => v.label).join('、')}）。请移除具体账号、密钥、联系方式或个人隐私后再试。`,
        violations: scan.violations,
      };
    }

    const ts = formatUtcPlus8Timestamp();
    const proposal: ProfileMemoryProposal = {
      proposal_id: `prop_${ts.compact}_${crypto.randomBytes(3).toString('hex')}`,
      created_at: ts.iso,
      month: ts.month,
      category: input.category,
      topic,
      statement,
      ...(targetCapsuleId ? { target_capsule_id: targetCapsuleId } : {}),
      source: input.source?.trim() || 'l2y_tool',
    };

    const inboxPath = path.join(paths.dir, INBOX_FILE);
    const existingRaw = fs.existsSync(inboxPath) ? fs.readFileSync(inboxPath, 'utf8') : '';
    const prefix = existingRaw.length > 0 && !existingRaw.endsWith('\n') ? `${existingRaw}\n` : existingRaw;
    writeFileAtomic(inboxPath, `${prefix}${JSON.stringify(proposal)}\n`);
    this.inboxCache.delete(inboxPath);

    return {
      accepted: true,
      proposal,
    };
  }

  deleteProposal(proposalId: string): { deleted: boolean; remainingCount: number } {
    const paths = this.resolvePaths();
    if (!paths.dirExists) {
      return { deleted: false, remainingCount: 0 };
    }
    const inboxPath = path.join(paths.dir, INBOX_FILE);
    if (!fs.existsSync(inboxPath)) {
      return { deleted: false, remainingCount: 0 };
    }

    const parsed = parseInboxJsonl(fs.readFileSync(inboxPath, 'utf8'));
    if (parsed.parseError) {
      throw new Error(parsed.parseError);
    }

    const next = parsed.entries.filter((item) => item.proposal_id !== proposalId);
    const deleted = next.length !== parsed.entries.length;
    if (deleted) {
      const content = next.length > 0 ? `${next.map((item) => JSON.stringify(item)).join('\n')}\n` : '';
      writeFileAtomic(inboxPath, content);
      this.inboxCache.delete(inboxPath);
    }
    return { deleted, remainingCount: next.length };
  }

  compileSyncPrompt(proposalIds?: readonly string[]): CompileSyncPromptResult {
    const core = this.getCoreProfile();
    const capsules = this.getCapsules();
    const atomsData = this.getAtoms();
    const allInbox = this.getInbox();

    const selectedInbox = proposalIds && proposalIds.length > 0
      ? allInbox.filter((item) => proposalIds.includes(item.proposal_id))
      : allInbox;

    const capsuleIndex = capsules.map((c) => ({
      id: c.id,
      category: c.category,
      chars: countChars(c.content),
      updated_at: c.updated_at,
      trigger: c.trigger,
    }));

    const atomIndex = ATOM_CATEGORIES.flatMap((cat) =>
      atomsData.buckets[cat].map((atom) => {
        const latestMonth = atom.latest_month ?? atom.month;
        return {
          id: atom.id,
          category: cat,
          ...(atom.topic ? { topic: atom.topic } : {}),
          ...(latestMonth ? { latest_month: latestMonth } : {}),
          current_state: atom.current_state ?? atom.statement,
          ...(atom.evolution ? { evolution: atom.evolution } : {}),
          ...(atom.key_entities ? { key_entities: atom.key_entities } : {}),
          ...(atom.confidence ? { confidence: atom.confidence } : {}),
        };
      }),
    );

    const prompt = [
      '# 任务：将待合并增量提案合入三层个人记忆包并输出严格 JSON Patch',
      '',
      '请根据以下待处理的 `inbox.jsonl` 增量提案、现有 L0/L1/原子底座约束，生成可直接提交给 `POST /api/memories/profile/apply` 的增量补丁 JSON。',
      '',
      '## 硬性门禁约束',
      `- **隐私与密钥零容忍**：严禁出现 API Key/Token/私钥、裸 IPv4、手机号、邮箱、7~11位疑似个人账号、\`私聊好友_\\d+\`、具体年龄或亲属隐私词及本机敏感词。`,
      `- **L0 \`core_profile_markdown\`**：若修改，正文字数必须控制在 ${PROFILE_L0_MIN_CHARS}~${PROFILE_L0_MAX_CHARS} 字符，保持稳定无痕交互规范。`,
      `- **L1 \`capsules\`**：总数保持在 ${PROFILE_CAPSULES_MIN}~${PROFILE_CAPSULES_MAX} 颗；每颗 \`content\` 字数严格控制在 ${PROFILE_CAPSULE_CONTENT_MIN_CHARS}~${PROFILE_CAPSULE_CONTENT_MAX_CHARS} 字符；\`trigger\` 必须包含正向触发锚点词与明确的“排除：…”边界。`,
      `- **禁止无授权删除**：除非确有必要淘汰过时条目，否则不要填写 \`atoms_delete\` / \`capsules_delete\`（服务端默认开启 \`allowDelete=false\` 防呆保护）。`,
      '',
      '## 待合并提案 (`inbox.jsonl`)',
      '```json',
      JSON.stringify(selectedInbox, null, 2),
      '```',
      '',
      '## 当前 L1 胶囊轻量索引',
      '```json',
      JSON.stringify(capsuleIndex, null, 2),
      '```',
      '',
      `## 当前 L0 画像摘要 (${countChars(core)} 字符)`,
      core ? `\`\`\`markdown\n${core}\n\`\`\`` : '_（当前无 core_profile.md）_',
      '',
      `## 当前原子底座 (${atomIndex.length} 条)`,
      '```json',
      JSON.stringify(atomIndex, null, 2),
      '```',
      '',
      '## 输出格式要求（仅输出一个合法 JSON 对象）',
      '```json',
      JSON.stringify(
        {
          atoms_upsert: [
            {
              id: 'atom_id_optional',
              category: 'project',
              topic: 'topic_name',
              statement: '增量事实或偏好陈述',
              month: formatUtcPlus8Timestamp().month,
            },
          ],
          capsules_upsert: [
            {
              id: 'existing_or_new_capsule_id',
              category: 'project',
              trigger: '正向场景词/锚点词；排除：纯客观科普、基础语法问答。',
              content: '250~500字结构化胶囊正文',
            },
          ],
          consumed_proposal_ids: selectedInbox.map((p) => p.proposal_id),
        },
        null,
        2,
      ),
      '```',
    ].join('\n');

    return {
      prompt,
      proposalCount: selectedInbox.length,
      capsuleCount: capsules.length,
      atomCount: atomIndex.length,
    };
  }

  applyPatch(input: ApplyProfileMemoryPatchInput): ApplyProfileMemoryPatchResult {
    const paths = this.resolvePaths();
    if (!paths.dirExists) {
      throw new Error(`个人记忆包目录未启用或不存在: ${paths.dir}`);
    }

    const dryRun = Boolean(input.dryRun);
    const allowDelete = Boolean(input.allowDelete);
    const archiveInbox = input.archiveInbox !== false;
    const patch = normalizePatchInput(input);

    if (!allowDelete && (patch.atomsDelete.length > 0 || patch.capsulesDelete.length > 0)) {
      const emptyValidation = this.validateBundle();
      return {
        ok: false,
        dryRun,
        applied: false,
        archivedCount: 0,
        validation: emptyValidation,
        diff: '',
        diffs: {},
        summary: {
          coreProfileChanged: false,
          atomsUpserted: 0,
          atomsDeleted: 0,
          capsulesUpserted: 0,
          capsulesDeleted: 0,
          inboxArchived: 0,
        },
        error: '检测到删除操作 (atoms_delete / capsules_delete)，需显式传入 allowDelete=true 才允许执行。',
      };
    }

    const corePath = path.join(paths.dir, CORE_PROFILE_FILE);
    const capsulesPath = path.join(paths.dir, CAPSULES_FILE);
    const atomsPath = path.join(paths.dir, ATOMS_FILE);
    const inboxPath = path.join(paths.dir, INBOX_FILE);
    const inboxArchivedPath = path.join(paths.dir, INBOX_ARCHIVED_FILE);

    const hasCoreBefore = fs.existsSync(corePath);
    const beforeCore = hasCoreBefore ? fs.readFileSync(corePath, 'utf8') : '';

    const hasCapsulesBefore = fs.existsSync(capsulesPath);
    const beforeCapsulesRaw = hasCapsulesBefore ? fs.readFileSync(capsulesPath, 'utf8') : '';
    const parsedCapsulesBefore = hasCapsulesBefore
      ? parseCapsulesJson(beforeCapsulesRaw)
      : { capsules: [] };
    if (parsedCapsulesBefore.parseError) {
      throw new Error(parsedCapsulesBefore.parseError);
    }

    const hasAtomsBefore = fs.existsSync(atomsPath);
    const beforeAtomsRaw = hasAtomsBefore ? fs.readFileSync(atomsPath, 'utf8') : '';
    const parsedAtomsBefore = hasAtomsBefore
      ? parseAtomsJson(beforeAtomsRaw)
      : { buckets: emptyAtomBuckets(), format: 'root' as const };
    if (parsedAtomsBefore.parseError) {
      throw new Error(parsedAtomsBefore.parseError);
    }

    const hasInboxBefore = fs.existsSync(inboxPath);
    const beforeInboxRaw = hasInboxBefore ? fs.readFileSync(inboxPath, 'utf8') : '';
    const parsedInboxBefore = hasInboxBefore
      ? parseInboxJsonl(beforeInboxRaw)
      : { entries: [] };
    if (parsedInboxBefore.parseError) {
      throw new Error(parsedInboxBefore.parseError);
    }

    const ts = formatUtcPlus8Timestamp();

    // 1. Apply L0 update
    const afterCore = patch.coreProfileMarkdown !== undefined
      ? `${patch.coreProfileMarkdown.trimEnd()}\n`
      : beforeCore;
    const hasCoreAfter = hasCoreBefore || patch.coreProfileMarkdown !== undefined;
    const coreProfileChanged = afterCore !== beforeCore;

    // 2. Apply atoms patch in memory
    const nextBuckets = cloneAtomBuckets(parsedAtomsBefore.buckets);
    let atomsDeleted = 0;
    if (patch.atomsDelete.length > 0) {
      const deleteSet = new Set(patch.atomsDelete);
      for (const category of ATOM_CATEGORIES) {
        const beforeLen = nextBuckets[category].length;
        nextBuckets[category] = nextBuckets[category].filter((item) => !deleteSet.has(item.id));
        atomsDeleted += beforeLen - nextBuckets[category].length;
      }
    }

    let atomsUpserted = 0;
    for (const upsert of patch.atomsUpsert) {
      const targetCategory = upsert.category;
      const primaryText = (upsert.current_state ?? upsert.statement ?? '').trim();
      const atomId = upsert.id?.trim()
        || `${targetCategory}_${crypto.createHash('sha1').update(`${upsert.topic ?? ''}:${primaryText}`).digest('hex').slice(0, 8)}`;

      // Preserve untouched optional metadata if updating an existing atom by ID.
      let existingAtom: ProfileAtom | undefined;
      for (const cat of ATOM_CATEGORIES) {
        const match = nextBuckets[cat].find((item) => item.id === atomId);
        if (match && !existingAtom) existingAtom = match;
        nextBuckets[cat] = nextBuckets[cat].filter((item) => item.id !== atomId);
      }

      const topic = upsert.topic?.trim() || existingAtom?.topic;
      const latestMonth = upsert.latest_month?.trim()
        || upsert.month?.trim()
        || existingAtom?.latest_month
        || existingAtom?.month
        || ts.month;
      const evolution = upsert.evolution?.trim() || existingAtom?.evolution;
      const keyEntities = upsert.key_entities && upsert.key_entities.length > 0
        ? upsert.key_entities.map((item) => item.trim()).filter(Boolean)
        : existingAtom?.key_entities;
      const confidence = upsert.confidence?.trim() || existingAtom?.confidence;
      const updatedAt = upsert.updated_at?.trim() || existingAtom?.updated_at || ts.iso;

      nextBuckets[targetCategory].push({
        id: atomId,
        category: targetCategory,
        ...(topic ? { topic } : {}),
        statement: primaryText,
        ...(parsedAtomsBefore.format === 'categories' || upsert.current_state
          ? { current_state: primaryText }
          : {}),
        ...(evolution ? { evolution } : {}),
        ...(keyEntities && keyEntities.length > 0 ? { key_entities: keyEntities } : {}),
        ...(confidence ? { confidence } : {}),
        ...(latestMonth ? { month: latestMonth, latest_month: latestMonth } : {}),
        updated_at: updatedAt,
      });
      atomsUpserted++;
    }
    const atomsMutated = atomsUpserted > 0 || atomsDeleted > 0;
    const hasAtomsAfter = hasAtomsBefore || atomsMutated;
    const afterAtomsRaw = atomsMutated
      ? serializeAtomsBuckets(nextBuckets, parsedAtomsBefore.format, parsedAtomsBefore.rootMeta)
      : beforeAtomsRaw;

    // 3. Apply capsules patch in memory
    let nextCapsules = parsedCapsulesBefore.capsules.map((cap) => ({ ...cap }));
    let capsulesDeleted = 0;
    if (patch.capsulesDelete.length > 0) {
      const deleteSet = new Set(patch.capsulesDelete);
      const beforeLen = nextCapsules.length;
      nextCapsules = nextCapsules.filter((cap) => !deleteSet.has(cap.id));
      capsulesDeleted = beforeLen - nextCapsules.length;
    }

    let capsulesUpserted = 0;
    for (const upsert of patch.capsulesUpsert) {
      const item: ProfileCapsule = {
        id: upsert.id.trim(),
        category: upsert.category.trim(),
        trigger: upsert.trigger.trim(),
        content: upsert.content.trim(),
        updated_at: upsert.updated_at?.trim() || ts.iso,
      };
      const existingIdx = nextCapsules.findIndex((c) => c.id === item.id);
      if (existingIdx >= 0) {
        nextCapsules[existingIdx] = item;
      } else {
        nextCapsules.push(item);
      }
      capsulesUpserted++;
    }
    const hasCapsulesAfter = hasCapsulesBefore || capsulesUpserted > 0 || capsulesDeleted > 0;
    const afterCapsulesRaw = hasCapsulesAfter
      ? `${JSON.stringify(nextCapsules, null, 2)}\n`
      : beforeCapsulesRaw;

    // 4. Determine inbox proposals to archive
    const hasPatchContentChanges =
      coreProfileChanged || atomsUpserted > 0 || atomsDeleted > 0 || capsulesUpserted > 0 || capsulesDeleted > 0;
    let consumedIds: Set<string>;
    if (patch.consumedProposalIds !== undefined) {
      consumedIds = new Set(patch.consumedProposalIds);
    } else if (archiveInbox && hasPatchContentChanges) {
      consumedIds = new Set(parsedInboxBefore.entries.map((entry) => entry.proposal_id));
    } else {
      consumedIds = new Set();
    }

    const remainingInbox = parsedInboxBefore.entries.filter(
      (entry) => !consumedIds.has(entry.proposal_id),
    );
    const inboxChanged = remainingInbox.length < parsedInboxBefore.entries.length;
    const hasArchiveBefore = fs.existsSync(inboxArchivedPath);
    const existingArchivedRaw = inboxChanged && hasArchiveBefore
      ? fs.readFileSync(inboxArchivedPath, 'utf8')
      : '';
    // A previous interrupted apply may have archived a proposal still present in the inbox.
    const archivedIds = new Set(
      parseInboxJsonl(existingArchivedRaw).entries.map((entry) => entry.proposal_id),
    );
    const toArchive = parsedInboxBefore.entries.filter(({ proposal_id }) => {
      if (!consumedIds.has(proposal_id) || archivedIds.has(proposal_id)) return false;
      archivedIds.add(proposal_id);
      return true;
    });
    const afterInboxRaw = remainingInbox.length > 0
      ? `${remainingInbox.map((entry) => JSON.stringify(entry)).join('\n')}\n`
      : '';

    // 5. Run full validation gate on simulated post-patch state
    const validation = this.validateBundle({
      coreProfileText: afterCore,
      hasCoreProfile: hasCoreAfter,
      capsules: nextCapsules,
      hasCapsules: hasCapsulesAfter,
      atoms: nextBuckets,
      inbox: remainingInbox,
    });

    // 6. Compute Unified Diffs
    const diffs: Record<string, string> = {};
    if (coreProfileChanged) {
      const d = buildUnifiedDiff(CORE_PROFILE_FILE, beforeCore, afterCore);
      if (d) diffs[CORE_PROFILE_FILE] = d;
    }
    if (hasCapsulesAfter && afterCapsulesRaw !== beforeCapsulesRaw) {
      const d = buildUnifiedDiff(CAPSULES_FILE, beforeCapsulesRaw, afterCapsulesRaw);
      if (d) diffs[CAPSULES_FILE] = d;
    }
    if (hasAtomsAfter && afterAtomsRaw !== beforeAtomsRaw) {
      const d = buildUnifiedDiff(ATOMS_FILE, beforeAtomsRaw, afterAtomsRaw);
      if (d) diffs[ATOMS_FILE] = d;
    }
    if (hasInboxBefore && afterInboxRaw !== beforeInboxRaw) {
      const d = buildUnifiedDiff(INBOX_FILE, beforeInboxRaw, afterInboxRaw);
      if (d) diffs[INBOX_FILE] = d;
    }
    const diff = Object.values(diffs).join('\n\n');

    const summary = {
      coreProfileChanged,
      atomsUpserted,
      atomsDeleted,
      capsulesUpserted,
      capsulesDeleted,
      inboxArchived: toArchive.length,
    };

    if (!validation.ok) {
      return {
        ok: false,
        dryRun,
        applied: false,
        archivedCount: 0,
        validation,
        diff,
        diffs,
        summary,
        error: validation.errors.map((e) => e.message).join('；'),
      };
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        applied: false,
        archivedCount: toArchive.length,
        validation,
        diff,
        diffs,
        summary,
      };
    }

    // 7. Backup old files to .snapshots/<timestamp>/ before atomic writes
    const changedFiles: Array<{ name: string; fullPath: string; existed: boolean; nextRaw: string }> = [];
    if (coreProfileChanged) {
      changedFiles.push({
        name: CORE_PROFILE_FILE,
        fullPath: corePath,
        existed: hasCoreBefore,
        nextRaw: afterCore,
      });
    }
    if (hasCapsulesAfter && afterCapsulesRaw !== beforeCapsulesRaw) {
      changedFiles.push({
        name: CAPSULES_FILE,
        fullPath: capsulesPath,
        existed: hasCapsulesBefore,
        nextRaw: afterCapsulesRaw,
      });
    }
    if (hasAtomsAfter && afterAtomsRaw !== beforeAtomsRaw) {
      changedFiles.push({
        name: ATOMS_FILE,
        fullPath: atomsPath,
        existed: hasAtomsBefore,
        nextRaw: afterAtomsRaw,
      });
    }
    if (toArchive.length > 0) {
      const archivePrefix =
        existingArchivedRaw.length > 0 && !existingArchivedRaw.endsWith('\n')
          ? `${existingArchivedRaw}\n`
          : existingArchivedRaw;
      const archivedLines = toArchive
        .map((entry) => JSON.stringify({ ...entry, archived_at: ts.iso }))
        .join('\n');
      changedFiles.push({
        name: INBOX_ARCHIVED_FILE,
        fullPath: inboxArchivedPath,
        existed: hasArchiveBefore,
        nextRaw: `${archivePrefix}${archivedLines}\n`,
      });
    }
    if (inboxChanged) {
      changedFiles.push({
        name: INBOX_FILE,
        fullPath: inboxPath,
        existed: true,
        nextRaw: afterInboxRaw,
      });
    }

    let snapshotDir: string | undefined;
    if (changedFiles.some((f) => f.existed)) {
      snapshotDir = path.join(paths.dir, '.snapshots', ts.compact);
      fs.mkdirSync(snapshotDir, { recursive: true });
      for (const file of changedFiles) {
        if (file.existed) {
          fs.copyFileSync(file.fullPath, path.join(snapshotDir, file.name));
        }
      }
      if (hasArchiveBefore && toArchive.length === 0) {
        fs.copyFileSync(inboxArchivedPath, path.join(snapshotDir, INBOX_ARCHIVED_FILE));
      }
      writeFileAtomic(
        path.join(snapshotDir, 'meta.json'),
        JSON.stringify({ reason: 'apply_patch', created_at: ts.iso, summary }, null, 2),
      );
    }

    // Stage every write before replacing any live file. Only undo successful renames.
    const staged = changedFiles.map((file) => ({ ...file, tmpPath: temporaryFilePath(file.fullPath) }));
    const committed: typeof staged = [];
    try {
      for (const file of staged) fs.writeFileSync(file.tmpPath, file.nextRaw, 'utf8');
      for (const file of staged) {
        fs.renameSync(file.tmpPath, file.fullPath);
        committed.push(file);
      }
    } catch (err) {
      const rollbackErrors: unknown[] = [];
      for (const file of committed.reverse()) {
        try {
          if (file.existed) {
            fs.copyFileSync(path.join(snapshotDir!, file.name), file.tmpPath);
            fs.renameSync(file.tmpPath, file.fullPath);
          } else {
            fs.unlinkSync(file.fullPath);
          }
        } catch (rollbackErr) {
          rollbackErrors.push(rollbackErr);
        }
      }
      for (const file of staged) {
        try {
          fs.rmSync(file.tmpPath, { force: true });
        } catch {
          // Ignore cleanup failure
        }
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError([err, ...rollbackErrors], '记忆补丁写入失败，部分文件未能回滚', { cause: err });
      }
      throw err;
    } finally {
      this.invalidateCacheForDir(paths.dir);
    }

    return {
      ok: true,
      dryRun: false,
      applied: true,
      ...(snapshotDir ? { snapshotDir } : {}),
      archivedCount: toArchive.length,
      validation,
      diff,
      diffs,
      summary,
    };
  }
}
