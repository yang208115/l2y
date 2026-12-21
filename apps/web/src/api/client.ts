import type {
  AgentContextAnalysis,
  AgentHandoff,
  AgentHealth,
  AgyCapabilities,
  AgyUsageSnapshot,
  ApplyProfileMemoryPatchInput,
  ApplyProfileMemoryPatchResult,
  ApprovalRequest,
  Artifact,
  AskBtwInput,
  BtwState,
  ChatMessage,
  CodexCapabilities,
  CompileSyncPromptInput,
  CompileSyncPromptResult,
  CreateCustomAgentInput,
  CreateMcpServerInput,
  CreateMemoryInput,
  CreatePersonaInput,
  CreateRoomInput,
  CreateRoomShareInput,
  CreateSkillInput,
  CustomAgent,
  EditMessageInput,
  ImportArtifactToWorkspaceInput,
  ImportArtifactToWorkspaceResult,
  ImportMcpJsonInput,
  ImportProfileMemoryInput,
  ImportSkillInput,
  InstalledPlugin,
  InstallPluginInput,
  McpServer,
  McpServerTestResult,
  Memory,
  MemoryScope,
  PausedHandoff,
  Persona,
  PersonalCapabilitiesResponse,
  PluginConflict,
  PluginIngressStatus,
  PluginPreview,
  PluginRoomEvent,
  PluginRoomTaskStatsSnapshot,
  PluginRuntimeLogEntry,
  PluginRuntimeState,
  PluginSessionMessage,
  PluginSessionSummary,
  PreviewPluginInput,
  ProfileMemoryStatus,
  ResolvedPluginPanel,
  TogglePluginActivationInput,
  UpdatePluginIngressInput,
  UpdatePluginRuntimeInput,
  ProviderConnectionTestResult,
  ProviderKind,
  ProviderModelOption,
  ProviderSettingsStatus,
  QueuedMessage,
  ScannedSkillPreview,
  Skill,
  SkillScope,
  UpdateAgyConfigInput,
  UpdateCodexConfigInput,
  UpdateCustomAgentInput,
  UpdateMcpServerInput,
  UpdateMemoryInput,
  UpdateProfileMemoryConfigInput,
  UpdateProviderSettingsInput,
  Room,
  RoomContextAnalysis,
  RoomSessionStats,
  RoomShare,
  RoomStreamEvent,
  SendMessageInput,
  ShareSettingsStatus,
  SiwcAuthStatus,
  SiwcLoginInput,
  SiwcLoginStart,
  SiwcLogoutResult,
  SiwcModel,
  SiwcUsageResponse,
  StreamingDraft,
  Task,
  ToolMetadata,
  TranslateDraftInput,
  TranslateMessageInput,
  UpdatePersonaInput,
  UpdateQueuedMessageInput,
  UpdateRoomInput,
  UpdateRoomShareInput,
  UpdateShareSettingsInput,
  UpdateSkillInput,
  UpdateUtilityAiSettingsInput,
  UtilityAiModelsRequest,
  UtilityAiSettingsStatus,
  UtilityAiTestRequest,
  UtilityAiTestResult,
  Workspace,
} from '@l2y/shared';

export interface ApiRequestError extends Error {
  code?: string;
  status?: number;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message = typeof data.error === 'string' ? data.error : `Request failed (${res.status})`;
    const error = new Error(message) as ApiRequestError;
    error.status = res.status;
    if (typeof data.code === 'string') error.code = data.code;
    throw error;
  }
  return data as T;
}

const SIWC_CACHE_STORAGE_KEY = 'l2y.siwc.cache.v1';

interface SiwcClientCacheState {
  status: SiwcAuthStatus | null;
  modelsByProfile: Record<string, SiwcModel[]>;
  usageByProfile: Record<string, SiwcUsageResponse>;
}

let siwcClientCache: SiwcClientCacheState | null = null;

function emptySiwcClientCache(): SiwcClientCacheState {
  return {
    status: null,
    modelsByProfile: {},
    usageByProfile: {},
  };
}

function readSiwcClientCache(): SiwcClientCacheState {
  if (siwcClientCache) return siwcClientCache;
  if (typeof window !== 'undefined') {
    try {
      const raw = window.sessionStorage.getItem(SIWC_CACHE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<SiwcClientCacheState> | null;
        if (parsed && typeof parsed === 'object') {
          siwcClientCache = {
            status: parsed.status && typeof parsed.status === 'object' ? parsed.status : null,
            modelsByProfile:
              parsed.modelsByProfile && typeof parsed.modelsByProfile === 'object'
                ? parsed.modelsByProfile
                : {},
            usageByProfile:
              parsed.usageByProfile && typeof parsed.usageByProfile === 'object'
                ? parsed.usageByProfile
                : {},
          };
          return siwcClientCache;
        }
      }
    } catch {
      /* Ignore storage access/parse failures. */
    }
  }
  siwcClientCache = emptySiwcClientCache();
  return siwcClientCache;
}

function writeSiwcClientCache(next: SiwcClientCacheState): void {
  siwcClientCache = next;
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(SIWC_CACHE_STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* Ignore storage quota/security failures. */
    }
  }
}

function resolveSiwcCacheKey(profileId?: string | null): string {
  const explicit = profileId?.trim();
  if (explicit) return explicit;
  return readSiwcClientCache().status?.activeProfileId ?? 'active';
}

export function getCachedSiwcStatus(): SiwcAuthStatus | null {
  return readSiwcClientCache().status;
}

export function getCachedSiwcModels(profileId?: string | null): SiwcModel[] {
  const cache = readSiwcClientCache();
  const key = resolveSiwcCacheKey(profileId);
  return cache.modelsByProfile[key] ?? [];
}

export function getCachedSiwcUsage(profileId?: string | null): SiwcUsageResponse | null {
  const cache = readSiwcClientCache();
  const key = resolveSiwcCacheKey(profileId);
  return cache.usageByProfile[key] ?? null;
}

export function clearCachedSiwcData(profileId?: string | null): void {
  const trimmed = profileId?.trim();
  if (!trimmed) {
    writeSiwcClientCache(emptySiwcClientCache());
    return;
  }
  const prev = readSiwcClientCache();
  const nextModels = { ...prev.modelsByProfile };
  const nextUsage = { ...prev.usageByProfile };
  delete nextModels[trimmed];
  delete nextUsage[trimmed];
  if (prev.status?.activeProfileId === trimmed) {
    delete nextModels.active;
    delete nextUsage.active;
  }
  writeSiwcClientCache({
    ...prev,
    modelsByProfile: nextModels,
    usageByProfile: nextUsage,
  });
}

export async function listWorkspaces(): Promise<Workspace[]> {
  const res = await requestJson<{ workspaces: Workspace[] }>('/api/workspaces');
  return res.workspaces;
}

export async function addWorkspace(path: string): Promise<Workspace> {
  const res = await requestJson<{ workspace: Workspace }>('/api/workspaces', {
    method: 'POST',
    body: JSON.stringify({ path }),
  });
  return res.workspace;
}

export async function removeWorkspace(path: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/workspaces?path=${encodeURIComponent(path)}`, {
    method: 'DELETE',
  });
}

export async function listRooms(): Promise<Room[]> {
  const res = await requestJson<{ rooms: Room[] }>('/api/rooms');
  return res.rooms;
}

export async function getRoomStats(roomId: string): Promise<RoomSessionStats> {
  const res = await requestJson<{ stats: RoomSessionStats }>(`/api/rooms/${roomId}/stats`);
  return res.stats;
}

export async function getRoomContext(roomId: string): Promise<RoomContextAnalysis> {
  const res = await requestJson<{ context: RoomContextAnalysis }>(`/api/rooms/${roomId}/context`);
  return res.context;
}

export async function previewDraftContext(params: {
  workspacePath?: string;
  personaId?: string;
}): Promise<AgentContextAnalysis> {
  const qs = new URLSearchParams();
  if (params.workspacePath?.trim()) qs.set('workspacePath', params.workspacePath.trim());
  if (params.personaId?.trim()) qs.set('personaId', params.personaId.trim());
  const suffix = qs.toString();
  const res = await requestJson<{ context: AgentContextAnalysis }>(
    `/api/context/preview${suffix ? `?${suffix}` : ''}`,
  );
  return res.context;
}

export async function createRoom(input: CreateRoomInput): Promise<Room> {
  const res = await requestJson<{ room: Room }>('/api/rooms', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.room;
}

export async function updateRoom(roomId: string, input: UpdateRoomInput): Promise<Room> {
  const res = await requestJson<{ room: Room }>(`/api/rooms/${roomId}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
  return res.room;
}

export async function deleteRoom(roomId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/rooms/${roomId}`, { method: 'DELETE' });
}

export async function listMessages(roomId: string): Promise<ChatMessage[]> {
  const res = await requestJson<{ messages: ChatMessage[] }>(`/api/rooms/${roomId}/messages`);
  return res.messages;
}

export async function sendMessage(
  roomId: string,
  input: SendMessageInput,
): Promise<{ userMessage: ChatMessage; task: Task }> {
  return requestJson<{ userMessage: ChatMessage; task: Task }>(`/api/rooms/${roomId}/messages`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function askBtw(roomId: string, input: AskBtwInput): Promise<BtwState> {
  const res = await requestJson<{ btw: BtwState }>(`/api/rooms/${roomId}/btw`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.btw;
}

export async function cancelBtw(roomId: string, threadId?: string): Promise<BtwState | null> {
  const url = threadId
    ? `/api/rooms/${roomId}/btw/${encodeURIComponent(threadId)}/cancel`
    : `/api/rooms/${roomId}/btw/cancel`;
  const res = await requestJson<{ btw: BtwState | null }>(url, {
    method: 'POST',
  });
  return res.btw;
}

export async function dismissBtw(roomId: string, threadId?: string): Promise<void> {
  const url = threadId
    ? `/api/rooms/${roomId}/btw/${encodeURIComponent(threadId)}`
    : `/api/rooms/${roomId}/btw`;
  await requestJson<{ ok: boolean }>(url, {
    method: 'DELETE',
  });
}

export async function promoteBtw(roomId: string, threadId: string): Promise<Room> {
  const res = await requestJson<{ room: Room }>(
    `/api/rooms/${roomId}/btw/${encodeURIComponent(threadId)}/promote`,
    { method: 'POST' },
  );
  return res.room;
}

export type EnqueueMessageResult =
  | { queued: true; queuedMessage: QueuedMessage }
  | { queued: false; userMessage: ChatMessage; task: Task };

export async function listQueuedMessages(roomId: string): Promise<QueuedMessage[]> {
  const res = await requestJson<{ queuedMessages: QueuedMessage[] }>(`/api/rooms/${roomId}/queue`);
  return res.queuedMessages;
}

export async function enqueueMessage(
  roomId: string,
  input: SendMessageInput,
): Promise<EnqueueMessageResult> {
  return requestJson<EnqueueMessageResult>(`/api/rooms/${roomId}/queue`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateQueuedMessage(
  roomId: string,
  queuedId: string,
  input: UpdateQueuedMessageInput,
): Promise<QueuedMessage> {
  const res = await requestJson<{ queuedMessage: QueuedMessage }>(
    `/api/rooms/${roomId}/queue/${queuedId}`,
    {
      method: 'PATCH',
      body: JSON.stringify(input),
    },
  );
  return res.queuedMessage;
}

export async function deleteQueuedMessage(roomId: string, queuedId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/rooms/${roomId}/queue/${queuedId}`, {
    method: 'DELETE',
  });
}

export async function sendQueuedMessageNow(
  roomId: string,
  queuedId: string,
): Promise<{
  mode?: 'steered' | 'dispatched' | 'interrupted_and_dispatched';
  userMessage: ChatMessage;
  task: Task;
}> {
  return requestJson<{
    mode?: 'steered' | 'dispatched' | 'interrupted_and_dispatched';
    userMessage: ChatMessage;
    task: Task;
  }>(`/api/rooms/${roomId}/queue/${queuedId}/send-now`, { method: 'POST' });
}

export async function rollbackMessage(
  roomId: string,
  messageId: string,
): Promise<{ message: ChatMessage; removedIds: string[] }> {
  return requestJson<{ message: ChatMessage; removedIds: string[] }>(
    `/api/rooms/${roomId}/messages/${messageId}/rollback`,
    { method: 'POST' },
  );
}

export async function editAndResendMessage(
  roomId: string,
  messageId: string,
  input: EditMessageInput,
): Promise<{ removedIds: string[]; userMessage: ChatMessage; task: Task }> {
  return requestJson<{ removedIds: string[]; userMessage: ChatMessage; task: Task }>(
    `/api/rooms/${roomId}/messages/${messageId}/edit`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
}

export async function cancelTask(roomId: string, taskId: string): Promise<Task> {
  const res = await requestJson<{ task: Task }>(`/api/rooms/${roomId}/tasks/${taskId}/cancel`, {
    method: 'POST',
  });
  return res.task;
}

export async function listPausedHandoffs(roomId: string): Promise<PausedHandoff[]> {
  const res = await requestJson<{ paused: PausedHandoff[] }>(`/api/rooms/${roomId}/handoffs`);
  return res.paused;
}

export async function resumePausedHandoff(roomId: string, sourceTaskId: string): Promise<Task> {
  const res = await requestJson<{ task: Task }>(
    `/api/rooms/${roomId}/handoffs/${sourceTaskId}/resume`,
    { method: 'POST' },
  );
  return res.task;
}

export async function discardPausedHandoff(roomId: string, sourceTaskId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/rooms/${roomId}/handoffs/${sourceTaskId}`, {
    method: 'DELETE',
  });
}

export async function listArtifacts(roomId: string): Promise<Artifact[]> {
  const res = await requestJson<{ artifacts: Artifact[] }>(`/api/rooms/${roomId}/artifacts`);
  return res.artifacts;
}

export async function getArtifactContent(
  artifactId: string,
): Promise<{ artifact: Artifact; content: string; isBinary?: boolean }> {
  return requestJson<{ artifact: Artifact; content: string; isBinary?: boolean }>(
    `/api/artifacts/${artifactId}/content`,
  );
}

export async function uploadRoomFiles(roomId: string, files: File[]): Promise<Artifact[]> {
  const formData = new FormData();
  for (const file of files) {
    formData.append('files', file, file.name);
  }
  const res = await fetch(`/api/rooms/${roomId}/uploads`, {
    method: 'POST',
    body: formData,
  });
  const data = (await res.json().catch(() => ({}))) as { artifacts?: Artifact[]; error?: string };
  if (!res.ok) {
    const message = typeof data.error === 'string' ? data.error : `Upload failed (${res.status})`;
    throw new Error(message);
  }
  return data.artifacts ?? [];
}

export function listPersonas() {
  return requestJson<{ personas: Persona[]; defaultPersonaId: string }>('/api/personas');
}

export function setDefaultPersona(id: string) {
  return requestJson<{ defaultPersonaId: string }>(`/api/personas/${id}/default`, { method: 'POST' });
}

async function getServerInstance(): Promise<string | undefined> {
  const health = await requestJson<{ ok: boolean; name: string; instanceId?: string }>('/api/health', {
    cache: 'no-store',
    signal: AbortSignal.timeout(2500),
  });
  return health.ok && health.name === 'l2y-server' ? health.instanceId : undefined;
}

export async function restartServer(): Promise<void> {
  const previous = await getServerInstance();
  if (!previous) throw new Error('当前后端不支持网页重启，请先在终端重新启动一次。');

  const result = await requestJson<{ restarting: boolean }>('/api/server/restart', {
    method: 'POST',
    headers: { 'x-l2y-instance': previous },
    signal: AbortSignal.timeout(5000),
  });
  if (!result.restarting) throw new Error('后端未确认重启请求，请检查服务日志。');

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const current = await getServerInstance().catch(() => undefined);
    if (current && current !== previous) return;
  }
  throw new Error('尚未检测到新的后端实例，请检查服务日志，必要时在终端重新启动。');
}

export function getSettings() {
  return requestJson<ProviderSettingsStatus>('/api/settings');
}

export function updateSettings(input: UpdateProviderSettingsInput) {
  return requestJson<ProviderSettingsStatus>('/api/settings', {
    method: 'PATCH', body: JSON.stringify(input),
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

export function getAgentsHealth() {
  return requestJson<{
    agents: AgentHealth[];
    tools: string[];
    toolDefinitions?: ToolMetadata[];
    codexHook: unknown;
  }>('/api/agents/health');
}

export function getPersonalModels(options: {
  provider: ProviderKind;
  baseUrl?: string;
}): Promise<{ source: 'live' | 'preset'; models: ProviderModelOption[]; warning?: string }> {
  const params = new URLSearchParams();
  params.set('provider', options.provider);
  if (options.baseUrl?.trim()) params.set('baseUrl', options.baseUrl.trim());
  return requestJson<{ source: 'live' | 'preset'; models: ProviderModelOption[]; warning?: string }>(
    `/api/agents/personal/models?${params.toString()}`,
  );
}

export function testPersonalProvider(options: {
  provider: ProviderKind;
  baseUrl?: string;
}): Promise<ProviderConnectionTestResult> {
  const params = new URLSearchParams();
  params.set('provider', options.provider);
  if (options.baseUrl?.trim()) params.set('baseUrl', options.baseUrl.trim());
  return requestJson<ProviderConnectionTestResult>(
    `/api/agents/personal/test?${params.toString()}`,
  );
}

export async function listMemories(params?: {
  scope?: MemoryScope;
  workspacePath?: string;
  query?: string;
  limit?: number;
}): Promise<Memory[]> {
  const qs = new URLSearchParams();
  if (params?.scope) qs.set('scope', params.scope);
  if (params?.workspacePath !== undefined) qs.set('workspacePath', params.workspacePath);
  if (params?.query?.trim()) qs.set('query', params.query.trim());
  if (params?.limit) qs.set('limit', String(params.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await requestJson<{ memories: Memory[] }>(`/api/memories${suffix}`);
  return res.memories;
}

export async function createMemory(
  input: CreateMemoryInput,
): Promise<{ memory: Memory; updated: boolean }> {
  return requestJson<{ memory: Memory; updated: boolean }>('/api/memories', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateMemory(id: string, input: UpdateMemoryInput): Promise<Memory> {
  const res = await requestJson<{ memory: Memory }>(`/api/memories/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
  return res.memory;
}

export async function deleteMemory(id: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/memories/${id}`, { method: 'DELETE' });
}

export async function getProfileMemoryStatus(): Promise<ProfileMemoryStatus> {
  const res = await requestJson<{ status: ProfileMemoryStatus }>('/api/memories/profile/status');
  return res.status;
}

export async function updateProfileMemoryConfig(
  input: UpdateProfileMemoryConfigInput,
): Promise<ProfileMemoryStatus> {
  const res = await requestJson<{ status: ProfileMemoryStatus }>('/api/memories/profile/config', {
    method: 'PUT',
    body: JSON.stringify(input),
  });
  return res.status;
}

export async function importProfileMemory(input: ImportProfileMemoryInput): Promise<{
  status: ProfileMemoryStatus;
  importedFiles: string[];
  snapshotDir?: string;
  mode: 'copy' | 'bind';
}> {
  return requestJson<{
    status: ProfileMemoryStatus;
    importedFiles: string[];
    snapshotDir?: string;
    mode: 'copy' | 'bind';
  }>('/api/memories/profile/import', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function deleteProfileMemoryProposal(
  proposalId: string,
): Promise<{ ok: boolean; remainingCount: number }> {
  return requestJson<{ ok: boolean; remainingCount: number }>(
    `/api/memories/profile/inbox/${encodeURIComponent(proposalId)}`,
    { method: 'DELETE' },
  );
}

export async function compileProfileSyncPrompt(
  input?: CompileSyncPromptInput,
): Promise<CompileSyncPromptResult> {
  return requestJson<CompileSyncPromptResult>('/api/memories/profile/compile-sync-prompt', {
    method: 'POST',
    body: JSON.stringify(input ?? {}),
  });
}

export async function applyProfileMemoryPatch(
  input: ApplyProfileMemoryPatchInput,
): Promise<ApplyProfileMemoryPatchResult> {
  const res = await fetch('/api/memories/profile/apply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<ApplyProfileMemoryPatchResult> & {
    error?: string;
  };
  if (typeof data.ok === 'boolean' && data.validation) {
    return data as ApplyProfileMemoryPatchResult;
  }
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as ApplyProfileMemoryPatchResult;
}

// --- Skills ---

export async function listSkills(params?: {
  scope?: SkillScope;
  workspacePath?: string;
  query?: string;
  includeFilesystem?: boolean;
}): Promise<Skill[]> {
  const qs = new URLSearchParams();
  if (params?.scope) qs.set('scope', params.scope);
  if (params?.workspacePath?.trim()) qs.set('workspacePath', params.workspacePath.trim());
  if (params?.query?.trim()) qs.set('query', params.query.trim());
  if (params?.includeFilesystem === false) qs.set('includeFilesystem', '0');
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const res = await requestJson<{ skills: Skill[] }>(`/api/skills${suffix}`);
  return res.skills;
}

export async function scanSkillsDirectory(dir?: string): Promise<{ dir: string; skills: ScannedSkillPreview[] }> {
  const qs = dir?.trim() ? `?dir=${encodeURIComponent(dir.trim())}` : '';
  return requestJson<{ dir: string; skills: ScannedSkillPreview[] }>(`/api/skills/scan${qs}`);
}

export async function createSkill(input: CreateSkillInput): Promise<Skill> {
  const res = await requestJson<{ skill: Skill }>('/api/skills', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.skill;
}

export async function importSkill(input: ImportSkillInput): Promise<{ skill: Skill; updated: boolean }> {
  return requestJson<{ skill: Skill; updated: boolean }>('/api/skills/import', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateSkill(id: string, input: UpdateSkillInput): Promise<Skill> {
  const res = await requestJson<{ skill: Skill }>(`/api/skills/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
  return res.skill;
}

export async function deleteSkill(id: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/skills/${id}`, { method: 'DELETE' });
}

// --- Plugins & Personal Capabilities ---

export async function listPlugins(workspacePath?: string): Promise<{
  plugins: InstalledPlugin[];
  conflicts: PluginConflict[];
}> {
  const qs = workspacePath?.trim()
    ? `?workspacePath=${encodeURIComponent(workspacePath.trim())}`
    : '';
  return requestJson<{ plugins: InstalledPlugin[]; conflicts: PluginConflict[] }>(
    `/api/plugins${qs}`,
  );
}

export async function previewPlugin(input: PreviewPluginInput): Promise<PluginPreview> {
  return requestJson<PluginPreview>('/api/plugins/preview', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function installPlugin(input: InstallPluginInput): Promise<{
  plugin: InstalledPlugin;
  updated: boolean;
}> {
  return requestJson<{ plugin: InstalledPlugin; updated: boolean }>('/api/plugins/install', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function setPluginActivation(
  pluginId: string,
  input: TogglePluginActivationInput,
): Promise<InstalledPlugin> {
  const res = await requestJson<{ plugin: InstalledPlugin }>(
    `/api/plugins/${encodeURIComponent(pluginId)}/activation`,
    {
      method: 'PUT',
      body: JSON.stringify(input),
    },
  );
  return res.plugin;
}

export async function uninstallPlugin(pluginId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/plugins/${encodeURIComponent(pluginId)}`, {
    method: 'DELETE',
  });
}

/** Runtime errors arrive with the saved configuration so callers can still refresh their view. */
export function checkPluginRuntimeResult(plugin: {
  runtimeState?: Pick<PluginRuntimeState, 'status' | 'lastError'>;
}): void {
  if (plugin.runtimeState?.status === 'error') {
    throw new Error(plugin.runtimeState.lastError || '插件启动失败，请查看运行日志。');
  }
}

export async function updatePluginRuntime(
  pluginId: string,
  input: UpdatePluginRuntimeInput,
): Promise<InstalledPlugin> {
  const res = await requestJson<{ plugin: InstalledPlugin }>(
    `/api/plugins/${encodeURIComponent(pluginId)}/runtime`,
    {
      method: 'PUT',
      body: JSON.stringify(input),
    },
  );
  return res.plugin;
}

export async function restartPluginRuntime(pluginId: string): Promise<InstalledPlugin> {
  const res = await requestJson<{ plugin: InstalledPlugin }>(
    `/api/plugins/${encodeURIComponent(pluginId)}/runtime/restart`,
    { method: 'POST' },
  );
  return res.plugin;
}

export async function getPluginRuntimeLogs(
  pluginId: string,
): Promise<{ state: PluginRuntimeState; logs: PluginRuntimeLogEntry[] }> {
  return requestJson<{ state: PluginRuntimeState; logs: PluginRuntimeLogEntry[] }>(
    `/api/plugins/${encodeURIComponent(pluginId)}/runtime/logs`,
  );
}

export async function getPluginIngress(): Promise<PluginIngressStatus> {
  const res = await requestJson<{ ingress: PluginIngressStatus }>('/api/plugins/ingress');
  return res.ingress;
}

export async function updatePluginIngress(
  input: UpdatePluginIngressInput,
): Promise<PluginIngressStatus> {
  const res = await requestJson<{ ingress: PluginIngressStatus }>('/api/plugins/ingress', {
    method: 'PUT',
    body: JSON.stringify(input),
  });
  return res.ingress;
}

export async function listPluginSessions(pluginId: string): Promise<PluginSessionSummary[]> {
  const res = await requestJson<{ sessions: PluginSessionSummary[] }>(
    `/api/plugins/${encodeURIComponent(pluginId)}/runtime/sessions`,
  );
  return res.sessions;
}

export async function getPluginSessionMessages(
  pluginId: string,
  sessionKey: string,
): Promise<PluginSessionMessage[]> {
  const res = await requestJson<{ messages: PluginSessionMessage[] }>(
    `/api/plugins/${encodeURIComponent(pluginId)}/runtime/sessions/${encodeURIComponent(sessionKey)}`,
  );
  return res.messages;
}

export async function clearPluginSession(pluginId: string, sessionKey: string): Promise<void> {
  await requestJson<{ ok: boolean }>(
    `/api/plugins/${encodeURIComponent(pluginId)}/runtime/sessions/${encodeURIComponent(sessionKey)}`,
    { method: 'DELETE' },
  );
}

export async function clearAllPluginSessions(pluginId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(
    `/api/plugins/${encodeURIComponent(pluginId)}/runtime/sessions`,
    { method: 'DELETE' },
  );
}

export function callPluginConsoleApi<T = unknown>(
  pluginId: string,
  subPath: string,
  init?: { method?: string; body?: unknown },
): Promise<T> {
  const trimmed = subPath.trim();
  if (
    !trimmed.startsWith('/')
    || trimmed.startsWith('//')
    || trimmed.includes('..')
    || trimmed.includes('\\')
    || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return Promise.reject(new Error(`非法的插件控制台路径：${subPath}`));
  }
  const method = (init?.method || 'GET').toUpperCase();
  const hasBody = init?.body !== undefined && method !== 'GET' && method !== 'HEAD';
  return requestJson<T>(
    `/api/plugins/${encodeURIComponent(pluginId)}/console-api${trimmed}`,
    {
      method,
      ...(hasBody ? { body: JSON.stringify(init.body) } : {}),
    },
  );
}

export async function getPersonalCapabilities(params?: {
  workspacePath?: string;
  personaId?: string;
}): Promise<PersonalCapabilitiesResponse> {
  const qs = new URLSearchParams();
  if (params?.workspacePath?.trim()) qs.set('workspacePath', params.workspacePath.trim());
  if (params?.personaId?.trim()) qs.set('personaId', params.personaId.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return requestJson<PersonalCapabilitiesResponse>(`/api/agents/personal/capabilities${suffix}`);
}

export async function getPluginPanelSnapshot(
  pluginId: string,
  panelId: string,
  roomId: string,
): Promise<{ panel: ResolvedPluginPanel; snapshot: PluginRoomTaskStatsSnapshot }> {
  return requestJson<{ panel: ResolvedPluginPanel; snapshot: PluginRoomTaskStatsSnapshot }>(
    `/api/plugins/${encodeURIComponent(pluginId)}/panels/${encodeURIComponent(panelId)}/rooms/${encodeURIComponent(roomId)}/snapshot`,
  );
}

export function subscribePluginPanelEvents(
  pluginId: string,
  panelId: string,
  roomId: string,
  onEvent: (event: PluginRoomEvent) => void,
  onError?: (err: Event) => void,
): () => void {
  const url = `/api/plugins/${encodeURIComponent(pluginId)}/panels/${encodeURIComponent(panelId)}/rooms/${encodeURIComponent(roomId)}/events`;
  const source = new EventSource(url);
  let closed = false;
  const dispose = () => {
    if (closed) return;
    closed = true;
    source.onerror = null;
    source.close();
  };
  source.addEventListener('plugin_event', (raw) => {
    if (closed) return;
    try {
      const parsed = JSON.parse((raw as MessageEvent).data) as PluginRoomEvent;
      onEvent(parsed);
    } catch {
      // Ignore malformed SSE payload
    }
  });
  source.onerror = (event) => {
    if (closed) return;
    // Stop immediately instead of retrying aggressively when revoked/unauthorized.
    if (source.readyState === EventSource.CLOSED) {
      dispose();
    }
    onError?.(event);
  };
  return dispose;
}

// --- MCP Servers ---

export async function listMcpServers(workspacePath?: string): Promise<McpServer[]> {
  const qs = workspacePath?.trim()
    ? `?workspacePath=${encodeURIComponent(workspacePath.trim())}`
    : '';
  const res = await requestJson<{ servers: McpServer[] }>(`/api/mcp${qs}`);
  return res.servers;
}

export async function createMcpServer(input: CreateMcpServerInput): Promise<McpServer> {
  const res = await requestJson<{ server: McpServer }>('/api/mcp', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.server;
}

export async function importMcpJson(
  input: ImportMcpJsonInput,
): Promise<{ imported: McpServer[]; errors: string[] }> {
  return requestJson<{ imported: McpServer[]; errors: string[] }>('/api/mcp/import-json', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateMcpServer(id: string, input: UpdateMcpServerInput): Promise<McpServer> {
  const res = await requestJson<{ server: McpServer }>(`/api/mcp/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
  return res.server;
}

export async function deleteMcpServer(id: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/mcp/${id}`, { method: 'DELETE' });
}

export async function testMcpServer(id: string, workspacePath?: string): Promise<McpServerTestResult> {
  const qs = workspacePath?.trim() ? `?workspacePath=${encodeURIComponent(workspacePath.trim())}` : '';
  return requestJson<McpServerTestResult>(`/api/mcp/${id}/test${qs}`, {
    method: 'POST',
  });
}

// --- Custom Agents ---

export async function listCustomAgents(workspacePath?: string): Promise<CustomAgent[]> {
  const qs = workspacePath?.trim()
    ? `?workspacePath=${encodeURIComponent(workspacePath.trim())}`
    : '';
  const res = await requestJson<{ agents: CustomAgent[] }>(`/api/custom-agents${qs}`);
  return res.agents;
}

export async function createCustomAgent(input: CreateCustomAgentInput): Promise<CustomAgent> {
  const res = await requestJson<{ agent: CustomAgent }>('/api/custom-agents', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.agent;
}

export async function updateCustomAgent(id: string, input: UpdateCustomAgentInput): Promise<CustomAgent> {
  const res = await requestJson<{ agent: CustomAgent }>(`/api/custom-agents/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
  return res.agent;
}

export async function deleteCustomAgent(id: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/custom-agents/${id}`, { method: 'DELETE' });
}

export function getAgyModels(options: { refresh?: boolean; cwd?: string } = {}): Promise<AgyCapabilities> {
  const params = new URLSearchParams();
  if (options.refresh) params.set('refresh', '1');
  if (options.cwd) params.set('cwd', options.cwd);
  const query = params.toString();
  return requestJson<AgyCapabilities>(`/api/agents/agy/models${query ? `?${query}` : ''}`);
}

const AGY_USAGE_CACHE_STORAGE_KEY = 'l2y.agy.usage.cache.v1';

let agyUsageClientCache: AgyUsageSnapshot | null | undefined;
let agyUsageInFlight: Promise<AgyUsageSnapshot> | null = null;

export function getCachedAgyUsage(): AgyUsageSnapshot | null {
  if (agyUsageClientCache !== undefined) return agyUsageClientCache;
  if (typeof window !== 'undefined') {
    try {
      const raw = window.sessionStorage.getItem(AGY_USAGE_CACHE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as AgyUsageSnapshot | null;
        if (parsed && typeof parsed === 'object' && typeof parsed.fetchedAt === 'number' && Array.isArray(parsed.groups)) {
          agyUsageClientCache = parsed;
          return parsed;
        }
      }
    } catch {
      /* Ignore storage access/parse failures. */
    }
  }
  agyUsageClientCache = null;
  return null;
}

function writeCachedAgyUsage(snapshot: AgyUsageSnapshot): void {
  agyUsageClientCache = snapshot;
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(AGY_USAGE_CACHE_STORAGE_KEY, JSON.stringify(snapshot));
    } catch {
      /* Ignore storage quota/security failures. */
    }
  }
}

export function getAgyUsage(options: { refresh?: boolean } = {}): Promise<AgyUsageSnapshot> {
  if (agyUsageInFlight && !options.refresh) {
    return agyUsageInFlight;
  }
  const query = options.refresh ? '?refresh=1' : '';
  const promise = requestJson<AgyUsageSnapshot>(`/api/agents/agy/usage${query}`)
    .then((res) => {
      if (res.available) {
        writeCachedAgyUsage(res);
      }
      return res;
    })
    .finally(() => {
      if (agyUsageInFlight === promise) {
        agyUsageInFlight = null;
      }
    });
  agyUsageInFlight = promise;
  return promise;
}

export function updateAgyConfig(input: UpdateAgyConfigInput, cwd?: string): Promise<AgyCapabilities> {
  const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
  return requestJson<AgyCapabilities>(`/api/agents/agy/config${query}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function getCodexCapabilities(options: { refresh?: boolean; cwd?: string } = {}): Promise<CodexCapabilities> {
  const params = new URLSearchParams();
  if (options.refresh) params.set('refresh', '1');
  if (options.cwd) params.set('cwd', options.cwd);
  const query = params.toString();
  return requestJson<CodexCapabilities>(`/api/agents/codex/capabilities${query ? `?${query}` : ''}`);
}

export function updateCodexConfig(input: UpdateCodexConfigInput, cwd: string): Promise<CodexCapabilities> {
  return requestJson<CodexCapabilities>(`/api/agents/codex/config?cwd=${encodeURIComponent(cwd)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export async function listPendingApprovals(roomId?: string): Promise<ApprovalRequest[]> {
  const query = roomId ? `?roomId=${encodeURIComponent(roomId)}` : '';
  const res = await requestJson<{ approvals: ApprovalRequest[] }>(`/api/approvals/pending${query}`);
  return res.approvals;
}

export async function resolveApproval(
  approvalId: string,
  approved: boolean,
): Promise<ApprovalRequest> {
  const res = await requestJson<{ approval: ApprovalRequest }>(
    `/api/approvals/${approvalId}/resolve`,
    {
      method: 'POST',
      body: JSON.stringify({ approved }),
    },
  );
  return res.approval;
}

export function subscribeRoomEvents(
  roomId: string,
  onEvent: (event: RoomStreamEvent) => void,
  onError?: (err: Event) => void,
): () => void {
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  function connect() {
    const stream = new EventSource(`/api/rooms/${roomId}/events`);
    stream.onopen = () => { attempts = 0; };
    stream.addEventListener('room_event', (raw) => {
      try {
        const parsed = JSON.parse((raw as MessageEvent).data) as RoomStreamEvent;
        onEvent(parsed);
      } catch {
        // Ignore malformed SSE payload
      }
    });
    stream.onerror = (event) => {
      // A proxy 5xx during restart stops the browser's native EventSource retries.
      if (stream.readyState === EventSource.CLOSED && attempts++ < 10) {
        retry = setTimeout(() => { source = connect(); }, 2000);
      }
      onError?.(event);
    };
    return stream;
  }
  let source = connect();
  return () => {
    clearTimeout(retry);
    source.onerror = null;
    source.close();
  };
}

// --- Workbench (Right Side Panel: File Tree, Git Diff Review, PTY Terminals, Side Question) ---

export interface WorkbenchTreeEntry {
  name: string;
  path: string;
  absPath: string;
  kind: 'directory' | 'file';
  size?: number;
}

export interface WorkbenchTreeResponse {
  workspacePath: string;
  workspaceName: string;
  dir: string;
  entries: WorkbenchTreeEntry[];
}

export interface WorkbenchFilePayload {
  path: string;
  absPath: string;
  name: string;
  size: number;
  mtimeMs: number;
  mimeType: string;
  isBinary: boolean;
  isImage: boolean;
  isPdf?: boolean;
  inWorkspace?: boolean;
  readOnly?: boolean;
  content: string;
  truncated: boolean;
  lineCount: number;
}

export type GitDiffScope = 'all' | 'unstaged' | 'staged';
export type GitFileStatus = 'M' | 'A' | 'D' | 'R' | 'U' | 'C';

export interface WorkbenchGitDiffFile {
  path: string;
  oldPath?: string;
  status: GitFileStatus;
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
  isBinary: boolean;
  patch: string;
}

export interface WorkbenchGitDiffResponse {
  isGitRepo: boolean;
  branch: string | null;
  ahead: number;
  behind: number;
  scope: GitDiffScope;
  totalAdditions: number;
  totalDeletions: number;
  files: WorkbenchGitDiffFile[];
}

export interface WorkbenchTerminalSession {
  id: string;
  title: string;
  shell: string;
  cwd: string;
  workspacePath: string;
  cols: number;
  rows: number;
  createdAt: number;
  exited: boolean;
  exitCode: number | null;
}

export function getWorkbenchTree(
  workspacePath: string,
  dir = '.',
): Promise<WorkbenchTreeResponse> {
  const params = new URLSearchParams({ workspacePath });
  if (dir && dir !== '.') params.set('dir', dir);
  return requestJson<WorkbenchTreeResponse>(`/api/workbench/tree?${params.toString()}`);
}

export async function searchWorkbenchFiles(
  workspacePath: string,
  q = '',
  limit = 40,
): Promise<Array<{ path: string; name: string }>> {
  const params = new URLSearchParams({ workspacePath, limit: String(limit) });
  if (q.trim()) params.set('q', q.trim());
  const res = await requestJson<{ files: Array<{ path: string; name: string }> }>(
    `/api/workbench/files/search?${params.toString()}`,
  );
  return res.files;
}

export function getWorkbenchFile(
  workspacePath: string,
  filePath: string,
): Promise<WorkbenchFilePayload> {
  const params = new URLSearchParams({ workspacePath, path: filePath });
  return requestJson<WorkbenchFilePayload>(`/api/workbench/file?${params.toString()}`);
}

export function getWorkbenchLocalFile(
  filePath: string,
  workspacePath?: string,
): Promise<WorkbenchFilePayload> {
  const params = new URLSearchParams({ path: filePath });
  if (workspacePath?.trim()) params.set('workspacePath', workspacePath.trim());
  return requestJson<WorkbenchFilePayload>(`/api/workbench/local-file?${params.toString()}`);
}

export function isWorkbenchFilePreviewable(payload: WorkbenchFilePayload): boolean {
  return !payload.isBinary || payload.isImage || Boolean(payload.isPdf);
}

export function saveWorkbenchFile(
  workspacePath: string,
  filePath: string,
  content: string,
): Promise<{ ok: true; path: string; size: number; mtimeMs: number }> {
  return requestJson<{ ok: true; path: string; size: number; mtimeMs: number }>(
    '/api/workbench/file',
    {
      method: 'PUT',
      body: JSON.stringify({ workspacePath, path: filePath, content }),
    },
  );
}

export function getWorkbenchGitDiff(
  workspacePath: string,
  scope: GitDiffScope = 'all',
): Promise<WorkbenchGitDiffResponse> {
  const params = new URLSearchParams({ workspacePath, scope });
  return requestJson<WorkbenchGitDiffResponse>(`/api/workbench/git-diff?${params.toString()}`);
}

export async function listWorkbenchTerminals(
  workspacePath?: string,
): Promise<WorkbenchTerminalSession[]> {
  const params = new URLSearchParams();
  if (workspacePath?.trim()) params.set('workspacePath', workspacePath.trim());
  const qs = params.toString();
  const res = await requestJson<{ sessions: WorkbenchTerminalSession[] }>(
    `/api/workbench/terminals${qs ? `?${qs}` : ''}`,
  );
  return res.sessions;
}

export async function createWorkbenchTerminal(input: {
  workspacePath?: string;
  cols?: number;
  rows?: number;
  title?: string;
}): Promise<WorkbenchTerminalSession> {
  const res = await requestJson<{ session: WorkbenchTerminalSession }>('/api/workbench/terminals', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.session;
}

export async function killWorkbenchTerminal(sessionId: string): Promise<void> {
  await requestJson<{ ok: boolean }>(`/api/workbench/terminals/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  });
}

export function buildTerminalWebSocketUrl(sessionId: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/api/workbench/terminals/${encodeURIComponent(sessionId)}/ws`;
}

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
