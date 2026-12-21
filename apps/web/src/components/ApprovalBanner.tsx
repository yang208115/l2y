import { useState } from 'react';
import type { ApprovalRequest, SafetyGuardVerdict, SubagentOrigin } from '@l2y/shared';
import { Check, CheckCheck, ShieldAlert, Terminal, X } from 'lucide-react';

function readSubagentOrigin(payload: Record<string, unknown>): SubagentOrigin | undefined {
  const raw = payload._subagent;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.conversationId !== 'string' || !obj.conversationId.trim()) return undefined;
  return {
    conversationId: obj.conversationId,
    ...(typeof obj.role === 'string' && obj.role.trim() ? { role: obj.role.trim() } : {}),
    ...(typeof obj.typeName === 'string' && obj.typeName.trim() ? { typeName: obj.typeName.trim() } : {}),
  };
}

function readSafetyGuardVerdict(payload: Record<string, unknown>): SafetyGuardVerdict | undefined {
  const raw = payload._safetyGuard;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.reason !== 'string' || typeof obj.action !== 'string') return undefined;
  return obj as unknown as SafetyGuardVerdict;
}

function diffLineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
    return 'diff-line meta';
  }
  if (line.startsWith('@@')) return 'diff-line hunk';
  if (line.startsWith('+')) return 'diff-line add';
  if (line.startsWith('-')) return 'diff-line del';
  return 'diff-line';
}

function ApprovalPayloadPreview({ item }: { item: ApprovalRequest }) {
  const diff = typeof item.payload.diff === 'string' && item.payload.diff.trim() ? item.payload.diff : undefined;
  if (diff) {
    return (
      <div className="approval-diff" aria-label="变更差异预览">
        {diff.split('\n').map((line, idx) => (
          <div key={idx} className={diffLineClass(line)}>
            {line || ' '}
          </div>
        ))}
      </div>
    );
  }

  if (item.toolName === 'run_command' && typeof item.payload.command === 'string') {
    const cwd = typeof item.payload.cwd === 'string' ? item.payload.cwd : '.';
    const timeoutMs = typeof item.payload.timeoutMs === 'number' ? item.payload.timeoutMs : undefined;
    return (
      <div className="approval-cmd">
        <div className="approval-cmd-meta">
          <Terminal size={12} />
          <span>cwd: {cwd}</span>
          {timeoutMs !== undefined && <span>· timeout {Math.round(timeoutMs / 1000)}s</span>}
        </div>
        <pre className="preview">$ {item.payload.command}</pre>
      </div>
    );
  }

  const sanitizedPayload = Object.fromEntries(
    Object.entries(item.payload).filter(([key]) => key !== '_safetyGuard' && key !== '_subagent'),
  );
  return <pre className="preview">{JSON.stringify(sanitizedPayload, null, 2)}</pre>;
}

export function ApprovalBanner({
  approvals,
  onResolve,
  onAutoApprove,
  onOpenTeamwork,
}: {
  approvals: ApprovalRequest[];
  onResolve: (id: string, approved: boolean) => void;
  onAutoApprove?: () => Promise<void> | void;
  onOpenTeamwork?: (convId?: string) => void;
}) {
  const [enablingAuto, setEnablingAuto] = useState(false);

  if (!approvals.length) return null;

  async function handleAutoApprove() {
    if (!onAutoApprove || enablingAuto) return;
    setEnablingAuto(true);
    try {
      await onAutoApprove();
    } finally {
      setEnablingAuto(false);
    }
  }

  return (
    <div className="approval-dock" role="region" aria-label="待审批的工具调用">
      <div className="approval-stack">
        {approvals.map((item) => {
          const guard = readSafetyGuardVerdict(item.payload);
          const subagent = readSubagentOrigin(item.payload);
          const subagentLabel =
            subagent?.role || subagent?.typeName || subagent?.conversationId.slice(0, 8);
          const review =
            guard?.utilityReview
            && typeof guard.utilityReview === 'object'
            && typeof guard.utilityReview.reason === 'string'
              ? guard.utilityReview
              : undefined;
          return (
          <section key={item.id} className="approval-card">
            <div className="approval-card-head">
              <ShieldAlert size={16} />
              <span>需要审批</span>
              <span className="agent-tag" data-agent={item.agent}>
                @{item.agent}
              </span>
              {subagent && subagentLabel && (
                onOpenTeamwork ? (
                  <button
                    type="button"
                    className="approval-subagent-badge is-clickable"
                    title={`来自 Teamwork 后台子智能体（${subagent.typeName || subagent.conversationId}），点击查看交流`}
                    onClick={() => onOpenTeamwork(subagent.conversationId)}
                  >
                    ↳ {subagentLabel}
                  </button>
                ) : (
                  <span
                    className="approval-subagent-badge"
                    title={`来自 Teamwork 后台子智能体（${subagent.typeName || subagent.conversationId}）`}
                  >
                    ↳ {subagentLabel}
                  </span>
                )
              )}
              <code className="approval-tool">{item.toolName}</code>
            </div>
            {subagent && (
              <div className="approval-subagent-note">
                来自 Teamwork 后台子智能体请求，主会话本身未在执行该命令
              </div>
            )}
            {guard && (
              <div className="approval-safety-note" data-degraded={guard.degraded ? 'true' : 'false'}>
                <span>
                  {guard.degraded ? 'AI 风控降级' : 'AI 风控建议确认'}
                  {guard.riskLevelScore !== undefined ? ` · 风险 ${guard.riskLevelScore.toFixed(2)}/3` : ''}
                  {` · ${guard.reason}`}
                </span>
                {review && (
                  <span className="approval-safety-review" data-failed={review.failed ? 'true' : 'false'}>
                    {review.failed
                      ? `辅助 AI 复审未通过${review.model ? ` (${review.model})` : ''} · ${review.reason}`
                      : `辅助 AI 复审${review.model ? ` (${review.model})` : ''} · 仍建议确认：${review.reason}`}
                  </span>
                )}
              </div>
            )}
            {item.description && (
              <p className="text-[13px] text-[var(--ink-secondary)]">{item.description}</p>
            )}
            <ApprovalPayloadPreview item={item} />
            <div className="actions">
              {onAutoApprove && (
                <button
                  type="button"
                  className="btn-auto-approve"
                  disabled={enablingAuto}
                  title="批准当前全部待审批，并在本会话内自动放行后续工具调用（可随时关闭）"
                  onClick={() => void handleAutoApprove()}
                >
                  <CheckCheck size={14} />
                  <span>
                    {enablingAuto
                      ? '开启中...'
                      : approvals.length > 1
                        ? `批准全部 (${approvals.length}) 并自动放行`
                        : '本会话自动批准'}
                  </span>
                </button>
              )}
              <button type="button" className="btn-secondary" onClick={() => onResolve(item.id, false)}>
                <X size={14} />
                <span>拒绝</span>
              </button>
              <button type="button" className="btn-primary" onClick={() => onResolve(item.id, true)}>
                <Check size={14} />
                <span>批准</span>
              </button>
            </div>
          </section>
          );
        })}
      </div>
    </div>
  );
}
