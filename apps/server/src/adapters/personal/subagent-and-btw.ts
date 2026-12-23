import crypto from 'node:crypto';
import {
  addTokenUsage,
  normalizeAiSdkUsage,
  type PluginAgent,
  type Skill,
  type TokenUsage,
} from '@l2y/shared';
import { streamText, type ModelMessage } from 'ai';
import { runAgentLoop } from '../../core/agent-loop.js';
import { resolvePersonalCapabilities } from '../../core/personal-capabilities.js';
import type { McpManager, ResolvedMcpTool } from '../../mcp/manager.js';
import {
  type AsyncSemaphore,
  composeTimeoutSignal,
  runPluginAgentLoop,
} from '../../plugins/agent-runner.js';
import {
  listRegisteredToolNames,
  TOOL_REGISTRY,
  type ToolExecContext,
} from '../../tools/registry.js';
import type { DelegateAgentInput } from '../../tools/subagent.js';
import {
  buildPersonalInstructions,
  BTW_SYSTEM_INSTRUCTION,
  formatHistorySenderLabel,
} from '../prompt-builder.js';
import type { AdapterRunContext, AdapterSideQuestionContext } from '../types.js';
import {
  agentLoopAbortError,
  buildEphemeralSubAgentPersona,
  DEFAULT_EPHEMERAL_SUBAGENT_TOOLS,
  DEFAULT_SUBAGENT_STEPS,
  DEFAULT_SUBAGENT_TIMEOUT_MS,
  getPersonalRetryLimits,
  MAX_SUBAGENT_STEPS_CAP,
  MAX_SUBAGENT_STEPS_DEFAULT,
  type PersonalAgentOptions,
  resolveEffectivePersona,
  resolveModelForPersona,
  SUBAGENT_FORBIDDEN_TOOLS,
} from './model-and-persona.js';
import { buildPersonalTools } from './tool-builder.js';

const DEFAULT_EPHEMERAL_SUBAGENT_PROMPT =
  'You are an ephemeral sub-agent created to complete a single delegated task in an isolated context. Work thoroughly using only your assigned tools, verify concrete facts before stating conclusions, do not ask follow-up questions, and return a concise, structured report for the parent assistant.';

function formatSubagentReportMeta(params: {
  completedSteps: number;
  usage: TokenUsage | undefined;
  startedAt: number;
}): string {
  const elapsedSec = ((Date.now() - params.startedAt) / 1000).toFixed(1);
  const parts = [`steps=${params.completedSteps}`];
  if (params.usage) {
    parts.push(
      `tokens=${params.usage.totalTokens} (in=${params.usage.inputTokens}, out=${params.usage.outputTokens})`,
    );
  }
  parts.push(`duration=${elapsedSec}s`);
  return parts.join(' | ');
}

function formatCancellationError(signal: AbortSignal, fallback: string): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(fallback);
}

export async function runSubAgent(params: {
  options: PersonalAgentOptions;
  mcpManager: McpManager;
  parentCtx: AdapterRunContext;
  parentToolCtx: ToolExecContext;
  parentSkills: readonly Skill[];
  parentMcpTools: readonly ResolvedMcpTool[];
  availablePluginAgents: readonly PluginAgent[];
  semaphore: AsyncSemaphore;
  depth?: number;
  input: DelegateAgentInput;
  onMutation: () => void;
  onAbort: (error: Error) => void;
  onUsage?: (usage: TokenUsage) => void;
}): Promise<string> {
  const {
    options,
    mcpManager,
    parentCtx,
    parentToolCtx,
    parentSkills,
    parentMcpTools,
    availablePluginAgents,
    semaphore,
    input,
    onMutation,
  } = params;
  const { signal } = parentCtx;

  if (parentCtx.pluginAgent || (params.depth ?? 0) >= 1) {
    throw new Error('Sub-agents are not allowed to spawn nested sub-agents.');
  }
  signal.throwIfAborted();

  const requestedAgent = input.agent?.trim();
  const subPrompt = input.context?.trim()
    ? `${input.task.trim()}\n\n[Delegated Context]\n${input.context.trim()}`
    : input.task.trim();
  const retryLimits = getPersonalRetryLimits(options);
  const isSiwc = parentCtx.persona?.provider === 'chatgpt-oauth';
  const startedAt = Date.now();
  let ownUsage: TokenUsage | undefined;

  const trackUsage = (rawUsage: unknown) => {
    const subUsage = normalizeAiSdkUsage(rawUsage, { includeContextUsed: false });
    if (!subUsage) return;
    ownUsage = ownUsage ? addTokenUsage(ownUsage, subUsage) : subUsage;
    params.onUsage?.(subUsage);
  };

  if (requestedAgent) {
    const needle = requestedAgent.toLowerCase().replace(/^@+/, '');

    // Re-resolve live capabilities so a plugin deactivated mid-parent-turn cannot be delegated to.
    const freshAgents = options.plugins
      ? resolvePersonalCapabilities({
          workspacePath: parentCtx.task.workspacePath,
          persona: parentCtx.persona,
          repos: {
            skills: options.skills,
            plugins: options.plugins,
            mcpServers: options.mcpServers,
          },
          dataDir: options.dataDir,
        }).pluginAgents
      : availablePluginAgents;

    const target = freshAgents.find(
      (a) =>
        a.slug.toLowerCase() === needle
        || a.id.toLowerCase() === needle
        || a.name.toLowerCase() === needle,
    );
    if (!target) {
      const list = freshAgents.map((a) => `@${a.slug} (${a.name})`).join(', ');
      throw new Error(
        `Plugin agent "${requestedAgent}" was not found or is disabled.${list ? ` Available plugin agents: ${list}` : ''}`,
      );
    }

    const narrowedTools = input.tools !== undefined
      ? (() => {
          const requestedSet = new Set(input.tools.map((t) => t.trim()).filter(Boolean));
          return target.enabledTools.filter(
            (name) => requestedSet.has(name) && !SUBAGENT_FORBIDDEN_TOOLS.has(name),
          );
        })()
      : target.enabledTools.filter((name) => !SUBAGENT_FORBIDDEN_TOOLS.has(name));

    const targetCap = Math.min(Math.max(1, target.maxSteps ?? MAX_SUBAGENT_STEPS_CAP), MAX_SUBAGENT_STEPS_CAP);
    const maxSteps = Math.min(
      Math.max(1, input.maxSteps ?? target.maxSteps ?? MAX_SUBAGENT_STEPS_DEFAULT),
      targetCap,
    );
    const narrowedTarget: PluginAgent = {
      ...target,
      enabledTools: narrowedTools,
      maxSteps,
    };

    const subPersona = resolveEffectivePersona(parentCtx.persona, narrowedTarget);
    const model = await resolveModelForPersona(options, subPersona, signal, narrowedTarget);

    if (semaphore.isFull) {
      parentToolCtx.onOutput?.(`⏳ 排队等待并发槽位（@${target.slug}）...\n`);
    }
    const acquired = await semaphore.acquire(signal);
    if (!acquired) {
      throw formatCancellationError(signal, `Plugin agent @${target.slug} cancelled`);
    }

    try {
      signal.throwIfAborted();
      parentToolCtx.onOutput?.(`▶ 启动插件子智能体 ${target.name} (@${target.slug})...\n`);

      const subCapabilities = resolvePersonalCapabilities({
        workspacePath: parentCtx.task.workspacePath,
        persona: subPersona,
        pluginAgent: narrowedTarget,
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
        pluginAgent: narrowedTarget,
        persona: subPersona,
      };

      const instructions = buildPersonalInstructions(subCtx, [], new Date(), {
        skills: subSkills,
        mcpSummaries,
        subagent: { role: target.name, kind: 'plugin', slug: target.slug },
      });

      const subTools = buildPersonalTools({
        ctx: parentCtx,
        effectivePersona: subPersona,
        memories: options.memories,
        plugins: options.plugins,
        siwc: options.siwc,
        artifactsRepo: options.artifactsRepo,
        availableSkills: subSkills,
        mcpTools,
        mcpManager,
        isSubAgent: true,
        subagentLabel: `@${target.slug}`,
        onMutation,
        delegateAgent: undefined,
      });

      const sdkReasoning =
        subPersona?.reasoningEffort === 'ultra' ? 'max' : subPersona?.reasoningEffort;

      const loopResult = await runPluginAgentLoop({
        model,
        instructions: instructions || undefined,
        messages: [{ role: 'user', content: subPrompt }],
        tools: subTools,
        signal,
        maxSteps,
        retry: retryLimits,
        streamText: options.streamText,
        ...(options.pluginAgentTimeoutMs !== undefined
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
            case 'attempt_usage':
              trackUsage(event.rawUsage);
              break;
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

      if (signal.aborted) {
        throw formatCancellationError(signal, `Plugin agent @${target.slug} cancelled`);
      }
      if (loopResult.aborted) {
        const error = agentLoopAbortError({ kind: 'plugin', slug: target.slug });
        params.onAbort(error);
        throw error;
      }

      const meta = formatSubagentReportMeta({
        completedSteps: loopResult.completedSteps,
        usage: ownUsage,
        startedAt,
      });
      parentToolCtx.onOutput?.(`\n✓ 完成（${meta}）\n`);
      return `[Plugin Agent: ${target.name} (@${target.slug}) | ${meta}]\n${loopResult.text.trim() || '(completed with empty output)'}`;
    } finally {
      semaphore.release();
    }
  }

  // Dynamic ephemeral temporary sub-agent path
  const runId = crypto.randomUUID().slice(0, 8);
  const role = input.role?.trim() || '临时子智能体';
  const parentToolSet = new Set(parentCtx.persona?.enabledTools ?? listRegisteredToolNames());

  let allowedLocalTools: string[] = [];
  let subMcpTools: ResolvedMcpTool[] = [];
  const deniedTools: string[] = [];

  if (input.tools === undefined) {
    allowedLocalTools = DEFAULT_EPHEMERAL_SUBAGENT_TOOLS.filter(
      (name) => parentToolSet.has(name) && !SUBAGENT_FORBIDDEN_TOOLS.has(name),
    );
  } else {
    const mcpByExposedName = new Map(parentMcpTools.map((tool) => [tool.exposedName, tool]));
    const seen = new Set<string>();
    for (const rawName of input.tools) {
      const name = rawName.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      if (SUBAGENT_FORBIDDEN_TOOLS.has(name)) {
        deniedTools.push(name);
        continue;
      }
      if (TOOL_REGISTRY.has(name)) {
        if (parentToolSet.has(name)) {
          allowedLocalTools.push(name);
        } else {
          deniedTools.push(name);
        }
        continue;
      }
      const mcpMatch = mcpByExposedName.get(name);
      if (mcpMatch) {
        subMcpTools.push(mcpMatch);
      } else {
        deniedTools.push(name);
      }
    }
  }

  const parentStepCap = parentCtx.persona?.maxSteps
    ? Math.max(1, parentCtx.persona.maxSteps)
    : MAX_SUBAGENT_STEPS_CAP;
  const maxSteps = Math.min(
    Math.max(1, input.maxSteps ?? DEFAULT_SUBAGENT_STEPS),
    MAX_SUBAGENT_STEPS_CAP,
    parentStepCap,
  );
  const systemPrompt = input.instructions?.trim()
    ? `${DEFAULT_EPHEMERAL_SUBAGENT_PROMPT}\n\n${input.instructions.trim()}`
    : DEFAULT_EPHEMERAL_SUBAGENT_PROMPT;
  const subPersona = buildEphemeralSubAgentPersona(parentCtx.persona, {
    runId,
    role,
    systemPrompt,
    enabledTools: allowedLocalTools,
    maxSteps,
  });
  const model = await resolveModelForPersona(options, subPersona, signal);

  if (semaphore.isFull) {
    parentToolCtx.onOutput?.(`⏳ 排队等待并发槽位（${role}）...\n`);
  }
  const acquired = await semaphore.acquire(signal);
  if (!acquired) {
    throw formatCancellationError(signal, `Sub-agent "${role}" cancelled`);
  }

  const timeoutMs = Math.max(50, options.subagentTimeoutMs ?? DEFAULT_SUBAGENT_TIMEOUT_MS);
  const { signal: subSignal, cleanup: cleanupTimeout, didTimeout } = composeTimeoutSignal(
    signal,
    timeoutMs,
    `Sub-agent "${role}"`,
  );

  try {
    subSignal.throwIfAborted();
    const grantedToolNames = [
      ...allowedLocalTools,
      ...subMcpTools.map((t) => t.exposedName),
    ];
    parentToolCtx.onOutput?.(
      `▶ 启动临时子智能体「${role}」（工具: ${grantedToolNames.join(', ') || '无'} · 上限 ${maxSteps} 步）...\n`,
    );
    if (deniedTools.length > 0) {
      parentToolCtx.onOutput?.(`[权限收窄：已忽略未授权或禁止工具 ${deniedTools.join(', ')}]\n`);
    }

    const subSkills = allowedLocalTools.includes('use_skill') ? parentSkills : [];
    const subMcpSummaries = subMcpTools.length > 0
      ? Array.from(
          subMcpTools.reduce((acc, tool) => {
            const existing = acc.get(tool.server.id);
            if (existing) {
              existing.toolCount += 1;
            } else {
              acc.set(tool.server.id, {
                serverId: tool.server.id,
                slug: tool.server.slug,
                name: tool.server.name,
                toolCount: 1,
              });
            }
            return acc;
          }, new Map<string, { serverId: string; slug: string; name: string; toolCount: number }>()).values(),
        )
      : [];

    const subCtx: AdapterRunContext = {
      ...parentCtx,
      pluginAgent: undefined,
      persona: subPersona,
      signal: subSignal,
    };

    const instructions = buildPersonalInstructions(subCtx, [], new Date(), {
      skills: subSkills,
      mcpSummaries: subMcpSummaries,
      subagent: { role, kind: 'ephemeral' },
    });

    const subTools = buildPersonalTools({
      ctx: subCtx,
      effectivePersona: subPersona,
      memories: options.memories,
      plugins: options.plugins,
      siwc: options.siwc,
      artifactsRepo: options.artifactsRepo,
      availableSkills: subSkills,
      mcpTools: subMcpTools,
      mcpManager,
      isSubAgent: true,
      subagentLabel: role,
      onMutation,
      delegateAgent: undefined,
    });

    const sdkReasoning =
      subPersona?.reasoningEffort === 'ultra' ? 'max' : subPersona?.reasoningEffort;

    const loopResult = await runAgentLoop({
      model,
      instructions: instructions || undefined,
      messages: [{ role: 'user', content: subPrompt }],
      tools: subTools,
      signal: subSignal,
      maxSteps,
      retry: retryLimits,
      streamText: options.streamText,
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
            parentToolCtx.onOutput?.(`\n[${role} -> ${event.toolName}]\n`);
            break;
          case 'tool_end':
            if (event.isError) {
              parentToolCtx.onOutput?.(`\n[${role} ! ${event.toolName}: ${event.outputText}]\n`);
            }
            break;
          case 'step_usage':
          case 'attempt_usage':
            trackUsage(event.rawUsage);
            break;
          case 'retry':
            console.warn(
              `[l2y-server] Personal subagent stream interrupted (task=${parentCtx.task.id}, role=${role}), retrying ${event.attempt}/${event.maxAttempts}:`,
              event.error instanceof Error ? event.error.message : String(event.error),
            );
            if (!event.continuing) {
              parentToolCtx.onOutput?.(
                `\n[${role} · 连接中断，正在自动重试 (${event.attempt}/${event.maxAttempts})...]\n`,
              );
            }
            break;
        }
      },
    });

    if (signal.aborted) {
      throw formatCancellationError(signal, `Sub-agent "${role}" cancelled`);
    }
    if (loopResult.aborted) {
      const error = didTimeout()
        ? formatCancellationError(subSignal, `Sub-agent "${role}" timed out`)
        : agentLoopAbortError({ kind: 'ephemeral', role });
      params.onAbort(error);
      throw error;
    }

    const meta = formatSubagentReportMeta({
      completedSteps: loopResult.completedSteps,
      usage: ownUsage,
      startedAt,
    });
    parentToolCtx.onOutput?.(`\n✓ 完成（${meta}）\n`);
    return `[Sub-Agent: ${role} | ${meta}]\n${loopResult.text.trim() || '(completed with empty output)'}`;
  } finally {
    cleanupTimeout();
    semaphore.release();
  }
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
