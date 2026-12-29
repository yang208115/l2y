import { useEffect, useId, useState } from 'react';
import { DEFAULT_APPROVAL_MODE, type ApprovalMode, type Persona } from '@l2y/shared';
import {
  Check,
  Copy,
  Moon,
  RotateCcw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Volume2,
} from 'lucide-react';
import { getShareSettings, updateShareSettings } from '../../api/client.js';
import { DEFAULT_SOUND_ENABLED, playNotificationSound, useSoundEnabled } from '../../sound.js';
import { copyTextToClipboard } from '../../lib/clipboard.js';
import { DEFAULT_COLOR_SCHEME, useColorScheme, type ColorScheme } from '../../theme.js';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { PetSettingsControl } from './PetSettingsControl.js';
import { RemoteAccessSettingsControl } from './RemoteAccessSettingsControl.js';

export function ThemeSettingControl({ compact = false }: { compact?: boolean }) {
  const { override, setScheme } = useColorScheme();
  const isNonDefault = override !== DEFAULT_COLOR_SCHEME;

  const options: ReadonlyArray<{
    value: ColorScheme;
    title: string;
    subtitle: string;
    swatchBg: string;
    swatchInk: string;
    swatchAccent: string;
  }> = [
    {
      value: 'light',
      title: '浅色 · 暖米白',
      subtitle: '柔和纸感与暖棕色点缀',
      swatchBg: '#faf7f2',
      swatchInk: '#2b2620',
      swatchAccent: '#a66a3e',
    },
    {
      value: 'dark',
      title: '深色 · 深咖',
      subtitle: '低眩光深烘培夜间配色',
      swatchBg: '#1a1714',
      swatchInk: '#f3ede3',
      swatchAccent: '#d49b6a',
    },
  ];

  return (
    <div className="flex flex-col gap-2">
      <div className={compact ? 'grid grid-cols-1 gap-2 sm:grid-cols-2' : 'grid grid-cols-1 gap-2.5 sm:grid-cols-2'}>
        {options.map((opt) => {
          const active = override === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              className="justify-start gap-2.5 rounded-[11px] border border-border bg-canvas px-3 py-2.5 hover:border-border-strong hover:bg-subtle aria-pressed:border-brand aria-pressed:bg-[color-mix(in_srgb,var(--accent-soft)_55%,var(--bg-surface))]"
              aria-pressed={active}
              onClick={() => setScheme(opt.value)}
            >
              <span
                className="relative inline-grid h-7 w-[34px] shrink-0 place-items-center overflow-hidden rounded-[7px] border border-border-strong"
                style={{ background: opt.swatchBg, color: opt.swatchInk }}
                aria-hidden="true"
              >
                <span className="absolute inset-x-0 top-0 h-1" style={{ background: opt.swatchAccent }} />
                {opt.value === 'light' ? <Sun size={13} /> : <Moon size={13} />}
              </span>
              <span className="min-w-0 flex-1 text-left">
                <span className="block text-[13px] font-semibold text-ink-primary">
                  {opt.title}
                </span>
                <span className="block truncate text-[11.5px] text-ink-muted">
                  {opt.subtitle}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {isNonDefault && (
        <div className="flex justify-end">
          <button
            type="button"
            className="h-[26px] gap-[5px] rounded-[7px] px-2 text-[11.5px] font-[550] text-ink-muted hover:enabled:bg-subtle hover:enabled:text-ink-primary"
            onClick={() => setScheme(DEFAULT_COLOR_SCHEME)}
          >
            <RotateCcw size={12} />
            <span>恢复默认（浅色）</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function SoundSettingControl() {
  const { enabled, setEnabled } = useSoundEnabled();
  const isNonDefault = enabled !== DEFAULT_SOUND_ENABLED;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <label className="inline-flex cursor-pointer items-center gap-2.5">
          <Switch
            aria-label="开启通知音效"
            checked={enabled}
            onCheckedChange={(checked) => setEnabled(checked)}
          />
          <span className="text-[13px] font-medium text-ink-primary">
            {enabled ? '已开启提示音' : '已静音'}
          </span>
        </label>
        <button
          type="button"
          className="btn-secondary px-2.5 py-1 text-[12px]"
          onClick={() => playNotificationSound('approval', { force: true })}
        >
          <Volume2 size={13} />
          <span>试听提示音</span>
        </button>
      </div>
      {isNonDefault && (
        <button
          type="button"
          className="h-[26px] gap-[5px] rounded-[7px] px-2 text-[11.5px] font-[550] text-ink-muted hover:enabled:bg-subtle hover:enabled:text-ink-primary"
          onClick={() => setEnabled(DEFAULT_SOUND_ENABLED, { playPreview: true })}
        >
          <RotateCcw size={12} />
          <span>恢复默认（开启）</span>
        </button>
      )}
    </div>
  );
}

export function DefaultPersonaSettingControl({
  personas,
  defaultId,
  onChangeDefaultPersona,
  onOpenPersonaEditor,
}: {
  personas: Persona[];
  defaultId: string;
  onChangeDefaultPersona: (personaId: string) => Promise<void> | void;
  onOpenPersonaEditor?: (personaId?: string) => void;
}) {
  const [saving, setSaving] = useState(false);
  const [statusNote, setStatusNote] = useState('');
  const [error, setError] = useState('');

  const defaultBuiltinExists = personas.some((p) => p.id === 'default-personal');
  const canReset = defaultBuiltinExists && defaultId !== 'default-personal';

  async function selectPersona(nextId: string) {
    if (!nextId || nextId === defaultId || saving) return;
    setSaving(true);
    setError('');
    setStatusNote('');
    try {
      await onChangeDefaultPersona(nextId);
      setStatusNote('已生效');
    } catch (err) {
      setError(err instanceof Error ? err.message : '设置默认人设失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="新对话默认人设"
          className="settings-inline-select min-w-[210px] flex-1"
          disabled={saving || personas.length === 0}
          value={defaultId}
          onChange={(e) => void selectPersona(e.target.value)}
        >
          {personas.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} · {p.provider} ({p.model})
            </option>
          ))}
        </select>
        {onOpenPersonaEditor && (
          <button
            type="button"
            className="btn-secondary shrink-0 px-2.5 py-1.5 text-[12px]"
            onClick={() => onOpenPersonaEditor(defaultId)}
          >
            编辑人设
          </button>
        )}
        {canReset && (
          <button
            type="button"
            className="h-[26px] gap-[5px] rounded-[7px] px-2 text-[11.5px] font-[550] text-ink-muted hover:enabled:bg-subtle hover:enabled:text-ink-primary"
            disabled={saving}
            onClick={() => void selectPersona('default-personal')}
          >
            <RotateCcw size={12} />
            <span>恢复默认</span>
          </button>
        )}
      </div>
      {statusNote && (
        <span role="status" className="success text-[12px] font-medium">
          {statusNote}
        </span>
      )}
      {error && (
        <span role="alert" className="text-[12px]">
          {error}
        </span>
      )}
    </div>
  );
}

const DEFAULT_APPROVAL_OPTIONS: ReadonlyArray<{
  value: ApprovalMode;
  label: string;
  description: string;
  Icon: typeof Shield;
}> = [
  {
    value: 'manual',
    label: '手动审批',
    description: '高危工具与文件写入前弹窗等待你确认',
    Icon: Shield,
  },
  {
    value: 'ai_guard',
    label: 'AI 安全风控',
    description: '千问决策模型初审，低危放行、高危拦截，可疑项由辅助 AI 结合上下文复审后放行或转人工',
    Icon: ShieldAlert,
  },
  {
    value: 'auto',
    label: '自动批准',
    description: '新会话内所有工具调用直接放行（高信任场景）',
    Icon: ShieldCheck,
  },
];

export function DefaultApprovalModeSettingControl({
  value,
  safetyGuardReady,
  disabled = false,
  compact = false,
  onChange,
  onOpenUtilityAiSettings,
}: {
  value: ApprovalMode;
  safetyGuardReady: boolean;
  disabled?: boolean;
  compact?: boolean;
  onChange: (next: ApprovalMode) => Promise<void> | void;
  onOpenUtilityAiSettings?: () => void;
}) {
  const baseId = useId();
  const groupName = `${baseId}-default-approval-mode`;
  const [saving, setSaving] = useState(false);
  const [statusNote, setStatusNote] = useState('');
  const [error, setError] = useState('');

  const canReset = value !== DEFAULT_APPROVAL_MODE;

  async function selectMode(nextMode: ApprovalMode) {
    if (nextMode === value || saving || disabled) return;
    setSaving(true);
    setError('');
    setStatusNote('');
    try {
      await onChange(nextMode);
      setStatusNote('已生效');
    } catch (err) {
      setError(err instanceof Error ? err.message : '设置默认审批模式失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <fieldset className="m-0 min-w-0 border-0 p-0">
        <legend className="visually-hidden">新对话默认审批模式</legend>
        <div className="flex flex-col gap-2">
          {DEFAULT_APPROVAL_OPTIONS.map((opt) => {
            const inputId = `${baseId}-${opt.value}`;
            const active = value === opt.value;
            const Icon = opt.Icon;
            return (
              <div key={opt.value} className="relative">
                <input
                  type="radio"
                  id={inputId}
                  name={groupName}
                  value={opt.value}
                  className="visually-hidden peer"
                  checked={active}
                  disabled={disabled || saving}
                  onChange={() => void selectMode(opt.value)}
                />
                <label
                  htmlFor={inputId}
                  className={cn(
                    'flex cursor-pointer flex-col gap-1 rounded-[11px] border border-border bg-canvas transition-[border-color,background-color] duration-150 peer-not-disabled:hover:border-border-strong peer-not-disabled:hover:bg-subtle peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-brand peer-disabled:cursor-not-allowed peer-disabled:opacity-65 data-[checked=true]:border-brand data-[checked=true]:bg-[color-mix(in_srgb,var(--accent-soft)_55%,var(--bg-surface))] data-[mode=auto]:data-[checked=true]:border-warn-border data-[mode=auto]:data-[checked=true]:bg-[color-mix(in_srgb,var(--warn-soft)_70%,var(--bg-surface))]',
                    compact ? 'px-3 py-2' : 'px-3 py-2.5',
                  )}
                  data-mode={opt.value}
                  data-checked={active ? 'true' : 'false'}
                >
                  <span className="flex items-center gap-2">
                    <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-brand-ink">
                      {active ? <Check size={14} aria-hidden="true" /> : null}
                    </span>
                    <Icon
                      size={14}
                      className="shrink-0 text-ink-secondary"
                      aria-hidden="true"
                    />
                    <span className="text-[13px] font-semibold text-ink-primary">
                      {opt.label}
                    </span>
                    {opt.value === 'ai_guard' && (
                      <span
                        className={cn(
                          'ms-auto rounded-full px-1.5 py-px text-[10.5px] font-[550]',
                          safetyGuardReady
                            ? 'bg-good-soft text-good'
                            : 'bg-warn-soft text-warn',
                        )}
                      >
                        {safetyGuardReady ? '复用辅助 AI 密钥' : '未配置辅助 AI 密钥'}
                      </span>
                    )}
                  </span>
                  <span className="pl-6 text-[12px] leading-snug text-ink-muted">
                    {opt.description}
                  </span>
                </label>
              </div>
            );
          })}
        </div>
      </fieldset>

      {value === 'ai_guard' && !safetyGuardReady && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warn-border bg-warn-soft px-3 py-2 text-[12px] text-ink-primary">
          <span>尚未配置辅助 AI 密钥，开启 AI 安全风控时将自动降级为人工确认。</span>
          {onOpenUtilityAiSettings && (
            <button
              type="button"
              className="btn-secondary shrink-0 px-2.5 py-1 text-[11.5px]"
              onClick={onOpenUtilityAiSettings}
            >
              前往辅助 AI 配置
            </button>
          )}
        </div>
      )}

      {(statusNote || error || canReset) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-h-[18px]">
            {statusNote && (
              <span role="status" className="success text-[12px] font-medium">
                {statusNote}
              </span>
            )}
            {error && (
              <span role="alert" className="text-[12px]">
                {error}
              </span>
            )}
          </div>
          {canReset && (
            <button
              type="button"
              className="h-[26px] gap-[5px] rounded-[7px] px-2 text-[11.5px] font-[550] text-ink-muted hover:enabled:bg-subtle hover:enabled:text-ink-primary"
              disabled={disabled || saving}
              onClick={() => void selectMode(DEFAULT_APPROVAL_MODE)}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>恢复默认（手动审批）</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

interface GeneralSettingsProps {
  personas: Persona[];
  defaultId: string;
  onChangeDefaultPersona: (personaId: string) => Promise<void> | void;
  onOpenPersonaEditor: (personaId?: string) => void;
  defaultApprovalMode: ApprovalMode;
  safetyGuardReady: boolean;
  onChangeDefaultApprovalMode: (mode: ApprovalMode) => Promise<void> | void;
  onOpenUtilityAiSettings: () => void;
}

/**
 * General studio preferences: theme, notification sound, default persona, and default approval mode for new rooms.
 * All changes take effect immediately without a save button.
 */
export function GeneralSettings({
  personas,
  defaultId,
  onChangeDefaultPersona,
  onOpenPersonaEditor,
  defaultApprovalMode,
  safetyGuardReady,
  onChangeDefaultApprovalMode,
  onOpenUtilityAiSettings,
}: GeneralSettingsProps) {
  return (
    <div className="flex flex-col">
      <section className="settings-row">
        <div className="settings-row-head">
          <div>
            <h2 className="settings-row-title">外观主题</h2>
            <p className="settings-row-desc">
              在暖米白浅色与深咖深色之间即时切换，并与侧边栏快捷按钮保持同步。
            </p>
          </div>
        </div>
        <ThemeSettingControl />
      </section>

      <section className="settings-row">
        <div className="settings-row-head">
          <div>
            <h2 className="settings-row-title">通知音效</h2>
            <p className="settings-row-desc">
              当工具调用需要审批、智能体发起提问或任务完成时播放轻提示音。
            </p>
          </div>
        </div>
        <SoundSettingControl />
      </section>

      <section className="settings-row">
        <div className="settings-row-head">
          <div>
            <h2 className="settings-row-title">网页像素伙伴</h2>
            <p className="settings-row-desc">
              召唤 Codex 风格像素小伙伴在网页上自由散步、玩玩具球，并实时播报思考与待审批状态。
            </p>
          </div>
        </div>
        <PetSettingsControl />
      </section>

      <section className="settings-row">
        <div className="settings-row-head">
          <div>
            <h2 className="settings-row-title">新对话默认人设</h2>
            <p className="settings-row-desc">
              新建聊天室或独立对话时默认选用的个人助手人设与模型配置，切换后即时生效。
            </p>
          </div>
        </div>
        <DefaultPersonaSettingControl
          personas={personas}
          defaultId={defaultId}
          onChangeDefaultPersona={onChangeDefaultPersona}
          onOpenPersonaEditor={onOpenPersonaEditor}
        />
      </section>

      <section className="settings-row">
        <div className="settings-row-head">
          <div>
            <h2 className="settings-row-title">新对话默认审批模式</h2>
            <p className="settings-row-desc">
              新建聊天室或独立对话时默认采用的工具审批策略，切换后即时生效，不影响已有会话的当前设置。
            </p>
          </div>
        </div>
        <DefaultApprovalModeSettingControl
          value={defaultApprovalMode}
          safetyGuardReady={safetyGuardReady}
          onChange={onChangeDefaultApprovalMode}
          onOpenUtilityAiSettings={onOpenUtilityAiSettings}
        />
      </section>

      <section className="settings-row">
        <div className="settings-row-head">
          <div>
            <h2 className="settings-row-title">私有网直连（Tailscale / Headscale）</h2>
            <p className="settings-row-desc">
              将配置保存在本地数据库中，保存后即时生效，无需修改 .env 或重启服务。后端主服务仍保持监听 127.0.0.1，仅在指定私有网卡上开放工作台；若组网内含他人设备，请配合 ACL 限制访问。
            </p>
          </div>
        </div>
        <RemoteAccessSettingsControl />
      </section>

      <section className="settings-row">
        <div className="settings-row-head">
          <div>
            <h2 className="settings-row-title">外部 AI 分享与反代</h2>
            <p className="settings-row-desc">
              设置公网反代域名（如 https://share.example.com）。l2y 服务端内置边界隔离：反代流量仅放行 /s/*，阻止访问主服务 /api/*。
            </p>
          </div>
        </div>
        <SharePublicSettingsControl />
      </section>
    </div>
  );
}

const NGINX_SNIPPET = `location /s/ {
    proxy_pass http://127.0.0.1:4321;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    client_max_body_size 55m;
    proxy_read_timeout 90s;
}`;

const CADDY_SNIPPET = `share.example.com {
    handle /s/* {
        reverse_proxy 127.0.0.1:4321
    }
    respond 404
}`;

const TUNNEL_SNIPPET = `ingress:
  - hostname: share.example.com
    path: ^/s/.*$
    service: http://127.0.0.1:4321
  - service: http_status:404`;

function SharePublicSettingsControl() {
  const [url, setUrl] = useState('');
  const [source, setSource] = useState<'local' | 'env' | 'none'>('none');
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [copiedSnippet, setCopiedSnippet] = useState('');

  useEffect(() => {
    void getShareSettings()
      .then((res) => {
        setUrl(res.sharePublicBaseUrl);
        setSource(res.sharePublicBaseUrlSource);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!copiedSnippet) return;
    const t = window.setTimeout(() => setCopiedSnippet(''), 1600);
    return () => window.clearTimeout(t);
  }, [copiedSnippet]);

  async function save(nextUrl: string) {
    setSaving(true);
    setNote('');
    setError('');
    try {
      const res = await updateShareSettings({ sharePublicBaseUrl: nextUrl });
      setUrl(res.sharePublicBaseUrl);
      setSource(res.sharePublicBaseUrlSource);
      setNote(res.sharePublicBaseUrl ? '已保存' : '已清空');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="url"
          className="settings-text-input min-w-[240px] flex-1"
          placeholder="https://share.example.com"
          value={url}
          disabled={saving}
          onChange={(e) => {
            setUrl(e.target.value);
            setNote('');
            setError('');
          }}
        />
        <button
          type="button"
          className="btn-primary px-3 py-1.5 text-[12.5px]"
          disabled={saving}
          onClick={() => void save(url)}
        >
          {saving ? '保存中...' : '保存域名'}
        </button>
        {url && (
          <button
            type="button"
            className="btn-secondary px-2.5 py-1.5 text-[12.5px]"
            disabled={saving}
            onClick={() => void save('')}
          >
            清空
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3 text-[12px] text-ink-muted">
        <span>
          当前来源：{source === 'local' ? '本地设置' : source === 'env' ? '环境变量 L2Y_SHARE_PUBLIC_URL' : '未配置（仅本机地址）'}
        </span>
        {note && <span role="status" className="success font-medium">{note}</span>}
        {error && <span role="alert" className="text-danger">{error}</span>}
      </div>

      <details className="rounded-lg border border-border bg-subtle px-3 py-2 text-[12px]">
        <summary className="cursor-pointer font-medium text-ink-secondary">
          查看前端反代配置示例（仅转发 /s/*）
        </summary>
        <div className="mt-2.5 flex flex-col gap-2.5">
          {[
            { key: 'nginx', label: 'Nginx', code: NGINX_SNIPPET },
            { key: 'caddy', label: 'Caddy', code: CADDY_SNIPPET },
            { key: 'tunnel', label: 'Cloudflare Tunnel', code: TUNNEL_SNIPPET },
          ].map((item) => (
            <div key={item.key} className="rounded border border-border bg-surface p-2">
              <div className="mb-1 flex items-center justify-between">
                <span className="font-semibold text-ink-primary">{item.label}</span>
                <button
                  type="button"
                  className="btn-secondary px-2 py-0.5 text-[11px]"
                  onClick={() => {
                    void copyTextToClipboard(item.code).then((ok) => {
                      if (ok) setCopiedSnippet(item.key);
                    });
                  }}
                >
                  {copiedSnippet === item.key ? <Check size={11} /> : <Copy size={11} />}
                  <span>{copiedSnippet === item.key ? '已复制' : '复制'}</span>
                </button>
              </div>
              <pre className="m-0 overflow-x-auto text-[11.5px] leading-snug text-ink-secondary">{item.code}</pre>
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}
