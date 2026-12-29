import path from 'node:path';
import {
  aggregatePerformanceStats,
  AgentHandoffSchema,
  estimateApiEquivalentUsd,
  PausedHandoffReasonSchema,
  sanitizeTaskTelemetry,
  type AgentHandoff,
  type AgentKind,
  type AgentTokenStats,
  type ApprovalRequest,
  type ApprovalStatus,
  type Artifact,
  type ExternalSessionBinding,
  type PausedHandoff,
  type PausedHandoffReason,
  type RoomSessionStats,
  type Task,
  type TaskTokenSummary,
} from '@l2y/shared';
import type { SqliteDb } from '../sqlite.js';
import { mapApproval, mapArtifact, mapTask, mapTaskStatsRecord, type TaskStatsRecord } from './mappers.js';
import type { ApprovalRow, ArtifactRow, TaskRow, TaskStatsRow } from './row-types.js';

export type { TaskStatsRecord };

export interface UpdateTaskResult {
  task: Task;
  transitioned: boolean;
}

function snapshotValues(task: Task) {
  return [
    task.treeBefore ?? null, task.treeAfter ?? null,
    task.headBefore ?? null, task.headAfter ?? null,
    task.treeComplete == null ? null : Number(task.treeComplete),
  ];
}

export class TaskRepo {
  constructor(private readonly db: SqliteDb) {}

  listByRoom(roomId: string, limit = 100): Task[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE room_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(roomId, limit) as TaskRow[];
    return rows.map(mapTask);
  }

  listNonTerminal(): Task[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM tasks WHERE status IN ('queued', 'running', 'waiting_approval') ORDER BY started_at ASC",
      )
      .all() as TaskRow[];
    return rows.map(mapTask);
  }

  getById(id: string): Task | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
    return row ? mapTask(row) : undefined;
  }

  // Keep the original user message and its task binding; never synthesize another chat turn.
  deferSteer(roomId: string, messageId: string, sourceTaskId: string): void {
    this.db.prepare(`UPDATE messages SET deferred_steer_task_id = ?
      WHERE id = ? AND room_id = ? AND sender_type = 'user'`).run(sourceTaskId, messageId, roomId);
  }

  nextSteer(roomId: string) {
    const row = this.db.prepare(`SELECT m.id, t.custom_agent_id, t.workspace_path FROM messages m
      JOIN tasks t ON t.id = m.deferred_steer_task_id AND t.room_id = m.room_id
      WHERE m.room_id = ? AND m.sender_type = 'user' AND t.status = 'completed'
      ORDER BY m.rowid LIMIT 1`).get(roomId) as
      | { id: string; custom_agent_id: string | null; workspace_path: string }
      | undefined;
    return row && { id: row.id, customAgentId: row.custom_agent_id ?? undefined, workspacePath: row.workspace_path };
  }

  clearDeferredSteer(roomId: string, messageId: string): boolean {
    return this.db.prepare(`UPDATE messages SET deferred_steer_task_id = NULL
      WHERE room_id = ? AND id = ? AND deferred_steer_task_id IS NOT NULL`).run(roomId, messageId).changes === 1;
  }

  pauseHandoff(roomId: string, handoff: AgentHandoff, reason: PausedHandoffReason): void {
    this.db.prepare(`UPDATE tasks SET paused_handoff_json = ?
      WHERE room_id = ? AND id = ? AND status = 'completed'`).run(
      JSON.stringify({ handoff, reason }), roomId, handoff.sourceTaskId,
    );
  }

  pausedHandoffs(roomId: string): PausedHandoff[] {
    const rows = this.db.prepare(`SELECT paused_handoff_json FROM tasks
      WHERE room_id = ? AND paused_handoff_json IS NOT NULL ORDER BY rowid`).all(roomId) as
      Array<{ paused_handoff_json: string }>;
    return rows.map((row) => {
      const { handoff, reason } = JSON.parse(row.paused_handoff_json);
      return {
        handoff: AgentHandoffSchema.parse(handoff),
        reason: PausedHandoffReasonSchema.catch('uncertain').parse(reason),
      };
    });
  }

  discardHandoff(roomId: string, sourceTaskId: string): boolean {
    return this.db.prepare(`UPDATE tasks SET paused_handoff_json = NULL
      WHERE room_id = ? AND id = ? AND paused_handoff_json IS NOT NULL`).run(roomId, sourceTaskId).changes === 1;
  }

  // Consume and create in the same transaction. A failed insert leaves the continuation intact.
  createContinuation(task: Task, source: { steerId: string } | { pausedTaskId: string }): Task {
    return this.db.transaction(() => {
      const consumed = 'steerId' in source
        ? this.db.prepare(`UPDATE messages SET deferred_steer_task_id = NULL
            WHERE room_id = ? AND id = ? AND deferred_steer_task_id IS NOT NULL`)
          .run(task.roomId, source.steerId).changes === 1
        : this.discardHandoff(task.roomId, source.pausedTaskId);
      if (!consumed) throw new Error('Continuation is no longer pending.');
      return this.create(task);
    })();
  }

  findByHandoffSource(sourceTaskId: string, sourceMessageId: string): Task | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM tasks WHERE handoff_json IS NOT NULL AND json_extract(handoff_json, '$.sourceTaskId') = ? AND json_extract(handoff_json, '$.sourceMessageId') = ? LIMIT 1",
      )
      .get(sourceTaskId, sourceMessageId) as TaskRow | undefined;
    return row ? mapTask(row) : undefined;
  }

  getLatestExternalSessionId(roomId: string, agent: AgentKind, workspacePath: string): string | undefined {
    const row = this.db
      .prepare(
        'SELECT external_session_id FROM tasks WHERE room_id = ? AND agent = ? AND workspace_path = ? AND external_session_id IS NOT NULL ORDER BY started_at DESC LIMIT 1',
      )
      .get(roomId, agent, workspacePath) as { external_session_id: string } | undefined;
    return row?.external_session_id;
  }

  create(task: Task): Task {
    this.db
      .prepare(`
        INSERT INTO tasks (
          id, room_id, agent, custom_agent_id, workspace_path, prompt, input_artifact_ids_json, external_session_id, usage_json, telemetry_json, handoff_json, tree_before, tree_after, head_before, head_after, tree_complete, status, round, summary, error, output_artifact_ids_json, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        task.id,
        task.roomId,
        task.agent,
        task.customAgentId ?? null,
        task.workspacePath,
        task.prompt,
        JSON.stringify(task.inputArtifactIds),
        task.externalSessionId ?? null,
        task.usage ? JSON.stringify(task.usage) : null,
        task.telemetry ? JSON.stringify(task.telemetry) : null,
        task.handoff ? JSON.stringify(task.handoff) : null,
        ...snapshotValues(task),
        task.status,
        task.round,
        task.summary ?? null,
        task.error ?? null,
        JSON.stringify(task.outputArtifactIds),
        task.startedAt,
        task.finishedAt ?? null,
      );
    return task;
  }

  update(id: string, patch: Partial<Task>): Task | undefined {
    const existing = this.getById(id);
    if (!existing) return undefined;

    const updated: Task = { ...existing, ...patch, id };
    this.db
      .prepare(`
        UPDATE tasks
        SET external_session_id = ?, usage_json = ?, telemetry_json = ?, tree_before = ?, tree_after = ?, head_before = ?, head_after = ?, tree_complete = ?, status = ?, summary = ?, error = ?, output_artifact_ids_json = ?, finished_at = ?
        WHERE id = ?
      `)
      .run(
        updated.externalSessionId ?? null,
        updated.usage ? JSON.stringify(updated.usage) : null,
        updated.telemetry ? JSON.stringify(updated.telemetry) : null,
        ...snapshotValues(updated),
        updated.status,
        updated.summary ?? null,
        updated.error ?? null,
        JSON.stringify(updated.outputArtifactIds),
        updated.finishedAt ?? null,
        id,
      );
    return updated;
  }

  updateIfNonTerminal(id: string, patch: Partial<Task>): UpdateTaskResult | undefined {
    return this.db.transaction(() => {
      const existing = this.getById(id);
      if (!existing) return undefined;

      const updated: Task = { ...existing, ...patch, id };
      const res = this.db
        .prepare(`
          UPDATE tasks
          SET external_session_id = ?, usage_json = ?, telemetry_json = ?, tree_before = ?, tree_after = ?, head_before = ?, head_after = ?, tree_complete = ?, status = ?, summary = ?, error = ?, output_artifact_ids_json = ?, finished_at = ?
          WHERE id = ? AND status IN ('queued', 'running', 'waiting_approval')
        `)
        .run(
          updated.externalSessionId ?? null,
          updated.usage ? JSON.stringify(updated.usage) : null,
          updated.telemetry ? JSON.stringify(updated.telemetry) : null,
          ...snapshotValues(updated),
          updated.status,
          updated.summary ?? null,
          updated.error ?? null,
          JSON.stringify(updated.outputArtifactIds),
          updated.finishedAt ?? null,
          id,
        );
      const current = this.getById(id);
      if (!current) return undefined;
      return {
        task: current,
        transitioned: res.changes > 0,
      };
    })();
  }

  listAllByRoom(roomId: string): Task[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE room_id = ? ORDER BY started_at ASC, rowid ASC')
      .all(roomId) as TaskRow[];
    return rows.map(mapTask);
  }

  /**
   * Lists lightweight telemetry & token usage records across all live rooms and archived
   * (deleted) rooms without reading large prompt/summary columns.
   */
  listAllStatsRecords(): TaskStatsRecord[] {
    const rows = this.db
      .prepare(`
        SELECT
          t.id AS task_id,
          t.room_id AS room_id,
          COALESCE(r.title, '') AS room_title,
          t.workspace_path AS workspace_path,
          t.agent AS agent,
          t.external_session_id AS external_session_id,
          t.usage_json AS usage_json,
          t.telemetry_json AS telemetry_json,
          t.status AS status,
          t.round AS round,
          t.started_at AS started_at,
          t.finished_at AS finished_at,
          0 AS archived
        FROM tasks t
        LEFT JOIN rooms r ON r.id = t.room_id
        UNION ALL
        SELECT
          a.task_id AS task_id,
          a.room_id AS room_id,
          a.room_title AS room_title,
          a.workspace_path AS workspace_path,
          a.agent AS agent,
          a.external_session_id AS external_session_id,
          a.usage_json AS usage_json,
          a.telemetry_json AS telemetry_json,
          a.status AS status,
          a.round AS round,
          a.started_at AS started_at,
          a.finished_at AS finished_at,
          1 AS archived
        FROM archived_task_stats a
        WHERE NOT EXISTS (SELECT 1 FROM tasks t2 WHERE t2.id = a.task_id)
        ORDER BY started_at ASC, task_id ASC
      `)
      .all() as TaskStatsRow[];
    return rows.map(mapTaskStatsRecord);
  }

  getRoomSessionStats(roomId: string, currentWorkspacePath = ''): RoomSessionStats {
    const tasks = this.listAllByRoom(roomId);
    const normalizedCurrentWs = currentWorkspacePath.trim()
      ? path.resolve(currentWorkspacePath.trim())
      : '';

    const bindings = new Map<string, ExternalSessionBinding>();
    const agentStatsMap = new Map<AgentKind, AgentTokenStats>(
      (['personal', 'codex', 'agy'] as const).map((agent) => [
        agent,
        {
          agent,
          taskCount: 0,
          recordedTaskCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          cachedInputTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        },
      ]),
    );

    const tasksByAgent: Record<AgentKind, Task[]> = {
      personal: [],
      codex: [],
      agy: [],
    };

    for (const task of tasks) {
      tasksByAgent[task.agent].push(task);
      if ((task.agent === 'codex' || task.agent === 'agy') && task.externalSessionId?.trim()) {
        const sid = task.externalSessionId.trim();
        const key = `${task.agent}:${sid}`;
        const existing = bindings.get(key);
        if (existing) {
          existing.taskCount += 1;
          existing.firstUsedAt = Math.min(existing.firstUsedAt, task.startedAt);
          if (task.startedAt >= existing.lastUsedAt) {
            existing.lastUsedAt = task.startedAt;
            existing.workspacePath = task.workspacePath;
          }
        } else {
          bindings.set(key, {
            agent: task.agent,
            sessionId: sid,
            workspacePath: task.workspacePath,
            taskCount: 1,
            firstUsedAt: task.startedAt,
            lastUsedAt: task.startedAt,
          });
        }
      }

      const bucket = agentStatsMap.get(task.agent)!;
      bucket.taskCount += 1;
      if (task.usage) {
        bucket.recordedTaskCount += 1;
        bucket.inputTokens += task.usage.inputTokens;
        bucket.outputTokens += task.usage.outputTokens;
        bucket.totalTokens += task.usage.totalTokens;
        bucket.cachedInputTokens += task.usage.cachedInputTokens ?? 0;
        bucket.cacheWriteTokens += task.usage.cacheWriteTokens ?? 0;
        bucket.reasoningTokens += task.usage.reasoningTokens ?? 0;
        if (task.usage.contextUsed !== undefined) {
          bucket.latestContextUsed = task.usage.contextUsed;
        }
        if (task.usage.contextSize !== undefined) {
          bucket.latestContextSize = task.usage.contextSize;
        }
      }
    }

    const externalSessionHistory = Array.from(bindings.values()).sort(
      (a, b) => b.lastUsedAt - a.lastUsedAt,
    );

    const resolveActiveBinding = (agent: 'codex' | 'agy'): ExternalSessionBinding | null => {
      const candidates = externalSessionHistory.filter((item) => item.agent === agent);
      if (candidates.length === 0) return null;
      if (normalizedCurrentWs) {
        const wsMatch = candidates.find(
          (item) => (item.workspacePath ? path.resolve(item.workspacePath) : '') === normalizedCurrentWs,
        );
        if (wsMatch) return wsMatch;
      }
      return candidates[0];
    };

    const byAgent = (['personal', 'codex', 'agy'] as const).map((kind) => ({
      ...agentStatsMap.get(kind)!,
      performance: aggregatePerformanceStats(tasksByAgent[kind]),
    }));
    const rawTotals = byAgent.reduce(
      (acc, entry) => ({
        taskCount: acc.taskCount + entry.taskCount,
        recordedTaskCount: acc.recordedTaskCount + entry.recordedTaskCount,
        inputTokens: acc.inputTokens + entry.inputTokens,
        outputTokens: acc.outputTokens + entry.outputTokens,
        totalTokens: acc.totalTokens + entry.totalTokens,
        cachedInputTokens: acc.cachedInputTokens + entry.cachedInputTokens,
        cacheWriteTokens: acc.cacheWriteTokens + entry.cacheWriteTokens,
        reasoningTokens: acc.reasoningTokens + entry.reasoningTokens,
      }),
      {
        taskCount: 0,
        recordedTaskCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      },
    );
    const totals = {
      ...rawTotals,
      performance: aggregatePerformanceStats(tasks),
    };

    const recentTasks: TaskTokenSummary[] = tasks
      .slice(-30)
      .reverse()
      .map((task) => {
        const sanitizedTelemetry = task.telemetry
          ? sanitizeTaskTelemetry(task.telemetry, {
              agent: task.agent,
              usage: task.usage,
            })
          : undefined;
        const estimatedCostUsd = estimateApiEquivalentUsd(
          task.usage,
          sanitizedTelemetry?.model,
          sanitizedTelemetry?.provider,
        );
        return {
          taskId: task.id,
          round: task.round,
          agent: task.agent,
          status: task.status,
          ...(task.externalSessionId ? { externalSessionId: task.externalSessionId } : {}),
          ...(task.usage ? { usage: task.usage } : {}),
          ...(sanitizedTelemetry ? { telemetry: sanitizedTelemetry } : {}),
          ...(sanitizedTelemetry?.model ? { model: sanitizedTelemetry.model } : {}),
          ...(estimatedCostUsd !== undefined ? { estimatedCostUsd } : {}),
          startedAt: task.startedAt,
          ...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
        };
      });

    return {
      roomId,
      externalSessions: {
        codex: resolveActiveBinding('codex'),
        agy: resolveActiveBinding('agy'),
      },
      externalSessionHistory,
      totals,
      byAgent,
      recentTasks,
    };
  }

  deleteFromRollback(roomId: string, sinceCreatedAt: number, extraTaskIds: string[] = []): number {
    return this.db.transaction(() => {
      const uniqueIds = Array.from(new Set(extraTaskIds.filter(Boolean)));
      if (uniqueIds.length > 0) {
        const placeholders = uniqueIds.map(() => '?').join(',');
        const res = this.db
          .prepare(
            `DELETE FROM tasks
             WHERE room_id = ?
               AND (started_at >= ? OR id IN (${placeholders}))
               AND id NOT IN (
                 SELECT DISTINCT task_id FROM messages WHERE room_id = ? AND task_id IS NOT NULL
               )`,
          )
          .run(roomId, sinceCreatedAt, ...uniqueIds, roomId);
        return res.changes;
      }

      const res = this.db
        .prepare(
          `DELETE FROM tasks
           WHERE room_id = ?
             AND started_at >= ?
             AND id NOT IN (
               SELECT DISTINCT task_id FROM messages WHERE room_id = ? AND task_id IS NOT NULL
             )`,
        )
        .run(roomId, sinceCreatedAt, roomId);
      return res.changes;
    })();
  }
}

export class ArtifactRepo {
  constructor(private readonly db: SqliteDb) {}

  listByRoom(roomId: string, limit = 100): Artifact[] {
    const rows = this.db
      .prepare('SELECT * FROM artifacts WHERE room_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(roomId, limit) as ArtifactRow[];
    return rows.map(mapArtifact);
  }

  listByIds(ids: string[]): Artifact[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM artifacts WHERE id IN (${placeholders})`)
      .all(...ids) as ArtifactRow[];
    return rows.map(mapArtifact);
  }

  getById(id: string): Artifact | undefined {
    // Legacy databases can still have orphan rows from rooms deleted before migration.
    const row = this.db.prepare(
      'SELECT a.* FROM artifacts a JOIN rooms r ON r.id = a.room_id WHERE a.id = ?',
    ).get(id) as ArtifactRow | undefined;
    return row ? mapArtifact(row) : undefined;
  }

  create(artifact: Artifact): Artifact {
    this.db
      .prepare(`
        INSERT INTO artifacts (
          id, room_id, task_id, producer, type, mime_type, title, summary, file_path, byte_size, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        artifact.id,
        artifact.roomId,
        artifact.taskId,
        artifact.producer,
        artifact.type,
        artifact.mimeType ?? null,
        artifact.title,
        artifact.summary,
        artifact.filePath,
        artifact.byteSize,
        artifact.createdAt,
      );
    return artifact;
  }
}

export interface ResolveApprovalResult {
  approval: ApprovalRequest;
  transitioned: boolean;
}

export class ApprovalRepo {
  constructor(private readonly db: SqliteDb) {}

  listPending(roomId?: string): ApprovalRequest[] {
    const rows = roomId
      ? (this.db
          .prepare(
            "SELECT * FROM approvals WHERE status = 'pending' AND room_id = ? ORDER BY created_at ASC",
          )
          .all(roomId) as ApprovalRow[])
      : (this.db
          .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC")
          .all() as ApprovalRow[]);
    return rows.map(mapApproval);
  }

  listPendingByTask(taskId: string): ApprovalRequest[] {
    const rows = this.db
      .prepare("SELECT * FROM approvals WHERE status = 'pending' AND task_id = ? ORDER BY created_at ASC")
      .all(taskId) as ApprovalRow[];
    return rows.map(mapApproval);
  }

  getById(id: string): ApprovalRequest | undefined {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as
      | ApprovalRow
      | undefined;
    return row ? mapApproval(row) : undefined;
  }

  create(approval: ApprovalRequest): ApprovalRequest {
    this.db
      .prepare(`
        INSERT INTO approvals (
          id, room_id, task_id, agent, tool_name, description, payload_json, status, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        approval.id,
        approval.roomId,
        approval.taskId,
        approval.agent,
        approval.toolName,
        approval.description,
        JSON.stringify(approval.payload),
        approval.status,
        approval.createdAt,
        approval.resolvedAt ?? null,
      );
    return approval;
  }

  resolveIfPending(id: string, status: Exclude<ApprovalStatus, 'pending'>): ResolveApprovalResult | undefined {
    return this.db.transaction(() => {
      const resolvedAt = Date.now();
      const res = this.db
        .prepare("UPDATE approvals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'")
        .run(status, resolvedAt, id);
      const current = this.getById(id);
      if (!current) return undefined;
      return {
        approval: current,
        transitioned: res.changes > 0,
      };
    })();
  }

  resolve(id: string, status: Exclude<ApprovalStatus, 'pending'>): ApprovalRequest | undefined {
    return this.resolveIfPending(id, status)?.approval;
  }
}
