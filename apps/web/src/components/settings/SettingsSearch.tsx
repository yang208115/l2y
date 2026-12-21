import type {
  ApprovalMode,
  Persona,
  ProviderSettingsStatus,
  SiwcAuthStatus,
  UtilityAiSettingsStatus,
} from '@l2y/shared';
import { ArrowRight, SearchX } from 'lucide-react';
import type { AgentsHealthState } from './CollaboratorsPanel.js';
import {
  DefaultApprovalModeSettingControl,
  DefaultPersonaSettingControl,
  SoundSettingControl,
  ThemeSettingControl,
} from './GeneralSettings.js';
import { MaxHandoffsControl } from './MaxHandoffsControl.js';
import { PetSettingsControl } from './PetSettingsControl.js';
import {
  ApiKeyInlineControl,
  OpenaiBaseUrlInlineControl,
} from './ProviderSettingsPanel.js';
import {
  matchSettingsSearch,
  SEARCH_SUGGESTION_CHIPS,
  SETTINGS_SEARCH_INDEX,
  type SettingsSearchEntry,
} from './searchIndex.js';
import type { SettingsNavigateOptions, SettingsTab } from './types.js';

interface SettingsSearchProps {
  query: string;
  onQueryChange: (next: string) => void;
  personas: Persona[];
  defaultId: string;
  onChangeDefaultPersona: (personaId: string) => Promise<void> | void;
  defaultApprovalMode: ApprovalMode;
  safetyGuardReady: boolean;
  onChangeDefaultApprovalMode: (mode: ApprovalMode) => Promise<void> | void;
  providerStatus?: ProviderSettingsStatus;
  onProviderStatusUpdated: (next: ProviderSettingsStatus) => void;
  utilityAiStatus?: UtilityAiSettingsStatus;
  siwcStatus: SiwcAuthStatus | null;
  health?: AgentsHealthState;
  onRefreshHealth: () => void | Promise<void>;
  onNavigate: (tab: SettingsTab, options?: SettingsNavigateOptions) => void;
}

/**
 * Cross-page settings search results: renders inline controls for scalar preferences
 * and direct jump cards for list/detail modules.
 */
export function SettingsSearch({
  query,
  onQueryChange,
  personas,
  defaultId,
  onChangeDefaultPersona,
  defaultApprovalMode,
  safetyGuardReady,
  onChangeDefaultApprovalMode,
  providerStatus,
  onProviderStatusUpdated,
  utilityAiStatus,
  siwcStatus,
  health,
  onRefreshHealth,
  onNavigate,
}: SettingsSearchProps) {
  const dynamicPersonaEntries: SettingsSearchEntry[] = personas.map((p) => ({
    id: `persona-item-${p.id}`,
    tab: 'Personas',
    categoryLabel: '人设',
    title: `${p.name}${p.id === defaultId ? '（默认）' : ''}`,
    description: `${p.provider} · ${p.model}${p.systemPrompt ? ` — ${p.systemPrompt.slice(0, 64)}` : ''}`,
    keywords: ['人设', 'persona', p.name, p.model, p.provider],
    kind: 'jump',
    navigateOptions: { personaId: p.id },
  }));

  const matches = matchSettingsSearch([...SETTINGS_SEARCH_INDEX, ...dynamicPersonaEntries], query);

  if (matches.length === 0) {
    return (
      <div className="settings-search-empty">
        <SearchX size={28} className="text-[var(--ink-muted)]" />
        <div className="text-[14px] font-semibold text-[var(--ink-primary)]">
          没有找到与「{query.trim()}」匹配的设置项
        </div>
        <p className="max-w-md text-[12.5px] text-[var(--ink-muted)]">
          试试搜索设置名称、环境变量名、协作者或常用关键词：
        </p>
        <div className="flex flex-wrap justify-center gap-1.5">
          {SEARCH_SUGGESTION_CHIPS.map((chip) => (
            <button
              key={chip}
              type="button"
              className="recent-ws-chip"
              onClick={() => onQueryChange(chip)}
            >
              {chip}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="btn-secondary mt-1"
          onClick={() => onQueryChange('')}
        >
          清空搜索词
        </button>
      </div>
    );
  }

  function renderJumpSummary(entry: SettingsSearchEntry): string | undefined {
    if (entry.id === 'provider-siwc') {
      if (!siwcStatus) return '正在检查登录状态';
      if (!siwcStatus.available) return '非回环监听已禁用';
      if (siwcStatus.connected && siwcStatus.codexReady) {
        return `已连接 Codex 订阅：${siwcStatus.email ?? siwcStatus.name ?? 'ChatGPT 账号'}`;
      }
      if (siwcStatus.connected && siwcStatus.sharingEnabled) {
        return `已连接：${siwcStatus.email ?? siwcStatus.name ?? 'ChatGPT 账号'}`;
      }
      return siwcStatus.connected ? '待授权订阅额度' : '未登录';
    }
    if (entry.id === 'utility-ai' && utilityAiStatus) {
      if (!utilityAiStatus.configured) return '未配置模型或密钥';
      const enabled: string[] = [];
      if (utilityAiStatus.translateReasoning) enabled.push('思考翻译');
      if (utilityAiStatus.translatePlan) enabled.push('计划翻译');
      if (utilityAiStatus.autoTitleOnPlan) enabled.push('自动生成标题');
      if (utilityAiStatus.safetyGuardAskUserReview) enabled.push('风控复审');
      return `${utilityAiStatus.provider} (${utilityAiStatus.model})${enabled.length ? ` · 已开 ${enabled.join(' / ')}` : ''}`;
    }
    if (entry.id === 'collab-status' && health?.agents) {
      return health.agents
        .map((a) => `@${a.kind} ${a.ok ? '可用' : '不可用'}`)
        .join(' · ');
    }
    return undefined;
  }

  function renderInlineControl(entry: SettingsSearchEntry) {
    switch (entry.kind) {
      case 'theme':
        return <ThemeSettingControl compact />;
      case 'sound':
        return <SoundSettingControl />;
      case 'pets':
        return <PetSettingsControl compact />;
      case 'default_persona':
        return (
          <DefaultPersonaSettingControl
            personas={personas}
            defaultId={defaultId}
            onChangeDefaultPersona={onChangeDefaultPersona}
            onOpenPersonaEditor={(personaId) => onNavigate('Personas', { personaId })}
          />
        );
      case 'default_approval_mode':
        return (
          <DefaultApprovalModeSettingControl
            compact
            value={defaultApprovalMode}
            safetyGuardReady={safetyGuardReady}
            onChange={onChangeDefaultApprovalMode}
            onOpenUtilityAiSettings={() => onNavigate('Utility AI')}
          />
        );
      case 'openai_key':
        return (
          <ApiKeyInlineControl
            channel="openai"
            status={providerStatus}
            onStatusUpdated={(next) => {
              onProviderStatusUpdated(next);
              void onRefreshHealth();
            }}
          />
        );
      case 'openai_base_url':
        return (
          <OpenaiBaseUrlInlineControl
            status={providerStatus}
            onStatusUpdated={(next) => {
              onProviderStatusUpdated(next);
              void onRefreshHealth();
            }}
          />
        );
      case 'anthropic_key':
        return (
          <ApiKeyInlineControl
            channel="anthropic"
            status={providerStatus}
            onStatusUpdated={(next) => {
              onProviderStatusUpdated(next);
              void onRefreshHealth();
            }}
          />
        );
      case 'google_key':
        return (
          <ApiKeyInlineControl
            channel="google"
            status={providerStatus}
            onStatusUpdated={(next) => {
              onProviderStatusUpdated(next);
              void onRefreshHealth();
            }}
          />
        );
      case 'max_handoffs':
        return (
          <MaxHandoffsControl
            compact
            status={providerStatus}
            onStatusUpdated={onProviderStatusUpdated}
          />
        );
      default:
        return null;
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between text-[12px] text-[var(--ink-muted)]">
        <span>找到 {matches.length} 个相关设置</span>
        <span>按 Esc 清空搜索词</span>
      </div>

      <div className="settings-section-list">
        {matches.map((entry) => {
          const inlineBody = entry.kind !== 'jump' ? renderInlineControl(entry) : null;
          const jumpSummary = entry.kind === 'jump' ? renderJumpSummary(entry) : undefined;

          return (
            <section key={entry.id} className="settings-search-item">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="settings-search-breadcrumb">
                    <span>{entry.categoryLabel}</span>
                    <span aria-hidden="true">·</span>
                    <span className="text-[var(--ink-primary)]">{entry.title}</span>
                  </div>
                  <p className="mt-1 text-[12.5px] text-[var(--ink-muted)]">
                    {entry.description}
                  </p>
                  {jumpSummary && (
                    <p className="mt-1 text-[12px] font-medium text-[var(--ink-secondary)]">
                      {jumpSummary}
                    </p>
                  )}
                </div>

                <button
                  type="button"
                  className={
                    entry.kind === 'jump'
                      ? 'btn-secondary shrink-0 px-2.5 py-1 text-[12px]'
                      : 'settings-jump-link shrink-0'
                  }
                  onClick={() => onNavigate(entry.tab, entry.navigateOptions)}
                >
                  <span>{entry.kind === 'jump' ? `前往「${entry.categoryLabel}」` : '前往分类'}</span>
                  <ArrowRight size={13} />
                </button>
              </div>

              {inlineBody && <div className="mt-2.5">{inlineBody}</div>}
            </section>
          );
        })}
      </div>
    </div>
  );
}
