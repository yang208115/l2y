import fs from 'node:fs';
import path from 'node:path';
import type { ScannedSkillPreview, Skill, SkillScope } from '@l2y/shared';
import type { SkillRepo } from '../db/repos.js';

const MAX_SKILL_FILE_BYTES = 256 * 1024;
const MAX_SCAN_SKILLS = 100;

export interface ParsedSkillMarkdown {
  slug: string;
  name: string;
  description: string;
  content: string;
  tags: string[];
}

export function normalizeSkillSlug(raw: string, fallback = 'skill'): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!cleaned) return fallback;
  return /^[a-z0-9]/.test(cleaned) ? cleaned : `s-${cleaned}`.slice(0, 64);
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    || (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseInlineTags(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed
      .slice(1, -1)
      .split(',')
      .map((item) => unquoteYamlScalar(item))
      .filter(Boolean);
  }
  return trimmed
    .split(',')
    .map((item) => unquoteYamlScalar(item))
    .filter(Boolean);
}

export function parseSkillMarkdown(markdown: string, fallbackSlug?: string): ParsedSkillMarkdown {
  const normalized = markdown.replace(/\r\n/g, '\n');
  let body = normalized.trim();
  const meta: Record<string, string> = {};
  const listValues: Record<string, string[]> = {};

  if (normalized.startsWith('---\n')) {
    const closeIdx = normalized.indexOf('\n---', 4);
    if (closeIdx !== -1) {
      const fmRaw = normalized.slice(4, closeIdx);
      const after = normalized.slice(closeIdx + 4).replace(/^\s*\n/, '');
      if (after.trim()) {
        body = after.trim();
      }
      let activeListKey: string | undefined;
      for (const rawLine of fmRaw.split('\n')) {
        const line = rawLine.trimEnd();
        if (!line.trim() || line.trim().startsWith('#')) continue;
        const listMatch = /^\s+-\s+(.+)$/.exec(line);
        if (listMatch && activeListKey) {
          const item = unquoteYamlScalar(listMatch[1]);
          if (item) {
            listValues[activeListKey] = listValues[activeListKey] ?? [];
            listValues[activeListKey].push(item);
          }
          continue;
        }
        activeListKey = undefined;
        const kvMatch = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
        if (!kvMatch) continue;
        const key = kvMatch[1].toLowerCase();
        const val = kvMatch[2].trim();
        if (!val) {
          activeListKey = key;
        } else {
          meta[key] = unquoteYamlScalar(val);
        }
      }
    }
  }

  const headingMatch = /^#\s+(.+)$/m.exec(body);
  const rawName = meta.name?.trim() || headingMatch?.[1]?.trim() || fallbackSlug || 'Unnamed Skill';
  const name = rawName.slice(0, 80);
  const slug = normalizeSkillSlug(meta.slug || meta.name || fallbackSlug || name);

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

  const tags = Array.from(
    new Set([
      ...(listValues.tags ?? []),
      ...(meta.tags ? parseInlineTags(meta.tags) : []),
    ]),
  ).slice(0, 20);

  return {
    slug,
    name,
    description,
    content: body || markdown.trim(),
    tags,
  };
}

function isInsideDir(baseRealPath: string, candidateRealPath: string): boolean {
  const rel = path.relative(baseRealPath, candidateRealPath);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function readSkillsFromRoot(rootDir: string, scope: SkillScope, workspacePath: string): Skill[] {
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

  const skills: Skill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name.startsWith('.')) continue;

    const dirPath = path.join(rootReal, entry.name);
    const skillMdPath = path.join(dirPath, 'SKILL.md');
    let realSkillPath: string;
    try {
      realSkillPath = fs.realpathSync(skillMdPath);
    } catch {
      continue;
    }

    if (!isInsideDir(rootReal, realSkillPath)) {
      continue;
    }

    try {
      const stat = fs.statSync(realSkillPath);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SKILL_FILE_BYTES) continue;
      const raw = fs.readFileSync(realSkillPath, 'utf8');
      if (!raw.trim()) continue;
      const parsed = parseSkillMarkdown(raw, entry.name);
      const slug = normalizeSkillSlug(parsed.slug, normalizeSkillSlug(entry.name));
      skills.push({
        id: `fs:${scope}:${slug}`,
        slug,
        name: parsed.name,
        description: parsed.description,
        content: parsed.content,
        scope,
        workspacePath,
        tags: parsed.tags,
        enabled: true,
        source: 'filesystem',
        filePath: realSkillPath,
        createdAt: Math.trunc(stat.birthtimeMs || stat.mtimeMs),
        updatedAt: Math.trunc(stat.mtimeMs),
      });
    } catch {
      // Skip unreadable or malformed files
    }
    if (skills.length >= MAX_SCAN_SKILLS) break;
  }

  return skills;
}

export function discoverFilesystemSkills(dataDir?: string, workspacePath?: string): Skill[] {
  const discovered: Skill[] = [];
  const trimmedWs = workspacePath?.trim();
  if (trimmedWs) {
    const resolvedWs = path.resolve(trimmedWs);
    for (const rel of ['.l2y/skills', '.agents/skills', '.claude/skills']) {
      discovered.push(...readSkillsFromRoot(path.join(resolvedWs, rel), 'workspace', resolvedWs));
    }
  }
  if (dataDir?.trim()) {
    discovered.push(...readSkillsFromRoot(path.join(path.resolve(dataDir), 'skills'), 'global', ''));
  }
  return discovered;
}

export function resolveAvailableSkills(options: {
  repo?: SkillRepo;
  dataDir?: string;
  workspacePath?: string;
  allowlist?: readonly string[];
  enabledOnly?: boolean;
  includeFilesystem?: boolean;
}): Skill[] {
  const enabledOnly = options.enabledOnly ?? true;
  const includeFilesystem = options.includeFilesystem ?? true;
  const trimmedWs = options.workspacePath?.trim();
  const resolvedWs = trimmedWs ? path.resolve(trimmedWs) : '';

  const dbSkills = options.repo
    ? options.repo.list(resolvedWs ? { workspacePath: resolvedWs } : { scope: 'global' })
    : [];
  const fsSkills = includeFilesystem
    ? discoverFilesystemSkills(options.dataDir, resolvedWs || undefined)
    : [];

  // Precedence: workspace DB > workspace FS > global DB > global FS
  const ordered: Skill[] = [
    ...dbSkills.filter((s) => s.scope === 'workspace'),
    ...fsSkills.filter((s) => s.scope === 'workspace'),
    ...dbSkills.filter((s) => s.scope === 'global'),
    ...fsSkills.filter((s) => s.scope === 'global'),
  ];

  const bySlug = new Map<string, Skill>();
  for (const skill of ordered) {
    const key = skill.slug.toLowerCase();
    if (!bySlug.has(key)) {
      bySlug.set(key, skill);
    }
  }

  let merged = Array.from(bySlug.values());
  if (enabledOnly) {
    merged = merged.filter((s) => s.enabled);
  }

  if (options.allowlist !== undefined) {
    const allowed = new Set(options.allowlist.map((item) => item.trim().toLowerCase()).filter(Boolean));
    merged = merged.filter(
      (s) => allowed.has(s.slug.toLowerCase()) || allowed.has(s.id.toLowerCase()),
    );
  }

  return merged;
}

export function extractSlashSkillInvocation(
  prompt: string,
  skills: readonly Skill[],
): { skill: Skill; remainingPrompt: string } | undefined {
  const trimmed = prompt.trim();
  if (!trimmed.startsWith('/')) return undefined;
  const match = /^\/([a-z0-9][a-z0-9_-]{0,63})(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return undefined;

  const targetSlug = match[1].toLowerCase();
  const found = skills.find((skill) => skill.slug.toLowerCase() === targetSlug);
  if (!found) return undefined;

  return {
    skill: found,
    remainingPrompt: match[2]?.trim() ?? '',
  };
}

export function scanSkillDirectory(dirPath: string): ScannedSkillPreview[] {
  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Directory not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`Not a directory: ${resolved}`);
  }

  const found = readSkillsFromRoot(resolved, 'global', '');
  return found.map((skill) => ({
    slug: skill.slug,
    name: skill.name,
    description: skill.description,
    tags: skill.tags,
    filePath: skill.filePath ?? '',
    content: skill.content,
  }));
}
