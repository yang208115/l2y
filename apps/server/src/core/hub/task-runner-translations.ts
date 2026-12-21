import {
  planTranslationKey,
  reasoningTranslationKey,
  titleTranslationKey,
  type ChatMessage,
  type MessageSegment,
  type Task,
} from '@l2y/shared';
import { shouldSkipAutoTranslation } from '../utility-ai.js';
import { isHousekeepingSlashPrompt, type HubContext } from './types.js';

export interface TaskTranslationHelpers {
  scheduleReasoningTranslation: (content: string) => void;
  schedulePlanTranslation: (toolCallId: string, plan: string) => Promise<void> | undefined;
  scheduleAutoTitle: (options: {
    plan?: string;
    waitFor?: Promise<void>;
    allowWithoutPlan?: boolean;
  }) => void;
  scheduleMissingReasoningTranslations: (msg: ChatMessage) => void;
  isTitleTriggered: () => boolean;
}

export function createTaskTranslationHelpers(params: {
  hub: HubContext;
  task: Task;
  signal: AbortSignal;
  taskMessageIds: string[];
}): TaskTranslationHelpers {
  const { hub, task, signal, taskMessageIds } = params;
  const taskId = task.id;
  const scheduledReasoning = new Set<string>();
  const scheduledPlans = new Set<string>();
  let titleTriggeredForTask = false;

  const computeAggregatedReasoningTranslated = (segments: MessageSegment[]): string | undefined => {
    const parts = segments
      .filter((seg): seg is Extract<MessageSegment, { type: 'reasoning' }> => seg.type === 'reasoning')
      .map((seg) => seg.translatedContent?.trim() || '')
      .filter(Boolean);
    return parts.length > 0 ? parts.join('\n\n') : undefined;
  };

  const applyReasoningTranslation = (sourceContent: string, translatedContent: string): void => {
    const liveHandle = hub.runningTasks.get(taskId);
    if (liveHandle?.draft.segments) {
      const idx = liveHandle.draft.segments.findIndex(
        (seg) => seg.type === 'reasoning' && seg.content === sourceContent && !seg.translatedContent,
      );
      if (idx >= 0) {
        const nextSegments = [...liveHandle.draft.segments];
        const current = nextSegments[idx];
        if (current.type === 'reasoning') {
          nextSegments[idx] = { ...current, translatedContent };
          const reasoningTranslated = computeAggregatedReasoningTranslated(nextSegments);
          liveHandle.draft = {
            ...liveHandle.draft,
            segments: nextSegments,
            ...(reasoningTranslated ? { reasoningTranslated } : {}),
          };
          hub.bus.emit(task.roomId, {
            type: 'draft_updated',
            roomId: task.roomId,
            draft: liveHandle.draft,
          });
          return;
        }
      }
    }

    for (let i = taskMessageIds.length - 1; i >= 0; i--) {
      const msg = hub.repos.messages.getById(taskMessageIds[i]);
      if (!msg) continue;
      if (msg.segments?.length) {
        const idx = msg.segments.findIndex(
          (seg) => seg.type === 'reasoning' && seg.content === sourceContent && !seg.translatedContent,
        );
        if (idx >= 0) {
          const nextSegments = [...msg.segments];
          const current = nextSegments[idx];
          if (current.type === 'reasoning') {
            nextSegments[idx] = { ...current, translatedContent };
            const reasoningTranslated = computeAggregatedReasoningTranslated(nextSegments);
            const updated = hub.repos.messages.updateTranslations(msg.id, {
              segments: nextSegments,
              ...(reasoningTranslated ? { reasoningTranslated } : {}),
            });
            if (updated) {
              hub.bus.emit(task.roomId, { type: 'message_updated', message: updated });
            }
            return;
          }
        }
      } else if (msg.reasoning === sourceContent && !msg.reasoningTranslated) {
        const updated = hub.repos.messages.updateTranslations(msg.id, {
          reasoningTranslated: translatedContent,
        });
        if (updated) {
          hub.bus.emit(task.roomId, { type: 'message_updated', message: updated });
        }
        return;
      }
    }
  };

  const applyPlanTranslation = (toolCallId: string, sourcePlan: string, translatedPlan: string): void => {
    const liveHandle = hub.runningTasks.get(taskId);
    if (liveHandle?.draft.segments) {
      const idx = liveHandle.draft.segments.findIndex(
        (seg) => seg.type === 'plan_exit' && seg.toolCallId === toolCallId && seg.plan === sourcePlan,
      );
      if (idx >= 0) {
        const nextSegments = [...liveHandle.draft.segments];
        const current = nextSegments[idx];
        if (current.type === 'plan_exit') {
          nextSegments[idx] = { ...current, translatedPlan };
          liveHandle.draft = {
            ...liveHandle.draft,
            segments: nextSegments,
          };
          hub.bus.emit(task.roomId, {
            type: 'draft_updated',
            roomId: task.roomId,
            draft: liveHandle.draft,
          });
          return;
        }
      }
    }

    for (let i = taskMessageIds.length - 1; i >= 0; i--) {
      const msg = hub.repos.messages.getById(taskMessageIds[i]);
      if (!msg?.segments?.length) continue;
      const idx = msg.segments.findIndex(
        (seg) => seg.type === 'plan_exit' && seg.toolCallId === toolCallId && seg.plan === sourcePlan,
      );
      if (idx >= 0) {
        const nextSegments = [...msg.segments];
        const current = nextSegments[idx];
        if (current.type === 'plan_exit') {
          nextSegments[idx] = { ...current, translatedPlan };
          const updated = hub.repos.messages.updateTranslations(msg.id, {
            segments: nextSegments,
          });
          if (updated) {
            hub.bus.emit(task.roomId, { type: 'message_updated', message: updated });
          }
          return;
        }
      }
    }
  };

  const scheduleReasoningTranslation = (content: string): void => {
    const utilityAi = hub.utilityAi;
    if (!utilityAi) return;
    const status = utilityAi.getStatus();
    if (!status.configured || !status.translateReasoning) return;
    if (shouldSkipAutoTranslation(content, status.targetLanguage)) return;

    const key = reasoningTranslationKey(content);
    if (scheduledReasoning.has(key)) return;
    scheduledReasoning.add(key);

    hub.bus.emit(task.roomId, {
      type: 'translation_status',
      roomId: task.roomId,
      key,
      target: 'reasoning',
      status: 'running',
    });

    void utilityAi
      .translateReasoning(content, { signal })
      .then((translated) => {
        if (translated && !signal.aborted) {
          applyReasoningTranslation(content, translated);
        }
        hub.bus.emit(task.roomId, {
          type: 'translation_status',
          roomId: task.roomId,
          key,
          target: 'reasoning',
          status: 'done',
        });
      })
      .catch((err) => {
        const errorMsg = err instanceof Error ? err.message : String(err);
        hub.bus.emit(task.roomId, {
          type: 'translation_status',
          roomId: task.roomId,
          key,
          target: 'reasoning',
          status: 'error',
          error: errorMsg.slice(0, 200),
        });
      });
  };

  const schedulePlanTranslation = (toolCallId: string, plan: string): Promise<void> | undefined => {
    const utilityAi = hub.utilityAi;
    if (!utilityAi || !plan.trim()) return undefined;
    const status = utilityAi.getStatus();
    if (!status.configured || !status.translatePlan) return undefined;
    if (shouldSkipAutoTranslation(plan, status.targetLanguage)) return undefined;

    const dedupeKey = `${toolCallId}:${plan}`;
    if (scheduledPlans.has(dedupeKey)) return undefined;
    scheduledPlans.add(dedupeKey);

    const key = planTranslationKey(toolCallId);
    hub.bus.emit(task.roomId, {
      type: 'translation_status',
      roomId: task.roomId,
      key,
      target: 'plan',
      status: 'running',
    });

    return utilityAi
      .translatePlan(plan, { signal })
      .then((translated) => {
        if (translated && !signal.aborted) {
          applyPlanTranslation(toolCallId, plan, translated);
        }
        hub.bus.emit(task.roomId, {
          type: 'translation_status',
          roomId: task.roomId,
          key,
          target: 'plan',
          status: 'done',
        });
      })
      .catch((err) => {
        const errorMsg = err instanceof Error ? err.message : String(err);
        hub.bus.emit(task.roomId, {
          type: 'translation_status',
          roomId: task.roomId,
          key,
          target: 'plan',
          status: 'error',
          error: errorMsg.slice(0, 200),
        });
      });
  };

  const scheduleAutoTitle = (options: {
    plan?: string;
    waitFor?: Promise<void>;
    allowWithoutPlan?: boolean;
  }): void => {
    const utilityAi = hub.utilityAi;
    if (!utilityAi || titleTriggeredForTask) return;
    if (!options.allowWithoutPlan && (task.agent !== 'agy' || !options.plan?.trim())) return;
    if (options.allowWithoutPlan && isHousekeepingSlashPrompt(task.prompt)) return;

    const status = utilityAi.getStatus();
    if (!status.configured || !status.autoTitleOnPlan) return;
    if (hub.autoTitleInFlightRooms.has(task.roomId)) return;

    const currentRoom = hub.repos.rooms.getById(task.roomId);
    if (!currentRoom) return;
    const source = hub.repos.rooms.getTitleSource(task.roomId);
    if (source !== 'default' && source !== 'first_message') return;

    titleTriggeredForTask = true;
    hub.autoTitleInFlightRooms.add(task.roomId);
    const key = titleTranslationKey(task.roomId);

    void (async () => {
      try {
        if (options.waitFor) {
          await options.waitFor.catch(() => {});
        }
        if (!options.allowWithoutPlan && signal.aborted) return;

        const freshRoom = hub.repos.rooms.getById(task.roomId);
        if (!freshRoom) return;
        const freshSource = hub.repos.rooms.getTitleSource(task.roomId);
        if (freshSource !== 'default' && freshSource !== 'first_message') return;

        hub.bus.emit(task.roomId, {
          type: 'translation_status',
          roomId: task.roomId,
          key,
          target: 'title',
          status: 'running',
        });

        const contextMessages = hub.repos.messages.listByRoom(task.roomId, 20);
        try {
          const title = await utilityAi.generateSessionTitle({
            workspacePath: freshRoom.workspacePath,
            messages: contextMessages,
            currentPrompt: task.prompt,
            ...(options.plan?.trim() ? { plan: options.plan } : {}),
            ...(options.allowWithoutPlan ? {} : { signal }),
          });
          if (title && (options.allowWithoutPlan || !signal.aborted)) {
            const latestRoom = hub.repos.rooms.getById(task.roomId);
            const latestSource = latestRoom ? hub.repos.rooms.getTitleSource(task.roomId) : undefined;
            if (latestRoom && (latestSource === 'default' || latestSource === 'first_message')) {
              const updatedRoom = hub.repos.rooms.update(
                task.roomId,
                { title },
                { titleSource: 'ai' },
              );
              if (updatedRoom) {
                hub.bus.emit(task.roomId, { type: 'room_updated', room: updatedRoom });
              }
            }
          }
          hub.bus.emit(task.roomId, {
            type: 'translation_status',
            roomId: task.roomId,
            key,
            target: 'title',
            status: 'done',
          });
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          hub.bus.emit(task.roomId, {
            type: 'translation_status',
            roomId: task.roomId,
            key,
            target: 'title',
            status: 'error',
            error: errorMsg.slice(0, 200),
          });
        }
      } finally {
        hub.autoTitleInFlightRooms.delete(task.roomId);
      }
    })();
  };

  const scheduleMissingReasoningTranslations = (msg: ChatMessage): void => {
    if (msg.segments?.length) {
      for (const seg of msg.segments) {
        if (seg.type === 'reasoning' && seg.content.trim() && !seg.translatedContent) {
          scheduleReasoningTranslation(seg.content);
        }
      }
    } else if (msg.reasoning?.trim() && !msg.reasoningTranslated) {
      scheduleReasoningTranslation(msg.reasoning);
    }
  };

  return {
    scheduleReasoningTranslation,
    schedulePlanTranslation,
    scheduleAutoTitle,
    scheduleMissingReasoningTranslations,
    isTitleTriggered: () => titleTriggeredForTask,
  };
}
