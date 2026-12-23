import type { TeamworkAgentNode, TeamworkSessionKeepAlive, TeamworkSnapshot } from '@l2y/shared';
import { resolveLiveNodeState, SERVER_RESTART_NOTICE_RE } from './activity.js';
import { AGY_UUID_RE } from './io.js';
import { readMessages } from './messages.js';
import { getTopology } from './topology.js';
import { scanWorkspaceFiles } from './workspace.js';

export { hasAliveSubagents } from './activity.js';
export { AGY_UUID_RE, resolveBrainRoot } from './io.js';
export { readTeamworkMessageFull } from './messages.js';
export { clearTeamworkTopologyCache, readTeamworkTopology, resolveSubagentOrigin } from './topology.js';
export { readTeamworkAgentTranscript } from './transcript.js';
export { readTeamworkWorkspaceFile } from './workspace.js';

const MAX_MESSAGES = 250;

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export async function readTeamworkSnapshot(
  agyHomeDir: string,
  roomId: string,
  rootSessionId: string | undefined,
  keepAlive: TeamworkSessionKeepAlive,
): Promise<TeamworkSnapshot> {
  const generatedAt = Date.now();
  const emptyRevision = fnv1aHex(`empty:${rootSessionId ?? ''}:${keepAlive.state}:${keepAlive.expiresAt ?? 0}`);
  const validId = rootSessionId && AGY_UUID_RE.test(rootSessionId) ? rootSessionId : undefined;
  const topo = validId ? await getTopology(agyHomeDir, validId) : null;
  if (!validId || !topo) {
    return {
      roomId,
      ...(validId ? { rootSessionId: validId } : {}),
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
  const { realBrainRoot } = topo;

  const agents: TeamworkAgentNode[] = topo.agents.map((a) => ({
    ...a,
    messageCount: 0,
    unreadCount: 0,
  }));
  const byId = new Map(agents.map((a) => [a.conversationId.toLowerCase(), a]));
  const allMessages = await readMessages(realBrainRoot, validId, byId);

  const restartByConvId = new Map<string, number>();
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
    } else if (msg.kind === 'system_notice' && SERVER_RESTART_NOTICE_RE.test(msg.preview)) {
      const recipientKey = msg.recipient.id.toLowerCase();
      const prev = restartByConvId.get(recipientKey) ?? 0;
      if (msg.timestampMs > prev) {
        restartByConvId.set(recipientKey, msg.timestampMs);
      }
    }
  }

  const rootRestartMs = restartByConvId.get(validId.toLowerCase()) ?? 0;
  for (const agent of agents) {
    const lowerId = agent.conversationId.toLowerCase();
    const parentRestartMs = agent.parentId
      ? Math.max(rootRestartMs, restartByConvId.get(agent.parentId.toLowerCase()) ?? 0)
      : rootRestartMs;
    agent.state = await resolveLiveNodeState(
      topo,
      agent,
      topo.subagentMtimeById.get(lowerId),
      parentRestartMs,
      keepAlive.state,
    );
  }

  const files = await scanWorkspaceFiles(realBrainRoot, agents);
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
