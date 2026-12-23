import { parseSettingsUrlTab, type SettingsUrlTab } from './settings.js';

export interface RootSearch {
  settings?: SettingsUrlTab;
}

export interface PluginsSearch {
  room?: string;
}

export function parsePluginRoomParam(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed || undefined;
  }
  // TanStack Router's default JSON search parser turns numeric-looking IDs into numbers.
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(raw);
  }
  return undefined;
}

export function validateRootSearch(search: Record<string, unknown>): RootSearch {
  // Always include the key so TanStack Router's search merge overrides raw invalid params
  // (e.g. `/?settings=constructor` or `/?settings=__proto__`) with `undefined`.
  return { settings: parseSettingsUrlTab(search.settings) };
}

export function validatePluginsSearch(search: Record<string, unknown>): PluginsSearch {
  return { room: parsePluginRoomParam(search.room) };
}
