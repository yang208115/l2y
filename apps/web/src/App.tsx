import { X } from 'lucide-react';
import { AppShellModals } from './app/AppShellModals.js';
import { SessionView } from './app/SessionView.js';
import { useAppBootstrap } from './app/useAppBootstrap.js';
import { PluginConsoleView } from './components/PluginConsoleView.js';
import { Sidebar } from './components/Sidebar.js';

export default function App() {
  const app = useAppBootstrap();

  return (
    <div className="flex h-dvh overflow-hidden bg-canvas">
      {!app.collapsed && (
        <>
          <button
            type="button"
            className="hidden max-[780px]:fixed max-[780px]:inset-0 max-[780px]:z-[15] max-[780px]:block max-[780px]:rounded-none max-[780px]:bg-[rgba(12,16,15,0.45)]"
            aria-label="关闭侧边栏"
            onClick={() => app.setCollapsed(true)}
          />
          <Sidebar
            rooms={app.rooms}
            workspaces={app.workspaces}
            current={app.room}
            activeWorkspacePath={app.activeWorkspacePath}
            collapsedWorkspaces={app.collapsedWorkspaces}
            online={app.online}
            dark={app.dark}
            soundEnabled={app.soundEnabled}
            petsEnabled={app.petsSettings.enabled}
            activeView={app.activeView}
            runningRuntimePluginCount={app.runtimePluginSummary.running}
            hasRuntimePlugins={app.runtimePluginSummary.total > 0}
            onOpenPluginConsole={() => app.openPluginConsole()}
            onToggleWorkspace={app.toggleWorkspace}
            onToggleTheme={app.toggleTheme}
            onToggleSound={app.toggleSound}
            onTogglePets={app.togglePetsEnabled}
            onCollapse={() => app.setCollapsed(true)}
            onSettings={() => app.setSettings('General')}
            onNewChat={app.startDraft}
            onAddWorkspace={() => app.setFolder('workspace')}
            onRemoveWorkspace={(wsPath) => void app.handleRemoveWorkspace(wsPath)}
            onSelect={app.select}
            onDelete={(target) => app.setPendingDelete(target)}
          />
        </>
      )}

      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {app.error && (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 border-b border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-danger-soft px-[22px] py-2 text-[13px] text-danger [overflow-wrap:anywhere]"
          >
            <span>{app.error}</span>
            <div className="inline-flex shrink-0 items-center gap-2">
              <button
                type="button"
                className="icon-btn"
                title="关闭提示"
                aria-label="关闭提示"
                onClick={app.clearError}
              >
                <X size={15} />
              </button>
            </div>
          </div>
        )}

        {app.activeView === 'plugin-console' ? (
          <PluginConsoleView
            workspacePath={app.activeWorkspacePath}
            personas={app.personas}
            dark={app.dark}
            collapsed={app.collapsed}
            selectedPluginId={app.consolePluginId}
            onSelectPlugin={app.setConsolePluginId}
            onExpandSidebar={() => app.setCollapsed(false)}
            onBackToChat={() => app.setActiveView('chat')}
            onOpenPluginSettings={() => app.setSettings('Plugins')}
            onExtensionsChanged={() => void app.refreshExtensions()}
          />
        ) : (
          <SessionView
            key={app.room?.id ?? `draft:${app.draftWorkspacePath}`}
            room={app.room}
            workspacePath={app.activeWorkspacePath}
            persona={app.persona}
            personas={app.personas}
            defaultPersonaId={app.defaultId}
            skills={app.skills}
            pluginAgents={app.pluginAgents}
            pluginPanels={app.pluginPanels}
            extensionsRefreshSeq={app.extensionsRefreshSeq}
            selectedAgent={app.selectedAgent}
            hasExplicitAgent={Boolean(app.agentBySession[app.sessionKey])}
            onSelectAgent={app.selectAgent}
            onSelectPersona={app.selectPersona}
            agyCaps={app.agyCaps}
            agyLoading={app.agyLoading}
            agyUsage={app.agyUsage}
            agyUsageLoading={app.agyUsageLoading}
            agyUsageError={app.agyUsageError}
            codexCaps={app.codex?.caps}
            codexLoading={app.codex?.loading}
            approvalMode={app.approvalMode}
            safetyGuardReady={app.safetyGuardReady}
            dark={app.dark}
            soundEnabled={app.soundEnabled}
            collapsed={app.collapsed}
            onExpand={() => app.setCollapsed(false)}
            onBind={() => app.setFolder('bind')}
            onRename={app.renameCurrentRoom}
            onUpdateParticipants={app.updateParticipants}
            onChangeApprovalMode={app.changeApprovalMode}
            onSettings={app.setSettings}
            onChangeReasoningEffort={app.changeReasoningEffort}
            onLoadAgyModels={app.loadAgyModels}
            onUpdateAgyConfig={app.changeAgyConfig}
            onLoadAgyUsage={app.loadAgyUsage}
            onLoadCodexCapabilities={app.loadCodexCapabilities}
            onUpdateCodexConfig={app.changeCodexConfig}
            onRoom={app.replaceRoom}
            onError={app.report}
            onPetSignal={app.handlePetSignal}
            onSend={app.send}
            onEnsureRoom={app.ensureDraftRoom}
            onPromoteRoom={app.activatePromotedRoom}
            utilityAiConfigured={Boolean(app.utilityAiStatus?.configured)}
            onGenerateTitle={app.generateCurrentRoomTitle}
            onTranslateMessage={app.handleTranslateMessage}
            onTranslateDraft={app.handleTranslateDraft}
            workbenchOpen={app.workbenchOpen}
            workbenchMaximized={app.workbenchMaximized}
            onOpenWorkbench={app.openWorkbench}
            onExitWorkbenchMaximize={() => app.setWorkbenchMaximized(false)}
            onToggleWorkbench={app.toggleWorkbench}
            onToggleWorkbenchMaximize={() => app.setWorkbenchMaximized((prev) => !prev)}
            onOpenShare={() => app.setShareModalOpen(true)}
            hasActiveShare={app.hasActiveShare}
            onShareUpdate={app.bumpShareRefresh}
          />
        )}
      </main>

      <AppShellModals
        shareModalOpen={app.shareModalOpen}
        room={app.room}
        activeWorkspacePath={app.activeWorkspacePath}
        shareRefreshSeq={app.shareRefreshSeq}
        onCloseShare={() => app.setShareModalOpen(false)}
        onOpenGeneralSettings={() => app.setSettings('General')}
        onCreateShareFromDraft={app.handleCreateShareFromDraft}
        onShareChanged={app.setHasActiveShare}
        folder={app.folder}
        recentWorkspaces={app.recentWorkspaces}
        onCloseFolder={() => app.setFolder(undefined)}
        onSaveFolder={app.saveWorkspaceModal}
        pendingDelete={app.pendingDelete}
        deleting={app.deleting}
        onConfirmDelete={app.confirmRemove}
        onCloseDelete={() => app.setPendingDelete(undefined)}
        settings={app.settings}
        onCloseSettings={() => {
          app.setSettings(undefined);
          void app.refreshExtensions();
        }}
        onExtensionsChanged={() => void app.refreshExtensions()}
        onOpenPluginConsole={(pluginId) => app.openPluginConsole(pluginId)}
        onDefaultPersonaChange={app.changeDefaultPersona}
        defaultApprovalMode={app.defaultApprovalMode}
        safetyGuardReady={app.safetyGuardReady}
        onDefaultApprovalModeChange={app.setDefaultApprovalMode}
        onUtilityAiChanged={app.setUtilityAiStatus}
        personas={app.personas}
        draftPersonaId={app.draftPersonaId}
        defaultId={app.defaultId}
        agyUsage={app.agyUsage}
        agyUsageLoading={app.agyUsageLoading}
        agyUsageError={app.agyUsageError}
        onLoadAgyUsage={app.loadAgyUsage}
        onSavePersona={app.savePersona}
        onDeletePersona={app.handleDeletePersona}
        effectivePetSignal={app.effectivePetSignal}
      />
    </div>
  );
}
