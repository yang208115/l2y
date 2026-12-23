import type { Room, Workspace } from '@l2y/shared';
import {
  isSameNavigationIdentity,
  type NavigationController,
  type NavigationIdentity,
} from '../router/navigation.js';

export type WorkspaceModalTarget =
  | { kind: 'workspace'; originNav: NavigationIdentity; initialWorkspacePath: string }
  | { kind: 'bind-room'; roomId: string; originNav: NavigationIdentity; initialWorkspacePath: string }
  | { kind: 'bind-draft'; originNav: NavigationIdentity; initialWorkspacePath: string };

export interface ExecuteAddWorkspaceParams {
  workspacePath: string;
  originNav: NavigationIdentity;
  nav: NavigationController;
  addWorkspaceFn: (workspacePath: string) => Promise<Workspace>;
  upsertWorkspaceState: (ws: Workspace) => void;
  expandWorkspace: (workspacePath: string) => void;
  startDraft: (workspacePath?: string) => void;
}

export async function executeAddWorkspaceAction({
  workspacePath,
  originNav,
  nav,
  addWorkspaceFn,
  upsertWorkspaceState,
  expandWorkspace,
  startDraft,
}: ExecuteAddWorkspaceParams): Promise<Workspace> {
  const ws = await addWorkspaceFn(workspacePath);
  upsertWorkspaceState(ws);
  expandWorkspace(ws.path);
  if (isSameNavigationIdentity(originNav, nav.getCurrentIdentity())) {
    startDraft(ws.path);
  }
  return ws;
}

export interface ExecuteSaveWorkspaceModalParams {
  mode: 'workspace' | 'bind';
  workspacePath: string;
  target?: WorkspaceModalTarget;
  currentRoom?: Room;
  nav: NavigationController;
  addWorkspaceFn: (workspacePath: string) => Promise<Workspace>;
  updateRoomFn: (roomId: string, patch: { workspacePath: string }) => Promise<Room>;
  upsertWorkspaceState: (ws: Workspace) => void;
  expandWorkspace: (workspacePath: string) => void;
  replaceRoom: (updated: Room) => void;
  startDraft: (workspacePath?: string) => void;
}

export async function executeSaveWorkspaceModalAction({
  mode,
  workspacePath,
  target,
  currentRoom,
  nav,
  addWorkspaceFn,
  updateRoomFn,
  upsertWorkspaceState,
  expandWorkspace,
  replaceRoom,
  startDraft,
}: ExecuteSaveWorkspaceModalParams): Promise<void> {
  if (mode === 'workspace' || target?.kind === 'workspace') {
    await executeAddWorkspaceAction({
      workspacePath,
      originNav: target?.originNav ?? nav.getCurrentIdentity(),
      nav,
      addWorkspaceFn,
      upsertWorkspaceState,
      expandWorkspace,
      startDraft,
    });
    return;
  }

  const effectiveTarget: WorkspaceModalTarget =
    target ??
    (currentRoom
      ? {
          kind: 'bind-room',
          roomId: currentRoom.id,
          originNav: nav.getCurrentIdentity(),
          initialWorkspacePath: currentRoom.workspacePath,
        }
      : {
          kind: 'bind-draft',
          originNav: nav.getCurrentIdentity(),
          initialWorkspacePath: '',
        });

  if (!isSameNavigationIdentity(effectiveTarget.originNav, nav.getCurrentIdentity())) {
    return;
  }

  if (effectiveTarget.kind === 'bind-room') {
    const updated = await updateRoomFn(effectiveTarget.roomId, { workspacePath });
    replaceRoom(updated);
    if (updated.workspacePath) {
      upsertWorkspaceState({
        path: updated.workspacePath,
        createdAt: updated.updatedAt,
        updatedAt: updated.updatedAt,
      });
      expandWorkspace(updated.workspacePath);
    }
    return;
  }

  if (!workspacePath) {
    nav.setDraftWorkspace('');
    return;
  }

  const ws = await addWorkspaceFn(workspacePath);
  upsertWorkspaceState(ws);
  expandWorkspace(ws.path);
  if (isSameNavigationIdentity(effectiveTarget.originNav, nav.getCurrentIdentity())) {
    nav.setDraftWorkspace(ws.path);
  }
}
