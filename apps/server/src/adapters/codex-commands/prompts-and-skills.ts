import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSlashCommand } from '@l2y/shared';
import { parseSkillMarkdown } from '../../skills/loader.js';

const MAX_PROMPT_FILE_BYTES = 128 * 1024;
const MAX_PROMPT_FILES = 100;

export interface DiscoveredCodexPrompt extends AgentSlashCommand {
  filePath: string;
  body: string;
}

export const CODEX_BUILTIN_COMMANDS: readonly AgentSlashCommand[] = [
  {
    name: 'btw',
    description: 'Ask a side question without interrupting the current task',
    category: 'builtin',
    trigger: '/',
    insertText: '/btw ',
    inputHint: '<question>',
    source: 'codex-builtin',
  },
  {
    name: 'compact',
    description: 'Summarize and compact the current Codex session context to free up tokens',
    category: 'builtin',
    trigger: '/',
    insertText: '/compact',
    source: 'codex-builtin',
  },
  {
    name: 'diff',
    description: 'Show git status and uncommitted diff in the current workspace',
    category: 'builtin',
    trigger: '/',
    insertText: '/diff',
    source: 'codex-builtin',
  },
  {
    name: 'init',
    description: 'Create or update an AGENTS.md guide with workspace instructions for Codex',
    category: 'builtin',
    trigger: '/',
    insertText: '/init',
    source: 'codex-builtin',
  },
  {
    name: 'plan',
    description: 'Explore the codebase read-only and produce an implementation plan without modifying files',
    category: 'builtin',
    trigger: '/',
    insertText: '/plan ',
    inputHint: '<task>',
    source: 'codex-builtin',
  },
  {
    name: 'review',
    description: 'Run Codex code review on uncommitted changes, a branch diff, a commit, or custom instructions',
    category: 'builtin',
    trigger: '/',
    insertText: '/review ',
    inputHint: '[--uncommitted | --base <branch> | --commit <sha> | instructions]',
    source: 'codex-builtin',
  },
  {
    name: 'status',
    description: 'Show Codex CLI version, active model, reasoning effort, session ID, and workspace info',
    category: 'builtin',
    trigger: '/',
    insertText: '/status',
    source: 'codex-builtin',
  },
];

export function resolveCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.CODEX_HOME?.trim();
  return custom ? path.resolve(custom) : path.join(os.homedir(), '.codex');
}

function isInsideDir(baseRealPath: string, candidateRealPath: string): boolean {
  const rel = path.relative(baseRealPath, candidateRealPath);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    || (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parsePromptMarkdown(raw: string, _fallbackSlug: string): {
  description: string;
  inputHint?: string;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  let body = normalized.trim();
  const meta: Record<string, string> = {};

  if (normalized.startsWith('---\n')) {
    const closeIdx = normalized.indexOf('\n---', 4);
    if (closeIdx !== -1) {
      const fmRaw = normalized.slice(4, closeIdx);
      const after = normalized.slice(closeIdx + 4).replace(/^\s*\n/, '').trim();
      if (after) body = after;
      for (const rawLine of fmRaw.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const kv = /^([a-zA-Z0-9_-]+):\s*(.+)$/.exec(line);
        if (!kv) continue;
        meta[kv[1].toLowerCase()] = unquoteScalar(kv[2]);
      }
    }
  }

  let description = meta.description?.trim() ?? '';
  if (!description) {
    for (const line of body.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('```')) continue;
      description = trimmed;
      break;
    }
  }
  description = description.slice(0, 400);

  const inputHint = (meta['argument-hint'] ?? meta.argument_hint ?? meta.hint)?.trim() || undefined;
  return { description, inputHint, body };
}

function readPromptsFromDir(dirPath: string): DiscoveredCodexPrompt[] {
  if (!fs.existsSync(dirPath)) return [];
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(dirPath);
  } catch {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootReal, { withFileTypes: true });
  } catch {
    return [];
  }

  const found: DiscoveredCodexPrompt[] = [];
  for (const entry of entries) {
    if (found.length >= MAX_PROMPT_FILES) break;
    if (entry.name.startsWith('.') || !entry.name.toLowerCase().endsWith('.md')) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;

    const fullPath = path.join(rootReal, entry.name);
    let realPath: string;
    try {
      realPath = fs.realpathSync(fullPath);
    } catch {
      continue;
    }
    if (!isInsideDir(rootReal, realPath)) continue;

    try {
      const stat = fs.statSync(realPath);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_PROMPT_FILE_BYTES) continue;
      const raw = fs.readFileSync(realPath, 'utf8');
      if (!raw.trim()) continue;

      const baseSlug = entry.name.replace(/\.md$/i, '').trim();
      if (!baseSlug || !/^[a-z0-9][a-z0-9_.-]*$/i.test(baseSlug)) continue;

      const parsed = parsePromptMarkdown(raw, baseSlug);
      const hasPlaceholders = /\$ARGUMENTS|\$[1-9]\b/.test(parsed.body);
      const name = `prompts:${baseSlug}`;
      found.push({
        name,
        description: parsed.description || `Custom Codex prompt (${entry.name})`,
        category: 'prompt',
        trigger: '/',
        insertText: parsed.inputHint || hasPlaceholders ? `/${name} ` : `/${name}`,
        ...(parsed.inputHint ? { inputHint: parsed.inputHint } : {}),
        source: 'codex-prompt',
        filePath: realPath,
        body: parsed.body,
      });
    } catch {
      // Skip unreadable prompt files.
    }
  }

  return found;
}

export function discoverCodexCustomPrompts(cwd?: string, codexHome = resolveCodexHome()): DiscoveredCodexPrompt[] {
  const candidates: DiscoveredCodexPrompt[] = [];
  const trimmedCwd = cwd?.trim();
  if (trimmedCwd) {
    candidates.push(...readPromptsFromDir(path.join(path.resolve(trimmedCwd), '.codex', 'prompts')));
  }
  candidates.push(...readPromptsFromDir(path.join(codexHome, 'prompts')));

  const byName = new Map<string, DiscoveredCodexPrompt>();
  for (const item of candidates) {
    const key = item.name.toLowerCase();
    if (!byName.has(key)) byName.set(key, item);
  }
  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function tokenizeCommandArgs(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaping = false;
  let hasToken = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaping) {
      current += ch;
      escaping = false;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (escaping) current += '\\';
  if (hasToken) tokens.push(current);
  return tokens;
}

export function expandCodexPromptTemplate(template: string, rawArgs: string): string {
  const trimmedArgs = rawArgs.trim();
  const positional = trimmedArgs ? tokenizeCommandArgs(trimmedArgs) : [];
  const hasPlaceholders = /\$ARGUMENTS|\$[1-9]\b/.test(template);

  let expanded = template.replace(/\$ARGUMENTS\b/g, () => trimmedArgs);
  expanded = expanded.replace(/\$([1-9])\b/g, (_match, digit) => {
    const idx = Number(digit) - 1;
    return positional[idx] ?? '';
  });

  if (!hasPlaceholders && trimmedArgs) {
    return `${expanded.trimEnd()}\n\n${trimmedArgs}`;
  }
  return expanded.trim();
}

function readCodexSkillsFromRoot(rootDir: string, source: string): AgentSlashCommand[] {
  if (!fs.existsSync(rootDir)) return [];
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(rootDir);
  } catch {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootReal, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: AgentSlashCommand[] = [];
  for (const entry of entries) {
    if (out.length >= MAX_PROMPT_FILES) break;
    if (entry.name.startsWith('.')) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;

    const skillPath = path.join(rootReal, entry.name, 'SKILL.md');
    let realSkillPath: string;
    try {
      realSkillPath = fs.realpathSync(skillPath);
    } catch {
      continue;
    }
    if (!isInsideDir(rootReal, realSkillPath)) continue;

    try {
      const stat = fs.statSync(realSkillPath);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_PROMPT_FILE_BYTES * 2) continue;
      const raw = fs.readFileSync(realSkillPath, 'utf8');
      if (!raw.trim()) continue;
      const parsed = parseSkillMarkdown(raw, entry.name);
      out.push({
        name: parsed.slug,
        description: parsed.description,
        category: 'skill',
        trigger: '$',
        insertText: `$${parsed.slug} `,
        source,
      });
    } catch {
      // Skip malformed skill files.
    }
  }
  return out;
}

export function discoverCodexFilesystemSkills(
  cwd?: string,
  codexHome = resolveCodexHome(),
): AgentSlashCommand[] {
  const candidates: AgentSlashCommand[] = [];
  const trimmedCwd = cwd?.trim();
  if (trimmedCwd) {
    const resolved = path.resolve(trimmedCwd);
    candidates.push(...readCodexSkillsFromRoot(path.join(resolved, '.codex', 'skills'), 'codex-skill'));
    candidates.push(...readCodexSkillsFromRoot(path.join(resolved, '.agents', 'skills'), 'codex-skill'));
  }
  candidates.push(...readCodexSkillsFromRoot(path.join(codexHome, 'skills'), 'codex-skill'));
  candidates.push(...readCodexSkillsFromRoot(path.join(codexHome, 'skills', '.system'), 'codex-system'));
  candidates.push(...readCodexSkillsFromRoot(path.join(os.homedir(), '.agents', 'skills'), 'codex-skill'));

  const byName = new Map<string, AgentSlashCommand>();
  for (const item of candidates) {
    const key = item.name.toLowerCase();
    if (!byName.has(key)) byName.set(key, item);
  }
  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
}
