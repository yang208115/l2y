import type { SettingsTab } from '../components/settings/types.js';

export const SETTINGS_URL_TABS = [
  'general',
  'models',
  'utility',
  'personas',
  'collaborators',
  'skills',
  'plugins',
  'mcp',
  'memory',
] as const;

export type SettingsUrlTab = (typeof SETTINGS_URL_TABS)[number];

export const SETTINGS_TAB_TO_URL: Record<SettingsTab, SettingsUrlTab> = {
  General: 'general',
  'API & Models': 'models',
  'Utility AI': 'utility',
  Personas: 'personas',
  Collaborators: 'collaborators',
  Skills: 'skills',
  Plugins: 'plugins',
  MCP: 'mcp',
  Memory: 'memory',
};

export const SETTINGS_URL_TO_TAB: Record<SettingsUrlTab, SettingsTab> = {
  general: 'General',
  models: 'API & Models',
  utility: 'Utility AI',
  personas: 'Personas',
  collaborators: 'Collaborators',
  skills: 'Skills',
  plugins: 'Plugins',
  mcp: 'MCP',
  memory: 'Memory',
};

const SETTINGS_URL_TAB_SET = new Set<string>(SETTINGS_URL_TABS);

export function settingsTabToUrl(tab: SettingsTab): SettingsUrlTab {
  return SETTINGS_TAB_TO_URL[tab];
}

export function urlToSettingsTab(slug: SettingsUrlTab): SettingsTab {
  return SETTINGS_URL_TO_TAB[slug];
}

export function resolveSettingsTabFromUrl(raw: unknown): SettingsTab | undefined {
  const slug = parseSettingsUrlTab(raw);
  return slug ? SETTINGS_URL_TO_TAB[slug] : undefined;
}

export function parseSettingsUrlTab(raw: unknown): SettingsUrlTab | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!SETTINGS_URL_TAB_SET.has(normalized)) return undefined;
  return normalized as SettingsUrlTab;
}
