import { spawn } from 'node:child_process';
import { readJsonLines, stderrTail, terminate, type JsonObject } from './process.js';
import type { AdapterSteerInput, AdapterSteerResult } from './types.js';
import {
  mapAnswerTextToCodexUserInput,
  extractCodexAsyncQuestions,
  extractCodexBlockingQuestions,
  toCodexAppServerSandboxPolicy,
  type BlockingQuestionMapping,
  type BlockingQuestionOptionMapping,
} from './codex-app-server/protocol-mappers.js';
import {
  handleAppServerMessage,
  type CodexAppServerSessionOptions,
  type CodexSessionRuntimeState,
} from './codex-app-server/session-transport.js';

export {
  extractCodexAsyncQuestions,
  extractCodexBlockingQuestions,
  mapAnswerTextToCodexUserInput,
  toCodexAppServerSandboxPolicy,
  type BlockingQuestionMapping,
  type BlockingQuestionOptionMapping,
  type CodexAppServerSessionOptions,
};

const APP_SERVER_STEER_TIMEOUT_MS = 10_000;

/**
 * Runs a single Codex turn over `codex app-server` (JSON-RPC 2.0 stdio), enabling
 * structured `request_user_input_async` / `item/tool/requestUserInput` handling and live `turn/steer`.
 */
export class CodexAppServerSession {
  private readonly child;
  private readonly diagnostics: () => string;
  private readonly state: CodexSessionRuntimeState;
  private lastMessageId = '';
  private resolveRun?: (text: string) => void;
  private rejectRun?: (err: Error) => void;
  private stopping?: Promise<void>;

  constructor(private readonly options: CodexAppServerSessionOptions) {
    const spawner = options.spawnAppServer ?? spawn;
    this.child = spawner('codex', ['app-server'], {
      cwd: options.ctx.task.workspacePath,
      stdio: 'pipe',
      env: options.env,
    });
    this.diagnostics = stderrTail(this.child.stderr);
    this.state = {
      options,
      nextRpcId: 1,
      threadId: '',
      activeTurnId: '',
      settled: false,
      text: '',
      failure: '',
      lastSummaryKey: '',
      summarySeenForItem: new Set<string>(),
      partial: new Map<string, string>(),
      emitted: new Map<string, string>(),
      startedTools: new Map<string, string>(),
      lastTotalUsageKey: '',
      pendingRpcs: new Map(),
      send: (msg) => this.send(msg),
      finishSuccess: () => this.finishSuccess(),
      finishError: (err) => this.finishError(err),
      appendAgentText: (itemId, delta) => this.appendAgentText(itemId, delta),
    };
  }

  private send(msg: JsonObject): void {
    if (this.child.stdin.writable) {
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    }
  }

  private sendRequest(method: string, params: JsonObject): number {
    const id = this.state.nextRpcId++;
    this.send({ id, method, params });
    return id;
  }

  private finishSuccess(): void {
    if (this.state.settled) return;
    this.state.settled = true;
    this.rejectAllPendingRpcs(new Error('Codex session finished'));
    this.resolveRun?.(this.state.text);
  }

  private finishError(err: Error): void {
    if (this.state.settled) return;
    this.state.settled = true;
    this.rejectAllPendingRpcs(err);
    this.rejectRun?.(err);
  }

  private rejectAllPendingRpcs(err: Error): void {
    for (const pending of this.state.pendingRpcs.values()) {
      pending.reject(err);
    }
    this.state.pendingRpcs.clear();
  }

  private appendAgentText(itemId: string, delta: string): void {
    if (!delta) return;
    const newSegment = Boolean(itemId && this.lastMessageId && itemId !== this.lastMessageId);
    if (newSegment) delta = `\n\n${delta}`;
    if (itemId) this.lastMessageId = itemId;
    this.state.text += delta;
    this.options.ctx.emit({
      type: 'text_delta',
      delta,
      ...(newSegment ? { newSegment: true } : {}),
    });
  }

  async run(): Promise<string> {
    const { signal } = this.options.ctx;
    const cancelHandler = () => {
      void this.cancel();
    };
    signal.addEventListener('abort', cancelHandler, { once: true });

    try {
      return await new Promise<string>((resolve, reject) => {
        this.resolveRun = resolve;
        this.rejectRun = reject;

        this.child.once('error', (err) => this.finishError(err));
        this.child.stdin.on('error', (err) => {
          if (!this.state.settled && !this.stopping) this.finishError(err);
        });
        this.child.stderr.on('error', (err) => {
          if (!this.state.settled && !this.stopping) this.finishError(err);
        });
        this.child.once('close', (code, sig) => {
          if (!this.state.settled) {
            if (signal.aborted || this.stopping) {
              this.finishSuccess();
              return;
            }
            const detail = this.diagnostics();
            this.finishError(
              new Error(
                `codex app-server exited (${sig ?? code})${this.state.failure ? `: ${this.state.failure}` : detail ? `: ${detail}` : ''}`,
              ),
            );
          }
        });

        readJsonLines(
          this.child.stdout,
          (msg) => handleAppServerMessage(this.state, msg),
          (err) => this.finishError(err),
        );

        this.send({
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: { name: 'l2y', version: '0.1.0' },
            capabilities: { experimentalApi: true },
          },
        });
      });
    } finally {
      signal.removeEventListener('abort', cancelHandler);
      await (this.stopping ?? terminate(this.child)).catch(() => {});
    }
  }

  async steer(input: AdapterSteerInput): Promise<AdapterSteerResult> {
    if (this.state.settled || this.stopping || this.options.ctx.signal.aborted) {
      return { steered: false, reason: 'Codex 当前任务已结束' };
    }

    const parts: string[] = [];
    if (input.prompt.trim()) parts.push(input.prompt.trim());
    if (input.inputArtifacts.length > 0) {
      const files = input.inputArtifacts.map((a) => `${a.title} (${a.filePath})`).join('、');
      parts.push(`[附加文件] ${files}`);
    }
    const steerText = parts.join('\n\n') || '请继续。';

    if (this.state.pendingUserInput) {
      const pending = this.state.pendingUserInput;
      this.state.pendingUserInput = undefined;
      const answers = mapAnswerTextToCodexUserInput(steerText, pending.mapping);
      this.send({
        id: pending.rpcId,
        result: { answers },
      });
      this.options.ctx.emit({
        type: 'status',
        status: 'running',
        detail: '已提交回答，Codex 继续执行中',
      });
      return { steered: true };
    }

    if (!this.state.threadId || !this.state.activeTurnId) {
      return { steered: false, reason: 'Codex 当前回合尚未就绪，请稍候重试' };
    }

    const rpcId = this.sendRequest('turn/steer', {
      threadId: this.state.threadId,
      expectedTurnId: this.state.activeTurnId,
      input: [{ type: 'text', text: steerText }],
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.state.pendingRpcs.delete(rpcId);
          reject(new Error('Codex steer 请求超时'));
        }, APP_SERVER_STEER_TIMEOUT_MS);

        this.state.pendingRpcs.set(rpcId, {
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
      });
      return { steered: true };
    } catch (err) {
      return {
        steered: false,
        reason: err instanceof Error ? err.message : 'Codex 中途引导失败',
      };
    }
  }

  async cancel(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      if (this.state.pendingUserInput) {
        const pending = this.state.pendingUserInput;
        this.state.pendingUserInput = undefined;
        this.send({
          id: pending.rpcId,
          error: { code: -32000, message: 'Cancelled by user' },
        });
      }
      if (this.state.threadId && this.state.activeTurnId && !this.state.settled) {
        this.sendRequest('turn/interrupt', {
          threadId: this.state.threadId,
          turnId: this.state.activeTurnId,
        });
      }
      await terminate(this.child);
      this.finishSuccess();
    })();
    return this.stopping;
  }
}
