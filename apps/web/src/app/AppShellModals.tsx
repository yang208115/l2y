import type {
  AgyUsageSnapshot,
  ApprovalMode,
  CreateRoomShareInput,
  Persona,
  Room,
  UtilityAiSettingsStatus,
} from '@l2y/shared';
import { ConfirmModal } from '../components/Modal.js';
import { RoomShareModal } from '../components/RoomShareModal.js';
import { SettingsModal, type SettingsTab } from '../components/SettingsModal.js';
import { WorkspaceModal } from '../components/WorkspaceBar.js';
import { folderName } from '../format.js';
import { PetOverlay } from '../pets/PetOverlay.js';
import type { PetSessionSignal } from '../pets/store.js';

interface AppShellModalsProps {
  shareModalOpen: boolean;
  room?: Room;
  activeWorkspacePath: string;
  shareRefreshSeq: number;
  onCloseShare: () => void;
  onOpenGeneralSettings: () => void;
  onCreateShareFromDraft: (input: CreateRoomShareInput) => Promise<void>;
  onShareChanged: (active: boolean) => void;
  folder?: 'workspace' | 'bind';
  recentWorkspaces: string[];
  onCloseFolder: () => void;
  onSaveFolder: (workspacePath: string) => Promise<void>;
  pendingDelete?: Room;
  deleting: boolean;
  onConfirmDelete: () => Promise<void>;
  onCloseDelete: () => void;
  settings?: SettingsTab;
  onCloseSettings: () => void;
  onExtensionsChanged: () => void;
  onOpenPluginConsole: (pluginId?: string) => void;
  onDefaultPersonaChange: (id: string) => Promise<void>;
  defaultApprovalMode: ApprovalMode;
  safetyGuardReady: boolean;
  onDefaultApprovalModeChange: (mode: ApprovalMode) => void;
  onUtilityAiChanged: (status: UtilityAiSettingsStatus) => void;
  personas: Persona[];
  draftPersonaId?: string;
  defaultId: string;
  agyUsage: AgyUsageSnapshot | null;
  agyUsageLoading: boolean;
  agyUsageError: string;
  onLoadAgyUsage: (refresh?: boolean) => Promise<void>;
  onSavePersona: (saved: Persona, here: boolean, asDefault: boolean) => Promise<void>;
  onDeletePersona: (deletedId: string, fallbackPersonaId: string) => void;
  effectivePetSignal: PetSessionSignal;
}

export function AppShellModals({
  shareModalOpen,
  room,
  activeWorkspacePath,
  shareRefreshSeq,
  onCloseShare,
  onOpenGeneralSettings,
  onCreateShareFromDraft,
  onShareChanged,
  folder,
  recentWorkspaces,
  onCloseFolder,
  onSaveFolder,
  pendingDelete,
  deleting,
  onConfirmDelete,
  onCloseDelete,
  settings,
  onCloseSettings,
  onExtensionsChanged,
  onOpenPluginConsole,
  onDefaultPersonaChange,
  defaultApprovalMode,
  safetyGuardReady,
  onDefaultApprovalModeChange,
  onUtilityAiChanged,
  personas,
  draftPersonaId,
  defaultId,
  agyUsage,
  agyUsageLoading,
  agyUsageError,
  onLoadAgyUsage,
  onSavePersona,
  onDeletePersona,
  effectivePetSignal,
}: AppShellModalsProps) {
  return (
    <>
      {shareModalOpen && (
        <RoomShareModal
          room={room}
          defaultTitle={activeWorkspacePath ? `${folderName(activeWorkspacePath)} 外部协作` : '外部协作'}
          shareUpdateSeq={shareRefreshSeq}
          onClose={onCloseShare}
          onOpenGeneralSettings={onOpenGeneralSettings}
          onCreateFromDraft={onCreateShareFromDraft}
          onShareChanged={onShareChanged}
        />
      )}

      {folder && (
        <WorkspaceModal
          mode={folder}
          workspacePath={activeWorkspacePath}
          recentWorkspaces={recentWorkspaces}
          onClose={onCloseFolder}
          onSave={onSaveFolder}
        />
      )}

      {pendingDelete && (
        <ConfirmModal
          title="删除会话？"
          message={`「${pendingDelete.title}」及其全部消息将被永久删除。`}
          confirmLabel={deleting ? '删除中...' : '删除会话'}
          busy={deleting}
          onConfirm={onConfirmDelete}
          onClose={onCloseDelete}
        />
      )}

      {settings && (
        <SettingsModal
          initialTab={settings}
          workspacePath={activeWorkspacePath}
          onClose={onCloseSettings}
          onExtensionsChanged={onExtensionsChanged}
          onOpenPluginConsole={onOpenPluginConsole}
          onDefaultPersonaChange={onDefaultPersonaChange}
          defaultApprovalMode={defaultApprovalMode}
          safetyGuardReady={safetyGuardReady}
          onDefaultApprovalModeChange={onDefaultApprovalModeChange}
          onUtilityAiChanged={onUtilityAiChanged}
          personas={personas}
          currentId={room?.defaultPersonaId ?? draftPersonaId}
          defaultId={defaultId}
          agyUsage={agyUsage}
          agyUsageLoading={agyUsageLoading}
          agyUsageError={agyUsageError}
          onLoadAgyUsage={onLoadAgyUsage}
          onSave={onSavePersona}
          onDeletePersona={onDeletePersona}
        />
      )}

      <PetOverlay
        signal={effectivePetSignal}
        onOpenSettings={onOpenGeneralSettings}
      />
    </>
  );
}
