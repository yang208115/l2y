import fs from 'node:fs';
import type { ChatMessage, Task } from '@l2y/shared';
import {
  formatHistorySenderLabel,
  MAX_HANDOFF_UPSTREAM_CHARS,
  MAX_HISTORY_MESSAGE_CHARS,
} from '../../adapters/prompt-builder.js';
import type { HandoffContentReference, ResolvedHandoffContext } from '../../adapters/types.js';
import { buildHandoffEvidence } from '../collab/handoff-guard.js';
import type { HubContext } from './types.js';

export function resolveHandoffContext(
  ctx: HubContext,
  task: Task,
): ResolvedHandoffContext | undefined {
  const handoff = task.handoff;
  if (!handoff) return undefined;

  const rawSource = ctx.repos.messages.getById(handoff.sourceMessageId);
  const sourceMessage = rawSource && rawSource.roomId === task.roomId ? rawSource : undefined;

  const extraIds = handoff.contextMessageIds.filter((id) => id !== handoff.sourceMessageId);
  const contextMessages = ctx.repos.messages
    .listByIds(extraIds)
    .filter((msg) => msg.roomId === task.roomId && msg.senderType !== 'system');

  let overflowRef: ResolvedHandoffContext['overflowRef'];
  if (sourceMessage && sourceMessage.content.trim().length > MAX_HANDOFF_UPSTREAM_CHARS) {
    const fullText = sourceMessage.content.trim();
    const saved = ctx.artifacts.save({
      roomId: task.roomId,
      taskId: handoff.sourceTaskId,
      producer: handoff.sourceAgent,
      type: 'markdown_report',
      title: `Full handoff context from ${handoff.sourceAgent}`,
      summary: `Full upstream reply (${fullText.length} chars) preserved for handoff`,
      content: fullText,
    });
    overflowRef = {
      artifactId: saved.id,
      filePath: saved.filePath,
      apiPath: `/api/artifacts/${saved.id}/content`,
      totalChars: fullText.length,
      includedChars: MAX_HANDOFF_UPSTREAM_CHARS,
    };
  }

  const evidence = buildHandoffEvidence(ctx.repos, task.roomId, handoff, sourceMessage);

  return {
    handoff,
    sourceMessage,
    contextMessages,
    overflowRef,
    ...(evidence ? { evidence } : {}),
  };
}

export function resolveHistoryOverflowRefs(
  ctx: HubContext,
  roomId: string,
  fallbackTaskId: string,
  history: readonly ChatMessage[],
  excludedIds: ReadonlySet<string>,
): ReadonlyMap<string, HandoffContentReference> | undefined {
  const overflowing = history.filter(
    (msg) =>
      msg.senderType !== 'system'
      && !excludedIds.has(msg.id)
      && msg.content.trim().length > MAX_HISTORY_MESSAGE_CHARS,
  );
  if (overflowing.length === 0) return undefined;

  const existingArtifacts = ctx.repos.artifacts.listByRoom(roomId);
  const refs = new Map<string, HandoffContentReference>();

  for (const msg of overflowing) {
    const fullText = msg.content.trim();
    const marker = `messageId=${msg.id}`;
    let artifact = existingArtifacts.find(
      (item) => item.summary.includes(marker) && fs.existsSync(item.filePath),
    );
    if (!artifact) {
      artifact = ctx.artifacts.save({
        roomId,
        taskId: msg.taskId || fallbackTaskId,
        producer: msg.senderType,
        type: 'markdown_report',
        title: `Full message from ${formatHistorySenderLabel(msg)}`,
        summary: `Full room message (${fullText.length} chars, ${marker}) preserved for history overflow`,
        content: fullText,
      });
      existingArtifacts.push(artifact);
    }
    refs.set(msg.id, {
      artifactId: artifact.id,
      filePath: artifact.filePath,
      apiPath: `/api/artifacts/${artifact.id}/content`,
      totalChars: fullText.length,
      includedChars: MAX_HISTORY_MESSAGE_CHARS,
    });
  }

  return refs.size > 0 ? refs : undefined;
}
