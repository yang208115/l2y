import type { MutableRefObject } from 'react';
import {
  Activity,
  BarChart3,
  Clock,
  File,
  Files,
  Gauge,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Package,
  PanelLeft,
  PanelRight,
  Plus,
  Sparkles,
  SquareTerminal,
  Users,
  X,
} from 'lucide-react';
import {
  findWorkbenchTool,
  type WorkbenchToolDescriptor,
} from '../registry.js';
import type { WorkbenchTab } from './types-and-helpers.js';

export function TabIcon({ descriptor }: { descriptor?: WorkbenchToolDescriptor }) {
  switch (descriptor?.icon) {
    case 'files':
      return <Files size={13.5} className="shrink-0" />;
    case 'file':
      return <File size={13.5} className="shrink-0" />;
    case 'terminal':
      return <SquareTerminal size={13.5} className="shrink-0" />;
    case 'side_question':
      return <MessageSquarePlus size={13.5} className="shrink-0" />;
    case 'package':
      return <Package size={13.5} className="shrink-0" />;
    case 'teamwork':
      return <Users size={13.5} className="shrink-0" />;
    case 'activity':
      return <Activity size={13.5} className="shrink-0" />;
    case 'bar_chart':
      return <BarChart3 size={13.5} className="shrink-0" />;
    case 'clock':
      return <Clock size={13.5} className="shrink-0" />;
    case 'gauge':
      return <Gauge size={13.5} className="shrink-0" />;
    case 'sparkles':
    default:
      return <Sparkles size={13.5} className="shrink-0" />;
  }
}

interface WorkbenchTopChromeProps {
  isSingleLauncher: boolean;
  tabs: WorkbenchTab[];
  activeTabId?: string;
  baseDomId: string;
  maximized: boolean;
  toolRegistry: readonly WorkbenchToolDescriptor[];
  tabButtonRefs: MutableRefObject<Record<string, HTMLButtonElement | null>>;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onAddLauncherTab: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
}

export function WorkbenchTopChrome({
  isSingleLauncher,
  tabs,
  activeTabId,
  baseDomId,
  maximized,
  toolRegistry,
  tabButtonRefs,
  onSelectTab,
  onCloseTab,
  onAddLauncherTab,
  onToggleMaximize,
  onClose,
}: WorkbenchTopChromeProps) {
  return (
    <header className="flex h-[38px] shrink-0 items-center justify-between gap-2 border-b border-[var(--wb-border)] bg-[var(--wb-chrome)] px-2">
      {isSingleLauncher ? (
        <div className="flex items-center gap-1.5">
          <span
            className="inline-flex size-[26px] items-center justify-center rounded-[6px] text-[var(--wb-muted)]"
            aria-hidden="true"
          >
            <PanelLeft size={14} />
          </span>
        </div>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <div
            role="tablist"
            aria-label="Workbench tabs"
            className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {tabs.map((tab) => {
              const isSelected = tab.id === activeTabId;
              const tabDomId = `${baseDomId}-tab-${tab.id}`;
              return (
                <div
                  key={tab.id}
                  className="group relative inline-flex shrink-0 items-center rounded-full border border-transparent text-[var(--wb-muted)] transition-[background-color,color] duration-120 ease-in-out hover:bg-[color-mix(in_srgb,var(--wb-hover)_70%,transparent)] hover:text-[var(--wb-ink-secondary)] data-[selected=true]:border-[var(--wb-border-strong)] data-[selected=true]:bg-[var(--wb-surface)] data-[selected=true]:text-[var(--wb-ink)] data-[selected=true]:shadow-[0_1px_2px_rgba(0,0,0,0.06)] forced-colors:data-[selected=true]:border-[Highlight] forced-colors:data-[selected=true]:outline-1 forced-colors:data-[selected=true]:outline-[Highlight]"
                  data-selected={isSelected ? 'true' : undefined}
                >
                  <button
                    ref={(el) => {
                      tabButtonRefs.current[tab.id] = el;
                    }}
                    id={tabDomId}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className="relative inline-flex h-[26px] items-center justify-center gap-1.5 rounded-full ps-2.5 pe-[22px] text-[12px] font-medium text-inherit aria-selected:font-semibold"
                    onClick={() => onSelectTab(tab.id)}
                  >
                    <TabIcon descriptor={findWorkbenchTool(toolRegistry, tab.kind)} />
                    <span className="max-w-[132px] overflow-hidden text-ellipsis whitespace-nowrap">
                      {tab.title}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="absolute end-1 inline-flex size-4 items-center justify-center rounded-full p-0 text-[var(--wb-muted)] opacity-0 group-hover:opacity-85 group-focus-within:opacity-85 group-data-[selected=true]:opacity-85 hover:bg-[var(--wb-hover)] hover:text-[var(--wb-ink)] hover:opacity-100! [@media(hover:none)]:opacity-85 [@media(pointer:coarse)]:size-5"
                    title={`关闭 ${tab.title}`}
                    aria-label={`关闭 ${tab.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(tab.id);
                    }}
                  >
                    <X size={11.5} />
                  </button>
                </div>
              );
            })}
          </div>

          <button
            type="button"
            className="wb-icon-btn"
            title="新建标签页"
            aria-label="新建标签页"
            onClick={onAddLauncherTab}
          >
            <Plus size={15} />
          </button>
        </div>
      )}

      <div className="inline-flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          className="wb-icon-btn max-[960px]:hidden"
          title={maximized ? '还原侧边栏宽度' : '最大化工作台侧边栏'}
          aria-label={maximized ? '还原侧边栏宽度' : '最大化工作台侧边栏'}
          onClick={onToggleMaximize}
        >
          {maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
        <button
          type="button"
          className="wb-icon-btn max-[960px]:inline-flex max-[960px]:w-auto max-[960px]:gap-1 max-[960px]:px-2 max-[960px]:text-[12px] max-[960px]:font-medium max-[960px]:text-[var(--wb-ink-secondary)]"
          title="收起右侧工作台"
          aria-label="收起右侧工作台"
          onClick={onClose}
        >
          <PanelRight size={15} className="max-[960px]:hidden" />
          <X size={14} className="hidden max-[960px]:inline" />
          <span className="hidden max-[960px]:inline">返回对话</span>
        </button>
      </div>
    </header>
  );
}
