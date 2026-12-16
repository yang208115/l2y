import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Readable } from 'node:stream';
import { CodexStream } from './codex-stream.js';
import { buildAgentPrompt } from './prompt-builder.js';
import { captureChanges, readJsonLines, stderrTail, terminate } from './process.js';
import { stripCodexDirectives, type AgentHealth } from '@l2y/shared';
import type { AdapterRunContext, AgentAdapter } from './types.js';

const execFileAsync = promisify(execFile);

export class CodexAdapter implements AgentAdapter {
  readonly kind = 'codex' as const;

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

  private readonly cancellations = new Map<string, () => Promise<void>>();

  constructor(private readonly spawnChild: CodexSpawner = spawn) {}

  async run(ctx: AdapterRunContext): Promise<void> {
    const { task, signal, emit } = ctx;
    if (signal.aborted) return;
    const prompt = buildAgentPrompt(task.prompt, ctx.inputArtifacts, ctx.artifacts, {
      currentAgent: task.agent,
      roomHistory: ctx.history,
      collaboration: ctx.collaboration,
      handoff: ctx.handoff,
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-codex-'));
    const output = path.join(dir, 'last-message.txt');
    let child: ReturnType<CodexSpawner> | undefined;
    let stopping: Promise<void> | undefined;
    const cancel = () => stopping ??= child ? terminate(child) : Promise.resolve();
    this.cancellations.set(task.id, cancel);
    signal.addEventListener('abort', cancel, { once: true });

    const stream = new CodexStream(emit);
    try {
      const inGitRepo = Boolean(task.externalSessionId) || await isGitWorkspace(task.workspacePath);
      if (stopping) return;
      const args = buildCodexExecArgs(
        task.workspacePath,
        output,
        prompt,
        inGitRepo,
        task.externalSessionId,
      );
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

export function buildCodexExecArgs(
  workspace: string,
  output: string,
  prompt: string,
  inGitRepo: boolean,
  sessionId?: string,
): string[] {
  if (sessionId?.startsWith('-')) throw new Error('Invalid Codex session ID');
  const args = sessionId
    ? ['exec', 'resume', sessionId, '--json', '-o', output]
    : ['exec', '--json', '-s', 'workspace-write', '-C', workspace, '-o', output];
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
