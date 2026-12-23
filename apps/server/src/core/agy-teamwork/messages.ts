import fs from 'node:fs/promises';
import path from 'node:path';
import type { TeamworkAgentNode, TeamworkMessage, TeamworkMessageKind, TeamworkParticipantRef } from '@l2y/shared';
import {
  AGY_UUID_RE, asNonEmptyString, isInsideDir, parseTimestampMs, safeReadJsonFile, safeRealDir, safeRealFileInside,
} from './io.js';
import { getTopology } from './topology.js';

const BG_TASK_SENDER_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(task-\d+)$/i;
const MAX_MESSAGE_PREVIEW_CHARS = 2000;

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

async function readReadMap(realMessagesDir: string): Promise<Record<string, boolean>> {
  const realRead = await safeRealFileInside(realMessagesDir, path.join(realMessagesDir, 'read.json'));
  if (!realRead) return {};
  const data = await safeReadJsonFile(realRead, 2 * 1024 * 1024);
  if (!data) return {};
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === true) out[k] = true;
  }
  return out;
}

async function scanMessageDir(
  realDir: string,
  delivered: boolean,
  readMap: Record<string, boolean>,
  rootSessionId: string,
  byId: Map<string, TeamworkAgentNode>,
  recipientFallbackId: string,
  seen: Map<string, TeamworkMessage>,
): Promise<void> {
  let files: string[];
  try {
    files = (await fs.readdir(realDir)).filter((name) => name.endsWith('.json') && name !== 'read.json');
  } catch {
    return;
  }
  for (const name of files) {
    const realFile = await safeRealFileInside(realDir, path.join(realDir, name));
    if (!realFile) continue;
    const data = await safeReadJsonFile(realFile);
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

    const { timestamp, timestampMs } = parseTimestampMs(data.timestamp, realFile.mtimeMs);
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

export async function readMessages(
  realBrainRoot: string,
  rootSessionId: string,
  byId: Map<string, TeamworkAgentNode>,
): Promise<TeamworkMessage[]> {
  const seenMessages = new Map<string, TeamworkMessage>();
  for (const agent of byId.values()) {
    const messagesDir = path.join(realBrainRoot, agent.conversationId, '.system_generated', 'messages');
    const realMsgDir = await safeRealDir(messagesDir);
    if (!realMsgDir || !isInsideDir(realBrainRoot, realMsgDir)) continue;
    const readMap = await readReadMap(realMsgDir);
    await scanMessageDir(realMsgDir, true, readMap, rootSessionId, byId, agent.conversationId, seenMessages);
    const pending = await safeRealDir(path.join(realMsgDir, 'undelivered'));
    if (pending && isInsideDir(realMsgDir, pending)) {
      await scanMessageDir(pending, false, readMap, rootSessionId, byId, agent.conversationId, seenMessages);
    }
  }
  return [...seenMessages.values()].sort((a, b) => {
    if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
    return a.id.localeCompare(b.id);
  });
}

export async function readTeamworkMessageFull(
  agyHomeDir: string,
  rootSessionId: string | undefined,
  messageId: string,
): Promise<{ id: string; content: string; title?: string; timestamp: string } | null> {
  if (!rootSessionId || !AGY_UUID_RE.test(rootSessionId)) return null;
  if (!messageId || /[/\\]|\.\./.test(messageId) || messageId === 'read' || messageId === 'read.json') return null;

  const topo = await getTopology(agyHomeDir, rootSessionId);
  if (!topo) return null;
  const { realBrainRoot } = topo;

  const fileName = messageId.endsWith('.json') ? messageId : `${messageId}.json`;
  for (const agent of topo.agents) {
    const baseMsgDir = path.join(realBrainRoot, agent.conversationId, '.system_generated', 'messages');
    for (const candidateDir of [baseMsgDir, path.join(baseMsgDir, 'undelivered')]) {
      const realDir = await safeRealDir(candidateDir);
      if (!realDir || !isInsideDir(realBrainRoot, realDir)) continue;
      const realFile = await safeRealFileInside(realDir, path.join(realDir, fileName));
      if (!realFile) continue;
      const data = await safeReadJsonFile(realFile);
      if (!data) continue;
      const renderDetails =
        data.renderDetails && typeof data.renderDetails === 'object' && !Array.isArray(data.renderDetails)
          ? (data.renderDetails as Record<string, unknown>)
          : {};
      const title = asNonEmptyString(renderDetails.messageTitle);
      const { timestamp } = parseTimestampMs(data.timestamp, realFile.mtimeMs);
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
