import type { ExternalSessionBinding, Room, RoomSessionStats } from '@l2y/shared';
import { folderName, formatRelativeTime } from '../../format.js';
import { CopyButton } from '../CopyButton.js';
import { AGENT_LABELS, ExternalSessionCard } from './helpers.js';

export function ExternalSessionsSection({
  room,
  stats,
  loading,
  error,
  workspacePath,
  baseId,
  codexIdDom,
  agyIdDom,
  extraHistory,
}: {
  room?: Room;
  stats: RoomSessionStats | null;
  loading: boolean;
  error: string;
  workspacePath: string;
  baseId: string;
  codexIdDom: string;
  agyIdDom: string;
  extraHistory: ExternalSessionBinding[];
}) {
  return (
    <section className="settings-row">
      <div className="settings-row-head">
        <div>
          <h2 className="settings-row-title">外部会话 ID（Codex / Antigravity）</h2>
          <p className="settings-row-desc">
            展示当前会话中 @codex 与 @agy 绑定并持续复用的底层 CLI/ACP 会话标识。
          </p>
        </div>
      </div>

      {!room ? (
        <p className="m-0 rounded-[10px] border border-border bg-canvas px-3.5 py-3 text-[12.5px] text-ink-muted">
          当前为草稿会话。发送消息并调用 @codex 或 @agy 后，会在此处显示绑定的外部会话 ID。
        </p>
      ) : !stats && loading ? (
        <p className="m-0 py-3 text-[12.5px] text-ink-muted">正在读取外部会话信息...</p>
      ) : error && !stats ? (
        <p role="alert" className="m-0 text-[12.5px]">
          {error}
        </p>
      ) : stats ? (
        <>
          <div className="grid grid-cols-2 gap-3 max-[639px]:grid-cols-1">
            <ExternalSessionCard
              agent="codex"
              binding={stats.externalSessions.codex}
              currentWorkspacePath={workspacePath}
              codeDomId={codexIdDom}
            />
            <ExternalSessionCard
              agent="agy"
              binding={stats.externalSessions.agy}
              currentWorkspacePath={workspacePath}
              codeDomId={agyIdDom}
            />
          </div>

          {extraHistory.length > 0 && (
            <details className="settings-disclosure">
              <summary className="flex items-center justify-between text-[12.5px] font-semibold text-ink-primary">
                <span>历史外部会话记录</span>
                <span className="text-[11.5px] font-normal text-ink-muted">
                  共 {stats.externalSessionHistory.length} 条
                </span>
              </summary>
              <div className="settings-list-box">
                {stats.externalSessionHistory.map((item, idx) => {
                  const histId = `${baseId}-hist-${idx}`;
                  return (
                    <div key={`${item.agent}:${item.sessionId}`} className="settings-list-item">
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="agent-tag" data-agent={item.agent}>
                            @{item.agent}
                          </span>
                          <code
                            id={histId}
                            className="text-[12px] text-ink-primary select-all [overflow-wrap:anywhere]"
                          >
                            {item.sessionId}
                          </code>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-ink-muted">
                          <span>{item.taskCount} 轮</span>
                          <span>最近：{formatRelativeTime(item.lastUsedAt)}</span>
                          <span className="truncate" title={item.workspacePath || '未绑定'}>
                            工作区：{item.workspacePath ? folderName(item.workspacePath) : '未绑定'}
                          </span>
                        </div>
                      </div>
                      <CopyButton
                        targetId={histId}
                        ariaLabel={`复制历史 ${AGENT_LABELS[item.agent]} 会话 ID`}
                      />
                    </div>
                  );
                })}
              </div>
            </details>
          )}
        </>
      ) : null}
    </section>
  );
}
