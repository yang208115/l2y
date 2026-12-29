import type { AgentKind } from '@l2y/shared';
import { queueUiPreferencesPatch, STASH_DRAFT_PREFIX } from './ui-preferences-sync.js';

export const BASE_TITLE = 'l2y — 个人智能体工作室';
export const COLLAPSED_WS_KEY = 'l2y.collapsedWorkspaces';
export const AGENT_BY_SESSION_KEY = 'l2y.agentBySession';
export const WORKBENCH_OPEN_KEY = 'l2y.workbench.open';
export { STASH_DRAFT_PREFIX };

export function readInitialWorkbenchOpen(): boolean {
  try {
    const stored = localStorage.getItem(WORKBENCH_OPEN_KEY);
    if (stored === '1') return true;
    if (stored === '0') return false;
  } catch {
    // Ignore storage access errors
  }
  return typeof window !== 'undefined' && window.matchMedia('(min-width: 1100px)').matches;
}

export function persistWorkbenchOpen(open: boolean): void {
  try {
    localStorage.setItem(WORKBENCH_OPEN_KEY, open ? '1' : '0');
  } catch {
    // Ignore storage quota errors
  }
}

export function isAgentKind(value: unknown): value is AgentKind {
  return value === 'personal' || value === 'codex' || value === 'agy';
}

export function readAgentBySession(): Record<string, AgentKind> {
  try {
    const raw = localStorage.getItem(AGENT_BY_SESSION_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, AgentKind> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (isAgentKind(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function persistAgentBySession(next: Record<string, AgentKind>): void {
  try {
    localStorage.setItem(AGENT_BY_SESSION_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
}

export function readCollapsedWorkspaces(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(COLLAPSED_WS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'boolean') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function persistCollapsedWorkspaces(next: Record<string, boolean>): void {
  try {
    localStorage.setItem(COLLAPSED_WS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
}

let stashedDraftsCache: Map<string, string> | null = null;

function ensureStashedDraftsCache(): Map<string, string> {
  if (stashedDraftsCache !== null) return stashedDraftsCache;
  const map = new Map<string, string>();
  const raw = readRawStashedDrafts();
  for (const [k, v] of Object.entries(raw)) {
    map.set(k, v);
  }
  stashedDraftsCache = map;
  return map;
}

export function readRawStashedDrafts(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(STASH_DRAFT_PREFIX)) continue;
      const stashId = key.slice(STASH_DRAFT_PREFIX.length);
      if (!stashId) continue;
      const value = localStorage.getItem(key);
      if (value) out[stashId] = value;
    }
  } catch {
    // Ignore storage access errors
  }
  return out;
}

export function getStashedDraft(stashId: string): string {
  if (!stashId) return '';
  return ensureStashedDraftsCache().get(stashId) ?? '';
}

export function setStashedDraft(stashId: string, content: string): void {
  if (!stashId) return;
  const cache = ensureStashedDraftsCache();
  cache.set(stashId, content);
  try {
    localStorage.setItem(`${STASH_DRAFT_PREFIX}${stashId}`, content);
  } catch {
    // Ignore storage quota errors
  }
  queueUiPreferencesPatch({ stashedDrafts: { [stashId]: content } });
}

export function clearStashedDraft(stashId: string): void {
  if (!stashId) return;
  const cache = ensureStashedDraftsCache();
  cache.delete(stashId);
  try {
    localStorage.removeItem(`${STASH_DRAFT_PREFIX}${stashId}`);
  } catch {
    // Ignore storage access errors
  }
  queueUiPreferencesPatch({ stashedDrafts: { [stashId]: null } });
}

export function hydrateStashedDrafts(
  serverMap: Record<string, string>,
  dirtyKeys: ReadonlySet<string>,
): void {
  const current = ensureStashedDraftsCache();
  const next = new Map<string, string>();
  for (const [k, v] of Object.entries(serverMap)) {
    if (!dirtyKeys.has(k) && v) {
      next.set(k, v);
    }
  }
  for (const dirtyKey of dirtyKeys) {
    const val = current.get(dirtyKey);
    if (val) next.set(dirtyKey, val);
  }
  stashedDraftsCache = next;

  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(STASH_DRAFT_PREFIX)) continue;
      const stashId = key.slice(STASH_DRAFT_PREFIX.length);
      if (!dirtyKeys.has(stashId) && !next.has(stashId)) {
        keysToRemove.push(key);
      }
    }
    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }
    for (const [stashId, val] of next.entries()) {
      localStorage.setItem(`${STASH_DRAFT_PREFIX}${stashId}`, val);
    }
  } catch {
    // Ignore storage access errors
  }
}
