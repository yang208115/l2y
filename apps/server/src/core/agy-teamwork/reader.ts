import fs from 'node:fs';
import path from 'node:path';
import type {
  SubagentOrigin,
  TeamworkAgentNode,
  TeamworkAgentState,
  TeamworkFilePreview,
  TeamworkMessage,
  TeamworkMessageKind,
  TeamworkParticipantRef,
  TeamworkSessionKeepAlive,
  TeamworkSnapshot,
  TeamworkTranscriptStep,
  TeamworkTranscriptToolCall,
  TeamworkWorkspaceFile,
} from '@l2y/shared';

export const AGY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BG_TASK_SENDER_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(task-\d+)$/i;

const MAX_DEPTH = 6;
const MAX_NODES = 64;
const MAX_MESSAGES = 250;
const MAX_MESSAGE_PREVIEW_CHARS = 2000;
const MAX_WORKSPACE_FILES = 100;
const MAX_TRANSCRIPT_BYTES = 24 * 1024 * 1024;
const MAX_TRANSCRIPT_FIELD_CHARS = 4000;
const MAX_WORKSPACE_FILE_BYTES = 512 * 1024;
const MAX_MESSAGE_FILE_BYTES = 4 * 1024 * 1024;
const TOPOLOGY_CACHE_TTL_MS = 1000;

interface CachedTopology {
  stamp: string;
  cachedAt: number;
  agents: TeamworkAgentNode[];
  byId: Map<string, TeamworkAgentNode>;
}

const topologyCache = new Map<string, CachedTopology>();

export function clearTeamworkTopologyCache(rootSessionId?: string): void {
  if (!rootSessionId) {
    topologyCache.clear();
    return;
  }
  const suffix = `::${rootSessionId.toLowerCase()}`;
  for (const key of topologyCache.keys()) {
    if (key.endsWith(suffix)) {
      topologyCache.delete(key);
    }
  }
}

export function resolveBrainRoot(agyHomeDir: string): string {
  return path.join(agyHomeDir, 'antigravity-cli', 'brain');
}

function isInsideDir(parentDir: string, targetPath: string): boolean {
  const rel = path.relative(parentDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function safeRealDir(dirPath: string): string | null {
  try {
    const resolved = fs.realpathSync(dirPath);
    const stat = fs.statSync(resolved);
    return stat.isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function safeRealFileInside(parentRealDir: string, candidatePath: string): string | null {
  try {
    const real = fs.realpathSync(candidatePath);
    if (!isInsideDir(parentRealDir, real)) return null;
    const stat = fs.statSync(real);
    return stat.isFile() ? real : null;
  } catch {
    return null;
  }
}

function safeDirStamp(dirPath: string): string {
  try {
    const stat = fs.statSync(dirPath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return '';
  }
}

function safeReadJsonFile(filePath: string, maxBytes = MAX_MESSAGE_FILE_BYTES): Record<string, unknown> | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function mapSubagentState(raw: unknown): TeamworkAgentState {
  if (raw === 'SUBAGENT_STATE_ALIVE') return 'alive';
  if (raw === 'SUBAGENT_STATE_KILLED') return 'killed';
  return 'unknown';
}

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function parseTimestampMs(raw: unknown, fallbackMs: number): { timestamp: string; timestampMs: number } {
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return { timestamp: raw, timestampMs: Math.round(parsed) };
    }
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = Math.round(raw);
    return { timestamp: new Date(ms).toISOString(), timestampMs: ms };
  }
  const ms = Math.max(0, Math.round(fallbackMs));
  return { timestamp: new Date(ms).toISOString(), timestampMs: ms };
}

function readNodeLastActivity(realBrainRoot: string, convId: string): number | undefined {
  const transcriptPath = path.join(realBrainRoot, convId, '.system_generated', 'logs', 'transcript.jsonl');
  const realFile = safeRealFileInside(realBrainRoot, transcriptPath);
  if (!realFile) return undefined;
  try {
    return Math.round(fs.statSync(realFile).mtimeMs);
  } catch {
    return undefined;
  }
}

function buildTopologyInternal(
  agyHomeDir: string,
  rootSessionId: string,
  forceFresh = false,
): CachedTopology | null {
  if (!rootSessionId || !AGY_UUID_RE.test(rootSessionId)) return null;
  const normalizedRoot = rootSessionId.toLowerCase();
  const realBrainRoot = safeRealDir(resolveBrainRoot(agyHomeDir));
  if (!realBrainRoot) return null;

  const rootDir = path.join(realBrainRoot, rootSessionId);
  const realRootDir = safeRealDir(rootDir);
  if (!realRootDir || !isInsideDir(realBrainRoot, realRootDir)) {
    // Try case-insensitive fallback only if normalized differs
    if (rootSessionId !== normalizedRoot) {
      const lowerReal = safeRealDir(path.join(realBrainRoot, normalizedRoot));
      if (!lowerReal || !isInsideDir(realBrainRoot, lowerReal)) return null;
    } else {
      return null;
    }
  }

  const cacheKey = `${realBrainRoot}::${normalizedRoot}`;
  const now = Date.now();
  const rootSubStamp = safeDirStamp(path.join(realBrainRoot, rootSessionId, '.system_generated', 'subagents'));
  const cached = topologyCache.get(cacheKey);
  if (!forceFresh && cached && cached.stamp === rootSubStamp && now - cached.cachedAt < TOPOLOGY_CACHE_TTL_MS) {
    return cached;
  }

  const agents: TeamworkAgentNode[] = [];
  const byId = new Map<string, TeamworkAgentNode>();
  const visited = new Set<string>();
  const queue: Array<{ conversationId: string; parentId: string | null; depth: number }> = [
    { conversationId: rootSessionId, parentId: null, depth: 0 },
  ];

  while (queue.length > 0 && agents.length < MAX_NODES) {
    const current = queue.shift()!;
    const lowerId = current.conversationId.toLowerCase();
    if (visited.has(lowerId)) continue;
    visited.add(lowerId);

    const nodeDir = safeRealDir(path.join(realBrainRoot, current.conversationId));
    if (!nodeDir || !isInsideDir(realBrainRoot, nodeDir)) continue;

    if (current.depth === 0) {
      const rootNode: TeamworkAgentNode = {
        conversationId: current.conversationId,
        parentId: null,
        depth: 0,
        role: 'Root (@agy)',
        state: 'alive',
        lastActivityAt: readNodeLastActivity(realBrainRoot, current.conversationId),
        messageCount: 0,
        unreadCount: 0,
      };
      agents.push(rootNode);
      byId.set(lowerId, rootNode);
    }

    if (current.depth >= MAX_DEPTH) continue;

    const subagentsDir = path.join(nodeDir, '.system_generated', 'subagents');
    const realSubDir = safeRealDir(subagentsDir);
    if (!realSubDir || !isInsideDir(nodeDir, realSubDir)) continue;

    let entries: string[];
    try {
      entries = fs.readdirSync(realSubDir).filter((name) => name.endsWith('.json')).sort();
    } catch {
      continue;
    }

    for (const fileName of entries) {
      if (agents.length >= MAX_NODES) break;
      const realFile = safeRealFileInside(realSubDir, path.join(realSubDir, fileName));
      if (!realFile) continue;
      const data = safeReadJsonFile(realFile, 256 * 1024);
      if (!data) continue;
      const childId = asNonEmptyString(data.conversationId);
      if (!childId || !AGY_UUID_RE.test(childId)) continue;
      const childLower = childId.toLowerCase();
      if (visited.has(childLower) || byId.has(childLower)) continue;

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
        lastActivityAt: readNodeLastActivity(realBrainRoot, childId),
        messageCount: 0,
        unreadCount: 0,
        ...(workspaceUris?.length ? { workspaceUris } : {}),
      };
      agents.push(node);
      byId.set(childLower, node);
      queue.push({ conversationId: childId, parentId: current.conversationId, depth: current.depth + 1 });
    }
  }

  const result: CachedTopology = {
    stamp: rootSubStamp,
    cachedAt: now,
    agents,
    byId,
  };
  topologyCache.set(cacheKey, result);
  return result;
}

export function readTeamworkTopology(
  agyHomeDir: string,
  rootSessionId: string,
): TeamworkAgentNode[] {
  return buildTopologyInternal(agyHomeDir, rootSessionId)?.agents.map((a) => ({ ...a })) ?? [];
}

export function resolveSubagentOrigin(
  agyHomeDir: string,
  rootSessionId: string | undefined,
  subagentConversationId: string,
): SubagentOrigin {
  if (!rootSessionId || !AGY_UUID_RE.test(rootSessionId)) {
    return { conversationId: subagentConversationId };
  }
  const lowerSub = subagentConversationId.toLowerCase();
  let topo = buildTopologyInternal(agyHomeDir, rootSessionId, false);
  let node = topo?.byId.get(lowerSub);
  if (!node) {
    topo = buildTopologyInternal(agyHomeDir, rootSessionId, true);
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

export function hasAliveSubagents(
  agyHomeDir: string,
  rootSessionId: string | undefined,
): { alive: boolean; count: number } {
  if (!rootSessionId || !AGY_UUID_RE.test(rootSessionId)) {
    return { alive: false, count: 0 };
  }
  const topo = buildTopologyInternal(agyHomeDir, rootSessionId, false);
  if (!topo) return { alive: false, count: 0 };
  const count = topo.agents.filter((a) => a.depth > 0 && a.state === 'alive').length;
  return { alive: count > 0, count };
}

function classifyParticipant(
  rawId: string,
  rootSessionId: string,
  byId: Map<string, TeamworkAgentNode>,
): { kind: TeamworkMessageKind; ref: TeamworkParticipantRef } {
  const lowerRoot = rootSessionId.toLowerCase();
  if (rawId === 'system') {
    return {
      kind: 'system_notice',
      ref: { id: 'system', label: 'System' },
    };
  }
  const bgMatch = BG_TASK_SENDER_RE.exec(rawId);
  if (bgMatch) {
    const ownerId = bgMatch[1];
    const taskTag = bgMatch[2];
    const ownerNode = byId.get(ownerId.toLowerCase());
    const ownerLabel = ownerNode?.role || ownerId.slice(0, 8);
    return {
      kind: 'background_task',
      ref: {
        id: rawId,
        label: `${ownerLabel} · ${taskTag}`,
        ...(ownerNode?.role ? { role: ownerNode.role } : {}),
        ...(ownerNode?.typeName ? { typeName: ownerNode.typeName } : {}),
        ...(ownerId.toLowerCase() === lowerRoot ? { isRoot: true } : {}),
      },
    };
  }
  if (AGY_UUID_RE.test(rawId)) {
    const node = byId.get(rawId.toLowerCase());
    const isRoot = rawId.toLowerCase() === lowerRoot;
    return {
      kind: 'agent_message',
      ref: {
        id: rawId,
        label: node?.role || (isRoot ? 'Root (@agy)' : rawId.slice(0, 8)),
        ...(node?.role ? { role: node.role } : {}),
        ...(node?.typeName ? { typeName: node.typeName } : {}),
        ...(isRoot ? { isRoot: true } : {}),
      },
    };
  }
  return {
    kind: 'system_notice',
    ref: { id: rawId || 'unknown', label: rawId || 'Unknown' },
  };
}

function readReadMap(realMessagesDir: string): Record<string, boolean> {
  const realRead = safeRealFileInside(realMessagesDir, path.join(realMessagesDir, 'read.json'));
  if (!realRead) return {};
  const data = safeReadJsonFile(realRead, 2 * 1024 * 1024);
  if (!data) return {};
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === true) out[k] = true;
  }
  return out;
}

function scanMessageDir(
  dirPath: string,
  delivered: boolean,
  readMap: Record<string, boolean>,
  rootSessionId: string,
  byId: Map<string, TeamworkAgentNode>,
  recipientFallbackId: string,
  seen: Map<string, TeamworkMessage>,
): void {
  const realDir = safeRealDir(dirPath);
  if (!realDir) return;
  let files: string[];
  try {
    files = fs.readdirSync(realDir).filter((name) => name.endsWith('.json') && name !== 'read.json');
  } catch {
    return;
  }
  for (const name of files) {
    const realFile = safeRealFileInside(realDir, path.join(realDir, name));
    if (!realFile) continue;
    const data = safeReadJsonFile(realFile);
    if (!data) continue;
    const id = asNonEmptyString(data.id) || name.replace(/\.json$/i, '');
    if (!id || seen.has(id)) continue;

    const senderRaw = asNonEmptyString(data.sender) ?? 'system';
    if (senderRaw === 'user') continue;

    const recipientRaw = asNonEmptyString(data.recipient) ?? recipientFallbackId;
    const content = typeof data.content === 'string' ? data.content : '';
    const renderDetails =
      data.renderDetails && typeof data.renderDetails === 'object' && !Array.isArray(data.renderDetails)
        ? (data.renderDetails as Record<string, unknown>)
        : {};
    const title = asNonEmptyString(renderDetails.messageTitle);

    let fileMtimeMs = 0;
    try {
      fileMtimeMs = fs.statSync(realFile).mtimeMs;
    } catch {
      fileMtimeMs = Date.now();
    }
    const { timestamp, timestampMs } = parseTimestampMs(data.timestamp, fileMtimeMs);
    const { kind, ref: senderRef } = classifyParticipant(senderRaw, rootSessionId, byId);
    const { ref: recipientRef } = classifyParticipant(recipientRaw, rootSessionId, byId);
    const truncated = content.length > MAX_MESSAGE_PREVIEW_CHARS;
    const preview = truncated ? `${content.slice(0, MAX_MESSAGE_PREVIEW_CHARS)}\n…` : content;

    seen.set(id, {
      id,
      timestamp,
      timestampMs,
      kind,
      sender: senderRef,
      recipient: recipientRef,
      ...(title ? { title } : {}),
      hideFromUser: data.hideFromUser === true,
      readByRecipient: readMap[id] === true,
      delivered,
      preview,
      fullLength: content.length,
      truncated,
    });
  }
}

function findCoordinatorDirs(realBrainRoot: string, agents: readonly TeamworkAgentNode[]): Array<{ convId: string; teamworkDir: string }> {
  const candidates = agents.filter((a) => a.typeName === 'teamwork');
  const ordered = candidates.length > 0 ? candidates : agents.filter((a) => a.depth === 1);
  const dirs: Array<{ convId: string; teamworkDir: string }> = [];
  for (const node of ordered) {
    const nodeReal = safeRealDir(path.join(realBrainRoot, node.conversationId));
    if (!nodeReal || !isInsideDir(realBrainRoot, nodeReal)) continue;
    const candidate = path.join(nodeReal, 'scratch', '.agents', 'teamwork');
    const realTeamworkDir = safeRealDir(candidate);
    if (realTeamworkDir && isInsideDir(nodeReal, realTeamworkDir)) {
      dirs.push({ convId: node.conversationId, teamworkDir: realTeamworkDir });
    }
  }
  return dirs;
}

function scanWorkspaceFiles(realBrainRoot: string, agents: readonly TeamworkAgentNode[]): TeamworkWorkspaceFile[] {
  const files: TeamworkWorkspaceFile[] = [];
  const coordDirs = findCoordinatorDirs(realBrainRoot, agents);

  for (const { convId, teamworkDir } of coordDirs) {
    const stack: string[] = [teamworkDir];
    while (stack.length > 0 && files.length < MAX_WORKSPACE_FILES) {
      const currentDir = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (files.length >= MAX_WORKSPACE_FILES) break;
        const full = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          const realSub = safeRealDir(full);
          if (realSub && isInsideDir(teamworkDir, realSub)) {
            stack.push(realSub);
          }
        } else if (entry.isFile()) {
          const realFile = safeRealFileInside(teamworkDir, full);
          if (!realFile) continue;
          try {
            const stat = fs.statSync(realFile);
            const rel = path.relative(teamworkDir, realFile).split(path.sep).join('/');
            files.push({
              relativePath: rel,
              byteSize: stat.size,
              updatedAt: Math.round(stat.mtimeMs),
              ownerConversationId: convId,
            });
          } catch {
            // Skip unreadable entry.
          }
        }
      }
    }
  }

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return files;
}

export function readTeamworkSnapshot(
  agyHomeDir: string,
  roomId: string,
  rootSessionId: string | undefined,
  keepAlive: TeamworkSessionKeepAlive,
): TeamworkSnapshot {
  const generatedAt = Date.now();
  const emptyRevision = fnv1aHex(`empty:${rootSessionId ?? ''}:${keepAlive.state}:${keepAlive.expiresAt ?? 0}`);
  if (!rootSessionId || !AGY_UUID_RE.test(rootSessionId)) {
    return {
      roomId,
      generatedAt,
      revision: emptyRevision,
      hasTeamwork: false,
      aliveSubagentCount: 0,
      agents: [],
      messages: [],
      totalMessages: 0,
      files: [],
      keepAlive,
    };
  }

  const realBrainRoot = safeRealDir(resolveBrainRoot(agyHomeDir));
  const topo = buildTopologyInternal(agyHomeDir, rootSessionId, false);
  if (!realBrainRoot || !topo) {
    return {
      roomId,
      rootSessionId,
      generatedAt,
      revision: emptyRevision,
      hasTeamwork: false,
      aliveSubagentCount: 0,
      agents: [],
      messages: [],
      totalMessages: 0,
      files: [],
      keepAlive,
    };
  }

  const agents: TeamworkAgentNode[] = topo.agents.map((a) => ({
    ...a,
    messageCount: 0,
    unreadCount: 0,
  }));
  const byId = new Map(agents.map((a) => [a.conversationId.toLowerCase(), a]));

  const seenMessages = new Map<string, TeamworkMessage>();
  for (const agent of agents) {
    const messagesDir = path.join(realBrainRoot, agent.conversationId, '.system_generated', 'messages');
    const realMsgDir = safeRealDir(messagesDir);
    if (!realMsgDir || !isInsideDir(realBrainRoot, realMsgDir)) continue;
    const readMap = readReadMap(realMsgDir);
    scanMessageDir(realMsgDir, true, readMap, rootSessionId, byId, agent.conversationId, seenMessages);
    scanMessageDir(
      path.join(realMsgDir, 'undelivered'),
      false,
      readMap,
      rootSessionId,
      byId,
      agent.conversationId,
      seenMessages,
    );
  }

  const allMessages = [...seenMessages.values()].sort((a, b) => {
    if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
    return a.id.localeCompare(b.id);
  });

  for (const msg of allMessages) {
    if (msg.kind === 'agent_message') {
      const senderNode = byId.get(msg.sender.id.toLowerCase());
      if (senderNode) senderNode.messageCount += 1;
      const recipientNode = byId.get(msg.recipient.id.toLowerCase());
      if (recipientNode) {
        recipientNode.messageCount += 1;
        if (!msg.readByRecipient) recipientNode.unreadCount += 1;
      }
    } else if (msg.kind === 'background_task') {
      const recipientNode = byId.get(msg.recipient.id.toLowerCase());
      if (recipientNode) recipientNode.messageCount += 1;
    }
  }

  const files = scanWorkspaceFiles(realBrainRoot, agents);
  const aliveSubagentCount = agents.filter((a) => a.depth > 0 && a.state === 'alive').length;
  const totalMessages = allMessages.length;
  const messages = totalMessages > MAX_MESSAGES ? allMessages.slice(-MAX_MESSAGES) : allMessages;
  const hasTeamwork = agents.length > 1 || files.length > 0;

  const revParts = [
    rootSessionId,
    agents.map((a) => `${a.conversationId}:${a.state}:${a.lastActivityAt ?? 0}:${a.messageCount}:${a.unreadCount}`).join(','),
    `${totalMessages}:${messages.at(-1)?.id ?? ''}:${messages.at(-1)?.readByRecipient ? 1 : 0}`,
    files.map((f) => `${f.relativePath}:${f.updatedAt}:${f.byteSize}`).join(','),
    `${keepAlive.state}:${keepAlive.aliveSubagentCount}:${keepAlive.expiresAt ?? 0}`,
  ].join('|');

  return {
    roomId,
    rootSessionId,
    generatedAt,
    revision: fnv1aHex(revParts),
    hasTeamwork,
    aliveSubagentCount,
    agents,
    messages,
    totalMessages,
    files,
    keepAlive: {
      ...keepAlive,
      aliveSubagentCount,
    },
  };
}

export function readTeamworkMessageFull(
  agyHomeDir: string,
  rootSessionId: string | undefined,
  messageId: string,
): { id: string; content: string; title?: string; timestamp: string } | null {
  if (!rootSessionId || !AGY_UUID_RE.test(rootSessionId)) return null;
  if (!messageId || /[/\\]|\.\./.test(messageId) || messageId === 'read') return null;

  const realBrainRoot = safeRealDir(resolveBrainRoot(agyHomeDir));
  const topo = buildTopologyInternal(agyHomeDir, rootSessionId, false);
  if (!realBrainRoot || !topo) return null;

  const fileName = messageId.endsWith('.json') ? messageId : `${messageId}.json`;
  for (const agent of topo.agents) {
    const baseMsgDir = path.join(realBrainRoot, agent.conversationId, '.system_generated', 'messages');
    for (const candidateDir of [baseMsgDir, path.join(baseMsgDir, 'undelivered')]) {
      const realDir = safeRealDir(candidateDir);
      if (!realDir || !isInsideDir(realBrainRoot, realDir)) continue;
      const realFile = safeRealFileInside(realDir, path.join(realDir, fileName));
      if (!realFile) continue;
      const data = safeReadJsonFile(realFile);
      if (!data) continue;
      const renderDetails =
        data.renderDetails && typeof data.renderDetails === 'object' && !Array.isArray(data.renderDetails)
          ? (data.renderDetails as Record<string, unknown>)
          : {};
      const title = asNonEmptyString(renderDetails.messageTitle);
      const { timestamp } = parseTimestampMs(data.timestamp, Date.now());
      return {
        id: asNonEmptyString(data.id) || messageId,
        content: typeof data.content === 'string' ? data.content : '',
        ...(title ? { title } : {}),
        timestamp,
      };
    }
  }
  return null;
}

function capTranscriptText(text: string | undefined, full: boolean): string | undefined {
  if (!text) return undefined;
  if (full || text.length <= MAX_TRANSCRIPT_FIELD_CHARS) return text;
  return `${text.slice(0, MAX_TRANSCRIPT_FIELD_CHARS)}\n… (已截断，共 ${text.length} 字符)`;
}

function summarizeTranscriptToolCalls(raw: unknown): TeamworkTranscriptToolCall[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: TeamworkTranscriptToolCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = asNonEmptyString(obj.name);
    if (!name) continue;
    let argsPreview: string | undefined;
    if (obj.args !== undefined) {
      try {
        const serialized = typeof obj.args === 'string' ? obj.args : JSON.stringify(obj.args);
        if (serialized) {
          argsPreview = serialized.length > 260 ? `${serialized.slice(0, 260)}…` : serialized;
        }
      } catch {
        // Ignore unserializable args.
      }
    }
    out.push({ name, ...(argsPreview ? { argsPreview } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

export function readTeamworkAgentTranscript(
  agyHomeDir: string,
  rootSessionId: string | undefined,
  convId: string,
  options: { afterStep?: number; limit?: number; fullStepIndex?: number } = {},
): {
  conversationId: string;
  role?: string;
  typeName?: string;
  totalSteps: number;
  steps: TeamworkTranscriptStep[];
  hasMore: boolean;
} | null {
  if (!rootSessionId || !AGY_UUID_RE.test(rootSessionId) || !AGY_UUID_RE.test(convId)) return null;
  const realBrainRoot = safeRealDir(resolveBrainRoot(agyHomeDir));
  const topo = buildTopologyInternal(agyHomeDir, rootSessionId, false);
  if (!realBrainRoot || !topo) return null;

  const node = topo.byId.get(convId.toLowerCase());
  if (!node) return null;

  const logsDir = safeRealDir(path.join(realBrainRoot, node.conversationId, '.system_generated', 'logs'));
  if (!logsDir || !isInsideDir(realBrainRoot, logsDir)) {
    return {
      conversationId: node.conversationId,
      role: node.role,
      ...(node.typeName ? { typeName: node.typeName } : {}),
      totalSteps: 0,
      steps: [],
      hasMore: false,
    };
  }

  const transcriptPath = safeRealFileInside(logsDir, path.join(logsDir, 'transcript.jsonl'));
  if (!transcriptPath) {
    return {
      conversationId: node.conversationId,
      role: node.role,
      ...(node.typeName ? { typeName: node.typeName } : {}),
      totalSteps: 0,
      steps: [],
      hasMore: false,
    };
  }

  const stat = fs.statSync(transcriptPath);
  if (stat.size > MAX_TRANSCRIPT_BYTES) {
    return {
      conversationId: node.conversationId,
      role: node.role,
      ...(node.typeName ? { typeName: node.typeName } : {}),
      totalSteps: 0,
      steps: [],
      hasMore: false,
    };
  }

  const rawLines = fs.readFileSync(transcriptPath, 'utf8').split('\n').filter((line) => line.trim());
  const parsedRecords: Record<string, unknown>[] = [];
  for (const line of rawLines) {
    try {
      const obj: unknown = JSON.parse(line);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        parsedRecords.push(obj as Record<string, unknown>);
      }
    } catch {
      // Skip partial trailing line while AGY writes live JSONL.
    }
  }

  const fullStepIndex = options.fullStepIndex;
  let fullLineRecord: Record<string, unknown> | undefined;
  if (fullStepIndex !== undefined) {
    const fullPath = safeRealFileInside(logsDir, path.join(logsDir, 'transcript_full.jsonl'));
    if (fullPath) {
      try {
        if (fs.statSync(fullPath).size <= MAX_TRANSCRIPT_BYTES) {
          for (const line of fs.readFileSync(fullPath, 'utf8').split('\n')) {
            if (!line.trim()) continue;
            try {
              const rec = JSON.parse(line) as Record<string, unknown>;
              if (rec.step_index === fullStepIndex) {
                fullLineRecord = rec;
                break;
              }
            } catch {
              // Ignore malformed line.
            }
          }
        }
      } catch {
        // Ignore full transcript read failure.
      }
    }
  }

  const totalSteps = parsedRecords.length;
  const afterStep = options.afterStep;
  const filtered = afterStep !== undefined
    ? parsedRecords.filter((rec, idx) => {
        const si = typeof rec.step_index === 'number' ? rec.step_index : idx;
        return si > afterStep;
      })
    : parsedRecords;

  const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 60)));
  const hasMore = filtered.length > limit;
  const windowRecords =
    afterStep !== undefined ? filtered.slice(0, limit) : filtered.slice(-limit);

  const steps: TeamworkTranscriptStep[] = windowRecords.map((rec, idx) => {
    const stepIndex = typeof rec.step_index === 'number' ? rec.step_index : idx;
    const isFull = fullStepIndex !== undefined && stepIndex === fullStepIndex;
    const sourceRec = isFull && fullLineRecord ? fullLineRecord : rec;
    const toolCalls = summarizeTranscriptToolCalls(sourceRec.tool_calls);
    const thinking = capTranscriptText(
      typeof sourceRec.thinking === 'string' ? sourceRec.thinking : undefined,
      isFull,
    );
    const content = capTranscriptText(
      typeof sourceRec.content === 'string'
        ? sourceRec.content
        : typeof sourceRec.response === 'string'
          ? sourceRec.response
          : undefined,
      isFull,
    );
    const hasTruncatedFields =
      Array.isArray(rec.truncated_fields) && rec.truncated_fields.length > 0;

    return {
      stepIndex,
      type: asNonEmptyString(rec.type) ?? 'UNKNOWN',
      ...(asNonEmptyString(rec.source) ? { source: asNonEmptyString(rec.source) } : {}),
      ...(asNonEmptyString(rec.status) ? { status: asNonEmptyString(rec.status) } : {}),
      ...(asNonEmptyString(rec.created_at) ? { createdAt: asNonEmptyString(rec.created_at) } : {}),
      ...(asNonEmptyString(rec.model) ? { model: asNonEmptyString(rec.model) } : {}),
      ...(thinking ? { thinking } : {}),
      ...(content ? { content } : {}),
      ...(toolCalls ? { toolCalls } : {}),
      ...(typeof rec.input_tokens === 'number' && Number.isFinite(rec.input_tokens)
        ? { inputTokens: Math.max(0, Math.round(rec.input_tokens)) }
        : {}),
      ...(typeof rec.output_tokens === 'number' && Number.isFinite(rec.output_tokens)
        ? { outputTokens: Math.max(0, Math.round(rec.output_tokens)) }
        : {}),
      ...(typeof rec.cache_read_tokens === 'number' && Number.isFinite(rec.cache_read_tokens)
        ? { cacheReadTokens: Math.max(0, Math.round(rec.cache_read_tokens)) }
        : {}),
      ...(typeof rec.exit_code === 'number' && Number.isFinite(rec.exit_code)
        ? { exitCode: Math.round(rec.exit_code) }
        : {}),
      ...(hasTruncatedFields ? { hasTruncatedFields: true } : {}),
    };
  });

  return {
    conversationId: node.conversationId,
    role: node.role,
    ...(node.typeName ? { typeName: node.typeName } : {}),
    totalSteps,
    steps,
    hasMore,
  };
}

export function readTeamworkWorkspaceFile(
  agyHomeDir: string,
  rootSessionId: string | undefined,
  relativePath: string,
): TeamworkFilePreview | null {
  if (!rootSessionId || !AGY_UUID_RE.test(rootSessionId)) return null;
  if (!relativePath || relativePath.includes('\0')) return null;
  const normalized = path.posix.normalize(relativePath.replace(/\\/g, '/')).replace(/^\/+/, '');
  if (!normalized || normalized === '.' || normalized.startsWith('..') || path.isAbsolute(normalized)) {
    return null;
  }

  const realBrainRoot = safeRealDir(resolveBrainRoot(agyHomeDir));
  const topo = buildTopologyInternal(agyHomeDir, rootSessionId, false);
  if (!realBrainRoot || !topo) return null;

  for (const { teamworkDir } of findCoordinatorDirs(realBrainRoot, topo.agents)) {
    const candidate = path.join(teamworkDir, ...normalized.split('/'));
    const realFile = safeRealFileInside(teamworkDir, candidate);
    if (!realFile) continue;

    try {
      const stat = fs.statSync(realFile);
      const fd = fs.openSync(realFile, 'r');
      try {
        const readLen = Math.min(stat.size, MAX_WORKSPACE_FILE_BYTES);
        const buf = Buffer.alloc(readLen);
        if (readLen > 0) {
          fs.readSync(fd, buf, 0, readLen, 0);
        }
        const probeLen = Math.min(readLen, 4096);
        for (let i = 0; i < probeLen; i++) {
          if (buf[i] === 0) {
            return null;
          }
        }
        return {
          relativePath: normalized,
          content: buf.toString('utf8'),
          byteSize: stat.size,
          truncated: stat.size > MAX_WORKSPACE_FILE_BYTES,
        };
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
  }
  return null;
}
