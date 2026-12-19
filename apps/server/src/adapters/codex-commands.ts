import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSlashCommand, CodexCapabilities } from '@l2y/shared';
import { parseSkillMarkdown } from '../skills/loader.js';
import { firstString, object, readJsonLines, stderrTail, terminate, type JsonObject } from './process.js';
import { stripLeadingAgentMention } from './prompt-builder.js';

const MAX_PROMPT_FILE_BYTES = 128 * 1024;
const MAX_PROMPT_FILES = 100;

export type CodexAppServerSpawner = (
  command: string,
  args: string[],
  options: { cwd: string; stdio: 'pipe'; env?: NodeJS.ProcessEnv },
) => ChildProcessWithoutNullStreams;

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

function parsePromptMarkdown(raw: string, fallbackSlug: string): {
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

export async function probeCodexAppServer(
  cwd: string,
  options: { spawn?: CodexAppServerSpawner; timeoutMs?: number } = {},
): Promise<Omit<CodexCapabilities, 'available' | 'commands'> & { skills: AgentSlashCommand[] }> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const child = (options.spawn ?? spawn)('codex', ['app-server'], { cwd, stdio: 'pipe' });
  const diagnostics = stderrTail(child.stderr);

  const send = (msg: JsonObject): void => {
    if (child.stdin.writable) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    }
  };

  let skillsResult: JsonObject | undefined;
  let skillsError: string | undefined;
  let configResult: JsonObject | undefined;
  const models = new Map<string, CodexCapabilities['models'][number]>();
  const cursors = new Set<string>();
  let modelRequestId = 4;
  let modelsDone = false;
  let modelsError: string | undefined;
  let defaultModel: string | undefined;
  const requestModels = (cursor?: string) => send({
    id: modelRequestId, method: 'model/list', params: { includeHidden: false, cursor },
  });
  let settled = false;

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (skillsResult && configResult) {
          modelsError = '读取 Codex 模型超时，请刷新重试';
          finish();
        } else {
          finish(new Error('codex app-server probe timed out'));
        }
      }, timeoutMs);

      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      child.once('error', (err) => finish(err));
      child.stdin.on('error', (err) => finish(err));
      child.stderr.on('error', (err) => finish(err));
      child.once('close', (code, sig) => {
        if (!settled) {
          const detail = diagnostics();
          finish(new Error(`codex app-server exited (${sig ?? code})${detail ? `: ${detail}` : ''}`));
        }
      });

      readJsonLines(
        child.stdout,
        (msg) => {
          if (msg.id === 1) {
            if (msg.error) {
              finish(new Error(firstString(object(msg.error).message, 'codex app-server initialize failed')));
              return;
            }
            send({ method: 'initialized', params: {} });
            send({ id: 2, method: 'skills/list', params: { cwds: [cwd] } });
            send({ id: 3, method: 'config/read', params: {} });
            requestModels();
            return;
          }
          if (msg.id === 2) {
            if (msg.error) {
              skillsError = firstString(object(msg.error).message, 'codex skills/list failed');
            }
            skillsResult = object(msg.result);
          } else if (msg.id === 3) {
            // The model catalog can still supply a default when config/read fails.
            configResult = msg.error ? {} : object(msg.result);
          } else if (msg.id === modelRequestId && !modelsDone) {
            const result = object(msg.result);
            if (msg.error || !Array.isArray(result.data)) {
              modelsError = firstString(object(msg.error).message, '无法读取 Codex 模型列表');
            } else {
              for (const item of result.data) {
                const row = object(item);
                const value = firstString(row.model, row.id).trim();
                if (!value || value.startsWith('-') || row.hidden === true) continue;
                if (row.isDefault === true) defaultModel = value;
                models.set(value, { value, name: firstString(row.displayName, value).trim() });
              }
              const cursor = firstString(result.nextCursor);
              if (cursor && !cursors.has(cursor)) {
                cursors.add(cursor);
                modelRequestId++;
                requestModels(cursor);
                return;
              }
            }
            modelsDone = true;
          }
          if (skillsResult && configResult && modelsDone) finish();
        },
        (err) => finish(err),
      );

      send({
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: { name: 'l2y', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        },
      });
    });
  } finally {
    await terminate(child).catch(() => {});
  }

  const dataEntries = Array.isArray(skillsResult?.data) ? skillsResult.data.map(object) : [];
  const rawSkills = Array.isArray(dataEntries[0]?.skills) ? dataEntries[0].skills.map(object) : [];
  const byName = new Map<string, AgentSlashCommand>();

  for (const skill of rawSkills) {
    if (skill.enabled === false) continue;
    const name = firstString(skill.name).trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (byName.has(key)) continue;

    const iface = object(skill.interface);
    const description = firstString(
      iface.shortDescription,
      skill.shortDescription,
      skill.description,
    ).trim();
    const source = firstString(skill.pluginId)
      ? 'codex-plugin'
      : firstString(skill.scope) === 'system'
        ? 'codex-system'
        : 'codex-skill';

    byName.set(key, {
      name,
      description,
      category: 'skill',
      trigger: '$',
      insertText: `$${name} `,
      source,
    });
  }

  const skills = Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
  const cfg = object(configResult?.config);
  return {
    skills,
    error: skillsError,
    model: firstString(cfg.model, defaultModel).trim() || undefined,
    models: Array.from(models.values()),
    modelsError,
    reasoningEffort: firstString(cfg.model_reasoning_effort).trim() || undefined,
  };
}

export async function probeCodexCapabilities(
  cwd: string,
  options: { spawn?: CodexAppServerSpawner; codexHome?: string; timeoutMs?: number } = {},
): Promise<CodexCapabilities> {
  const customPrompts = discoverCodexCustomPrompts(cwd, options.codexHome);
  const promptCommands: AgentSlashCommand[] = customPrompts.map(({ filePath: _fp, body: _body, ...cmd }) => cmd);

  try {
    const appServer = await probeCodexAppServer(cwd, {
      spawn: options.spawn,
      timeoutMs: options.timeoutMs,
    });
    const skills = appServer.error ? discoverCodexFilesystemSkills(cwd, options.codexHome) : appServer.skills;
    return {
      available: true,
      commands: [...CODEX_BUILTIN_COMMANDS, ...promptCommands, ...skills],
      error: appServer.error,
      model: appServer.model,
      models: appServer.models,
      modelsError: appServer.modelsError,
      reasoningEffort: appServer.reasoningEffort,
    };
  } catch (error) {
    const fallbackSkills = discoverCodexFilesystemSkills(cwd, options.codexHome);
    const errCode = (error as NodeJS.ErrnoException | undefined)?.code;
    const errMessage = error instanceof Error ? error.message : String(error);
    const missingBinary = errCode === 'ENOENT' || /spawn codex ENOENT/i.test(errMessage);
    if (missingBinary) {
      return {
        available: false,
        models: [],
        commands: [...CODEX_BUILTIN_COMMANDS, ...promptCommands, ...fallbackSkills],
        error: errMessage,
      };
    }
    return {
      available: true,
      models: [],
      commands: [...CODEX_BUILTIN_COMMANDS, ...promptCommands, ...fallbackSkills],
      error: errMessage,
    };
  }
}

export interface ParsedCodexCommand {
  kind: 'slash' | 'skill';
  name: string;
  args: string;
}

export function parseCodexCommandInput(rawPrompt: string): ParsedCodexCommand | undefined {
  const normalized = stripLeadingAgentMention(rawPrompt, 'codex').trim();
  const slashMatch = /^\/([a-z0-9][a-z0-9_.:-]*)(?:\s+([\s\S]*))?$/i.exec(normalized);
  if (slashMatch) {
    return {
      kind: 'slash',
      name: slashMatch[1],
      args: (slashMatch[2] ?? '').trim(),
    };
  }
  const skillMatch = /^\$([a-z0-9][a-z0-9_.:-]*)(?:\s+([\s\S]*))?$/i.exec(normalized);
  if (skillMatch) {
    return {
      kind: 'skill',
      name: skillMatch[1],
      args: (skillMatch[2] ?? '').trim(),
    };
  }
  return undefined;
}

export function buildCodexReviewArgs(
  workspace: string,
  output: string,
  rawArgs: string,
  inGitRepo: boolean,
): string[] {
  const args = ['exec', '-C', workspace, 'review', '--json', '-o', output];
  if (!inGitRepo) args.push('--skip-git-repo-check');

  const tokens = tokenizeCommandArgs(rawArgs);
  let hasTarget = false;
  let hasUncommitted = false;
  const promptParts: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--uncommitted') {
      if (!hasUncommitted) {
        args.push('--uncommitted');
        hasUncommitted = true;
      }
      hasTarget = true;
    } else if (token === '--base' && i + 1 < tokens.length) {
      args.push('--base', tokens[++i]);
      hasTarget = true;
    } else if (token.startsWith('--base=')) {
      const val = token.slice('--base='.length);
      if (val) {
        args.push('--base', val);
        hasTarget = true;
      }
    } else if (token === '--commit' && i + 1 < tokens.length) {
      args.push('--commit', tokens[++i]);
      hasTarget = true;
    } else if (token.startsWith('--commit=')) {
      const val = token.slice('--commit='.length);
      if (val) {
        args.push('--commit', val);
        hasTarget = true;
      }
    } else if (token === '--title' && i + 1 < tokens.length) {
      args.push('--title', tokens[++i]);
    } else if (token.startsWith('--title=')) {
      const val = token.slice('--title='.length);
      if (val) args.push('--title', val);
    } else {
      promptParts.push(token);
    }
  }

  const customPrompt = promptParts.join(' ').trim();
  if (!hasTarget && !customPrompt) {
    args.push('--uncommitted');
  } else if (customPrompt) {
    if (customPrompt.startsWith('-')) args.push('--');
    args.push(customPrompt);
  }
  return args;
}

export async function compactCodexThread(
  cwd: string,
  threadId: string,
  options: { spawn?: CodexAppServerSpawner; signal?: AbortSignal; timeoutMs?: number; model?: string } = {},
): Promise<{ compacted: boolean }> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const child = (options.spawn ?? spawn)('codex', ['app-server'], { cwd, stdio: 'pipe' });
  const diagnostics = stderrTail(child.stderr);

  const send = (msg: JsonObject): void => {
    if (child.stdin.writable) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    }
  };

  let settled = false;
  let compactStarted = false;

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        finish(new Error('codex thread compaction timed out'));
      }, timeoutMs);

      const onAbort = () => finish(new Error('Codex compaction cancelled'));

      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };

      if (options.signal?.aborted) {
        finish(new Error('Codex compaction cancelled'));
        return;
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });

      child.once('error', (err) => finish(err));
      child.stdin.on('error', (err) => finish(err));
      child.stderr.on('error', (err) => finish(err));
      child.once('close', (code, sig) => {
        if (!settled) {
          const detail = diagnostics();
          finish(new Error(`codex app-server exited (${sig ?? code})${detail ? `: ${detail}` : ''}`));
        }
      });

      readJsonLines(
        child.stdout,
        (msg) => {
          if (msg.id === 1) {
            if (msg.error) {
              finish(new Error(firstString(object(msg.error).message, 'codex app-server initialize failed')));
              return;
            }
            send({ method: 'initialized', params: {} });
            send({ id: 2, method: 'thread/resume', params: { threadId, cwd, model: options.model } });
            return;
          }
          if (msg.id === 2) {
            if (msg.error) {
              finish(new Error(firstString(object(msg.error).message, 'codex thread/resume failed')));
              return;
            }
            compactStarted = true;
            send({ id: 3, method: 'thread/compact/start', params: { threadId } });
            return;
          }
          if (msg.id === 3) {
            if (msg.error) {
              finish(new Error(firstString(object(msg.error).message, 'codex thread/compact/start failed')));
            }
            return;
          }

          if (!compactStarted || typeof msg.method !== 'string') return;
          const params = object(msg.params);
          if (params.threadId && params.threadId !== threadId) return;

          if (msg.method === 'thread/compacted') {
            finish();
            return;
          }
          if (msg.method === 'item/completed') {
            const item = object(params.item);
            if (item.type === 'contextCompaction') {
              finish();
            }
            return;
          }
          if (msg.method === 'turn/completed') {
            const turn = object(params.turn);
            if (turn.status === 'failed') {
              finish(new Error(firstString(object(turn.error).message, 'Codex compaction failed')));
            } else {
              finish();
            }
            return;
          }
          if (msg.method === 'error') {
            finish(new Error(firstString(object(params.error).message, params.message, 'Codex compaction failed')));
          }
        },
        (err) => finish(err),
      );

      send({
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: { name: 'l2y', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        },
      });
    });
  } finally {
    await terminate(child).catch(() => {});
  }

  return { compacted: true };
}

export function buildCodexEphemeralBtwArgs(
  workspace: string,
  output: string,
  prompt: string,
  inGitRepo: boolean,
): string[] {
  const args = ['exec', '--ephemeral', '--json', '-s', 'read-only', '-C', workspace, '-o', output];
  if (!inGitRepo) args.push('--skip-git-repo-check');
  if (prompt.startsWith('-')) args.push('--');
  return [...args, prompt];
}

export async function sampleCodexThread(options: {
  cwd: string;
  model?: string;
  threadId: string;
  prompt: string;
  onDelta: (delta: string) => void;
  spawn?: CodexAppServerSpawner;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<{ text: string; usedSample: boolean }> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const child = (options.spawn ?? spawn)('codex', ['app-server'], {
    cwd: options.cwd,
    stdio: 'pipe',
  });
  const diagnostics = stderrTail(child.stderr);

  const send = (msg: JsonObject): void => {
    if (child.stdin.writable) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    }
  };

  let settled = false;
  let sampleInFlight = false;
  let streamed = '';
  let finalText = '';
  let usedSample = false;

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        finish(new Error('codex thread sample timed out'));
      }, timeoutMs);

      const onAbort = () => {
        if (sampleInFlight) {
          send({ method: 'thread/sample/cancel', params: { requestId: 3 } });
        }
        finish(new Error('Codex side question cancelled'));
      };

      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };

      if (options.signal?.aborted) {
        finish(new Error('Codex side question cancelled'));
        return;
      }
      options.signal?.addEventListener('abort', onAbort, { once: true });

      child.once('error', (err) => finish(err));
      child.stdin.on('error', (err) => finish(err));
      child.stderr.on('error', (err) => finish(err));
      child.once('close', (code, sig) => {
        if (!settled) {
          const detail = diagnostics();
          finish(new Error(`codex app-server exited (${sig ?? code})${detail ? `: ${detail}` : ''}`));
        }
      });

      readJsonLines(
        child.stdout,
        (msg) => {
          if (msg.id === 1) {
            if (msg.error) {
              finish(new Error(firstString(object(msg.error).message, 'codex app-server initialize failed')));
              return;
            }
            send({ method: 'initialized', params: {} });
            send({ id: 2, method: 'thread/resume', params: { threadId: options.threadId, cwd: options.cwd, model: options.model } });
            return;
          }
          if (msg.id === 2) {
            if (msg.error) {
              finish(new Error(firstString(object(msg.error).message, 'codex thread/resume failed')));
              return;
            }
            const thread = object(object(msg.result).thread);
            const turns = Array.isArray(thread.turns) ? thread.turns : [];
            const latestTurnId = turns.length > 0 ? firstString(object(turns[turns.length - 1]).id) : '';
            if (!latestTurnId) {
              usedSample = false;
              finish();
              return;
            }
            sampleInFlight = true;
            send({
              id: 3,
              method: 'thread/sample',
              params: {
                threadId: options.threadId,
                expectedTurnId: latestTurnId,
                allowInProgressTurn: true,
                prompt: options.prompt,
                stream: true,
                disableMcp: true,
              },
            });
            return;
          }
          if (msg.id === 3) {
            sampleInFlight = false;
            if (msg.error) {
              finish(new Error(firstString(object(msg.error).message, 'codex thread/sample failed')));
              return;
            }
            const res = object(msg.result);
            const resultText = typeof res.text === 'string' ? res.text : '';
            if (!resultText && !streamed) {
              usedSample = false;
              finish();
              return;
            }
            if (resultText && resultText.startsWith(streamed) && resultText.length > streamed.length) {
              const tail = resultText.slice(streamed.length);
              streamed += tail;
              options.onDelta(tail);
            } else if (resultText && !streamed) {
              streamed = resultText;
              options.onDelta(resultText);
            }
            finalText = resultText || streamed;
            usedSample = true;
            finish();
            return;
          }
          if (msg.method === 'thread/sample/textDelta') {
            const params = object(msg.params);
            if (params.requestId !== undefined && params.requestId !== 3) return;
            const delta = typeof params.delta === 'string' ? params.delta : '';
            if (delta) {
              streamed += delta;
              options.onDelta(delta);
            }
          }
        },
        (err) => finish(err),
      );

      send({
        id: 1,
        method: 'initialize',
        params: {
          clientInfo: { name: 'l2y', version: '0.1.0' },
          capabilities: { experimentalApi: true },
        },
      });
    });
  } finally {
    await terminate(child).catch(() => {});
  }

  return { text: finalText, usedSample };
}
