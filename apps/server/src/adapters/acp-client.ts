import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { firstString, object, readJsonLines, stderrTail, terminate, type JsonObject } from './process.js';
import { BTW_SYSTEM_INSTRUCTION } from './prompt-builder.js';
import type { AdapterRunContext } from './types.js';
import {
  AGY_BTW_COMMAND,
  DEFAULT_ACP_PROGRESS_PROMPT,
  ensureAgyBtwCommand,
  extractAcpAutoReview,
  extractAcpModels,
  extractAcpTier,
  mergeAcpConfigOptions,
  parseAcpAvailableCommands,
  supportedThoughtValues,
  type AcpOptions,
  type AcpProbeResult,
} from './acp-client/constants-and-parsers.js';
import {
  AcpConnectionError,
  callAcpMethod,
  dispatchAcpMessage,
  rejectAllPendingAcpCalls,
  RpcError,
  sendAcpMessage,
  type AcpRpcTransportHost,
  type PendingCall,
} from './acp-client/rpc-transport.js';
import {
  handleAcpPermissionRequest,
  handleAcpSessionUpdate,
  replyAcpPermission,
  settleAcpPromptUsage,
  type AcpSessionState,
} from './acp-client/session-updates.js';

export {
  AGY_BTW_COMMAND,
  DEFAULT_ACP_PROGRESS_PROMPT,
  ensureAgyBtwCommand,
  extractAcpAutoReview,
  extractAcpTier,
  mergeAcpConfigOptions,
  parseAcpAvailableCommands,
  type AcpOptions,
  type AcpProbeResult,
};

export async function probeAcpModels(
  cwd: string,
  options: AcpOptions = {},
  signal = new AbortController().signal,
): Promise<AcpProbeResult> {
  signal.throwIfAborted();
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
      signal,
    },
    options,
  );
  const abort = () => { void client.close(); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const result = await client.probe(cwd);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export class AcpClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly diagnostics: () => string;
  private readonly pending = new Map<number, PendingCall>();
  private readonly activePrompts = new Set<Promise<void>>();
  private readonly state: AcpSessionState;
  private readonly rpcHost: AcpRpcTransportHost;
  private closing?: Promise<void>;
  private cancelled = false;
  private initialized = false;
  private executionStarted = false;
  private inTurn = false;
  private appliedModel?: string;
  private appliedThoughtLevel?: string;
  private sessionConfigOptions?: JsonObject[];
  private supportsSystemPromptAppend = false;
  private sessionReady = false;
  private readyResolve?: () => void;
  private readyPromise: Promise<void>;
  private steeredCount = 0;
  private anyPromptCompleted = false;
  private lastStopReason?: string;
  private promptFatalError?: Error;
  private commandsPromise: Promise<void>;
  private updateQueueTail?: Promise<void>;

  constructor(
    private ctx: Pick<AdapterRunContext, 'task' | 'emit' | 'requestApproval' | 'signal' | 'telemetry'>,
    private options: AcpOptions = {},
  ) {
    this.readyPromise = new Promise<void>((resolve) => {
      this.readyResolve = resolve;
    });
    let commandsResolve: (() => void) | undefined;
    this.commandsPromise = new Promise<void>((resolve) => {
      commandsResolve = resolve;
    });
    const args = ['acp', '--stdio'];
    if (options.sandbox) args.push('--sandbox');
    this.child = (options.spawn ?? spawn)('agy', args, { cwd: ctx.task.workspacePath, stdio: 'pipe' });
    this.diagnostics = stderrTail(this.child.stderr);

    this.state = {
      ctx,
      options,
      permissions: new Set(),
      tools: new Map(),
      turnToolCalls: new Set(),
      emittedQuestions: new Set(),
      sessionEmittedQuestions: new Set(),
      emittedPlanEnters: new Map(),
      emittedPlanExits: new Map(),
      finishedTools: new Set(),
      turnEpoch: 0,
      sessionId: '',
      lastTextMessageId: '',
      reply: '',
      mode: 'default',
      availableCommands: [],
      commandsReceived: false,
      commandsResolve,
      deniedPermissionTools: [],
      receivedTextAfterDeny: false,
      onConfigOptionsUpdate: (configOptions) => {
        this.sessionConfigOptions = configOptions;
        const modelConfig = configOptions.find(
          (item) => item.id === 'model' || item.category === 'model',
        );
        const currentModel = firstString(modelConfig?.currentValue);
        if (currentModel) {
          this.appliedModel = currentModel;
          if (this.inTurn && !this.state.backgroundMode) {
            const optName = Array.isArray(modelConfig?.options)
              ? firstString(
                  modelConfig.options.map(object).find((o) => firstString(o.value) === currentModel)?.name,
                )
              : '';
            const modelLabel = optName || currentModel;
            if (modelLabel) {
              this.ctx.telemetry?.setModel(modelLabel, 'google');
            }
          }
        }
        const thoughtConfig = configOptions.find(
          (item) => item.id === 'thought_level' || item.category === 'thought_level',
        );
        this.appliedThoughtLevel = firstString(thoughtConfig?.currentValue) || undefined;
      },
      send: (message) => sendAcpMessage(this.child, this.closing, message),
    };

    this.rpcHost = {
      child: this.child,
      pending: this.pending,
      nextId: 1,
      getClosing: () => this.closing,
      getSessionId: () => this.state.sessionId,
      onRawMessage: options.onRawMessage,
      onPermissionRequest: (id, params) => {
        this.executionStarted = true;
        this.state.permissions.add(id);
        const epoch = this.state.turnEpoch;
        const waitPrior = this.updateQueueTail;
        void handleAcpPermissionRequest(this.state, id, params, { expectedEpoch: epoch, waitPrior });
      },
      onSessionUpdate: (update) => {
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          this.executionStarted = true;
        }
        const epoch = this.state.turnEpoch;
        this.enqueueSessionUpdate(() => handleAcpSessionUpdate(this.state, update, epoch));
      },
      onPromptResult: (result) => {
        const epoch = this.state.turnEpoch;
        return this.runAfterSessionUpdates(() => {
          if (this.state.turnEpoch === epoch) settleAcpPromptUsage(this.state, result);
        });
      },
      onFatalError: (failure) => {
        this.promptFatalError ??= failure;
        void this.close(failure);
      },
    };

    const fail = (error: Error) => { void this.close(error); };
    this.child.on('error', fail);
    this.child.stdin.on('error', fail);
    this.child.stderr.on('error', fail);
    readJsonLines(this.child.stdout, (message) => dispatchAcpMessage(this.rpcHost, message), fail);
    this.child.stdout.once('end', () => {
      if (this.pending.size) fail(new AcpConnectionError('Unexpected EOF on agy acp stdout'));
    });
    this.child.once('close', (code, signal) => fail(new AcpConnectionError(`agy acp exited (${signal ?? code})`)));
  }

  private enqueueSessionUpdate(fn: () => void | Promise<void>): void {
    const handleFailure = (error: unknown): void => {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.promptFatalError ??= failure;
      void this.close(failure);
    };
    if (!this.updateQueueTail) {
      const result = fn();
      if (result && typeof result.then === 'function') {
        let tracked!: Promise<void>;
        tracked = result.catch(handleFailure).finally(() => {
          if (this.updateQueueTail === tracked) this.updateQueueTail = undefined;
        });
        this.updateQueueTail = tracked;
      }
      return;
    }
    let tracked!: Promise<void>;
    tracked = this.updateQueueTail
      .then(() => fn())
      .catch(handleFailure)
      .finally(() => {
        if (this.updateQueueTail === tracked) this.updateQueueTail = undefined;
      });
    this.updateQueueTail = tracked;
  }

  private runAfterSessionUpdates(fn: () => void): void | Promise<void> {
    if (!this.updateQueueTail) {
      fn();
      return;
    }
    const runPromise = this.updateQueueTail.then(() => {
      fn();
    });
    let tracked!: Promise<void>;
    tracked = runPromise.catch(() => {}).finally(() => {
      if (this.updateQueueTail === tracked) this.updateQueueTail = undefined;
    });
    this.updateQueueTail = tracked;
    return runPromise;
  }

  private call(method: string, params: JsonObject): Promise<JsonObject> {
    // Latch before writing. A failed write cannot prove the peer did not receive the prompt.
    if (method === 'session/prompt') this.executionStarted = true;
    return callAcpMethod(this.rpcHost, method, params);
  }

  canRetrySetup(): boolean {
    return !this.executionStarted && !this.cancelled;
  }

  private withDiagnostics(error: unknown): unknown {
    const detail = this.diagnostics();
    if (!detail) return error;
    if (error instanceof Error) {
      error.message += `: ${detail}`;
      return error;
    }
    return new Error(`${error}: ${detail}`, { cause: error });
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
          const resumedTier = extractAcpTier(result);
          if (resumedTier) this.options.onTier?.(resumedTier);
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
    const newTier = extractAcpTier(session);
    if (newTier) this.options.onTier?.(newTier);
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
      if (sid) this.state.sessionId = sid;
      const waitMs = this.options.commandsWaitMs ?? 500;
      if (!this.state.commandsReceived && waitMs > 0) {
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
        commands: this.state.availableCommands,
      };
    } catch (error) {
      throw this.withDiagnostics(error);
    } finally {
      await this.close();
    }
  }

  private async applyConfiguredOptions(sessionId: string): Promise<void> {
    const config = this.options.getConfig?.() ?? {
      model: this.options.model,
      thoughtLevel: this.options.thoughtLevel,
    };
    if (config.model && config.model !== this.appliedModel) {
      const res = await this.call('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: config.model,
      });
      if (Array.isArray(res.configOptions)) {
        this.sessionConfigOptions = res.configOptions.map(object);
        const actual = firstString(this.sessionConfigOptions.find(
          (item) => item.id === 'model' || item.category === 'model',
        )?.currentValue);
        if (actual && actual !== config.model) {
          throw new Error(`ACP selected model ${actual} instead of ${config.model}`);
        }
      }
      this.appliedModel = config.model;
      this.appliedThoughtLevel = undefined;
    }
    if (config.thoughtLevel && config.thoughtLevel !== this.appliedThoughtLevel) {
      const supported = supportedThoughtValues(this.sessionConfigOptions);
      if (!supported || supported.has(config.thoughtLevel)) {
        await this.call('session/set_config_option', {
          sessionId,
          configId: 'thought_level',
          value: config.thoughtLevel,
        });
        this.appliedThoughtLevel = config.thoughtLevel;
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
            this.state.sessionId = forkId;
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
        this.state.sessionId = sid;
        if (Array.isArray(session.configOptions)) {
          this.sessionConfigOptions = session.configOptions.map(object);
        }
      }

      await this.applyConfiguredOptions(this.state.sessionId);

      const promptText = forked ? options.nativePrompt : options.fallbackPrompt;
      this.state.deniedPermissionTools = [];
      this.state.receivedTextAfterDeny = false;
      await this.call('session/prompt', {
        sessionId: this.state.sessionId,
        prompt: [{ type: 'text', text: promptText }],
      });

      // If the agent attempted a permission-gated tool (e.g. run_command or edit_file),
      // auto-denial causes agy --acp to terminate the turn right after its pre-tool teaser
      // with zero post-deny message chunks. Recover automatically in the same forked session.
      if (
        !this.cancelled
        && this.state.deniedPermissionTools.length > 0
        && !this.state.receivedTextAfterDeny
      ) {
        const blockedTools = [...new Set(this.state.deniedPermissionTools)].join(', ');
        this.state.deniedPermissionTools = [];
        this.state.receivedTextAfterDeny = false;
        if (this.state.reply.trim() && !this.state.lastTextMessageId) {
          this.state.lastTextMessageId = '__btw_pre_recovery__';
        }
        await this.call('session/prompt', {
          sessionId: this.state.sessionId,
          prompt: [
            {
              type: 'text',
              text: `[System notice: Tool call (${blockedTools}) was blocked because /btw Side Questions run in strict no-shell, read-only mode. Do NOT call run_command, write_file, edit_file, or subagents. Now complete your full answer to the user's side question directly using the conversation context, live main-task snapshot, or read_file only.]`,
            },
          ],
        });
      }

      if (this.cancelled) throw new Error('ACP side question cancelled');
      return this.state.reply;
    } catch (error) {
      if (this.cancelled) throw new Error('ACP side question cancelled', { cause: error });
      throw this.withDiagnostics(error);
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

  getSessionId(): string {
    return this.state.sessionId;
  }

  isClosed(): boolean {
    return Boolean(this.closing) || !this.child.stdin.writable || this.child.killed;
  }

  isInTurn(): boolean {
    return this.inTurn;
  }

  rebindTurn(
    ctx: Pick<AdapterRunContext, 'task' | 'emit' | 'requestApproval' | 'signal' | 'telemetry'>,
    options: AcpOptions,
  ): void {
    this.state.turnEpoch += 1;
    this.ctx = ctx;
    this.options = options;
    this.state.ctx = ctx;
    this.state.options = options;
    this.state.backgroundMode = false;
    this.rpcHost.onRawMessage = options.onRawMessage;
    this.state.tools.clear();
    this.state.turnToolCalls.clear();
    this.state.finishedTools.clear();
    this.state.emittedQuestions.clear();
    this.state.emittedPlanEnters.clear();
    this.state.emittedPlanExits.clear();
    this.state.lastTextMessageId = '';
    this.state.reply = '';
    this.state.settledUsage = undefined;
    this.state.inFlightTurnUsage = undefined;
    this.state.lastEmittedUsage = undefined;
    this.state.deniedPermissionTools = [];
    this.state.receivedTextAfterDeny = false;
    this.cancelled = false;
    this.executionStarted = false;
    this.promptFatalError = undefined;
    this.anyPromptCompleted = false;
    this.lastStopReason = undefined;
    this.steeredCount = 0;
    this.readyPromise = new Promise<void>((resolve) => {
      this.readyResolve = resolve;
    });
  }

  enterBackgroundMode(
    bgCtx: Pick<AdapterRunContext, 'task' | 'emit' | 'requestApproval' | 'signal' | 'telemetry'>,
    bgOptions: AcpOptions,
  ): void {
    this.state.turnEpoch += 1;
    this.ctx = bgCtx;
    this.options = bgOptions;
    this.state.ctx = bgCtx;
    this.state.options = bgOptions;
    this.state.backgroundMode = true;
    this.rpcHost.onRawMessage = bgOptions.onRawMessage;
  }

  private async ensureInitializedAndOpened(requireExistingSession: boolean): Promise<string> {
    if (!this.initialized) {
      const initResult = await this.call('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'l2y', version: '0.1.0' },
      });
      const agyMeta = object(object(object(initResult.agentCapabilities)._meta).antigravity);
      this.supportsSystemPromptAppend = object(agyMeta.systemPrompt).append === true;
      this.state.sessionId = await this.openSession(requireExistingSession);
      this.initialized = true;
      this.appliedModel = undefined;
      this.appliedThoughtLevel = undefined;
    } else if (
      requireExistingSession
      && this.ctx.task.externalSessionId
      && this.state.sessionId !== this.ctx.task.externalSessionId
    ) {
      throw new Error(`ACP session mismatch: expected ${this.ctx.task.externalSessionId}, got ${this.state.sessionId}`);
    }

    const sessionId = this.state.sessionId;
    this.ctx.emit({ type: 'session_bound', externalSessionId: sessionId });
    const desiredMode = this.options.mode || 'accept-edits';
    if (this.state.mode !== desiredMode) {
      this.state.mode = desiredMode;
      await this.call('session/set_mode', { sessionId, modeId: desiredMode });
    }
    await this.applyConfiguredOptions(sessionId);
    return sessionId;
  }

  async run(
    text: string,
    { requireExistingSession = false, keepAlive = false } = {},
  ): Promise<string | undefined> {
    this.inTurn = true;
    try {
      const sessionId = await this.ensureInitializedAndOpened(requireExistingSession);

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
      return this.state.reply;
    } catch (error) {
      if (this.cancelled) return undefined;
      throw this.withDiagnostics(error);
    } finally {
      this.inTurn = false;
      this.sessionReady = false;
      this.readyResolve?.();
      if (!keepAlive || this.cancelled || this.promptFatalError || this.closing) {
        await this.close();
      }
    }
  }

  async steer(text: string): Promise<{ steered: boolean; reason?: string }> {
    if (this.closing || this.cancelled) {
      return { steered: false, reason: 'ACP session is already closing.' };
    }
    if (this.state.permissions.size > 0) {
      return { steered: false, reason: '当前任务正在等待工具审批，请先处理审批后再引导当前任务。' };
    }
    if (this.state.emittedQuestions.size > 0) {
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

    if (!this.sessionReady || !this.state.sessionId || this.closing || this.cancelled) {
      return { steered: false, reason: 'ACP session is not ready for steering.' };
    }
    if (this.state.permissions.size > 0) {
      return { steered: false, reason: '当前任务正在等待工具审批，请先处理审批后再引导当前任务。' };
    }
    if (this.state.emittedQuestions.size > 0) {
      return { steered: false, reason: '当前任务正在等待你回答提问，请先回复提问。' };
    }

    this.steeredCount++;
    let accepted = false;
    const rpcPromise = this.call('session/prompt', {
      sessionId: this.state.sessionId,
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

  cancel(): Promise<void> {
    this.cancelled = true;
    if (this.state.sessionId) {
      this.state.send({ method: 'session/cancel', params: { sessionId: this.state.sessionId } });
    }
    return this.close(new Error('ACP turn cancelled'));
  }

  async closeGracefully(timeoutMs = 1500): Promise<void> {
    if (!this.closing && this.state.sessionId && this.child.stdin.writable) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.call('session/close', { sessionId: this.state.sessionId }).catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, timeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    await this.close();
  }

  close(error = new Error('ACP connection closed')): Promise<void> {
    if (this.closing) return this.closing;
    this.state.turnEpoch += 1;
    this.state.commandsResolve?.();
    for (const id of this.state.permissions) replyAcpPermission(this.state, id);
    rejectAllPendingAcpCalls(this.pending, error);
    const closing = terminate(this.child);
    this.closing = closing;
    return closing;
  }
}
