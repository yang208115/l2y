import { useEffect, useRef, useState } from 'react';
import type {
  AgentHealth,
  AgyUsageSnapshot,
  ProviderSettingsStatus,
  ToolMetadata,
} from '@l2y/shared';
import { Check, Copy, RefreshCw } from 'lucide-react';
import { copyTextToClipboard } from '../../lib/clipboard.js';
import { AgyUsageCard } from '../AgyUsageCard.js';
import { AgentAvatar } from '../Avatar.js';
import { AgyQuotaCircuitBreakerControl } from './AgyQuotaCircuitBreakerControl.js';
import { MaxHandoffsControl } from './MaxHandoffsControl.js';

export interface AgentsHealthState {
  agents: AgentHealth[];
  tools: string[];
  toolDefinitions?: ToolMetadata[];
  codexHook: unknown;
}

interface CollaboratorsPanelProps {
  health?: AgentsHealthState;
  loading: boolean;
  error: string;
  onRefresh: () => void | Promise<void>;
  providerStatus?: ProviderSettingsStatus;
  onProviderStatusUpdated: (next: ProviderSettingsStatus) => void;
  agyUsage?: AgyUsageSnapshot | null;
  agyUsageLoading?: boolean;
  agyUsageError?: string;
  onLoadAgyUsage?: (refresh?: boolean) => Promise<void>;
}

/**
 * Collaborators panel: local @personal / @codex / @agy health status, AGY quota preview, handoff limit, and read-only Codex Hook.
 */
export function CollaboratorsPanel({
  health,
  loading,
  error,
  onRefresh,
  providerStatus,
  onProviderStatusUpdated,
  agyUsage,
  agyUsageLoading,
  agyUsageError,
  onLoadAgyUsage,
}: CollaboratorsPanelProps) {
  const [copiedHook, setCopiedHook] = useState(false);
  const autoLoadUsageRef = useRef(false);

  useEffect(() => {
    if (!onLoadAgyUsage || autoLoadUsageRef.current || agyUsage?.available || agyUsageLoading) return;
    autoLoadUsageRef.current = true;
    void onLoadAgyUsage(false);
  }, [onLoadAgyUsage, agyUsage, agyUsageLoading]);

  useEffect(() => {
    if (!copiedHook) return;
    const timer = window.setTimeout(() => setCopiedHook(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copiedHook]);

  return (
    <div className="flex flex-col">
      <section className="settings-row !pt-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="settings-row-title">本地智能体状态</h2>
            <p className="settings-row-desc">
              实时检测本机可用的协作智能体适配器（个人助手、Codex、Antigravity）。
            </p>
          </div>
          <button
            type="button"
            className="btn-secondary shrink-0"
            disabled={loading}
            onClick={() => void onRefresh()}
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            <span>刷新</span>
          </button>
        </div>

        {error && (
          <p role="alert" className="text-[12.5px]">
            {error}
          </p>
        )}

        <div className="settings-list-box">
          {health?.agents.map((agent) => (
            <div key={agent.kind} className="settings-list-item">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <AgentAvatar agent={agent.kind} size={28} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <strong className="text-[13.5px] font-semibold text-ink-primary">
                      @{agent.kind}
                    </strong>
                    {agent.version && (
                      <code className="truncate text-[11px] text-ink-muted">
                        {agent.version}
                      </code>
                    )}
                  </div>
                  {agent.detail && (
                    <p className="truncate text-[12px] text-ink-muted">{agent.detail}</p>
                  )}
                </div>
              </div>
              <span className={agent.ok ? 'status-pill good shrink-0' : 'status-pill shrink-0'}>
                <span
                  className={agent.ok ? 'presence-dot online' : 'presence-dot'}
                  aria-hidden="true"
                />
                <span>{agent.ok ? '可用' : '不可用'}</span>
              </span>
            </div>
          ))}
          {!health && !error && (
            <p className="muted px-3 py-4 text-[12.5px]">正在检测本地智能体...</p>
          )}
        </div>
      </section>

      {onLoadAgyUsage && (
        <section className="settings-row">
          <div>
            <h2 className="settings-row-title">Antigravity 额度预览</h2>
            <p className="settings-row-desc">
              通过本地 <code>agy usage --json</code> 读取各模型分组的周限额与 5 小时限额剩余额度及重置时间。
            </p>
          </div>
          <AgyUsageCard
            usage={agyUsage}
            loading={agyUsageLoading}
            error={agyUsageError}
            variant="embedded"
            onRefresh={() => onLoadAgyUsage(true)}
          />
        </section>
      )}

      <AgyQuotaCircuitBreakerControl
        status={providerStatus}
        onStatusUpdated={onProviderStatusUpdated}
      />

      <MaxHandoffsControl
        status={providerStatus}
        onStatusUpdated={onProviderStatusUpdated}
      />

      <section className="settings-row !border-b-0 !pb-0">
        <details className="settings-disclosure">
          <summary className="flex items-center justify-between text-[13.5px] font-semibold text-ink-primary">
            <span>Codex Hook 配置</span>
            <span className="text-[11.5px] font-normal text-ink-muted">只读</span>
          </summary>
          <p className="text-[12.5px] leading-relaxed text-ink-muted">
            可选的项目 Hook 可让 Codex 将权限审批请求转发到当前聊天室。服务端不会自动修改你的 Hook 文件。
          </p>
          <div className="flex justify-end">
            <button
              type="button"
              className="btn-secondary"
              disabled={!health?.codexHook}
              onClick={() => {
                const snippet = JSON.stringify(health?.codexHook ?? {}, null, 2);
                void copyTextToClipboard(snippet).then((ok) => {
                  if (ok) setCopiedHook(true);
                });
              }}
            >
              {copiedHook ? <Check size={13} /> : <Copy size={13} />}
              <span>{copiedHook ? '已复制 JSON' : '复制 JSON'}</span>
            </button>
          </div>
          <pre className="preview">{JSON.stringify(health?.codexHook, null, 2)}</pre>
        </details>
      </section>
    </div>
  );
}
