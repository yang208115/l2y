import type {
  ChatMessage,
  CreatePersonaInput,
  Persona,
  ProviderModelOption,
  ProviderSettingsStatus,
  RemoteAccessStatus,
  Room,
  SiwcAuthStatus,
  SiwcLoginInput,
  SiwcLoginStart,
  SiwcLogoutResult,
  SiwcModel,
  SiwcUsageResponse,
  StreamingDraft,
  TranslateDraftInput,
  TranslateMessageInput,
  UiPreferences,
  UpdatePersonaInput,
  UpdateProviderSettingsInput,
  UpdateRemoteAccessInput,
  UpdateUiPreferencesInput,
  UpdateUtilityAiSettingsInput,
  UtilityAiModelsRequest,
  UtilityAiSettingsStatus,
  UtilityAiTestRequest,
  UtilityAiTestResult,
} from '@l2y/shared';
import { requestJson } from './request.js';
import {
  clearCachedSiwcData,
  readSiwcClientCache,
  resolveSiwcCacheKey,
  writeSiwcClientCache,
} from './siwc-cache.js';

export function listPersonas() {
  return requestJson<{ personas: Persona[]; defaultPersonaId: string }>('/api/personas');
}

export function setDefaultPersona(id: string) {
  return requestJson<{ defaultPersonaId: string }>(`/api/personas/${id}/default`, { method: 'POST' });
}

export async function createPersona(input: CreatePersonaInput): Promise<Persona> {
  const res = await requestJson<{ persona: Persona }>('/api/personas', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.persona;
}

export async function updatePersona(
  personaId: string,
  input: UpdatePersonaInput,
): Promise<Persona> {
  const res = await requestJson<{ persona: Persona }>(`/api/personas/${personaId}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
  return res.persona;
}

export async function deletePersona(
  personaId: string,
): Promise<{ ok: boolean; fallbackPersonaId: string }> {
  return requestJson<{ ok: boolean; fallbackPersonaId: string }>(`/api/personas/${personaId}`, {
    method: 'DELETE',
  });
}

export function getSettings() {
  return requestJson<ProviderSettingsStatus>('/api/settings');
}

export function updateSettings(input: UpdateProviderSettingsInput) {
  return requestJson<ProviderSettingsStatus>('/api/settings', {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function getRemoteAccessSettings(): Promise<RemoteAccessStatus> {
  return requestJson<RemoteAccessStatus>('/api/settings/remote-access');
}

export function updateRemoteAccessSettings(
  input: UpdateRemoteAccessInput,
): Promise<RemoteAccessStatus> {
  return requestJson<RemoteAccessStatus>('/api/settings/remote-access', {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function getUiPreferences(): Promise<UiPreferences> {
  return requestJson<UiPreferences>('/api/settings/ui-preferences');
}

export function updateUiPreferences(
  input: UpdateUiPreferencesInput,
): Promise<UiPreferences> {
  return requestJson<UiPreferences>('/api/settings/ui-preferences', {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function getUtilityAiSettings(): Promise<UtilityAiSettingsStatus> {
  return requestJson<UtilityAiSettingsStatus>('/api/settings/utility-ai');
}

export function updateUtilityAiSettings(
  input: UpdateUtilityAiSettingsInput,
): Promise<UtilityAiSettingsStatus> {
  return requestJson<UtilityAiSettingsStatus>('/api/settings/utility-ai', {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function fetchUtilityAiModels(
  input: UtilityAiModelsRequest = {},
): Promise<{
  source: 'live' | 'preset';
  models: ProviderModelOption[];
  warning?: string;
}> {
  return requestJson<{
    source: 'live' | 'preset';
    models: ProviderModelOption[];
    warning?: string;
  }>('/api/settings/utility-ai/models', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function testUtilityAiConnection(
  input: UtilityAiTestRequest = {},
): Promise<UtilityAiTestResult> {
  return requestJson<UtilityAiTestResult>('/api/settings/utility-ai/test', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function translateMessage(
  roomId: string,
  messageId: string,
  input: TranslateMessageInput,
): Promise<ChatMessage> {
  const res = await requestJson<{ message: ChatMessage }>(
    `/api/rooms/${roomId}/messages/${messageId}/translate`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
  return res.message;
}

export function translateDraft(
  roomId: string,
  input: TranslateDraftInput,
): Promise<{ draft?: StreamingDraft; message?: ChatMessage }> {
  return requestJson<{ draft?: StreamingDraft; message?: ChatMessage }>(
    `/api/rooms/${roomId}/draft/translate`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
}

export async function generateRoomTitle(roomId: string): Promise<Room> {
  const res = await requestJson<{ room: Room }>(`/api/rooms/${roomId}/generate-title`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  return res.room;
}

export async function getSiwcStatus(): Promise<SiwcAuthStatus> {
  const next = await requestJson<SiwcAuthStatus>('/api/siwc/status');
  const prev = readSiwcClientCache();
  if (!next.connected) {
    writeSiwcClientCache({ status: next, modelsByProfile: {}, usageByProfile: {} });
  } else {
    writeSiwcClientCache({ ...prev, status: next });
  }
  return next;
}

export function startSiwcLogin(input: SiwcLoginInput = {}): Promise<SiwcLoginStart> {
  return requestJson<SiwcLoginStart>('/api/siwc/login', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function completeSiwcLogin(callbackInput: string): Promise<SiwcAuthStatus> {
  const next = await requestJson<SiwcAuthStatus>('/api/siwc/login/complete', {
    method: 'POST',
    body: JSON.stringify({ callbackInput }),
  });
  writeSiwcClientCache({
    status: next,
    modelsByProfile: {},
    usageByProfile: {},
  });
  return next;
}

export async function getSiwcUsage(
  options: { profileId?: string; force?: boolean } = {},
): Promise<SiwcUsageResponse> {
  const params = new URLSearchParams();
  if (options.profileId) params.set('profileId', options.profileId);
  if (options.force) params.set('force', '1');
  const query = params.toString();
  const res = await requestJson<SiwcUsageResponse>(`/api/siwc/usage${query ? `?${query}` : ''}`);
  const prev = readSiwcClientCache();
  const nextUsage = {
    ...prev.usageByProfile,
    [res.profileId]: res,
    ...(options.profileId && prev.status?.activeProfileId !== res.profileId ? {} : { active: res }),
  };
  writeSiwcClientCache({
    ...prev,
    usageByProfile: nextUsage,
  });
  return res;
}

export function cancelSiwcLogin(): Promise<SiwcAuthStatus> {
  return requestJson<SiwcAuthStatus>('/api/siwc/login/cancel', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function logoutSiwc(profileId?: string): Promise<SiwcLogoutResult> {
  const result = await requestJson<SiwcLogoutResult>('/api/siwc/logout', {
    method: 'POST',
    body: JSON.stringify(profileId ? { profileId } : {}),
  });
  const targetKey = profileId?.trim() || readSiwcClientCache().status?.activeProfileId;
  if (targetKey) clearCachedSiwcData(targetKey);
  const prev = readSiwcClientCache();
  if (!result.status.connected) {
    writeSiwcClientCache({ status: result.status, modelsByProfile: {}, usageByProfile: {} });
  } else {
    writeSiwcClientCache({ ...prev, status: result.status });
  }
  return result;
}

export async function listSiwcModels(
  profileId?: string,
  options: { force?: boolean } = {},
): Promise<SiwcModel[]> {
  const params = new URLSearchParams();
  if (profileId) params.set('profileId', profileId);
  if (options.force) params.set('force', '1');
  const query = params.toString();
  const res = await requestJson<{ models: SiwcModel[] }>(
    `/api/siwc/models${query ? `?${query}` : ''}`,
  );
  if (res.models.length > 0) {
    const prev = readSiwcClientCache();
    const key = resolveSiwcCacheKey(profileId);
    const nextModels = {
      ...prev.modelsByProfile,
      [key]: res.models,
      ...(profileId ? {} : { active: res.models }),
    };
    writeSiwcClientCache({
      ...prev,
      modelsByProfile: nextModels,
    });
  }
  return res.models;
}

export async function selectSiwcProfile(profileId: string): Promise<SiwcAuthStatus> {
  const next = await requestJson<SiwcAuthStatus>('/api/siwc/profiles/select', {
    method: 'POST',
    body: JSON.stringify({ profileId }),
  });
  const prev = readSiwcClientCache();
  writeSiwcClientCache({
    ...prev,
    status: next,
  });
  return next;
}

export interface DirectoryEntry {
  name: string;
  path: string;
  isGit: boolean;
}

export interface DirectoryListing {
  current: string;
  parent: string | null;
  home: string;
  canPickNative: boolean;
  directories: DirectoryEntry[];
}

export interface PickDirectoryResult {
  cancelled: boolean;
  path: string | null;
}

export function listDirectories(dirPath?: string, showHidden = false): Promise<DirectoryListing> {
  const params = new URLSearchParams();
  if (dirPath) params.set('path', dirPath);
  if (showHidden) params.set('showHidden', '1');
  const query = params.toString();
  return requestJson<DirectoryListing>(`/api/fs/directories${query ? `?${query}` : ''}`);
}

export function pickDirectory(initialPath?: string): Promise<PickDirectoryResult> {
  return requestJson<PickDirectoryResult>('/api/fs/pick-directory', {
    method: 'POST',
    body: JSON.stringify(initialPath ? { initialPath } : {}),
  });
}

export interface OpenLocalPathResult {
  ok: true;
  path: string;
  kind: 'file' | 'directory';
}

export function buildLocalFileUrl(filePath: string, options?: { download?: boolean }): string {
  const params = new URLSearchParams({ path: filePath });
  if (options?.download) params.set('download', '1');
  return `/api/fs/file?${params.toString()}`;
}

export function openLocalFile(filePath: string): Promise<OpenLocalPathResult> {
  return requestJson<OpenLocalPathResult>('/api/fs/open', {
    method: 'POST',
    body: JSON.stringify({ path: filePath }),
  });
}
