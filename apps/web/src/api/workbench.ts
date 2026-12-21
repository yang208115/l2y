import { requestJson } from './request.js';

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
