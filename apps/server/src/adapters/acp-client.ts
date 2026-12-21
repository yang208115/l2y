import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  addTokenUsage,
  normalizeAgyTurnUsage,
  tokenUsageEquals,
  truncateToolOutput,
  type AgentSlashCommand,
  type AgyModelOption,
  type AgyThoughtLevelOption,
  type AskQuestionItem,
  type AskQuestionPrompt,
  type PlanStep,
  type PlanStepStatus,
  type TokenUsage,
} from '@l2y/shared';
import { firstString, object, readJsonLines, stderrTail, terminate, type JsonObject } from './process.js';
import { BTW_SYSTEM_INSTRUCTION } from './prompt-builder.js';
import type { AdapterRunContext } from './types.js';

export const DEFAULT_ACP_PROGRESS_PROMPT =
  'During multi-step tasks, communicate brief visible progress updates alongside your tool calls: before your first substantial tool action write one concise sentence explaining what you are about to inspect or do, and after meaningful findings, status checks, or phase transitions write one or two concise sentences stating what you observed (such as key log milestones) and what comes next. When update_steps is available, keep the checklist updated during long-running commands or builds. Match the user\'s language, keep updates brief without narrating every trivial call, and continue executing immediately after each update.';

export interface AcpOptions {
  mode?: string;
  sandbox?: boolean;
  model?: string;
  thoughtLevel?: string;
  systemPromptAppend?: string | false;
  commandsWaitMs?: number;
  getConfig?: () => { model?: string; thoughtLevel?: string };
  onAvailableCommands?: (commands: AgentSlashCommand[]) => void;
  onRawMessage?: (
    message: JsonObject,
    meta: { sessionId?: string; method?: string; sessionUpdate?: string },
  ) => void;
  spawn?: (command: string, args: string[], options: { cwd: string; stdio: 'pipe' }) => ChildProcessWithoutNullStreams;
}

export interface AcpProbeResult {
  defaultModel?: string;
  defaultThoughtLevel?: string;
  models: AgyModelOption[];
  commands: AgentSlashCommand[];
}

const AGY_BUILTIN_COMMAND_NAMES = new Set([
  'goal',
  'compact',
  'schedule',
  'browser',
  'plan',
  'grill-me',
  'teamwork',
  'learn',
  'boost',
  'usage',
  'help',
  'clear',
  'new',
  'review',
  'init',
  'btw',
  'artifact',
  'agents',
  'add-dir',
  'changelog',
  'model',
  'status',
  'diff',
  'mcp',
]);

const AGY_ZERO_ARG_COMMAND_NAMES = new Set([
  'usage',
  'status',
  'diff',
  'changelog',
  'clear',
  'new',
  'agents',
  'artifact',
]);

export const AGY_BTW_COMMAND: AgentSlashCommand = {
  name: 'btw',
  description: 'Ask a side question without interrupting the current task',
  category: 'builtin',
  trigger: '/',
  insertText: '/btw ',
  inputHint: '<question>',
  source: 'l2y-btw',
};

export function ensureAgyBtwCommand(commands: readonly AgentSlashCommand[]): AgentSlashCommand[] {
  if (commands.some((cmd) => cmd.name.toLowerCase() === 'btw')) {
    return [...commands];
  }
  const builtins = [AGY_BTW_COMMAND, ...commands.filter((cmd) => cmd.category === 'builtin')];
  builtins.sort((a, b) => a.name.localeCompare(b.name));
  const others = commands.filter((cmd) => cmd.category !== 'builtin');
  return [...builtins, ...others];
}

export function parseAcpAvailableCommands(rawCommands: unknown): AgentSlashCommand[] {
  if (!Array.isArray(rawCommands)) return [];
  const seen = new Set<string>();
  const builtins: AgentSlashCommand[] = [];
  const skills: AgentSlashCommand[] = [];

  for (const entry of rawCommands) {
    const item = object(entry);
    const rawName = firstString(item.name).trim().replace(/^\/+/, '');
    if (!rawName) continue;
    const key = rawName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const description = firstString(item.description).trim();
    const inputHint = firstString(object(item.input).hint).trim() || undefined;
    const isBuiltin = AGY_BUILTIN_COMMAND_NAMES.has(key);
    const isZeroArg = AGY_ZERO_ARG_COMMAND_NAMES.has(key) && !inputHint;
    const cmd: AgentSlashCommand = {
      name: rawName,
      description,
      category: isBuiltin ? 'builtin' : 'skill',
      trigger: '/',
      insertText: isZeroArg ? `/${rawName}` : `/${rawName} `,
      ...(inputHint ? { inputHint } : {}),
      source: 'agy-acp',
    };
    if (isBuiltin) builtins.push(cmd);
    else skills.push(cmd);
  }

  builtins.sort((a, b) => a.name.localeCompare(b.name));
  skills.sort((a, b) => a.name.localeCompare(b.name));
  return [...builtins, ...skills];
}

class RpcError extends Error {}

interface PendingCall {
  method: string;
  resolve: (result: JsonObject) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

type RpcId = number | string;

function optionId(options: JsonObject[], approved: boolean): string {
  const kinds = approved ? ['allow_once', 'allow'] : ['reject_once', 'deny_once', 'reject', 'deny'];
  for (const kind of kinds) {
    const option = options.find((item) => item.kind === kind);
    if (option) return firstString(option.optionId);
  }
  // A single Web approval must never grant persistent access.
  const fallback = options.find((item) => !item.kind && kinds.includes(firstString(item.optionId)));
  return firstString(fallback?.optionId);
}

const DEFAULT_THOUGHT_LABELS: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra',
  max: 'Max',
};
const CANONICAL_THOUGHT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

function extractAcpModels(sessionResult: JsonObject): Omit<AcpProbeResult, 'commands'> {
  const configList = Array.isArray(sessionResult.configOptions)
    ? sessionResult.configOptions.map(object)
    : [];
  const modelConfig = configList.find((item) => item.id === 'model' || item.category === 'model');
  const thoughtConfig = configList.find(
    (item) => item.id === 'thought_level' || item.category === 'thought_level',
  );

  const rawModelsObj = object(sessionResult.models);
  const availableModels = Array.isArray(rawModelsObj.availableModels)
    ? rawModelsObj.availableModels.map(object)
    : [];
  const availableIds = new Set(
    availableModels.map((item) => firstString(item.modelId)).filter(Boolean),
  );

  const thoughtLabels: Record<string, string> = { ...DEFAULT_THOUGHT_LABELS };
  const currentThoughtOptions: AgyThoughtLevelOption[] = [];
  if (thoughtConfig && Array.isArray(thoughtConfig.options)) {
    for (const rawOpt of thoughtConfig.options) {
      const opt = object(rawOpt);
      const value = firstString(opt.value);
      const name = firstString(opt.name, thoughtLabels[value], value);
      if (value) {
        thoughtLabels[value] = name;
        currentThoughtOptions.push({ value, name });
      }
    }
  }

  const defaultModel = firstString(modelConfig?.currentValue) || undefined;
  const defaultThoughtLevel = firstString(thoughtConfig?.currentValue) || undefined;

  if (modelConfig && Array.isArray(modelConfig.options) && modelConfig.options.length > 0) {
    const models: AgyModelOption[] = [];
    for (const rawOpt of modelConfig.options) {
      const opt = object(rawOpt);
      const value = firstString(opt.value);
      const name = firstString(opt.name, value);
      if (!value) continue;

      let thoughtLevels: AgyThoughtLevelOption[];
      if (value === defaultModel && currentThoughtOptions.length > 0) {
        thoughtLevels = currentThoughtOptions;
      } else {
        const inferred = CANONICAL_THOUGHT_ORDER.filter((level) =>
          availableIds.has(`${value}-${level}`),
        );
        thoughtLevels = inferred.map((level) => ({
          value: level,
          name: thoughtLabels[level] ?? level,
        }));
      }
      models.push({ value, name, thoughtLevels });
    }
    return { defaultModel, defaultThoughtLevel, models };
  }

  const fallbackModels: AgyModelOption[] = availableModels
    .map((item): AgyModelOption | null => {
      const value = firstString(item.modelId);
      const name = firstString(item.name, value);
      return value ? { value, name, thoughtLevels: [] } : null;
    })
    .filter((item): item is AgyModelOption => item !== null);

  return {
    defaultModel: firstString(rawModelsObj.currentModelId) || fallbackModels[0]?.value,
    defaultThoughtLevel,
    models: fallbackModels,
  };
}

function supportedThoughtValues(configOptions: JsonObject[] | undefined): Set<string> | undefined {
  if (!configOptions) return undefined;
  const thoughtConfig = configOptions.find(
    (item) => item.id === 'thought_level' || item.category === 'thought_level',
  );
  if (!thoughtConfig || !Array.isArray(thoughtConfig.options)) return undefined;
  return new Set(
    thoughtConfig.options.map((raw) => firstString(object(raw).value)).filter(Boolean),
  );
}

function extractAskQuestions(update: JsonObject, fallbackId: string): AskQuestionPrompt | null {
  const raw = object(update.rawInput ?? update.args);
  let rawQuestions: unknown = raw.questions;
  if (typeof rawQuestions === 'string') {
    try {
      rawQuestions = JSON.parse(rawQuestions);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(rawQuestions)) return null;

  const questions: AskQuestionItem[] = [];
  for (const entry of rawQuestions) {
    const item = object(entry);
    const question = firstString(item.question).trim();
    const options = Array.isArray(item.options)
      ? item.options
          .filter((opt): opt is string => typeof opt === 'string')
          .map((opt) => opt.trim())
          .filter(Boolean)
      : [];
    if (!question || options.length === 0) continue;
    questions.push({
      question,
      options,
      isMultiSelect: Boolean(item.is_multi_select ?? item.isMultiSelect),
    });
  }

  if (questions.length === 0) return null;
  return {
    toolCallId: fallbackId || 'ask_question',
    questions,
  };
}

const VALID_STEP_STATUSES = new Set<PlanStepStatus>(['pending', 'in_progress', 'done', 'skipped', 'failed']);

function extractPlanSteps(update: JsonObject): PlanStep[] | null {
  const raw = object(update.rawInput ?? update.args);
  let rawSteps: unknown = raw.steps;
  if (typeof rawSteps === 'string') {
    try {
      rawSteps = JSON.parse(rawSteps);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(rawSteps)) return null;

  const steps: PlanStep[] = [];
  for (const entry of rawSteps) {
    const item = object(entry);
    const title = firstString(item.title).trim();
    const status = firstString(item.status) as PlanStepStatus;
    if (!title || !VALID_STEP_STATUSES.has(status)) continue;
    steps.push({ title, status });
  }
  return steps.length > 0 ? steps : null;
}

function extractExitPlan(update: JsonObject): string {
  const rawInput = object(update.rawInput);
  if (typeof rawInput.plan === 'string') return rawInput.plan;
  const args = object(update.args);
  if (typeof args.plan === 'string') return args.plan;
  return '';
}

function formatDiffPreview(item: JsonObject): string {
  const filePath = firstString(item.path, 'file');
  const oldLines = typeof item.oldText === 'string' && item.oldText ? item.oldText.split(/\r?\n/) : [];
  const newLines = typeof item.newText === 'string' && item.newText ? item.newText.split(/\r?\n/) : [];
  const diffLines: string[] = [`--- ${filePath}`];
  const maxLines = 20;
  let count = 0;

  for (const line of oldLines) {
    if (count >= maxLines) break;
    diffLines.push(`- ${line}`);
    count++;
  }
  for (const line of newLines) {
    if (count >= maxLines) break;
    diffLines.push(`+ ${line}`);
    count++;
  }
  const omitted = oldLines.length + newLines.length - count;
  if (omitted > 0) {
    diffLines.push(`... (${omitted} more lines)`);
  }
  return diffLines.join('\n');
}

function extractToolOutput(update: JsonObject): string {
  if (typeof update.rawOutput === 'string' && update.rawOutput.trim()) {
    return update.rawOutput;
  }
  if (update.rawOutput && typeof update.rawOutput === 'object' && !Array.isArray(update.rawOutput)) {
    const raw = update.rawOutput as JsonObject;
    const direct = firstString(raw.output, raw.text, raw.result, raw.message, raw.error);
    if (direct) return direct;
    const stdout = typeof raw.stdout === 'string' ? raw.stdout : '';
    const stderr = typeof raw.stderr === 'string' ? raw.stderr : '';
    const combined = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n');
    if (combined) return combined;
  }
  if (Array.isArray(update.content)) {
    const parts: string[] = [];
    for (const rawItem of update.content) {
      const item = object(rawItem);
      if (item.type === 'content') {
        const inner = object(item.content);
        if (inner.type === 'text' && typeof inner.text === 'string' && inner.text.trim()) {
          parts.push(inner.text);
        }
      } else if (item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
        parts.push(item.text);
      } else if (item.type === 'diff') {
        parts.push(formatDiffPreview(item));
      }
    }
    if (parts.length > 0) return parts.join('\n');
  }
  return '';
}

export async function probeAcpModels(cwd: string, options: AcpOptions = {}): Promise<AcpProbeResult> {
  const client = new AcpClient(
    {
      task: {
        id: 'probe',
        roomId: 'probe',
        agent: 'agy',
        workspacePath: cwd,
        prompt: '',
        inputArtifactIds: [],
        status: 'running',
        round: 0,
        outputArtifactIds: [],
        startedAt: Date.now(),
      },
      emit: () => {},
      requestApproval: async () => false,
      signal: new AbortController().signal,
    },
    options,
  );
  return client.probe(cwd);
}

export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly diagnostics: () => string;
  private readonly pending = new Map<number, PendingCall>();
  private readonly permissions = new Set<RpcId>();
  private readonly tools = new Map<string, string>();
  private readonly emittedQuestions = new Set<string>();
  private readonly emittedPlanExits = new Map<string, string>();
  private readonly finishedTools = new Set<string>();
  private readonly activePrompts = new Set<Promise<void>>();
  private nextId = 1;
  private closing?: Promise<void>;
  private cancelled = false;
  private sessionId = '';
  private lastTextMessageId = '';
  private reply = '';
  private mode = 'default';
  private sessionConfigOptions?: JsonObject[];
  private supportsSystemPromptAppend = false;
  private sessionReady = false;
  private readyResolve?: () => void;
  private readyPromise: Promise<void>;
  private steeredCount = 0;
  private anyPromptCompleted = false;
  private lastStopReason?: string;
  private promptFatalError?: Error;
  private settledUsage?: TokenUsage;
  private inFlightTurnUsage?: TokenUsage;
  private latestContextUsed?: number;
  private latestContextSize?: number;
  private lastEmittedUsage?: TokenUsage;
  private availableCommands: AgentSlashCommand[] = [];
  private commandsReceived = false;
  private commandsResolve?: () => void;
  private commandsPromise: Promise<void>;
  private deniedPermissionTools: string[] = [];
  private receivedTextAfterDeny = false;

  constructor(
    private readonly ctx: Pick<AdapterRunContext, 'task' | 'emit' | 'requestApproval' | 'signal' | 'telemetry'>,
    private readonly options: AcpOptions = {},
  ) {
    this.readyPromise = new Promise<void>((resolve) => {
      this.readyResolve = resolve;
    });
    this.commandsPromise = new Promise<void>((resolve) => {
      this.commandsResolve = resolve;
    });
    const args = ['acp', '--stdio'];
    if (options.sandbox) args.push('--sandbox');
    this.child = (options.spawn ?? spawn)('agy', args, { cwd: ctx.task.workspacePath, stdio: 'pipe' });
    this.diagnostics = stderrTail(this.child.stderr);
    const fail = (error: Error) => { void this.close(error); };
    this.child.on('error', fail);
    this.child.stdin.on('error', fail);
    this.child.stderr.on('error', fail);
    readJsonLines(this.child.stdout, (message) => this.dispatch(message), fail);
    this.child.stdout.once('end', () => {
      if (this.pending.size) fail(new Error('Unexpected EOF on agy acp stdout'));
    });
    this.child.once('close', (code, signal) => fail(new Error(`agy acp exited (${signal ?? code})`)));
  }

  private send(message: JsonObject): void {
    if (!this.closing && this.child.stdin.writable) {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    }
  }

  private call(method: string, params: JsonObject): Promise<JsonObject> {
    if (this.closing || !this.child.stdin.writable) throw new Error('ACP connection closed');
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = method === 'session/prompt' ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP ${method} timed out`));
      }, 35_000);
      this.pending.set(id, { method, resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  private async openSession(requireExistingSession: boolean): Promise<string> {
    const { workspacePath: cwd, externalSessionId } = this.ctx.task;
    const appendPrompt = this.options.systemPromptAppend === false
      ? undefined
      : (this.options.systemPromptAppend ?? DEFAULT_ACP_PROGRESS_PROMPT).trim() || undefined;
    const params: JsonObject = {
      cwd,
      mcpServers: [],
      ...(this.supportsSystemPromptAppend && appendPrompt
        ? { _meta: { antigravity: { systemPrompt: { append: appendPrompt } } } }
        : {}),
    };
    if (externalSessionId) {
      for (const method of ['session/resume', 'session/load']) {
        try {
          const result = await this.call(method, { ...params, sessionId: externalSessionId });
          const sessionId = firstString(result.sessionId, externalSessionId);
          if (requireExistingSession && sessionId !== externalSessionId) {
            throw new Error(`ACP ${method} returned a different session than ${externalSessionId}`);
          }
          if (Array.isArray(result.configOptions)) {
            this.sessionConfigOptions = result.configOptions.map(object);
          }
          return sessionId;
        } catch (error) {
          // Only a server rejection is recoverable on the same connection.
          if (!(error instanceof RpcError)) throw error;
          if (requireExistingSession && method === 'session/load') {
            throw new Error(`Failed to restore ACP session ${externalSessionId}: ${error.message}`, { cause: error });
          }
        }
      }
    } else if (requireExistingSession) {
      throw new Error('An existing ACP session is required');
    }
    const session = await this.call('session/new', params);
    const id = firstString(session.sessionId);
    if (!id) throw new Error('ACP session/new returned no sessionId');
    if (Array.isArray(session.configOptions)) {
      this.sessionConfigOptions = session.configOptions.map(object);
    }
    return id;
  }

  async probe(cwd: string): Promise<AcpProbeResult> {
    try {
      await this.call('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'l2y', version: '0.1.0' },
      });
      const session = await this.call('session/new', { cwd, mcpServers: [] });
      const sid = firstString(session.sessionId);
      if (sid) this.sessionId = sid;
      const waitMs = this.options.commandsWaitMs ?? 500;
      if (!this.commandsReceived && waitMs > 0) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            this.commandsPromise,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, waitMs);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      if (sid) {
        await this.call('session/close', { sessionId: sid }).catch(() => {});
      }
      return {
        ...extractAcpModels(session),
        commands: this.availableCommands,
      };
    } catch (error) {
      const detail = this.diagnostics();
      if (!detail) throw error;
      throw new Error(`${error instanceof Error ? error.message : error}: ${detail}`, { cause: error });
    } finally {
      await this.close();
    }
  }

  private async applyConfiguredOptions(sessionId: string): Promise<void> {
    const config = this.options.getConfig?.() ?? {
      model: this.options.model,
      thoughtLevel: this.options.thoughtLevel,
    };
    if (config.model) {
      const res = await this.call('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: config.model,
      });
      if (Array.isArray(res.configOptions)) {
        this.sessionConfigOptions = res.configOptions.map(object);
      }
    }
    if (config.thoughtLevel) {
      const supported = supportedThoughtValues(this.sessionConfigOptions);
      if (!supported || supported.has(config.thoughtLevel)) {
        await this.call('session/set_config_option', {
          sessionId,
          configId: 'thought_level',
          value: config.thoughtLevel,
        });
      }
    }
  }

  async runSideQuestion(options: {
    cwd: string;
    externalSessionId?: string;
    nativePrompt: string;
    fallbackPrompt: string;
  }): Promise<string> {
    let openedSessionId = '';
    try {
      const initResult = await this.call('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'l2y', version: '0.1.0' },
      });
      const caps = object(initResult.agentCapabilities);
      const agyMeta = object(object(caps._meta).antigravity);
      this.supportsSystemPromptAppend = object(agyMeta.systemPrompt).append === true;
      const sessionCaps = object(caps.sessionCapabilities ?? caps.session_capabilities);
      const supportsFork = 'fork' in sessionCaps;

      const metaField = this.supportsSystemPromptAppend
        ? { _meta: { antigravity: { systemPrompt: { append: BTW_SYSTEM_INSTRUCTION } } } }
        : {};

      let forked = false;
      if (options.externalSessionId && supportsFork) {
        try {
          const forkRes = await this.call('session/fork', {
            sessionId: options.externalSessionId,
            cwd: options.cwd,
            mcpServers: [],
            ...metaField,
          });
          const forkId = firstString(forkRes.sessionId);
          if (forkId) {
            openedSessionId = forkId;
            this.sessionId = forkId;
            if (Array.isArray(forkRes.configOptions)) {
              this.sessionConfigOptions = forkRes.configOptions.map(object);
            }
            forked = true;
          }
        } catch (error) {
          if (!(error instanceof RpcError)) throw error;
        }
      }

      if (!forked) {
        const session = await this.call('session/new', {
          cwd: options.cwd,
          mcpServers: [],
          ...metaField,
        });
        const sid = firstString(session.sessionId);
        if (!sid) throw new Error('ACP session/new returned no sessionId');
        openedSessionId = sid;
        this.sessionId = sid;
        if (Array.isArray(session.configOptions)) {
          this.sessionConfigOptions = session.configOptions.map(object);
        }
      }

      await this.applyConfiguredOptions(this.sessionId);

      const promptText = forked ? options.nativePrompt : options.fallbackPrompt;
      this.deniedPermissionTools = [];
      this.receivedTextAfterDeny = false;
      await this.call('session/prompt', {
        sessionId: this.sessionId,
        prompt: [{ type: 'text', text: promptText }],
      });

      // If the agent attempted a permission-gated tool (e.g. run_command or edit_file),
      // auto-denial causes agy --acp to terminate the turn right after its pre-tool teaser
      // with zero post-deny message chunks. Recover automatically in the same forked session.
      if (
        !this.cancelled
        && this.deniedPermissionTools.length > 0
        && !this.receivedTextAfterDeny
      ) {
        const blockedTools = [...new Set(this.deniedPermissionTools)].join(', ');
        this.deniedPermissionTools = [];
        this.receivedTextAfterDeny = false;
        if (this.reply.trim() && !this.lastTextMessageId) {
          this.lastTextMessageId = '__btw_pre_recovery__';
        }
        await this.call('session/prompt', {
          sessionId: this.sessionId,
          prompt: [
            {
              type: 'text',
              text: `[System notice: Tool call (${blockedTools}) was blocked because /btw Side Questions run in strict no-shell, read-only mode. Do NOT call run_command, write_file, edit_file, or subagents. Now complete your full answer to the user's side question directly using the conversation context, live main-task snapshot, or read_file only.]`,
            },
          ],
        });
      }

      if (this.cancelled) throw new Error('ACP side question cancelled');
      return this.reply;
    } catch (error) {
      if (this.cancelled) throw new Error('ACP side question cancelled', { cause: error });
      const detail = this.diagnostics();
      if (!detail) throw error;
      throw new Error(`${error instanceof Error ? error.message : error}: ${detail}`, { cause: error });
    } finally {
      if (openedSessionId && !this.closing && this.child.stdin.writable) {
        try {
          await this.call('session/close', { sessionId: openedSessionId });
        } catch {
          // Ignore close errors if peer already exited or rejected session/close.
        }
      }
      await this.close();
    }
  }

  async run(text: string, { requireExistingSession = false } = {}): Promise<string | undefined> {
    try {
      const initResult = await this.call('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'l2y', version: '0.1.0' },
      });
      const agyMeta = object(object(object(initResult.agentCapabilities)._meta).antigravity);
      this.supportsSystemPromptAppend = object(agyMeta.systemPrompt).append === true;
      this.sessionId = await this.openSession(requireExistingSession);
      const sessionId = this.sessionId;
      this.ctx.emit({ type: 'session_bound', externalSessionId: sessionId });
      // agy resets the mode on resume, even if the session used this mode before.
      this.mode = this.options.mode || 'accept-edits';
      await this.call('session/set_mode', { sessionId, modeId: this.mode });

      await this.applyConfiguredOptions(sessionId);

      const modelConfig = this.sessionConfigOptions?.find(
        (item) => item.id === 'model' || item.category === 'model',
      );
      if (modelConfig) {
        const val = firstString(modelConfig.currentValue);
        const optName = Array.isArray(modelConfig.options)
          ? firstString(modelConfig.options.map(object).find((o) => firstString(o.value) === val)?.name)
          : '';
        const modelLabel = optName || val;
        if (modelLabel) {
          this.ctx.telemetry?.setModel(modelLabel, 'google');
        }
      }

      this.ctx.telemetry?.markRequestStart();
      const initialRpc = this.call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      let trackedInitial!: Promise<void>;
      trackedInitial = initialRpc
        .then((result) => {
          const stopReason = firstString(result.stopReason);
          this.lastStopReason = stopReason || this.lastStopReason;
          if (stopReason !== 'cancelled') {
            this.anyPromptCompleted = true;
          }
        })
        .catch((err) => {
          if (!this.cancelled) {
            this.promptFatalError ??= err instanceof Error ? err : new Error(String(err));
          }
        })
        .finally(() => {
          this.activePrompts.delete(trackedInitial);
        });
      this.activePrompts.add(trackedInitial);
      this.sessionReady = true;
      this.readyResolve?.();

      while (this.activePrompts.size > 0) {
        await Promise.allSettled([...this.activePrompts]);
      }
      this.sessionReady = false;

      if (this.cancelled) return undefined;
      if (this.promptFatalError) throw this.promptFatalError;
      if (!this.anyPromptCompleted && this.lastStopReason === 'cancelled') {
        throw new Error('ACP turn cancelled');
      }
      return this.reply;
    } catch (error) {
      if (this.cancelled) return undefined;
      const detail = this.diagnostics();
      if (!detail) throw error;
      throw new Error(`${error instanceof Error ? error.message : error}: ${detail}`, { cause: error });
    } finally {
      this.sessionReady = false;
      this.readyResolve?.();
      await this.close();
    }
  }

  async steer(text: string): Promise<{ steered: boolean; reason?: string }> {
    if (this.closing || this.cancelled) {
      return { steered: false, reason: 'ACP session is already closing.' };
    }
    if (this.permissions.size > 0) {
      return { steered: false, reason: '当前任务正在等待工具审批，请先处理审批后再引导当前任务。' };
    }
    if (this.emittedQuestions.size > 0) {
      return { steered: false, reason: '当前任务正在等待你回答提问，请先回复提问。' };
    }

    if (!this.sessionReady) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.readyPromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 5000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    if (!this.sessionReady || !this.sessionId || this.closing || this.cancelled) {
      return { steered: false, reason: 'ACP session is not ready for steering.' };
    }
    if (this.permissions.size > 0) {
      return { steered: false, reason: '当前任务正在等待工具审批，请先处理审批后再引导当前任务。' };
    }
    if (this.emittedQuestions.size > 0) {
      return { steered: false, reason: '当前任务正在等待你回答提问，请先回复提问。' };
    }

    this.steeredCount++;
    let accepted = false;
    const rpcPromise = this.call('session/prompt', {
      sessionId: this.sessionId,
      prompt: [{ type: 'text', text }],
    });
    let tracked!: Promise<void>;
    tracked = rpcPromise
      .then((result) => {
        const stopReason = firstString(result.stopReason);
        this.lastStopReason = stopReason || this.lastStopReason;
        if (stopReason !== 'cancelled') {
          this.anyPromptCompleted = true;
        }
      })
      .catch((err) => {
        if (!this.cancelled && accepted) {
          this.promptFatalError ??= err instanceof Error ? err : new Error(String(err));
        }
      })
      .finally(() => {
        this.activePrompts.delete(tracked);
      });
    this.activePrompts.add(tracked);

    let ackTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        rpcPromise.then(() => 'resolved' as const),
        new Promise<'in_flight'>((resolve) => {
          ackTimer = setTimeout(() => resolve('in_flight'), 150);
        }),
      ]);
      accepted = true;
      return { steered: true };
    } catch (error) {
      this.steeredCount = Math.max(0, this.steeredCount - 1);
      return {
        steered: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (ackTimer) clearTimeout(ackTimer);
    }
  }

  private dispatch(message: JsonObject): void {
    if (this.closing || message.jsonrpc !== '2.0') return;
    const { id, method } = message;
    const params = object(message.params);
    const methodName = typeof method === 'string' ? method : undefined;
    const sessionUpdate = methodName === 'session/update'
      ? firstString(object(params.update).sessionUpdate) || undefined
      : undefined;
    const sid = this.sessionId
      || firstString(params.sessionId, object(message.result).sessionId)
      || undefined;
    try {
      this.options.onRawMessage?.(message, {
        sessionId: sid,
        method: methodName,
        sessionUpdate,
      });
    } catch {
      // Raw ACP persistence must never interrupt live streaming.
    }
    if (typeof method === 'string') {
      if (typeof id === 'string' || typeof id === 'number') {
        if (method === 'session/request_permission') {
          // Keep dispatching other RPCs while the browser waits for a decision.
          void this.permission(id, params);
        } else {
          this.send({ id, error: { code: -32601, message: 'Method not found' } });
        }
      } else if (
        method === 'session/update' &&
        ((sessionUpdate === 'available_commands_update' &&
          (!this.sessionId || !params.sessionId || this.sessionId === params.sessionId)) ||
          (this.sessionId && (!params.sessionId || this.sessionId === params.sessionId)))
      ) {
        this.update(object(params.update));
      }
      return;
    }

    if (typeof id !== 'number') return;
    const call = this.pending.get(id);
    if (!call) return;
    clearTimeout(call.timer);
    this.pending.delete(id);
    if (message.error) {
      const { code, message: reason } = object(message.error);
      call.reject(new RpcError(`ACP RPC error ${code}: ${reason}`));
    } else if ('result' in message) {
      const result = object(message.result);
      if (call.method === 'session/prompt') {
        try {
          this.settlePromptUsage(result);
        } catch (error) {
          // This call is no longer pending. A local failure is fatal even before steer acknowledgement.
          const failure = error instanceof Error ? error : new Error(String(error));
          this.promptFatalError ??= failure;
          call.reject(failure);
          void this.close(failure);
          return;
        }
      }
      call.resolve(result);
    } else {
      call.reject(new Error('Invalid ACP response'));
    }
  }

  private emitUsage(): void {
    const base =
      this.settledUsage && this.inFlightTurnUsage
        ? addTokenUsage(this.settledUsage, this.inFlightTurnUsage)
        : (this.settledUsage ?? this.inFlightTurnUsage);
    if (!base) return;
    const usage: TokenUsage = {
      ...base,
      ...(this.latestContextUsed !== undefined ? { contextUsed: this.latestContextUsed } : {}),
      ...(this.latestContextSize !== undefined ? { contextSize: this.latestContextSize } : {}),
    };
    if (tokenUsageEquals(usage, this.lastEmittedUsage)) return;
    this.lastEmittedUsage = usage;
    this.ctx.emit({ type: 'usage_updated', usage });
  }

  private settlePromptUsage(result: JsonObject): void {
    const parsed = normalizeAgyTurnUsage(result.usage, {
      used: this.latestContextUsed,
      size: this.latestContextSize,
    });
    if (!parsed) return;
    this.settledUsage = this.settledUsage ? addTokenUsage(this.settledUsage, parsed) : parsed;
    this.inFlightTurnUsage = undefined;
    this.emitUsage();
  }

  private handleExitPlanMode(update: JsonObject, toolCallId: string, toolName: string, rawName: string): boolean {
    if (
      toolName !== 'exit_plan_mode' &&
      rawName !== 'exit_plan_mode' &&
      !(toolCallId && this.emittedPlanExits.has(toolCallId))
    ) {
      return false;
    }
    const id = toolCallId || `plan_exit_${this.emittedPlanExits.size + 1}`;
    const plan = extractExitPlan(update);
    const prev = this.emittedPlanExits.get(id);
    if (prev === undefined || (plan && plan !== prev)) {
      this.emittedPlanExits.set(id, plan);
      this.ctx.emit({ type: 'plan_exited', toolCallId: id, plan });
    }
    return true;
  }

  private update(update: JsonObject): void {
    const toolCallId = firstString(update.toolCallId);
    const toolName = firstString(update.name, this.tools.get(toolCallId), update.title, update.kind, 'tool');
    switch (update.sessionUpdate) {
      case 'available_commands_update': {
        this.availableCommands = parseAcpAvailableCommands(update.availableCommands);
        this.commandsReceived = true;
        this.commandsResolve?.();
        this.options.onAvailableCommands?.(this.availableCommands);
        break;
      }
      case 'current_mode_update':
        this.mode = firstString(update.currentModeId, this.mode);
        break;
      case 'usage_update': {
        if (typeof update.used === 'number' && Number.isFinite(update.used) && update.used > 0) {
          this.latestContextUsed = Math.round(update.used);
        }
        if (typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0) {
          this.latestContextSize = Math.round(update.size);
        }
        const turnUsage = object(object(update._meta).antigravity).turnUsage;
        const parsed = normalizeAgyTurnUsage(turnUsage, {
          used: update.used,
          size: update.size,
        });
        if (parsed) {
          if (this.inFlightTurnUsage && parsed.totalTokens < this.inFlightTurnUsage.totalTokens) {
            this.settledUsage = this.settledUsage
              ? addTokenUsage(this.settledUsage, this.inFlightTurnUsage)
              : this.inFlightTurnUsage;
          }
          this.inFlightTurnUsage = parsed;
          this.emitUsage();
        }
        break;
      }
      case 'agent_thought_chunk': {
        const { text } = object(update.content);
        if (typeof text === 'string' && text) {
          this.ctx.emit({ type: 'reasoning_delta', delta: text });
        }
        break;
      }
      case 'agent_message_chunk': {
        const { text } = object(update.content);
        if (typeof text === 'string' && text) {
          if (this.deniedPermissionTools.length > 0) {
            this.receivedTextAfterDeny = true;
          }
          const messageId = firstString(update.messageId);
          const newSegment = Boolean(
            messageId && this.lastTextMessageId && messageId !== this.lastTextMessageId,
          );
          if (messageId) {
            this.lastTextMessageId = messageId;
          }
          this.reply += text;
          this.ctx.emit({
            type: 'text_delta',
            delta: text,
            ...(newSegment ? { newSegment: true } : {}),
          });
        }
        break;
      }
      case 'tool_call': {
        const rawName = firstString(update.name);
        if (toolName === 'ask_question' || rawName === 'ask_question') {
          const prompt = extractAskQuestions(update, toolCallId);
          if (prompt && !this.emittedQuestions.has(prompt.toolCallId)) {
            this.emittedQuestions.add(prompt.toolCallId);
            this.ctx.emit({ type: 'questions_asked', prompt });
          }
          break;
        }
        if (toolName === 'update_steps' || rawName === 'update_steps') {
          const steps = extractPlanSteps(update);
          if (steps) this.ctx.emit({ type: 'steps_updated', steps });
          break;
        }
        if (toolName === 'update_focus' || rawName === 'update_focus') {
          const focus = firstString(object(update.rawInput ?? update.args).focus);
          if (focus) this.ctx.emit({ type: 'status', status: 'running', detail: focus });
          break;
        }
        if (this.handleExitPlanMode(update, toolCallId, toolName, rawName)) break;
        if (toolCallId && this.finishedTools.has(toolCallId)) break;
        const status = firstString(update.status);
        const isTerminal = ['completed', 'failed', 'finished'].includes(status);
        if (toolCallId && !isTerminal) {
          this.tools.set(toolCallId, toolName);
        }
        this.ctx.emit({ type: 'tool_start', toolCallId, toolName, input: update.rawInput ?? update.args ?? {} });
        if (isTerminal) {
          if (toolCallId) {
            this.tools.delete(toolCallId);
            this.finishedTools.add(toolCallId);
          }
          const extracted = extractToolOutput(update);
          this.ctx.emit({
            type: 'tool_end',
            toolCallId,
            toolName,
            isError: status === 'failed',
            outputSummary: truncateToolOutput(extracted || firstString(update.title, status)),
          });
        } else {
          const liveOutput = extractToolOutput(update);
          if (liveOutput) {
            this.ctx.emit({
              type: 'tool_output',
              toolCallId,
              toolName,
              output: truncateToolOutput(liveOutput),
              mode: 'replace',
            });
          }
        }
        break;
      }
      case 'tool_call_update': {
        const rawName = firstString(update.name);
        if (toolName === 'ask_question' || rawName === 'ask_question') {
          const prompt = extractAskQuestions(update, toolCallId);
          if (prompt && !this.emittedQuestions.has(prompt.toolCallId)) {
            this.emittedQuestions.add(prompt.toolCallId);
            this.ctx.emit({ type: 'questions_asked', prompt });
          }
          break;
        }
        if (toolName === 'update_steps' || rawName === 'update_steps') {
          const steps = extractPlanSteps(update);
          if (steps) this.ctx.emit({ type: 'steps_updated', steps });
          break;
        }
        if (toolName === 'update_focus' || rawName === 'update_focus') {
          const focus = firstString(object(update.rawInput ?? update.args).focus);
          if (focus) this.ctx.emit({ type: 'status', status: 'running', detail: focus });
          break;
        }
        if (this.handleExitPlanMode(update, toolCallId, toolName, rawName)) break;
        if (toolCallId && this.finishedTools.has(toolCallId)) break;
        const status = firstString(update.status);
        if (!['completed', 'failed', 'finished'].includes(status)) {
          const liveOutput = extractToolOutput(update);
          if (liveOutput) {
            this.ctx.emit({
              type: 'tool_output',
              toolCallId,
              toolName,
              output: truncateToolOutput(liveOutput),
              mode: 'replace',
            });
          }
          return;
        }
        if (toolCallId) {
          this.tools.delete(toolCallId);
          this.finishedTools.add(toolCallId);
        }
        const extracted = extractToolOutput(update);
        this.ctx.emit({
          type: 'tool_end',
          toolCallId,
          toolName,
          isError: status === 'failed',
          outputSummary: truncateToolOutput(extracted || firstString(update.title, status)),
        });
      }
    }
  }

  private async permission(id: RpcId, params: JsonObject): Promise<void> {
    const { task, signal } = this.ctx;
    const tool = object(params.toolCall);
    const args = object(tool.args ?? tool.rawInput);
    const location = Array.isArray(tool.locations) ? object(tool.locations[0]).path : undefined;
    const options = Array.isArray(params.options) ? params.options.map(object) : [];
    const toolName = firstString(tool.name, tool.kind, tool.title, 'tool');
    this.permissions.add(id);
    let selected = '';
    try {
      if (!signal.aborted && this.sessionId && (!params.sessionId || params.sessionId === this.sessionId)) {
        const approved = await this.ctx.requestApproval({
          roomId: task.roomId, taskId: task.id, agent: 'agy', toolName,
          description: firstString(args.CommandLine, args.command, args.cmd, args.Path, args.path,
            args.TargetFile, args.file_path, location, tool.title, toolName),
          payload: { toolCall: tool, options, mode: this.mode },
        });
        if (!signal.aborted) {
          selected = optionId(options, approved);
          if (!approved) {
            this.deniedPermissionTools.push(toolName);
            this.receivedTextAfterDeny = false;
          }
        }
      }
    } catch {
      // A failed approval must still release the peer's pending RPC.
    }
    this.replyPermission(id, selected);
  }

  private replyPermission(id: RpcId, selected?: string): void {
    if (!this.permissions.delete(id)) return;
    const outcome = selected ? { outcome: 'selected', optionId: selected } : { outcome: 'cancelled' };
    this.send({ id, result: { outcome } });
  }

  cancel(): Promise<void> {
    this.cancelled = true;
    if (this.sessionId) this.send({ method: 'session/cancel', params: { sessionId: this.sessionId } });
    return this.close(new Error('ACP turn cancelled'));
  }

  close(error = new Error('ACP connection closed')): Promise<void> {
    if (this.closing) return this.closing;
    this.commandsResolve?.();
    for (const id of this.permissions) this.replyPermission(id);
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    this.pending.clear();
    this.closing = terminate(this.child);
    return this.closing;
  }
}
