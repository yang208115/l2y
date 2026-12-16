import type { AgentHandoff, Artifact, ChatMessage, Task } from '@l2y/shared';
import type { HandoffCommandEvidence, HandoffEvidence } from '../../adapters/types.js';
import type { Repositories } from '../../db/repos.js';

export const MAX_NO_CHANGE_HANDOFF_STREAK = 4;

const MAX_CHAIN_WALK_HOPS = 32;
const MAX_OBSERVED_COMMANDS = 8;
const MAX_OBSERVED_ARTIFACTS = 5;
const COMMAND_TOOL_RE = /^(?:run_command|command_execution|exec_command|execute_command|bash|shell|terminal)$/i;

export function isCommandToolName(toolName: string): boolean {
  return COMMAND_TOOL_RE.test(toolName.trim());
}

function clipOneLine(text: string | undefined, maxChars: number): string | undefined {
  if (!text) return undefined;
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (!singleLine) return undefined;
  return singleLine.length > maxChars ? `${singleLine.slice(0, maxChars - 1)}…` : singleLine;
}

export function extractCommandEvidence(message?: ChatMessage): HandoffCommandEvidence[] {
  if (!message) return [];
  const rawCalls = message.toolCalls && message.toolCalls.length > 0
    ? message.toolCalls
    : (message.segments ?? []).flatMap((seg) => (seg.type === 'tools' ? seg.calls : []));

  const byId = new Map<string, HandoffCommandEvidence>();
  for (const call of rawCalls) {
    if (!isCommandToolName(call.toolName)) continue;
    if (call.status !== 'completed' && call.status !== 'error') continue;
    byId.set(call.toolCallId, {
      toolName: call.toolName,
      status: call.status,
      ...(call.inputSummary ? { inputSummary: clipOneLine(call.inputSummary, 140) } : {}),
      ...(call.outputSummary !== undefined ? { outputSummary: clipOneLine(call.outputSummary, 160) } : {}),
    });
  }

  return Array.from(byId.values()).slice(-MAX_OBSERVED_COMMANDS);
}

function isDiffArtifact(artifact: Artifact): artifact is Artifact & { type: 'git_diff' | 'file_snapshot' } {
  return artifact.type === 'git_diff' || artifact.type === 'file_snapshot';
}

export function buildHandoffEvidence(
  repos: Repositories,
  roomId: string,
  handoff: AgentHandoff,
  sourceMessage?: ChatMessage,
): HandoffEvidence | undefined {
  const rawTask = repos.tasks.getById(handoff.sourceTaskId);
  const sourceTask = rawTask && rawTask.roomId === roomId ? rawTask : undefined;

  const candidateIds = Array.from(
    new Set([...(sourceTask?.outputArtifactIds ?? []), ...handoff.artifactIds]),
  );
  const artifacts = candidateIds.length > 0
    ? repos.artifacts.listByIds(candidateIds).filter((a) => a.roomId === roomId)
    : [];

  const diffArtifacts = artifacts
    .filter(isDiffArtifact)
    .slice(0, MAX_OBSERVED_ARTIFACTS)
    .map((a) => ({
      id: a.id,
      type: a.type,
      title: a.title,
      summary: a.summary,
    }));

  const commandLogArtifacts = artifacts
    .filter((a) => a.type === 'command_log')
    .slice(0, MAX_OBSERVED_ARTIFACTS)
    .map((a) => ({
      id: a.id,
      title: a.title,
      summary: a.summary,
    }));

  const commandCalls = extractCommandEvidence(sourceMessage);

  let workspaceState: HandoffEvidence['workspaceState'];
  if (!sourceTask?.workspacePath) {
    workspaceState = 'unavailable';
  } else if (sourceTask.treeBefore && sourceTask.treeAfter) {
    workspaceState = sourceTask.treeBefore !== sourceTask.treeAfter || diffArtifacts.length > 0
      ? 'changed'
      : 'unchanged';
  } else if (diffArtifacts.length > 0) {
    workspaceState = 'changed';
  } else if (sourceTask.treeComplete === false) {
    workspaceState = 'non_git';
  } else {
    workspaceState = 'unavailable';
  }

  if (
    workspaceState === 'unavailable'
    && diffArtifacts.length === 0
    && commandLogArtifacts.length === 0
    && commandCalls.length === 0
  ) {
    return undefined;
  }

  return {
    workspaceState,
    ...(sourceTask?.treeBefore ? { treeBefore: sourceTask.treeBefore } : {}),
    ...(sourceTask?.treeAfter ? { treeAfter: sourceTask.treeAfter } : {}),
    ...(sourceTask?.headBefore ? { headBefore: sourceTask.headBefore } : {}),
    ...(sourceTask?.headAfter ? { headAfter: sourceTask.headAfter } : {}),
    ...(sourceTask?.treeComplete !== undefined ? { treeComplete: sourceTask.treeComplete } : {}),
    diffArtifacts,
    commandLogArtifacts,
    commandCalls,
  };
}

function shortOid(oid?: string): string {
  return oid ? oid.slice(0, 12) : 'unknown';
}

export function formatHandoffEvidenceLines(sourceTaskId: string, evidence: HandoffEvidence): string[] {
  const lines: string[] = [
    `[Server-observed workspace & command evidence from sourceTaskId=${sourceTaskId} — factual runtime telemetry, not agent self-report]`,
  ];

  const completeLabel = evidence.treeComplete === true ? 'yes' : 'no';
  const partialSuffix = evidence.treeComplete === false
    ? ' — partial snapshot; verify full workspace directly'
    : '';

  if (evidence.workspaceState !== 'unavailable') {
    if (evidence.workspaceState === 'changed') {
      if (evidence.treeBefore && evidence.treeAfter) {
        const headChanged = evidence.headBefore && evidence.headAfter && evidence.headBefore !== evidence.headAfter
          ? `, head ${shortOid(evidence.headBefore)} -> ${shortOid(evidence.headAfter)}`
          : '';
        lines.push(
          `Workspace changes: changed (git tree ${shortOid(evidence.treeBefore)} -> ${shortOid(evidence.treeAfter)}, complete=${completeLabel}${headChanged})${partialSuffix}`,
        );
      } else {
        lines.push('Workspace changes: changed (non-git workspace snapshot)');
      }
    } else if (evidence.workspaceState === 'unchanged') {
      lines.push(
        `Workspace changes: none (git tree unchanged ${shortOid(evidence.treeAfter)}, complete=${completeLabel})${partialSuffix}`,
      );
    } else {
      lines.push('Workspace changes: no file changes observed (non-git workspace)');
    }
  }

  if (evidence.diffArtifacts.length > 0) {
    lines.push(
      `Diff artifacts attached: ${evidence.diffArtifacts
        .map((a) => `${a.title} [id=${a.id}]${a.summary ? ` (${a.summary})` : ''}`)
        .join('; ')}`,
    );
  }

  if (evidence.commandLogArtifacts.length > 0) {
    lines.push(
      `Command log artifacts attached: ${evidence.commandLogArtifacts
        .map((a) => `${a.title} [id=${a.id}]${a.summary ? ` (${a.summary})` : ''}`)
        .join('; ')}`,
    );
  }

  if (evidence.commandCalls.length > 0) {
    lines.push('Commands observed:');
    for (const c of evidence.commandCalls) {
      const statusTag = c.status === 'error' ? 'error' : 'ok';
      const inputPart = c.inputSummary ? `: ${c.inputSummary}` : '';
      const outputPart = c.outputSummary ? ` -> ${c.outputSummary}` : '';
      lines.push(`- [${statusTag}] ${c.toolName}${inputPart}${outputPart}`);
    }
  } else {
    lines.push('Commands observed: none');
  }

  lines.push(
    'Evidence discipline: Treat the telemetry above and attached artifacts as ground truth; do not assume upstream claims of "changed/tested/passed" without inspecting the diff, logs, or workspace directly.',
  );
  return lines;
}

export interface HandoffBrakeDecision {
  reason: 'stagnation';
  noChangeStreak: number;
  repeatedEdge: boolean;
  message: string;
}

function taskChangedWorkspace(repos: Repositories, task: Task): boolean {
  if (task.treeBefore && task.treeAfter && task.treeBefore !== task.treeAfter) {
    return true;
  }
  if (task.outputArtifactIds.length > 0) {
    const artifacts = repos.artifacts.listByIds(task.outputArtifactIds);
    if (artifacts.some((a) => a.roomId === task.roomId && isDiffArtifact(a))) {
      return true;
    }
  }
  return false;
}

export function evaluateHandoffBrake(
  repos: Repositories,
  sourceTaskId: string,
  candidate: AgentHandoff,
): HandoffBrakeDecision | undefined {
  const rootTask = repos.tasks.getById(sourceTaskId);
  if (!rootTask) return undefined;

  const rootRoomId = rootTask.roomId;
  const reversedChain: Task[] = [];
  const visited = new Set<string>();
  let cursor: Task | undefined = rootTask;

  for (let hop = 0; hop < MAX_CHAIN_WALK_HOPS && cursor; hop++) {
    if (cursor.roomId !== rootRoomId || visited.has(cursor.id)) break;
    visited.add(cursor.id);
    reversedChain.push(cursor);
    if (!cursor.handoff || cursor.handoff.resumedByUser === true) {
      break;
    }
    cursor = repos.tasks.getById(cursor.handoff.sourceTaskId);
  }

  const chain = reversedChain.reverse();
  if (chain.length === 0) return undefined;

  let lastChangedIdx = -1;
  for (let i = chain.length - 1; i >= 0; i--) {
    if (taskChangedWorkspace(repos, chain[i])) {
      lastChangedIdx = i;
      break;
    }
  }

  const noChangeTail = chain.slice(lastChangedIdx + 1);
  const edges = new Set<string>();
  for (let i = 0; i < noChangeTail.length - 1; i++) {
    edges.add(`${noChangeTail[i].agent}->${noChangeTail[i + 1].agent}`);
  }

  const candidateEdge = `${candidate.sourceAgent}->${candidate.targetAgent}`;
  const repeatedEdge = edges.has(candidateEdge);

  if (!repeatedEdge && noChangeTail.length < MAX_NO_CHANGE_HANDOFF_STREAK) {
    return undefined;
  }

  const message = repeatedEdge
    ? `检测到连续 ${noChangeTail.length} 轮无工作区改动且再次触发 @${candidate.sourceAgent} -> @${candidate.targetAgent}，已自动刹车暂停接力。如需继续，可点击「恢复接力」或直接发消息给指令。`
    : `检测到连续 ${noChangeTail.length} 轮接力均无工作区改动（@${candidate.sourceAgent} -> @${candidate.targetAgent}），已自动刹车交回主人。如需继续，可点击「恢复接力」或直接发消息给指令。`;

  return {
    reason: 'stagnation',
    noChangeStreak: noChangeTail.length,
    repeatedEdge,
    message,
  };
}
