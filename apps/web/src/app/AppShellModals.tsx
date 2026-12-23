import { useEffect, useRef, useState } from 'react';
import type { Persona, Room } from '@l2y/shared';
import { ConfirmModal } from '../components/Modal.js';
import { RoomShareModal } from '../components/RoomShareModal.js';
import { SettingsModal, type SettingsTab } from '../components/SettingsModal.js';
import { WorkspaceModal } from '../components/WorkspaceBar.js';
import { folderName } from '../format.js';
import { PetOverlay } from '../pets/PetOverlay.js';
import { useAppRoute, useNavigation } from '../router/useNavigation.js';
import type { WorkspaceModalTarget } from './room-action-guards.js';
import { useAgentCapabilitiesContext, useExtensions } from './state/CapabilitiesContext.js';
import { useRooms } from './state/RoomContext.js';
import { useSettings } from './state/SettingsContext.js';
import {
  useAppError,
  useAppModals,
  useAppUiActions,
  usePetSignal,
  type FolderModalMode,
} from './state/ShellUiContext.js';
import { resolveEffectivePetSignal } from './state/stores.js';

function ConnectedRoomShareModal() {
  const {
    room,
    activeWorkspacePath,
    shareRefreshSeq,
    handleCreateShareFromDraft,
    setHasActiveShare,
  } = useRooms();
  const { closeShareModal } = useAppUiActions();
  const { openSettings } = useNavigation();

  return (
    <RoomShareModal
      room={room}
      defaultTitle={
        activeWorkspacePath ? `${folderName(activeWorkspacePath)} 外部协作` : '外部协作'
      }
      shareUpdateSeq={shareRefreshSeq}
      onClose={closeShareModal}
      onOpenGeneralSettings={() => openSettings('General')}
      onCreateFromDraft={handleCreateShareFromDraft}
      onShareChanged={setHasActiveShare}
    />
  );
}

function ShareModalSlot() {
  const { shareModalOpen } = useAppModals();
  return shareModalOpen ? <ConnectedRoomShareModal /> : null;
}

function ConnectedWorkspaceModal({ mode }: { mode: FolderModalMode }) {
  const { room, activeWorkspacePath, recentWorkspaces, saveWorkspaceModal } = useRooms();
  const { closeFolderModal } = useAppUiActions();
  const nav = useNavigation();
  const [capturedTarget] = useState<WorkspaceModalTarget>(() => {
    const originNav = nav.getCurrentIdentity();
    if (mode === 'workspace') {
      return { kind: 'workspace', originNav, initialWorkspacePath: '' };
    }
    if (room) {
      return {
        kind: 'bind-room',
        roomId: room.id,
        originNav,
        initialWorkspacePath: room.workspacePath,
      };
    }
    return {
      kind: 'bind-draft',
      originNav,
      initialWorkspacePath: activeWorkspacePath,
    };
  });

  return (
    <WorkspaceModal
      mode={mode}
      workspacePath={capturedTarget.initialWorkspacePath}
      recentWorkspaces={recentWorkspaces}
      onClose={closeFolderModal}
      onSave={(workspacePath) => saveWorkspaceModal(mode, workspacePath, capturedTarget)}
    />
  );
}

function FolderModalSlot() {
  const { folder } = useAppModals();
  return folder ? <ConnectedWorkspaceModal mode={folder} /> : null;
}

function ConnectedDeleteRoomModal({ target }: { target: Room }) {
  const { deleteRoomById } = useRooms();
  const { closeDeleteModal } = useAppUiActions();
  const [deleting, setDeleting] = useState(false);

  const handleConfirm = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await deleteRoomById(target);
      closeDeleteModal();
    } finally {
      setDeleting(false);
    }
  };

  return (
    <ConfirmModal
      title="删除会话？"
      message={`「${target.title}」及其全部消息将被永久删除。`}
      confirmLabel={deleting ? '删除中...' : '删除会话'}
      busy={deleting}
      onConfirm={handleConfirm}
      onClose={closeDeleteModal}
    />
  );
}

function DeleteRoomModalSlot() {
  const { pendingDelete } = useAppModals();
  return pendingDelete ? <ConnectedDeleteRoomModal target={pendingDelete} /> : null;
}

function ConnectedSettingsModal({ activeTab }: { activeTab: SettingsTab }) {
  const {
    room,
    activeWorkspacePath,
    draftPersonaId,
    applyRoomPersona,
    replaceDeletedPersona,
  } = useRooms();
  const {
    personas,
    defaultPersonaId,
    defaultApprovalMode,
    setDefaultApprovalMode,
    safetyGuardReady,
    setUtilityAiStatus,
    upsertPersona,
    removePersona,
    changeDefaultPersona,
  } = useSettings();
  const { refreshExtensions } = useExtensions();
  const { agyUsage, agyUsageLoading, agyUsageError, loadAgyUsage } =
    useAgentCapabilitiesContext();
  const { switchSettingsTab, closeSettings, openPluginConsole } = useNavigation();

  const handleSavePersona = async (saved: Persona, here: boolean, asDefault: boolean) => {
    upsertPersona(saved);
    if (asDefault && saved.id !== defaultPersonaId) {
      await changeDefaultPersona(saved.id);
    }
    if (here) {
      await applyRoomPersona(saved.id);
    }
    closeSettings();
  };

  const handleDeletePersona = (deletedId: string, fallbackPersonaId: string) => {
    removePersona(deletedId);
    replaceDeletedPersona(deletedId, fallbackPersonaId);
  };

  return (
    <SettingsModal
      activeTab={activeTab}
      onTabChange={switchSettingsTab}
      workspacePath={activeWorkspacePath}
      onClose={closeSettings}
      onExtensionsChanged={() => void refreshExtensions()}
      onOpenPluginConsole={(pluginId) => openPluginConsole(pluginId)}
      onDefaultPersonaChange={changeDefaultPersona}
      defaultApprovalMode={defaultApprovalMode}
      safetyGuardReady={safetyGuardReady}
      onDefaultApprovalModeChange={setDefaultApprovalMode}
      onUtilityAiChanged={setUtilityAiStatus}
      personas={personas}
      currentId={room?.defaultPersonaId ?? draftPersonaId}
      defaultId={defaultPersonaId}
      agyUsage={agyUsage}
      agyUsageLoading={agyUsageLoading}
      agyUsageError={agyUsageError}
      onLoadAgyUsage={loadAgyUsage}
      onSave={handleSavePersona}
      onDeletePersona={handleDeletePersona}
    />
  );
}

function SettingsModalSlot() {
  const { settingsTab } = useAppRoute();
  const { refreshExtensions } = useExtensions();
  const prevSettingsTabRef = useRef<SettingsTab | undefined>(settingsTab);

  useEffect(() => {
    if (prevSettingsTabRef.current && !settingsTab) {
      void refreshExtensions();
    }
    prevSettingsTabRef.current = settingsTab;
  }, [settingsTab, refreshExtensions]);

  return settingsTab ? <ConnectedSettingsModal activeTab={settingsTab} /> : null;
}

function AppPetOverlay() {
  const petSignal = usePetSignal();
  const { error, errorSeq } = useAppError();
  const { openSettings } = useNavigation();
  const effectivePetSignal = resolveEffectivePetSignal(petSignal, error, errorSeq);

  return (
    <PetOverlay
      signal={effectivePetSignal}
      onOpenSettings={() => openSettings('General')}
    />
  );
}

export function AppShellModals() {
  return (
    <>
      <ShareModalSlot />
      <FolderModalSlot />
      <DeleteRoomModalSlot />
      <SettingsModalSlot />
      <AppPetOverlay />
    </>
  );
}
