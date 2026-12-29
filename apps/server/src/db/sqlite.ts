import { DEFAULT_PERSONAL_TOOLS, extractAgyUsageFromAcpRecords } from '@l2y/shared';
import Database from 'better-sqlite3';
import type { AppConfig } from '../config.js';

const LEGACY_PERSONAL_TOOLS = new Set([
  'read_file',
  'list_dir',
  'search_text',
  'git_status_diff',
  'write_file',
  'run_command',
]);

export type SqliteDb = Database.Database;

export function initDatabase(config: AppConfig): SqliteDb {
  const db = new Database(config.dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS personas (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      avatar TEXT,
      system_prompt TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      base_url TEXT,
      reasoning_effort TEXT,
      temperature REAL,
      max_steps INTEGER,
      enabled_tools_json TEXT NOT NULL,
      enabled_skills_json TEXT,
      enabled_mcp_servers_json TEXT,
      enabled_agents_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS skills (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'global',
      workspace_path TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_scope_ws_slug
      ON skills(scope, workspace_path, slug);

    CREATE TABLE IF NOT EXISTS mcp_servers (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      transport TEXT NOT NULL DEFAULT 'stdio',
      command TEXT,
      args_json TEXT NOT NULL DEFAULT '[]',
      env_json TEXT NOT NULL DEFAULT '{}',
      cwd TEXT,
      url TEXT,
      headers_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      approval_mode TEXT NOT NULL DEFAULT 'always',
      timeout_ms INTEGER NOT NULL DEFAULT 30000,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      workspace_path TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'note',
      memory_key TEXT,
      content TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'user',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memories_scope_ws ON memories(scope, workspace_path, pinned DESC, updated_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_scope_ws_key
      ON memories(scope, workspace_path, memory_key)
      WHERE memory_key IS NOT NULL AND memory_key != '';

    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      title_source TEXT NOT NULL DEFAULT 'first_message',
      workspace_path TEXT NOT NULL,
      default_persona_id TEXT NOT NULL,
      participants_json TEXT NOT NULL,
      approval_mode TEXT NOT NULL DEFAULT 'manual',
      auto_approve INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workspaces (
      path TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      sender_type TEXT NOT NULL,
      sender_name TEXT NOT NULL,
      target_agent TEXT,
      content TEXT NOT NULL,
      task_id TEXT,
      artifact_ids_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      custom_agent_id TEXT,
      workspace_path TEXT NOT NULL,
      prompt TEXT NOT NULL,
      input_artifact_ids_json TEXT NOT NULL,
      external_session_id TEXT,
      usage_json TEXT,
      telemetry_json TEXT,
      handoff_json TEXT,
      status TEXT NOT NULL,
      round INTEGER NOT NULL,
      summary TEXT,
      error TEXT,
      output_artifact_ids_json TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      producer TEXT NOT NULL,
      type TEXT NOT NULL,
      mime_type TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      file_path TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      agent TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      description TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_messages_room_created ON messages(room_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_tasks_room_started ON tasks(room_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_artifacts_room_created ON artifacts(room_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, created_at);

    CREATE TABLE IF NOT EXISTS queued_messages (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      content TEXT NOT NULL,
      target_agent TEXT,
      custom_agent_id TEXT,
      input_artifact_ids_json TEXT NOT NULL DEFAULT '[]',
      plugin_refs_json TEXT,
      position INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_queued_messages_room_pos
      ON queued_messages(room_id, position ASC, created_at ASC);

    CREATE TABLE IF NOT EXISTS plugins (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      digest TEXT NOT NULL,
      source_dir TEXT NOT NULL,
      manifest_json TEXT NOT NULL,
      skills_json TEXT NOT NULL,
      agents_json TEXT NOT NULL DEFAULT '[]',
      mcp_json TEXT NOT NULL DEFAULT '[]',
      panels_json TEXT NOT NULL DEFAULT '[]',
      runtime_json TEXT,
      installed_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS plugin_runtimes (
      plugin_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      activated_digest TEXT NOT NULL,
      config_json TEXT NOT NULL DEFAULT '{}',
      storage_json TEXT NOT NULL DEFAULT '{}',
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (plugin_id) REFERENCES plugins(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS plugin_activations (
      plugin_id TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      activated_digest TEXT NOT NULL,
      grants_json TEXT NOT NULL DEFAULT '{}',
      activated_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (plugin_id, workspace_path),
      FOREIGN KEY (plugin_id) REFERENCES plugins(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_plugin_activations_ws
      ON plugin_activations(workspace_path, plugin_id);

    CREATE TABLE IF NOT EXISTS acp_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT,
      task_id TEXT,
      external_session_id TEXT,
      direction TEXT NOT NULL,
      method TEXT,
      session_update TEXT,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_acp_messages_task_id ON acp_messages(task_id, id);
    CREATE INDEX IF NOT EXISTS idx_acp_messages_room_id ON acp_messages(room_id, id);

    CREATE TABLE IF NOT EXISTS room_shares (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      background TEXT NOT NULL DEFAULT '',
      permission TEXT NOT NULL DEFAULT 'collaborate',
      allow_wake_agents INTEGER NOT NULL DEFAULT 1,
      max_consecutive_ai_turns INTEGER NOT NULL DEFAULT 10,
      consecutive_ai_turns INTEGER NOT NULL DEFAULT 0,
      wake_paused INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_room_shares_room ON room_shares(room_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS room_share_guests (
      id TEXT PRIMARY KEY,
      share_id TEXT NOT NULL,
      room_id TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'ai',
      tool TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      read_seq INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      joined_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      FOREIGN KEY (share_id) REFERENCES room_shares(id) ON DELETE CASCADE,
      FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_room_share_guests_share ON room_share_guests(share_id, joined_at ASC);

    CREATE TABLE IF NOT EXISTS archived_task_stats (
      task_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      room_title TEXT NOT NULL DEFAULT '',
      agent TEXT NOT NULL,
      workspace_path TEXT NOT NULL DEFAULT '',
      external_session_id TEXT,
      usage_json TEXT,
      telemetry_json TEXT,
      status TEXT NOT NULL,
      round INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      archived_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_archived_task_stats_started
      ON archived_task_stats(started_at);
  `);

  db.transaction(() => {
    const columns = db.pragma('table_info(messages)') as Array<{ name: string }>;
    for (const [name, type] of Object.entries({
      reasoning: 'TEXT',
      reasoning_translated: 'TEXT',
      reasoning_duration_ms: 'INTEGER',
      tool_calls_json: 'TEXT',
      segments_json: 'TEXT',
      questions_json: 'TEXT',
      deferred_steer_task_id: 'TEXT',
      seq: 'INTEGER',
    })) {
      if (!columns.some((column) => column.name === name)) {
        db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
      }
    }
    const nullSeqRows = db
      .prepare('SELECT DISTINCT room_id FROM messages WHERE seq IS NULL')
      .all() as Array<{ room_id: string }>;
    if (nullSeqRows.length > 0) {
      const selectRoomMsgs = db.prepare(
        'SELECT id, seq FROM messages WHERE room_id = ? ORDER BY created_at ASC, rowid ASC',
      );
      const updateMsgSeq = db.prepare('UPDATE messages SET seq = ? WHERE id = ?');
      for (const { room_id } of nullSeqRows) {
        const rows = selectRoomMsgs.all(room_id) as Array<{ id: string; seq: number | null }>;
        let maxSeq = 0;
        for (const row of rows) {
          if (typeof row.seq === 'number' && row.seq > maxSeq) maxSeq = row.seq;
        }
        for (const row of rows) {
          if (row.seq === null) {
            maxSeq += 1;
            updateMsgSeq.run(maxSeq, row.id);
          }
        }
      }
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_messages_room_seq ON messages(room_id, seq)');
    const personaColumns = db.pragma('table_info(personas)') as Array<{ name: string }>;
    for (const [name, type] of Object.entries({
      reasoning_effort: 'TEXT',
      temperature: 'REAL',
      max_steps: 'INTEGER',
      enabled_skills_json: 'TEXT',
      enabled_mcp_servers_json: 'TEXT',
      enabled_agents_json: 'TEXT',
    })) {
      if (!personaColumns.some((column) => column.name === name)) {
        db.exec(`ALTER TABLE personas ADD COLUMN ${name} ${type}`);
      }
    }
    const migratedToolsRow = db
      .prepare("SELECT value FROM settings WHERE key = 'personal_tools_migrated_v2'")
      .get() as { value: string } | undefined;
    if (!migratedToolsRow) {
      const defaultPersonaRow = db
        .prepare("SELECT enabled_tools_json FROM personas WHERE id = 'default-personal'")
        .get() as { enabled_tools_json: string } | undefined;
      if (defaultPersonaRow) {
        try {
          const parsedTools = JSON.parse(defaultPersonaRow.enabled_tools_json) as unknown;
          if (
            Array.isArray(parsedTools)
            && parsedTools.includes('read_file')
            && parsedTools.every((toolName) => typeof toolName === 'string' && LEGACY_PERSONAL_TOOLS.has(toolName))
          ) {
            const merged = Array.from(new Set([...parsedTools, ...DEFAULT_PERSONAL_TOOLS]));
            db.prepare('UPDATE personas SET enabled_tools_json = ?, updated_at = ? WHERE id = ?').run(
              JSON.stringify(merged),
              Date.now(),
              'default-personal',
            );
          }
        } catch {
          // Ignore malformed JSON in legacy row
        }
      }
      db.prepare(
        "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('personal_tools_migrated_v2', '1', ?)",
      ).run(Date.now());
    }
    const migratedToolsV3Row = db
      .prepare("SELECT value FROM settings WHERE key = 'personal_tools_migrated_v3'")
      .get() as { value: string } | undefined;
    if (!migratedToolsV3Row) {
      const defaultPersonaRow = db
        .prepare("SELECT enabled_tools_json FROM personas WHERE id = 'default-personal'")
        .get() as { enabled_tools_json: string } | undefined;
      if (defaultPersonaRow) {
        try {
          const parsedTools = JSON.parse(defaultPersonaRow.enabled_tools_json) as unknown;
          if (Array.isArray(parsedTools) && parsedTools.includes('read_file')) {
            const merged = Array.from(new Set([...parsedTools, 'use_skill', 'delegate_agent']));
            db.prepare('UPDATE personas SET enabled_tools_json = ?, updated_at = ? WHERE id = ?').run(
              JSON.stringify(merged),
              Date.now(),
              'default-personal',
            );
          }
        } catch {
          // Ignore malformed JSON in legacy row
        }
      }
      db.prepare(
        "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('personal_tools_migrated_v3', '1', ?)",
      ).run(Date.now());
    }
    const migratedToolsV4Row = db
      .prepare("SELECT value FROM settings WHERE key = 'personal_tools_migrated_v4'")
      .get() as { value: string } | undefined;
    if (!migratedToolsV4Row) {
      const defaultPersonaRow = db
        .prepare("SELECT enabled_tools_json FROM personas WHERE id = 'default-personal'")
        .get() as { enabled_tools_json: string } | undefined;
      if (defaultPersonaRow) {
        try {
          const parsedTools = JSON.parse(defaultPersonaRow.enabled_tools_json) as unknown;
          if (Array.isArray(parsedTools) && parsedTools.includes('read_file')) {
            const merged = Array.from(
              new Set([...parsedTools, 'web_search', 'web_fetch', 'generate_image']),
            );
            db.prepare('UPDATE personas SET enabled_tools_json = ?, updated_at = ? WHERE id = ?').run(
              JSON.stringify(merged),
              Date.now(),
              'default-personal',
            );
          }
        } catch {
          // Ignore malformed JSON in legacy row
        }
      }
      db.prepare(
        "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('personal_tools_migrated_v4', '1', ?)",
      ).run(Date.now());
    }
    const migratedToolsV5Row = db
      .prepare("SELECT value FROM settings WHERE key = 'personal_tools_migrated_v5'")
      .get() as { value: string } | undefined;
    if (!migratedToolsV5Row) {
      const defaultPersonaRow = db
        .prepare("SELECT enabled_tools_json FROM personas WHERE id = 'default-personal'")
        .get() as { enabled_tools_json: string } | undefined;
      if (defaultPersonaRow) {
        try {
          const parsedTools = JSON.parse(defaultPersonaRow.enabled_tools_json) as unknown;
          if (Array.isArray(parsedTools) && parsedTools.includes('read_file')) {
            const merged = Array.from(
              new Set([...parsedTools, 'search_personal_archive', 'propose_profile_memory']),
            );
            db.prepare('UPDATE personas SET enabled_tools_json = ?, updated_at = ? WHERE id = ?').run(
              JSON.stringify(merged),
              Date.now(),
              'default-personal',
            );
          }
        } catch {
          // Ignore malformed JSON in legacy row
        }
      }
      db.prepare(
        "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('personal_tools_migrated_v5', '1', ?)",
      ).run(Date.now());
    }
    const roomColumns = db.pragma('table_info(rooms)') as Array<{ name: string }>;
    const hasMessageSeq = roomColumns.some((column) => column.name === 'last_message_seq');
    if (!hasMessageSeq) {
      db.exec('ALTER TABLE rooms ADD COLUMN last_message_seq INTEGER NOT NULL DEFAULT 0');
    }
    if (!hasMessageSeq || nullSeqRows.length > 0) {
      // A guest may have read messages that were rolled back before this migration.
      db.exec(`
        UPDATE rooms SET last_message_seq = MAX(
          last_message_seq,
          COALESCE((SELECT MAX(seq) FROM messages WHERE room_id = rooms.id), 0),
          COALESCE((SELECT MAX(g.read_seq) FROM room_shares s
                    JOIN room_share_guests g ON g.share_id = s.id WHERE s.room_id = rooms.id), 0)
        )
      `);
    }
    if (!roomColumns.some((column) => column.name === 'auto_approve')) {
      db.exec('ALTER TABLE rooms ADD COLUMN auto_approve INTEGER NOT NULL DEFAULT 0');
    }
    if (!roomColumns.some((column) => column.name === 'approval_mode')) {
      db.exec("ALTER TABLE rooms ADD COLUMN approval_mode TEXT NOT NULL DEFAULT 'manual'");
      db.exec("UPDATE rooms SET approval_mode = 'auto' WHERE auto_approve = 1");
    }
    if (!roomColumns.some((column) => column.name === 'title_source')) {
      db.exec("ALTER TABLE rooms ADD COLUMN title_source TEXT NOT NULL DEFAULT 'first_message'");
    }
    const taskColumns = db.pragma('table_info(tasks)') as Array<{ name: string }>;
    for (const [name, type] of Object.entries({
      handoff_json: 'TEXT',
      paused_handoff_json: 'TEXT',
      tree_before: 'TEXT',
      tree_after: 'TEXT',
      head_before: 'TEXT',
      head_after: 'TEXT',
      tree_complete: 'INTEGER',
    })) {
      if (!taskColumns.some((column) => column.name === name)) {
        db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
      }
    }
    if (taskColumns.length > 0 && !taskColumns.some((column) => column.name === 'custom_agent_id')) {
      db.exec('ALTER TABLE tasks ADD COLUMN custom_agent_id TEXT');
    }
    if (taskColumns.length > 0 && !taskColumns.some((column) => column.name === 'usage_json')) {
      db.exec('ALTER TABLE tasks ADD COLUMN usage_json TEXT');
    }
    if (taskColumns.length > 0 && !taskColumns.some((column) => column.name === 'telemetry_json')) {
      db.exec('ALTER TABLE tasks ADD COLUMN telemetry_json TEXT');
    }
    const backfilledUsageRow = db
      .prepare("SELECT value FROM settings WHERE key = 'task_usage_backfilled_v1'")
      .get() as { value: string } | undefined;
    if (!backfilledUsageRow) {
      const pendingAgyTasks = db
        .prepare("SELECT id FROM tasks WHERE agent = 'agy' AND usage_json IS NULL")
        .all() as Array<{ id: string }>;
      if (pendingAgyTasks.length > 0) {
        const taskIdSet = new Set(pendingAgyTasks.map((t) => t.id));
        const acpRows = db
          .prepare(
            `SELECT task_id, method, session_update, payload_json
             FROM acp_messages
             WHERE task_id IS NOT NULL
               AND (session_update = 'usage_update' OR (method IS NULL AND payload_json LIKE '%usage%'))
             ORDER BY id ASC`,
          )
          .all() as Array<{
            task_id: string;
            method: string | null;
            session_update: string | null;
            payload_json: string;
          }>;

        const grouped = new Map<
          string,
          Array<{ method?: string | null; sessionUpdate?: string | null; payload: unknown }>
        >();
        for (const row of acpRows) {
          if (!taskIdSet.has(row.task_id)) continue;
          try {
            const payload = JSON.parse(row.payload_json) as unknown;
            const list = grouped.get(row.task_id) ?? [];
            list.push({
              method: row.method,
              sessionUpdate: row.session_update,
              payload,
            });
            grouped.set(row.task_id, list);
          } catch {
            // Ignore malformed legacy ACP payload
          }
        }

        const updateStmt = db.prepare(
          'UPDATE tasks SET usage_json = ? WHERE id = ? AND usage_json IS NULL',
        );
        for (const [taskId, records] of grouped) {
          const usage = extractAgyUsageFromAcpRecords(records);
          if (usage) {
            updateStmt.run(JSON.stringify(usage), taskId);
          }
        }
      }
      db.prepare(
        "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('task_usage_backfilled_v1', '1', ?)",
      ).run(Date.now());
    }
    const artifactColumns = db.pragma('table_info(artifacts)') as Array<{ name: string }>;
    if (artifactColumns.length > 0 && !artifactColumns.some((column) => column.name === 'mime_type')) {
      db.exec('ALTER TABLE artifacts ADD COLUMN mime_type TEXT');
    }
    // Archive lightweight task usage & telemetry snapshots before room deletion cascades to tasks.
    db.exec(`
      DROP TRIGGER IF EXISTS archive_room_task_stats_before_delete;
      CREATE TRIGGER archive_room_task_stats_before_delete
      BEFORE DELETE ON rooms
      BEGIN
        INSERT OR REPLACE INTO archived_task_stats (
          task_id, room_id, room_title, agent, workspace_path, external_session_id,
          usage_json, telemetry_json, status, round, started_at, finished_at, archived_at
        )
        SELECT
          t.id,
          t.room_id,
          OLD.title,
          t.agent,
          t.workspace_path,
          t.external_session_id,
          t.usage_json,
          t.telemetry_json,
          t.status,
          t.round,
          t.started_at,
          t.finished_at,
          CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
        FROM tasks t
        WHERE t.room_id = OLD.id;
      END
    `);

    // Some legacy tables predate the room FK. Keep their rowids and existing data intact.
    for (const table of [
      'messages', 'tasks', 'artifacts', 'approvals', 'queued_messages',
      'acp_messages', 'room_share_guests', 'room_shares',
    ]) {
      const keys = db.pragma(`foreign_key_list(${table})`) as Array<{
        table: string; from: string; on_delete: string;
      }>;
      if (!keys.some((key) => key.table === 'rooms' && key.from === 'room_id' && key.on_delete === 'CASCADE')) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS legacy_delete_room_${table}
          AFTER DELETE ON rooms BEGIN
            DELETE FROM ${table} WHERE room_id = OLD.id;
          END`);
      }
    }
    const queuedColumns = db.pragma('table_info(queued_messages)') as Array<{ name: string }>;
    if (queuedColumns.length > 0 && !queuedColumns.some((column) => column.name === 'plugin_refs_json')) {
      db.exec('ALTER TABLE queued_messages ADD COLUMN plugin_refs_json TEXT');
    }
    const pluginColumns = db.pragma('table_info(plugins)') as Array<{ name: string }>;
    if (pluginColumns.length > 0) {
      if (!pluginColumns.some((column) => column.name === 'agents_json')) {
        db.exec("ALTER TABLE plugins ADD COLUMN agents_json TEXT NOT NULL DEFAULT '[]'");
      }
      if (!pluginColumns.some((column) => column.name === 'mcp_json')) {
        db.exec("ALTER TABLE plugins ADD COLUMN mcp_json TEXT NOT NULL DEFAULT '[]'");
      }
      if (!pluginColumns.some((column) => column.name === 'panels_json')) {
        db.exec("ALTER TABLE plugins ADD COLUMN panels_json TEXT NOT NULL DEFAULT '[]'");
      }
      if (!pluginColumns.some((column) => column.name === 'runtime_json')) {
        db.exec('ALTER TABLE plugins ADD COLUMN runtime_json TEXT');
      }
    }
    const pluginActivationColumns = db.pragma('table_info(plugin_activations)') as Array<{ name: string }>;
    if (
      pluginActivationColumns.length > 0
      && !pluginActivationColumns.some((column) => column.name === 'grants_json')
    ) {
      db.exec("ALTER TABLE plugin_activations ADD COLUMN grants_json TEXT NOT NULL DEFAULT '{}'");
    }
    db.exec(`
      INSERT OR IGNORE INTO workspaces (path, created_at, updated_at)
      SELECT workspace_path, MIN(created_at), MAX(updated_at)
      FROM rooms
      WHERE workspace_path != ''
      GROUP BY workspace_path
    `);
  })();

  seedDefaultPersona(db, config);
  return db;
}

function seedDefaultPersona(db: SqliteDb, config: AppConfig): void {
  if (db.prepare("SELECT 1 FROM personas WHERE id = 'default-personal'").get()) return;

  const now = Date.now();
  const defaultTools = [...DEFAULT_PERSONAL_TOOLS];

  db.prepare(`
    INSERT INTO personas (
      id, name, avatar, system_prompt, provider, model, base_url, enabled_tools_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'default-personal',
    '嘻阳',
    '🐱',
    '你是主人本地个人助手 l2y（默认人设：嘻阳）。你严谨、友善、注重结果确定性：优先读取与检索本地上下文，局部修改优先使用 edit_file；遇到重要偏好、项目约定或持久事实，主动用 remember/recall_memory 管理长期记忆；当需求存在关键歧义时，用 ask_question 向主人确认；需要大段编码或深度重构时，可结合工作区上下文交给 @codex 或 @agy 协同。',
    config.defaultProvider,
    config.defaultModel,
    null,
    JSON.stringify(defaultTools),
    now,
    now,
  );
}
