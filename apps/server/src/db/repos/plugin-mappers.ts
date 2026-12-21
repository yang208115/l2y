import {
  PluginActivationGrantsInputSchema,
  PluginAgentSnapshotSchema,
  PluginManifestSchema,
  PluginMcpSnapshotSchema,
  PluginPanelSnapshotSchema,
  PluginRuntimeManifestSchema,
  PluginSkillSnapshotSchema,
  type InstalledPlugin,
  type PluginActivation,
  type PluginActivationGrantsStatus,
  type PluginConfigField,
} from '@l2y/shared';
import type {
  PluginActivationRow,
  PluginRow,
  PluginRuntimeRecord,
  PluginRuntimeRow,
  RawPluginActivationGrants,
} from './row-types.js';

export function parseRawPluginGrants(rawJson: string | null | undefined): RawPluginActivationGrants {
  const empty: RawPluginActivationGrants = {
    grantedTools: [],
    authorizedMcpIds: [],
    grantedEvents: [],
    mcpHostBindings: {},
    mcpEnvBindings: {},
    mcpHeaderBindings: {},
  };
  if (!rawJson) return empty;
  try {
    const parsed = PluginActivationGrantsInputSchema.safeParse(JSON.parse(rawJson));
    return parsed.success ? parsed.data : empty;
  } catch {
    return empty;
  }
}

/** Strip raw secret values before returning activation grants over HTTP or to UI state. */
export function maskPluginGrants(raw: RawPluginActivationGrants): PluginActivationGrantsStatus {
  const boundEnvKeys: Record<string, string[]> = {};
  for (const [mcpId, envMap] of Object.entries(raw.mcpEnvBindings)) {
    const keys = Object.entries(envMap)
      .filter(([, value]) => value.length > 0)
      .map(([key]) => key)
      .sort();
    if (keys.length > 0) boundEnvKeys[mcpId] = keys;
  }
  const boundHeaderKeys: Record<string, string[]> = {};
  for (const [mcpId, headerMap] of Object.entries(raw.mcpHeaderBindings)) {
    const keys = Object.entries(headerMap)
      .filter(([, value]) => value.length > 0)
      .map(([key]) => key)
      .sort();
    if (keys.length > 0) boundHeaderKeys[mcpId] = keys;
  }
  return {
    grantedTools: [...raw.grantedTools],
    authorizedMcpIds: [...raw.authorizedMcpIds],
    grantedEvents: [...raw.grantedEvents],
    mcpHostBindings: { ...raw.mcpHostBindings },
    boundEnvKeys,
    boundHeaderKeys,
  };
}

export function mapPluginActivation(row: PluginActivationRow): PluginActivation {
  return {
    pluginId: row.plugin_id,
    workspacePath: row.workspace_path,
    activatedDigest: row.activated_digest,
    activatedAt: row.activated_at,
    updatedAt: row.updated_at,
    grants: maskPluginGrants(parseRawPluginGrants(row.grants_json)),
  };
}

export function mapInstalledPlugin(
  row: PluginRow,
  activations: PluginActivation[],
  normalizedWorkspacePath: string,
): InstalledPlugin {
  const manifest = PluginManifestSchema.parse(JSON.parse(row.manifest_json));
  const rawSkills = JSON.parse(row.skills_json) as unknown;
  const skills = Array.isArray(rawSkills)
    ? rawSkills.map((item) => PluginSkillSnapshotSchema.parse(item))
    : [];
  const rawAgents = row.agents_json ? (JSON.parse(row.agents_json) as unknown) : [];
  const agents = Array.isArray(rawAgents)
    ? rawAgents.map((item) => PluginAgentSnapshotSchema.parse(item))
    : [];
  const rawMcp = row.mcp_json ? (JSON.parse(row.mcp_json) as unknown) : [];
  const mcp = Array.isArray(rawMcp)
    ? rawMcp.map((item) => PluginMcpSnapshotSchema.parse(item))
    : [];
  const rawPanels = row.panels_json ? (JSON.parse(row.panels_json) as unknown) : [];
  const panels = Array.isArray(rawPanels)
    ? rawPanels.map((item) => PluginPanelSnapshotSchema.parse(item))
    : [];
  const runtime = row.runtime_json
    ? PluginRuntimeManifestSchema.parse(JSON.parse(row.runtime_json))
    : undefined;
  const wsActivation = normalizedWorkspacePath
    ? activations.find((item) => item.workspacePath === normalizedWorkspacePath)
    : undefined;
  const activatedInWorkspace = Boolean(wsActivation && wsActivation.activatedDigest === row.digest);
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    description: row.description,
    digest: row.digest,
    sourceDir: row.source_dir,
    manifest,
    skills,
    agents,
    mcp,
    panels,
    ...(runtime ? { runtime } : {}),
    installedAt: row.installed_at,
    updatedAt: row.updated_at,
    activatedInWorkspace,
    needsReauthorization: Boolean(wsActivation && wsActivation.activatedDigest !== row.digest),
    ...(activatedInWorkspace && wsActivation ? { workspaceGrants: wsActivation.grants } : {}),
    conflicts: [],
    activations,
  };
}

export function parseJsonObject(rawJson: string | null | undefined): Record<string, unknown> {
  if (!rawJson) return {};
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function mapPluginRuntimeRecord(row: PluginRuntimeRow): PluginRuntimeRecord {
  return {
    pluginId: row.plugin_id,
    enabled: row.enabled === 1,
    activatedDigest: row.activated_digest,
    config: parseJsonObject(row.config_json),
    storage: parseJsonObject(row.storage_json),
    updatedAt: row.updated_at,
  };
}

/**
 * Strips `secret` fields from runtime config before returning over HTTP or to the Web UI.
 */
export function maskPluginRuntimeConfig(
  schema: readonly PluginConfigField[],
  rawConfig: Record<string, unknown>,
): { maskedConfig: Record<string, unknown>; secretKeysSet: string[] } {
  const secretKeys = new Set(
    schema.filter((field) => field.type === 'secret').map((field) => field.key),
  );
  const maskedConfig: Record<string, unknown> = {};
  const secretKeysSet: string[] = [];

  for (const [key, value] of Object.entries(rawConfig)) {
    if (secretKeys.has(key)) {
      if (typeof value === 'string' && value.length > 0) {
        secretKeysSet.push(key);
      }
      continue;
    }
    maskedConfig[key] = value;
  }

  // Fill schema defaults for non-secret fields that haven't been saved yet.
  for (const field of schema) {
    if (field.type === 'secret') continue;
    if (!(field.key in maskedConfig) && field.default !== undefined) {
      maskedConfig[field.key] = Array.isArray(field.default) ? [...field.default] : field.default;
    }
  }

  secretKeysSet.sort();
  return { maskedConfig, secretKeysSet };
}

/**
 * Merges incoming runtime config patch against stored config while preserving existing
 * secret values when omitted or blank (unless explicitly listed in `clearSecretKeys`).
 */
export function mergePluginRuntimeConfig(
  schema: readonly PluginConfigField[],
  previousRaw: Record<string, unknown>,
  patch?: Record<string, unknown>,
  clearSecretKeys?: readonly string[],
): Record<string, unknown> {
  const clearSet = new Set(clearSecretKeys ?? []);
  const fieldByKey = new Map(schema.map((field) => [field.key, field]));
  const next: Record<string, unknown> = {};

  for (const field of schema) {
    if (field.key in previousRaw) {
      next[field.key] = previousRaw[field.key];
    } else if (field.default !== undefined && field.type !== 'secret') {
      next[field.key] = Array.isArray(field.default) ? [...field.default] : field.default;
    }
  }

  if (patch) {
    for (const [key, value] of Object.entries(patch)) {
      const field = fieldByKey.get(key);
      if (!field) continue;
      if (field.type === 'secret') {
        if (clearSet.has(key)) {
          delete next[key];
        } else if (typeof value === 'string' && value.length > 0) {
          next[key] = value;
        }
        continue;
      }
      if (field.type === 'number') {
        if (typeof value === 'number' && Number.isFinite(value)) {
          next[key] = value;
        } else if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
          next[key] = Number(value);
        }
        continue;
      }
      if (field.type === 'boolean') {
        next[key] = Boolean(value);
        continue;
      }
      if (field.type === 'string_list') {
        if (Array.isArray(value)) {
          next[key] = value
            .map((item) => String(item).trim())
            .filter(Boolean);
        } else if (typeof value === 'string') {
          next[key] = value
            .split(/[,\n]/)
            .map((item) => item.trim())
            .filter(Boolean);
        }
        continue;
      }
      if (value === null || value === undefined) {
        delete next[key];
      } else {
        next[key] = typeof value === 'string' ? value.trim() : String(value);
      }
    }
  }

  for (const key of clearSet) {
    const field = fieldByKey.get(key);
    if (field?.type === 'secret') {
      delete next[key];
    }
  }

  return next;
}
