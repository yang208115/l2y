import type { Dispatch, RefObject, SetStateAction } from 'react';
import type {
  AgentKind,
  ApprovalMode,
  CreateRoomShareInput,
  Room,
  SendMessageInput,
  TranslateDraftInput,
  TranslateMessageInput,
  Workspace,
} from '@l2y/shared';
import {
  addWorkspace,
  createRoom,
  createRoomShare,
  deleteRoom,
  generateRoomTitle,
  removeWorkspace,
  sendMessage,
  translateDraft,
  translateMessage,
  updateRoom,
  uploadRoomFiles,
} from '../api/client.js';
import { folderName } from '../format.js';
import {
  isSameNavigationIdentity,
  resolveRoomDeletionTarget,
  type NavigationController,
  type NavigationIdentity,
} from '../router/navigation.js';
import {
  executeAddWorkspaceAction,
  executeSaveWorkspaceModalAction,
  type WorkspaceModalTarget,
} from './room-action-guards.js';
import { expandWorkspace } from './state/stores.js';
import { persistAgentBySession } from './storage.js';

interface UseRoomActionsParams {
  nav: NavigationController;
  rooms: Room[];
  roomsRef: RefObject<Room[]>;
  room?: Room;
  draftKey: string;
  draftWorkspacePath: string;
  draftPersonaId?: string;
  setDraftPersonaId: (personaId: string | undefined) => void;
  draftApprovalMode?: ApprovalMode;
  setDraftApprovalMode: (approvalMode: ApprovalMode | undefined) => void;
  clearDraftOverridesForKey: (targetKey: string) => void;
  defaultApprovalMode: ApprovalMode;
  agentBySession: Record<string, AgentKind>;
  setAgentBySession: Dispatch<SetStateAction<Record<string, AgentKind>>>;
  selectedAgent: AgentKind;
  setSessionAgent: (key: string, next: AgentKind) => void;
  setShareModalOpen: Dispatch<SetStateAction<boolean>>;
  preserveShareModalForPath: (targetPathname: string) => void;
  collapseSidebarOnMobile: () => void;
  clearError: () => void;
  report: (err: Error) => void;
  upsertRoomState: (updated: Room) => void;
  removeRoomState: (roomId: string) => void;
  replaceDeletedPersonaInRooms: (deletedId: string, fallbackPersonaId: string) => void;
  upsertWorkspaceState: (ws: Workspace) => void;
  removeWorkspaceState: (workspacePath: string) => void;
  replaceRoom: (updated: Room) => void;
  bumpShareRefresh: () => void;
}

export function useRoomActions(p: UseRoomActionsParams) {
  const {
    nav,
    rooms,
    roomsRef,
    room,
    draftKey,
    draftWorkspacePath,
    draftPersonaId,
    setDraftPersonaId,
    draftApprovalMode,
    setDraftApprovalMode,
    clearDraftOverridesForKey,
    defaultApprovalMode,
    agentBySession,
    setAgentBySession,
    selectedAgent,
    setSessionAgent,
    setShareModalOpen,
    preserveShareModalForPath,
    collapseSidebarOnMobile,
    clearError,
    report,
    upsertRoomState,
    removeRoomState,
    replaceDeletedPersonaInRooms,
    upsertWorkspaceState,
    removeWorkspaceState,
    replaceRoom,
    bumpShareRefresh,
  } = p;

  function select(id?: string) {
    setShareModalOpen(false);
    clearError();
    if (id) {
      const target = rooms.find((r) => r.id === id);
      if (target?.workspacePath) {
        expandWorkspace(target.workspacePath);
      }
      nav.openChat(id);
    } else {
      nav.newChat('');
    }
    collapseSidebarOnMobile();
  }

  function startDraft(workspacePath = '') {
    setShareModalOpen(false);
    clearError();
    if (workspacePath) {
      expandWorkspace(workspacePath);
    }
    nav.newChat(workspacePath);
    collapseSidebarOnMobile();
  }

  async function handleCreateShareFromDraft(input: CreateRoomShareInput) {
    clearError();
    const originNav = nav.getCurrentIdentity();
    const capturedDraftKey = draftKey;
    const capturedWs = draftWorkspacePath;
    const capturedPersonaId = draftPersonaId;
    const capturedApprovalMode = draftApprovalMode;
    const capturedAgent = agentBySession[`draft:${capturedWs}`] ?? 'personal';
    let created: Room | undefined;
    try {
      const roomTitle =
        input.title?.trim() || (capturedWs ? `${folderName(capturedWs)} 外部协作` : '外部协作');
      created = await createRoom({
        workspacePath: capturedWs,
        title: roomTitle,
        defaultPersonaId: capturedPersonaId,
        approvalMode: capturedApprovalMode ?? defaultApprovalMode,
      });
      await createRoomShare(created.id, {
        ...input,
        title: roomTitle,
      });
      const createdRoom = created;
      upsertRoomState(createdRoom);
      if (createdRoom.workspacePath) {
        upsertWorkspaceState({
          path: createdRoom.workspacePath,
          createdAt: createdRoom.createdAt,
          updatedAt: createdRoom.updatedAt,
        });
        expandWorkspace(createdRoom.workspacePath);
      }
      setSessionAgent(createdRoom.id, capturedAgent);
      bumpShareRefresh();
      if (isSameNavigationIdentity(originNav, nav.getCurrentIdentity())) {
        clearDraftOverridesForKey(capturedDraftKey);
        preserveShareModalForPath(`/chat/${createdRoom.id}`);
        nav.replaceWithChat(createdRoom.id);
      }
    } catch (err) {
      if (created) {
        void deleteRoom(created.id).catch(() => {});
      }
      report(err as Error);
      throw err;
    }
  }

  async function deleteRoomById(target: Room) {
    try {
      await deleteRoom(target.id);
      const remaining = roomsRef.current.filter((r) => r.id !== target.id);
      removeRoomState(target.id);
      nav.markRoomDeleted(target.id);
      setAgentBySession((prev) => {
        if (!(target.id in prev)) return prev;
        const { [target.id]: _removed, ...rest } = prev;
        persistAgentBySession(rest);
        return rest;
      });
      const nextTarget = resolveRoomDeletionTarget({
        deletedRoom: target,
        remainingRooms: remaining,
        currentIdentity: nav.getCurrentIdentity(),
      });
      if (nextTarget?.kind === 'room') {
        const nextRoom = remaining.find((r) => r.id === nextTarget.roomId);
        if (nextRoom?.workspacePath) {
          expandWorkspace(nextRoom.workspacePath);
        }
        nav.replaceWithChat(nextTarget.roomId);
      } else if (nextTarget?.kind === 'draft') {
        if (nextTarget.workspacePath) {
          expandWorkspace(nextTarget.workspacePath);
        }
        nav.replaceWithDraft(nextTarget.workspacePath);
      }
    } catch (err) {
      report(err as Error);
    }
  }

  async function ensureDraftRoom(preferredAgent?: AgentKind): Promise<Room> {
    if (room) return room;
    clearError();
    const originNav = nav.getCurrentIdentity();
    const capturedDraftKey = draftKey;
    const capturedWs = draftWorkspacePath;
    const capturedPersonaId = draftPersonaId;
    const capturedApprovalMode = draftApprovalMode;
    const capturedAgent = preferredAgent ?? agentBySession[`draft:${capturedWs}`] ?? 'personal';
    const created = await createRoom({
      workspacePath: capturedWs,
      title: '新对话',
      defaultPersonaId: capturedPersonaId,
      approvalMode: capturedApprovalMode ?? defaultApprovalMode,
    });
    upsertRoomState(created);
    if (created.workspacePath) {
      upsertWorkspaceState({
        path: created.workspacePath,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      });
      expandWorkspace(created.workspacePath);
    }
    setSessionAgent(created.id, capturedAgent);
    if (isSameNavigationIdentity(originNav, nav.getCurrentIdentity())) {
      clearDraftOverridesForKey(capturedDraftKey);
      nav.replaceWithChat(created.id);
    }
    return created;
  }

  function activatePromotedRoom(
    promoted: Room,
    preferredAgent?: AgentKind,
    expectedOriginNav?: NavigationIdentity,
  ): void {
    upsertRoomState(promoted);
    if (promoted.workspacePath) {
      upsertWorkspaceState({
        path: promoted.workspacePath,
        createdAt: promoted.createdAt,
        updatedAt: promoted.updatedAt,
      });
      expandWorkspace(promoted.workspacePath);
    }
    if (preferredAgent) {
      setSessionAgent(promoted.id, preferredAgent);
    }
    if (!expectedOriginNav || isSameNavigationIdentity(expectedOriginNav, nav.getCurrentIdentity())) {
      nav.openChat(promoted.id);
    }
  }

  async function send(input: SendMessageInput, files: File[] = []) {
    clearError();
    if (room) {
      try {
        let uploadedIds: string[] = [];
        if (files.length > 0) {
          const uploaded = await uploadRoomFiles(room.id, files);
          uploadedIds = uploaded.map((a) => a.id);
        }
        await sendMessage(room.id, {
          ...input,
          inputArtifactIds: [...input.inputArtifactIds, ...uploadedIds],
        });
        if (input.targetAgent) {
          setSessionAgent(room.id, input.targetAgent);
        }
      } catch (err) {
        report(err as Error);
        throw err;
      }
      return;
    }

    const originNav = nav.getCurrentIdentity();
    const capturedDraftKey = draftKey;
    const capturedWs = draftWorkspacePath;
    const capturedPersonaId = draftPersonaId;
    const capturedApprovalMode = draftApprovalMode;
    const capturedAgent =
      input.targetAgent ?? agentBySession[`draft:${capturedWs}`] ?? 'personal';
    let created: Room | undefined;
    try {
      created = await createRoom({
        workspacePath: capturedWs,
        title: '新对话',
        defaultPersonaId: capturedPersonaId,
        approvalMode: capturedApprovalMode ?? defaultApprovalMode,
      });
      let uploadedIds: string[] = [];
      if (files.length > 0) {
        const uploaded = await uploadRoomFiles(created.id, files);
        uploadedIds = uploaded.map((a) => a.id);
      }
      await sendMessage(created.id, {
        ...input,
        inputArtifactIds: [...input.inputArtifactIds, ...uploadedIds],
      });
      const createdRoom = created;
      upsertRoomState(createdRoom);
      if (createdRoom.workspacePath) {
        upsertWorkspaceState({
          path: createdRoom.workspacePath,
          createdAt: createdRoom.createdAt,
          updatedAt: createdRoom.updatedAt,
        });
        expandWorkspace(createdRoom.workspacePath);
      }
      setSessionAgent(createdRoom.id, capturedAgent);
      if (isSameNavigationIdentity(originNav, nav.getCurrentIdentity())) {
        clearDraftOverridesForKey(capturedDraftKey);
        preserveShareModalForPath(`/chat/${createdRoom.id}`);
        nav.replaceWithChat(createdRoom.id);
      }
    } catch (err) {
      if (created) {
        void deleteRoom(created.id).catch(() => {});
      }
      report(err as Error);
      throw err;
    }
  }

  async function handleAddWorkspace(workspacePath: string, originNav = nav.getCurrentIdentity()) {
    await executeAddWorkspaceAction({
      workspacePath,
      originNav,
      nav,
      addWorkspaceFn: addWorkspace,
      upsertWorkspaceState,
      expandWorkspace,
      startDraft,
    });
  }

  async function handleRemoveWorkspace(workspacePath: string) {
    clearError();
    try {
      await removeWorkspace(workspacePath);
      removeWorkspaceState(workspacePath);
      const current = nav.getCurrentIdentity();
      if (current.kind === 'draft' && current.draftWorkspacePath === workspacePath) {
        nav.setDraftWorkspace('');
      }
    } catch (err) {
      report(err as Error);
    }
  }

  async function renameCurrentRoom(title: string) {
    if (!room) return;
    try {
      replaceRoom(await updateRoom(room.id, { title }));
    } catch (err) {
      report(err as Error);
    }
  }

  async function generateCurrentRoomTitle() {
    if (!room) return;
    clearError();
    try {
      replaceRoom(await generateRoomTitle(room.id));
    } catch (err) {
      report(err as Error);
    }
  }

  async function handleTranslateMessage(messageId: string, input: TranslateMessageInput) {
    if (!room) return;
    await translateMessage(room.id, messageId, input);
  }

  async function handleTranslateDraft(input: TranslateDraftInput) {
    if (!room) return;
    await translateDraft(room.id, input);
  }

  async function updateParticipants(participants: AgentKind[]) {
    if (!room) return;
    try {
      const updated = await updateRoom(room.id, { participants });
      replaceRoom(updated);
      if (!updated.participants.includes(selectedAgent)) {
        setSessionAgent(room.id, updated.participants[0] ?? 'personal');
      }
    } catch (err) {
      report(err as Error);
      throw err;
    }
  }

  async function changeApprovalMode(next: ApprovalMode) {
    clearError();
    if (!room) {
      setDraftApprovalMode(next);
      return;
    }
    try {
      replaceRoom(await updateRoom(room.id, { approvalMode: next }));
    } catch (err) {
      report(err as Error);
    }
  }

  async function selectPersona(personaId: string) {
    clearError();
    if (!room) {
      setDraftPersonaId(personaId);
      return;
    }
    if (personaId === room.defaultPersonaId) return;
    try {
      replaceRoom(await updateRoom(room.id, { defaultPersonaId: personaId }));
    } catch (err) {
      report(err as Error);
    }
  }

  async function applyRoomPersona(personaId: string) {
    if (room && personaId !== room.defaultPersonaId) {
      replaceRoom(await updateRoom(room.id, { defaultPersonaId: personaId }));
    } else if (!room) {
      setDraftPersonaId(personaId);
    }
  }

  function replaceDeletedPersona(deletedId: string, fallbackPersonaId: string) {
    replaceDeletedPersonaInRooms(deletedId, fallbackPersonaId);
    if (draftPersonaId === deletedId) {
      setDraftPersonaId(fallbackPersonaId);
    }
  }

  async function saveWorkspaceModal(
    mode: 'workspace' | 'bind',
    workspacePath: string,
    target?: WorkspaceModalTarget,
  ) {
    await executeSaveWorkspaceModalAction({
      mode,
      workspacePath,
      target,
      currentRoom: room,
      nav,
      addWorkspaceFn: addWorkspace,
      updateRoomFn: updateRoom,
      upsertWorkspaceState,
      expandWorkspace,
      replaceRoom,
      startDraft,
    });
  }

  return {
    select,
    startDraft,
    handleCreateShareFromDraft,
    deleteRoomById,
    ensureDraftRoom,
    activatePromotedRoom,
    send,
    handleRemoveWorkspace,
    renameCurrentRoom,
    generateCurrentRoomTitle,
    handleTranslateMessage,
    handleTranslateDraft,
    updateParticipants,
    changeApprovalMode,
    selectPersona,
    applyRoomPersona,
    replaceDeletedPersona,
    saveWorkspaceModal,
  };
}
