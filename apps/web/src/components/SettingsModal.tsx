import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_APPROVAL_MODE,
  type AgyUsageSnapshot,
  type ApprovalMode,
  type ProviderSettingsStatus,
  type SiwcAuthStatus,
  type UtilityAiSettingsStatus,
} from '@l2y/shared';
import { ArrowLeft, Search, X } from 'lucide-react';
import {
  getAgentsHealth,
  getSettings,
  getSiwcStatus,
  getUtilityAiSettings,
  setDefaultPersona,
  updateSettings,
} from '../api/client.js';
import { CustomAgentManager } from './CustomAgentManager.js';
import { McpManager } from './McpManager.js';
import { MemoryManager } from './MemoryManager.js';
import { Modal } from './Modal.js';
import { PersonaEditor, type PersonaOptions } from './PersonaEditor.js';
import { PluginManager } from './PluginManager.js';
import { SkillManager } from './SkillManager.js';
import { CollaboratorsPanel, type AgentsHealthState } from './settings/CollaboratorsPanel.js';
import { GeneralSettings } from './settings/GeneralSettings.js';
import { ProviderSettingsPanel } from './settings/ProviderSettingsPanel.js';
import { SettingsSearch } from './settings/SettingsSearch.js';
import { UtilityAiSettingsPanel } from './settings/UtilityAiSettingsPanel.js';
import {
  SETTINGS_NAV_GROUPS,
  SETTINGS_TAB_META,
  type ProviderChannelId,
  type SettingsNavigateOptions,
  type SettingsSubView,
  type SettingsTab,
} from './settings/types.js';

export type { SettingsTab };

export function SettingsModal({
  initialTab = 'General',
  workspacePath,
  agyUsage,
  agyUsageLoading,
  agyUsageError,
  onLoadAgyUsage,
  onDeletePersona,
  onExtensionsChanged,
  onOpenPluginConsole,
  onDefaultPersonaChange,
  defaultApprovalMode,
  safetyGuardReady,
  onDefaultApprovalModeChange,
  onUtilityAiChanged,
  onClose,
  ...options
}: Omit<
  PersonaOptions,
  'tools' | 'toolDefinitions' | 'onDelete' | 'workspacePath' | 'initialPersonaId'
> & {
  initialTab?: SettingsTab;
  workspacePath?: string;
  agyUsage?: AgyUsageSnapshot | null;
  agyUsageLoading?: boolean;
  agyUsageError?: string;
  onLoadAgyUsage?: (refresh?: boolean) => Promise<void>;
  onDeletePersona?: (id: string, fallbackPersonaId: string) => void;
  onExtensionsChanged?: () => void;
  onOpenPluginConsole?: (pluginId: string) => void;
  onDefaultPersonaChange?: (personaId: string) => Promise<void> | void;
  defaultApprovalMode?: ApprovalMode;
  safetyGuardReady?: boolean;
  onDefaultApprovalModeChange?: (mode: ApprovalMode) => void;
  onUtilityAiChanged?: (next: UtilityAiSettingsStatus) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [searchQuery, setSearchQuery] = useState('');
  const [subView, setSubView] = useState<SettingsSubView | null>(null);
  const [providerChannel, setProviderChannel] = useState<ProviderChannelId>('chatgpt-oauth');
  const [personaJumpId, setPersonaJumpId] = useState<string | undefined>();
  const [localDefaultId, setLocalDefaultId] = useState(options.defaultId);

  const [health, setHealth] = useState<AgentsHealthState>();
  const [healthLoading, setHealthLoading] = useState(false);
  const [healthError, setHealthError] = useState('');
  const [providerStatus, setProviderStatus] = useState<ProviderSettingsStatus>();
  const [utilityAiStatus, setUtilityAiStatus] = useState<UtilityAiSettingsStatus>();
  const [siwcStatus, setSiwcStatus] = useState<SiwcAuthStatus | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const navRefs = useRef<Partial<Record<SettingsTab, HTMLButtonElement | null>>>({});
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const onDefaultApprovalModeChangeRef = useRef(onDefaultApprovalModeChange);
  onDefaultApprovalModeChangeRef.current = onDefaultApprovalModeChange;
  const suppressNextCancelRef = useRef(false);
  const backdropDismissRef = useRef(false);

  useEffect(() => {
    setLocalDefaultId(options.defaultId);
  }, [options.defaultId]);

  useEffect(() => {
    const raf = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, []);

  const refreshHealth = useCallback(async () => {
    setHealthLoading(true);
    setHealthError('');
    try {
      setHealth(await getAgentsHealth());
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : '获取智能体状态失败');
    } finally {
      setHealthLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshHealth();
    void getSettings()
      .then((next) => {
        setProviderStatus(next);
        onDefaultApprovalModeChangeRef.current?.(next.defaultApprovalMode);
      })
      .catch(() => {});
    void getUtilityAiSettings().then(setUtilityAiStatus).catch(() => {});
    void getSiwcStatus().then(setSiwcStatus).catch(() => {});
  }, [refreshHealth]);

  const effectiveDefaultId = onDefaultPersonaChange ? options.defaultId : localDefaultId;
  const handleDefaultPersonaChange = useCallback(
    async (personaId: string) => {
      if (onDefaultPersonaChange) {
        await onDefaultPersonaChange(personaId);
        return;
      }
      await setDefaultPersona(personaId);
      setLocalDefaultId(personaId);
    },
    [onDefaultPersonaChange],
  );

  const effectiveDefaultApprovalMode: ApprovalMode =
    providerStatus?.defaultApprovalMode ?? defaultApprovalMode ?? DEFAULT_APPROVAL_MODE;
  const effectiveSafetyGuardReady = utilityAiStatus
    ? Boolean(
      utilityAiStatus.safetyGuardReady
      ?? (utilityAiStatus.apiKeySource !== 'none' && utilityAiStatus.apiKeySource !== 'oauth'),
    )
    : Boolean(safetyGuardReady);
  const handleDefaultApprovalModeChange = useCallback(async (mode: ApprovalMode) => {
    const next = await updateSettings({ defaultApprovalMode: mode });
    setProviderStatus(next);
    onDefaultApprovalModeChangeRef.current?.(next.defaultApprovalMode);
  }, []);

  const isSearching = searchQuery.trim().length > 0;

  useEffect(() => {
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [tab, isSearching, subView?.title]);

  useEffect(() => {
    if (isSearching) return;
    navRefs.current[tab]?.scrollIntoView({
      block: 'nearest',
      inline: 'center',
    });
  }, [tab, isSearching]);

  function navigateToTab(nextTab: SettingsTab, navOptions?: SettingsNavigateOptions) {
    setSearchQuery('');
    setSubView(null);
    setTab(nextTab);
    if (navOptions?.providerChannel) {
      setProviderChannel(navOptions.providerChannel);
    }
    if (navOptions?.personaId) {
      setPersonaJumpId(navOptions.personaId);
    } else if (nextTab !== 'Personas') {
      setPersonaJumpId(undefined);
    }
  }

  const activeMeta = SETTINGS_TAB_META[tab];
  const headerTitle = isSearching
    ? '搜索设置'
    : subView
      ? subView.title
      : activeMeta.label;
  const headerSubtitle = isSearching
    ? '跨分类即时调整偏好或直达对应模块'
    : subView
      ? undefined
      : activeMeta.description;

  return (
    <Modal
      bare
      title="工作室设置"
      className="settings"
      onClose={onClose}
      onBeforeCancel={() => {
        if (backdropDismissRef.current) {
          backdropDismissRef.current = false;
          return false;
        }
        if (suppressNextCancelRef.current) {
          suppressNextCancelRef.current = false;
          return true;
        }
        if (searchQueryRef.current.length > 0) {
          setSearchQuery('');
          searchInputRef.current?.focus();
          return true;
        }
        return false;
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          backdropDismissRef.current = false;
          if (searchQueryRef.current.length > 0) {
            event.preventDefault();
            suppressNextCancelRef.current = true;
            setSearchQuery('');
            searchInputRef.current?.focus();
          }
        }
      }}
      onKeyUp={(event) => {
        if (event.key === 'Escape') {
          window.queueMicrotask(() => {
            suppressNextCancelRef.current = false;
          });
        }
      }}
      onPointerDown={(event) => {
        const dialog = event.currentTarget;
        const rect = dialog.getBoundingClientRect();
        const outside =
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom;
        backdropDismissRef.current = outside;
        if (outside) {
          suppressNextCancelRef.current = false;
        }
      }}
    >
      <div className="settings-workbench">
        <aside className="settings-rail" aria-label="设置导航">
          <div className="settings-rail-top">
            <div className="settings-search-box">
              <Search size={14} className="shrink-0 text-[var(--ink-muted)]" />
              <input
                ref={searchInputRef}
                type="search"
                autoFocus
                aria-label="搜索设置"
                placeholder="搜索设置..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="settings-search-clear"
                  title="清空搜索"
                  aria-label="清空搜索"
                  onClick={() => {
                    setSearchQuery('');
                    searchInputRef.current?.focus();
                  }}
                >
                  <X size={13} />
                </button>
              )}
            </div>
            <button
              type="button"
              className="icon-btn settings-mobile-close"
              title="关闭设置"
              aria-label="关闭设置"
              onClick={onClose}
            >
              <X size={17} />
            </button>
          </div>

          <nav className="settings-nav" aria-label="设置分类">
            {SETTINGS_NAV_GROUPS.map((group) => (
              <div key={group.id} className="settings-nav-group">
                <div className="settings-nav-group-label">{group.label}</div>
                <div className="settings-nav-group-items">
                  {group.items.map((item) => {
                    const Icon = item.Icon;
                    const active = !isSearching && tab === item.id;
                    return (
                      <button
                        key={item.id}
                        ref={(el) => {
                          navRefs.current[item.id] = el;
                        }}
                        type="button"
                        className="settings-nav-item"
                        aria-current={active ? 'page' : undefined}
                        onClick={() => navigateToTab(item.id)}
                      >
                        <Icon size={15} />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>
        </aside>

        <section className="settings-main" aria-label="设置内容区">
          <header className="settings-header">
            <div className="min-w-0 flex-1">
              {!isSearching && subView ? (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className="settings-back-btn"
                    onClick={subView.onBack}
                  >
                    <ArrowLeft size={14} />
                    <span>返回</span>
                  </button>
                  <span className="text-[12.5px] text-[var(--ink-muted)]">
                    {activeMeta.label}
                  </span>
                  <span className="text-[12.5px] text-[var(--ink-muted)]" aria-hidden="true">
                    /
                  </span>
                  <h1 className="dialog-title truncate">{headerTitle}</h1>
                </div>
              ) : (
                <>
                  <h1 className="dialog-title truncate">{headerTitle}</h1>
                  {headerSubtitle && <p className="dialog-subtitle truncate">{headerSubtitle}</p>}
                </>
              )}
            </div>

            <button
              type="button"
              className="icon-btn settings-desktop-close"
              title="关闭设置"
              aria-label="关闭设置"
              onClick={onClose}
            >
              <X size={17} />
            </button>
          </header>

          <div ref={contentRef} className="settings-content">
            {isSearching ? (
              <SettingsSearch
                query={searchQuery}
                onQueryChange={setSearchQuery}
                personas={options.personas}
                defaultId={effectiveDefaultId}
                onChangeDefaultPersona={handleDefaultPersonaChange}
                defaultApprovalMode={effectiveDefaultApprovalMode}
                safetyGuardReady={effectiveSafetyGuardReady}
                onChangeDefaultApprovalMode={handleDefaultApprovalModeChange}
                providerStatus={providerStatus}
                onProviderStatusUpdated={setProviderStatus}
                utilityAiStatus={utilityAiStatus}
                siwcStatus={siwcStatus}
                health={health}
                onRefreshHealth={refreshHealth}
                onNavigate={navigateToTab}
              />
            ) : (
              <>
                {tab === 'General' && (
                  <GeneralSettings
                    personas={options.personas}
                    defaultId={effectiveDefaultId}
                    onChangeDefaultPersona={handleDefaultPersonaChange}
                    onOpenPersonaEditor={(personaId) =>
                      navigateToTab('Personas', { personaId })
                    }
                    defaultApprovalMode={effectiveDefaultApprovalMode}
                    safetyGuardReady={effectiveSafetyGuardReady}
                    onChangeDefaultApprovalMode={handleDefaultApprovalModeChange}
                    onOpenUtilityAiSettings={() => navigateToTab('Utility AI')}
                  />
                )}
                {tab === 'API & Models' && (
                  <ProviderSettingsPanel
                    status={providerStatus}
                    siwcStatus={siwcStatus}
                    selectedChannel={providerChannel}
                    onSelectChannel={setProviderChannel}
                    onStatusUpdated={setProviderStatus}
                    onSiwcStatusChange={setSiwcStatus}
                    onRefreshHealth={refreshHealth}
                    personas={options.personas}
                    currentId={options.currentId}
                    defaultId={effectiveDefaultId}
                    onApplyModel={options.onSave}
                  />
                )}
                {tab === 'Utility AI' && (
                  <UtilityAiSettingsPanel
                    status={utilityAiStatus}
                    onStatusUpdated={(next) => {
                      setUtilityAiStatus(next);
                      onUtilityAiChanged?.(next);
                    }}
                  />
                )}
                {tab === 'Personas' && (
                  <PersonaEditor
                    {...options}
                    defaultId={effectiveDefaultId}
                    initialPersonaId={personaJumpId}
                    workspacePath={workspacePath}
                    tools={health?.tools ?? []}
                    toolDefinitions={health?.toolDefinitions}
                    onDelete={onDeletePersona}
                  />
                )}
                {tab === 'Agents' && (
                  <CustomAgentManager
                    workspacePath={workspacePath}
                    tools={health?.tools ?? []}
                    toolDefinitions={health?.toolDefinitions}
                    onChanged={onExtensionsChanged}
                    onSubViewChange={setSubView}
                  />
                )}
                {tab === 'Collaborators' && (
                  <CollaboratorsPanel
                    health={health}
                    loading={healthLoading}
                    error={healthError}
                    onRefresh={refreshHealth}
                    providerStatus={providerStatus}
                    onProviderStatusUpdated={setProviderStatus}
                    agyUsage={agyUsage}
                    agyUsageLoading={agyUsageLoading}
                    agyUsageError={agyUsageError}
                    onLoadAgyUsage={onLoadAgyUsage}
                  />
                )}
                {tab === 'Skills' && (
                  <SkillManager
                    workspacePath={workspacePath}
                    onChanged={onExtensionsChanged}
                    onSubViewChange={setSubView}
                  />
                )}
                {tab === 'Plugins' && (
                  <PluginManager
                    workspacePath={workspacePath}
                    onChanged={onExtensionsChanged}
                    onOpenConsole={onOpenPluginConsole}
                    onSubViewChange={setSubView}
                  />
                )}
                {tab === 'MCP' && (
                  <McpManager
                    workspacePath={workspacePath}
                    onChanged={onExtensionsChanged}
                    onSubViewChange={setSubView}
                  />
                )}
                {tab === 'Memory' && <MemoryManager workspacePath={workspacePath} />}
              </>
            )}
          </div>
        </section>
      </div>
    </Modal>
  );
}
