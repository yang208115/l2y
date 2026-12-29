import type { BtwState, MessageSegment, Room } from '@l2y/shared';
import { resolveRoomPersona, type BtwThreadEntry, type HubContext } from './types.js';

export function emitBtwUpdated(hub: HubContext, roomId: string, threadId?: string): void {
  const threads = hub.roomBtwThreads.get(roomId);
  const btwThreads = threads ? [...threads.values()].map((entry) => entry.state) : [];
  const btw =
    (threadId ? btwThreads.find((t) => t.id === threadId) : undefined)
    ?? btwThreads.at(-1)
    ?? null;
  hub.bus.emit(roomId, {
    type: 'btw_updated',
    roomId,
    btw,
    btwThreads,
    ...(threadId ? { threadId } : {}),
  });
}

export function cancelBtwOp(
  hub: HubContext,
  roomId: string,
  threadId?: string,
): BtwState | null {
  const threads = hub.roomBtwThreads.get(roomId);
  if (!threads || threads.size === 0) return null;
  let entry: BtwThreadEntry | undefined;
  if (threadId) {
    entry = threads.get(threadId);
  } else {
    const all = [...threads.values()];
    entry = [...all].reverse().find((item) => item.state.status === 'running') ?? all.at(-1);
  }
  if (!entry) return null;
  if (entry.state.status === 'running') {
    entry.controller?.abort();
    entry.controller = undefined;
    const now = Date.now();
    const turns = entry.state.turns.map((turn, idx, arr) =>
      idx === arr.length - 1 && turn.status === 'running'
        ? { ...turn, status: 'cancelled' as const, activeToolLabel: undefined, finishedAt: now }
        : turn,
    );
    entry.state = {
      ...entry.state,
      status: 'cancelled',
      activeToolLabel: undefined,
      finishedAt: now,
      turns,
    };
    emitBtwUpdated(hub, roomId, entry.state.id);
  }
  return entry.state;
}

export function dismissBtwOp(hub: HubContext, roomId: string, threadId?: string): void {
  const threads = hub.roomBtwThreads.get(roomId);
  if (threads) {
    if (threadId) {
      const entry = threads.get(threadId);
      if (entry) {
        entry.controller?.abort();
        threads.delete(threadId);
      }
      if (threads.size === 0) {
        hub.roomBtwThreads.delete(roomId);
      }
      emitBtwUpdated(hub, roomId, threadId);
      return;
    }
    for (const entry of threads.values()) {
      entry.controller?.abort();
    }
    hub.roomBtwThreads.delete(roomId);
  }
  hub.bus.emit(roomId, {
    type: 'btw_updated',
    roomId,
    btw: null,
    btwThreads: [],
  });
}

function copyBtwHistory(hub: HubContext, room: Room, newRoomId: string, state: BtwState): void {
  const roomId = room.id;
  const persona = resolveRoomPersona(hub, room);
  const allRoomMessages = hub.repos.messages.listByRoom(roomId, 500);
  let cutoffIdx = -1;
  if (state.anchorMessageId) {
    const anchorIdx = allRoomMessages.findIndex((m) => m.id === state.anchorMessageId);
    if (anchorIdx >= 0) {
      cutoffIdx = anchorIdx;
      // Include completed replies belonging to the anchored turn that existed before the side question started
      for (let i = anchorIdx + 1; i < allRoomMessages.length; i++) {
        const m = allRoomMessages[i];
        if (m.senderType === 'user' || m.senderType === 'external') break;
        if (m.createdAt <= state.startedAt) {
          cutoffIdx = i;
        }
      }
    }
  }
  if (cutoffIdx < 0) {
    for (let i = 0; i < allRoomMessages.length; i++) {
      if (allRoomMessages[i].createdAt <= state.startedAt) {
        cutoffIdx = i;
      }
    }
  }

  const contextMessages = cutoffIdx >= 0 ? allRoomMessages.slice(0, cutoffIdx + 1) : [];
  const copiedIds = hub.artifacts.copyForNewRoom(
    roomId,
    newRoomId,
    contextMessages.flatMap((msg) => msg.artifactIds),
  );
  for (const msg of contextMessages) {
    hub.repos.messages.create({
      roomId: newRoomId,
      senderType: msg.senderType,
      senderName: msg.senderName,
      targetAgent: msg.targetAgent,
      content: msg.content,
      reasoning: msg.reasoning,
      ...(msg.reasoningTranslated ? { reasoningTranslated: msg.reasoningTranslated } : {}),
      reasoningDurationMs: msg.reasoningDurationMs,
      toolCalls: msg.toolCalls,
      segments: msg.segments,
      questions: msg.questions,
      artifactIds: msg.artifactIds.map((id) => copiedIds.get(id)!),
      createdAt: msg.createdAt,
    });
  }

  for (const turn of state.turns) {
    hub.repos.messages.create({
      roomId: newRoomId,
      senderType: 'user',
      senderName: '主人',
      targetAgent: turn.agent,
      content: turn.question,
      artifactIds: [],
      createdAt: turn.startedAt,
    });
    const answerBody = turn.answer.trim() || (turn.error ? `回答失败：${turn.error}` : '');
    if (answerBody || turn.reasoning?.trim()) {
      const senderName =
        turn.agent === 'personal' ? (persona?.name || 'Personal Agent') : turn.agent;
      const segments: MessageSegment[] = [];
      if (turn.reasoning?.trim()) {
        segments.push({
          type: 'reasoning',
          content: turn.reasoning,
          durationMs: turn.reasoningDurationMs ?? 0,
        });
      }
      if (answerBody) {
        segments.push({ type: 'text', content: answerBody });
      }
      hub.repos.messages.create({
        roomId: newRoomId,
        senderType: turn.agent,
        senderName,
        content: answerBody,
        reasoning: turn.reasoning,
        reasoningDurationMs: turn.reasoningDurationMs,
        ...(segments.length > 0 ? { segments } : {}),
        artifactIds: [],
        createdAt: turn.finishedAt ?? Date.now(),
      });
    }
  }
}

export function promoteBtwOp(hub: HubContext, roomId: string, threadId: string): Room {
  const room = hub.repos.rooms.getById(roomId);
  if (!room) {
    throw new Error(`Room not found: ${roomId}`);
  }
  const threads = hub.roomBtwThreads.get(roomId);
  const entry = threads?.get(threadId);
  if (!entry) {
    throw new Error(`Side question not found: ${threadId}`);
  }
  if (entry.state.status === 'running') {
    throw new Error('Cannot promote while side question is running.');
  }

  const defaultPersonaId = hub.repos.settings.get('defaultPersonaId') ?? 'default-personal';
  let initializingRoomId: string | undefined;
  let newRoom: Room;
  try {
    newRoom = hub.repos.rooms.create(
      {
        title: entry.state.title || 'Side Question',
        workspacePath: room.workspacePath,
        defaultPersonaId: room.defaultPersonaId,
        participants: room.participants,
        approvalMode: room.approvalMode,
      },
      defaultPersonaId,
      room.approvalMode,
      (id) => {
        initializingRoomId = id;
        copyBtwHistory(hub, room, id, entry.state);
      },
    );
  } catch (error) {
    // SQLite rolls back the room and messages, but not the copied files.
    if (initializingRoomId) hub.artifacts.discardNewRoomFiles(initializingRoomId);
    throw error;
  }
  dismissBtwOp(hub, roomId, threadId);
  hub.bus.emitCatalog({ type: 'room_created', room: newRoom });
  return newRoom;
}
