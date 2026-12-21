import crypto from 'node:crypto';
import {
  extractToolInputDetail,
  type AcpMessageRecord,
  type AgentKind,
  type ChatMessage,
  type MessageSegment,
  type QueuedMessage,
} from '@l2y/shared';
import type { SqliteDb } from '../sqlite.js';
import { mapAcpMessage, mapMessage, mapQueuedMessage } from './mappers.js';
import type { AcpMessageRow, MessageRow, QueuedMessageRow } from './row-types.js';

export const MAX_MESSAGE_PAGE_SIZE = 200;

export class MessageRepo {
  constructor(private readonly db: SqliteDb) {}

  listByRoom(roomId: string, limit = 200): ChatMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(roomId, limit) as MessageRow[];
    return rows.reverse().map(mapMessage);
  }

  getById(id: string): ChatMessage | undefined {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | undefined;
    return row ? mapMessage(row) : undefined;
  }

  listByIds(ids: string[]): ChatMessage[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE id IN (${placeholders}) ORDER BY created_at ASC, rowid ASC`)
      .all(...ids) as MessageRow[];
    return rows.map(mapMessage);
  }

  getLatestSeq(roomId: string): number {
    const row = this.db
      .prepare('SELECT last_message_seq AS max_seq FROM rooms WHERE id = ?')
      .get(roomId) as { max_seq: number } | undefined;
    return row?.max_seq ?? 0;
  }

  listAfterSeq(roomId: string, afterSeq: number, limit = 50): ChatMessage[] {
    const safeAfter = Math.max(0, Math.floor(afterSeq));
    // The largest public page needs one extra row to determine hasMore.
    const safeLimit = Math.max(1, Math.min(MAX_MESSAGE_PAGE_SIZE + 1, Math.floor(limit)));
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(roomId, safeAfter, safeLimit) as MessageRow[];
    return rows.map(mapMessage);
  }

  create(msg: Omit<ChatMessage, 'id' | 'createdAt' | 'seq'> & { id?: string; createdAt?: number }): ChatMessage {
    const insertTx = this.db.transaction(() => {
      // Keep issued cursors monotonic even when a rollback removes the latest messages.
      const nextRow = this.db
        .prepare('UPDATE rooms SET last_message_seq = last_message_seq + 1 WHERE id = ? RETURNING last_message_seq')
        .get(msg.roomId) as { last_message_seq: number } | undefined;
      if (!nextRow) throw new Error(`Room not found: ${msg.roomId}`);
      const created: ChatMessage = {
        id: msg.id ?? crypto.randomUUID(),
        roomId: msg.roomId,
        seq: nextRow.last_message_seq,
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
        taskId: msg.taskId,
        artifactIds: msg.artifactIds,
        createdAt: msg.createdAt ?? Date.now(),
      };

      this.db
        .prepare(`
          INSERT INTO messages (
            id, room_id, seq, sender_type, sender_name, target_agent, content, task_id, artifact_ids_json,
            created_at, reasoning, reasoning_translated, reasoning_duration_ms, tool_calls_json, segments_json, questions_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          created.id,
          created.roomId,
          created.seq ?? null,
          created.senderType,
          created.senderName,
          created.targetAgent ?? null,
          created.content,
          created.taskId ?? null,
          JSON.stringify(created.artifactIds),
          created.createdAt,
          created.reasoning ?? null,
          created.reasoningTranslated ?? null,
          created.reasoningDurationMs ?? null,
          created.toolCalls ? JSON.stringify(created.toolCalls) : null,
          created.segments ? JSON.stringify(created.segments) : null,
          created.questions ? JSON.stringify(created.questions) : null,
        );

      return created;
    });

    return insertTx();
  }

  updateTranslations(
    id: string,
    patch: { segments?: MessageSegment[]; reasoningTranslated?: string },
  ): ChatMessage | undefined {
    const setClauses: string[] = [];
    const params: unknown[] = [];

    if (patch.segments !== undefined) {
      setClauses.push('segments_json = ?');
      params.push(JSON.stringify(patch.segments));
    }
    if (patch.reasoningTranslated !== undefined) {
      setClauses.push('reasoning_translated = ?');
      params.push(patch.reasoningTranslated);
    }
    if (setClauses.length === 0) {
      return this.getById(id);
    }

    params.push(id);
    this.db.prepare(`UPDATE messages SET ${setClauses.join(', ')} WHERE id = ?`).run(...params);
    return this.getById(id);
  }

  deleteFromMessage(
    roomId: string,
    messageId: string,
  ): { target: ChatMessage; removedIds: string[]; removedTaskIds: string[] } | undefined {
    return this.db.transaction(() => {
      const targetRow = this.db
        .prepare('SELECT rowid AS _rowid, * FROM messages WHERE id = ? AND room_id = ?')
        .get(messageId, roomId) as (MessageRow & { _rowid: number }) | undefined;
      if (!targetRow) return undefined;

      const victims = this.db
        .prepare(
          'SELECT id, task_id FROM messages WHERE room_id = ? AND (created_at > ? OR (created_at = ? AND rowid >= ?)) ORDER BY created_at ASC, rowid ASC',
        )
        .all(roomId, targetRow.created_at, targetRow.created_at, targetRow._rowid) as Array<{
        id: string;
        task_id: string | null;
      }>;

      this.db
        .prepare(
          'DELETE FROM messages WHERE room_id = ? AND (created_at > ? OR (created_at = ? AND rowid >= ?))',
        )
        .run(roomId, targetRow.created_at, targetRow.created_at, targetRow._rowid);

      const removedIds = victims.map((v) => v.id);
      const removedTaskIds = Array.from(
        new Set(victims.map((v) => v.task_id).filter((id): id is string => Boolean(id))),
      );
      return {
        target: mapMessage(targetRow),
        removedIds,
        removedTaskIds,
      };
    })();
  }
}

export class QueuedMessageRepo {
  constructor(private readonly db: SqliteDb) {}

  listByRoom(roomId: string): QueuedMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM queued_messages WHERE room_id = ? ORDER BY position ASC, created_at ASC, rowid ASC')
      .all(roomId) as QueuedMessageRow[];
    return rows.map(mapQueuedMessage);
  }

  getById(id: string): QueuedMessage | undefined {
    const row = this.db
      .prepare('SELECT * FROM queued_messages WHERE id = ?')
      .get(id) as QueuedMessageRow | undefined;
    return row ? mapQueuedMessage(row) : undefined;
  }

  getRowById(id: string): { item: QueuedMessage; position: number } | undefined {
    const row = this.db
      .prepare('SELECT * FROM queued_messages WHERE id = ?')
      .get(id) as QueuedMessageRow | undefined;
    return row ? { item: mapQueuedMessage(row), position: row.position } : undefined;
  }

  peekFirst(roomId: string): { item: QueuedMessage; position: number } | undefined {
    const row = this.db
      .prepare(
        'SELECT * FROM queued_messages WHERE room_id = ? ORDER BY position ASC, created_at ASC, rowid ASC LIMIT 1',
      )
      .get(roomId) as QueuedMessageRow | undefined;
    return row ? { item: mapQueuedMessage(row), position: row.position } : undefined;
  }

  create(input: {
    roomId: string;
    content: string;
    targetAgent?: AgentKind;
    customAgentId?: string;
    inputArtifactIds: string[];
    pluginRefs?: string[];
  }): QueuedMessage {
    const id = crypto.randomUUID();
    const now = Date.now();
    return this.db.transaction(() => {
      const nextPosRow = this.db
        .prepare('SELECT COALESCE(MAX(position), 0) + 1 AS nextPos FROM queued_messages WHERE room_id = ?')
        .get(input.roomId) as { nextPos: number };
      this.db
        .prepare(`
          INSERT INTO queued_messages (
            id, room_id, content, target_agent, custom_agent_id, input_artifact_ids_json, plugin_refs_json, position, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          input.roomId,
          input.content,
          input.targetAgent ?? null,
          input.customAgentId ?? null,
          JSON.stringify(input.inputArtifactIds),
          JSON.stringify(input.pluginRefs ?? []),
          nextPosRow.nextPos,
          now,
          now,
        );
      return this.getById(id)!;
    })();
  }

  restore(item: QueuedMessage, position: number): QueuedMessage {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO queued_messages (
          id, room_id, content, target_agent, custom_agent_id, input_artifact_ids_json, plugin_refs_json, position, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        item.id,
        item.roomId,
        item.content,
        item.targetAgent ?? null,
        item.customAgentId ?? null,
        JSON.stringify(item.inputArtifactIds),
        JSON.stringify(item.pluginRefs ?? []),
        position,
        item.createdAt,
        item.updatedAt,
      );
    return this.getById(item.id)!;
  }

  update(
    id: string,
    patch: {
      content?: string;
      targetAgent?: AgentKind | null;
      customAgentId?: string | null;
      inputArtifactIds?: string[];
      pluginRefs?: string[];
    },
  ): QueuedMessage | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;

    const updated: QueuedMessage = {
      ...existing,
      content: patch.content !== undefined ? patch.content : existing.content,
      targetAgent:
        patch.targetAgent === null
          ? undefined
          : patch.targetAgent !== undefined
            ? patch.targetAgent
            : existing.targetAgent,
      customAgentId:
        patch.customAgentId === null
          ? undefined
          : patch.customAgentId !== undefined
            ? patch.customAgentId
            : existing.customAgentId,
      inputArtifactIds: patch.inputArtifactIds ?? existing.inputArtifactIds,
      pluginRefs: patch.pluginRefs ?? existing.pluginRefs,
      updatedAt: Date.now(),
    };

    this.db
      .prepare(`
        UPDATE queued_messages
        SET content = ?, target_agent = ?, custom_agent_id = ?, input_artifact_ids_json = ?, plugin_refs_json = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        updated.content,
        updated.targetAgent ?? null,
        updated.customAgentId ?? null,
        JSON.stringify(updated.inputArtifactIds),
        JSON.stringify(updated.pluginRefs ?? []),
        updated.updatedAt,
        id,
      );

    return updated;
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM queued_messages WHERE id = ?').run(id).changes > 0;
  }
}

export class AcpMessageRepo {
  constructor(private readonly db: SqliteDb) {}

  append(input: {
    roomId?: string;
    taskId?: string;
    externalSessionId?: string;
    direction?: 'in' | 'out';
    method?: string;
    sessionUpdate?: string;
    payload: unknown;
    createdAt?: number;
  }): void {
    this.db
      .prepare(`
        INSERT INTO acp_messages (
          room_id, task_id, external_session_id, direction, method, session_update, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.roomId ?? null,
        input.taskId ?? null,
        input.externalSessionId ?? null,
        input.direction ?? 'in',
        input.method ?? null,
        input.sessionUpdate ?? null,
        JSON.stringify(input.payload),
        input.createdAt ?? Date.now(),
      );
  }

  listByRoom(roomId: string, options: { taskId?: string; limit?: number } = {}): AcpMessageRecord[] {
    const limit = Math.min(Math.max(1, options.limit ?? 500), 2000);
    if (options.taskId) {
      const rows = this.db
        .prepare('SELECT * FROM acp_messages WHERE room_id = ? AND task_id = ? ORDER BY id ASC LIMIT ?')
        .all(roomId, options.taskId, limit) as AcpMessageRow[];
      return rows.map(mapAcpMessage);
    }
    const rows = this.db
      .prepare('SELECT * FROM acp_messages WHERE room_id = ? ORDER BY id ASC LIMIT ?')
      .all(roomId, limit) as AcpMessageRow[];
    return rows.map(mapAcpMessage);
  }

  listByTask(taskId: string, limit = 1000): AcpMessageRecord[] {
    const clamped = Math.min(Math.max(1, limit), 2000);
    const rows = this.db
      .prepare('SELECT * FROM acp_messages WHERE task_id = ? ORDER BY id ASC LIMIT ?')
      .all(taskId, clamped) as AcpMessageRow[];
    return rows.map(mapAcpMessage);
  }

  listUsageUpdatesByTask(taskId: string, limit = 500): AcpMessageRecord[] {
    const clamped = Math.min(Math.max(1, limit), 2000);
    const rows = this.db
      .prepare(
        "SELECT * FROM acp_messages WHERE task_id = ? AND session_update = 'usage_update' ORDER BY id ASC LIMIT ?",
      )
      .all(taskId, clamped) as AcpMessageRow[];
    return rows.map(mapAcpMessage);
  }

  findExitPlansByRoom(roomId: string): Map<string, string> {
    const rows = this.db
      .prepare(`
        SELECT payload_json
        FROM acp_messages
        WHERE room_id = ?
          AND session_update IN ('tool_call', 'tool_call_update')
          AND payload_json LIKE '%exit_plan_mode%'
        ORDER BY id ASC
      `)
      .all(roomId) as Array<{ payload_json: string }>;

    const plans = new Map<string, string>();
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
        const params =
          parsed.params && typeof parsed.params === 'object'
            ? (parsed.params as Record<string, unknown>)
            : undefined;
        const update =
          params?.update && typeof params.update === 'object'
            ? (params.update as Record<string, unknown>)
            : undefined;
        if (!update) continue;
        const name = typeof update.name === 'string' ? update.name : '';
        const title = typeof update.title === 'string' ? update.title : '';
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
        if (!toolCallId || (name !== 'exit_plan_mode' && !(!name && title === 'Run exit_plan_mode'))) {
          continue;
        }
        const rawInput =
          update.rawInput && typeof update.rawInput === 'object'
            ? (update.rawInput as Record<string, unknown>)
            : undefined;
        const args =
          update.args && typeof update.args === 'object'
            ? (update.args as Record<string, unknown>)
            : undefined;
        const plan =
          typeof rawInput?.plan === 'string'
            ? rawInput.plan
            : typeof args?.plan === 'string'
              ? args.plan
              : '';
        if (plan) plans.set(toolCallId, plan);
      } catch {
        // Ignore malformed legacy ACP payload
      }
    }
    return plans;
  }

  findToolInputDetailsByRoom(roomId: string): Map<string, string> {
    const rows = this.db
      .prepare(`
        SELECT payload_json
        FROM acp_messages
        WHERE room_id = ?
          AND session_update IN ('tool_call', 'tool_call_update')
        ORDER BY id ASC
      `)
      .all(roomId) as Array<{ payload_json: string }>;

    const details = new Map<string, string>();
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
        const params =
          parsed.params && typeof parsed.params === 'object'
            ? (parsed.params as Record<string, unknown>)
            : undefined;
        const update =
          params?.update && typeof params.update === 'object'
            ? (params.update as Record<string, unknown>)
            : undefined;
        if (!update) continue;
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
        if (!toolCallId) continue;
        const rawName = typeof update.name === 'string' ? update.name : '';
        const title = typeof update.title === 'string' ? update.title : '';
        if (rawName === 'exit_plan_mode' || (!rawName && title === 'Run exit_plan_mode')) {
          continue;
        }
        const rawInput = update.rawInput ?? update.args;
        if (rawInput === undefined || rawInput === null) continue;
        const detail = extractToolInputDetail(rawInput, rawName || undefined);
        if (detail) details.set(toolCallId, detail);
      } catch {
        // Ignore malformed legacy ACP payload
      }
    }
    return details;
  }
}
