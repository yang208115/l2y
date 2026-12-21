import type { AgentKind } from '@l2y/shared';

export const BASE_TITLE = 'l2y — 个人智能体工作室';
export const COLLAPSED_WS_KEY = 'l2y.collapsedWorkspaces';
export const AGENT_BY_SESSION_KEY = 'l2y.agentBySession';
export const WORKBENCH_OPEN_KEY = 'l2y.workbench.open';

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
