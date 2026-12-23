import {
  runAgentLoop,
  type AgentLoopResult,
  type RunAgentLoopOptions,
} from '../core/agent-loop.js';

export const MAX_PLUGIN_AGENT_STEPS = 20;
export const DEFAULT_PLUGIN_AGENT_STEPS = 15;
export const DEFAULT_PLUGIN_AGENT_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_PLUGIN_AGENT_CONCURRENCY = 3;

export class AsyncSemaphore {
  private active = 0;
  private readonly queue: Array<{
    resolve: () => void;
    reject: (err: unknown) => void;
    cleanup?: () => void;
  }> = [];

  constructor(private readonly maxConcurrency: number) {}

  get activeCount(): number {
    return this.active;
  }

  get isFull(): boolean {
    return this.active >= this.maxConcurrency;
  }

  async acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return true;
    }

    return new Promise<boolean>((resolve, reject) => {
      const entry: {
        resolve: () => void;
        reject: (err: unknown) => void;
        cleanup?: () => void;
      } = {
        resolve: () => {
          entry.cleanup?.();
          resolve(true);
        },
        reject: (err) => {
          entry.cleanup?.();
          reject(err);
        },
      };
      const onAbort = () => {
        const idx = this.queue.indexOf(entry);
        if (idx !== -1) this.queue.splice(idx, 1);
        entry.cleanup?.();
        resolve(false);
      };
      entry.cleanup = () => signal.removeEventListener('abort', onAbort);
      signal.addEventListener('abort', onAbort, { once: true });
      this.queue.push(entry);
    });
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) {
      this.active += 1;
      next.resolve();
    }
  }
}

const pluginAgentSemaphore = new AsyncSemaphore(DEFAULT_PLUGIN_AGENT_CONCURRENCY);

export function composeTimeoutSignal(
  callerSignal: AbortSignal,
  timeoutMs: number,
  label = 'Plugin agent',
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => {
    controller.abort(callerSignal.reason ?? new Error(`${label} cancelled`));
  };

  if (callerSignal.aborted) {
    onCallerAbort();
    return { signal: controller.signal, cleanup: () => {}, didTimeout: () => timedOut };
  }

  callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(
      new Error(`${label} timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`),
    );
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal.removeEventListener('abort', onCallerAbort);
    },
    didTimeout: () => timedOut,
  };
}

export interface RunPluginAgentLoopOptions extends RunAgentLoopOptions {
  timeoutMs?: number;
}

/**
 * Guarded runtime wrapper around runAgentLoop for plugin-contributed agents.
 * Enforces bounded concurrency, maxSteps clamping, and execution timeout.
 */
export async function runPluginAgentLoop(
  options: RunPluginAgentLoopOptions,
): Promise<AgentLoopResult> {
  const { timeoutMs = DEFAULT_PLUGIN_AGENT_TIMEOUT_MS, ...loopOptions } = options;
  const clampedMaxSteps = Math.min(Math.max(1, loopOptions.maxSteps), MAX_PLUGIN_AGENT_STEPS);

  const acquired = await pluginAgentSemaphore.acquire(loopOptions.signal);
  if (!acquired) {
    return {
      text: '',
      completedSteps: 0,
      committedMessages: [...loopOptions.messages],
      aborted: true,
    };
  }

  const { signal: composedSignal, cleanup } = composeTimeoutSignal(
    loopOptions.signal,
    Math.max(50, timeoutMs),
  );
  try {
    return await runAgentLoop({
      ...loopOptions,
      maxSteps: clampedMaxSteps,
      signal: composedSignal,
    });
  } finally {
    cleanup();
    pluginAgentSemaphore.release();
  }
}
