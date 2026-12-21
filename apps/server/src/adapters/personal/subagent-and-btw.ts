import { normalizeAiSdkUsage, type CustomAgent, type TokenUsage } from '@l2y/shared';
import { streamText, type ModelMessage } from 'ai';
import { runAgentLoop } from '../../core/agent-loop.js';
import { resolvePersonalCapabilities } from '../../core/personal-capabilities.js';
import type { McpManager } from '../../mcp/manager.js';
import { runPluginAgentLoop } from '../../plugins/agent-runner.js';
import type { ToolExecContext } from '../../tools/registry.js';
import {
  buildPersonalInstructions,
  BTW_SYSTEM_INSTRUCTION,
  formatHistorySenderLabel,
} from '../prompt-builder.js';
import type { AdapterRunContext, AdapterSideQuestionContext } from '../types.js';
import {
  agentLoopAbortError,
  getPersonalRetryLimits,
  MAX_SUBAGENT_STEPS_DEFAULT,
  type PersonalAgentOptions,
  resolveEffectivePersona,
  resolveModelForPersona,
} from './model-and-persona.js';
import { buildPersonalTools } from './tool-builder.js';

export async function runCustomSubAgent(params: {
  options: PersonalAgentOptions;
  mcpManager: McpManager;
  parentCtx: AdapterRunContext;
  parentToolCtx: ToolExecContext;
  availableAgents: readonly CustomAgent[];
  input: { agent: string; task: string; context?: string };
  onMutation: () => void;
  onAbort: (error: Error) => void;
  onUsage?: (usage: TokenUsage) => void;
}): Promise<string> {
  const { options, mcpManager, parentCtx, parentToolCtx, availableAgents, input, onMutation } = params;
  const { signal } = parentCtx;
  const needle = input.agent.trim().toLowerCase().replace(/^@+/, '');

  // Re-resolve live capabilities so a plugin deactivated mid-parent-turn cannot be delegated to.
  const freshAgents =
    options.customAgents || options.plugins
      ? resolvePersonalCapabilities({
          workspacePath: parentCtx.task.workspacePath,
          persona: parentCtx.persona,
          repos: {
            skills: options.skills,
            plugins: options.plugins,
            customAgents: options.customAgents,
            mcpServers: options.mcpServers,
          },
          dataDir: options.dataDir,
        }).customAgents
      : availableAgents;

  const target = freshAgents.find(
    (a) =>
      a.slug.toLowerCase() === needle
      || a.id.toLowerCase() === needle
      || a.name.toLowerCase() === needle,
  );
  if (!target) {
    const list = freshAgents.map((a) => `@${a.slug} (${a.name})`).join(', ');
    throw new Error(`Custom agent "${input.agent}" was not found or is disabled. Available custom agents: ${list}`);
  }

  parentToolCtx.onOutput?.(`▶ 启动子智能体 ${target.name} (@${target.slug})...\n`);

  const subPersona = resolveEffectivePersona(parentCtx.persona, target);
  const model = await resolveModelForPersona(options, subPersona, signal, target);
  const memories = options.memories?.listForContext(parentCtx.task.workspacePath, 12) ?? [];

  const subCapabilities = resolvePersonalCapabilities({
    workspacePath: parentCtx.task.workspacePath,
    persona: subPersona,
    customAgent: target,
    repos: {
      skills: options.skills,
      plugins: options.plugins,
      mcpServers: options.mcpServers,
    },
    dataDir: options.dataDir,
  });
  const subSkills = subCapabilities.skills;

  const { tools: mcpTools, summaries: mcpSummaries } = await mcpManager.collectTools(
    subCapabilities.mcpServers,
    {
      workspacePath: parentCtx.task.workspacePath,
      signal,
    },
  );

  const subCtx: AdapterRunContext = {
    ...parentCtx,
    customAgent: target,
    persona: subPersona,
  };

  const instructions = buildPersonalInstructions(subCtx, memories, new Date(), {
    skills: subSkills,
    mcpSummaries,
  });

  const subPrompt = input.context?.trim()
    ? `${input.task.trim()}\n\n[Delegated Context]\n${input.context.trim()}`
    : input.task.trim();

  const subTools = buildPersonalTools({
    ctx: parentCtx,
    effectivePersona: subPersona,
    memories: options.memories,
    plugins: options.plugins,
    siwc: options.siwc,
    artifactsRepo: options.artifactsRepo,
    availableSkills: subSkills,
    availableCustomAgents: [],
    mcpTools,
    mcpManager,
    isSubAgent: true,
    onMutation,
  });

  const isSiwc = subPersona?.provider === 'chatgpt-oauth';
  const sdkReasoning =
    subPersona?.reasoningEffort === 'ultra' ? 'max' : subPersona?.reasoningEffort;
  const maxSteps = subPersona?.maxSteps ?? MAX_SUBAGENT_STEPS_DEFAULT;
  const retryLimits = getPersonalRetryLimits(options);

  const runLoop = target.source === 'plugin' ? runPluginAgentLoop : runAgentLoop;
  const loopResult = await runLoop({
    model,
    instructions: instructions || undefined,
    messages: [{ role: 'user', content: subPrompt }],
    tools: subTools,
    signal,
    maxSteps,
    retry: retryLimits,
    streamText: options.streamText,
    ...(target.source === 'plugin' && options.pluginAgentTimeoutMs !== undefined
      ? { timeoutMs: options.pluginAgentTimeoutMs }
      : {}),
    generation: {
      ...(sdkReasoning ? { reasoning: sdkReasoning } : {}),
      ...(subPersona?.temperature !== undefined && !isSiwc
        ? { temperature: subPersona.temperature }
        : {}),
      ...(isSiwc
        ? {
            providerOptions: {
              openai: {
                store: false,
                systemMessageMode: 'developer' as const,
              },
            },
          }
        : {}),
    },
    onEvent: (event) => {
      switch (event.type) {
        case 'text_delta':
          parentToolCtx.onOutput?.(event.delta);
          break;
        case 'tool_start':
          parentToolCtx.onOutput?.(`\n[${target.slug} -> ${event.toolName}]\n`);
          break;
        case 'tool_end':
          if (event.isError) {
            parentToolCtx.onOutput?.(`\n[${target.slug} ! ${event.toolName}: ${event.outputText}]\n`);
          }
          break;
        case 'step_usage':
        case 'attempt_usage': {
          const subUsage = normalizeAiSdkUsage(event.rawUsage, { includeContextUsed: false });
          if (subUsage) params.onUsage?.(subUsage);
          break;
        }
        case 'retry':
          console.warn(
            `[l2y-server] Personal subagent stream interrupted (task=${parentCtx.task.id}, agent=${target.slug}), retrying ${event.attempt}/${event.maxAttempts}:`,
            event.error instanceof Error ? event.error.message : String(event.error),
          );
          if (!event.continuing) {
            parentToolCtx.onOutput?.(
              `\n[${target.slug} · 连接中断，正在自动重试 (${event.attempt}/${event.maxAttempts})...]\n`,
            );
          }
          break;
      }
    },
  });

  if (loopResult.aborted && !signal.aborted) {
    const error = agentLoopAbortError(target);
    params.onAbort(error);
    throw error;
  }
  return `[Custom Agent: ${target.name} (@${target.slug})]\n${loopResult.text.trim() || '(completed with empty output)'}`;
}

export async function runPersonalSideQuestion(
  options: PersonalAgentOptions,
  ctx: AdapterSideQuestionContext,
): Promise<string> {
  const { signal, persona } = ctx;
  if (signal.aborted) {
    throw new Error('Side question cancelled');
  }
  const model = await resolveModelForPersona(options, persona, signal);
  const instructions = [
    persona?.systemPrompt?.trim(),
    `[Runtime Context]\nWorkspace: ${ctx.workspacePath || 'None'}`,
    BTW_SYSTEM_INSTRUCTION,
  ]
    .filter(Boolean)
    .join('\n\n');

  const messages: ModelMessage[] = [];
  const recent = ctx.history.filter((m) => m.senderType !== 'system').slice(-30);
  for (const msg of recent) {
    const body = msg.content.trim();
    if (!body) continue;
    if (msg.senderType === 'personal') {
      messages.push({ role: 'assistant', content: body });
    } else {
      messages.push({
        role: 'user',
        content: `[Room history | ${formatHistorySenderLabel(msg)}]\n${body}`,
      });
    }
  }

  const draftExcerpt = ctx.liveDraftText?.trim();
  if (draftExcerpt) {
    messages.push({
      role: 'user',
      content: `[Main task currently in progress (excerpt)]\n${draftExcerpt.slice(-4000)}`,
    });
  }
  if (ctx.priorTurns?.length) {
    for (const prior of ctx.priorTurns.slice(-10)) {
      const q = prior.question.trim();
      const a = prior.answer.trim();
      if (!q) continue;
      messages.push({ role: 'user', content: q });
      if (a) {
        messages.push({ role: 'assistant', content: a });
      }
    }
  }
  messages.push({ role: 'user', content: ctx.question.trim() });

  const isSiwc = persona?.provider === 'chatgpt-oauth';
  const sdkReasoning = persona?.reasoningEffort === 'ultra' ? 'max' : persona?.reasoningEffort;
  const openAiOptions = isSiwc ? { store: false, systemMessageMode: 'developer' as const } : undefined;

  const result = (options.streamText ?? streamText)({
    model,
    instructions,
    messages,
    abortSignal: signal,
    maxRetries: 0,
    onError: () => {},
    ...(sdkReasoning ? { reasoning: sdkReasoning } : {}),
    ...(persona?.temperature !== undefined && !isSiwc ? { temperature: persona.temperature } : {}),
    ...(openAiOptions ? { providerOptions: { openai: openAiOptions } } : {}),
  });

  let answer = '';
  for await (const part of result.fullStream) {
    if (signal.aborted || part.type === 'abort') {
      throw new Error('Side question cancelled');
    }
    if (part.type === 'reasoning-delta' && part.text) {
      ctx.onReasoningDelta?.(part.text);
    } else if (part.type === 'text-delta' && part.text) {
      answer += part.text;
      ctx.onDelta(part.text);
    } else if (part.type === 'error') {
      throw part.error;
    }
  }
  return answer.trim();
}
