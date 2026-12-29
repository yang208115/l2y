import { Link, Outlet } from '@tanstack/react-router';
import { PanelLeftOpen, RefreshCw } from 'lucide-react';
import { AppPluginConsole, AppShell, AppTokenUsageView } from '../App.js';
import { SessionView } from '../app/SessionView.js';
import { useRooms } from '../app/state/RoomContext.js';
import { useAppUiActions, useSidebarUi } from '../app/state/ShellUiContext.js';
import { buildRouteTree } from './route-tree.js';
import { isUnmodifiedPrimaryClick, useAppRoute } from './useNavigation.js';

function ExpandSidebarButton() {
  const { collapsed } = useSidebarUi();
  const { expandSidebar } = useAppUiActions();
  if (!collapsed) return null;
  return (
    <button
      type="button"
      className="icon-btn"
      title="展开侧边栏"
      aria-label="展开侧边栏"
      onClick={expandSidebar}
    >
      <PanelLeftOpen size={17} />
    </button>
  );
}

function StageFrame({ children }: { children: React.ReactNode }) {
  const { collapsed } = useSidebarUi();
  return (
    <div className="relative flex h-full min-h-0 flex-1 flex-col bg-canvas">
      {collapsed && (
        <header className="flex h-[58px] shrink-0 items-center px-4">
          <ExpandSidebarButton />
        </header>
      )}
      <div className="m-auto flex max-w-md flex-col items-center gap-3 px-6 text-center">
        {children}
      </div>
    </div>
  );
}

function NewChatLink({ className, children }: { className: string; children: React.ReactNode }) {
  const { startDraft } = useRooms();
  return (
    <Link
      to="/"
      className={className}
      onClick={(event) => {
        if (isUnmodifiedPrimaryClick(event)) {
          event.preventDefault();
          startDraft('');
        }
      }}
    >
      {children}
    </Link>
  );
}

function NotFoundView() {
  const { pathname } = useAppRoute();
  const { rooms } = useRooms();
  const latestRoom = rooms[0];

  return (
    <StageFrame>
      <h1 className="text-[18px] font-semibold text-ink-primary">页面不存在</h1>
      <p className="text-[13px] leading-relaxed text-ink-muted">
        未找到路径 <code className="rounded bg-subtle px-1.5 py-0.5">{pathname}</code>。
      </p>
      <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
        <NewChatLink className="btn-primary inline-flex items-center justify-center gap-[7px] rounded-[9px] no-underline">
          新建对话
        </NewChatLink>
        {latestRoom && (
          <Link
            to="/chat/$roomId"
            params={{ roomId: latestRoom.id }}
            className="btn-secondary inline-flex items-center justify-center gap-[7px] rounded-[9px] no-underline"
          >
            前往最近会话
          </Link>
        )}
      </div>
    </StageFrame>
  );
}

function NewChatStage() {
  const { sessionViewKey } = useRooms();
  return <SessionView key={sessionViewKey} />;
}

function ChatRoomStage() {
  const { roomId } = useAppRoute();
  const { chatRouteState, roomsLoadError, reloadRooms, rooms, sessionViewKey } = useRooms();
  const latestRoom = rooms[0];

  if (chatRouteState === 'ready') {
    return <SessionView key={sessionViewKey} />;
  }

  if (chatRouteState === 'loading') {
    return (
      <StageFrame>
        <p className="text-[13.5px] text-ink-muted">正在加载会话…</p>
      </StageFrame>
    );
  }

  if (chatRouteState === 'error') {
    return (
      <StageFrame>
        <h1 className="text-[18px] font-semibold text-ink-primary">无法加载会话</h1>
        <p className="text-[13px] leading-relaxed text-ink-muted">
          {roomsLoadError || '请求会话列表失败，请检查后端服务是否正常运行。'}
        </p>
        <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
          <button type="button" className="btn-primary" onClick={() => void reloadRooms()}>
            <RefreshCw size={14} />
            <span>重试</span>
          </button>
          <NewChatLink className="btn-secondary inline-flex items-center justify-center gap-[7px] rounded-[9px] no-underline">
            新建对话
          </NewChatLink>
        </div>
      </StageFrame>
    );
  }

  return (
    <StageFrame>
      <h1 className="text-[18px] font-semibold text-ink-primary">会话不存在</h1>
      <p className="text-[13px] leading-relaxed text-ink-muted">
        未找到会话{' '}
        <code className="rounded bg-subtle px-1.5 py-0.5">{roomId ?? '未知'}</code>
        ，可能已被删除或链接有误。
      </p>
      <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
        <NewChatLink className="btn-primary inline-flex items-center justify-center gap-[7px] rounded-[9px] no-underline">
          新建对话
        </NewChatLink>
        {latestRoom && (
          <Link
            to="/chat/$roomId"
            params={{ roomId: latestRoom.id }}
            className="btn-secondary inline-flex items-center justify-center gap-[7px] rounded-[9px] no-underline"
          >
            前往最近会话
          </Link>
        )}
      </div>
    </StageFrame>
  );
}

function PluginsLayout() {
  return (
    <>
      <AppPluginConsole />
      <Outlet />
    </>
  );
}

export const routeTree = buildRouteTree({
  RootComponent: AppShell,
  NotFoundComponent: NotFoundView,
  NewChatComponent: NewChatStage,
  ChatRoomComponent: ChatRoomStage,
  PluginsLayoutComponent: PluginsLayout,
  UsageComponent: AppTokenUsageView,
});
