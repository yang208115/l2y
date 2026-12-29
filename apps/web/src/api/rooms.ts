import type {
  AgentContextAnalysis,
  Artifact,
  AskBtwInput,
  BtwState,
  CatalogStreamEvent,
  ChatMessage,
  CreateRoomInput,
  EditMessageInput,
  GlobalTokenStats,
  PausedHandoff,
  QueuedMessage,
  Room,
  RoomContextAnalysis,
  RoomSessionStats,
  RoomStreamEvent,
  SendMessageInput,
  Task,
  TeamworkFilePreview,
  TeamworkSnapshot,
  TeamworkTranscriptResponse,
  UpdateQueuedMessageInput,
  UpdateRoomInput,
  Workspace,
} from '@l2y/shared';
import { requestJson } from './request.js';

export async function listWorkspaces(): Promise<Workspace[]> {
  const res = await requestJson<{ workspaces: Workspace[] }>('/api/workspaces');
  return res.workspaces;
}

export async function addWorkspace(path: string): Promise<Workspace> {
  const res = await requestJson<{ workspace: Workspace }>('/api/workspaces', {
    method: 'POST',
    body: JSON.stringify({ path }),
  });
  return res.workspace;
}

export async function removeWorkspace(path: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/workspaces?path=${encodeURIComponent(path)}`, {
    method: 'DELETE',
  });
}

export async function listRooms(): Promise<Room[]> {
  const res = await requestJson<{ rooms: Room[] }>('/api/rooms');
  return res.rooms;
}

export async function getRoomStats(roomId: string): Promise<RoomSessionStats> {
  const res = await requestJson<{ stats: RoomSessionStats }>(`/api/rooms/${roomId}/stats`);
  return res.stats;
}

export async function getGlobalStats(params?: {
  sinceMs?: number;
  /** `'__independent__'` for independent rooms, or an absolute workspace path, or omit for all. */
  workspace?: string;
  tzOffsetMinutes?: number;
}): Promise<GlobalTokenStats> {
  const qs = new URLSearchParams();
  if (params?.sinceMs !== undefined && params.sinceMs > 0) {
    qs.set('sinceMs', String(Math.trunc(params.sinceMs)));
  }
  if (params?.workspace !== undefined && params.workspace.trim() !== '') {
    qs.set('workspace', params.workspace.trim());
  }
  const tz = params?.tzOffsetMinutes ?? new Date().getTimezoneOffset();
  qs.set('tzOffsetMinutes', String(Math.trunc(tz)));
  const suffix = qs.toString();
  const res = await requestJson<{ stats: GlobalTokenStats }>(
    `/api/stats/global${suffix ? `?${suffix}` : ''}`,
  );
  return res.stats;
}

export async function getRoomContext(roomId: string): Promise<RoomContextAnalysis> {
  const res = await requestJson<{ context: RoomContextAnalysis }>(`/api/rooms/${roomId}/context`);
  return res.context;
}

export async function previewDraftContext(params: {
  workspacePath?: string;
  personaId?: string;
}): Promise<AgentContextAnalysis> {
  const qs = new URLSearchParams();
  if (params.workspacePath?.trim()) qs.set('workspacePath', params.workspacePath.trim());
  if (params.personaId?.trim()) qs.set('personaId', params.personaId.trim());
  const suffix = qs.toString();
  const res = await requestJson<{ context: AgentContextAnalysis }>(
    `/api/context/preview${suffix ? `?${suffix}` : ''}`,
  );
  return res.context;
}

export async function createRoom(input: CreateRoomInput): Promise<Room> {
  const res = await requestJson<{ room: Room }>('/api/rooms', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.room;
}

export async function updateRoom(roomId: string, input: UpdateRoomInput): Promise<Room> {
  const res = await requestJson<{ room: Room }>(`/api/rooms/${roomId}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
  return res.room;
}

export async function deleteRoom(roomId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/rooms/${roomId}`, { method: 'DELETE' });
}

export async function listMessages(roomId: string): Promise<ChatMessage[]> {
  const res = await requestJson<{ messages: ChatMessage[] }>(`/api/rooms/${roomId}/messages`);
  return res.messages;
}

export async function sendMessage(
  roomId: string,
  input: SendMessageInput,
): Promise<{ userMessage: ChatMessage; task: Task }> {
  return requestJson<{ userMessage: ChatMessage; task: Task }>(`/api/rooms/${roomId}/messages`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function askBtw(roomId: string, input: AskBtwInput): Promise<BtwState> {
  const res = await requestJson<{ btw: BtwState }>(`/api/rooms/${roomId}/btw`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.btw;
}

export async function cancelBtw(roomId: string, threadId?: string): Promise<BtwState | null> {
  const url = threadId
    ? `/api/rooms/${roomId}/btw/${encodeURIComponent(threadId)}/cancel`
    : `/api/rooms/${roomId}/btw/cancel`;
  const res = await requestJson<{ btw: BtwState | null }>(url, {
    method: 'POST',
  });
  return res.btw;
}

export async function dismissBtw(roomId: string, threadId?: string): Promise<void> {
  const url = threadId
    ? `/api/rooms/${roomId}/btw/${encodeURIComponent(threadId)}`
    : `/api/rooms/${roomId}/btw`;
  await requestJson<{ ok: boolean }>(url, {
    method: 'DELETE',
  });
}

export async function promoteBtw(roomId: string, threadId: string): Promise<Room> {
  const res = await requestJson<{ room: Room }>(
    `/api/rooms/${roomId}/btw/${encodeURIComponent(threadId)}/promote`,
    { method: 'POST' },
  );
  return res.room;
}

export type EnqueueMessageResult =
  | { queued: true; queuedMessage: QueuedMessage }
  | { queued: false; userMessage: ChatMessage; task: Task };

export async function listQueuedMessages(roomId: string): Promise<QueuedMessage[]> {
  const res = await requestJson<{ queuedMessages: QueuedMessage[] }>(`/api/rooms/${roomId}/queue`);
  return res.queuedMessages;
}

export async function enqueueMessage(
  roomId: string,
  input: SendMessageInput,
): Promise<EnqueueMessageResult> {
  return requestJson<EnqueueMessageResult>(`/api/rooms/${roomId}/queue`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateQueuedMessage(
  roomId: string,
  queuedId: string,
  input: UpdateQueuedMessageInput,
): Promise<QueuedMessage> {
  const res = await requestJson<{ queuedMessage: QueuedMessage }>(
    `/api/rooms/${roomId}/queue/${queuedId}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    },
  );
  return res.queuedMessage;
}

export async function deleteQueuedMessage(roomId: string, queuedId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/rooms/${roomId}/queue/${queuedId}`, {
    method: 'DELETE',
  });
}

export async function sendQueuedMessageNow(
  roomId: string,
  queuedId: string,
): Promise<{
  mode?: 'steered' | 'dispatched' | 'interrupted_and_dispatched';
  userMessage: ChatMessage;
  task: Task;
}> {
  return requestJson<{
    mode?: 'steered' | 'dispatched' | 'interrupted_and_dispatched';
    userMessage: ChatMessage;
    task: Task;
  }>(`/api/rooms/${roomId}/queue/${queuedId}/send-now`, { method: 'POST' });
}

export async function rollbackMessage(
  roomId: string,
  messageId: string,
): Promise<{ message: ChatMessage; removedIds: string[] }> {
  return requestJson<{ message: ChatMessage; removedIds: string[] }>(
    `/api/rooms/${roomId}/messages/${messageId}/rollback`,
    { method: 'POST' },
  );
}

export async function editAndResendMessage(
  roomId: string,
  messageId: string,
  input: EditMessageInput,
): Promise<{ removedIds: string[]; userMessage: ChatMessage; task: Task }> {
  return requestJson<{ removedIds: string[]; userMessage: ChatMessage; task: Task }>(
    `/api/rooms/${roomId}/messages/${messageId}/edit`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
}

export async function cancelTask(roomId: string, taskId: string): Promise<Task> {
  const res = await requestJson<{ task: Task }>(`/api/rooms/${roomId}/tasks/${taskId}/cancel`, {
    method: 'POST',
  });
  return res.task;
}

export async function listPausedHandoffs(roomId: string): Promise<PausedHandoff[]> {
  const res = await requestJson<{ paused: PausedHandoff[] }>(`/api/rooms/${roomId}/handoffs`);
  return res.paused;
}

export async function resumePausedHandoff(roomId: string, sourceTaskId: string): Promise<Task> {
  const res = await requestJson<{ task: Task }>(
    `/api/rooms/${roomId}/handoffs/${sourceTaskId}/resume`,
    { method: 'POST' },
  );
  return res.task;
}

export async function discardPausedHandoff(roomId: string, sourceTaskId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/rooms/${roomId}/handoffs/${sourceTaskId}`, {
    method: 'DELETE',
  });
}

export async function listArtifacts(roomId: string): Promise<Artifact[]> {
  const res = await requestJson<{ artifacts: Artifact[] }>(`/api/rooms/${roomId}/artifacts`);
  return res.artifacts;
}

export async function getArtifactContent(
  artifactId: string,
): Promise<{ artifact: Artifact; content: string; isBinary?: boolean }> {
  return requestJson<{ artifact: Artifact; content: string; isBinary?: boolean }>(
    `/api/artifacts/${artifactId}/content`,
  );
}

export async function uploadRoomFiles(roomId: string, files: File[]): Promise<Artifact[]> {
  const formData = new FormData();
  for (const file of files) {
    formData.append('files', file, file.name);
  }
  const res = await fetch(`/api/rooms/${roomId}/uploads`, {
    method: 'POST',
    body: formData,
  });
  const data = (await res.json().catch(() => ({}))) as { artifacts?: Artifact[]; error?: string };
  if (!res.ok) {
    const message = typeof data.error === 'string' ? data.error : `Upload failed (${res.status})`;
    throw new Error(message);
  }
  return data.artifacts ?? [];
}

export async function getRoomTeamwork(roomId: string): Promise<TeamworkSnapshot> {
  const res = await requestJson<{ teamwork: TeamworkSnapshot }>(
    `/api/rooms/${encodeURIComponent(roomId)}/teamwork`,
  );
  return res.teamwork;
}

export async function getTeamworkMessageFull(
  roomId: string,
  msgId: string,
): Promise<{ id: string; content: string; title?: string; timestamp: string }> {
  const res = await requestJson<{
    message: { id: string; content: string; title?: string; timestamp: string };
  }>(`/api/rooms/${encodeURIComponent(roomId)}/teamwork/messages/${encodeURIComponent(msgId)}`);
  return res.message;
}

export async function getTeamworkAgentTranscript(
  roomId: string,
  convId: string,
  opts?: { afterStep?: number; limit?: number; fullStep?: number },
): Promise<TeamworkTranscriptResponse> {
  const qs = new URLSearchParams();
  if (opts?.afterStep !== undefined) qs.set('afterStep', String(opts.afterStep));
  if (opts?.limit !== undefined) qs.set('limit', String(opts.limit));
  if (opts?.fullStep !== undefined) qs.set('fullStep', String(opts.fullStep));
  const suffix = qs.toString();
  const res = await requestJson<{ transcript: TeamworkTranscriptResponse }>(
    `/api/rooms/${encodeURIComponent(roomId)}/teamwork/agents/${encodeURIComponent(convId)}/transcript${suffix ? `?${suffix}` : ''}`,
  );
  return res.transcript;
}

export async function getTeamworkFile(
  roomId: string,
  relativePath: string,
): Promise<TeamworkFilePreview> {
  const res = await requestJson<{ file: TeamworkFilePreview }>(
    `/api/rooms/${encodeURIComponent(roomId)}/teamwork/files?path=${encodeURIComponent(relativePath)}`,
  );
  return res.file;
}

export async function stopRoomTeamworkSession(roomId: string): Promise<TeamworkSnapshot> {
  const res = await requestJson<{ ok: boolean; teamwork: TeamworkSnapshot }>(
    `/api/rooms/${encodeURIComponent(roomId)}/teamwork/stop-session`,
    { method: 'POST' },
  );
  return res.teamwork;
}

export function subscribeRoomEvents(
  roomId: string,
  onEvent: (event: RoomStreamEvent) => void,
  onError?: (err: Event) => void,
): () => void {
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  function connect() {
    const stream = new EventSource(`/api/rooms/${roomId}/events`);
    stream.onopen = () => { attempts = 0; };
    stream.addEventListener('room_event', (raw) => {
      try {
        const parsed = JSON.parse((raw as MessageEvent).data) as RoomStreamEvent;
        onEvent(parsed);
      } catch {
        // Ignore malformed SSE payload
      }
    });
    stream.onerror = (event) => {
      // A proxy 5xx during restart stops the browser's native EventSource retries.
      if (stream.readyState === EventSource.CLOSED && attempts++ < 10) {
        retry = setTimeout(() => { source = connect(); }, 2000);
      }
      onError?.(event);
    };
    return stream;
  }
  let source = connect();
  return () => {
    clearTimeout(retry);
    source.onerror = null;
    source.close();
  };
}

export function subscribeCatalogEvents(
  onEvent: (event: CatalogStreamEvent) => void,
  onReconnect?: () => void,
  onError?: (err: Event) => void,
): () => void {
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let hasOpened = false;
  let disposed = false;

  function connect(): EventSource {
    const stream = new EventSource('/api/rooms/events');
    stream.onopen = () => {
      attempts = 0;
      if (hasOpened) {
        onReconnect?.();
      } else {
        hasOpened = true;
      }
    };
    stream.addEventListener('catalog_event', (raw) => {
      try {
        const parsed = JSON.parse((raw as MessageEvent).data) as CatalogStreamEvent;
        onEvent(parsed);
      } catch {
        // Ignore malformed SSE payload
      }
    });
    stream.onerror = (event) => {
      if (disposed) return;
      if (stream.readyState === EventSource.CLOSED && attempts++ < 20) {
        retry = setTimeout(() => {
          if (!disposed) {
            source = connect();
          }
        }, 2000);
      }
      onError?.(event);
    };
    return stream;
  }

  let source = connect();
  return () => {
    disposed = true;
    clearTimeout(retry);
    source.onerror = null;
    source.close();
  };
}
