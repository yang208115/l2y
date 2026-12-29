import { useCallback, useEffect, useState } from 'react';
import type { RemoteAccessInterface, RemoteAccessStatus } from '@l2y/shared';
import { Check, Copy, RefreshCw, ShieldAlert } from 'lucide-react';
import { getRemoteAccessSettings, updateRemoteAccessSettings } from '../../api/client.js';
import { copyTextToClipboard } from '../../lib/clipboard.js';
import { cn } from '@/lib/utils';

function parseOriginsDraft(text: string): string[] {
  return text
    .split(/[\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function isWildcardHostInput(host: string): boolean {
  const trimmed = host.trim().replace(/^\[|\]$/g, '');
  return trimmed === '0.0.0.0' || trimmed === '::';
}

function isLoopbackHostInput(host: string): boolean {
  const trimmed = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return trimmed === '127.0.0.1' || trimmed === '::1' || trimmed === 'localhost';
}

function interfaceKindLabel(kind: RemoteAccessInterface['kind']): string {
  if (kind === 'tailscale') return 'Tailscale / Headscale';
  if (kind === 'lan') return '局域网';
  return '其他网卡';
}

function sourceLabel(source: RemoteAccessStatus['source']): string {
  if (source === 'local') return '本地数据库';
  if (source === 'env') return '环境变量 L2Y_TRUSTED_ORIGINS';
  return '默认';
}

export function RemoteAccessSettingsControl() {
  const [status, setStatus] = useState<RemoteAccessStatus | null>(null);
  const [host, setHost] = useState('127.0.0.1');
  const [port, setPort] = useState('5174');
  const [originsText, setOriginsText] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [copiedUrl, setCopiedUrl] = useState('');

  const applyStatus = useCallback((next: RemoteAccessStatus, syncDraft = true) => {
    setStatus(next);
    if (syncDraft) {
      setHost(next.host);
      setPort(String(next.port));
      setOriginsText(next.trustedOrigins.join('\n'));
    }
  }, []);

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError('');
    try {
      const next = await getRemoteAccessSettings();
      applyStatus(next, !isRefresh);
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取远程访问配置失败');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [applyStatus]);

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    if (!copiedUrl) return;
    const timer = window.setTimeout(() => setCopiedUrl(''), 1600);
    return () => window.clearTimeout(timer);
  }, [copiedUrl]);

  async function submit(targetEnabled: boolean) {
    if (saving) return;
    setSaving(true);
    setNote('');
    setError('');
    try {
      const parsedPort = Number.parseInt(port.trim(), 10);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        setError('监听端口必须是 1 到 65535 之间的整数。');
        return;
      }
      const nextHost = host.trim();
      if (!nextHost) {
        setError('请填写监听地址（例如 Tailscale / Headscale 分配的 100.64.x.x）。');
        return;
      }
      const trustedOrigins = parseOriginsDraft(originsText);
      const updated = await updateRemoteAccessSettings({
        enabled: targetEnabled,
        host: nextHost,
        port: parsedPort,
        trustedOrigins,
      });
      applyStatus(updated, true);
      if (targetEnabled && updated.running) {
        setNote(`已开启并保存至数据库，当前监听 ${updated.listeningAddress ?? updated.host}:${updated.listeningPort ?? updated.port}。`);
      } else if (!targetEnabled) {
        setNote(
          status?.running
            ? '已停用私有网直连并保存配置至数据库。'
            : '配置已保存至数据库（直连未开启）。',
        );
      } else {
        setNote('配置已保存至数据库。');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存远程访问配置失败');
    } finally {
      setSaving(false);
    }
  }

  function handlePickInterface(iface: RemoteAccessInterface) {
    setHost(iface.address);
    const currentPort = Number.parseInt(port.trim(), 10);
    if (isLoopbackHostInput(host) && currentPort === 5174) {
      setPort('5173');
    }
    setNote('');
    setError('');
  }

  const showWildcardWarning = isWildcardHostInput(host);
  const running = Boolean(status?.running);
  const failed = Boolean(status?.enabled && !status.running && status.lastError);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <span
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-medium',
              running
                ? 'border-good/40 bg-good/10 text-good'
                : failed
                  ? 'border-danger/40 bg-danger/10 text-danger'
                  : 'border-border bg-subtle text-ink-secondary',
            )}
          >
            <span
              className={cn(
                'size-1.5 rounded-full',
                running ? 'bg-good' : failed ? 'bg-danger' : 'bg-ink-muted',
              )}
              aria-hidden="true"
            />
            {loading ? '读取中...' : running ? '运行中' : failed ? '监听失败' : '未启用'}
          </span>
          {status && (
            <span className="text-ink-muted">
              当前来源：{sourceLabel(status.source)}
            </span>
          )}
        </div>
        <button
          type="button"
          className="btn-secondary px-2.5 py-1 text-[12px]"
          disabled={refreshing || saving}
          onClick={() => void load(true)}
        >
          <RefreshCw size={12} className={refreshing ? 'animate-spin' : undefined} />
          <span>刷新网卡</span>
        </button>
      </div>

      {running && status && status.accessUrls.length > 0 && (
        <div className="flex flex-col gap-1.5 rounded-lg border border-good/30 bg-good/5 px-3 py-2">
          <div className="text-[12px] font-medium text-ink-secondary">
            组网设备浏览器可直接打开：
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {status.accessUrls.map((url) => (
              <div
                key={url}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1 text-[12px]"
              >
                <code className="font-mono text-ink-primary">{url}</code>
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink-primary"
                  onClick={() => {
                    void copyTextToClipboard(url).then((ok) => {
                      if (ok) setCopiedUrl(url);
                    });
                  }}
                >
                  {copiedUrl === url ? <Check size={11} /> : <Copy size={11} />}
                  <span>{copiedUrl === url ? '已复制' : '复制'}</span>
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {status && status.detectedInterfaces.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-[12px] text-ink-muted">检测到的本机网卡（点击填入监听地址）：</span>
          <div className="flex flex-wrap gap-1.5">
            {status.detectedInterfaces.map((iface) => {
              const selected = host.trim() === iface.address;
              return (
                <button
                  key={`${iface.interfaceName}-${iface.address}`}
                  type="button"
                  disabled={saving}
                  onClick={() => handlePickInterface(iface)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] transition-colors',
                    selected
                      ? 'border-brand/50 bg-brand-soft text-brand-ink'
                      : 'border-border bg-surface text-ink-secondary hover:border-border-strong hover:bg-hover hover:text-ink-primary',
                  )}
                >
                  <span className="font-mono">{iface.address}</span>
                  <span className="text-[11px] opacity-75">
                    {iface.interfaceName} · {interfaceKindLabel(iface.kind)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[minmax(0,1fr)_120px]">
        <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">
          <span>监听地址</span>
          <input
            type="text"
            className="settings-text-input font-mono"
            placeholder="例如 100.64.0.2"
            value={host}
            disabled={saving}
            onChange={(e) => {
              setHost(e.target.value);
              setNote('');
              setError('');
            }}
          />
        </label>
        <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">
          <span>监听端口</span>
          <input
            type="number"
            min={1}
            max={65535}
            className="settings-text-input font-mono"
            placeholder="5173"
            value={port}
            disabled={saving}
            onChange={(e) => {
              setPort(e.target.value);
              setNote('');
              setError('');
            }}
          />
        </label>
      </div>

      {showWildcardWarning && (
        <div className="flex items-start gap-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[12px] text-ink-primary">
          <ShieldAlert size={14} className="mt-0.5 shrink-0 text-warn" aria-hidden="true" />
          <span>
            当前监听 <code>{host.trim()}</code> 会向整个局域网暴露无登录校验的完整工作台与终端权限。建议改填 Tailscale / Headscale 分配的具体 <code>100.64.x.x</code> 地址。
          </span>
        </div>
      )}

      <label className="flex flex-col gap-1 text-[12px] text-ink-secondary">
        <span>受信任来源白名单（可选，每行一个或用逗号分隔）</span>
        <textarea
          rows={2}
          className="settings-text-input min-h-[58px] resize-y font-mono text-[12px]"
          placeholder={'http://arch.hs.internal:5173\nhttps://l2y.example.com'}
          value={originsText}
          disabled={saving}
          onChange={(e) => {
            setOriginsText(e.target.value);
            setNote('');
            setError('');
          }}
        />
        <span className="text-[11.5px] text-ink-muted">
          开启直连时会自动信任上方监听地址（如 <code>http://100.64.x.x:5173</code>）。若同时使用 MagicDNS 域名或 <code>tailscale serve</code> 反代，请在此填入精确的 <code>http://</code> 或 <code>https://</code> 来源（不要带路径）。
        </span>
      </label>

      {status && status.effectiveTrustedOrigins.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-ink-muted">
          <span>当前生效白名单：</span>
          {status.effectiveTrustedOrigins.map((origin) => (
            <code
              key={origin}
              className="rounded border border-border bg-subtle px-1.5 py-0.5 font-mono text-ink-secondary"
            >
              {origin}
            </code>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="btn-primary px-3 py-1.5 text-[12.5px]"
          disabled={saving || loading}
          onClick={() => void submit(true)}
        >
          {saving ? '应用中...' : status?.enabled ? '保存更改' : '保存并开启'}
        </button>
        {status?.enabled ? (
          <button
            type="button"
            className="btn-secondary px-3 py-1.5 text-[12.5px]"
            disabled={saving || loading}
            onClick={() => void submit(false)}
          >
            停用直连
          </button>
        ) : (
          <button
            type="button"
            className="btn-secondary px-3 py-1.5 text-[12.5px]"
            disabled={saving || loading}
            onClick={() => void submit(false)}
          >
            仅保存配置
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3 text-[12px]">
        {note && <span role="status" className="success font-medium">{note}</span>}
        {error && <span role="alert" className="text-danger">{error}</span>}
        {!error && status?.lastError && (
          <span role="alert" className="text-danger">上次监听错误：{status.lastError}</span>
        )}
      </div>
    </div>
  );
}
