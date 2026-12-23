import {
  parseSubagentToolCallId,
  type ChatMessage,
  type MessageSegment,
  type StreamingToolCall,
  type SubagentOrigin,
} from '@l2y/shared';

function splitToolsWithPlanExits<T extends StreamingToolCall>(
  calls: readonly T[],
  plans: ReadonlyMap<string, string>,
): MessageSegment[] {
  const out: MessageSegment[] = [];
  let pending: T[] = [];
  for (const call of calls) {
    if (call.toolName === 'exit_plan_mode') {
      if (pending.length > 0) {
        out.push({ type: 'tools', calls: pending });
        pending = [];
      }
      out.push({
        type: 'plan_exit',
        toolCallId: call.toolCallId,
        plan: plans.get(call.toolCallId) ?? '',
      });
    } else {
      pending.push(call);
    }
  }
  if (pending.length > 0) {
    out.push({ type: 'tools', calls: pending });
  }
  return out;
}

/**
 * Hydrate historical persisted messages that still record `exit_plan_mode` as a generic tool call
 * into chronological `plan_exit` segments using the full plan stored in `acp_messages`.
 */
export function hydrateLegacyPlanExitMessages(
  messages: ChatMessage[],
  getPlans: () => ReadonlyMap<string, string>,
): ChatMessage[] {
  const hasLegacy = messages.some(
    (msg) =>
      msg.toolCalls?.some((call) => call.toolName === 'exit_plan_mode')
      || msg.segments?.some(
        (seg) => seg.type === 'tools' && seg.calls.some((call) => call.toolName === 'exit_plan_mode'),
      ),
  );
  if (!hasLegacy) return messages;

  const plans = getPlans();
  return messages.map((msg) => {
    const hasInToolCalls = Boolean(msg.toolCalls?.some((call) => call.toolName === 'exit_plan_mode'));
    const hasInSegments = Boolean(
      msg.segments?.some(
        (seg) => seg.type === 'tools' && seg.calls.some((call) => call.toolName === 'exit_plan_mode'),
      ),
    );
    if (!hasInToolCalls && !hasInSegments) return msg;

    const remainingToolCalls = msg.toolCalls?.filter((call) => call.toolName !== 'exit_plan_mode');
    let nextSegments = msg.segments;

    if (msg.segments?.length) {
      nextSegments = msg.segments.flatMap((seg) =>
        seg.type === 'tools' && seg.calls.some((call) => call.toolName === 'exit_plan_mode')
          ? splitToolsWithPlanExits(seg.calls, plans)
          : [seg],
      );
    } else if (msg.toolCalls?.length) {
      const synthesized: MessageSegment[] = [];
      if (msg.reasoning) {
        synthesized.push({
          type: 'reasoning',
          content: msg.reasoning,
          durationMs: msg.reasoningDurationMs ?? 0,
        });
      }
      synthesized.push(...splitToolsWithPlanExits(msg.toolCalls, plans));
      if (msg.content) {
        synthesized.push({ type: 'text', content: msg.content });
      }
      nextSegments = synthesized;
    }

    return {
      ...msg,
      toolCalls: remainingToolCalls?.length ? remainingToolCalls : undefined,
      segments: nextSegments?.length ? nextSegments : undefined,
    };
  });
}

/**
 * Hydrate historical Agy messages whose tool calls only persisted truncated `inputSummary`
 * by extracting full commands/arguments from `acp_messages`.
 */
export function hydrateLegacyToolCallDetails(
  messages: ChatMessage[],
  getDetails: () => ReadonlyMap<string, string>,
): ChatMessage[] {
  const needsHydration = messages.some(
    (msg) =>
      msg.senderType === 'agy'
      && (
        msg.toolCalls?.some((call) => call.toolName !== 'exit_plan_mode' && call.inputDetail === undefined)
        || msg.segments?.some(
          (seg) =>
            seg.type === 'tools'
            && seg.calls.some((call) => call.toolName !== 'exit_plan_mode' && call.inputDetail === undefined),
        )
      ),
  );
  if (!needsHydration) return messages;

  const details = getDetails();
  if (details.size === 0) return messages;

  const hydrateCall = <
    T extends NonNullable<ChatMessage['toolCalls']>[number] | StreamingToolCall,
  >(
    call: T,
  ): T => {
    if (call.toolName === 'exit_plan_mode' || call.inputDetail !== undefined) return call;
    const detail = details.get(call.toolCallId);
    if (!detail || detail === call.inputSummary) return call;
    return { ...call, inputDetail: detail };
  };

  return messages.map((msg) => {
    if (msg.senderType !== 'agy') return msg;

    let toolCallsChanged = false;
    const nextToolCalls = msg.toolCalls?.map((call) => {
      const next = hydrateCall(call);
      if (next !== call) toolCallsChanged = true;
      return next;
    });

    let segmentsChanged = false;
    const nextSegments = msg.segments?.map((seg) => {
      if (seg.type !== 'tools') return seg;
      let segChanged = false;
      const nextCalls = seg.calls.map((call) => {
        const next = hydrateCall(call);
        if (next !== call) segChanged = true;
        return next;
      });
      if (!segChanged) return seg;
      segmentsChanged = true;
      return { ...seg, calls: nextCalls };
    });

    if (!toolCallsChanged && !segmentsChanged) return msg;
    return {
      ...msg,
      ...(toolCallsChanged && nextToolCalls ? { toolCalls: nextToolCalls } : {}),
      ...(segmentsChanged && nextSegments ? { segments: nextSegments } : {}),
    };
  });
}

/**
 * Hydrate historical Agy messages whose subagent tool calls lack resolved `subagent` role metadata.
 */
export async function hydrateSubagentToolCallOrigins(
  messages: ChatMessage[],
  resolveOrigin: (
    subagentConversationId: string,
  ) => SubagentOrigin | undefined | Promise<SubagentOrigin | undefined>,
): Promise<ChatMessage[]> {
  const uniqueSubIds = new Map<string, string>();
  const collectCall = (
    call: NonNullable<ChatMessage['toolCalls']>[number] | StreamingToolCall,
  ): void => {
    const parsed = parseSubagentToolCallId(call.toolCallId);
    if (!parsed || call.subagent?.role) return;
    const key = parsed.subagentConversationId.toLowerCase();
    if (!uniqueSubIds.has(key)) {
      uniqueSubIds.set(key, parsed.subagentConversationId);
    }
  };
  for (const msg of messages) {
    if (msg.senderType !== 'agy') continue;
    msg.toolCalls?.forEach(collectCall);
    for (const seg of msg.segments ?? []) {
      if (seg.type === 'tools') seg.calls.forEach(collectCall);
    }
  }
  if (uniqueSubIds.size === 0) return messages;

  const resolvedMap = new Map<string, SubagentOrigin | undefined>();
  await Promise.all(
    [...uniqueSubIds.entries()].map(async ([key, subId]) => {
      resolvedMap.set(key, await resolveOrigin(subId));
    }),
  );

  const hydrateCall = <
    T extends NonNullable<ChatMessage['toolCalls']>[number] | StreamingToolCall,
  >(
    call: T,
  ): T => {
    const parsed = parseSubagentToolCallId(call.toolCallId);
    if (!parsed || call.subagent?.role) return call;
    const origin = resolvedMap.get(parsed.subagentConversationId.toLowerCase());
    if (!origin) return call;
    if (
      call.subagent
      && call.subagent.conversationId === origin.conversationId
      && call.subagent.role === origin.role
      && call.subagent.typeName === origin.typeName
    ) {
      return call;
    }
    return { ...call, subagent: origin };
  };

  return messages.map((msg) => {
    if (msg.senderType !== 'agy') return msg;

    let toolCallsChanged = false;
    const nextToolCalls = msg.toolCalls?.map((call) => {
      const next = hydrateCall(call);
      if (next !== call) toolCallsChanged = true;
      return next;
    });

    let segmentsChanged = false;
    const nextSegments = msg.segments?.map((seg) => {
      if (seg.type !== 'tools') return seg;
      let segChanged = false;
      const nextCalls = seg.calls.map((call) => {
        const next = hydrateCall(call);
        if (next !== call) segChanged = true;
        return next;
      });
      if (!segChanged) return seg;
      segmentsChanged = true;
      return { ...seg, calls: nextCalls };
    });

    if (!toolCallsChanged && !segmentsChanged) return msg;
    return {
      ...msg,
      ...(toolCallsChanged && nextToolCalls ? { toolCalls: nextToolCalls } : {}),
      ...(segmentsChanged && nextSegments ? { segments: nextSegments } : {}),
    };
  });
}
