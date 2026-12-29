import {
  AgentKindSchema,
  UiColorSchemeSchema,
  UiPetsSettingsSchema,
  type AgentKind,
  type UiPreferences,
  type UpdateUiPreferencesInput,
} from '@l2y/shared';
import { z } from 'zod';
import type { SettingsRepo } from '../db/repos.js';

export const SETTING_KEY_UI_COLOR_SCHEME = 'uiPref.colorScheme';
export const SETTING_KEY_UI_SOUND_ENABLED = 'uiPref.soundEnabled';
export const SETTING_KEY_UI_PETS = 'uiPref.pets';
export const SETTING_KEY_UI_COLLAPSED_WORKSPACES = 'uiPref.collapsedWorkspaces';
export const SETTING_KEY_UI_AGENT_BY_SESSION = 'uiPref.agentBySession';
export const SETTING_KEY_UI_STASHED_DRAFTS = 'uiPref.stashedDrafts';

const MAX_COLLAPSED_WORKSPACES = 500;
const MAX_AGENT_BY_SESSION = 1000;
const MAX_STASHED_DRAFTS = 500;

const BooleanRecordSchema = z.record(z.string(), z.boolean());
const AgentRecordSchema = z.record(z.string(), AgentKindSchema);
const StringRecordSchema = z.record(z.string(), z.string());

function parseJsonWithSchema<T>(raw: string | undefined, schema: z.ZodType<T>): T | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    const result = schema.safeParse(parsed);
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

function capRecordEntries<T>(record: Record<string, T>, maxEntries: number): Record<string, T> {
  const entries = Object.entries(record);
  if (entries.length <= maxEntries) return record;
  return Object.fromEntries(entries.slice(entries.length - maxEntries));
}

function mergeRecordPatch<T>(
  existing: Record<string, T>,
  patch: Record<string, T | null>,
  maxEntries: number,
  dropEmptyString = false,
): Record<string, T> {
  const next: Record<string, T> = { ...existing };
  for (const [key, value] of Object.entries(patch)) {
    if (!key) continue;
    if (value === null || (dropEmptyString && value === '')) {
      delete next[key];
    } else {
      delete next[key];
      next[key] = value;
    }
  }
  return capRecordEntries(next, maxEntries);
}

export function getUiPreferences(settings: SettingsRepo): UiPreferences {
  const result: UiPreferences = {};

  const colorRaw = settings.get(SETTING_KEY_UI_COLOR_SCHEME);
  if (colorRaw !== undefined) {
    const parsedColor = UiColorSchemeSchema.safeParse(colorRaw);
    if (parsedColor.success) result.colorScheme = parsedColor.data;
  }

  const soundRaw = settings.get(SETTING_KEY_UI_SOUND_ENABLED);
  if (soundRaw === 'true') result.soundEnabled = true;
  else if (soundRaw === 'false') result.soundEnabled = false;

  const pets = parseJsonWithSchema(settings.get(SETTING_KEY_UI_PETS), UiPetsSettingsSchema);
  if (pets !== undefined) result.pets = pets;

  const collapsed = parseJsonWithSchema(
    settings.get(SETTING_KEY_UI_COLLAPSED_WORKSPACES),
    BooleanRecordSchema,
  );
  if (collapsed !== undefined) result.collapsedWorkspaces = collapsed;

  const agents = parseJsonWithSchema(
    settings.get(SETTING_KEY_UI_AGENT_BY_SESSION),
    AgentRecordSchema,
  );
  if (agents !== undefined) result.agentBySession = agents;

  const drafts = parseJsonWithSchema(
    settings.get(SETTING_KEY_UI_STASHED_DRAFTS),
    StringRecordSchema,
  );
  if (drafts !== undefined) result.stashedDrafts = drafts;

  return result;
}

export function updateUiPreferences(
  settings: SettingsRepo,
  input: UpdateUiPreferencesInput,
): UiPreferences {
  const entries: Record<string, string | undefined> = {};

  if (input.colorScheme !== undefined) {
    entries[SETTING_KEY_UI_COLOR_SCHEME] = input.colorScheme;
  }
  if (input.soundEnabled !== undefined) {
    entries[SETTING_KEY_UI_SOUND_ENABLED] = input.soundEnabled ? 'true' : 'false';
  }
  if (input.pets !== undefined) {
    entries[SETTING_KEY_UI_PETS] = JSON.stringify(input.pets);
  }
  if (input.collapsedWorkspaces !== undefined) {
    const existing =
      parseJsonWithSchema(
        settings.get(SETTING_KEY_UI_COLLAPSED_WORKSPACES),
        BooleanRecordSchema,
      ) ?? {};
    const merged = mergeRecordPatch(
      existing,
      input.collapsedWorkspaces,
      MAX_COLLAPSED_WORKSPACES,
    );
    entries[SETTING_KEY_UI_COLLAPSED_WORKSPACES] = JSON.stringify(merged);
  }
  if (input.agentBySession !== undefined) {
    const existing =
      parseJsonWithSchema(
        settings.get(SETTING_KEY_UI_AGENT_BY_SESSION),
        AgentRecordSchema,
      ) ?? {};
    const merged = mergeRecordPatch<AgentKind>(
      existing,
      input.agentBySession,
      MAX_AGENT_BY_SESSION,
    );
    entries[SETTING_KEY_UI_AGENT_BY_SESSION] = JSON.stringify(merged);
  }
  if (input.stashedDrafts !== undefined) {
    const existing =
      parseJsonWithSchema(settings.get(SETTING_KEY_UI_STASHED_DRAFTS), StringRecordSchema) ?? {};
    const merged = mergeRecordPatch(
      existing,
      input.stashedDrafts,
      MAX_STASHED_DRAFTS,
      true,
    );
    entries[SETTING_KEY_UI_STASHED_DRAFTS] = JSON.stringify(merged);
  }

  settings.setMany(entries);
  return getUiPreferences(settings);
}
