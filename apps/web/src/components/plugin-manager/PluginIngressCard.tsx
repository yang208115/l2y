import type { PluginIngressStatus } from '@l2y/shared';
import { ChevronDown, ChevronRight, Globe } from 'lucide-react';
import { formatExternalUrl } from './helpers.js';

export function PluginIngressCard({
  ingress,
  ingressOpen,
  onToggleOpen,
  ingressHost,
  onChangeHost,
  ingressPort,
  onChangePort,
  ingressBusy,
  onSaveIngress,
}: {
  ingress: PluginIngressStatus;
  ingressOpen: boolean;
  onToggleOpen: () => void;
  ingressHost: string;
  onChangeHost: (next: string) => void;
  ingressPort: string;
  onChangePort: (next: string) => void;
  ingressBusy: boolean;
  onSaveIngress: (targetEnabled: boolean) => void;
}) {
  return (
    <section className="settings-card grid gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Globe size={14} />
          <strong className="text-[12.5px] text-[var(--ink-primary)]">
            插件外部入口（局域网 / 反向 WS）
          </strong>
          {ingress.running ? (
            <span className="status-pill text-emerald-600 dark:text-emerald-400">
              运行中 · {ingress.listeningAddress ?? ingress.host}:{ingress.listeningPort ?? ingress.port}
            </span>
          ) : ingress.lastError ? (
            <span className="status-pill text-[var(--danger)]">配置异常</span>
          ) : (
            <span className="status-pill">未开启（仅本机）</span>
          )}
        </div>
        <button
          type="button"
          className="btn-secondary px-2 py-1 text-[11.5px]"
          onClick={onToggleOpen}
        >
          {ingressOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span>{ingressOpen ? '收起' : '配置外部入口'}</span>
        </button>
      </div>

      {ingress.lastError && (
        <div className="rounded-lg border border-[var(--danger)]/35 bg-[var(--danger)]/10 px-3 py-2 text-[11.5px] text-[var(--danger)]">
          {ingress.lastError}
        </div>
      )}

      {ingressOpen && (
        <form
          className="grid gap-2.5 border-t border-[var(--border)] pt-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            onSaveIngress(true);
          }}
        >
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_140px]">
            <label className="grid gap-1 text-[12px]">
              <span className="font-medium text-[var(--ink-primary)]">监听地址</span>
              <input
                type="text"
                value={ingressHost}
                placeholder="0.0.0.0 或具体局域网 IP"
                onChange={(e) => onChangeHost(e.target.value)}
              />
            </label>
            <label className="grid gap-1 text-[12px]">
              <span className="font-medium text-[var(--ink-primary)]">端口</span>
              <input
                type="number"
                min={1}
                max={65535}
                value={ingressPort}
                placeholder="4322"
                onChange={(e) => onChangePort(e.target.value)}
              />
            </label>
          </div>

          <p className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11.5px] text-[var(--ink-primary)]">
            安全说明：独立端口仅开放 <code>/ws/plugins/*</code> 和 <code>/api/plugins/*/ext/*</code>，主服务继续锁定在 <code>127.0.0.1</code>，不影响工作台、本地文件与插件管理。开启后请务必为 OneBot 等插件设置强 Access Token。
          </p>

          {ingress.running && ingress.listeningPort && ingress.reachableHosts.length > 0 && (
            <div className="grid gap-1 text-[11.5px] text-[var(--ink-secondary)]">
              <span>检测到的可达地址（反向 WS 示例）：</span>
              <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
                {ingress.reachableHosts.map((host) => {
                  const sampleUrl = formatExternalUrl(
                    'ws',
                    host,
                    ingress.listeningPort!,
                    '/ws/plugins/onebot-v11',
                  );
                  return (
                    <span key={host} className="status-pill">
                      {sampleUrl}
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2">
            {(ingress.enabled || ingress.running) && (
              <button
                type="button"
                className="btn-secondary text-[var(--danger)]"
                disabled={ingressBusy}
                onClick={() => onSaveIngress(false)}
              >
                停用外部入口
              </button>
            )}
            <button type="submit" className="btn-primary" disabled={ingressBusy}>
              {ingressBusy
                ? '应用中...'
                : ingress.running
                  ? '保存并应用'
                  : '开启并监听'}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
