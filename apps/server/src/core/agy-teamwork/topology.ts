import fs from 'node:fs/promises';
import path from 'node:path';
import type { SubagentOrigin, TeamworkAgentNode, TeamworkAgentState } from '@l2y/shared';
import {
  AGY_UUID_RE, asNonEmptyString, isInsideDir, resolveBrainRoot,
  safeDirStamp, safeReadJsonFile, safeRealDir, safeRealFileInside,
} from './io.js';

const MAX_DEPTH = 6;
const MAX_NODES = 64;
const TOPOLOGY_CACHE_TTL_MS = 1000;
const MAX_TOPOLOGY_CACHE_ENTRIES = 64;

interface CachedTopology {
  realBrainRoot: string;
  stamp: string;
  cachedAt: number;
  agents: TeamworkAgentNode[];
  byId: Map<string, TeamworkAgentNode>;
  subagentMtimeById: Map<string, number>;
  tailStateCache: Map<string, { stamp: string; state: 'running' | 'idle' }>;
  restartNoticeCache: Map<string, { stamp: string; latestMs: number }>;
}

// Activity caches belong to their root, so eviction also detaches any late writes.
interface CacheEntry {
  topology?: CachedTopology;
  pending?: Promise<CachedTopology | null>;
  pendingSeq?: number;
}

const topologyCache = new Map<string, CacheEntry>();
let topologyBuildSeq = 0;

export function clearTeamworkTopologyCache(rootSessionId?: string): void {
  if (!rootSessionId) {
    topologyCache.clear();
    return;
  }
  const suffix = '::' + rootSessionId.toLowerCase();
  for (const key of topologyCache.keys()) {
    if (key.endsWith(suffix)) topologyCache.delete(key);
  }
}

function mapSubagentState(raw: unknown): TeamworkAgentState {
  if (raw === 'SUBAGENT_STATE_ALIVE') return 'alive';
  if (raw === 'SUBAGENT_STATE_KILLED') return 'killed';
  return 'unknown';
}

export async function readNodeLastActivity(realBrainRoot: string, convId: string): Promise<number | undefined> {
  const transcriptPath = path.join(realBrainRoot, convId, '.system_generated', 'logs', 'transcript.jsonl');
  const realFile = await safeRealFileInside(realBrainRoot, transcriptPath);
  return realFile ? Math.round(realFile.mtimeMs) : undefined;
}

export async function getTopology(agyHomeDir: string, rootSessionId: string, forceFresh = false): Promise<CachedTopology | null> {
  if (!AGY_UUID_RE.test(rootSessionId)) return null;
  const key = path.resolve(agyHomeDir) + '::' + rootSessionId.toLowerCase();
  const minSeq = forceFresh ? ++topologyBuildSeq : 0;

  while (true) {
    let entry = topologyCache.get(key);
    if (!entry) {
      if (topologyCache.size >= MAX_TOPOLOGY_CACHE_ENTRIES) {
        const oldest = topologyCache.keys().next().value;
        if (oldest !== undefined) topologyCache.delete(oldest);
      }
      entry = {};
      topologyCache.set(key, entry);
    }
    if (entry.pending) {
      const pendingSeq = entry.pendingSeq ?? 0;
      const pending = await entry.pending;
      if (!forceFresh || pendingSeq >= minSeq) return pending;
      continue;
    }
    const buildSeq = ++topologyBuildSeq;
    const build = buildTopology(agyHomeDir, rootSessionId, forceFresh ? undefined : entry.topology);
    entry.pending = build;
    entry.pendingSeq = buildSeq;
    try {
      const result = await build;
      entry.topology = result ?? undefined;
      return result;
    } finally {
      if (entry.pending === build) {
        entry.pending = undefined;
        entry.pendingSeq = undefined;
      }
      if (!entry.topology && !entry.pending && topologyCache.get(key) === entry) {
        topologyCache.delete(key);
      }
    }
  }
}

async function buildTopology(
  agyHomeDir: string,
  rootSessionId: string,
  cached?: CachedTopology,
): Promise<CachedTopology | null> {
  const realBrainRoot = await safeRealDir(resolveBrainRoot(agyHomeDir));
  if (!realBrainRoot) return null;
  let rootDir = await safeRealDir(path.join(realBrainRoot, rootSessionId));
  if (!rootDir && rootSessionId !== rootSessionId.toLowerCase()) {
    rootSessionId = rootSessionId.toLowerCase();
    rootDir = await safeRealDir(path.join(realBrainRoot, rootSessionId));
  }
  if (!rootDir || !isInsideDir(realBrainRoot, rootDir)) return null;
  const rootSubStamp = await safeDirStamp(path.join(rootDir, '.system_generated', 'subagents'));
  if (cached && cached.realBrainRoot === realBrainRoot && cached.stamp === rootSubStamp
    && Date.now() - cached.cachedAt < TOPOLOGY_CACHE_TTL_MS) {
    return cached;
  }

  const agents: TeamworkAgentNode[] = [];
  const byId = new Map<string, TeamworkAgentNode>();
  const subagentMtimeById = new Map<string, number>();
  const visited = new Set<string>();
  const queue: Array<{ conversationId: string; parentId: string | null; depth: number }> = [
    { conversationId: rootSessionId, parentId: null, depth: 0 },
  ];

  while (queue.length > 0 && agents.length < MAX_NODES) {
    const current = queue.shift()!;
    const lowerId = current.conversationId.toLowerCase();
    if (visited.has(lowerId)) continue;
    visited.add(lowerId);

    const nodeDir = await safeRealDir(path.join(realBrainRoot, current.conversationId));
    if (!nodeDir || !isInsideDir(realBrainRoot, nodeDir)) continue;

    if (current.depth === 0) {
      const rootNode: TeamworkAgentNode = {
        conversationId: current.conversationId,
        parentId: null,
        depth: 0,
        role: 'Root (@agy)',
        state: 'alive',
        lastActivityAt: await readNodeLastActivity(realBrainRoot, current.conversationId),
        messageCount: 0,
        unreadCount: 0,
      };
      agents.push(rootNode);
      byId.set(lowerId, rootNode);
    }

    if (current.depth >= MAX_DEPTH) continue;

    const subagentsDir = path.join(nodeDir, '.system_generated', 'subagents');
    const realSubDir = await safeRealDir(subagentsDir);
    if (!realSubDir || !isInsideDir(nodeDir, realSubDir)) continue;

    let entries: string[];
    try {
      entries = (await fs.readdir(realSubDir)).filter((name) => name.endsWith('.json')).sort();
    } catch {
      continue;
    }

    for (const fileName of entries) {
      if (agents.length >= MAX_NODES) break;
      const realFile = await safeRealFileInside(realSubDir, path.join(realSubDir, fileName));
      if (!realFile) continue;
      const data = await safeReadJsonFile(realFile, 256 * 1024);
      if (!data) continue;
      const childId = asNonEmptyString(data.conversationId);
      if (!childId || !AGY_UUID_RE.test(childId)) continue;
      const childLower = childId.toLowerCase();
      if (visited.has(childLower) || byId.has(childLower)) continue;
      subagentMtimeById.set(childLower, Math.round(realFile.mtimeMs));

      const descriptor =
        data.subagentDescriptor && typeof data.subagentDescriptor === 'object' && !Array.isArray(data.subagentDescriptor)
          ? (data.subagentDescriptor as Record<string, unknown>)
          : {};
      const typeName = asNonEmptyString(descriptor.typeName);
      const role = asNonEmptyString(descriptor.role) || typeName || `Subagent (${childId.slice(0, 8)})`;
      const spawnStepIndex =
        typeof data.spawnStepIndex === 'number' && Number.isFinite(data.spawnStepIndex) && data.spawnStepIndex >= 0
          ? Math.floor(data.spawnStepIndex)
          : undefined;
      const workspaceUris = Array.isArray(data.workspaceUris)
        ? data.workspaceUris.filter((u): u is string => typeof u === 'string' && u.length > 0)
        : undefined;

      const node: TeamworkAgentNode = {
        conversationId: childId,
        parentId: current.conversationId,
        depth: current.depth + 1,
        role,
        ...(typeName ? { typeName } : {}),
        state: mapSubagentState(data.state),
        ...(spawnStepIndex !== undefined ? { spawnStepIndex } : {}),
        lastActivityAt: await readNodeLastActivity(realBrainRoot, childId),
        messageCount: 0,
        unreadCount: 0,
        ...(workspaceUris?.length ? { workspaceUris } : {}),
      };
      agents.push(node);
      byId.set(childLower, node);
      queue.push({ conversationId: childId, parentId: current.conversationId, depth: current.depth + 1 });
    }
  }

  return {
    realBrainRoot,
    stamp: rootSubStamp,
    cachedAt: Date.now(),
    agents,
    byId,
    subagentMtimeById,
    tailStateCache: new Map(),
    restartNoticeCache: new Map(),
  };
}

export async function readTeamworkTopology(
  agyHomeDir: string,
  rootSessionId: string,
): Promise<TeamworkAgentNode[]> {
  return (await getTopology(agyHomeDir, rootSessionId))?.agents.map((a) => ({ ...a })) ?? [];
}

export async function resolveSubagentOrigin(
  agyHomeDir: string,
  rootSessionId: string | undefined,
  subagentConversationId: string,
): Promise<SubagentOrigin> {
  if (!rootSessionId || !AGY_UUID_RE.test(rootSessionId)) {
    return { conversationId: subagentConversationId };
  }
  const lowerSub = subagentConversationId.toLowerCase();
  let topo = await getTopology(agyHomeDir, rootSessionId, false);
  let node = topo?.byId.get(lowerSub);
  if (!node) {
    topo = await getTopology(agyHomeDir, rootSessionId, true);
    node = topo?.byId.get(lowerSub);
  }
  if (!node) {
    return { conversationId: subagentConversationId };
  }
  return {
    conversationId: node.conversationId,
    ...(node.role ? { role: node.role } : {}),
    ...(node.typeName ? { typeName: node.typeName } : {}),
  };
}
