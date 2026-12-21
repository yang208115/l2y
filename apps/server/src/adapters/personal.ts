import type { AgentHealth } from '@l2y/shared';
import type { AgentSteerController } from '../core/agent-loop.js';
import { resolveProviderSettings } from '../core/provider-settings.js';
import { McpManager } from '../mcp/manager.js';
import { buildPersonalUserMessage } from './prompt-builder.js';
import type {
  AdapterRunContext,
  AdapterSideQuestionContext,
  AdapterSteerInput,
  AdapterSteerResult,
  AgentAdapter,
} from './types.js';
import type { PersonalAgentOptions } from './personal/model-and-persona.js';
import { runPersonalTask } from './personal/run-loop.js';
import { runPersonalSideQuestion } from './personal/subagent-and-btw.js';

export class PersonalAgentAdapter implements AgentAdapter {
  readonly kind = 'personal' as const;
  private readonly ownMcpManager = new McpManager();
  private readonly activeSteerings = new Map<
    string,
    { controller: AgentSteerController; artifacts: AdapterRunContext['artifacts'] }
  >();

  constructor(private readonly options: PersonalAgentOptions = {}) {}

  private getMcpManager(): McpManager {
    return this.options.mcpManager ?? this.ownMcpManager;
  }

  async healthCheck(): Promise<AgentHealth> {
    const { openaiApiKey, anthropicApiKey, googleApiKey } = resolveProviderSettings(this.options.settings);
    const configuredProviders = [
      this.options.siwc?.isProfileReadySync('siwc:active') && 'chatgpt-oauth',
      openaiApiKey && 'openai/openai-compatible',
      anthropicApiKey && 'anthropic',
      googleApiKey && 'google',
    ].filter(Boolean);

    if (configuredProviders.length === 0) {
      return {
        kind: this.kind,
        ok: false,
        detail: 'Add a provider key or sign in with ChatGPT in Settings → API & Models.',
      };
    }

    return {
      kind: this.kind,
      ok: true,
      version: 'vercel-ai-sdk',
      detail: `Configured: ${configuredProviders.join(', ')}`,
    };
  }

  async run(ctx: AdapterRunContext): Promise<void> {
    return runPersonalTask({
      options: this.options,
      mcpManager: this.getMcpManager(),
      activeSteerings: this.activeSteerings,
      ctx,
    });
  }

  async steer(taskId: string, input: AdapterSteerInput): Promise<AdapterSteerResult> {
    const session = this.activeSteerings.get(taskId);
    if (!session) {
      return { steered: false, reason: 'No active Personal task to steer.' };
    }
    const userMessage = buildPersonalUserMessage(
      input.prompt,
      input.inputArtifacts,
      session.artifacts,
    );
    return session.controller.steer(userMessage);
  }

  async askSideQuestion(ctx: AdapterSideQuestionContext): Promise<string> {
    return runPersonalSideQuestion(this.options, ctx);
  }

  async cancel(_taskId: string): Promise<void> {
    // RoomHub aborts the shared stream and tool signal before calling cancel.
  }
}
