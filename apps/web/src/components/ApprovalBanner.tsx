import { useState } from 'react';
import type { AcpAutoReview, ApprovalRequest, SafetyGuardVerdict, SubagentOrigin } from '@l2y/shared';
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

function readAcpAutoReview(payload: Record<string, unknown>): AcpAutoReview | undefined {
  const raw = payload._autoReview;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.decision !== 'string' || !obj.decision.trim()) return undefined;
  return {
    decision: obj.decision.trim(),
    ...(typeof obj.mode === 'string' && obj.mode.trim() ? { mode: obj.mode.trim() } : {}),
    ...(typeof obj.triggerType === 'string' && obj.triggerType.trim()
      ? { triggerType: obj.triggerType.trim() }
      : {}),
    ...(typeof obj.triggerDetail === 'string' && obj.triggerDetail.trim()
      ? { triggerDetail: obj.triggerDetail.trim() }
      : {}),
  };
}

function formatAcpAutoReviewNote(autoReview: AcpAutoReview | undefined): string | undefined {
  if (!autoReview || autoReview.decision !== 'escalated') return undefined;
  const modePrefix = autoReview.mode ? `ACP 模式 ${autoReview.mode} · ` : 'ACP 自动审批 · ';
  if (autoReview.triggerType === 'default_grant' && autoReview.triggerDetail) {
    return `${modePrefix}超出默认授权范围（${autoReview.triggerDetail}），需人工确认`;
  }
  if (autoReview.triggerType === 'default_fallback') {
    return `${modePrefix}当前模式未自动放行该操作，需人工确认`;
  }
  return `${modePrefix}已升级为人工确认`;
}

function diffLineClass(line: string): string {
  const base = 'whitespace-pre-wrap px-3.5 py-[1px] [overflow-wrap:anywhere]';
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
    return `${base} text-ink-muted`;
  }
  if (line.startsWith('@@')) return `${base} bg-diff-hunk-bg text-diff-hunk-ink`;
  if (line.startsWith('+')) return `${base} bg-diff-add-bg text-diff-add-ink`;
  if (line.startsWith('-')) return `${base} bg-diff-del-bg text-diff-del-ink`;
  return base;
}

function ApprovalPayloadPreview({ item }: { item: ApprovalRequest }) {
  const diff = typeof item.payload.diff === 'string' && item.payload.diff.trim() ? item.payload.diff : undefined;
  if (diff) {
    return (
      <div
        className="max-h-[180px] overflow-auto rounded-[9px] border border-border bg-canvas py-1.5 font-mono text-[12px] leading-[1.5]"
        aria-label="变更差异预览"
      >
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
      <div className="flex flex-col gap-[5px]">
        <div className="inline-flex items-center gap-1.5 font-mono text-[11.5px] text-ink-muted">
          <Terminal size={12} />
          <span>cwd: {cwd}</span>
          {timeoutMs !== undefined && <span>· timeout {Math.round(timeoutMs / 1000)}s</span>}
        </div>
        <pre className="preview !max-h-[120px] !bg-canvas !text-[12px]">$ {item.payload.command}</pre>
      </div>
    );
  }

  const sanitizedPayload = Object.fromEntries(
    Object.entries(item.payload).filter(
      ([key]) => key !== '_safetyGuard' && key !== '_subagent' && key !== '_autoReview',
    ),
  );
  return (
    <pre className="preview !max-h-[120px] !bg-canvas !text-[12px]">
      {JSON.stringify(sanitizedPayload, null, 2)}
    </pre>
  );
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
    <div
      className="approval-dock shrink-0 px-7 pt-2.5 max-[780px]:px-3 max-[780px]:pt-1.5"
      role="region"
      aria-label="待审批的工具调用"
    >
      <div className="mx-auto flex max-h-[38dvh] max-w-[780px] flex-col gap-2.5 overflow-y-auto overscroll-contain">
        {approvals.map((item) => {
          const guard = readSafetyGuardVerdict(item.payload);
          const subagent = readSubagentOrigin(item.payload);
          const autoReviewNote = formatAcpAutoReviewNote(readAcpAutoReview(item.payload));
          const subagentLabel =
            subagent?.role || subagent?.typeName || subagent?.conversationId.slice(0, 8);
          const review =
            guard?.utilityReview
            && typeof guard.utilityReview === 'object'
            && typeof guard.utilityReview.reason === 'string'
              ? guard.utilityReview
              : undefined;
          return (
          <section
            key={item.id}
            className="flex flex-col gap-2 rounded-[12px] border border-warn-border border-l-4 border-l-warn bg-surface px-4 py-3.5 max-[640px]:px-3 max-[640px]:py-3"
          >
            <div className="flex flex-wrap items-center gap-2 text-[13.5px] font-[650] text-ink-primary">
              <ShieldAlert size={16} className="text-warn" />
              <span>需要审批</span>
              <span className="agent-tag" data-agent={item.agent}>
                @{item.agent}
              </span>
              {subagent && subagentLabel && (
                onOpenTeamwork ? (
                  <button
                    type="button"
                    className="inline-flex cursor-pointer items-center rounded-full border border-[color-mix(in_srgb,var(--accent)_28%,transparent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-[7px] py-[1px] text-[11.5px] font-[550] text-brand-ink transition-[background-color,border-color] duration-[120ms] ease-[ease] hover:border-[color-mix(in_srgb,var(--accent)_42%,transparent)] hover:bg-[color-mix(in_srgb,var(--accent)_20%,transparent)]"
                    title={`来自 Teamwork 后台子智能体（${subagent.typeName || subagent.conversationId}），点击查看交流`}
                    onClick={() => onOpenTeamwork(subagent.conversationId)}
                  >
                    ↳ {subagentLabel}
                  </button>
                ) : (
                  <span
                    className="inline-flex items-center rounded-full border border-[color-mix(in_srgb,var(--accent)_28%,transparent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-[7px] py-[1px] text-[11.5px] font-[550] text-brand-ink"
                    title={`来自 Teamwork 后台子智能体（${subagent.typeName || subagent.conversationId}）`}
                  >
                    ↳ {subagentLabel}
                  </span>
                )
              )}
              <code className="rounded-[6px] bg-warn-soft px-[7px] py-0.5 font-mono text-[12px] text-warn">
                {item.toolName}
              </code>
            </div>
            {subagent && (
              <div className="pt-0.5 text-[11.5px] text-ink-muted">
                来自 Teamwork 后台子智能体请求，主会话本身未在执行该命令
              </div>
            )}
            {autoReviewNote && (
              <div className="pt-0.5 text-[11.5px] text-ink-muted">
                {autoReviewNote}
              </div>
            )}
            {guard && (
              <div
                className="flex flex-col gap-1 rounded-[8px] border border-[color-mix(in_srgb,var(--accent)_28%,transparent)] bg-brand-soft px-2.5 py-1.5 text-[12px] leading-[1.45] text-brand-ink data-[degraded=true]:border-warn-border data-[degraded=true]:bg-warn-soft data-[degraded=true]:text-warn"
                data-degraded={guard.degraded ? 'true' : 'false'}
              >
                <span>
                  {guard.degraded ? 'AI 风控降级' : 'AI 风控建议确认'}
                  {guard.riskLevelScore !== undefined ? ` · 风险 ${guard.riskLevelScore.toFixed(2)}/3` : ''}
                  {` · ${guard.reason}`}
                </span>
                {review && (
                  <span
                    className="border-t border-[color-mix(in_srgb,currentColor_16%,transparent)] pt-1 text-[11.5px] data-[failed=true]:text-warn"
                    data-failed={review.failed ? 'true' : 'false'}
                  >
                    {review.failed
                      ? `辅助 AI 复审未通过${review.model ? ` (${review.model})` : ''} · ${review.reason}`
                      : `辅助 AI 复审${review.model ? ` (${review.model})` : ''} · 仍建议确认：${review.reason}`}
                  </span>
                )}
              </div>
            )}
            {item.description && (
              <p className="text-[13px] text-ink-secondary">{item.description}</p>
            )}
            <ApprovalPayloadPreview item={item} />
            <div className="actions flex-wrap">
              {onAutoApprove && (
                <button
                  type="button"
                  className="mr-auto border border-warn-border bg-warn-soft px-3 py-[7px] text-[13px] font-semibold text-warn hover:not-disabled:bg-[color-mix(in_srgb,var(--warn)_18%,var(--warn-soft))]"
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
