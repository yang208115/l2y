import path from 'node:path';
import type {
  InstalledPlugin,
  PluginActivation,
  PluginAgentSnapshot,
  PluginManifest,
  PluginMcpSnapshot,
  PluginPanelSnapshot,
  PluginRuntimeManifest,
  PluginSkillSnapshot,
} from '@l2y/shared';
import type { SqliteDb } from '../sqlite.js';
import {
  mapInstalledPlugin,
  mapPluginActivation,
  mapPluginRuntimeRecord,
  parseRawPluginGrants,
} from './plugin-mappers.js';
import type {
  PluginActivationRow,
  PluginRow,
  PluginRuntimeRecord,
  PluginRuntimeRow,
  RawPluginActivationGrants,
} from './row-types.js';

export class PluginRepo {
  constructor(private readonly db: SqliteDb) {}

  private normalizeWorkspace(workspacePath?: string): string {
    const trimmed = workspacePath?.trim();
    return trimmed ? path.resolve(trimmed) : '';
  }

  private listActivationsMap(): Map<string, PluginActivation[]> {
    const rows = this.db
      .prepare('SELECT * FROM plugin_activations ORDER BY workspace_path ASC')
      .all() as PluginActivationRow[];
    const map = new Map<string, PluginActivation[]>();
    for (const row of rows) {
      const list = map.get(row.plugin_id) ?? [];
      list.push(mapPluginActivation(row));
      map.set(row.plugin_id, list);
    }
    return map;
  }

  list(): InstalledPlugin[] {
    return this.listForWorkspace(undefined);
  }

  listForWorkspace(workspacePath?: string): InstalledPlugin[] {
    const normalizedWs = this.normalizeWorkspace(workspacePath);
    const activationsMap = this.listActivationsMap();
    const rows = this.db
      .prepare('SELECT * FROM plugins ORDER BY updated_at DESC, id ASC')
      .all() as PluginRow[];
    return rows.map((row) =>
      mapInstalledPlugin(row, activationsMap.get(row.id) ?? [], normalizedWs),
    );
  }

  getById(id: string, workspacePath?: string): InstalledPlugin | undefined {
    const row = this.db.prepare('SELECT * FROM plugins WHERE id = ?').get(id) as PluginRow | undefined;
    if (!row) return undefined;
    const actRows = this.db
      .prepare('SELECT * FROM plugin_activations WHERE plugin_id = ? ORDER BY workspace_path ASC')
      .all(id) as PluginActivationRow[];
    return mapInstalledPlugin(
      row,
      actRows.map(mapPluginActivation),
      this.normalizeWorkspace(workspacePath),
    );
  }

  /**
   * Returns raw activation grants (including host-bound env/header secrets) strictly when
   * the plugin is activated in this workspace with the current digest. Server-internal only.
   */
  getRawActivationGrants(pluginId: string, workspacePath: string): RawPluginActivationGrants | undefined {
    const normalizedWs = this.normalizeWorkspace(workspacePath);
    if (!normalizedWs) return undefined;
    const row = this.db
      .prepare(`
        SELECT pa.activated_digest, pa.grants_json, p.digest
        FROM plugin_activations pa
        JOIN plugins p ON p.id = pa.plugin_id
        WHERE pa.plugin_id = ? AND pa.workspace_path = ?
      `)
      .get(pluginId, normalizedWs) as
      | { activated_digest: string; grants_json: string; digest: string }
      | undefined;
    if (!row || row.activated_digest !== row.digest) return undefined;
    return parseRawPluginGrants(row.grants_json);
  }

  upsertSnapshot(input: {
    manifest: PluginManifest;
    skills: PluginSkillSnapshot[];
    agents?: PluginAgentSnapshot[];
    mcp?: PluginMcpSnapshot[];
    panels?: PluginPanelSnapshot[];
    runtime?: PluginRuntimeManifest;
    digest: string;
    sourceDir: string;
  }): { plugin: InstalledPlugin; updated: boolean } {
    const now = Date.now();
    const agents = input.agents ?? [];
    const mcp = input.mcp ?? [];
    const panels = input.panels ?? [];
    const runtimeJson = input.runtime ? JSON.stringify(input.runtime) : null;
    return this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT id FROM plugins WHERE id = ?')
        .get(input.manifest.id) as { id: string } | undefined;
      if (existing) {
        // Keep plugin_activations & plugin_runtimes activated_digest untouched so old approvals never follow a new digest.
        this.db
          .prepare(`
            UPDATE plugins
            SET name = ?, version = ?, description = ?, digest = ?, source_dir = ?,
                manifest_json = ?, skills_json = ?, agents_json = ?, mcp_json = ?, panels_json = ?, runtime_json = ?, updated_at = ?
            WHERE id = ?
          `)
          .run(
            input.manifest.name,
            input.manifest.version,
            input.manifest.description ?? '',
            input.digest,
            input.sourceDir,
            JSON.stringify(input.manifest),
            JSON.stringify(input.skills),
            JSON.stringify(agents),
            JSON.stringify(mcp),
            JSON.stringify(panels),
            runtimeJson,
            now,
            input.manifest.id,
          );
        return { plugin: this.getById(input.manifest.id)!, updated: true };
      }
      this.db
        .prepare(`
          INSERT INTO plugins (
            id, name, version, description, digest, source_dir,
            manifest_json, skills_json, agents_json, mcp_json, panels_json, runtime_json, installed_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.manifest.id,
          input.manifest.name,
          input.manifest.version,
          input.manifest.description ?? '',
          input.digest,
          input.sourceDir,
          JSON.stringify(input.manifest),
          JSON.stringify(input.skills),
          JSON.stringify(agents),
          JSON.stringify(mcp),
          JSON.stringify(panels),
          runtimeJson,
          now,
          now,
        );
      return { plugin: this.getById(input.manifest.id)!, updated: false };
    })();
  }

  getRuntimeRecord(pluginId: string): PluginRuntimeRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM plugin_runtimes WHERE plugin_id = ?')
      .get(pluginId) as PluginRuntimeRow | undefined;
    return row ? mapPluginRuntimeRecord(row) : undefined;
  }

  listRuntimeRecords(): PluginRuntimeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM plugin_runtimes ORDER BY plugin_id ASC')
      .all() as PluginRuntimeRow[];
    return rows.map(mapPluginRuntimeRecord);
  }

  saveRuntimeConfig(input: {
    pluginId: string;
    enabled: boolean;
    activatedDigest: string;
    config: Record<string, unknown>;
  }): PluginRuntimeRecord {
    const now = Date.now();
    this.db
      .prepare(`
        INSERT INTO plugin_runtimes (plugin_id, enabled, activated_digest, config_json, storage_json, updated_at)
        VALUES (?, ?, ?, ?, '{}', ?)
        ON CONFLICT(plugin_id)
        DO UPDATE SET enabled = excluded.enabled,
                      activated_digest = excluded.activated_digest,
                      config_json = excluded.config_json,
                      updated_at = excluded.updated_at
      `)
      .run(
        input.pluginId,
        input.enabled ? 1 : 0,
        input.activatedDigest,
        JSON.stringify(input.config),
        now,
      );
    return this.getRuntimeRecord(input.pluginId)!;
  }

  saveRuntimeStorage(pluginId: string, storage: Record<string, unknown>): void {
    const now = Date.now();
    const serialized = JSON.stringify(storage);
    this.db
      .prepare(`
        INSERT INTO plugin_runtimes (plugin_id, enabled, activated_digest, config_json, storage_json, updated_at)
        VALUES (?, 0, '', '{}', ?, ?)
        ON CONFLICT(plugin_id)
        DO UPDATE SET storage_json = excluded.storage_json,
                      updated_at = excluded.updated_at
      `)
      .run(pluginId, serialized, now);
  }

  setActivation(
    pluginId: string,
    workspacePath: string,
    enabled: boolean,
    grants?: RawPluginActivationGrants,
  ): InstalledPlugin | undefined {
    const normalizedWs = this.normalizeWorkspace(workspacePath);
    if (!normalizedWs) {
      throw new Error('Plugin activation requires a bound workspacePath.');
    }
    const existing = this.db
      .prepare('SELECT digest FROM plugins WHERE id = ?')
      .get(pluginId) as { digest: string } | undefined;
    if (!existing) return undefined;

    if (!enabled) {
      this.db
        .prepare('DELETE FROM plugin_activations WHERE plugin_id = ? AND workspace_path = ?')
        .run(pluginId, normalizedWs);
    } else {
      const now = Date.now();
      const storedGrants: RawPluginActivationGrants = grants ?? {
        grantedTools: [],
        authorizedMcpIds: [],
        grantedEvents: [],
        mcpHostBindings: {},
        mcpEnvBindings: {},
        mcpHeaderBindings: {},
      };
      this.db
        .prepare(`
          INSERT INTO plugin_activations (plugin_id, workspace_path, activated_digest, grants_json, activated_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(plugin_id, workspace_path)
          DO UPDATE SET activated_digest = excluded.activated_digest,
                        grants_json = excluded.grants_json,
                        updated_at = excluded.updated_at
        `)
        .run(pluginId, normalizedWs, existing.digest, JSON.stringify(storedGrants), now, now);
    }
    return this.getById(pluginId, normalizedWs);
  }

  delete(pluginId: string): boolean {
    return this.db.prepare('DELETE FROM plugins WHERE id = ?').run(pluginId).changes > 0;
  }
}
