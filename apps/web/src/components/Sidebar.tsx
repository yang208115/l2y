import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import {
  BarChart3,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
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
import { isWorkspaceCollapsed } from '../app/state/stores.js';
import type { ActiveAppView } from '../router/navigation.js';
import { isUnmodifiedPrimaryClick } from '../router/useNavigation.js';
import { cn } from '@/lib/utils';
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
  activeView: ActiveAppView;
  isDraft: boolean;
  pluginConsoleRoomId?: string;
  runningRuntimePluginCount: number;
  hasRuntimePlugins: boolean;
  onNavigateComplete: () => void;
  onToggleWorkspace: (path: string) => void;
  onCollapseAllWorkspaces?: (paths: string[]) => void;
  onExpandAllWorkspaces?: (paths: string[]) => void;
  onToggleTheme: () => void;
  onToggleSound: () => void;
  onTogglePets: () => void;
  onCollapse: () => void;
  onSettings: () => void;
  onNewChat: (workspacePath: string) => void;
  onAddWorkspace: () => void;
  onRemoveWorkspace: (path: string) => void;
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
  isChatView: boolean;
  groupLabel: string;
  expanded: boolean;
  searching: boolean;
  onToggleExpand: () => void;
  onNavigateComplete: () => void;
  onDelete: (room: Room) => void;
}

/** Render a session list capped at 5 rows unless expanded or filtering. */
function CollapsibleSessionList({
  rooms,
  currentId,
  isChatView,
  groupLabel,
  expanded,
  searching,
  onToggleExpand,
  onNavigateComplete,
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
        const isCurrent = isChatView && currentId === room.id;
        return (
          <div
            key={room.id}
            className={cn(
              'group/row relative flex items-center rounded-[9px] text-ink-secondary',
              isCurrent
                ? "bg-surface text-ink-primary shadow-[0_1px_2px_rgba(0,0,0,0.05)] before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-r-[3px] before:bg-brand before:content-['']"
                : 'hover:bg-hover',
            )}
          >
            <Link
              to="/chat/$roomId"
              params={{ roomId: room.id }}
              aria-current={isCurrent ? 'page' : undefined}
              className="flex min-w-0 flex-1 flex-col items-stretch justify-center gap-0.5 rounded-[9px] py-2 pr-[10px] pl-3 text-left text-inherit no-underline transition-[background-color,color,border-color,box-shadow] duration-[140ms] ease-out [@media(pointer:coarse)]:py-2.5"
              title={room.title}
              onClick={(event) => {
                if (isUnmodifiedPrimaryClick(event)) {
                  onNavigateComplete();
                }
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className={cn(
                    'min-w-0 truncate text-[13px] text-inherit',
                    isCurrent ? 'font-semibold' : 'font-medium',
                  )}
                >
                  {room.title}
                </span>
                <span className="shrink-0 text-[11px] tabular-nums text-ink-muted">
                  {formatRelativeTime(room.updatedAt)}
                </span>
              </div>
            </Link>
            <button
              type="button"
              title="删除会话"
              aria-label={`删除 ${room.title}`}
              className="mr-1 hidden size-7 shrink-0 rounded-[7px] text-ink-muted group-hover/row:inline-flex group-focus-within/row:inline-flex hover:bg-danger-soft hover:text-danger [@media(hover:none)]:inline-flex [@media(hover:none)]:opacity-100"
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
          className="min-h-7 w-full justify-start gap-[6px] rounded-[8px] py-[5px] pr-[10px] pl-3 text-left text-[12px] font-medium text-ink-muted hover:bg-hover hover:text-ink-secondary [@media(pointer:coarse)]:min-h-9"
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

  const isChatView = props.activeView === 'chat';
  const isIndependentDraft = props.isDraft && !activeWorkspacePath;

  return (
    <aside
      className="flex w-[274px] shrink-0 flex-col overscroll-contain border-r border-border bg-rail px-[14px] pt-4 pb-[14px] max-[780px]:fixed max-[780px]:inset-y-0 max-[780px]:left-0 max-[780px]:z-[45] max-[780px]:w-[min(288px,86vw)] max-[780px]:max-w-[86vw] max-[780px]:pt-[max(14px,env(safe-area-inset-top))] max-[780px]:pb-[max(14px,env(safe-area-inset-bottom))] max-[780px]:pl-[max(14px,env(safe-area-inset-left))] max-[780px]:shadow-l2y-dialog"
      aria-label="会话导航"
    >
      <header className="flex items-center gap-[10px] px-[6px] pt-1 pb-[14px]">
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

      <div className="mb-3 flex gap-[6px]">
        <button
          type="button"
          className={cn(
            'h-9 flex-1 justify-start rounded-[10px] border border-border bg-surface px-3 text-[13px] font-semibold text-ink-primary hover:not-disabled:border-border-strong hover:not-disabled:bg-surface hover:not-disabled:text-brand-ink [&_svg]:text-brand',
            props.isDraft &&
              'border-[color-mix(in_srgb,var(--accent)_45%,var(--border-subtle))] bg-[color-mix(in_srgb,var(--accent-soft)_50%,var(--bg-surface))]',
          )}
          onClick={() => {
            props.onNewChat(activeWorkspacePath);
            props.onNavigateComplete();
          }}
        >
          <Plus size={16} />
          <span>新对话</span>
        </button>
        <button
          type="button"
          className="h-9 shrink-0 gap-[5px] rounded-[10px] border border-border bg-surface px-[10px] text-[12.5px] font-[550] text-ink-secondary hover:not-disabled:border-border-strong hover:not-disabled:text-brand-ink"
          title="添加本地工作区"
          aria-label="添加本地工作区"
          onClick={() => {
            props.onAddWorkspace();
            props.onNavigateComplete();
          }}
        >
          <FolderPlus size={15} />
          <span>工作区</span>
        </button>
      </div>

      <div className="mb-[10px] flex flex-col gap-[6px]">
        <Link
          to="/plugins"
          search={props.pluginConsoleRoomId ? { room: props.pluginConsoleRoomId } : {}}
          className={cn(
            'inline-flex h-[34px] w-full items-center justify-start gap-[7px] rounded-[9px] border border-border bg-surface px-[10px] text-[12.5px] font-[550] text-ink-secondary no-underline transition-[background-color,color,border-color,box-shadow] duration-[140ms] ease-out hover:border-border-strong hover:text-brand-ink',
            props.activeView === 'plugin-console' &&
              'border-[color-mix(in_srgb,var(--accent)_45%,var(--border-subtle))] bg-[color-mix(in_srgb,var(--accent-soft)_55%,var(--bg-surface))] text-brand-ink',
          )}
          aria-current={props.activeView === 'plugin-console' ? 'page' : undefined}
          onClick={(event) => {
            if (isUnmodifiedPrimaryClick(event)) {
              props.onNavigateComplete();
            }
          }}
        >
          <Cpu size={14} />
          <span className="truncate">插件控制台</span>
          {props.hasRuntimePlugins && (
            <span
              className={cn(
                'ml-auto rounded-full px-[7px] py-[1px] text-[10.5px] font-semibold whitespace-nowrap',
                props.runningRuntimePluginCount > 0
                  ? 'bg-good-soft text-good'
                  : 'bg-subtle text-ink-muted',
              )}
            >
              {props.runningRuntimePluginCount > 0
                ? `${props.runningRuntimePluginCount} 运行中`
                : '未运行'}
            </span>
          )}
        </Link>

        <Link
          to="/usage"
          search={props.pluginConsoleRoomId ? { room: props.pluginConsoleRoomId } : {}}
          className={cn(
            'inline-flex h-[34px] w-full items-center justify-start gap-[7px] rounded-[9px] border border-border bg-surface px-[10px] text-[12.5px] font-[550] text-ink-secondary no-underline transition-[background-color,color,border-color,box-shadow] duration-[140ms] ease-out hover:border-border-strong hover:text-brand-ink',
            props.activeView === 'usage' &&
              'border-[color-mix(in_srgb,var(--accent)_45%,var(--border-subtle))] bg-[color-mix(in_srgb,var(--accent-soft)_55%,var(--bg-surface))] text-brand-ink',
          )}
          aria-current={props.activeView === 'usage' ? 'page' : undefined}
          onClick={(event) => {
            if (isUnmodifiedPrimaryClick(event)) {
              props.onNavigateComplete();
            }
          }}
        >
          <BarChart3 size={14} />
          <span className="truncate">Token 用量</span>
        </Link>
      </div>

      {(rooms.length > 0 || workspaces.length > 0) && (
        <div className="relative mb-[10px]">
          <Search
            size={14}
            className="pointer-events-none absolute top-1/2 left-[10px] -translate-y-1/2 text-ink-muted"
          />
          <input
            type="search"
            className="h-8 w-full rounded-[8px] border border-border bg-surface/75 pr-7 pl-[30px] text-[12.5px] text-ink-primary placeholder:text-ink-muted focus:border-brand focus:bg-surface focus:outline-none max-[780px]:h-9 max-[780px]:text-[16px]"
            aria-label="搜索会话或工作区"
            placeholder="搜索会话或工作区..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="absolute top-1/2 right-1 size-6 -translate-y-1/2 rounded-[6px] text-ink-muted hover:bg-hover hover:text-ink-primary"
              aria-label="清除搜索"
              onClick={() => setQuery('')}
            >
              <X size={13} />
            </button>
          )}
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5">
        <section className="flex flex-col gap-0.5" aria-label="工作区">
          <div className="flex items-center justify-between pt-0.5 pr-1 pb-1 pl-2 text-[11.5px] font-semibold text-ink-muted">
            <span className="inline-flex items-center gap-[6px]">
              <span>工作区</span>
              <span className="text-[11px] tabular-nums opacity-[0.78]">{visibleGroups.length}</span>
            </span>
            <div className="inline-flex items-center gap-0.5">
              {!q && visibleGroups.length > 0 && (props.onCollapseAllWorkspaces || props.onExpandAllWorkspaces) && (() => {
                const hasExpandedWorkspace = visibleGroups.some(
                  (group) => !isWorkspaceCollapsed(collapsedWorkspaces, group.path),
                );
                const paths = visibleGroups.map((group) => group.path);
                return (
                  <button
                    type="button"
                    className="size-[22px] rounded-[6px] text-ink-muted hover:bg-hover hover:text-ink-primary"
                    title={hasExpandedWorkspace ? '全部折叠工作区' : '全部展开工作区'}
                    aria-label={hasExpandedWorkspace ? '全部折叠工作区' : '全部展开工作区'}
                    onClick={() => {
                      if (hasExpandedWorkspace) {
                        props.onCollapseAllWorkspaces?.(paths);
                      } else {
                        props.onExpandAllWorkspaces?.(paths);
                      }
                    }}
                  >
                    {hasExpandedWorkspace ? <ChevronsDownUp size={13} /> : <ChevronsUpDown size={13} />}
                  </button>
                );
              })()}
              <button
                type="button"
                className="size-[22px] rounded-[6px] text-ink-muted hover:bg-hover hover:text-ink-primary [@media(pointer:coarse)]:size-7"
                title="添加本地工作区"
                aria-label="添加本地工作区"
                onClick={() => {
                  props.onAddWorkspace();
                  props.onNavigateComplete();
                }}
              >
                <Plus size={13} />
              </button>
            </div>
          </div>

          {visibleGroups.length === 0 && !q && (
            <button
              type="button"
              className="h-[34px] w-full justify-start rounded-[8px] border border-dashed border-border-strong bg-transparent px-[10px] text-[12px] font-medium text-ink-muted hover:border-brand hover:bg-[color-mix(in_srgb,var(--accent-soft)_35%,transparent)] hover:text-brand-ink"
              onClick={() => {
                props.onAddWorkspace();
                props.onNavigateComplete();
              }}
            >
              <FolderPlus size={14} />
              <span>添加本地工作区</span>
            </button>
          )}

          {visibleGroups.map((group) => {
            const isDraftHere = props.isDraft && activeWorkspacePath === group.path;
            const isCollapsed = q ? false : isWorkspaceCollapsed(collapsedWorkspaces, group.path);
            return (
              <div key={group.path} className="flex flex-col">
                <div
                  className="group/wsrow flex items-center gap-0.5 rounded-[8px] pr-0.5 text-ink-secondary hover:bg-hover data-[active=true]:text-ink-primary"
                  data-active={activeWorkspacePath === group.path}
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 justify-start gap-[6px] rounded-[8px] py-[6px] pr-[6px] pl-2 text-left text-[12.5px] font-semibold text-inherit"
                    aria-expanded={!isCollapsed}
                    title={group.path}
                    onClick={() => props.onToggleWorkspace(group.path)}
                  >
                    {isCollapsed ? (
                      <ChevronRight size={13} className="shrink-0 text-ink-muted" />
                    ) : (
                      <ChevronDown size={13} className="shrink-0 text-ink-muted" />
                    )}
                    {isCollapsed ? (
                      <Folder size={14} className="shrink-0 text-brand-ink" />
                    ) : (
                      <FolderOpen size={14} className="shrink-0 text-brand-ink" />
                    )}
                    <span className="min-w-0 flex-1 truncate">{group.label}</span>
                    {isCollapsed && group.totalRooms > 0 && (
                      <span className="shrink-0 rounded-full bg-subtle px-[6px] text-[11px] leading-4 font-medium tabular-nums text-ink-muted">
                        {group.totalRooms}
                      </span>
                    )}
                  </button>
                  <div className="flex shrink-0 items-center gap-[1px]">
                    <button
                      type="button"
                      className="size-6 rounded-[6px] text-ink-muted opacity-[0.72] group-hover/wsrow:opacity-100 group-focus-within/wsrow:opacity-100 hover:bg-[color-mix(in_srgb,var(--bg-surface)_80%,var(--bg-hover))] hover:text-ink-primary [@media(pointer:coarse)]:size-7 [@media(pointer:coarse)]:opacity-100"
                      title={`在 ${group.label} 中新建会话`}
                      aria-label={`在 ${group.label} 中新建会话`}
                      onClick={() => {
                        props.onNewChat(group.path);
                        props.onNavigateComplete();
                      }}
                    >
                      <Plus size={13} />
                    </button>
                    {group.totalRooms === 0 && (
                      <button
                        type="button"
                        className="size-6 rounded-[6px] text-ink-muted opacity-[0.72] group-hover/wsrow:opacity-100 group-focus-within/wsrow:opacity-100 hover:bg-danger-soft hover:text-danger [@media(pointer:coarse)]:size-7 [@media(pointer:coarse)]:opacity-100"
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
                  <div className="mt-0.5 mb-[6px] ml-[13px] flex flex-col gap-0.5 border-l border-border pl-2">
                    {isDraftHere && !q && (
                      <div className="relative flex items-center rounded-[9px] bg-surface text-ink-primary shadow-[0_1px_2px_rgba(0,0,0,0.05)] before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-r-[3px] before:bg-brand before:content-['']">
                        <div
                          className="flex min-w-0 flex-1 flex-col items-stretch justify-center gap-0.5 rounded-[9px] py-2 pr-[10px] pl-3 text-left"
                          title={group.path}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="min-w-0 truncate text-[13px] font-semibold italic text-inherit">
                              新会话
                            </span>
                            <span className="shrink-0 rounded-full bg-brand-soft px-[6px] text-[10.5px] leading-4 font-[550] text-brand-ink">
                              草稿
                            </span>
                          </div>
                        </div>
                      </div>
                    )}

                    <CollapsibleSessionList
                      rooms={group.rooms}
                      currentId={current?.id}
                      isChatView={isChatView}
                      groupLabel={group.label}
                      expanded={Boolean(expandedWorkspaces[group.path])}
                      searching={Boolean(q)}
                      onToggleExpand={() =>
                        setExpandedWorkspaces((prev) => ({
                          ...prev,
                          [group.path]: !prev[group.path],
                        }))
                      }
                      onNavigateComplete={props.onNavigateComplete}
                      onDelete={props.onDelete}
                    />

                    {group.rooms.length === 0 && !isDraftHere && !q && (
                      <button
                        type="button"
                        className="w-full justify-start gap-[5px] rounded-[8px] px-[10px] py-[6px] text-left text-[12px] text-ink-muted hover:bg-hover hover:text-brand-ink"
                        onClick={() => {
                          props.onNewChat(group.path);
                          props.onNavigateComplete();
                        }}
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

        <section className="flex flex-col gap-0.5" aria-label="独立对话">
          <div className="flex items-center justify-between pt-0.5 pr-1 pb-1 pl-2 text-[11.5px] font-semibold text-ink-muted">
            <span className="inline-flex items-center gap-[6px]">
              <span>独立对话</span>
              <span className="text-[11px] tabular-nums opacity-[0.78]">{visibleIndependent.length}</span>
            </span>
            <button
              type="button"
              className="size-[22px] rounded-[6px] text-ink-muted hover:bg-hover hover:text-ink-primary [@media(pointer:coarse)]:size-7"
              title="新建独立对话"
              aria-label="新建独立对话"
              onClick={() => {
                props.onNewChat('');
                props.onNavigateComplete();
              }}
            >
              <Plus size={13} />
            </button>
          </div>

          {isIndependentDraft && !q && (
            <div className="relative flex items-center rounded-[9px] bg-surface text-ink-primary shadow-[0_1px_2px_rgba(0,0,0,0.05)] before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-r-[3px] before:bg-brand before:content-['']">
              <div className="flex min-w-0 flex-1 flex-col items-stretch justify-center gap-0.5 rounded-[9px] py-2 pr-[10px] pl-3 text-left">
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-[13px] font-semibold italic text-inherit">
                    新对话
                  </span>
                  <span className="shrink-0 rounded-full bg-brand-soft px-[6px] text-[10.5px] leading-4 font-[550] text-brand-ink">
                    草稿
                  </span>
                </div>
              </div>
            </div>
          )}

          <CollapsibleSessionList
            rooms={visibleIndependent}
            currentId={current?.id}
            isChatView={isChatView}
            groupLabel="独立对话"
            expanded={independentExpanded}
            searching={Boolean(q)}
            onToggleExpand={() => setIndependentExpanded((prev) => !prev)}
            onNavigateComplete={props.onNavigateComplete}
            onDelete={props.onDelete}
          />

          {visibleIndependent.length === 0 && (q ? visibleGroups.length === 0 : !isIndependentDraft) && (
            <p className="muted px-2 py-3 text-center text-xs">
              {q ? '没有匹配的会话' : '点击「独立对话」旁的 + 开始聊天'}
            </p>
          )}
        </section>
      </div>

      <footer className="mt-2 flex items-center justify-between gap-2 border-t border-border px-1 pt-[10px] pb-0.5">
        <button
          type="button"
          className="h-[34px] flex-1 justify-start px-[10px] text-[13px] font-[550] text-ink-secondary hover:bg-hover hover:text-ink-primary"
          onClick={() => {
            props.onSettings();
            props.onNavigateComplete();
          }}
        >
          <Settings size={15} />
          <span>设置</span>
        </button>
        <button
          type="button"
          className={cn(
            'icon-btn',
            props.petsEnabled &&
              'bg-brand-soft text-brand-ink hover:not-disabled:bg-[color-mix(in_srgb,var(--accent-soft)_75%,var(--bg-hover))] hover:not-disabled:text-brand-strong',
          )}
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
