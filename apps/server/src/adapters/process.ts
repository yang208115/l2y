import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import type { AdapterRunContext } from './types.js';

export type JsonObject = Record<string, unknown>;

export function object(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

export function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

export function readJsonLines(
  stdout: Readable,
  onMessage: (message: JsonObject) => void,
  onError: (error: Error) => void,
): void {
  const lines = createInterface({ input: stdout, crlfDelay: Infinity });
  lines.on('error', onError);
  lines.on('line', (line) => {
    if (!line.trimStart().startsWith('{')) return;
    let message: JsonObject;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    try {
      onMessage(message);
    } catch (error) {
      onError(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export function stderrTail(stream: Readable): () => string {
  let tail = Buffer.alloc(0);
  stream.on('data', (chunk: Buffer) => {
    tail = Buffer.concat([tail, chunk.subarray(-4096)]).subarray(-4096);
  });
  return () => tail.toString('utf8').trim();
}

// Give ACP a chance to consume the final notification and EOF before signalling it.
export function terminate(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const term = setTimeout(() => child.kill('SIGTERM'), child.stdin ? 100 : 0);
    const kill = setTimeout(() => child.kill('SIGKILL'), child.stdin ? 2100 : 2000);
    child.once('exit', () => {
      clearTimeout(term);
      clearTimeout(kill);
      resolve();
    });
    child.stdin?.end();
  });
}

export async function captureChanges({ artifacts, task, emit, baseline }: AdapterRunContext): Promise<void> {
  const artifact = await artifacts.captureGitDiff(task.roomId, task.id, task.agent, task.workspacePath, baseline);
  if (artifact) emit({ type: 'artifact_created', artifact });
}
