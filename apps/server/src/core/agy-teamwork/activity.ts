import fs from 'node:fs/promises';
import path from 'node:path';
import type { TeamworkAgentNode, TeamworkAgentState, TeamworkSessionKeepAlive } from '@l2y/shared';
import {
  AGY_UUID_RE, asNonEmptyString, isInsideDir, parseTimestampMs, readRange,
  safeDirStamp, safeReadJsonFile, safeRealDir, safeRealFileInside, type BrainFile,
} from './io.js';
import { getTopology, readNodeLastActivity } from './topology.js';

type Topology = NonNullable<Awaited<ReturnType<typeof getTopology>>>;

export const SERVER_RESTART_NOTICE_RE = /stopped due to server restart/i;
const STALE_NO_PROCESS_MS = 2 * 60_000;
const RESTART_NOTICE_SKEW_MS = 500;
const MAX_RESTART_NOTICE_BYTES = 8 * 1024;
const TAIL_READ_BYTES = 16 * 1024;
const TAIL_READ_RETRY_BYTES = 128 * 1024;

async function readTailRecord(file: BrainFile, maxBytes: number): Promise<Record<string, unknown> | null> {
  try {
    const length = Math.min(file.size, maxBytes);
    const text = (await readRange(file, length, file.size - length)).toString('utf8').trimEnd();
    const record: unknown = JSON.parse(text.slice(text.lastIndexOf('\n') + 1));
    if (record && typeof record === 'object' && !Array.isArray(record)) return record as Record<string, unknown>;
  } catch {
    // A partial last line may need a larger read while AGY is writing.
  }
  return null;
}

async function readTranscriptTailActivity(
  { realBrainRoot, tailStateCache }: Topology,
  convId: string,
): Promise<'running' | 'idle' | 'missing'> {
  const transcriptPath = path.join(realBrainRoot, convId, '.system_generated', 'logs', 'transcript.jsonl');
  const realFile = await safeRealFileInside(realBrainRoot, transcriptPath);
  if (!realFile?.size) return 'missing';
  const stamp = `${realFile.mtimeMs}:${realFile.size}`;
  const cached = tailStateCache.get(realFile.path);
  if (cached && cached.stamp === stamp) return cached.state;
  let parsed = await readTailRecord(realFile, TAIL_READ_BYTES);
  if (!parsed && realFile.size > TAIL_READ_BYTES) {
    parsed = await readTailRecord(realFile, TAIL_READ_RETRY_BYTES);
  }

  let state: 'running' | 'idle' = 'running';
  if (parsed) {
    const type = asNonEmptyString(parsed.type);
    const status = asNonEmptyString(parsed.status)?.toUpperCase();
    const hasToolCalls = Array.isArray(parsed.tool_calls) && parsed.tool_calls.length > 0;
    if (type === 'PLANNER_RESPONSE' && status === 'DONE' && !hasToolCalls) {
      state = 'idle';
    }
  }
  tailStateCache.set(realFile.path, { stamp, state });
  return state;
}

async function hasUndeliveredMessages(realBrainRoot: string, convId: string): Promise<boolean> {
  const undelDir = path.join(realBrainRoot, convId, '.system_generated', 'messages', 'undelivered');
  const realDir = await safeRealDir(undelDir);
  if (!realDir || !isInsideDir(realBrainRoot, realDir)) return false;
  try {
    return (await fs.readdir(realDir)).some((name) => name.endsWith('.json'));
  } catch {
    return false;
  }
}

async function findLatestServerRestartNoticeMs({ realBrainRoot, restartNoticeCache }: Topology, convId: string): Promise<number> {
  const msgDir = path.join(realBrainRoot, convId, '.system_generated', 'messages');
  const realDir = await safeRealDir(msgDir);
  if (!realDir || !isInsideDir(realBrainRoot, realDir)) return 0;

  const stamp = await safeDirStamp(realDir);
  const cached = restartNoticeCache.get(realDir);
  if (cached && cached.stamp === stamp) return cached.latestMs;

  let latestMs = 0;
  let entries: string[];
  try {
    entries = (await fs.readdir(realDir)).filter((name) => name.endsWith('.json') && name !== 'read.json');
  } catch {
    return 0;
  }

  for (const fileName of entries) {
    const full = path.join(realDir, fileName);
    const realFile = await safeRealFileInside(realDir, full);
    if (!realFile) continue;
    const data = await safeReadJsonFile(realFile, MAX_RESTART_NOTICE_BYTES);
    if (!data) continue;
    const sender = asNonEmptyString(data.sender);
    if (sender && sender !== 'system') continue;
    const content = typeof data.content === 'string' ? data.content : '';
    if (!SERVER_RESTART_NOTICE_RE.test(content)) continue;
    const { timestampMs } = parseTimestampMs(data.timestamp, realFile.mtimeMs);
    if (timestampMs > latestMs) {
      latestMs = timestampMs;
    }
  }
  restartNoticeCache.set(realDir, { stamp, latestMs });
  return latestMs;
}

export async function resolveLiveNodeState(
  topo: Topology,
  node: TeamworkAgentNode,
  subagentMtimeMs: number | undefined,
  latestRestartMs: number,
  keepAliveState: TeamworkSessionKeepAlive['state'] | undefined,
): Promise<TeamworkAgentState> {
  if (node.depth === 0) {
    if (keepAliveState === undefined) return 'alive';
    if (keepAliveState === 'active_turn') return 'alive';
    if (keepAliveState === 'background_teamwork' || keepAliveState === 'idle_warm') return 'idle';
    return 'stopped';
  }

  if (node.state === 'killed' || node.state === 'unknown') {
    return node.state;
  }

  const freshLastActivity = await readNodeLastActivity(topo.realBrainRoot, node.conversationId);
  if (freshLastActivity !== undefined && freshLastActivity > (node.lastActivityAt ?? 0)) {
    node.lastActivityAt = freshLastActivity;
  }

  const activityMs = Math.max(node.lastActivityAt ?? 0, subagentMtimeMs ?? 0);
  if (latestRestartMs > 0 && latestRestartMs > activityMs + RESTART_NOTICE_SKEW_MS) {
    return 'stopped';
  }

  const undelivered = await hasUndeliveredMessages(topo.realBrainRoot, node.conversationId);
  const tail = await readTranscriptTailActivity(topo, node.conversationId);
  if (!undelivered && tail === 'idle') {
    return keepAliveState === 'none' ? 'stopped' : 'idle';
  }
  if (keepAliveState === 'none' && activityMs > 0 && Date.now() - activityMs > STALE_NO_PROCESS_MS) {
    return 'stopped';
  }
  return 'alive';
}


export async function hasAliveSubagents(
  agyHomeDir: string,
  rootSessionId: string | undefined,
): Promise<{ alive: boolean; count: number }> {
  if (!rootSessionId || !AGY_UUID_RE.test(rootSessionId)) {
    return { alive: false, count: 0 };
  }
  const topo = await getTopology(agyHomeDir, rootSessionId);
  if (!topo) return { alive: false, count: 0 };

  const rootRestartMs = await findLatestServerRestartNoticeMs(topo, rootSessionId);
  const parentRestartCache = new Map<string, number>();
  let count = 0;
  for (const agent of topo.agents) {
    if (agent.depth === 0) continue;
    let parentRestartMs = rootRestartMs;
    if (agent.parentId && agent.parentId.toLowerCase() !== rootSessionId.toLowerCase()) {
      const pKey = agent.parentId.toLowerCase();
      if (!parentRestartCache.has(pKey)) {
        parentRestartCache.set(pKey, await findLatestServerRestartNoticeMs(topo, agent.parentId));
      }
      parentRestartMs = Math.max(rootRestartMs, parentRestartCache.get(pKey) ?? 0);
    }
    const resolved = await resolveLiveNodeState(
      topo,
      { ...agent },
      topo.subagentMtimeById.get(agent.conversationId.toLowerCase()),
      parentRestartMs,
      undefined,
    );
    if (resolved === 'alive') {
      count += 1;
    }
  }
  return { alive: count > 0, count };
}
