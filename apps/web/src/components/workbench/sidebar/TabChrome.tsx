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
    <header className="wb-top-chrome">
      {isSingleLauncher ? (
        <div className="wb-chrome-left">
          <span className="wb-chrome-menu-badge" aria-hidden="true">
            <PanelLeft size={14} />
          </span>
        </div>
      ) : (
        <div className="wb-chrome-tabs-wrap">
          <div role="tablist" aria-label="Workbench tabs" className="wb-tablist">
            {tabs.map((tab) => {
              const isSelected = tab.id === activeTabId;
              const tabDomId = `${baseDomId}-tab-${tab.id}`;
              return (
                <div
                  key={tab.id}
                  className="wb-tab-pill-wrap"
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
                    className="wb-tab-pill"
                    onClick={() => onSelectTab(tab.id)}
                  >
                    <TabIcon descriptor={findWorkbenchTool(toolRegistry, tab.kind)} />
                    <span className="wb-tab-pill-label">{tab.title}</span>
                  </button>
                  <button
                    type="button"
                    className="wb-tab-pill-close"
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

      <div className="wb-chrome-right">
        <button
          type="button"
          className="wb-icon-btn"
          title={maximized ? '还原侧边栏宽度' : '最大化工作台侧边栏'}
          aria-label={maximized ? '还原侧边栏宽度' : '最大化工作台侧边栏'}
          onClick={onToggleMaximize}
        >
          {maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
        <button
          type="button"
          className="wb-icon-btn"
          title="收起右侧工作台"
          aria-label="收起右侧工作台"
          onClick={onClose}
        >
          <PanelRight size={15} />
        </button>
      </div>
    </header>
  );
}
