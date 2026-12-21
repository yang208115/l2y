import path from 'node:path';
import type {
  ContextBreakdownItem,
  ContextCacheBreakdown,
  ContextCategoryKey,
  ProviderKind,
} from '@l2y/shared';
import type { AgyAcpAdapter } from '../../adapters/agy-acp.js';
import type { Repositories } from '../../db/repos.js';
import type { McpManager } from '../../mcp/manager.js';
import type { SiwcAuthManager } from '../../siwc/index.js';
import type { ProfileMemoryService } from '../profile-memory.js';

export const MAX_JSONL_BYTES = 24 * 1024 * 1024;
export const MAX_LOCAL_MD_BYTES = 512 * 1024;
export const ENV_SCAN_TTL_MS = 30_000;
export const CODEX_SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
export const AGY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CJK_CHAR_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
export const CODEX_SUBSCRIPTION_TOOLS = new Set(['web_search', 'web_fetch', 'generate_image']);
export const AGY_AUTO_COMPACT_CONTEXT_WINDOW = 500_000;

export const CATEGORY_ORDER: readonly ContextCategoryKey[] = [
  'messages',
  'system_prompt',
  'system_tools',
  'skills',
  'subagents',
  'plugins',
  'memories',
  'rules',
  'mcp_tools',
  'other',
];

export const CONTEXT_CATEGORY_LABELS: Record<ContextCategoryKey, string> = {
  messages: 'Messages',
  system_prompt: 'System prompt',
  system_tools: 'System tools',
  skills: 'Skills',
  subagents: 'Subagents',
  plugins: 'Plugins',
  memories: 'Memories',
  rules: 'Rules',
  mcp_tools: 'MCP Tools',
  other: 'Other',
};

export interface PersonalRuntimeContextSnapshot {
  taskId: string;
  model?: string;
  provider?: ProviderKind;
  usedTokens: number;
  contextWindow?: number;
  categories: ContextBreakdownItem[];
  cache?: ContextCacheBreakdown;
  messageCount: number;
  updatedAt: number;
}

export interface ContextAnalysisServiceOptions {
  repos: Repositories;
  mcpManager?: McpManager;
  dataDir?: string;
  profileMemory?: ProfileMemoryService;
  siwc?: SiwcAuthManager;
  agyAdapter?: Pick<AgyAcpAdapter, 'getCachedCapabilities'>;
  userHomeDir?: string;
  codexSessionsDir?: string;
  agyHomeDir?: string;
}

export interface AgyEnvironmentEstimate {
  skillsTokens: number;
  skillsCount: number;
  rulesTokens: number;
  rulesCount: number;
  mcpTokens: number;
  mcpToolCount: number;
  pluginsTokens: number;
  pluginsCount: number;
}

export function isInsideDir(baseRealPath: string, candidateRealPath: string): boolean {
  const rel = path.relative(baseRealPath, candidateRealPath);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function stringifyTextField(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}
