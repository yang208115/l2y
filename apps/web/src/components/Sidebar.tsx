import { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Cpu,
  Folder,
  FolderOpen,
  FolderPlus,
  Moon,
  PanelLeftClose,
  PawPrint,
  Plus,
  Search,
  Settings,
  Sun,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { Room, Workspace } from '@l2y/shared';
import { formatRelativeTime, workspaceDisplayLabels } from '../format.js';
import { ServerBrand } from './ServerBrand.js';

interface Props {
  rooms: Room[];
  workspaces: Workspace[];
  current?: Room;
  activeWorkspacePath: string;
  collapsedWorkspaces: Record<string, boolean>;
  online: boolean;
  dark: boolean;
  soundEnabled: boolean;
  petsEnabled: boolean;
  activeView: 'chat' | 'plugin-console';
  runningRuntimePluginCount: number;
  hasRuntimePlugins: boolean;
  onOpenPluginConsole: () => void;
  onToggleWorkspace: (path: string) => void;
  onToggleTheme: () => void;
  onToggleSound: () => void;
  onTogglePets: () => void;
  onCollapse: () => void;
  onSettings: () => void;
  onNewChat: (workspacePath: string) => void;
  onAddWorkspace: () => void;
  onRemoveWorkspace: (path: string) => void;
  onSelect: (id: string) => void;
  onDelete: (room: Room) => void;
}

interface WorkspaceGroup {
  path: string;
  label: string;
  totalRooms: number;
  rooms: Room[];
  lastActivity: number;
}

const DEFAULT_VISIBLE_SESSIONS = 5;

interface CollapsibleSessionListProps {
  rooms: Room[];
  currentId?: string;
  groupLabel: string;
  expanded: boolean;
  searching: boolean;
  onToggleExpand: () => void;
  onSelect: (id: string) => void;
  onDelete: (room: Room) => void;
}

/** Render a session list capped at 5 rows unless expanded or filtering. */
function CollapsibleSessionList({
  rooms,
  currentId,
  groupLabel,
  expanded,
  searching,
  onToggleExpand,
  onSelect,
  onDelete,
}: CollapsibleSessionListProps) {
  const hasOverflow = !searching && rooms.length > DEFAULT_VISIBLE_SESSIONS;
  const visibleRooms =
    hasOverflow && !expanded ? rooms.slice(0, DEFAULT_VISIBLE_SESSIONS) : rooms;
  const hiddenCount = rooms.length - DEFAULT_VISIBLE_SESSIONS;
  const toggleText = expanded ? '收起其余对话' : `展开其余 ${hiddenCount} 条对话`;

  return (
    <>
      {visibleRooms.map((room) => {
        const isCurrent = currentId === room.id;
        return (
          <div key={room.id} className={isCurrent ? 'session-row current' : 'session-row'}>
            <button
              type="button"
              className="session-link"
              title={room.title}
              onClick={() => onSelect(room.id)}
            >
              <div className="session-link-top">
                <span className="session-title">{room.title}</span>
                <span className="session-time">{formatRelativeTime(room.updatedAt)}</span>
              </div>
            </button>
            <button
              type="button"
              title="删除会话"
              aria-label={`删除 ${room.title}`}
              className="session-delete"
              onClick={() => onDelete(room)}
            >
              <Trash2 size={14} />
            </button>
          </div>
        );
      })}
      {hasOverflow && (
        <button
          type="button"
          className="session-overflow-toggle"
          aria-expanded={expanded}
          aria-label={`${toggleText}（${groupLabel}）`}
          onClick={onToggleExpand}
        >
          {expanded ? (
            <ChevronUp size={13} aria-hidden="true" />
          ) : (
            <ChevronDown size={13} aria-hidden="true" />
          )}
          <span>{toggleText}</span>
        </button>
      )}
    </>
  );
}

export function Sidebar(props: Props) {
  const {
    rooms,
    workspaces,
    current,
    activeWorkspacePath,
    collapsedWorkspaces,
    dark,
    online,
  } = props;
  const [query, setQuery] = useState('');
  const [expandedWorkspaces, setExpandedWorkspaces] = useState<Record<string, boolean>>({});
  const [independentExpanded, setIndependentExpanded] = useState(false);
  const prevCurrentIdRef = useRef<string | undefined>(undefined);
  const q = query.trim().toLowerCase();

  useEffect(() => {
    if (!current?.id) {
      prevCurrentIdRef.current = undefined;
      return;
    }
    if (prevCurrentIdRef.current === current.id) {
      return;
    }
    prevCurrentIdRef.current = current.id;

    if (current.workspacePath) {
      const wsPath = current.workspacePath;
      const groupRooms = rooms
        .filter((r) => r.workspacePath === wsPath)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const index = groupRooms.findIndex((r) => r.id === current.id);
      if (index >= DEFAULT_VISIBLE_SESSIONS) {
        setExpandedWorkspaces((prev) => (prev[wsPath] ? prev : { ...prev, [wsPath]: true }));
      }
    } else {
      const indRooms = rooms
        .filter((r) => !r.workspacePath)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const index = indRooms.findIndex((r) => r.id === current.id);
      if (index >= DEFAULT_VISIBLE_SESSIONS) {
        setIndependentExpanded(true);
      }
    }
  }, [current?.id, current?.workspacePath, rooms]);

  // Build workspace groups from both persisted workspaces and room paths.
  const workspaceMap = new Map<string, Workspace>();
  for (const ws of workspaces) {
    workspaceMap.set(ws.path, ws);
  }
  const roomsByWorkspace = new Map<string, Room[]>();
  const independentRooms: Room[] = [];

  for (const room of rooms) {
    if (room.workspacePath) {
      const list = roomsByWorkspace.get(room.workspacePath) ?? [];
      list.push(room);
      roomsByWorkspace.set(room.workspacePath, list);
      if (!workspaceMap.has(room.workspacePath)) {
        workspaceMap.set(room.workspacePath, {
          path: room.workspacePath,
          createdAt: room.createdAt,
          updatedAt: room.updatedAt,
        });
      }
    } else {
      independentRooms.push(room);
    }
  }
  independentRooms.sort((a, b) => b.updatedAt - a.updatedAt);

  const allPaths = Array.from(workspaceMap.keys());
  const labels = workspaceDisplayLabels(allPaths);

  const allGroups: WorkspaceGroup[] = allPaths
    .map((wsPath) => {
      const ws = workspaceMap.get(wsPath)!;
      const groupRooms = (roomsByWorkspace.get(wsPath) ?? []).slice().sort((a, b) => b.updatedAt - a.updatedAt);
      const latestRoomTs = groupRooms[0]?.updatedAt ?? 0;
      return {
        path: wsPath,
        label: labels.get(wsPath) ?? wsPath,
        totalRooms: groupRooms.length,
        rooms: groupRooms,
        lastActivity: Math.max(ws.updatedAt, latestRoomTs),
      };
    })
    .sort((a, b) => b.lastActivity - a.lastActivity);

  const visibleGroups = q
    ? allGroups
        .map((group) => {
          const matchesWorkspace =
            group.label.toLowerCase().includes(q) || group.path.toLowerCase().includes(q);
          const matchedRooms = matchesWorkspace
            ? group.rooms
            : group.rooms.filter((r) => r.title.toLowerCase().includes(q));
          return { ...group, rooms: matchedRooms, matchedWorkspace: matchesWorkspace };
        })
        .filter((group) => group.matchedWorkspace || group.rooms.length > 0)
    : allGroups.map((group) => ({ ...group, matchedWorkspace: false }));

  const visibleIndependent = q
    ? independentRooms.filter((room) => room.title.toLowerCase().includes(q))
    : independentRooms;

  const isIndependentDraft = !current && !activeWorkspacePath;

  return (
    <aside className="sidebar" aria-label="会话导航">
      <header className="sidebar-header">
        <ServerBrand online={online} />
        <button
          type="button"
          className="icon-btn ml-auto"
          title="收起侧边栏"
          aria-label="收起侧边栏"
          onClick={props.onCollapse}
        >
          <PanelLeftClose size={17} />
        </button>
      </header>

      <div className="sidebar-actions">
        <button
          type="button"
          className={current && props.activeView === 'chat' ? 'new-session-btn' : props.activeView === 'chat' ? 'new-session-btn active' : 'new-session-btn'}
          onClick={() => props.onNewChat(activeWorkspacePath)}
        >
          <Plus size={16} />
          <span>新对话</span>
        </button>
        <button
          type="button"
          className="new-workspace-btn"
          title="添加本地工作区"
          aria-label="添加本地工作区"
          onClick={props.onAddWorkspace}
        >
          <FolderPlus size={15} />
          <span>工作区</span>
        </button>
      </div>

      <button
        type="button"
        className={props.activeView === 'plugin-console' ? 'sidebar-console-btn active' : 'sidebar-console-btn'}
        aria-current={props.activeView === 'plugin-console' ? 'page' : undefined}
        onClick={props.onOpenPluginConsole}
      >
        <Cpu size={14} />
        <span className="truncate">插件控制台</span>
        {props.hasRuntimePlugins && (
          <span
            className={
              props.runningRuntimePluginCount > 0
                ? 'sidebar-console-badge running'
                : 'sidebar-console-badge'
            }
          >
            {props.runningRuntimePluginCount > 0
              ? `${props.runningRuntimePluginCount} 运行中`
              : '未运行'}
          </span>
        )}
      </button>

      {(rooms.length > 0 || workspaces.length > 0) && (
        <div className="sidebar-search">
          <Search size={14} />
          <input
            type="search"
            aria-label="搜索会话或工作区"
            placeholder="搜索会话或工作区..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="sidebar-search-clear"
              aria-label="清除搜索"
              onClick={() => setQuery('')}
            >
              <X size={13} />
            </button>
          )}
        </div>
      )}

      <div className="session-list">
        <section className="sidebar-section" aria-label="工作区">
          <div className="sidebar-section-header">
            <span className="sidebar-section-title">
              <span>工作区</span>
              <span className="sidebar-section-count">{visibleGroups.length}</span>
            </span>
            <button
              type="button"
              className="sidebar-section-action"
              title="添加本地工作区"
              aria-label="添加本地工作区"
              onClick={props.onAddWorkspace}
            >
              <Plus size={13} />
            </button>
          </div>

          {visibleGroups.length === 0 && !q && (
            <button
              type="button"
              className="workspace-empty-btn"
              onClick={props.onAddWorkspace}
            >
              <FolderPlus size={14} />
              <span>添加本地工作区</span>
            </button>
          )}

          {visibleGroups.map((group) => {
            const isDraftHere = !current && activeWorkspacePath === group.path;
            const isCollapsed = q ? false : Boolean(collapsedWorkspaces[group.path]);
            return (
              <div key={group.path} className="workspace-group">
                <div className="workspace-row" data-active={activeWorkspacePath === group.path}>
                  <button
                    type="button"
                    className="workspace-toggle"
                    aria-expanded={!isCollapsed}
                    title={group.path}
                    onClick={() => props.onToggleWorkspace(group.path)}
                  >
                    {isCollapsed ? (
                      <ChevronRight size={13} className="shrink-0 text-[var(--ink-muted)]" />
                    ) : (
                      <ChevronDown size={13} className="shrink-0 text-[var(--ink-muted)]" />
                    )}
                    {isCollapsed ? (
                      <Folder size={14} className="shrink-0 text-[var(--accent-ink)]" />
                    ) : (
                      <FolderOpen size={14} className="shrink-0 text-[var(--accent-ink)]" />
                    )}
                    <span className="workspace-name">{group.label}</span>
                    {isCollapsed && group.totalRooms > 0 && (
                      <span className="workspace-count">{group.totalRooms}</span>
                    )}
                  </button>
                  <div className="workspace-row-actions">
                    <button
                      type="button"
                      className="workspace-action-btn"
                      title={`在 ${group.label} 中新建会话`}
                      aria-label={`在 ${group.label} 中新建会话`}
                      onClick={() => props.onNewChat(group.path)}
                    >
                      <Plus size={13} />
                    </button>
                    {group.totalRooms === 0 && (
                      <button
                        type="button"
                        className="workspace-action-btn danger"
                        title="移除空工作区"
                        aria-label={`移除空工作区 ${group.label}`}
                        onClick={() => props.onRemoveWorkspace(group.path)}
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>
                </div>

                {!isCollapsed && (
                  <div className="workspace-sessions">
                    {isDraftHere && !q && (
                      <div className="session-row current draft">
                        <div className="session-link" title={group.path}>
                          <div className="session-link-top">
                            <span className="session-title">新会话</span>
                            <span className="session-draft-badge">草稿</span>
                          </div>
                        </div>
                      </div>
                    )}

                    <CollapsibleSessionList
                      rooms={group.rooms}
                      currentId={current?.id}
                      groupLabel={group.label}
                      expanded={Boolean(expandedWorkspaces[group.path])}
                      searching={Boolean(q)}
                      onToggleExpand={() =>
                        setExpandedWorkspaces((prev) => ({
                          ...prev,
                          [group.path]: !prev[group.path],
                        }))
                      }
                      onSelect={props.onSelect}
                      onDelete={props.onDelete}
                    />

                    {group.rooms.length === 0 && !isDraftHere && !q && (
                      <button
                        type="button"
                        className="workspace-start-btn"
                        onClick={() => props.onNewChat(group.path)}
                      >
                        <Plus size={12} />
                        <span>在此工作区开始对话</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </section>

        <section className="sidebar-section" aria-label="独立对话">
          <div className="sidebar-section-header">
            <span className="sidebar-section-title">
              <span>独立对话</span>
              <span className="sidebar-section-count">{visibleIndependent.length}</span>
            </span>
            <button
              type="button"
              className="sidebar-section-action"
              title="新建独立对话"
              aria-label="新建独立对话"
              onClick={() => props.onNewChat('')}
            >
              <Plus size={13} />
            </button>
          </div>

          {isIndependentDraft && !q && (
            <div className="session-row current draft">
              <div className="session-link">
                <div className="session-link-top">
                  <span className="session-title">新对话</span>
                  <span className="session-draft-badge">草稿</span>
                </div>
              </div>
            </div>
          )}

          <CollapsibleSessionList
            rooms={visibleIndependent}
            currentId={current?.id}
            groupLabel="独立对话"
            expanded={independentExpanded}
            searching={Boolean(q)}
            onToggleExpand={() => setIndependentExpanded((prev) => !prev)}
            onSelect={props.onSelect}
            onDelete={props.onDelete}
          />

          {visibleIndependent.length === 0 && (q ? visibleGroups.length === 0 : !isIndependentDraft) && (
            <p className="muted px-2 py-3 text-center text-xs">
              {q ? '没有匹配的会话' : '点击「独立对话」旁的 + 开始聊天'}
            </p>
          )}
        </section>
      </div>

      <footer className="sidebar-footer">
        <button type="button" className="sidebar-settings-btn" onClick={props.onSettings}>
          <Settings size={15} />
          <span>设置</span>
        </button>
        <button
          type="button"
          className={props.petsEnabled ? 'icon-btn active-pet-toggle' : 'icon-btn'}
          onClick={props.onTogglePets}
          aria-pressed={props.petsEnabled}
          title={props.petsEnabled ? '隐藏网页像素伙伴' : '显示网页像素伙伴'}
          aria-label="网页像素伙伴"
        >
          <PawPrint size={16} />
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={props.onToggleSound}
          aria-pressed={props.soundEnabled}
          title={props.soundEnabled ? '关闭提示音（开启时会响起审批/提醒音效）' : '开启提示音'}
          aria-label={props.soundEnabled ? '关闭提示音' : '开启提示音'}
        >
          {props.soundEnabled ? <Volume2 size={16} /> : <VolumeX size={16} />}
        </button>
        <button
          type="button"
          className="icon-btn"
          onClick={props.onToggleTheme}
          title={dark ? '切换到浅色主题' : '切换到深色主题'}
          aria-label={dark ? '切换到浅色主题' : '切换到深色主题'}
        >
          {dark ? <Sun size={16} /> : <Moon size={16} />}
        </button>
      </footer>
    </aside>
  );
}
