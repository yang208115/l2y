import path from 'node:path';
import type { Artifact, ArtifactType } from '@l2y/shared';

export const EXT_BY_TYPE: Record<ArtifactType, string> = {
  git_diff: 'diff',
  command_log: 'log',
  file_snapshot: 'txt',
  structured_json: 'json',
  markdown_report: 'md',
  uploaded_file: 'bin',
  generated_image: 'png',
};

export const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.csv': 'text/csv',
  '.ts': 'text/plain',
  '.tsx': 'text/plain',
  '.mts': 'text/plain',
  '.cts': 'text/plain',
  '.js': 'text/javascript',
  '.jsx': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.py': 'text/x-python',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.xml': 'application/xml',
  '.sh': 'text/x-shellscript',
  '.rs': 'text/plain',
  '.go': 'text/plain',
  '.sql': 'text/plain',
  '.toml': 'text/plain',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.fbx': 'application/octet-stream',
  '.obj': 'model/obj',
  '.mtl': 'text/plain',
  '.stl': 'model/stl',
  '.blend': 'application/octet-stream',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
};

export const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/json': 'json',
  'application/yaml': 'yaml',
  'text/csv': 'csv',
  'text/html': 'html',
  'application/xml': 'xml',
  'model/gltf-binary': 'glb',
  'model/gltf+json': 'gltf',
  'model/obj': 'obj',
  'model/stl': 'stl',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'font/ttf': 'ttf',
  'font/otf': 'otf',
  'font/woff2': 'woff2',
};

export function inferMimeType(filename: string, providedMime?: string): string {
  const clean = providedMime?.split(';')[0]?.trim().toLowerCase();
  if (clean && clean !== 'application/octet-stream') {
    return clean;
  }
  const ext = path.extname(path.basename(filename)).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

export function resolveBinaryExt(
  originalFilename: string | undefined,
  mimeType: string,
  fallbackType: ArtifactType,
): string {
  if (originalFilename) {
    const ext = path.extname(path.basename(originalFilename)).toLowerCase();
    if (/^\.[a-z0-9]{1,10}$/.test(ext)) {
      return ext.slice(1);
    }
  }
  const cleanMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return EXT_BY_MIME[cleanMime] ?? EXT_BY_TYPE[fallbackType];
}

export const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_DIFF_BYTES = 256 * 1024;
export const MAX_UNTRACKED_TOTAL_BYTES = 64 * 1024;
export const MAX_UNTRACKED_PREVIEW_BYTES = 8 * 1024;
export const MAX_NON_GIT_FILES = 2000;
export const HASH_BATCH_SIZE = 50;
export const ZERO_OID = '0000000000000000000000000000000000000000';

const SAFE_ENV_BASENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
]);

const SENSITIVE_EXACT_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'siwc-credentials.enc',
  'siwc-credentials.key',
]);

const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx']);

export const IGNORED_NON_GIT_DIRS = new Set(['.git', 'node_modules', '.l2y', '.next', 'dist']);

export function isSensitiveFilePath(relPath: string): boolean {
  const base = path.posix.basename(relPath.replaceAll('\\', '/')).toLowerCase();
  if (SAFE_ENV_BASENAMES.has(base)) return false;
  if (SENSITIVE_EXACT_BASENAMES.has(base)) return true;
  if (base.startsWith('.env.')) return true;
  const ext = path.posix.extname(base);
  return SENSITIVE_EXTENSIONS.has(ext);
}

export interface SpecialFileEntry {
  kind: 'sensitive' | 'oversized';
  size: number;
  digest: string;
}

export interface NonGitFileEntry {
  kind: 'file' | 'symlink' | 'sensitive' | 'oversized';
  size: number;
  digest: string;
  linkTarget?: string;
}

export interface GitWorkspaceBaseline {
  kind: 'git';
  workspacePath: string;
  repoTopLevel: string;
  gitDir: string;
  objectsDir: string;
  repoPrefix: string;
  headBefore: string;
  tempDir: string;
  tempObjectsDir: string;
  treeBefore: string;
  completeBefore: boolean;
  // Persist only identifiers, never the temporary object database or special-file digests.
  finalSnapshot?: { treeAfter: string; headAfter: string; treeComplete: boolean } | null;
  specialFiles: ReadonlyMap<string, SpecialFileEntry>;
  cleanup: () => void;
}

export interface NonGitWorkspaceBaseline {
  kind: 'non_git';
  workspacePath: string;
  files: ReadonlyMap<string, NonGitFileEntry>;
  degradedReason?: string;
  cleanup: () => void;
}

export interface DegradedWorkspaceBaseline {
  kind: 'degraded';
  workspacePath: string;
  reason: string;
  cleanup: () => void;
}

export type WorkspaceBaseline =
  | GitWorkspaceBaseline
  | NonGitWorkspaceBaseline
  | DegradedWorkspaceBaseline;

export interface SaveArtifactParams {
  roomId: string;
  taskId: string;
  producer: Artifact['producer'];
  type: ArtifactType;
  title: string;
  summary: string;
  content: string;
}

export interface SaveBinaryArtifactParams {
  roomId: string;
  taskId: string;
  producer: Artifact['producer'];
  type: ArtifactType;
  title: string;
  summary: string;
  mimeType: string;
  originalFilename?: string;
  data: Buffer;
}

export interface GitRepoInfo {
  workspacePath: string;
  repoTopLevel: string;
  gitDir: string;
  objectsDir: string;
  repoPrefix: string;
}

export interface GitTreeSnapshot {
  treeOid: string;
  complete: boolean;
  specialFiles: Map<string, SpecialFileEntry>;
  untrackedSet: Set<string>;
}

export interface DiffTreeEntry {
  status: string;
  path: string;
  oldPath?: string;
}
