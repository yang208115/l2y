import type { Dispatch, SetStateAction } from 'react';
import type {
  AgentKind,
  ApprovalMode,
  CreateRoomShareInput,
  Persona,
  ReasoningEffort,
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
  setDefaultPersona,
  translateDraft,
  translateMessage,
  updatePersona,
  updateRoom,
  uploadRoomFiles,
} from '../api/client.js';
import type { SettingsTab } from '../components/SettingsModal.js';
import { folderName } from '../format.js';
import { persistAgentBySession } from './storage.js';

interface UseRoomActionsParams {
  rooms: Room[];
  setRooms: Dispatch<SetStateAction<Room[]>>;
  setWorkspaces: Dispatch<SetStateAction<Workspace[]>>;
  room?: Room;
  activeId?: string;
  setActiveId: Dispatch<SetStateAction<string | undefined>>;
  draftWorkspacePath: string;
  setDraftWorkspacePath: Dispatch<SetStateAction<string>>;
  draftPersonaId?: string;
  setDraftPersonaId: Dispatch<SetStateAction<string | undefined>>;
  draftApprovalMode?: ApprovalMode;
  setDraftApprovalMode: Dispatch<SetStateAction<ApprovalMode | undefined>>;
  defaultApprovalMode: ApprovalMode;
  defaultId: string;
  setDefaultId: Dispatch<SetStateAction<string>>;
  persona?: Persona;
  setPersonas: Dispatch<SetStateAction<Persona[]>>;
  agentBySession: Record<string, AgentKind>;
  setAgentBySession: Dispatch<SetStateAction<Record<string, AgentKind>>>;
  selectedAgent: AgentKind;
  setSessionAgent: (key: string, next: AgentKind) => void;
  pendingDelete?: Room;
  setPendingDelete: Dispatch<SetStateAction<Room | undefined>>;
  deleting: boolean;
  setDeleting: Dispatch<SetStateAction<boolean>>;
  folder?: 'workspace' | 'bind';
  setActiveView: Dispatch<SetStateAction<'chat' | 'plugin-console'>>;
  setShareModalOpen: Dispatch<SetStateAction<boolean>>;
  setSettings: Dispatch<SetStateAction<SettingsTab | undefined>>;
  setCollapsed: Dispatch<SetStateAction<boolean>>;
  clearError: () => void;
  report: (err: Error) => void;
  upsertWorkspaceState: (ws: Workspace) => void;
  replaceRoom: (updated: Room) => void;
  expandWorkspace: (workspacePath: string) => void;
  bumpShareRefresh: () => void;
}

export function useRoomActions(p: UseRoomActionsParams) {
  const {
    rooms,
    setRooms,
    setWorkspaces,
    room,
    activeId,
    setActiveId,
    draftWorkspacePath,
    setDraftWorkspacePath,
    draftPersonaId,
    setDraftPersonaId,
    draftApprovalMode,
    setDraftApprovalMode,
    defaultApprovalMode,
    defaultId,
    setDefaultId,
    persona,
    setPersonas,
    agentBySession,
    setAgentBySession,
    selectedAgent,
    setSessionAgent,
    pendingDelete,
    setPendingDelete,
    deleting,
    setDeleting,
    folder,
    setActiveView,
    setShareModalOpen,
    setSettings,
    setCollapsed,
    clearError,
    report,
    upsertWorkspaceState,
    replaceRoom,
    expandWorkspace,
    bumpShareRefresh,
  } = p;

  function select(id?: string) {
    setActiveView('chat');
    setActiveId(id);
    setShareModalOpen(false);
    clearError();
    if (id) {
      const target = rooms.find((r) => r.id === id);
      if (target?.workspacePath) {
        expandWorkspace(target.workspacePath);
      }
    }
    if (matchMedia('(max-width: 780px)').matches) setCollapsed(true);
  }

  function startDraft(workspacePath = '') {
    setActiveView('chat');
    setActiveId(undefined);
    setDraftWorkspacePath(workspacePath);
    setDraftPersonaId(undefined);
    setDraftApprovalMode(undefined);
    setShareModalOpen(false);
    clearError();
    if (workspacePath) {
      expandWorkspace(workspacePath);
    }
    if (matchMedia('(max-width: 780px)').matches) setCollapsed(true);
  }

  async function handleCreateShareFromDraft(input: CreateRoomShareInput) {
    clearError();
    let created: Room | undefined;
    try {
      const roomTitle = input.title?.trim() || (draftWorkspacePath ? `${folderName(draftWorkspacePath)} 外部协作` : '外部协作');
      created = await createRoom({
        workspacePath: draftWorkspacePath,
        title: roomTitle,
        defaultPersonaId: draftPersonaId,
        approvalMode: draftApprovalMode ?? defaultApprovalMode,
      });
      await createRoomShare(created.id, {
        ...input,
        title: roomTitle,
      });
      setRooms((prev) => [created!, ...prev]);
      if (created.workspacePath) {
        upsertWorkspaceState({
          path: created.workspacePath,
          createdAt: created.createdAt,
          updatedAt: created.updatedAt,
        });
        expandWorkspace(created.workspacePath);
      }
      setDraftPersonaId(undefined);
      setDraftApprovalMode(undefined);
      const nextAgent = agentBySession[`draft:${draftWorkspacePath}`] ?? 'personal';
      setSessionAgent(created.id, nextAgent);
      setActiveId(created.id);
      bumpShareRefresh();
    } catch (err) {
      if (created) {
        void deleteRoom(created.id).catch(() => {});
      }
      report(err as Error);
      throw err;
    }
  }

  async function confirmRemove() {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    try {
      await deleteRoom(pendingDelete.id);
      const remaining = rooms.filter((r) => r.id !== pendingDelete.id);
      setRooms(remaining);
      setAgentBySession((prev) => {
        if (!(pendingDelete.id in prev)) return prev;
        const { [pendingDelete.id]: _removed, ...rest } = prev;
        persistAgentBySession(rest);
        return rest;
      });
      if (pendingDelete.id === activeId) {
        const deletedWs = pendingDelete.workspacePath;
        if (deletedWs) {
          const sameWs = remaining.find((r) => r.workspacePath === deletedWs);
          if (sameWs) {
            select(sameWs.id);
          } else {
            startDraft(deletedWs);
          }
        } else {
          const nextIndependent = remaining.find((r) => !r.workspacePath);
          if (nextIndependent) {
            select(nextIndependent.id);
          } else {
            startDraft('');
          }
        }
      }
      setPendingDelete(undefined);
    } catch (err) {
      report(err as Error);
      setPendingDelete(undefined);
    } finally {
      setDeleting(false);
    }
  }

  async function ensureDraftRoom(preferredAgent?: AgentKind): Promise<Room> {
    if (room) return room;
    clearError();
    const created = await createRoom({
      workspacePath: draftWorkspacePath,
      title: '新对话',
      defaultPersonaId: draftPersonaId,
      approvalMode: draftApprovalMode ?? defaultApprovalMode,
    });
    setRooms((prev) => [created, ...prev]);
    if (created.workspacePath) {
      upsertWorkspaceState({
        path: created.workspacePath,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      });
      expandWorkspace(created.workspacePath);
    }
    setDraftPersonaId(undefined);
    setDraftApprovalMode(undefined);
    const nextAgent = preferredAgent ?? agentBySession[`draft:${draftWorkspacePath}`] ?? 'personal';
    setSessionAgent(created.id, nextAgent);
    setActiveId(created.id);
    return created;
  }

  function activatePromotedRoom(promoted: Room, preferredAgent?: AgentKind): void {
    setRooms((prev) =>
      [promoted, ...prev.filter((r) => r.id !== promoted.id)].sort(
        (a, b) => b.updatedAt - a.updatedAt,
      ),
    );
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
    setActiveId(promoted.id);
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

    let created: Room | undefined;
    try {
      created = await createRoom({
        workspacePath: draftWorkspacePath,
        title: '新对话',
        defaultPersonaId: draftPersonaId,
        approvalMode: draftApprovalMode ?? defaultApprovalMode,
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
      setRooms((prev) => [created!, ...prev]);
      if (created.workspacePath) {
        upsertWorkspaceState({
          path: created.workspacePath,
          createdAt: created.createdAt,
          updatedAt: created.updatedAt,
        });
        expandWorkspace(created.workspacePath);
      }
      setDraftPersonaId(undefined);
      setDraftApprovalMode(undefined);
      const nextAgent = input.targetAgent ?? agentBySession[`draft:${draftWorkspacePath}`] ?? 'personal';
      setSessionAgent(created!.id, nextAgent);
      setActiveId(created.id);
    } catch (err) {
      if (created) {
        void deleteRoom(created.id).catch(() => {});
      }
      report(err as Error);
      throw err;
    }
  }

  async function handleAddWorkspace(workspacePath: string) {
    const ws = await addWorkspace(workspacePath);
    upsertWorkspaceState(ws);
    expandWorkspace(ws.path);
    startDraft(ws.path);
  }

  async function handleRemoveWorkspace(workspacePath: string) {
    clearError();
    try {
      await removeWorkspace(workspacePath);
      setWorkspaces((prev) => prev.filter((w) => w.path !== workspacePath));
      if (!activeId && draftWorkspacePath === workspacePath) {
        setDraftWorkspacePath('');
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

  async function savePersona(saved: Persona, here: boolean, asDefault: boolean) {
    setPersonas((prev) => [...prev.filter((p) => p.id !== saved.id), saved]);
    if (asDefault && saved.id !== defaultId) {
      await setDefaultPersona(saved.id);
      setDefaultId(saved.id);
    }
    if (here) {
      if (room && saved.id !== room.defaultPersonaId) {
        replaceRoom(await updateRoom(room.id, { defaultPersonaId: saved.id }));
      } else if (!room) {
        setDraftPersonaId(saved.id);
      }
    }
    setSettings(undefined);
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

  async function changeDefaultPersona(personaId: string) {
    await setDefaultPersona(personaId);
    setDefaultId(personaId);
  }

  function handleDeletePersona(deletedId: string, fallbackPersonaId: string) {
    setPersonas((prev) => prev.filter((p) => p.id !== deletedId));
    setRooms((prev) =>
      prev.map((r) =>
        r.defaultPersonaId === deletedId ? { ...r, defaultPersonaId: fallbackPersonaId } : r,
      ),
    );
    if (draftPersonaId === deletedId) {
      setDraftPersonaId(fallbackPersonaId);
    }
  }

  async function changeReasoningEffort(effort: ReasoningEffort | '') {
    if (!persona) return;
    try {
      const updated = await updatePersona(persona.id, { reasoningEffort: effort });
      setPersonas((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
    } catch (err) {
      report(err as Error);
    }
  }

  const saveWorkspaceModal = async (workspacePath: string) => {
    if (folder === 'workspace') {
      await handleAddWorkspace(workspacePath);
      return;
    }
    if (!room) {
      if (workspacePath) {
        const ws = await addWorkspace(workspacePath);
        upsertWorkspaceState(ws);
        expandWorkspace(ws.path);
        setDraftWorkspacePath(ws.path);
      } else {
        setDraftWorkspacePath('');
      }
      return;
    }
    const updated = await updateRoom(room.id, { workspacePath });
    replaceRoom(updated);
    if (updated.workspacePath) {
      upsertWorkspaceState({
        path: updated.workspacePath,
        createdAt: updated.updatedAt,
        updatedAt: updated.updatedAt,
      });
      expandWorkspace(updated.workspacePath);
    }
  };

  return {
    select,
    startDraft,
    handleCreateShareFromDraft,
    confirmRemove,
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
    savePersona,
    selectPersona,
    changeDefaultPersona,
    handleDeletePersona,
    changeReasoningEffort,
    saveWorkspaceModal,
  };
}
