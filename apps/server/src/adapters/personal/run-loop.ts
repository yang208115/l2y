import {
  addTokenUsage,
  DEFAULT_PERSONAL_MAX_STEPS,
  normalizeAiSdkUsage,
  tokenUsageEquals,
  truncateToolOutput,
  type TokenUsage,
} from '@l2y/shared';
import { hasToolCall } from 'ai';
import { AgentSteerController, runAgentLoop } from '../../core/agent-loop.js';
import {
  type CapsuleRouteResult,
  formatRelevantMemoryBlock,
  routeCapsules,
} from '../../core/capsule-router.js';
import { estimateTokens } from '../../core/context-analysis.js';
import { extractLeadingSlashSlug, resolvePersonalCapabilities } from '../../core/personal-capabilities.js';
import type { McpManager } from '../../mcp/manager.js';
import { AsyncSemaphore, runPluginAgentLoop } from '../../plugins/agent-runner.js';
import { extractSlashSkillInvocation } from '../../skills/loader.js';
import { captureChanges } from '../process.js';
import { buildPersonalInstructionSections, buildPersonalModelMessages } from '../prompt-builder.js';
import type { AdapterRunContext } from '../types.js';
import { buildStaticContextItems, createRuntimeSnapshotRecorder } from './context-snapshot.js';
import {
  agentLoopAbortError,
  DEFAULT_SUBAGENT_CONCURRENCY,
  getPersonalRetryLimits,
  type PersonalAgentOptions,
  resolveEffectivePersona,
  resolveModelForPersona,
} from './model-and-persona.js';
import { runSubAgent } from './subagent-and-btw.js';
import { buildPersonalTools } from './tool-builder.js';

export async function runPersonalTask(params: {
  options: PersonalAgentOptions;
  mcpManager: McpManager;
  activeSteerings: Map<string, { controller: AgentSteerController; artifacts: AdapterRunContext['artifacts'] }>;
  ctx: AdapterRunContext;
}): Promise<void> {
  const { options, mcpManager, activeSteerings, ctx } = params;
  const { signal, emit, persona, pluginAgent } = ctx;
  if (signal.aborted) return;

  const effectivePersona = resolveEffectivePersona(persona, pluginAgent);
  const model = await resolveModelForPersona(options, effectivePersona, signal, pluginAgent);

  const contextMemories = options.memories?.listForContext(ctx.task.workspacePath, 20) ?? [];
  const capabilities = resolvePersonalCapabilities({
    workspacePath: ctx.task.workspacePath,
    persona: effectivePersona,
    pluginAgent,
    repos: {
      skills: options.skills,
      plugins: options.plugins,
      mcpServers: options.mcpServers,
    },
    dataDir: options.dataDir,
  });
  const availableSkills = capabilities.skills;

  const slashActivation = extractSlashSkillInvocation(ctx.task.prompt, availableSkills);
  if (!slashActivation) {
    const leadingSlug = extractLeadingSlashSlug(ctx.task.prompt);
    const conflict = leadingSlug
      ? capabilities.conflicts.find((item) => item.slug.toLowerCase() === leadingSlug)
      : undefined;
    if (conflict) {
      throw new Error(
        `插件命令 "/${leadingSlug}" 因与本地技能冲突已暂停（${conflict.conflictingLabel}），请在「设置 → 插件」中解决冲突后再试。`,
      );
    }
  }
  const activatedSkills = slashActivation ? [slashActivation.skill] : [];

  const availablePluginAgents = capabilities.pluginAgents;
  const subagentDelegationEnabled = Boolean(
    !pluginAgent
    && (!effectivePersona || effectivePersona.enabledTools.includes('delegate_agent')),
  );

  const { tools: mcpTools, summaries: mcpSummaries } = await mcpManager.collectTools(
    capabilities.mcpServers,
    {
      workspacePath: ctx.task.workspacePath,
      signal,
    },
  );

  const profileCore = !pluginAgent && options.profileMemory
    ? options.profileMemory.getCoreProfile()
    : '';

  const instructionSections = buildPersonalInstructionSections(ctx, contextMemories, new Date(), {
    profileCore,
    skills: availableSkills,
    activatedSkills,
    pluginAgents: availablePluginAgents,
    subagentDelegationEnabled,
    mcpSummaries,
  });
  const instructions = [
    instructionSections.basePrompt,
    instructionSections.profileCore,
    instructionSections.runtimeContext,
    instructionSections.memories,
    instructionSections.skillsCatalog,
    instructionSections.activatedSkills,
    instructionSections.subagents,
    instructionSections.mcpSummaries,
  ]
    .filter(Boolean)
    .join('\n\n');

  const effectiveCtx: AdapterRunContext = slashActivation
    ? {
        ...ctx,
        task: {
          ...ctx.task,
          prompt: slashActivation.remainingPrompt || `请按照已激活技能 /${slashActivation.skill.slug} (${slashActivation.skill.name}) 的规范执行任务。`,
        },
      }
    : ctx;

  let routedCapsuleIds: string[] = [];
  let routedMethod: CapsuleRouteResult['method'] = 'none';
  let relevantMemoryBlock = '';
  if (!pluginAgent && options.profileMemory) {
    const capsules = options.profileMemory.getCapsules();
    if (capsules.length > 0) {
      const recentContext = ctx.history
        .filter(
          (m) =>
            m.senderType !== 'system'
            && m.id !== ctx.triggerMessageId
            && m.content.trim().length > 0,
        )
        .slice(-2)
        .map((m) => `${m.senderType}: ${m.content.trim().slice(0, 240)}`);

      try {
        const routerFn = options.capsuleRouter ?? routeCapsules;
        const routed = await routerFn({
          prompt: effectiveCtx.task.prompt,
          recentContext,
          capsules,
          settings: options.settings,
          siwc: options.siwc,
          signal,
        });
        routedCapsuleIds = routed.capsules.map((c) => c.id);
        routedMethod = routed.method;
        relevantMemoryBlock = formatRelevantMemoryBlock(routed.capsules);
      } catch (err) {
        if (signal.aborted) throw err;
      }
    }
  }

  const maxSteps = effectivePersona?.maxSteps ?? DEFAULT_PERSONAL_MAX_STEPS;
  let mutated = false;
  let mainStepsUsage: TokenUsage | undefined;
  let subAgentsUsage: TokenUsage | undefined;
  let lastEmittedUsage: TokenUsage | undefined;
  const emitCombinedUsage = () => {
    const combined =
      mainStepsUsage && subAgentsUsage
        ? addTokenUsage(mainStepsUsage, subAgentsUsage)
        : (mainStepsUsage ?? subAgentsUsage);
    if (!combined) return;
    const normalized: TokenUsage = {
      ...combined,
      ...(mainStepsUsage?.contextUsed !== undefined
        ? { contextUsed: mainStepsUsage.contextUsed }
        : {}),
    };
    if (mainStepsUsage?.contextUsed === undefined) {
      delete normalized.contextUsed;
    }
    if (tokenUsageEquals(normalized, lastEmittedUsage)) return;
    lastEmittedUsage = normalized;
    emit({ type: 'usage_updated', usage: normalized });
  };
  const isSiwc = effectivePersona?.provider === 'chatgpt-oauth';
  const promptCacheKey = pluginAgent ? undefined : ctx.task.roomId;
  const openAiCacheOptions = isSiwc
    ? {
        store: false,
        systemMessageMode: 'developer' as const,
        ...(promptCacheKey ? { promptCacheKey } : {}),
      }
    : effectivePersona?.provider === 'openai' && promptCacheKey
      ? { promptCacheKey }
      : undefined;
  const sdkReasoning =
    effectivePersona?.reasoningEffort === 'ultra' ? 'max' : effectivePersona?.reasoningEffort;

  // The SDK turns rejected tool calls into tool-error parts. Preserve an aborted delegation for the Hub.
  let delegatedAbort: Error | undefined;
  let askedQuestion = false;
  const subagentSemaphore = new AsyncSemaphore(
    Math.max(1, options.maxConcurrentSubagents ?? DEFAULT_SUBAGENT_CONCURRENCY),
  );
  const tools = buildPersonalTools({
    ctx: {
      ...ctx,
      emit: (event) => {
        if (event.type === 'questions_asked') {
          askedQuestion = true;
        }
        emit(event);
      },
    },
    effectivePersona,
    memories: options.memories,
    profileMemory: pluginAgent ? undefined : options.profileMemory,
    plugins: options.plugins,
    siwc: options.siwc,
    artifactsRepo: options.artifactsRepo,
    availableSkills,
    mcpTools,
    mcpManager,
    isSubAgent: Boolean(pluginAgent),
    onMutation: () => {
      mutated = true;
    },
    delegateAgent: !pluginAgent
      ? (input, toolCtx) =>
          runSubAgent({
            options,
            mcpManager,
            parentCtx: ctx,
            parentToolCtx: toolCtx,
            parentSkills: availableSkills,
            parentMcpTools: mcpTools,
            availablePluginAgents,
            semaphore: subagentSemaphore,
            depth: 0,
            input,
            onAbort: (error) => {
              delegatedAbort ??= error;
            },
            onMutation: () => {
              mutated = true;
            },
            onUsage: (subDelta) => {
              subAgentsUsage = subAgentsUsage
                ? addTokenUsage(subAgentsUsage, subDelta)
                : subDelta;
              emitCombinedUsage();
            },
          })
      : undefined,
  });

  const steerController = new AgentSteerController(signal);
  activeSteerings.set(ctx.task.id, {
    controller: steerController,
    artifacts: ctx.artifacts,
  });

  const l0MemoryTokens = estimateTokens(instructionSections.profileCore);
  const l1MemoryTokens = estimateTokens(relevantMemoryBlock);

  const staticContextItems = !pluginAgent && options.onContextSnapshot
    ? buildStaticContextItems({
        instructionSections,
        tools,
        availableSkills,
        availablePluginAgents,
        contextMemories,
        mcpTools,
        routedCapsuleIds,
        routedMethod,
        l0MemoryTokens,
        l1MemoryTokens,
      })
    : [];

  const recordRuntimeSnapshot = createRuntimeSnapshotRecorder({
    ctx,
    pluginAgent,
    effectivePersona,
    l1MemoryTokens,
    staticContextItems,
    onContextSnapshot: options.onContextSnapshot,
  });

  const initialMessages = buildPersonalModelMessages(effectiveCtx, {
    ...(relevantMemoryBlock ? { relevantMemoryBlock } : {}),
  });
  const retryLimits = getPersonalRetryLimits(options);
  const extraStopConditions = pluginAgent
    ? undefined
    : [hasToolCall('ask_question'), () => Boolean(delegatedAbort)];
  let loopResult: Awaited<ReturnType<typeof runAgentLoop>>;

  try {
    const runLoop = pluginAgent ? runPluginAgentLoop : runAgentLoop;
    loopResult = await runLoop({
      model,
      instructions: instructions || undefined,
      messages: initialMessages,
      tools,
      signal,
      maxSteps,
      retry: retryLimits,
      steering: steerController,
      extraStopConditions,
      canRetry: () => !askedQuestion && !delegatedAbort,
      streamText: options.streamText,
      ...(pluginAgent && options.pluginAgentTimeoutMs !== undefined
        ? { timeoutMs: options.pluginAgentTimeoutMs }
        : {}),
      generation: {
        ...(sdkReasoning ? { reasoning: sdkReasoning } : {}),
        ...(effectivePersona?.temperature !== undefined && !isSiwc
          ? { temperature: effectivePersona.temperature }
          : {}),
        ...(openAiCacheOptions
          ? {
              providerOptions: {
                openai: openAiCacheOptions,
              },
            }
          : {}),
      },
      onEvent: (event) => {
        switch (event.type) {
          case 'request_start':
            ctx.telemetry?.markRequestStart();
            break;
          case 'text_delta':
            emit({
              type: 'text_delta',
              delta: event.delta,
              ...(event.newSegment ? { newSegment: true } : {}),
            });
            break;
          case 'reasoning_delta':
            emit({ type: 'reasoning_delta', delta: event.delta });
            break;
          case 'tool_start':
            if (event.toolName === 'ask_question') {
              askedQuestion = true;
            }
            emit({
              type: 'tool_start',
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: event.input,
            });
            break;
          case 'tool_end':
            emit({
              type: 'tool_end',
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              isError: event.isError,
              outputSummary: truncateToolOutput(event.outputText),
            });
            break;
          case 'step_usage': {
            const stepUsage = normalizeAiSdkUsage(event.rawUsage, { includeContextUsed: true });
            if (stepUsage) {
              mainStepsUsage = mainStepsUsage
                ? addTokenUsage(mainStepsUsage, stepUsage)
                : stepUsage;
              recordRuntimeSnapshot(stepUsage, event.inputMessagesSnapshot);
              emitCombinedUsage();
            }
            break;
          }
          case 'attempt_usage': {
            const total = normalizeAiSdkUsage(event.rawUsage, { includeContextUsed: true });
            if (total) {
              mainStepsUsage = mainStepsUsage
                ? addTokenUsage(mainStepsUsage, total)
                : total;
              if (total.contextUsed === undefined && mainStepsUsage.contextUsed === undefined) {
                delete mainStepsUsage.contextUsed;
              }
              recordRuntimeSnapshot(total, event.inputMessagesSnapshot);
              emitCombinedUsage();
            }
            break;
          }
          case 'retry':
            console.warn(
              `[l2y-server] Personal stream interrupted (task=${ctx.task.id}), retrying ${event.attempt}/${event.maxAttempts}:`,
              event.error instanceof Error ? event.error.message : String(event.error),
            );
            emit({
              type: 'status',
              status: 'running',
              detail: event.continuing
                ? `连接中断，正在自动重试续接 (${event.attempt}/${event.maxAttempts})...`
                : `连接中断，正在自动重试 (${event.attempt}/${event.maxAttempts})...`,
            });
            break;
        }
      },
    });
  } finally {
    steerController.finish();
    activeSteerings.delete(ctx.task.id);
    if (mutated && ctx.task.workspacePath) await captureChanges(ctx);
  }
  if (signal.aborted) return;
  if (delegatedAbort) throw delegatedAbort;
  if (loopResult.aborted) {
    throw agentLoopAbortError(pluginAgent ? { kind: 'plugin', slug: pluginAgent.slug } : undefined);
  }
  emit({ type: 'completed', finalText: loopResult.text });
}
