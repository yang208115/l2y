import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  PrivacyCategory,
  PrivacyScanResult,
  PrivacyViolation,
} from './types.js';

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

export function isInsideDir(baseRealPath: string, candidateRealPath: string): boolean {
  const rel = path.relative(baseRealPath, candidateRealPath);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function temporaryFilePath(filePath: string): string {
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
