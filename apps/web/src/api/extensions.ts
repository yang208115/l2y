import type {
  ApplyProfileMemoryPatchInput,
  ApplyProfileMemoryPatchResult,
  CompileSyncPromptInput,
  CompileSyncPromptResult,
  CreateCustomAgentInput,
  CreateMcpServerInput,
  CreateMemoryInput,
  CreateSkillInput,
  CustomAgent,
  ImportMcpJsonInput,
  ImportProfileMemoryInput,
  ImportSkillInput,
  InstalledPlugin,
  InstallPluginInput,
  McpServer,
  McpServerTestResult,
  Memory,
  MemoryScope,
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
  ScannedSkillPreview,
  Skill,
  SkillScope,
  TogglePluginActivationInput,
  UpdateCustomAgentInput,
  UpdateMcpServerInput,
  UpdateMemoryInput,
  UpdatePluginIngressInput,
  UpdatePluginRuntimeInput,
  UpdateProfileMemoryConfigInput,
  UpdateSkillInput,
} from '@l2y/shared';
import { requestJson } from './request.js';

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
