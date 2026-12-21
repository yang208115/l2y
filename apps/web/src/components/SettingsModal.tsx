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
import { cn } from '@/lib/utils';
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
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden max-md:flex-col">
        <aside
          className="flex min-h-0 w-[222px] shrink-0 flex-col border-r border-border bg-rail max-md:w-full max-md:border-r-0 max-md:border-b"
          aria-label="设置导航"
        >
          <div className="flex shrink-0 items-center gap-2 px-3 pt-3.5 pb-2.5 max-md:px-3 max-md:pt-2.5 max-md:pb-1.5">
            <div className="relative flex h-[34px] min-w-0 flex-1 items-center gap-[7px] rounded-[9px] border border-border bg-surface pr-2 pl-2.5 transition-[border-color] duration-150 focus-within:border-brand">
              <Search size={14} className="shrink-0 text-ink-muted" />
              <input
                ref={searchInputRef}
                type="search"
                autoFocus
                aria-label="搜索设置"
                placeholder="搜索设置..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="min-w-0 flex-1 border-0 bg-transparent p-0 text-[12.5px] leading-[1.4] text-ink-primary placeholder:text-ink-muted focus:outline-none max-md:text-[16px] [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-cancel-button]:appearance-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  className="h-[22px] w-[22px] shrink-0 rounded-[6px] text-ink-muted hover:bg-hover hover:text-ink-primary"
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
              className="icon-btn hidden max-md:inline-flex"
              title="关闭设置"
              aria-label="关闭设置"
              onClick={onClose}
            >
              <X size={17} />
            </button>
          </div>

          <nav
            className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2.5 pt-1 pb-3.5 max-md:flex-none max-md:flex-row max-md:items-center max-md:gap-1 max-md:overflow-x-auto max-md:overflow-y-hidden max-md:px-3 max-md:pt-1 max-md:pb-2.5 max-md:[scroll-padding-inline:12px] max-md:[scroll-snap-type:inline_proximity] max-md:[scrollbar-width:none] max-md:[&::-webkit-scrollbar]:hidden"
            aria-label="设置分类"
          >
            {SETTINGS_NAV_GROUPS.map((group, groupIndex) => (
              <div
                key={group.id}
                className={cn(
                  'max-md:contents',
                  groupIndex > 0 && 'mt-2.5 border-t border-border pt-2.5 max-md:m-0 max-md:border-0 max-md:p-0',
                )}
              >
                <div className="px-[9px] pt-0.5 pb-[5px] text-[11px] font-[650] tracking-[0.02em] text-ink-muted max-md:hidden">
                  {group.label}
                </div>
                <div className="flex flex-col gap-0.5 max-md:contents">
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
                        className="relative h-[34px] w-full justify-start gap-[9px] rounded-[8px] pr-2.5 pl-3 text-left text-[13px] font-medium whitespace-nowrap text-ink-secondary hover:bg-hover hover:text-ink-primary aria-[current=page]:bg-surface aria-[current=page]:font-semibold aria-[current=page]:text-ink-primary aria-[current=page]:before:absolute aria-[current=page]:before:top-[7px] aria-[current=page]:before:bottom-[7px] aria-[current=page]:before:left-0 aria-[current=page]:before:rounded-r-[3px] aria-[current=page]:before:border-s-[3px] aria-[current=page]:before:border-brand aria-[current=page]:before:content-[''] max-md:h-8 max-md:w-auto max-md:flex-none max-md:snap-start max-md:px-[11px] max-md:aria-[current=page]:before:top-auto max-md:aria-[current=page]:before:right-2 max-md:aria-[current=page]:before:bottom-0 max-md:aria-[current=page]:before:left-2 max-md:aria-[current=page]:before:rounded-t-[2px] max-md:aria-[current=page]:before:rounded-br-none max-md:aria-[current=page]:before:border-s-0 max-md:aria-[current=page]:before:border-b-[2.5px]"
                        aria-current={active ? 'page' : undefined}
                        onClick={() => navigateToTab(item.id)}
                      >
                        <Icon size={15} className={cn(active && 'text-brand-ink')} />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>
        </aside>

        <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface" aria-label="设置内容区">
          <header className="flex shrink-0 items-center justify-between gap-3.5 border-b border-border bg-surface px-6 pt-[15px] pb-[13px] max-md:px-3.5 max-md:py-2.5">
            <div className="min-w-0 flex-1">
              {!isSearching && subView ? (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className="h-7 rounded-[7px] border border-border bg-canvas px-[9px] text-[12px] font-[550] text-ink-secondary hover:border-border-strong hover:bg-subtle hover:text-ink-primary"
                    onClick={subView.onBack}
                  >
                    <ArrowLeft size={14} />
                    <span>返回</span>
                  </button>
                  <span className="text-[12.5px] text-ink-muted">
                    {activeMeta.label}
                  </span>
                  <span className="text-[12.5px] text-ink-muted" aria-hidden="true">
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
              className="icon-btn max-md:hidden"
              title="关闭设置"
              aria-label="关闭设置"
              onClick={onClose}
            >
              <X size={17} />
            </button>
          </header>

          <div ref={contentRef} className="min-h-0 flex-1 overflow-y-auto px-6 pt-5 pb-[26px] max-md:p-3.5">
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
