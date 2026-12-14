import { useState } from 'react';
import type { Persona } from '@l2y/shared';
import { Moon, RotateCcw, Sun, Volume2 } from 'lucide-react';
import { DEFAULT_SOUND_ENABLED, playNotificationSound, useSoundEnabled } from '../../sound.js';
import { DEFAULT_COLOR_SCHEME, useColorScheme, type ColorScheme } from '../../theme.js';
import { PetSettingsControl } from './PetSettingsControl.js';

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
              className="theme-card"
              aria-pressed={active}
              onClick={() => setScheme(opt.value)}
            >
              <span
                className="theme-swatch"
                style={{ background: opt.swatchBg, color: opt.swatchInk }}
                aria-hidden="true"
              >
                <span className="theme-swatch-bar" style={{ background: opt.swatchAccent }} />
                {opt.value === 'light' ? <Sun size={13} /> : <Moon size={13} />}
              </span>
              <span className="min-w-0 flex-1 text-left">
                <span className="block text-[13px] font-semibold text-[var(--ink-primary)]">
                  {opt.title}
                </span>
                <span className="block truncate text-[11.5px] text-[var(--ink-muted)]">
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
            className="settings-reset-btn"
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
          <input
            type="checkbox"
            role="switch"
            className="toggle-switch"
            aria-label="开启通知音效"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          <span className="text-[13px] font-medium text-[var(--ink-primary)]">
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
          className="settings-reset-btn"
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
            className="settings-reset-btn"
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

interface GeneralSettingsProps {
  personas: Persona[];
  defaultId: string;
  onChangeDefaultPersona: (personaId: string) => Promise<void> | void;
  onOpenPersonaEditor: (personaId?: string) => void;
}

/**
 * General studio preferences: theme, notification sound, and default persona for new rooms.
 * All changes take effect immediately without a save button.
 */
export function GeneralSettings({
  personas,
  defaultId,
  onChangeDefaultPersona,
  onOpenPersonaEditor,
}: GeneralSettingsProps) {
  return (
    <div className="settings-section-list">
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
    </div>
  );
}
