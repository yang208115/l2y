import type {
  AgentHealth,
  AgyCapabilities,
  AgyUsageSnapshot,
  ApprovalRequest,
  CodexCapabilities,
  ProviderConnectionTestResult,
  ProviderKind,
  ProviderModelOption,
  ToolMetadata,
  UpdateAgyConfigInput,
  UpdateCodexConfigInput,
} from '@l2y/shared';
import { requestJson } from './request.js';
import { writeCachedAgyUsage } from './siwc-cache.js';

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

export function getAgyModels(options: { refresh?: boolean; cwd?: string } = {}): Promise<AgyCapabilities> {
  const params = new URLSearchParams();
  if (options.refresh) params.set('refresh', '1');
  if (options.cwd) params.set('cwd', options.cwd);
  const query = params.toString();
  return requestJson<AgyCapabilities>(`/api/agents/agy/models${query ? `?${query}` : ''}`);
}

let agyUsageInFlight: Promise<AgyUsageSnapshot> | null = null;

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
