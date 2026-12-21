import type {
  AgentKind,
  ApprovalRequest,
  ChatMessage,
  Room,
  StreamingDraft,
} from '@l2y/shared';
import type { PetSessionSignal } from '../pets/store.js';
import type { SessionOutcome } from '../useSession.js';

export function derivePetSessionSignal(params: {
  approvals: ApprovalRequest[];
  streaming: StreamingDraft | null;
  messages: ChatMessage[];
  transientOutcome: SessionOutcome | null;
}): PetSessionSignal {
  const { approvals, streaming, messages, transientOutcome } = params;

  if (approvals.length > 0) {
    const first = approvals[0];
    return {
      mood: 'waiting_approval',
      agent: first.agent,
      label: approvals.length > 1 ? `${approvals.length} 项待审批` : `待审批: ${first.toolName}`,
      approvalCount: approvals.length,
      eventId: 0,
    };
  }

  let pendingQuestionAgent: AgentKind | undefined;
  let hasPendingQuestion = Boolean(streaming?.questions);
  if (streaming?.questions) {
    pendingQuestionAgent = streaming.agent;
  } else {
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.senderType === 'user') break;
      if (msg.questions) {
        hasPendingQuestion = true;
        pendingQuestionAgent =
          msg.senderType === 'agy' || msg.senderType === 'codex' || msg.senderType === 'personal'
            ? msg.senderType
            : undefined;
        break;
      }
    }
  }

  if (hasPendingQuestion) {
    return {
      mood: 'question',
      agent: pendingQuestionAgent,
      label: '等你回答',
      approvalCount: 0,
      eventId: 0,
    };
  }

  if (streaming) {
    let runningToolName: string | undefined;
    for (let i = streaming.toolCalls.length - 1; i >= 0; i--) {
      if (streaming.toolCalls[i].status === 'running') {
        runningToolName = streaming.toolCalls[i].toolName;
        break;
      }
    }
    const label = runningToolName
      ? `工具: ${runningToolName.slice(0, 16)}`
      : streaming.statusDetail?.trim()
        ? streaming.statusDetail.trim().slice(0, 18)
        : streaming.reasoning && !streaming.content
          ? '思考中...'
          : '输出回复中...';
    return {
      mood: 'working',
      agent: streaming.agent,
      label,
      approvalCount: 0,
      eventId: 0,
    };
  }

  if (transientOutcome) {
    return {
      mood: transientOutcome.kind === 'failed' ? 'error' : 'celebrate',
      agent: transientOutcome.agent,
      label: transientOutcome.kind === 'failed' ? '哎呀出错了' : '搞定啦!',
      approvalCount: 0,
      eventId: transientOutcome.at,
    };
  }

  return { mood: 'idle', approvalCount: 0, eventId: 0 };
}

export function inferEffectiveSelectedAgent(params: {
  room?: Room;
  workspacePath: string;
  hasExplicitAgent: boolean;
  selectedAgent: AgentKind;
  messages: ChatMessage[];
}): AgentKind {
  const { room, workspacePath, hasExplicitAgent, selectedAgent, messages } = params;
  let inferredAgent: AgentKind | undefined;
  if (room && workspacePath && !hasExplicitAgent && messages.length > 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      const candidate =
        m.targetAgent ??
        (m.senderType === 'personal' || m.senderType === 'codex' || m.senderType === 'agy'
          ? m.senderType
          : undefined);
      if (candidate && room.participants.includes(candidate)) {
        inferredAgent = candidate;
        break;
      }
    }
  }
  return hasExplicitAgent ? selectedAgent : (inferredAgent ?? selectedAgent);
}
