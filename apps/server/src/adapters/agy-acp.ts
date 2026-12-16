import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import type { AgentHealth, AgyCapabilities, UpdateAgyConfigInput } from '@l2y/shared';
import type { AcpMessageRepo, SettingsRepo } from '../db/repos.js';
import { AcpClient, type AcpOptions, type AcpProbeResult, probeAcpModels } from './acp-client.js';
import { buildAgentPrompt } from './prompt-builder.js';
import { captureChanges } from './process.js';
import type { AdapterRunContext, AdapterSteerInput, AdapterSteerResult, AgentAdapter } from './types.js';

const execFileAsync = promisify(execFile);

export interface AgyAcpAdapterOptions extends AcpOptions {
  settings?: SettingsRepo;
  acpMessages?: Pick<AcpMessageRepo, 'append'>;
}

export class AgyAcpAdapter implements AgentAdapter {
  readonly kind = 'agy' as const;
  private readonly clients = new Map<string, { client: AcpClient; artifacts: AdapterRunContext['artifacts'] }>();
  private cachedProbe?: AcpProbeResult;
  private inFlightProbe?: Promise<AcpProbeResult>;

  constructor(private readonly options: AgyAcpAdapterOptions = {}) {}

  async healthCheck(): Promise<AgentHealth> {
    try {
      const { stdout: versionOut } = await execFileAsync('agy', ['--version'], { timeout: 5000 });
      await execFileAsync('agy', ['acp', '--help'], { timeout: 5000 });
      const version = versionOut.trim() || 'unknown';
      return {
        kind: this.kind,
        ok: true,
        version,
        detail: 'agy CLI & `agy acp` stdio server ready',
      };
    } catch (error) {
      return {
        kind: this.kind,
        ok: false,
        detail: error instanceof Error ? error.message : 'agy acp unavailable',
      };
    }
  }

  private resolveProbeCwd(cwd?: string): string {
    const trimmed = cwd?.trim();
    if (trimmed && fs.statSync(trimmed, { throwIfNoEntry: false })?.isDirectory()) {
      return trimmed;
    }
    return process.cwd();
  }

  private readSelectedConfig() {
    const selectedModel = this.options.settings?.get('agyModel') || this.options.model || undefined;
    const selectedThoughtLevel =
      this.options.settings?.get('agyThoughtLevel') || this.options.thoughtLevel || undefined;
    return { selectedModel, selectedThoughtLevel };
  }

  getCachedCapabilities(): AgyCapabilities | undefined {
    const { selectedModel, selectedThoughtLevel } = this.readSelectedConfig();
    if (!this.cachedProbe) return undefined;
    return {
      available: true,
      defaultModel: this.cachedProbe.defaultModel,
      defaultThoughtLevel: this.cachedProbe.defaultThoughtLevel,
      selectedModel,
      selectedThoughtLevel,
      models: this.cachedProbe.models,
    };
  }

  async getCapabilities(options: { cwd?: string; refresh?: boolean } = {}): Promise<AgyCapabilities> {
    const { selectedModel, selectedThoughtLevel } = this.readSelectedConfig();

    try {
      let probe = !options.refresh ? this.cachedProbe : undefined;
      if (!probe) {
        if (!this.inFlightProbe || options.refresh) {
          const targetCwd = this.resolveProbeCwd(options.cwd);
          const task = probeAcpModels(targetCwd, this.options).then((result) => {
            this.cachedProbe = result;
            return result;
          });
          this.inFlightProbe = task.finally(() => {
            if (this.inFlightProbe === task) this.inFlightProbe = undefined;
          });
        }
        probe = await this.inFlightProbe;
      }

      return {
        available: true,
        defaultModel: probe.defaultModel,
        defaultThoughtLevel: probe.defaultThoughtLevel,
        selectedModel,
        selectedThoughtLevel,
        models: probe.models,
      };
    } catch (error) {
      return {
        available: false,
        selectedModel,
        selectedThoughtLevel,
        models: [],
        error: error instanceof Error ? error.message : 'Failed to query ACP models',
      };
    }
  }

  async updateConfig(input: UpdateAgyConfigInput, cwd?: string): Promise<AgyCapabilities> {
    const updates: Record<string, string | undefined> = {};
    if (input.model !== undefined) updates.agyModel = input.model;
    if (input.thoughtLevel !== undefined) updates.agyThoughtLevel = input.thoughtLevel;

    if (input.model !== undefined && input.thoughtLevel === undefined && this.cachedProbe) {
      const nextModel = this.cachedProbe.models.find((m) => m.value === input.model);
      const currentThought = this.options.settings?.get('agyThoughtLevel');
      if (
        nextModel &&
        currentThought &&
        !nextModel.thoughtLevels.some((t) => t.value === currentThought)
      ) {
        updates.agyThoughtLevel = '';
      }
    }

    if (Object.keys(updates).length > 0) {
      this.options.settings?.setMany(updates);
    }

    return this.getCapabilities({ cwd });
  }

  async run(ctx: AdapterRunContext): Promise<void> {
    const { task, signal } = ctx;
    if (signal.aborted) return;
    const prompt = buildAgentPrompt(task.prompt, ctx.inputArtifacts, ctx.artifacts, {
      currentAgent: task.agent,
      roomHistory: ctx.history,
      collaboration: ctx.collaboration,
      handoff: ctx.handoff,
    });
    const client = new AcpClient(ctx, {
      ...this.options,
      getConfig: () => ({
        model: this.options.settings?.get('agyModel') || this.options.model,
        thoughtLevel: this.options.settings?.get('agyThoughtLevel') || this.options.thoughtLevel,
      }),
      onRawMessage: (message, meta) => {
        this.options.acpMessages?.append({
          roomId: ctx.task.roomId,
          taskId: ctx.task.id,
          externalSessionId: meta.sessionId || ctx.task.externalSessionId,
          direction: 'in',
          method: meta.method,
          sessionUpdate: meta.sessionUpdate,
          payload: message,
        });
        this.options.onRawMessage?.(message, meta);
      },
    });
    this.clients.set(task.id, { client, artifacts: ctx.artifacts });
    const abort = () => { void client.cancel(); };
    signal.addEventListener('abort', abort, { once: true });
    let finalText: string | undefined;
    try {
      finalText = await client.run(prompt);
    } finally {
      signal.removeEventListener('abort', abort);
      this.clients.delete(task.id);
      await captureChanges(ctx);
    }
    if (!signal.aborted && finalText !== undefined) ctx.emit({ type: 'completed', finalText });
  }

  async steer(taskId: string, input: AdapterSteerInput): Promise<AdapterSteerResult> {
    const entry = this.clients.get(taskId);
    if (!entry) {
      return { steered: false, reason: 'No active ACP task to steer.' };
    }
    const promptText = buildAgentPrompt(input.prompt, input.inputArtifacts, entry.artifacts);
    return entry.client.steer(promptText);
  }

  async cancel(taskId: string): Promise<void> {
    await this.clients.get(taskId)?.client.cancel();
  }
}
