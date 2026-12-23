import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Readable } from 'node:stream';
import { stripCodexDirectives, type AgentHealth, type CodexCapabilities, type UpdateCodexConfigInput } from '@l2y/shared';
import type { SettingsRepo } from '../db/repos.js';
import {
  buildCodexEphemeralBtwArgs,
  buildCodexReviewArgs,
  compactCodexThread,
  discoverCodexCustomPrompts,
  expandCodexPromptTemplate,
  parseCodexCommandInput,
  probeCodexCapabilities,
  sampleCodexThread,
  type CodexAppServerSpawner,
} from './codex-commands.js';
import { CodexAppServerSession } from './codex-app-server.js';
import { CodexStream } from './codex-stream.js';
import {
  buildAgentPrompt,
  buildNativeSideQuestionPrompt,
  buildSideQuestionPrompt,
  stripLeadingAgentMention,
} from './prompt-builder.js';
import { captureChanges, readJsonLines, stderrTail, terminate } from './process.js';
import type {
  AdapterRunContext,
  AdapterSideQuestionContext,
  AdapterSteerInput,
  AdapterSteerResult,
  AgentAdapter,
} from './types.js';

const execFileAsync = promisify(execFile);
const MAX_DIFF_COMMAND_CHARS = 24_000;

export type CodexSandboxMode = 'danger-full-access' | 'workspace-write' | 'read-only';

export function resolveCodexSandboxMode(value?: string): CodexSandboxMode {
  const normalized = value?.trim().toLowerCase();
  if (!normalized || normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'danger-full-access') {
    return 'danger-full-access';
  }
  if (normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === 'workspace-write') {
    return 'workspace-write';
  }
  if (normalized === 'read-only') {
    return 'read-only';
  }
  return 'danger-full-access';
}

export interface CodexAdapterOptions {
  settings?: SettingsRepo;
  spawn?: CodexSpawner;
  spawnAppServer?: CodexAppServerSpawner;
  codexHome?: string;
  sandboxMode?: CodexSandboxMode;
  transport?: 'app-server' | 'exec';
}

export class CodexAdapter implements AgentAdapter {
  readonly kind = 'codex' as const;
  private readonly spawnChild: CodexSpawner;
  private readonly spawnAppServer?: CodexAppServerSpawner;
  private readonly codexHome?: string;
  private readonly settings?: SettingsRepo;
  private readonly defaultSandboxMode: CodexSandboxMode;
  private readonly transport: 'app-server' | 'exec';
  private readonly activeSessions = new Map<string, CodexAppServerSession>();
  private readonly cancellations = new Map<string, () => Promise<void>>();
  private readonly cachedCapabilities = new Map<string, CodexCapabilities>();
  private readonly inFlightCapabilities = new Map<string, Promise<CodexCapabilities>>();

  constructor(spawnOrOptions: CodexSpawner | CodexAdapterOptions = spawn) {
    if (typeof spawnOrOptions === 'function') {
      this.spawnChild = spawnOrOptions;
      this.defaultSandboxMode = 'danger-full-access';
      this.transport = 'exec';
    } else {
      this.spawnChild = spawnOrOptions.spawn ?? spawn;
      this.spawnAppServer = spawnOrOptions.spawnAppServer;
      this.codexHome = spawnOrOptions.codexHome;
      this.settings = spawnOrOptions.settings;
      this.defaultSandboxMode = spawnOrOptions.sandboxMode ?? 'danger-full-access';
      if (spawnOrOptions.transport) {
        this.transport = spawnOrOptions.transport;
      } else if (process.env.L2Y_CODEX_TRANSPORT === 'exec') {
        this.transport = 'exec';
      } else if (spawnOrOptions.spawn !== undefined) {
        this.transport = 'exec';
      } else {
        this.transport = 'app-server';
      }
    }
  }

  private resolveProbeCwd(cwd?: string): string {
    const trimmed = cwd?.trim();
    if (trimmed) {
      const resolved = path.resolve(trimmed);
      if (fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
        return resolved;
      }
    }
    return process.cwd();
  }

  private selectedModel(cwd: string): string | undefined {
    return this.settings?.get(`codexModel:${path.resolve(cwd)}`);
  }

  private selectedEffort(cwd: string): string | undefined {
    return this.settings?.get(`codexReasoningEffort:${path.resolve(cwd)}`);
  }

  private withSelection(cwd: string, caps: CodexCapabilities): CodexCapabilities {
    const selectedModel = this.selectedModel(cwd);
    const selectedReasoningEffort = this.selectedEffort(cwd);
    const activeModel = caps.models.find((item) => item.value === (selectedModel ?? caps.model));
    return {
      ...caps,
      selectedModel,
      selectedReasoningEffort,
      reasoningEffort: selectedReasoningEffort ?? caps.reasoningEffort ?? activeModel?.defaultReasoningEffort,
    };
  }

  resolveActiveModel(workspacePath?: string): { model?: string; provider?: string } | undefined {
    const targetCwd = this.resolveProbeCwd(workspacePath);
    const cached = this.cachedCapabilities.get(targetCwd);
    const model = this.selectedModel(targetCwd) || cached?.model;
    if (!model) return undefined;
    return { model, provider: 'openai' };
  }

  async updateConfig({ model, reasoningEffort }: UpdateCodexConfigInput, cwd: string): Promise<CodexCapabilities | undefined> {
    if (!this.settings) throw new Error('Codex settings unavailable');
    const targetCwd = path.resolve(cwd);
    if (!fs.statSync(targetCwd, { throwIfNoEntry: false })?.isDirectory()) return undefined;
    const caps = await this.loadCapabilities(targetCwd);
    const selectedModel = model === undefined ? this.selectedModel(targetCwd) : model;
    const nextModel = caps.models.find((item) => item.value === (selectedModel ?? caps.model));
    if (model && !nextModel) return undefined;
    const supported = nextModel?.supportedReasoningEfforts;
    if (reasoningEffort && !supported?.includes(reasoningEffort)) return undefined;

    const updates: Record<string, string> = {};
    if (model !== undefined) updates[`codexModel:${targetCwd}`] = model ?? '';
    const currentEffort = this.selectedEffort(targetCwd);
    if (reasoningEffort !== undefined) {
      updates[`codexReasoningEffort:${targetCwd}`] = reasoningEffort ?? '';
    } else if (model !== undefined && currentEffort && !supported?.includes(currentEffort)) {
      updates[`codexReasoningEffort:${targetCwd}`] = '';
    }
    this.settings.setMany(updates);
    return this.withSelection(targetCwd, caps);
  }

  async getCapabilities(options: { cwd?: string; refresh?: boolean } = {}): Promise<CodexCapabilities> {
    const targetCwd = this.resolveProbeCwd(options.cwd);
    const caps = await this.loadCapabilities(targetCwd, options.refresh);
    return this.withSelection(targetCwd, caps);
  }

  private async loadCapabilities(targetCwd: string, refresh = false): Promise<CodexCapabilities> {
    if (!refresh) {
      const cached = this.cachedCapabilities.get(targetCwd);
      if (cached) return cached;
    }

    let inFlight = this.inFlightCapabilities.get(targetCwd);
    if (!inFlight) {
      const task = probeCodexCapabilities(targetCwd, {
        spawn: this.spawnAppServer,
        codexHome: this.codexHome,
      }).then((result) => {
        if (result.available || !this.cachedCapabilities.has(targetCwd)) {
          this.cachedCapabilities.set(targetCwd, result);
        }
        return result;
      });
      inFlight = task.finally(() => {
        if (this.inFlightCapabilities.get(targetCwd) === inFlight) {
          this.inFlightCapabilities.delete(targetCwd);
        }
      });
      this.inFlightCapabilities.set(targetCwd, inFlight);
    }

    return inFlight;
  }

  async healthCheck(): Promise<AgentHealth> {
    try {
      const { stdout } = await execFileAsync('codex', ['--version'], { timeout: 5000 });
      const version = stdout.trim() || 'unknown';
      const hooksPath = path.join(os.homedir(), '.codex', 'hooks.json');
      const hooksDetected = fs.existsSync(hooksPath);
      return {
        kind: this.kind,
        ok: true,
        version,
        detail: hooksDetected
          ? 'codex CLI ready (~/.codex/hooks.json detected, untouched)'
          : 'codex CLI ready (no ~/.codex/hooks.json yet)',
      };
    } catch (error) {
      return {
        kind: this.kind,
        ok: false,
        detail: error instanceof Error ? error.message : 'codex CLI unavailable',
      };
    }
  }

  private async runLocalDiffCommand(cwd: string): Promise<string> {
    const inGitRepo = await isGitWorkspace(cwd);
    if (!inGitRepo) {
      return '当前工作区不是 Git 仓库，无法显示 `/diff`。';
    }
    const [statusRes, statRes, diffRes] = await Promise.all([
      execFileAsync('git', ['status', '-sb'], { cwd, timeout: 5000, maxBuffer: 256 * 1024 }),
      execFileAsync('git', ['diff', '--stat'], { cwd, timeout: 5000, maxBuffer: 256 * 1024 }),
      execFileAsync('git', ['diff'], { cwd, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 }),
    ]);
    const status = statusRes.stdout.trim();
    const stat = statRes.stdout.trim();
    let patch = diffRes.stdout.trim();
    let truncatedNote = '';
    if (patch.length > MAX_DIFF_COMMAND_CHARS) {
      patch = patch.slice(0, MAX_DIFF_COMMAND_CHARS);
      truncatedNote = `\n\n_（diff 输出已截断至前 ${MAX_DIFF_COMMAND_CHARS} 字符）_`;
    }
    const sections = ['### Git Status', '```text\n' + (status || '(clean)') + '\n```'];
    if (stat) {
      sections.push('### Diff Stat', '```text\n' + stat + '\n```');
    }
    if (patch) {
      sections.push('### Unstaged Diff', '```diff\n' + patch + '\n```' + truncatedNote);
    } else {
      sections.push('当前没有未暂存的代码差异（unstaged diff 为空）。');
    }
    return sections.join('\n\n');
  }

  private async runLocalStatusCommand(ctx: AdapterRunContext): Promise<string> {
    const [health, caps] = await Promise.all([
      this.healthCheck(),
      this.getCapabilities({ cwd: ctx.task.workspacePath }),
    ]);
    const skillCount = caps.commands.filter((c) => c.category === 'skill').length;
    const model = caps.selectedModel ?? caps.model;
    const promptCount = caps.commands.filter((c) => c.category === 'prompt').length;
    const builtinCount = caps.commands.filter((c) => c.category === 'builtin').length;
    const lines = [
      '### Codex Status',
      `- **CLI**: ${health.ok ? health.version : `不可用 (${health.detail})`}`,
      `- **Model**: ${model ? `\`${model}\`` : '默认配置'}`,
      `- **Reasoning Effort**: ${caps.reasoningEffort ? `\`${caps.reasoningEffort}\`` : '默认配置'}`,
      `- **Sandbox**: \`${this.defaultSandboxMode}\``,
      `- **Session / Thread**: ${ctx.task.externalSessionId ? `\`${ctx.task.externalSessionId}\`` : '尚未绑定（将在首次执行后生成）'}`,
      `- **Workspace**: \`${ctx.task.workspacePath}\``,
      `- **Commands & Skills**: ${builtinCount} 内置指令 · ${promptCount} 自定义 Prompts · ${skillCount} 技能`,
    ];
    if (caps.error) {
      lines.push(`- **Capability Notice**: ${caps.error}`);
    }
    return lines.join('\n');
  }

  private async resolveTaskExecution(ctx: AdapterRunContext): Promise<{
    mode: 'local' | 'exec' | 'review';
    localReply?: string;
    promptText?: string;
    reviewArgs?: string;
    sandboxMode?: CodexSandboxMode;
  }> {
    const { task } = ctx;
    const parsed = parseCodexCommandInput(task.prompt);
    if (!parsed) {
      return { mode: 'exec', promptText: task.prompt };
    }

    if (parsed.kind === 'skill') {
      return {
        mode: 'exec',
        promptText: stripLeadingAgentMention(task.prompt, 'codex'),
      };
    }

    const cmd = parsed.name.toLowerCase();
    if (cmd === 'diff') {
      return { mode: 'local', localReply: await this.runLocalDiffCommand(task.workspacePath) };
    }
    if (cmd === 'status') {
      return { mode: 'local', localReply: await this.runLocalStatusCommand(ctx) };
    }
    if (cmd === 'compact') {
      if (!task.externalSessionId) {
        return {
          mode: 'local',
          localReply: '当前会话还没有已绑定的 Codex 线程，暂无需压缩上下文。',
        };
      }
      await compactCodexThread(task.workspacePath, task.externalSessionId, {
        model: this.selectedModel(task.workspacePath),
        reasoningEffort: this.selectedEffort(task.workspacePath),
        spawn: this.spawnAppServer,
        signal: ctx.signal,
      });
      return {
        mode: 'local',
        localReply: `已完成 Codex 会话上下文压缩（线程 \`${task.externalSessionId}\`）。`,
      };
    }
    if (cmd === 'review') {
      return { mode: 'review', reviewArgs: parsed.args };
    }
    if (cmd === 'plan') {
      const targetTask = parsed.args || 'the current request based on the room context';
      const caps = this.cachedCapabilities.get(this.resolveProbeCwd(task.workspacePath));
      const hasPlanSkill = caps?.commands.some((c) => c.name === 'plan:plan');
      const skillPrefix = hasPlanSkill ? '$plan:plan ' : '';
      return {
        mode: 'exec',
        sandboxMode: 'read-only',
        promptText: `${skillPrefix}[Plan Mode — read-only inspection only; do NOT modify repository files]\nInspect the relevant files and produce a clear, actionable implementation plan for: ${targetTask}`,
      };
    }
    if (cmd === 'init') {
      const extra = parsed.args ? `\n\nAdditional instructions: ${parsed.args}` : '';
      return {
        mode: 'exec',
        promptText: `Inspect this repository's structure, build/test scripts, tech stack, and engineering conventions, then generate or update an accurate AGENTS.md guide in the workspace root.${extra}`,
      };
    }
    if (cmd.startsWith('prompts:')) {
      const prompts = discoverCodexCustomPrompts(task.workspacePath, this.codexHome);
      const found = prompts.find((item) => item.name.toLowerCase() === cmd);
      if (found) {
        return {
          mode: 'exec',
          promptText: expandCodexPromptTemplate(found.body, parsed.args),
        };
      }
    }

    const caps =
      this.cachedCapabilities.get(this.resolveProbeCwd(task.workspacePath))
      ?? (await this.getCapabilities({ cwd: task.workspacePath }).catch(() => undefined));
    const matchedSkill = caps?.commands.find(
      (item) => item.category === 'skill' && item.name.toLowerCase() === cmd,
    );
    if (matchedSkill) {
      return {
        mode: 'exec',
        promptText: parsed.args ? `$${matchedSkill.name} ${parsed.args}` : `$${matchedSkill.name}`,
      };
    }

    return { mode: 'exec', promptText: task.prompt };
  }

  async run(ctx: AdapterRunContext): Promise<void> {
    const { task, signal, emit } = ctx;
    if (signal.aborted) return;

    const resolved = await this.resolveTaskExecution(ctx);
    if (signal.aborted) return;
    if (resolved.mode === 'local') {
      const reply = resolved.localReply ?? '';
      if (reply) emit({ type: 'text_delta', delta: reply });
      if (!signal.aborted) emit({ type: 'completed', finalText: reply });
      return;
    }

    const prompt = resolved.mode === 'exec'
      ? buildAgentPrompt(resolved.promptText ?? task.prompt, ctx.inputArtifacts, ctx.artifacts, {
          currentAgent: task.agent,
          roomHistory: ctx.history,
          historyOverflowRefs: ctx.historyOverflowRefs,
          collaboration: ctx.collaboration,
          handoff: ctx.handoff,
        })
      : '';

    const model = this.selectedModel(task.workspacePath);
    const reasoningEffort = this.selectedEffort(task.workspacePath);
    if (model) ctx.telemetry?.setModel(model, 'openai');
    if (resolved.mode === 'exec' && this.transport === 'app-server') {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        L2Y_TASK_ID: task.id,
        L2Y_ROOM_ID: task.roomId,
        L2Y_CALLBACK_URL: ctx.callbackUrl,
        L2Y_TOKEN: ctx.hookToken,
      };
      const session = new CodexAppServerSession({
        ctx,
        prompt,
        model,
        reasoningEffort,
        sandboxMode: resolved.sandboxMode ?? this.defaultSandboxMode,
        env,
        spawnAppServer: this.spawnAppServer,
      });
      this.activeSessions.set(task.id, session);
      this.cancellations.set(task.id, () => session.cancel());
      let finalText = '';
      try {
        finalText = await session.run();
      } finally {
        this.activeSessions.delete(task.id);
        this.cancellations.delete(task.id);
        await captureChanges(ctx);
      }
      if (!signal.aborted) {
        emit({ type: 'completed', finalText });
      }
      return;
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-codex-'));
    const output = path.join(dir, 'last-message.txt');
    let child: ReturnType<CodexSpawner> | undefined;
    let stopping: Promise<void> | undefined;
    const cancel = () => stopping ??= child ? terminate(child) : Promise.resolve();
    this.cancellations.set(task.id, cancel);
    signal.addEventListener('abort', cancel, { once: true });

    const stream = new CodexStream(emit, ctx.telemetry);
    try {
      const inGitRepo = Boolean(task.externalSessionId) || await isGitWorkspace(task.workspacePath);
      if (stopping) return;
      const args = resolved.mode === 'review'
        ? buildCodexReviewArgs(task.workspacePath, output, resolved.reviewArgs ?? '', inGitRepo)
        : buildCodexExecArgs(
            task.workspacePath,
            output,
            prompt,
            inGitRepo,
            task.externalSessionId,
            resolved.sandboxMode ?? this.defaultSandboxMode,
          );
      applyCodexExecConfig(args, model, reasoningEffort);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        L2Y_TASK_ID: task.id,
        L2Y_ROOM_ID: task.roomId,
        L2Y_CALLBACK_URL: ctx.callbackUrl,
        L2Y_TOKEN: ctx.hookToken,
      };
      child = this.spawnChild('codex', args, {
        cwd: task.workspacePath,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      const diagnostics = stderrTail(child.stderr);
      const proc = child;
      const code = await new Promise<number | null>((resolve, reject) => {
        proc.once('error', reject);
        proc.once('close', resolve);
        proc.stderr.on('error', reject);
        readJsonLines(proc.stdout, (event) => {
          if (!stopping) stream.accept(event);
        }, reject);
      });
      if (stopping) return;
      if (code !== 0 || stream.failure) {
        throw new Error(`codex exec exited (${code ?? proc.signalCode}): ${stream.failure || diagnostics()}`);
      }
      if (!stream.text && fs.existsSync(output)) {
        stream.text = stripCodexDirectives(fs.readFileSync(output, 'utf8')).trim();
        if (stream.text) emit({ type: 'text_delta', delta: stream.text });
      }
    } finally {
      try {
        if (child) {
          await (stopping ?? terminate(child));
          await captureChanges(ctx);
        }
      } finally {
        signal.removeEventListener('abort', cancel);
        this.cancellations.delete(task.id);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    if (!stopping && !signal.aborted) emit({ type: 'completed', finalText: stream.text });
  }

  async askSideQuestion(ctx: AdapterSideQuestionContext): Promise<string> {
    if (ctx.signal.aborted) {
      throw new Error('Codex side question cancelled');
    }

    const model = this.selectedModel(ctx.workspacePath);
    const reasoningEffort = this.selectedEffort(ctx.workspacePath);
    if (ctx.externalSessionId) {
      let streamedFromSample = false;
      try {
        const res = await sampleCodexThread({
          cwd: ctx.workspacePath,
          model,
          reasoningEffort,
          threadId: ctx.externalSessionId,
          prompt: buildNativeSideQuestionPrompt(ctx.question, ctx.liveDraftText, ctx.priorTurns),
          onDelta: (delta) => {
            streamedFromSample = true;
            ctx.onDelta(delta);
          },
          spawn: this.spawnAppServer,
          signal: ctx.signal,
        });
        if (res.usedSample) {
          return res.text;
        }
      } catch (error) {
        if (ctx.signal.aborted || streamedFromSample) {
          throw error;
        }
        // Fall through to ephemeral read-only `codex exec` when thread/sample is unavailable.
      }
    }

    if (ctx.signal.aborted) {
      throw new Error('Codex side question cancelled');
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-codex-btw-'));
    const output = path.join(dir, 'last-message.txt');
    let child: ReturnType<CodexSpawner> | undefined;
    let stopping: Promise<void> | undefined;
    const cancel = () => (stopping ??= child ? terminate(child) : Promise.resolve());
    ctx.signal.addEventListener('abort', cancel, { once: true });

    let streamedAnswer = '';
    let hadToolSinceLastText = false;
    const stream = new CodexStream((event) => {
      if (event.type === 'reasoning_delta') {
        ctx.onReasoningDelta?.(event.delta);
      } else if (event.type === 'tool_start') {
        if (streamedAnswer.trim().length > 0) {
          hadToolSinceLastText = true;
        }
        ctx.onToolActivity?.(event.toolName);
      } else if (event.type === 'tool_end') {
        ctx.onToolActivity?.(undefined);
      } else if (event.type === 'text_delta') {
        let chunk = event.delta;
        if ((event.newSegment || hadToolSinceLastText) && streamedAnswer.trim().length > 0) {
          if (!streamedAnswer.endsWith('\n\n') && !chunk.startsWith('\n')) {
            chunk = streamedAnswer.endsWith('\n') ? `\n${chunk}` : `\n\n${chunk}`;
          }
        }
        hadToolSinceLastText = false;
        streamedAnswer += chunk;
        ctx.onDelta(chunk);
      }
    });

    try {
      const inGitRepo = await isGitWorkspace(ctx.workspacePath);
      if (ctx.signal.aborted) {
        throw new Error('Codex side question cancelled');
      }
      const prompt = buildSideQuestionPrompt(
        ctx.question,
        ctx.history,
        ctx.liveDraftText,
        ctx.priorTurns,
      );
      const args = buildCodexEphemeralBtwArgs(ctx.workspacePath, output, prompt, inGitRepo);
      applyCodexExecConfig(args, model, reasoningEffort);
      // Intentionally omit L2Y_* hook variables so ephemeral /btw never triggers Web tool approvals.
      const env = { ...process.env };
      delete env.L2Y_TASK_ID;
      delete env.L2Y_ROOM_ID;
      delete env.L2Y_CALLBACK_URL;
      delete env.L2Y_TOKEN;
      child = this.spawnChild('codex', args, {
        cwd: ctx.workspacePath,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      const diagnostics = stderrTail(child.stderr);
      const proc = child;
      const code = await new Promise<number | null>((resolve, reject) => {
        proc.once('error', reject);
        proc.once('close', resolve);
        proc.stderr.on('error', reject);
        readJsonLines(
          proc.stdout,
          (event) => {
            if (!ctx.signal.aborted) stream.accept(event);
          },
          reject,
        );
      });
      if (ctx.signal.aborted) {
        throw new Error('Codex side question cancelled');
      }
      if (code !== 0 || stream.failure) {
        throw new Error(`codex exec exited (${code ?? proc.signalCode}): ${stream.failure || diagnostics()}`);
      }
      if (!stream.text && fs.existsSync(output)) {
        stream.text = stripCodexDirectives(fs.readFileSync(output, 'utf8')).trim();
        if (stream.text) {
          streamedAnswer += stream.text;
          ctx.onDelta(stream.text);
        }
      }
      ctx.onToolActivity?.(undefined);
      return streamedAnswer || stream.text;
    } finally {
      try {
        if (child) {
          await (stopping ?? terminate(child));
        }
      } finally {
        ctx.signal.removeEventListener('abort', cancel);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }

  async steer(taskId: string, input: AdapterSteerInput): Promise<AdapterSteerResult> {
    const session = this.activeSessions.get(taskId);
    if (!session) {
      return { steered: false, reason: '当前 Codex 任务不支持中途引导' };
    }
    return session.steer(input);
  }

  async cancel(taskId: string): Promise<void> {
    await this.cancellations.get(taskId)?.();
  }
}

type CodexSpawner = (
  command: string,
  args: string[],
  options: { cwd: string; stdio: ['ignore', 'pipe', 'pipe']; env: NodeJS.ProcessEnv },
) => ChildProcessByStdio<null, Readable, Readable>;

async function isGitWorkspace(cwd: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd, timeout: 5000 });
    return stdout.trim() === 'true';
  } catch {
    return false;
  }
}

function applyCodexExecConfig(args: string[], model?: string, reasoningEffort?: string): void {
  if (reasoningEffort) args.splice(1, 0, '-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
  if (model) args.splice(1, 0, '--model', model);
}

export function buildCodexExecArgs(
  workspace: string,
  output: string,
  prompt: string,
  inGitRepo: boolean,
  sessionId?: string,
  sandboxMode: CodexSandboxMode = 'danger-full-access',
): string[] {
  if (sessionId?.startsWith('-')) throw new Error('Invalid Codex session ID');
  const args = sessionId
    ? ['exec', '-s', sandboxMode, 'resume', sessionId, '--json', '-o', output]
    : ['exec', '--json', '-s', sandboxMode, '-C', workspace, '-o', output];
  if (!sessionId && !inGitRepo) args.push('--skip-git-repo-check');
  if (prompt.startsWith('-')) args.push('--');
  return [...args, prompt];
}

export function buildCodexHookConfigSnippet(hookScriptPath: string) {
  const quoted = "'" + hookScriptPath.replaceAll("'", "'\\''") + "'";
  const events = ['SessionStart', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'Interrupt'];
  return {
    hooks: Object.fromEntries(events.map((event) => [
      event,
      [{ hooks: [{
        type: 'command',
        command: `node ${quoted} ${event}`,
        timeout: event === 'PermissionRequest' ? 310 : 5,
      }] }],
    ])),
  };
}
