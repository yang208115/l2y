import {
  planTranslationKey,
  reasoningTranslationKey,
  titleTranslationKey,
  type ChatMessage,
  type MessageSegment,
  type Room,
  type StreamingDraft,
  type TranslateDraftInput,
  type TranslateMessageInput,
} from '@l2y/shared';
import { hydrateLegacyPlanExitMessages } from '../../db/repos.js';
import { getActiveTaskId, getDraftOp, type HubContext } from './types.js';

export async function translateMessageOp(
  hub: HubContext,
  roomId: string,
  messageId: string,
  input: TranslateMessageInput,
): Promise<ChatMessage> {
  if (!hub.utilityAi?.getStatus().configured) {
    throw new Error('请先在「设置 → 辅助 AI」中配置可用模型与密钥');
  }
  const room = hub.repos.rooms.getById(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }
  const rawMsg = hub.repos.messages.getById(messageId);
  if (!rawMsg || rawMsg.roomId !== roomId) {
    throw new Error(`Message not found: ${messageId}`);
  }

  const hydrated = hydrateLegacyPlanExitMessages(
    [rawMsg],
    () => hub.repos.acpMessages.findExitPlansByRoom(roomId),
  )[0];

  if (input.target === 'reasoning') {
    const segments = hydrated.segments ? [...hydrated.segments] : undefined;
    if (segments?.length) {
      const targetIndex =
        input.segmentIndex !== undefined
          ? input.segmentIndex
          : segments.findIndex((seg) => seg.type === 'reasoning');
      const targetSeg = targetIndex >= 0 ? segments[targetIndex] : undefined;
      if (!targetSeg || targetSeg.type !== 'reasoning' || !targetSeg.content.trim()) {
        throw new Error('Reasoning content not found in message');
      }
      const key = reasoningTranslationKey(targetSeg.content);
      hub.bus.emit(roomId, {
        type: 'translation_status',
        roomId,
        key,
        target: 'reasoning',
        status: 'running',
      });
      try {
        const translated = await hub.utilityAi.translateReasoning(targetSeg.content, {
          force: input.force,
        });
        if (!translated) {
          hub.bus.emit(roomId, {
            type: 'translation_status',
            roomId,
            key,
            target: 'reasoning',
            status: 'done',
          });
          return hydrated;
        }
        segments[targetIndex] = { ...targetSeg, translatedContent: translated };
        const reasoningTranslated = segments
          .filter((seg): seg is Extract<MessageSegment, { type: 'reasoning' }> => seg.type === 'reasoning')
          .map((seg) => seg.translatedContent?.trim() || '')
          .filter(Boolean)
          .join('\n\n');
        const updated = hub.repos.messages.updateTranslations(messageId, {
          segments,
          ...(reasoningTranslated ? { reasoningTranslated } : {}),
        })!;
        hub.bus.emit(roomId, { type: 'message_updated', message: updated });
        hub.bus.emit(roomId, {
          type: 'translation_status',
          roomId,
          key,
          target: 'reasoning',
          status: 'done',
        });
        return updated;
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        hub.bus.emit(roomId, {
          type: 'translation_status',
          roomId,
          key,
          target: 'reasoning',
          status: 'error',
          error: errorMsg.slice(0, 200),
        });
        throw err;
      }
    }

    if (!hydrated.reasoning?.trim()) {
      throw new Error('Reasoning content not found in message');
    }
    const key = reasoningTranslationKey(hydrated.reasoning);
    hub.bus.emit(roomId, {
      type: 'translation_status',
      roomId,
      key,
      target: 'reasoning',
      status: 'running',
    });
    try {
      const translated = await hub.utilityAi.translateReasoning(hydrated.reasoning, {
        force: input.force,
      });
      if (!translated) {
        hub.bus.emit(roomId, {
          type: 'translation_status',
          roomId,
          key,
          target: 'reasoning',
          status: 'done',
        });
        return hydrated;
      }
      const updated = hub.repos.messages.updateTranslations(messageId, {
        reasoningTranslated: translated,
      })!;
      hub.bus.emit(roomId, { type: 'message_updated', message: updated });
      hub.bus.emit(roomId, {
        type: 'translation_status',
        roomId,
        key,
        target: 'reasoning',
        status: 'done',
      });
      return updated;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      hub.bus.emit(roomId, {
        type: 'translation_status',
        roomId,
        key,
        target: 'reasoning',
        status: 'error',
        error: errorMsg.slice(0, 200),
      });
      throw err;
    }
  }

  const segments = hydrated.segments ? [...hydrated.segments] : [];
  let targetIndex = -1;
  if (input.toolCallId) {
    targetIndex = segments.findIndex(
      (seg) => seg.type === 'plan_exit' && seg.toolCallId === input.toolCallId,
    );
  } else if (input.segmentIndex !== undefined) {
    targetIndex = input.segmentIndex;
  } else {
    targetIndex = segments.findIndex((seg) => seg.type === 'plan_exit');
  }

  const targetSeg = targetIndex >= 0 ? segments[targetIndex] : undefined;
  if (!targetSeg || targetSeg.type !== 'plan_exit' || !targetSeg.plan.trim()) {
    throw new Error('Plan content not found in message');
  }

  const key = planTranslationKey(targetSeg.toolCallId);
  hub.bus.emit(roomId, {
    type: 'translation_status',
    roomId,
    key,
    target: 'plan',
    status: 'running',
  });
  try {
    const translated = await hub.utilityAi.translatePlan(targetSeg.plan, {
      force: input.force,
    });
    if (!translated) {
      hub.bus.emit(roomId, {
        type: 'translation_status',
        roomId,
        key,
        target: 'plan',
        status: 'done',
      });
      return hydrated;
    }
    segments[targetIndex] = { ...targetSeg, translatedPlan: translated };
    const updated = hub.repos.messages.updateTranslations(messageId, { segments })!;
    hub.bus.emit(roomId, { type: 'message_updated', message: updated });
    hub.bus.emit(roomId, {
      type: 'translation_status',
      roomId,
      key,
      target: 'plan',
      status: 'done',
    });
    return updated;
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    hub.bus.emit(roomId, {
      type: 'translation_status',
      roomId,
      key,
      target: 'plan',
      status: 'error',
      error: errorMsg.slice(0, 200),
    });
    throw err;
  }
}

export async function translateDraftOp(
  hub: HubContext,
  roomId: string,
  input: TranslateDraftInput,
): Promise<{ draft?: StreamingDraft; message?: ChatMessage }> {
  if (!hub.utilityAi?.getStatus().configured) {
    throw new Error('请先在「设置 → 辅助 AI」中配置可用模型与密钥');
  }
  const room = hub.repos.rooms.getById(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }

  const activeTaskId = getActiveTaskId(hub, roomId);
  const activeHandle = activeTaskId ? hub.runningTasks.get(activeTaskId) : undefined;
  const planSeg = activeHandle?.draft.segments?.find(
    (seg): seg is Extract<MessageSegment, { type: 'plan_exit' }> =>
      seg.type === 'plan_exit' && seg.toolCallId === input.toolCallId,
  );

  if (!planSeg) {
    // Fallback if the task finished right before the user clicked translate.
    const recent = hub.repos.messages.listByRoom(roomId, 30);
    for (let i = recent.length - 1; i >= 0; i--) {
      const msg = recent[i];
      if (msg.segments?.some((seg) => seg.type === 'plan_exit' && seg.toolCallId === input.toolCallId)) {
        const updated = await translateMessageOp(hub, roomId, msg.id, {
          target: 'plan',
          toolCallId: input.toolCallId,
          force: input.force,
        });
        return { message: updated };
      }
    }
    throw new Error('Plan content not found in active draft');
  }

  if (!planSeg.plan.trim()) {
    throw new Error('Plan content is empty');
  }

  const key = planTranslationKey(input.toolCallId);
  hub.bus.emit(roomId, {
    type: 'translation_status',
    roomId,
    key,
    target: 'plan',
    status: 'running',
  });

  try {
    const translated = await hub.utilityAi.translatePlan(planSeg.plan, {
      force: input.force,
    });
    if (!translated) {
      hub.bus.emit(roomId, {
        type: 'translation_status',
        roomId,
        key,
        target: 'plan',
        status: 'done',
      });
      return { draft: getDraftOp(hub, roomId) };
    }

    const currentHandle = activeTaskId ? hub.runningTasks.get(activeTaskId) : undefined;
    if (currentHandle?.draft.segments) {
      const idx = currentHandle.draft.segments.findIndex(
        (seg) => seg.type === 'plan_exit' && seg.toolCallId === input.toolCallId && seg.plan === planSeg.plan,
      );
      if (idx >= 0) {
        const nextSegments = [...currentHandle.draft.segments];
        const current = nextSegments[idx];
        if (current.type === 'plan_exit') {
          nextSegments[idx] = { ...current, translatedPlan: translated };
          currentHandle.draft = {
            ...currentHandle.draft,
            segments: nextSegments,
          };
          hub.bus.emit(roomId, {
            type: 'draft_updated',
            roomId,
            draft: currentHandle.draft,
          });
          hub.bus.emit(roomId, {
            type: 'translation_status',
            roomId,
            key,
            target: 'plan',
            status: 'done',
          });
          return { draft: currentHandle.draft };
        }
      }
    }

    // If the task finished while translating, persist to the saved message.
    const recent = hub.repos.messages.listByRoom(roomId, 20);
    for (let i = recent.length - 1; i >= 0; i--) {
      const msg = recent[i];
      if (!msg.segments?.length) continue;
      const idx = msg.segments.findIndex(
        (seg) => seg.type === 'plan_exit' && seg.toolCallId === input.toolCallId && seg.plan === planSeg.plan,
      );
      if (idx >= 0) {
        const nextSegments = [...msg.segments];
        const current = nextSegments[idx];
        if (current.type === 'plan_exit') {
          nextSegments[idx] = { ...current, translatedPlan: translated };
          const updated = hub.repos.messages.updateTranslations(msg.id, {
            segments: nextSegments,
          });
          if (updated) {
            hub.bus.emit(roomId, { type: 'message_updated', message: updated });
            hub.bus.emit(roomId, {
              type: 'translation_status',
              roomId,
              key,
              target: 'plan',
              status: 'done',
            });
            return { message: updated };
          }
        }
      }
    }

    hub.bus.emit(roomId, {
      type: 'translation_status',
      roomId,
      key,
      target: 'plan',
      status: 'done',
    });
    return {};
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    hub.bus.emit(roomId, {
      type: 'translation_status',
      roomId,
      key,
      target: 'plan',
      status: 'error',
      error: errorMsg.slice(0, 200),
    });
    throw err;
  }
}

export async function generateRoomTitleOp(hub: HubContext, roomId: string): Promise<Room> {
  if (!hub.utilityAi?.getStatus().configured) {
    throw new Error('请先在「设置 → 辅助 AI」中配置可用模型与密钥');
  }
  const room = hub.repos.rooms.getById(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }

  const rawMessages = hub.repos.messages.listByRoom(roomId, 30);
  const messages = hydrateLegacyPlanExitMessages(
    rawMessages,
    () => hub.repos.acpMessages.findExitPlansByRoom(roomId),
  );
  const nonSystem = messages.filter((m) => m.senderType !== 'system');
  const activeTaskId = getActiveTaskId(hub, roomId);
  const activeHandle = activeTaskId ? hub.runningTasks.get(activeTaskId) : undefined;

  let latestPlan: string | undefined;
  if (activeHandle?.draft.segments) {
    for (let i = activeHandle.draft.segments.length - 1; i >= 0; i--) {
      const seg = activeHandle.draft.segments[i];
      if (seg.type === 'plan_exit' && seg.plan.trim()) {
        latestPlan = seg.plan;
        break;
      }
    }
  }
  if (!latestPlan) {
    for (let i = messages.length - 1; i >= 0 && !latestPlan; i--) {
      const segs = messages[i].segments ?? [];
      for (let j = segs.length - 1; j >= 0; j--) {
        const seg = segs[j];
        if (seg.type === 'plan_exit' && seg.plan.trim()) {
          latestPlan = seg.plan;
          break;
        }
      }
    }
  }

  if (nonSystem.length === 0 && !latestPlan) {
    throw new Error('当前会话暂无足够上下文用于生成标题');
  }

  const key = titleTranslationKey(roomId);
  hub.bus.emit(roomId, {
    type: 'translation_status',
    roomId,
    key,
    target: 'title',
    status: 'running',
  });

  try {
    const title = await hub.utilityAi.generateSessionTitle({
      workspacePath: room.workspacePath,
      messages: nonSystem,
      currentPrompt: activeHandle?.ctx.task.prompt,
      plan: latestPlan,
    });
    if (!title) {
      throw new Error('辅助 AI 未能生成有效标题');
    }
    const updated = hub.repos.rooms.update(roomId, { title }, { titleSource: 'ai' });
    if (!updated) {
      throw new Error(`Room not found: ${roomId}`);
    }
    hub.bus.emit(roomId, { type: 'room_updated', room: updated });
    hub.bus.emit(roomId, {
      type: 'translation_status',
      roomId,
      key,
      target: 'title',
      status: 'done',
    });
    return updated;
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    hub.bus.emit(roomId, {
      type: 'translation_status',
      roomId,
      key,
      target: 'title',
      status: 'error',
      error: errorMsg.slice(0, 200),
    });
    throw err;
  }
}
