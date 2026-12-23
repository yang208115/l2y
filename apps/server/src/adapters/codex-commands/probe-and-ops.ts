import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { CodexReasoningEffortSchema, type AgentSlashCommand, type CodexCapabilities } from '@l2y/shared';
import { firstString, object, readJsonLines, stderrTail, terminate, type JsonObject } from '../process.js';
import { stripLeadingAgentMention } from '../prompt-builder.js';
import {
  CODEX_BUILTIN_COMMANDS,
  discoverCodexCustomPrompts,
  discoverCodexFilesystemSkills,
  tokenizeCommandArgs,
} from './prompts-and-skills.js';

export type CodexAppServerSpawner = (
  command: string,
  args: string[],
  options: { cwd: string; stdio: 'pipe'; env?: NodeJS.ProcessEnv },
) => ChildProcessWithoutNullStreams;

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
                const efforts = new Set<string>();
                if (Array.isArray(row.supportedReasoningEfforts)) {
                  for (const option of row.supportedReasoningEfforts) {
                    const effort = CodexReasoningEffortSchema.safeParse(object(option).reasoningEffort ?? option);
                    if (effort.success) efforts.add(effort.data);
                  }
                }
                const defaultEffort = CodexReasoningEffortSchema.safeParse(row.defaultReasoningEffort);
                models.set(value, {
                  value,
                  name: firstString(row.displayName, value).trim(),
                  ...(efforts.size ? { supportedReasoningEfforts: [...efforts] } : {}),
                  ...(defaultEffort.success ? { defaultReasoningEffort: defaultEffort.data } : {}),
                });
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

interface CodexThreadOptions {
  spawn?: CodexAppServerSpawner;
  signal?: AbortSignal;
  timeoutMs?: number;
  model?: string;
  reasoningEffort?: string;
}

function resumeParams(cwd: string, threadId: string, options: CodexThreadOptions) {
  return {
    threadId, cwd, model: options.model,
    config: options.reasoningEffort ? { model_reasoning_effort: options.reasoningEffort } : undefined,
  };
}

export async function compactCodexThread(
  cwd: string,
  threadId: string,
  options: CodexThreadOptions = {},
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
            send({ id: 2, method: 'thread/resume', params: resumeParams(cwd, threadId, options) });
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

export async function sampleCodexThread(options: CodexThreadOptions & {
  cwd: string;
  threadId: string;
  prompt: string;
  onDelta: (delta: string) => void;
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
            send({ id: 2, method: 'thread/resume', params: resumeParams(options.cwd, options.threadId, options) });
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
