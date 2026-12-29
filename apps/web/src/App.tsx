import { Outlet } from '@tanstack/react-router';
import { X } from 'lucide-react';
import { AppShellModals } from './app/AppShellModals.js';
import { AppProviders } from './app/state/AppProviders.js';
import { useExtensions, useRuntimePluginSummary } from './app/state/CapabilitiesContext.js';
import { useRooms } from './app/state/RoomContext.js';
import { useSettings } from './app/state/SettingsContext.js';
import {
  useAppError,
  useAppUiActions,
  useCollapsedWorkspaces,
  useSidebarUi,
} from './app/state/ShellUiContext.js';
import {
  collapseAllWorkspaces,
  expandAllWorkspaces,
  toggleWorkspace,
} from './app/state/stores.js';
import { PluginConsoleView } from './components/PluginConsoleView.js';
import { Sidebar } from './components/Sidebar.js';
import { TokenUsageView } from './components/TokenUsageView.js';
import { usePetsSettings } from './pets/store.js';
import { useAppRoute, useNavigation } from './router/useNavigation.js';
import { useSoundEnabled } from './sound.js';
import { useColorScheme } from './theme.js';

function AppSidebar() {
  const {
    rooms,
    workspaces,
    room,
    activeWorkspacePath,
    online,
    startDraft,
    handleRemoveWorkspace,
  } = useRooms();
  const collapsedWorkspaces = useCollapsedWorkspaces();
  const { activeView, isNewChatRoute, roomId, pluginRoomId, usageRoomId } = useAppRoute();
  const { openSettings } = useNavigation();
  const {
    collapseSidebar,
    collapseSidebarOnMobile,
    openFolderModal,
    openDeleteModal,
  } = useAppUiActions();
  const runtimePluginSummary = useRuntimePluginSummary();
  const { dark, toggle: toggleTheme } = useColorScheme();
  const { enabled: soundEnabled, toggle: toggleSound } = useSoundEnabled();
  const { settings: petsSettings, toggleEnabled: togglePetsEnabled } = usePetsSettings();

  return (
    <>
      <button
        type="button"
        className="hidden max-[780px]:fixed max-[780px]:inset-0 max-[780px]:z-[40] max-[780px]:block max-[780px]:rounded-none max-[780px]:bg-[rgba(12,16,15,0.45)] max-[780px]:backdrop-blur-[1.5px]"
        aria-label="关闭侧边栏"
        onClick={collapseSidebar}
      />
      <Sidebar
        rooms={rooms}
        workspaces={workspaces}
        current={room}
        activeWorkspacePath={activeWorkspacePath}
        collapsedWorkspaces={collapsedWorkspaces}
        online={online}
        dark={dark}
        soundEnabled={soundEnabled}
        petsEnabled={petsSettings.enabled}
        activeView={activeView}
        isDraft={isNewChatRoute}
        pluginConsoleRoomId={roomId ?? pluginRoomId ?? usageRoomId}
        runningRuntimePluginCount={runtimePluginSummary.running}
        hasRuntimePlugins={runtimePluginSummary.total > 0}
        onNavigateComplete={collapseSidebarOnMobile}
        onToggleWorkspace={toggleWorkspace}
        onCollapseAllWorkspaces={collapseAllWorkspaces}
        onExpandAllWorkspaces={expandAllWorkspaces}
        onToggleTheme={toggleTheme}
        onToggleSound={toggleSound}
        onTogglePets={togglePetsEnabled}
        onCollapse={collapseSidebar}
        onSettings={() => openSettings('General')}
        onNewChat={startDraft}
        onAddWorkspace={() => openFolderModal('workspace')}
        onRemoveWorkspace={(wsPath) => void handleRemoveWorkspace(wsPath)}
        onDelete={openDeleteModal}
      />
    </>
  );
}

function AppSidebarSlot() {
  const { collapsed } = useSidebarUi();
  return collapsed ? null : <AppSidebar />;
}

function AppErrorBanner() {
  const { error } = useAppError();
  const { clearError } = useAppUiActions();

  if (!error) return null;

  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-3 border-b border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-danger-soft px-[22px] py-2 text-[13px] text-danger [overflow-wrap:anywhere] max-[780px]:px-3.5"
    >
      <span>{error}</span>
      <div className="inline-flex shrink-0 items-center gap-2">
        <button
          type="button"
          className="icon-btn"
          title="关闭提示"
          aria-label="关闭提示"
          onClick={clearError}
        >
          <X size={15} />
        </button>
      </div>
    </div>
  );
}

export function AppPluginConsole() {
  const {
    activeWorkspacePath,
    pluginContextRoom,
    pluginSourceRoomState,
    roomsLoadError,
    reloadRooms,
  } = useRooms();
  const { personas } = useSettings();
  const { refreshExtensions } = useExtensions();
  const { collapsed } = useSidebarUi();
  const { expandSidebar } = useAppUiActions();
  const { pluginId } = useAppRoute();
  const { selectPlugin, clearPluginRoom, backToChat, openSettings } = useNavigation();
  const { dark } = useColorScheme();

  return (
    <PluginConsoleView
      workspacePath={activeWorkspacePath}
      personas={personas}
      dark={dark}
      collapsed={collapsed}
      selectedPluginId={pluginId}
      sourceRoomWaiting={pluginSourceRoomState === 'loading'}
      sourceRoomInvalid={pluginSourceRoomState === 'missing'}
      sourceRoomError={pluginSourceRoomState === 'error' ? roomsLoadError : undefined}
      onClearSourceRoom={clearPluginRoom}
      onRetrySourceRoom={() => void reloadRooms()}
      onSelectPlugin={selectPlugin}
      onExpandSidebar={expandSidebar}
      onBackToChat={() => backToChat(pluginContextRoom?.id)}
      onOpenPluginSettings={() => openSettings('Plugins')}
      onExtensionsChanged={() => void refreshExtensions()}
    />
  );
}

export function AppTokenUsageView() {
  const { pluginContextRoom, rooms } = useRooms();
  const { collapsed } = useSidebarUi();
  const { expandSidebar } = useAppUiActions();
  const { backToChat, openChat } = useNavigation();
  const fallbackRoomId = pluginContextRoom?.id ?? rooms[0]?.id;

  return (
    <TokenUsageView
      collapsed={collapsed}
      onExpandSidebar={expandSidebar}
      onBackToChat={() => backToChat(fallbackRoomId)}
      onOpenRoom={openChat}
    />
  );
}

export function AppShell() {
  return (
    <AppProviders>
      <div className="flex h-dvh overflow-hidden bg-canvas">
        <AppSidebarSlot />
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <AppErrorBanner />
          <Outlet />
        </main>
        <AppShellModals />
      </div>
    </AppProviders>
  );
}
