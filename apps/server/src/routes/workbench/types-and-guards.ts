import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Context } from 'hono';
import type { TerminalManager } from '../../core/terminal.js';
import { isAllowedLocalOrTrustedRequest } from '../../core/trusted-origins.js';

export const MAX_FILE_READ_BYTES = 2 * 1024 * 1024;
export const MAX_UNTRACKED_DIFF_BYTES = 256 * 1024;
export const MAX_PATCH_CHARS_PER_FILE = 120 * 1024;
export const SEARCH_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.l2y',
  'dist',
  '.next',
  '.venv',
  '.turbo',
  'coverage',
]);

export const IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
]);

export interface WorkbenchTreeEntry {
  name: string;
  path: string;
  absPath: string;
  kind: 'directory' | 'file';
  size?: number;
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

export interface WorkbenchRoutesOptions {
  available: boolean;
  terminals: TerminalManager;
}

export function isAllowedLocalRequest(c: Context): boolean {
  return isAllowedLocalOrTrustedRequest(
    c.req.header('origin'),
    c.req.header('sec-fetch-site'),
  );
}

export function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, 8192);
  return sample.includes(0);
}

export function validateWorkspaceDir(rawWorkspace?: string): string {
  const trimmed = rawWorkspace?.trim() || '';
  if (!trimmed) {
    throw new Error('请先为当前会话绑定本地工作区目录');
  }
  const resolved = path.resolve(trimmed);
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) {
    throw new Error(`工作区目录不存在：${resolved}`);
  }
  return resolved;
}

export function resolveStrictLocalPath(rawPath?: string): string | null {
  if (!rawPath || /[\0\r\n]/.test(rawPath)) return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const home = os.homedir();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(path.join(home, trimmed.slice(2)));
  }
  if (!path.isAbsolute(trimmed)) return null;
  return path.resolve(trimmed);
}
