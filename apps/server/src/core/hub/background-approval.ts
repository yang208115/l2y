import type { Repositories } from '../../db/repos.js';
import type { ApprovalGate, CreateApprovalParams } from '../approvals.js';
import type { RoomEventBus } from '../events.js';
import type { SafetyGuardService } from '../safety-engine.js';
import { extractSafetyTarget } from '../safety-engine.js';
import type { UtilityAiService } from '../utility-ai.js';

export function createBackgroundApprovalHandler(deps: {
  repos: Repositories;
  approvals: ApprovalGate;
  bus: RoomEventBus;
  safetyGuard?: SafetyGuardService;
  utilityAi?: UtilityAiService;
}): (req: CreateApprovalParams) => Promise<boolean> {
  return async (req) => {
    const activeRoom = deps.repos.rooms.getById(req.roomId);
    const approvalMode = activeRoom?.approvalMode ?? (activeRoom?.autoApprove ? 'auto' : 'manual');
    if (approvalMode === 'auto') {
      deps.approvals.autoApprove(req);
      return true;
    }

    let requestToGate = req;
    if (approvalMode === 'ai_guard' && deps.safetyGuard) {
      const task = deps.repos.tasks.getById(req.taskId);
      const recentUserMessages = deps.repos.messages
        .listByRoom(req.roomId, 30)
        .filter((msg) => msg.senderType === 'user' && msg.content.trim().length > 0)
        .slice(-5)
        .map((msg) => msg.content);
      const verdict = await deps.safetyGuard.inspectApproval({
        request: req,
        userIntent: task?.prompt ?? 'Teamwork background execution',
        workspacePath: activeRoom?.workspacePath || task?.workspacePath || undefined,
        recentUserMessages,
      });

      let effectiveVerdict = verdict;
      if (
        verdict.action === 'ask_user'
        && !verdict.degraded
        && verdict.topRisk !== 'truncated_code'
        && deps.utilityAi
      ) {
        const utilityStatus = deps.utilityAi.getStatus();
        if (utilityStatus.configured && utilityStatus.safetyGuardAskUserReview) {
          const target = extractSafetyTarget(req);
          const review = await deps.utilityAi.reviewSafetyApproval({
            agent: req.agent,
            toolName: req.toolName,
            description: req.description,
            code: target.code,
            language: target.language,
            isShellCommand: target.isShellCommand,
            cwd: target.cwd,
            targetPath: target.targetPath,
            workspacePath: activeRoom?.workspacePath || task?.workspacePath || undefined,
            roomTitle: activeRoom?.title,
            userIntent: task?.prompt ?? 'Teamwork background execution',
            messages: deps.repos.messages.listByRoom(req.roomId, 16),
            recentToolCalls: [],
            primaryVerdict: verdict,
          });
          if (review) {
            effectiveVerdict = {
              ...verdict,
              action: review.decision,
              utilityReview: review,
              ...(review.decision === 'allow'
                ? { reason: `辅助 AI 复审放行：${review.reason}` }
                : {}),
            };
          }
        }
      }

      requestToGate = {
        ...req,
        payload: { ...req.payload, _safetyGuard: effectiveVerdict },
      };

      if (effectiveVerdict.action === 'allow') {
        deps.approvals.autoApprove(requestToGate);
        return true;
      }

      if (effectiveVerdict.action === 'block') {
        deps.approvals.autoDeny(requestToGate);
        const desc = req.description ? ` (${req.description.slice(0, 120)})` : '';
        const blockMsg = deps.repos.messages.create({
          roomId: req.roomId,
          senderType: 'system',
          senderName: 'AI 安全风控',
          content: `已拦截后台子智能体高危工具调用 ${req.toolName}${desc}：${effectiveVerdict.reason}`,
          taskId: req.taskId,
          artifactIds: [],
        });
        deps.bus.emit(req.roomId, { type: 'message_created', message: blockMsg });
        return false;
      }

      const latestRoom = deps.repos.rooms.getById(req.roomId);
      if (latestRoom?.approvalMode === 'auto') {
        deps.approvals.autoApprove(requestToGate);
        return true;
      }
    }

    return deps.approvals.request(requestToGate);
  };
}
