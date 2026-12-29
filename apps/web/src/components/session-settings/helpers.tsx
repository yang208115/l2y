import type {
  AgentKind,
  ApprovalMode,
  ExternalSessionBinding,
  Persona,
  Room,
  TaskStatus,
} from '@l2y/shared';
import {
  folderName,
  formatClockTime,
  formatRelativeTime,
} from '../../format.js';
import { AgentAvatar } from '../Avatar.js';
import { CopyButton } from '../CopyButton.js';

export interface SessionSettingsModalProps {
  room?: Room;
  workspacePath: string;
  persona?: Persona;
  personas: Persona[];
  defaultPersonaId: string;
  approvalMode: ApprovalMode;
  refreshKey?: number;
  initialSection?: 'sessions' | 'stats' | 'config';
  onClose: () => void;
  onOpenGlobalStats?: () => void;
  onBind: () => void;
  onRename: (title: string) => Promise<void>;
  onSelectPersona: (personaId: string) => Promise<void> | void;
  onUpdateParticipants: (participants: AgentKind[]) => Promise<void>;
  onChangeApprovalMode: (next: ApprovalMode) => Promise<void> | void;
}

export const ALL_AGENTS: readonly AgentKind[] = ['personal', 'codex', 'agy'];

export const AGENT_LABELS: Record<AgentKind, string> = {
  personal: '个人助手',
  codex: 'Codex',
  agy: 'Antigravity',
};

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  queued: '排队中',
  running: '运行中',
  waiting_approval: '待审批',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
};

export function normalizePathForCompare(p: string): string {
  return p.trim().replace(/[\\/]+$/, '');
}

export function ExternalSessionCard({
  agent,
  binding,
  currentWorkspacePath,
  codeDomId,
}: {
  agent: 'codex' | 'agy';
  binding: ExternalSessionBinding | null;
  currentWorkspacePath: string;
  codeDomId: string;
}) {
  const label = AGENT_LABELS[agent];
  const fromDifferentWorkspace =
    Boolean(binding)
    && normalizePathForCompare(binding!.workspacePath) !== normalizePathForCompare(currentWorkspacePath);

  return (
    <div
      className="flex min-w-0 flex-col gap-[10px] rounded-[12px] border border-border bg-canvas px-[14px] py-[13px]"
      data-agent={agent}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <AgentAvatar agent={agent} size={26} />
          <div className="min-w-0">
            <div className="truncate text-[13px] font-semibold text-ink-primary">{label}</div>
            <div className="font-mono text-[11px] text-ink-muted">@{agent}</div>
          </div>
        </div>
        <span className={binding ? 'status-pill good shrink-0' : 'status-pill shrink-0'}>
          <span
            className={binding ? 'presence-dot online' : 'presence-dot'}
            aria-hidden="true"
          />
          <span>{binding ? '已绑定' : '未使用'}</span>
        </span>
      </div>

      {binding ? (
        <>
          <div className="flex min-w-0 items-center gap-2 rounded-[8px] border border-border bg-surface px-[9px] py-[7px]">
            <code
              id={codeDomId}
              className="min-w-0 flex-1 text-[12px] text-ink-primary select-all [overflow-wrap:anywhere]"
              title={binding.sessionId}
            >
              {binding.sessionId}
            </code>
            <CopyButton targetId={codeDomId} ariaLabel={`复制 ${label} 会话 ID`} />
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-ink-muted">
            <span>执行 {binding.taskCount} 轮</span>
            <span title={formatClockTime(binding.lastUsedAt)}>
              最近使用 {formatRelativeTime(binding.lastUsedAt)}
            </span>
            {fromDifferentWorkspace && (
              <span
                className="inline-flex items-center rounded-full bg-warn-soft px-[7px] py-[1px] text-[11px] font-[550] text-warn"
                title={`绑定于工作区：${binding.workspacePath || '未绑定'}`}
              >
                {binding.workspacePath
                  ? `来自工作区 ${folderName(binding.workspacePath)}`
                  : '来自未绑定工作区'}
              </span>
            )}
          </div>
        </>
      ) : (
        <p className="m-0 text-[12px] leading-relaxed text-ink-muted">
          尚未绑定外部会话 ID，在当前会话中调用 @{agent} 后会自动记录并跨轮次续接。
        </p>
      )}
    </div>
  );
}
