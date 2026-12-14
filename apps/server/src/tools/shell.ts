import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { resolveInWorkspace } from './fs.js';
import type { LocalToolDef } from './registry.js';

const MAX_CAPTURE_BYTES = 512 * 1024;
const ARTIFACT_THRESHOLD_BYTES = 4096;
const MODEL_HEAD_CHARS = 8 * 1024;
const MODEL_TAIL_CHARS = 16 * 1024;
const MODEL_MAX_CHARS = MODEL_HEAD_CHARS + MODEL_TAIL_CHARS;

function truncateForModel(text: string): string {
  if (text.length <= MODEL_MAX_CHARS) return text;
  const omitted = text.length - MODEL_MAX_CHARS;
  return `${text.slice(0, MODEL_HEAD_CHARS)}\n... (${omitted} chars omitted) ...\n${text.slice(-MODEL_TAIL_CHARS)}`;
}

export const runCommandTool: LocalToolDef<
  z.ZodObject<{
    command: z.ZodString;
    cwd: z.ZodOptional<z.ZodString>;
    timeoutMs: z.ZodOptional<z.ZodNumber>;
  }>
> = {
  name: 'run_command',
  label: '执行终端命令',
  description: 'Execute a shell command in the bound workspace (requires user approval). Preserves exit code and output.',
  userDescription: '在工作区执行 Shell 命令，保留退出码与输出并在大日志时生成命令产物（需审批）。',
  scope: 'workspace',
  category: 'workspace_write',
  requiresApproval: true,
  inputSchema: z.object({
    command: z.string().min(1),
    cwd: z.string().optional(),
    timeoutMs: z.number().int().positive().max(180_000).optional(),
  }),
  describeApproval(input, ctx) {
    if (input.cwd?.trim()) {
      resolveInWorkspace(ctx.workspacePath, input.cwd);
    } else if (!ctx.workspacePath?.trim()) {
      throw new Error('Workspace path is not bound.');
    }
    return {
      description: `执行命令: ${input.command}`,
      payload: {
        command: input.command,
        cwd: input.cwd?.trim() || '.',
        timeoutMs: input.timeoutMs ?? 30_000,
      },
    };
  },
  async execute(input, ctx) {
    ctx.signal?.throwIfAborted();
    const absCwd = resolveInWorkspace(ctx.workspacePath, input.cwd?.trim() || '.');
    const timeoutMs = input.timeoutMs ?? 30_000;

    const result = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      aborted: boolean;
    }>((resolve, reject) => {
      const child = spawn(input.command, {
        cwd: absCwd,
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let timedOut = false;
      let aborted = false;
      let killTimer: NodeJS.Timeout | undefined;
      let flushTimer: NodeJS.Timeout | undefined;
      let pendingOutput = '';
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');

      const flushOutput = () => {
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = undefined;
        }
        if (pendingOutput && ctx.onOutput) {
          const chunk = pendingOutput;
          pendingOutput = '';
          ctx.onOutput(chunk);
        }
      };

      const queueOutput = (text: string) => {
        if (!ctx.onOutput || !text) return;
        pendingOutput += text;
        if (pendingOutput.length > 8192) {
          pendingOutput = pendingOutput.slice(-8192);
        }
        if (!flushTimer) {
          flushTimer = setTimeout(flushOutput, 150);
        }
      };

      const terminateChild = () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
        }, 1000);
      };

      const onAbort = () => {
        aborted = true;
        terminateChild();
      };
      ctx.signal?.addEventListener('abort', onAbort, { once: true });

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, timeoutMs);

      child.stdout?.on('data', (chunk: Buffer) => {
        queueOutput(stdoutDecoder.write(chunk));
        if (stdoutBytes >= MAX_CAPTURE_BYTES) {
          stdoutTruncated = true;
          return;
        }
        const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - stdoutBytes);
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
        if (slice.length < chunk.length) stdoutTruncated = true;
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        queueOutput(stderrDecoder.write(chunk));
        if (stderrBytes >= MAX_CAPTURE_BYTES) {
          stderrTruncated = true;
          return;
        }
        const slice = chunk.subarray(0, MAX_CAPTURE_BYTES - stderrBytes);
        stderrChunks.push(slice);
        stderrBytes += slice.length;
        if (slice.length < chunk.length) stderrTruncated = true;
      });

      child.once('error', (err) => {
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = undefined;
        }
        ctx.signal?.removeEventListener('abort', onAbort);
        reject(err);
      });

      child.once('close', (code, signal) => {
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        pendingOutput += stdoutDecoder.end() + stderrDecoder.end();
        flushOutput();
        ctx.signal?.removeEventListener('abort', onAbort);
        const outStr = Buffer.concat(stdoutChunks).toString('utf8')
          + (stdoutTruncated ? '\n... (stdout capture reached 512 KiB cap)' : '');
        const errStr = Buffer.concat(stderrChunks).toString('utf8')
          + (stderrTruncated ? '\n... (stderr capture reached 512 KiB cap)' : '');
        resolve({ code, signal, stdout: outStr, stderr: errStr, timedOut, aborted });
      });
    });

    if (result.aborted || ctx.signal?.aborted) {
      throw new Error('Command aborted.');
    }

    const parts: string[] = [];
    if (result.timedOut) {
      parts.push(`TIMED_OUT: true (after ${timeoutMs} ms)`);
    }
    if (result.code !== 0 || result.signal) {
      parts.push(`EXIT_CODE: ${result.code ?? 'null'}${result.signal ? ` (signal ${result.signal})` : ''}`);
    }
    if (result.stdout) parts.push(`STDOUT:\n${result.stdout.trimEnd()}`);
    if (result.stderr) parts.push(`STDERR:\n${result.stderr.trimEnd()}`);

    const fullText = parts.join('\n\n') || '(command completed with empty output)';
    const byteSize = Buffer.byteLength(fullText, 'utf8');

    let artifactNote = '';
    if (byteSize > ARTIFACT_THRESHOLD_BYTES && ctx.saveArtifact) {
      const compactCmd = input.command.replace(/\s+/g, ' ').trim();
      const titleSuffix = compactCmd.length > 48 ? `${compactCmd.slice(0, 48)}…` : compactCmd;
      const artifact = ctx.saveArtifact({
        type: 'command_log',
        title: `cmd: ${titleSuffix}`,
        summary: `exit ${result.code ?? 'null'}, ${byteSize} B`,
        content: `$ ${input.command}\n# cwd: ${absCwd}\n\n${fullText}`,
      });
      artifactNote = `\n\n[Full command output saved to artifact ${artifact.id}]`;
    }

    return truncateForModel(fullText) + artifactNote;
  },
};
