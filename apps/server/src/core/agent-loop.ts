import crypto from 'node:crypto';
import { normalizeAiSdkUsage } from '@l2y/shared';
import {
  experimental_createSteering,
  stepCountIs,
  streamText,
  type LanguageModel,
  type ModelMessage,
  type StopCondition,
  type TextStreamPart,
  type ToolSet,
  type UserModelMessage,
} from 'ai';
import {
  buildContinuationPrompt,
  computeStreamRetryDelayMs,
  createContinuationOverlapDeduper,
  DEFAULT_MAX_STREAM_RETRIES,
  DEFAULT_MAX_TOTAL_STREAM_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
  isRetryableStreamError,
  sleepWithSignal,
} from '../adapters/personal-stream-retry.js';

export type AgentLoopStreamTextFn = (
  options: Parameters<typeof streamText<ToolSet>>[0],
) => {
  fullStream: AsyncIterable<TextStreamPart<ToolSet>>;
};

export interface AgentGenerationOptions {
  reasoning?: Parameters<typeof streamText<ToolSet>>[0]['reasoning'];
  temperature?: number;
  providerOptions?: Parameters<typeof streamText<ToolSet>>[0]['providerOptions'];
}

export interface AgentRetryOptions {
  maxStreamRetries?: number;
  maxTotalStreamRetries?: number;
  retryBaseDelayMs?: number;
}

export interface AgentSteerResult {
  steered: boolean;
  reason?: string;
  delivery?: Promise<'delivered' | 'not_delivered'>;
}

export type AgentLoopEvent =
  | { type: 'request_start' }
  | { type: 'text_delta'; delta: string; newSegment?: boolean }
  | { type: 'reasoning_delta'; delta: string }
  | { type: 'tool_start'; toolCallId: string; toolName: string; input: unknown }
  | { type: 'tool_end'; toolCallId: string; toolName: string; isError: boolean; outputText: string }
  | { type: 'steering_delivered'; id: string; message: ModelMessage }
  | {
      type: 'step_usage';
      rawUsage: unknown;
      /** Shallow copy captured during finish-step (before onStepEnd commits this step's output). */
      inputMessagesSnapshot: readonly ModelMessage[];
    }
  | {
      type: 'attempt_usage';
      rawUsage: unknown;
      /** Fallback usage when an attempt finishes without any non-empty finish-step usage. */
      inputMessagesSnapshot: readonly ModelMessage[];
    }
  | {
      type: 'retry';
      attempt: number;
      maxAttempts: number;
      continuing: boolean;
      delayMs: number;
      error: unknown;
    };

export interface RunAgentLoopOptions {
  model: LanguageModel;
  instructions?: string;
  messages: ModelMessage[];
  tools?: ToolSet;
  signal: AbortSignal;
  maxSteps: number;
  generation?: AgentGenerationOptions;
  retry?: AgentRetryOptions;
  steering?: AgentSteerController;
  extraStopConditions?: Array<StopCondition<ToolSet>>;
  canRetry?: () => boolean;
  onEvent: (event: AgentLoopEvent) => void;
  streamText?: AgentLoopStreamTextFn;
}

export interface AgentLoopResult {
  text: string;
  completedSteps: number;
  committedMessages: ModelMessage[];
  finishReason?: string;
  aborted: boolean;
}

interface SteerEntry {
  id: string;
  userMessage: UserModelMessage;
  delivered: boolean;
  settled: boolean;
  resolveDelivery: (status: 'delivered' | 'not_delivered') => void;
  deliveryPromise: Promise<'delivered' | 'not_delivered'>;
}

/**
 * Coordinates mid-turn steering across stream retry attempts for a single loop run.
 * AI SDK steering instances cannot be reused across calls, so each attempt binds
 * a fresh instance while preserving pending steer deliveries across retries.
 */
export class AgentSteerController {
  private currentSteering: ReturnType<typeof experimental_createSteering> | undefined;
  private readonly entries: SteerEntry[] = [];
  private finished = false;

  constructor(private readonly signal: AbortSignal) {}

  attachAttemptSteering(steering: ReturnType<typeof experimental_createSteering>): void {
    this.currentSteering = steering;
    for (const entry of this.entries) {
      if (entry.delivered || entry.settled) continue;
      const outcomePromise = steering.steer(entry.userMessage, { id: entry.id });
      void outcomePromise.then((outcome) => {
        if (outcome.type === 'delivered' && !entry.settled) {
          entry.delivered = true;
          entry.settled = true;
          entry.resolveDelivery('delivered');
        }
      });
    }
  }

  detachAttemptSteering(): void {
    this.currentSteering = undefined;
  }

  consumeDeliveredUncommitted(committedSteerIds: Set<string>): UserModelMessage[] {
    const messages: UserModelMessage[] = [];
    for (const entry of this.entries) {
      if (entry.delivered && !committedSteerIds.has(entry.id)) {
        committedSteerIds.add(entry.id);
        messages.push(entry.userMessage);
      }
    }
    return messages;
  }

  async steer(userMessage: UserModelMessage): Promise<AgentSteerResult> {
    if (this.finished || this.signal.aborted) {
      return { steered: false, reason: 'No active Personal task to steer.' };
    }

    let resolveDelivery!: (status: 'delivered' | 'not_delivered') => void;
    const deliveryPromise = new Promise<'delivered' | 'not_delivered'>((resolve) => {
      resolveDelivery = resolve;
    });
    const entry: SteerEntry = {
      id: crypto.randomUUID(),
      userMessage,
      delivered: false,
      settled: false,
      resolveDelivery,
      deliveryPromise,
    };

    if (this.currentSteering) {
      const outcomePromise = this.currentSteering.steer(userMessage, { id: entry.id });
      const immediate = await Promise.race([
        outcomePromise,
        Promise.resolve('pending' as const),
      ]);
      if (immediate !== 'pending' && immediate.type === 'not-delivered') {
        if (immediate.reason !== 'error') {
          entry.settled = true;
          entry.resolveDelivery('not_delivered');
          return {
            steered: false,
            reason: `Steering not delivered (${immediate.reason}).`,
          };
        }
      } else {
        void outcomePromise.then((outcome) => {
          if (outcome.type === 'delivered' && !entry.settled) {
            entry.delivered = true;
            entry.settled = true;
            entry.resolveDelivery('delivered');
          }
        });
      }
    }

    if (this.finished || this.signal.aborted) {
      if (!entry.settled) {
        entry.settled = true;
        entry.resolveDelivery('not_delivered');
      }
      return { steered: false, reason: 'No active Personal task to steer.' };
    }

    this.entries.push(entry);
    return {
      steered: true,
      delivery: entry.deliveryPromise,
    };
  }

  finish(): void {
    this.finished = true;
    this.currentSteering = undefined;
    for (const entry of this.entries) {
      if (!entry.settled) {
        entry.settled = true;
        entry.resolveDelivery('not_delivered');
      }
    }
  }
}

export async function runAgentLoop(options: RunAgentLoopOptions): Promise<AgentLoopResult> {
  const {
    model,
    instructions,
    tools,
    signal,
    maxSteps,
    generation,
    retry,
    steering,
    extraStopConditions,
    canRetry: canRetryCallback,
    onEvent,
  } = options;

  let committedMessages: ModelMessage[] = [...options.messages];
  if (signal.aborted) {
    return { text: '', completedSteps: 0, committedMessages, aborted: true };
  }

  const maxStreamRetries = Math.max(0, retry?.maxStreamRetries ?? DEFAULT_MAX_STREAM_RETRIES);
  const maxTotalStreamRetries = Math.max(
    maxStreamRetries,
    retry?.maxTotalStreamRetries ?? DEFAULT_MAX_TOTAL_STREAM_RETRIES,
  );
  const retryBaseDelayMs = Math.max(0, retry?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS);
  const runStreamText = options.streamText ?? streamText;

  let finalText = '';
  let completedSteps = 0;
  let finishReason: string | undefined;
  let interruptedStepText = '';
  let stepRetries = 0;
  let totalRetries = 0;
  const committedSteerIds = new Set<string>();
  const textSegmentState: { lastKind: 'text' | 'other'; pendingNew: boolean } = {
    lastKind: 'other',
    pendingNew: false,
  };

  while (!signal.aborted) {
    const isContinuing = interruptedStepText.length > 0;
    const attemptBaseMessages: ModelMessage[] = isContinuing
      ? [
          ...committedMessages,
          { role: 'assistant', content: interruptedStepText },
          { role: 'user', content: buildContinuationPrompt(interruptedStepText) },
        ]
      : [...committedMessages];
    const attemptCommittedMessages: ModelMessage[] = [...attemptBaseMessages];

    const attemptSteering = steering ? experimental_createSteering() : undefined;
    if (steering && attemptSteering) {
      steering.attachAttemptSteering(attemptSteering);
    }

    let isContinuationStep = isContinuing;
    let deduper = isContinuationStep
      ? createContinuationOverlapDeduper(interruptedStepText)
      : undefined;
    let stepStartedToolCall = false;
    let sawAttemptFinishStep = false;
    let currentStepSteeringMessages: ModelMessage[] = [];
    const seenAttemptSteerIds = new Set<string>();
    const remainingSteps = Math.max(1, maxSteps - completedSteps);

    const emitTextDelta = (delta: string) => {
      const newSegment = textSegmentState.pendingNew;
      textSegmentState.pendingNew = false;
      textSegmentState.lastKind = 'text';
      finalText += delta;
      interruptedStepText += delta;
      onEvent({
        type: 'text_delta',
        delta,
        ...(newSegment ? { newSegment: true } : {}),
      });
    };

    const flushDeduper = () => {
      if (!deduper) return;
      const flushed = deduper.flush();
      if (flushed) emitTextDelta(flushed);
    };

    onEvent({ type: 'request_start' });

    try {
      const result = runStreamText({
        model,
        instructions: instructions || undefined,
        messages: attemptBaseMessages,
        tools,
        stopWhen: extraStopConditions?.length
          ? [stepCountIs(remainingSteps), ...extraStopConditions]
          : stepCountIs(remainingSteps),
        abortSignal: signal,
        maxRetries: 0,
        onError: () => {},
        ...(attemptSteering ? { experimental_steering: attemptSteering } : {}),
        onStepEnd: (stepResult) => {
          if (stepResult.finishReason === 'error') return;
          if (stepResult.experimental_steeringMessages?.length) {
            attemptCommittedMessages.push(...stepResult.experimental_steeringMessages);
          }
          if (stepResult.response.messages.length > 0) {
            attemptCommittedMessages.push(...stepResult.response.messages);
          }
          for (const steerId of seenAttemptSteerIds) {
            committedSteerIds.add(steerId);
          }
          seenAttemptSteerIds.clear();
          committedMessages = [...attemptCommittedMessages];
          completedSteps++;
          stepRetries = 0;
        },
        ...(generation?.reasoning !== undefined ? { reasoning: generation.reasoning } : {}),
        ...(generation?.temperature !== undefined ? { temperature: generation.temperature } : {}),
        ...(generation?.providerOptions !== undefined
          ? { providerOptions: generation.providerOptions }
          : {}),
      });

      for await (const part of result.fullStream) {
        if (signal.aborted || part.type === 'abort') {
          steering?.detachAttemptSteering();
          return { text: finalText, completedSteps, committedMessages, finishReason, aborted: true };
        }
        switch (part.type) {
          case 'start-step':
            onEvent({ type: 'request_start' });
            break;
          case 'steering-message':
            flushDeduper();
            currentStepSteeringMessages.push(part.message);
            seenAttemptSteerIds.add(part.id);
            isContinuationStep = false;
            deduper = undefined;
            interruptedStepText = '';
            textSegmentState.lastKind = 'other';
            textSegmentState.pendingNew = false;
            if (finalText.length > 0 && !finalText.endsWith('\n')) {
              finalText += '\n\n';
              onEvent({ type: 'text_delta', delta: '\n\n' });
            }
            onEvent({ type: 'steering_delivered', id: part.id, message: part.message });
            break;
          case 'reasoning-delta':
            // Suppress continuation reasoning chunks so mid-sentence retries do not split the active text segment.
            if (!isContinuationStep) {
              textSegmentState.lastKind = 'other';
              textSegmentState.pendingNew = false;
              onEvent({ type: 'reasoning_delta', delta: part.text });
            }
            break;
          case 'text-delta':
            if (deduper) {
              const out = deduper.push(part.text);
              if (out) emitTextDelta(out);
            } else {
              emitTextDelta(part.text);
            }
            break;
          case 'tool-call':
            flushDeduper();
            stepStartedToolCall = true;
            textSegmentState.lastKind = 'other';
            textSegmentState.pendingNew = false;
            onEvent({
              type: 'tool_start',
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              input: part.input,
            });
            break;
          case 'tool-result':
          case 'tool-error': {
            if (part.type === 'tool-result' && part.preliminary) break;
            const output = part.type === 'tool-error' ? part.error : part.output;
            onEvent({
              type: 'tool_end',
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              isError: part.type === 'tool-error',
              outputText: output instanceof Error ? output.message : String(output),
            });
            break;
          }
          case 'finish-step': {
            flushDeduper();
            if (textSegmentState.lastKind === 'text') {
              textSegmentState.pendingNew = true;
            }
            interruptedStepText = '';
            isContinuationStep = false;
            deduper = undefined;
            stepStartedToolCall = false;
            currentStepSteeringMessages = [];
            stepRetries = 0;
            // In AI SDK 7.1.4, finish-step fires before onStepEnd, so attemptCommittedMessages
            // does not yet contain this step's output. Snapshot a shallow copy before onStepEnd mutates it.
            if (normalizeAiSdkUsage(part.usage, { includeContextUsed: false })) {
              sawAttemptFinishStep = true;
              onEvent({
                type: 'step_usage',
                rawUsage: part.usage,
                inputMessagesSnapshot: [...attemptCommittedMessages],
              });
            }
            break;
          }
          case 'finish': {
            flushDeduper();
            finishReason = part.finishReason;
            if (
              !sawAttemptFinishStep
              && normalizeAiSdkUsage(part.totalUsage, { includeContextUsed: false })
            ) {
              onEvent({
                type: 'attempt_usage',
                rawUsage: part.totalUsage,
                inputMessagesSnapshot: [...attemptCommittedMessages],
              });
            }
            break;
          }
          case 'error':
            throw part.error;
        }
      }
      flushDeduper();
      steering?.detachAttemptSteering();
      break;
    } catch (error) {
      steering?.detachAttemptSteering();
      if (signal.aborted) {
        return { text: finalText, completedSteps, committedMessages, finishReason, aborted: true };
      }

      if (currentStepSteeringMessages.length > 0) {
        committedMessages = [...attemptCommittedMessages, ...currentStepSteeringMessages];
        for (const steerId of seenAttemptSteerIds) {
          committedSteerIds.add(steerId);
        }
        seenAttemptSteerIds.clear();
        currentStepSteeringMessages = [];
      }

      const canRetry =
        !stepStartedToolCall
        && (canRetryCallback ? canRetryCallback() : true)
        && stepRetries < maxStreamRetries
        && totalRetries < maxTotalStreamRetries
        && isRetryableStreamError(error);
      if (!canRetry) throw error;

      // Flush microtasks so any synchronously delivered steer outcome settles before building retry messages.
      if (steering) {
        await Promise.resolve();
        const extraDelivered = steering.consumeDeliveredUncommitted(committedSteerIds);
        if (extraDelivered.length > 0) {
          committedMessages = [...committedMessages, ...extraDelivered];
          isContinuationStep = false;
          deduper = undefined;
          interruptedStepText = '';
        }
      }

      stepRetries++;
      totalRetries++;
      const delayMs = computeStreamRetryDelayMs(error, stepRetries, retryBaseDelayMs);
      onEvent({
        type: 'retry',
        attempt: stepRetries,
        maxAttempts: maxStreamRetries,
        continuing: interruptedStepText.length > 0,
        delayMs,
        error,
      });
      await sleepWithSignal(delayMs, signal);
    }
  }

  return {
    text: finalText,
    completedSteps,
    committedMessages,
    finishReason,
    aborted: signal.aborted,
  };
}
