import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import {
  AskBtwInputSchema,
  CreateRoomInputSchema,
  EditMessageInputSchema,
  MAX_UPLOAD_FILES_PER_REQUEST,
  MAX_UPLOAD_FILE_BYTES,
  MAX_UPLOAD_TOTAL_BYTES,
  SendMessageInputSchema,
  TranslateDraftInputSchema,
  TranslateMessageInputSchema,
  UpdateQueuedMessageInputSchema,
  UpdateRoomInputSchema,
  type Artifact,
} from '@l2y/shared';
import type { AgyTeamworkMonitor } from '../core/agy-teamwork/index.js';
import { inferMimeType, type ArtifactStore } from '../core/artifacts.js';
import { ContextAnalysisService } from '../core/context-analysis.js';
import type { RoomEventBus } from '../core/events.js';
import type { RoomHub } from '../core/hub.js';
import { resolveDefaultApprovalMode } from '../core/provider-settings.js';
import {
  hydrateLegacyPlanExitMessages,
  hydrateLegacyToolCallDetails,
  hydrateSubagentToolCallOrigins,
  type Repositories,
} from '../db/repos.js';
import { resolveWorkspacePath } from './workspaces.js';

function isUploadedFile(value: unknown): value is File {
  return (
    typeof value === 'object'
    && value !== null
    && typeof (value as File).arrayBuffer === 'function'
    && typeof (value as File).name === 'string'
  );
}

function queueErrorStatus(error: unknown): 400 | 404 | 409 {
  const msg = error instanceof Error ? error.message : String(error);
  if (msg.includes('not found')) return 404;
  if (
    msg.includes('already being dispatched')
    || msg.includes('等待工具审批')
    || msg.includes('回答提问')
    || msg.includes('无法中途引导')
    || msg.includes('ACP RPC error')
    || msg.includes('not ready for steering')
    || msg.includes('already closing')
    || msg.includes('Steering not delivered')
  ) {
    return 409;
  }
  return 400;
}

export function createContextRoutes(contextAnalysis: ContextAnalysisService): Hono {
  const app = new Hono();

  app.get('/preview', (c) => {
    const rawWs = c.req.query('workspacePath')?.trim() ?? '';
    const personaId = c.req.query('personaId')?.trim() || undefined;
    let workspacePath = '';
    if (rawWs) {
      const resolved = resolveWorkspacePath(rawWs);
      if (fs.statSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
        workspacePath = resolved;
      }
    }
    return c.json({
      context: contextAnalysis.previewDraftContext({
        workspacePath,
        personaId,
      }),
    });
  });

  return app;
}

export interface RoomRoutesOptions {
  teamworkMonitor?: AgyTeamworkMonitor;
  onRoomSessionReset?: (roomId: string) => Promise<void> | void;
}

export function createRoomRoutes(
  repos: Repositories,
  bus: RoomEventBus,
  hub: RoomHub,
  artifacts?: ArtifactStore,
  contextAnalysis?: ContextAnalysisService,
  options?: RoomRoutesOptions,
): Hono {
  const app = new Hono();
  const analyzer = contextAnalysis ?? new ContextAnalysisService({ repos });

  app.get('/', (c) => {
    return c.json({ rooms: repos.rooms.list() });
  });

  app.post('/', async (c) => {
    const body = await c.req.json();
    const parsed = CreateRoomInputSchema.parse(body);
    const resolvedWorkspace = parsed.workspacePath ? resolveWorkspacePath(parsed.workspacePath) : '';
    if (resolvedWorkspace && !fs.statSync(resolvedWorkspace, { throwIfNoEntry: false })?.isDirectory()) {
      return c.json({ error: `Workspace directory does not exist: ${resolvedWorkspace}` }, 400);
    }

    const fallbackPersonaId = repos.settings.get('defaultPersonaId') ?? 'default-personal';
    const fallbackApprovalMode = resolveDefaultApprovalMode(repos.settings);
    const created = repos.rooms.create(
      { ...parsed, workspacePath: resolvedWorkspace },
      fallbackPersonaId,
      fallbackApprovalMode,
    );
    bus.emitCatalog({ type: 'room_created', room: created });
    return c.json({ room: created }, 201);
  });

  app.get('/events', (c) => {
    return streamSSE(c, async (stream) => {
      let closed = stream.aborted;
      let heartbeat: NodeJS.Timeout | undefined;
      let unsubscribe: (() => void) | undefined;
      let resolveDone: (() => void) | undefined;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const cleanup = (): void => {
        if (closed) {
          resolveDone?.();
          return;
        }
        closed = true;
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = undefined;
        }
        unsubscribe?.();
        unsubscribe = undefined;
        resolveDone?.();
      };

      // Register abort listener before any write/await so client disconnects clean up deterministically.
      stream.onAbort(cleanup);

      const sendEvent = (eventName: string, payload: unknown): void => {
        if (closed || stream.aborted) return;
        void stream
          .writeSSE({
            event: eventName,
            data: JSON.stringify(payload),
          })
          .catch(cleanup);
      };

      sendEvent('catalog_event', {
        type: 'connected',
        timestamp: Date.now(),
      });

      unsubscribe = bus.subscribeCatalog((event) => {
        sendEvent('catalog_event', event);
      });

      heartbeat = setInterval(() => {
        if (closed || stream.aborted) return;
        void stream.writeSSE({ event: 'ping', data: '{}' }).catch(cleanup);
      }, 20000);
      heartbeat.unref?.();

      await done;
    });
  });

  app.get('/:id', (c) => {
    const room = repos.rooms.getById(c.req.param('id'));
    if (!room) return c.json({ error: 'Room not found' }, 404);
    return c.json({ room });
  });

  app.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json();
    const parsed = UpdateRoomInputSchema.parse(body);

    let nextWorkspacePath = parsed.workspacePath;
    if (nextWorkspacePath !== undefined && hub.isRoomBusy(id)) {
      return c.json({ error: 'Stop the active task before changing the folder.' }, 409);
    }
    if (nextWorkspacePath) {
      nextWorkspacePath = resolveWorkspacePath(nextWorkspacePath);
      if (!fs.statSync(nextWorkspacePath, { throwIfNoEntry: false })?.isDirectory()) {
        return c.json({ error: `Workspace directory does not exist: ${nextWorkspacePath}` }, 400);
      }
    }

    const existingRoom = repos.rooms.getById(id);
    const updated = repos.rooms.update(id, {
      ...parsed,
      workspacePath: nextWorkspacePath,
    });
    if (!updated) return c.json({ error: 'Room not found' }, 404);
    if (
      existingRoom
      && nextWorkspacePath !== undefined
      && existingRoom.workspacePath !== updated.workspacePath
    ) {
      void options?.onRoomSessionReset?.(id);
    }
    bus.emit(id, { type: 'room_updated', room: updated });
    if (
      parsed.approvalMode === 'auto'
      || (parsed.approvalMode === undefined && parsed.autoApprove === true)
    ) {
      hub.approveAllForRoom(id);
    }
    return c.json({ room: updated });
  });

  app.delete('/:id', (c) => {
    const roomId = c.req.param('id');
    if (hub.isRoomBusy(roomId)) {
      return c.json({ error: 'Stop the active task before deleting the session.' }, 409);
    }
    const deleted = repos.rooms.delete(roomId);
    if (!deleted) return c.json({ error: 'Room not found' }, 404);
    bus.emitCatalog({ type: 'room_deleted', roomId });
    hub.dismissBtw(roomId);
    hub.clearRoomExternalWakes(roomId);
    analyzer.clearRoomSnapshot(roomId);
    void options?.onRoomSessionReset?.(roomId);
    return c.json({ ok: true });
  });

  app.get('/:id/messages', async (c) => {
    const room = repos.rooms.getById(c.req.param('id'));
    if (!room) return c.json({ error: 'Room not found' }, 404);
    const hydratedBase = hydrateLegacyToolCallDetails(
      hydrateLegacyPlanExitMessages(
        repos.messages.listByRoom(room.id),
        () => repos.acpMessages.findExitPlansByRoom(room.id),
      ),
      () => repos.acpMessages.findToolInputDetailsByRoom(room.id),
    );
    const teamworkMonitor = options?.teamworkMonitor;
    const rootSessionId = teamworkMonitor?.resolveRootSessionId(room.id);
    const messages =
      teamworkMonitor && rootSessionId
        ? await hydrateSubagentToolCallOrigins(hydratedBase, (subId) =>
            teamworkMonitor.resolveSubagent(rootSessionId, subId),
          )
        : hydratedBase;
    return c.json({ messages });
  });

  app.post('/:id/messages', async (c) => {
    const roomId = c.req.param('id');
    const body = await c.req.json();
    const parsed = SendMessageInputSchema.parse(body);
    try {
      const result = hub.dispatchMessage(roomId, parsed);
      return c.json(result, 201);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.includes('not found') ? 404 : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.get('/:id/btw', (c) => {
    const roomId = c.req.param('id');
    if (!repos.rooms.getById(roomId)) return c.json({ error: 'Room not found' }, 404);
    return c.json({
      btw: hub.getBtwState(roomId),
      btwThreads: hub.listBtwThreads(roomId),
    });
  });

  app.post('/:id/btw', async (c) => {
    const roomId = c.req.param('id');
    const body = await c.req.json();
    const parsed = AskBtwInputSchema.parse(body);
    try {
      const btw = hub.askBtw(roomId, parsed);
      return c.json({ btw, btwThreads: hub.listBtwThreads(roomId) }, 201);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.includes('Room not found') ? 404 : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.post('/:id/btw/cancel', (c) => {
    const roomId = c.req.param('id');
    if (!repos.rooms.getById(roomId)) return c.json({ error: 'Room not found' }, 404);
    const threadId = c.req.query('threadId')?.trim() || undefined;
    const btw = hub.cancelBtw(roomId, threadId);
    return c.json({ btw });
  });

  app.post('/:id/btw/:threadId/cancel', (c) => {
    const roomId = c.req.param('id');
    const threadId = c.req.param('threadId');
    if (!repos.rooms.getById(roomId)) return c.json({ error: 'Room not found' }, 404);
    const btw = hub.cancelBtw(roomId, threadId);
    return c.json({ btw });
  });

  app.post('/:id/btw/:threadId/promote', (c) => {
    const roomId = c.req.param('id');
    const threadId = c.req.param('threadId');
    try {
      const room = hub.promoteBtw(roomId, threadId);
      return c.json({ room }, 201);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.includes('not found') ? 404 : msg.includes('running') ? 409 : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.delete('/:id/btw/:threadId', (c) => {
    const roomId = c.req.param('id');
    const threadId = c.req.param('threadId');
    if (!repos.rooms.getById(roomId)) return c.json({ error: 'Room not found' }, 404);
    hub.dismissBtw(roomId, threadId);
    return c.json({ ok: true });
  });

  app.delete('/:id/btw', (c) => {
    const roomId = c.req.param('id');
    if (!repos.rooms.getById(roomId)) return c.json({ error: 'Room not found' }, 404);
    hub.dismissBtw(roomId);
    return c.json({ ok: true });
  });

  app.post('/:id/messages/:messageId/rollback', (c) => {
    const roomId = c.req.param('id');
    const messageId = c.req.param('messageId');
    try {
      const result = hub.rollbackMessage(roomId, messageId);
      return c.json(result, 200);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.includes('not found')
        ? 404
        : msg.includes('Stop the active task')
          ? 409
          : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.post('/:id/messages/:messageId/edit', async (c) => {
    const roomId = c.req.param('id');
    const messageId = c.req.param('messageId');
    const body = await c.req.json();
    const parsed = EditMessageInputSchema.parse(body);
    try {
      const result = hub.editAndResendMessage(roomId, messageId, parsed);
      return c.json(result, 201);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.includes('not found')
        ? 404
        : msg.includes('Stop the active task')
          ? 409
          : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.post('/:id/messages/:messageId/translate', async (c) => {
    const roomId = c.req.param('id');
    const messageId = c.req.param('messageId');
    const parsed = TranslateMessageInputSchema.parse(await c.req.json());
    try {
      const message = await hub.translateMessage(roomId, messageId, parsed);
      return c.json({ message });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.includes('Room not found') || msg.includes('Message not found') ? 404 : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.post('/:id/draft/translate', async (c) => {
    const roomId = c.req.param('id');
    const parsed = TranslateDraftInputSchema.parse(await c.req.json());
    try {
      const result = await hub.translateDraft(roomId, parsed);
      return c.json(result);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.includes('Room not found') ? 404 : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.post('/:id/generate-title', async (c) => {
    const roomId = c.req.param('id');
    try {
      const room = await hub.generateRoomTitle(roomId);
      return c.json({ room });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.includes('Room not found') ? 404 : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.get('/:id/queue', (c) => {
    const roomId = c.req.param('id');
    try {
      return c.json({ queuedMessages: hub.listQueuedMessages(roomId) });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: msg }, queueErrorStatus(error));
    }
  });

  app.post('/:id/queue', async (c) => {
    const roomId = c.req.param('id');
    const body = await c.req.json();
    const parsed = SendMessageInputSchema.parse(body);
    try {
      const result = hub.enqueueMessage(roomId, parsed);
      return c.json(result, 201);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: msg }, queueErrorStatus(error));
    }
  });

  app.patch('/:id/queue/:queuedId', async (c) => {
    const roomId = c.req.param('id');
    const queuedId = c.req.param('queuedId');
    const body = await c.req.json();
    const parsed = UpdateQueuedMessageInputSchema.parse(body);
    try {
      const queuedMessage = hub.updateQueuedMessage(roomId, queuedId, parsed);
      return c.json({ queuedMessage });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: msg }, queueErrorStatus(error));
    }
  });

  app.delete('/:id/queue/:queuedId', (c) => {
    const roomId = c.req.param('id');
    const queuedId = c.req.param('queuedId');
    try {
      hub.deleteQueuedMessage(roomId, queuedId);
      return c.json({ ok: true });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: msg }, queueErrorStatus(error));
    }
  });

  app.post('/:id/queue/:queuedId/send-now', async (c) => {
    const roomId = c.req.param('id');
    const queuedId = c.req.param('queuedId');
    try {
      const result = await hub.sendQueuedMessageNow(roomId, queuedId);
      return c.json(result, 201);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: msg }, queueErrorStatus(error));
    }
  });

  app.get('/:id/handoffs', (c) => {
    const roomId = c.req.param('id');
    if (!repos.rooms.getById(roomId)) return c.json({ error: 'Room not found' }, 404);
    return c.json({ paused: repos.tasks.pausedHandoffs(roomId) });
  });

  app.post('/:id/handoffs/:sourceTaskId/resume', (c) => {
    const { id, sourceTaskId } = c.req.param();
    if (!repos.rooms.getById(id)) return c.json({ error: 'Room not found' }, 404);
    const task = hub.resumeHandoff(id, sourceTaskId);
    if (!task) return c.json({ error: 'Handoff unavailable or user messages pending.' }, 409);
    return c.json({ task }, 201);
  });

  app.delete('/:id/handoffs/:sourceTaskId', (c) => {
    const { id, sourceTaskId } = c.req.param();
    if (!repos.rooms.getById(id)) return c.json({ error: 'Room not found' }, 404);
    if (!repos.tasks.discardHandoff(id, sourceTaskId)) return c.json({ error: 'Paused handoff not found' }, 404);
    bus.emit(id, { type: 'handoffs_updated', roomId: id, paused: repos.tasks.pausedHandoffs(id) });
    return c.json({ ok: true });
  });

  app.get('/:id/tasks', (c) => {
    const room = repos.rooms.getById(c.req.param('id'));
    if (!room) return c.json({ error: 'Room not found' }, 404);
    return c.json({ tasks: repos.tasks.listByRoom(room.id) });
  });

  app.get('/:id/stats', (c) => {
    const room = repos.rooms.getById(c.req.param('id'));
    if (!room) return c.json({ error: 'Room not found' }, 404);
    return c.json({ stats: analyzer.getEnrichedRoomStats(room.id) });
  });

  app.get('/:id/context', (c) => {
    const room = repos.rooms.getById(c.req.param('id'));
    if (!room) return c.json({ error: 'Room not found' }, 404);
    return c.json({ context: analyzer.analyzeRoomContext(room.id) });
  });

  app.post('/:id/tasks/:taskId/cancel', async (c) => {
    const task = repos.tasks.getById(c.req.param('taskId'));
    if (!task || task.roomId !== c.req.param('id')) return c.json({ error: 'Task not found' }, 404);
    const updated = await hub.cancelTask(task.id);
    if (!updated) return c.json({ error: 'Task not found' }, 404);
    return c.json({ task: updated });
  });

  app.get('/:id/artifacts', (c) => {
    const room = repos.rooms.getById(c.req.param('id'));
    if (!room) return c.json({ error: 'Room not found' }, 404);
    return c.json({ artifacts: repos.artifacts.listByRoom(room.id) });
  });

  app.post('/:id/uploads', async (c) => {
    const room = repos.rooms.getById(c.req.param('id'));
    if (!room) return c.json({ error: 'Room not found' }, 404);
    if (!artifacts) return c.json({ error: 'Artifact store is unavailable' }, 503);

    const formData = await c.req.formData().catch(() => null);
    if (!formData) return c.json({ error: 'Expected multipart/form-data upload' }, 400);

    const files: File[] = [];
    for (const [, entry] of formData.entries()) {
      if (isUploadedFile(entry)) files.push(entry);
    }

    if (files.length === 0) {
      return c.json({ error: 'No files provided' }, 400);
    }
    if (files.length > MAX_UPLOAD_FILES_PER_REQUEST) {
      return c.json({ error: `Too many files (max ${MAX_UPLOAD_FILES_PER_REQUEST})` }, 400);
    }

    let totalBytes = 0;
    for (const file of files) {
      if (file.size > MAX_UPLOAD_FILE_BYTES) {
        return c.json(
          { error: `File "${file.name}" exceeds ${Math.round(MAX_UPLOAD_FILE_BYTES / (1024 * 1024))} MiB limit` },
          413,
        );
      }
      totalBytes += file.size;
      if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) {
        return c.json(
          { error: `Total upload exceeds ${Math.round(MAX_UPLOAD_TOTAL_BYTES / (1024 * 1024))} MiB limit` },
          413,
        );
      }
    }

    const saved: Artifact[] = [];
    let actualTotal = 0;
    for (const file of files) {
      const safeName = path.basename(file.name).replace(/[\r\n\0]/g, '').trim().slice(0, 160) || 'pasted-file';
      const mimeType = inferMimeType(safeName, file.type);
      const data = Buffer.from(await file.arrayBuffer());
      if (data.length > MAX_UPLOAD_FILE_BYTES) {
        return c.json({ error: `File "${safeName}" exceeds maximum size limit` }, 413);
      }
      actualTotal += data.length;
      if (actualTotal > MAX_UPLOAD_TOTAL_BYTES) {
        return c.json({ error: 'Total upload exceeds maximum size limit' }, 413);
      }
      saved.push(
        artifacts.saveBuffer({
          roomId: room.id,
          taskId: 'user-upload',
          producer: 'user',
          type: 'uploaded_file',
          title: safeName,
          summary: `${mimeType} · ${data.length} B`,
          mimeType,
          originalFilename: safeName,
          data,
        }),
      );
    }

    return c.json({ artifacts: saved }, 201);
  });

  app.get('/:id/acp-messages', (c) => {
    const room = repos.rooms.getById(c.req.param('id'));
    if (!room) return c.json({ error: 'Room not found' }, 404);
    const taskId = c.req.query('taskId')?.trim() || undefined;
    const rawLimit = Number(c.req.query('limit'));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 2000) : 500;
    return c.json({ messages: repos.acpMessages.listByRoom(room.id, { taskId, limit }) });
  });

  app.get('/:id/events', (c) => {
    const roomId = c.req.param('id');
    const room = repos.rooms.getById(roomId);
    if (!room) return c.json({ error: 'Room not found' }, 404);

    return streamSSE(c, async (stream) => {
      let closed = stream.aborted;
      let heartbeat: NodeJS.Timeout | undefined;
      let unsubscribe: (() => void) | undefined;
      let stopTeamworkWatch: (() => void) | undefined;
      let resolveDone: (() => void) | undefined;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const cleanup = (): void => {
        if (closed) {
          resolveDone?.();
          return;
        }
        closed = true;
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = undefined;
        }
        unsubscribe?.();
        unsubscribe = undefined;
        stopTeamworkWatch?.();
        stopTeamworkWatch = undefined;
        resolveDone?.();
      };

      // Register abort listener before any await because Hono StreamingApi does not replay abort.
      stream.onAbort(cleanup);

      const sendEvent = (eventName: string, payload: unknown): void => {
        if (closed || stream.aborted) return;
        void stream
          .writeSSE({
            event: eventName,
            data: JSON.stringify(payload),
          })
          .catch(cleanup);
      };

      const initialTeamwork = await options?.teamworkMonitor?.getSnapshot(roomId).catch(() => undefined);
      if (closed || stream.aborted) {
        cleanup();
        return;
      }

      const currentRoom = repos.rooms.getById(roomId) ?? room;
      const includeTeamwork = Boolean(
        initialTeamwork && (initialTeamwork.hasTeamwork || initialTeamwork.keepAlive.state !== 'none'),
      );

      sendEvent('room_event', {
        type: 'connected',
        roomId,
        timestamp: Date.now(),
        draft: hub.getDraft(roomId),
        queuedMessages: repos.queuedMessages.listByRoom(roomId),
        btw: hub.getBtwState(roomId),
        btwThreads: hub.listBtwThreads(roomId),
        ...(includeTeamwork ? { teamwork: initialTeamwork } : {}),
      });

      sendEvent('room_event', { type: 'room_updated', room: currentRoom });

      unsubscribe = bus.subscribe(roomId, (event) => {
        sendEvent('room_event', event);
      });
      stopTeamworkWatch = options?.teamworkMonitor?.acquireWatch(roomId, initialTeamwork);

      heartbeat = setInterval(() => {
        if (closed || stream.aborted) return;
        void stream.writeSSE({ event: 'ping', data: '{}' }).catch(cleanup);
      }, 20000);
      heartbeat.unref?.();

      await done;
    });
  });

  return app;
}
