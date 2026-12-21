import type {
  CreateRoomShareInput,
  ImportArtifactToWorkspaceInput,
  ImportArtifactToWorkspaceResult,
  RoomShare,
  ShareSettingsStatus,
  UpdateRoomShareInput,
  UpdateShareSettingsInput,
} from '@l2y/shared';
import type { ApiRequestError } from './request.js';
import { requestJson } from './request.js';

export async function getShareSettings(): Promise<ShareSettingsStatus> {
  return requestJson<ShareSettingsStatus>('/api/settings/share');
}

export async function updateShareSettings(
  input: UpdateShareSettingsInput,
): Promise<ShareSettingsStatus> {
  return requestJson<ShareSettingsStatus>('/api/settings/share', {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export async function listRoomShares(
  roomId: string,
): Promise<{ shares: RoomShare[]; sharePublicBaseUrl: string }> {
  return requestJson<{ shares: RoomShare[]; sharePublicBaseUrl: string }>(
    `/api/rooms/${encodeURIComponent(roomId)}/shares`,
  );
}

export async function createRoomShare(
  roomId: string,
  input: CreateRoomShareInput,
): Promise<RoomShare> {
  const res = await requestJson<{ share: RoomShare }>(
    `/api/rooms/${encodeURIComponent(roomId)}/shares`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  return res.share;
}

export async function updateRoomShare(
  roomId: string,
  shareId: string,
  input: UpdateRoomShareInput,
): Promise<RoomShare> {
  const res = await requestJson<{ share: RoomShare }>(
    `/api/rooms/${encodeURIComponent(roomId)}/shares/${encodeURIComponent(shareId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    },
  );
  return res.share;
}

export async function revokeRoomShare(roomId: string, shareId: string): Promise<RoomShare> {
  const res = await requestJson<{ share: RoomShare }>(
    `/api/rooms/${encodeURIComponent(roomId)}/shares/${encodeURIComponent(shareId)}`,
    {
      method: 'DELETE',
    },
  );
  return res.share;
}

export async function removeRoomShareGuest(
  roomId: string,
  shareId: string,
  guestId: string,
): Promise<void> {
  await requestJson<{ ok: boolean }>(
    `/api/rooms/${encodeURIComponent(roomId)}/shares/${encodeURIComponent(shareId)}/guests/${encodeURIComponent(guestId)}`,
    {
      method: 'DELETE',
    },
  );
}

export async function getRoomShareCopyForAi(
  roomId: string,
  shareId: string,
): Promise<{ text: string; agentUrl: string; guestUrl: string; isLocalOnly: boolean }> {
  return requestJson<{ text: string; agentUrl: string; guestUrl: string; isLocalOnly: boolean }>(
    `/api/rooms/${encodeURIComponent(roomId)}/shares/${encodeURIComponent(shareId)}/copy-for-ai`,
  );
}

export async function importArtifactToWorkspace(
  artifactId: string,
  input: ImportArtifactToWorkspaceInput,
): Promise<ImportArtifactToWorkspaceResult> {
  const res = await fetch(`/api/artifacts/${encodeURIComponent(artifactId)}/import-to-workspace`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const err = new Error(typeof data.error === 'string' ? data.error : `导入失败 (${res.status})`) as ApiRequestError;
    err.status = res.status;
    if (data.exists === true) err.code = 'FILE_EXISTS';
    throw err;
  }
  return data as unknown as ImportArtifactToWorkspaceResult;
}
