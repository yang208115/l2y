import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Artifact, ArtifactType } from '@l2y/shared';
import type { AppConfig } from '../config.js';
import type { ArtifactRepo } from '../db/repos.js';
import type { RoomEventBus } from './events.js';

const execFileAsync = promisify(execFile);

const EXT_BY_TYPE: Record<ArtifactType, string> = {
  git_diff: 'diff',
  command_log: 'log',
  file_snapshot: 'txt',
  structured_json: 'json',
  markdown_report: 'md',
  uploaded_file: 'bin',
  generated_image: 'png',
};

const MIME_BY_EXT: Record<string, string> = {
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

const EXT_BY_MIME: Record<string, string> = {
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

function resolveBinaryExt(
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

const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_BYTES = 256 * 1024;
const MAX_UNTRACKED_TOTAL_BYTES = 64 * 1024;
const MAX_UNTRACKED_PREVIEW_BYTES = 8 * 1024;
const MAX_NON_GIT_FILES = 2000;
const HASH_BATCH_SIZE = 50;
const ZERO_OID = '0000000000000000000000000000000000000000';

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

const IGNORED_NON_GIT_DIRS = new Set(['.git', 'node_modules', '.l2y', '.next', 'dist']);

export function isSensitiveFilePath(relPath: string): boolean {
  const base = path.posix.basename(relPath.replaceAll('\\', '/')).toLowerCase();
  if (SAFE_ENV_BASENAMES.has(base)) return false;
  if (SENSITIVE_EXACT_BASENAMES.has(base)) return true;
  if (base.startsWith('.env.')) return true;
  const ext = path.posix.extname(base);
  return SENSITIVE_EXTENSIONS.has(ext);
}

interface SpecialFileEntry {
  kind: 'sensitive' | 'oversized';
  size: number;
  digest: string;
}

interface NonGitFileEntry {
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

interface GitRepoInfo {
  workspacePath: string;
  repoTopLevel: string;
  gitDir: string;
  objectsDir: string;
  repoPrefix: string;
}

interface GitTreeSnapshot {
  treeOid: string;
  complete: boolean;
  specialFiles: Map<string, SpecialFileEntry>;
  untrackedSet: Set<string>;
}

interface DiffTreeEntry {
  status: string;
  path: string;
  oldPath?: string;
}

export class ArtifactStore {
  constructor(
    private readonly config: AppConfig,
    private readonly repo: ArtifactRepo,
    private readonly bus: RoomEventBus,
  ) {}

  save(params: SaveArtifactParams): Artifact {
    const id = crypto.randomUUID();
    const roomDir = path.join(this.config.artifactsDir, params.roomId);
    fs.mkdirSync(roomDir, { recursive: true });

    const ext = EXT_BY_TYPE[params.type];
    const filePath = path.join(roomDir, `${id}.${ext}`);
    fs.writeFileSync(filePath, params.content, 'utf8');
    const byteSize = Buffer.byteLength(params.content, 'utf8');

    const artifact: Artifact = {
      id,
      roomId: params.roomId,
      taskId: params.taskId,
      producer: params.producer,
      type: params.type,
      title: params.title,
      summary: params.summary,
      filePath,
      byteSize,
      createdAt: Date.now(),
    };

    this.repo.create(artifact);
    this.bus.emit(params.roomId, {
      type: 'artifact_created',
      artifact,
    });
    return artifact;
  }

  saveBuffer(params: SaveBinaryArtifactParams): Artifact {
    const id = crypto.randomUUID();
    const roomDir = path.join(this.config.artifactsDir, params.roomId);
    fs.mkdirSync(roomDir, { recursive: true });

    const ext = resolveBinaryExt(params.originalFilename, params.mimeType, params.type);
    const filePath = path.join(roomDir, `${id}.${ext}`);
    fs.writeFileSync(filePath, params.data);

    const artifact: Artifact = {
      id,
      roomId: params.roomId,
      taskId: params.taskId,
      producer: params.producer,
      type: params.type,
      mimeType: params.mimeType,
      title: params.title,
      summary: params.summary,
      filePath,
      byteSize: params.data.length,
      createdAt: Date.now(),
    };

    this.repo.create(artifact);
    this.bus.emit(params.roomId, {
      type: 'artifact_created',
      artifact,
    });
    return artifact;
  }

  /** Copy attachments once per source ID while the destination room is being initialized. */
  copyForNewRoom(sourceRoomId: string, roomId: string, ids: string[]): Map<string, string> {
    const copies = new Map<string, string>();
    const roomDir = path.join(this.config.artifactsDir, roomId);
    for (const sourceId of new Set(ids)) {
      const source = this.repo.getById(sourceId);
      if (!source || source.roomId !== sourceRoomId) {
        throw new Error('原会话中的附件不可用，无法转为独立会话。');
      }
      const id = crypto.randomUUID();
      const filePath = path.join(roomDir, id + path.extname(source.filePath));
      if (!copies.size) fs.mkdirSync(roomDir, { recursive: true });
      fs.copyFileSync(source.filePath, filePath, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      this.repo.create({
        ...source,
        id,
        roomId,
        taskId: source.taskId === 'user-upload' ? 'user-upload' : 'btw-import',
        filePath,
      });
      copies.set(sourceId, id);
    }
    return copies;
  }

  discardNewRoomFiles(roomId: string): void {
    fs.rmSync(path.join(this.config.artifactsDir, roomId), { recursive: true, force: true });
  }

  readBuffer(artifact: Artifact, maxBytes?: number): Buffer | undefined {
    if (!fs.existsSync(artifact.filePath)) {
      return undefined;
    }
    if (maxBytes === undefined) {
      return fs.readFileSync(artifact.filePath);
    }
    const fd = fs.openSync(artifact.filePath, 'r');
    try {
      const buffer = Buffer.alloc(maxBytes);
      const bytes = fs.readSync(fd, buffer);
      return buffer.subarray(0, bytes);
    } finally {
      fs.closeSync(fd);
    }
  }

  isTextArtifact(artifact: Artifact): boolean {
    if (artifact.type === 'generated_image') {
      return false;
    }
    if (artifact.type !== 'uploaded_file') {
      return true;
    }
    const mime = artifact.mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
    if (
      mime.startsWith('image/')
      || mime.startsWith('audio/')
      || mime.startsWith('video/')
      || mime.startsWith('font/')
      || mime === 'model/gltf-binary'
      || mime === 'model/stl'
      || mime === 'application/pdf'
      || mime === 'application/zip'
      || mime === 'application/gzip'
      || mime === 'application/x-gzip'
      || mime.startsWith('application/vnd.')
      || mime === 'application/msword'
    ) {
      return false;
    }
    if (
      mime.startsWith('text/')
      || mime === 'application/json'
      || mime === 'application/xml'
      || mime === 'application/javascript'
      || mime === 'application/typescript'
      || mime === 'application/yaml'
      || mime === 'application/x-yaml'
    ) {
      return true;
    }
    const sample = this.readBuffer(artifact, 8192);
    return Boolean(sample && !sample.includes(0));
  }

  readContent(artifact: Artifact, maxBytes?: number): string {
    if (!fs.existsSync(artifact.filePath)) {
      return '';
    }
    if (maxBytes === undefined) return fs.readFileSync(artifact.filePath, 'utf8');
    const fd = fs.openSync(artifact.filePath, 'r');
    try {
      const buffer = Buffer.alloc(maxBytes);
      const bytes = fs.readSync(fd, buffer);
      // Leave out an incomplete UTF-8 character at the excerpt boundary.
      return new TextDecoder().decode(buffer.subarray(0, bytes), { stream: true });
    } finally {
      fs.closeSync(fd);
    }
  }

  async snapshotWorkspace(cwd: string): Promise<WorkspaceBaseline | null> {
    if (!cwd?.trim()) return null;
    let canonicalCwd: string;
    try {
      canonicalCwd = fs.realpathSync(path.resolve(cwd));
    } catch (error) {
      return {
        kind: 'degraded',
        workspacePath: path.resolve(cwd),
        reason: `Workspace unavailable: ${error instanceof Error ? error.message : String(error)}`,
        cleanup: () => {},
      };
    }

    const repoInfo = await probeGitRepo(canonicalCwd);
    if (!repoInfo) {
      return snapshotNonGitWorkspace(canonicalCwd);
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-git-snap-'));
    const tempObjectsDir = path.join(tempDir, 'objects');
    fs.mkdirSync(tempObjectsDir, { recursive: true });
    const cleanup = () => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    };

    try {
      const headBefore = await git(repoInfo.workspacePath, ['rev-parse', '--verify', '--quiet', 'HEAD'])
        .then((out) => out.trim())
        .catch(() => '');
      const snapshot = await buildGitTreeSnapshot(repoInfo, tempDir, tempObjectsDir, 'idx-before');
      return {
        kind: 'git',
        workspacePath: repoInfo.workspacePath,
        repoTopLevel: repoInfo.repoTopLevel,
        gitDir: repoInfo.gitDir,
        objectsDir: repoInfo.objectsDir,
        repoPrefix: repoInfo.repoPrefix,
        headBefore,
        tempDir,
        tempObjectsDir,
        treeBefore: snapshot.treeOid,
        completeBefore: snapshot.complete,
        specialFiles: snapshot.specialFiles,
        cleanup,
      };
    } catch (error) {
      cleanup();
      return {
        kind: 'degraded',
        workspacePath: canonicalCwd,
        reason: `Git baseline snapshot failed: ${error instanceof Error ? error.message : String(error)}`,
        cleanup: () => {},
      };
    }
  }

  private async captureFinalTree(baseline: GitWorkspaceBaseline): Promise<GitTreeSnapshot> {
    baseline.finalSnapshot = null;
    const after = await buildGitTreeSnapshot(baseline, baseline.tempDir, baseline.tempObjectsDir, 'idx-after');
    const headAfter = await git(baseline.workspacePath, ['rev-parse', '--verify', '--quiet', 'HEAD'])
      .then((out) => out.trim())
      .catch(() => '');
    baseline.finalSnapshot = {
      headAfter,
      treeAfter: after.treeOid,
      treeComplete: baseline.completeBefore && after.complete,
    };
    return after;
  }

  // Most adapters already took the snapshot for a diff. Read-only turns may skip that path.
  async finishGitSnapshot(baseline: GitWorkspaceBaseline) {
    if (baseline.finalSnapshot === undefined) {
      try {
        await this.captureFinalTree(baseline);
      } catch {
        return null;
      }
    }
    return baseline.finalSnapshot;
  }

  async captureGitDiff(
    roomId: string,
    taskId: string,
    producer: Artifact['producer'],
    workspacePath: string,
    baseline?: WorkspaceBaseline | null,
  ): Promise<Artifact | undefined> {
    try {
      if (!baseline) return undefined;
      if (baseline.kind === 'degraded') return undefined;

      if (baseline.kind === 'non_git') {
        return await this.captureNonGitSnapshot(roomId, taskId, producer, baseline);
      }

      const after = await this.captureFinalTree(baseline);
      const headAfter = baseline.finalSnapshot!.headAfter;
      const env = buildGitSnapshotEnv(baseline, path.join(baseline.tempDir, 'idx-after'), baseline.tempObjectsDir);
      const rawNameStatus = await git(
        baseline.workspacePath,
        ['--literal-pathspecs', 'diff-tree', '-r', '-M', '--relative', '--name-status', '-z', baseline.treeBefore, after.treeOid, '--', '.'],
        env,
      );
      const allDiffEntries = parseDiffTreeNameStatus(rawNameStatus);

      const specialKeys = new Set<string>([
        ...baseline.specialFiles.keys(),
        ...after.specialFiles.keys(),
      ]);
      const normalEntries = allDiffEntries.filter(
        (entry) => !specialKeys.has(entry.path) && !(entry.oldPath && specialKeys.has(entry.oldPath)),
      );
      const changedSpecials = collectChangedSpecials(baseline.specialFiles, after.specialFiles);

      if (normalEntries.length === 0 && changedSpecials.length === 0) {
        return undefined;
      }

      const untrackedNew = normalEntries.filter(
        (entry) => entry.status === 'A' && after.untrackedSet.has(entry.path),
      );
      const diffEntries = normalEntries.filter(
        (entry) => !(entry.status === 'A' && after.untrackedSet.has(entry.path)),
      );

      const statusLines: string[] = [];
      for (const entry of normalEntries) {
        if (entry.status === 'A' && after.untrackedSet.has(entry.path)) {
          statusLines.push(`?? ${entry.path}`);
        } else if (entry.oldPath) {
          statusLines.push(`${entry.status}  ${entry.oldPath} -> ${entry.path}`);
        } else {
          statusLines.push(`${entry.status}  ${entry.path}`);
        }
      }
      for (const spec of changedSpecials) {
        statusLines.push(`${spec.status}  ${spec.path} (${spec.reason})`);
      }

      const body: string[] = [
        '# Task-window workspace delta (observed between task start and task end; does not prove agent authorship)',
      ];
      if (baseline.headBefore !== headAfter) {
        body.push(
          `# Note: HEAD changed during task (${baseline.headBefore || '(unborn)'} -> ${headAfter || '(unborn)'})`,
        );
      }
      body.push('# Workspace changes', ...statusLines);

      if (diffEntries.length > 0) {
        const diffPaths = Array.from(
          new Set(diffEntries.flatMap((entry) => (entry.oldPath ? [entry.oldPath, entry.path] : [entry.path]))),
        );
        body.push('', '# Unified diff (task start -> task end)');
        const rawPatch = await git(
          baseline.workspacePath,
          [
            '--literal-pathspecs',
            'diff-tree',
            '-r',
            '-M',
            '--relative',
            '--no-ext-diff',
            '-p',
            baseline.treeBefore,
            after.treeOid,
            '--',
            ...diffPaths,
          ],
          env,
          MAX_DIFF_BYTES + 16 * 1024,
        ).catch(() => '(diff unavailable or too large)');
        body.push(truncateUtf8(rawPatch.trimEnd(), MAX_DIFF_BYTES));
      }

      let remaining = MAX_UNTRACKED_TOTAL_BYTES;
      for (const entry of untrackedNew) {
        if (remaining <= 0) break;
        const preview = await textPreview(
          path.join(baseline.workspacePath, entry.path),
          Math.min(MAX_UNTRACKED_PREVIEW_BYTES, remaining),
        );
        if (preview) {
          body.push('', `# Untracked: ${entry.path}`, preview);
          remaining -= Buffer.byteLength(preview, 'utf8');
        }
      }

      if (changedSpecials.length > 0) {
        body.push('', '# Redacted or oversized paths (content omitted)');
        for (const spec of changedSpecials) {
          body.push(`- ${spec.status} ${spec.path} [${spec.reason}]`);
        }
      }

      const totalCount = normalEntries.length + changedSpecials.length;
      return this.save({
        roomId,
        taskId,
        producer,
        type: 'git_diff',
        title: `git diff (${totalCount} changed paths)`,
        summary: statusLines.slice(0, 8).join('; '),
        content: body.join('\n'),
      });
    } catch {
      // Safe degradation: do not fabricate inaccurate attribution on unexpected Git failure.
      return undefined;
    } finally {
      baseline?.cleanup();
      void workspacePath;
    }
  }

  private async captureNonGitSnapshot(
    roomId: string,
    taskId: string,
    producer: Artifact['producer'],
    baseline: NonGitWorkspaceBaseline,
  ): Promise<Artifact | undefined> {
    if (baseline.degradedReason) return undefined;
    const after = snapshotNonGitWorkspace(baseline.workspacePath);
    if (after.degradedReason) return undefined;

    const allPaths = Array.from(new Set([...baseline.files.keys(), ...after.files.keys()])).sort();
    const changes: Array<{ status: string; path: string; entry?: NonGitFileEntry }> = [];

    for (const relPath of allPaths) {
      const prev = baseline.files.get(relPath);
      const curr = after.files.get(relPath);
      if (!prev && curr) {
        changes.push({ status: 'A', path: relPath, entry: curr });
      } else if (prev && !curr) {
        changes.push({ status: 'D', path: relPath });
      } else if (prev && curr && (prev.kind !== curr.kind || prev.size !== curr.size || prev.digest !== curr.digest)) {
        changes.push({ status: 'M', path: relPath, entry: curr });
      }
    }

    if (changes.length === 0) return undefined;

    const statusLines = changes.map((c) => {
      if (c.entry?.kind === 'sensitive') return `${c.status}  ${c.path} (redacted sensitive file)`;
      if (c.entry?.kind === 'oversized') return `${c.status}  ${c.path} (oversized file)`;
      if (c.entry?.kind === 'symlink') return `${c.status}  ${c.path} -> ${c.entry.linkTarget ?? ''}`;
      return `${c.status}  ${c.path}`;
    });

    const body: string[] = [
      '# Non-Git workspace degraded snapshot (task-window file changes observed; no git diff available and does not prove agent authorship)',
      '# Changed paths',
      ...statusLines,
    ];

    let remaining = MAX_UNTRACKED_TOTAL_BYTES;
    for (const c of changes) {
      if (remaining <= 0) break;
      if (c.status === 'D' || c.entry?.kind !== 'file') continue;
      const preview = await textPreview(
        path.join(baseline.workspacePath, c.path),
        Math.min(MAX_UNTRACKED_PREVIEW_BYTES, remaining),
      );
      if (preview) {
        body.push('', `# File preview (${c.status}): ${c.path}`, preview);
        remaining -= Buffer.byteLength(preview, 'utf8');
      }
    }

    return this.save({
      roomId,
      taskId,
      producer,
      type: 'file_snapshot',
      title: `workspace snapshot (${changes.length} changed paths)`,
      summary: statusLines.slice(0, 8).join('; '),
      content: body.join('\n'),
    });
  }
}

async function probeGitRepo(canonicalCwd: string): Promise<GitRepoInfo | null> {
  try {
    const [topOut, gitDirOut, commonDirOut, prefixOut] = await Promise.all([
      git(canonicalCwd, ['rev-parse', '--show-toplevel']),
      git(canonicalCwd, ['rev-parse', '--git-dir']),
      git(canonicalCwd, ['rev-parse', '--git-common-dir']),
      git(canonicalCwd, ['rev-parse', '--show-prefix']),
    ]);
    const repoTopLevel = fs.realpathSync(topOut.replace(/\r?\n$/, ''));
    const gitDir = fs.realpathSync(path.resolve(canonicalCwd, gitDirOut.replace(/\r?\n$/, '')));
    const commonDir = fs.realpathSync(path.resolve(canonicalCwd, commonDirOut.replace(/\r?\n$/, '')));
    const objectsDir = path.join(commonDir, 'objects');
    const repoPrefix = prefixOut.replace(/\r?\n$/, '');
    return { workspacePath: canonicalCwd, repoTopLevel, gitDir, objectsDir, repoPrefix };
  } catch {
    return null;
  }
}

function buildGitSnapshotEnv(
  repoInfo: GitRepoInfo,
  tempIndexPath: string,
  tempObjectsDir: string,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_DIR: repoInfo.gitDir,
    GIT_WORK_TREE: repoInfo.repoTopLevel,
    GIT_INDEX_FILE: tempIndexPath,
    GIT_OBJECT_DIRECTORY: tempObjectsDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: repoInfo.objectsDir,
  };
}

function toWorkspaceRelative(repoRel: string, repoPrefix: string): string | undefined {
  if (!repoPrefix) return repoRel;
  if (!repoRel.startsWith(repoPrefix)) return undefined;
  return repoRel.slice(repoPrefix.length);
}

async function buildGitTreeSnapshot(
  repoInfo: GitRepoInfo,
  tempDir: string,
  tempObjectsDir: string,
  indexFileName: string,
): Promise<GitTreeSnapshot> {
  const tempIndexPath = path.join(tempDir, indexFileName);
  const realIndexPath = path.join(repoInfo.gitDir, 'index');
  if (fs.existsSync(realIndexPath)) {
    fs.copyFileSync(realIndexPath, tempIndexPath);
  } else {
    fs.rmSync(tempIndexPath, { force: true });
  }

  // Read-only status against the real worktree/index without modifying or locking the real index.
  const [statusOut, cachedOut] = await Promise.all([
    git(repoInfo.workspacePath, [
      '--no-optional-locks',
      'status',
      '--porcelain=v2',
      '-z',
      '--no-renames',
      '--untracked-files=all',
      '--',
      '.',
    ]),
    git(repoInfo.workspacePath, ['--no-optional-locks', 'ls-files', '-z', '-v', '--stage', '--full-name', '--', '.']),
  ]);

  const dirtyWorktreeRepoPaths = new Set<string>();
  const unmergedRepoPaths = new Set<string>();
  const untrackedRepoPaths = new Set<string>();
  const untrackedSet = new Set<string>();

  const tokens = statusOut.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith('? ')) {
      const repoRel = token.slice(2);
      const wsRel = toWorkspaceRelative(repoRel, repoInfo.repoPrefix);
      if (wsRel) {
        untrackedRepoPaths.add(repoRel);
        untrackedSet.add(wsRel);
      }
      continue;
    }
    if (token.startsWith('1 ')) {
      const fields = token.split(' ');
      const xy = fields[1] ?? '..';
      const repoRel = fields.slice(8).join(' ');
      if (xy[1] !== '.' && toWorkspaceRelative(repoRel, repoInfo.repoPrefix)) {
        dirtyWorktreeRepoPaths.add(repoRel);
      }
      continue;
    }
    if (token.startsWith('2 ')) {
      const fields = token.split(' ');
      const xy = fields[1] ?? '..';
      const repoRel = fields.slice(9).join(' ');
      if (xy[1] !== '.' && toWorkspaceRelative(repoRel, repoInfo.repoPrefix)) {
        dirtyWorktreeRepoPaths.add(repoRel);
      }
      // Consume the extra original-path NUL token even with --no-renames if emitted.
      i++;
      continue;
    }
    if (token.startsWith('u ')) {
      const fields = token.split(' ');
      const repoRel = fields.slice(10).join(' ');
      if (toWorkspaceRelative(repoRel, repoInfo.repoPrefix)) {
        unmergedRepoPaths.add(repoRel);
        dirtyWorktreeRepoPaths.add(repoRel);
      }
    }
  }

  // A scoped diff can still be useful when the tree is not a full review target.
  let complete = repoInfo.repoTopLevel === repoInfo.workspacePath && !repoInfo.repoPrefix
    && !unmergedRepoPaths.size && !cachedOut.includes('\uFFFD') && !statusOut.includes('\uFFFD');
  const sensitiveTrackedRepoPaths = new Set<string>();
  for (const entry of cachedOut.split('\0')) {
    if (!entry) continue;
    // -v marks assume-unchanged with lowercase and skip-worktree with S.
    // Gitlinks identify a commit, not the current contents of a nested workspace.
    if (!/^H (100644|100755|120000) [0-9a-f]+ 0\t/.test(entry)) complete = false;
    const repoRel = entry.slice(entry.indexOf('\t') + 1);
    const wsRel = toWorkspaceRelative(repoRel, repoInfo.repoPrefix);
    if (wsRel && isSensitiveFilePath(wsRel)) {
      sensitiveTrackedRepoPaths.add(repoRel);
    }
  }

  const pathsToInspect = new Set<string>([
    ...dirtyWorktreeRepoPaths,
    ...untrackedRepoPaths,
    ...sensitiveTrackedRepoPaths,
  ]);

  const env = buildGitSnapshotEnv(repoInfo, tempIndexPath, tempObjectsDir);
  const specialFiles = new Map<string, SpecialFileEntry>();
  const removals = new Set<string>(unmergedRepoPaths);
  const regularToHash: Array<{ repoRel: string; absPath: string; mode: '100644' | '100755' }> = [];
  const symlinksToAdd: Array<{ repoRel: string; target: string }> = [];

  for (const repoRel of pathsToInspect) {
    const wsRel = toWorkspaceRelative(repoRel, repoInfo.repoPrefix);
    if (!wsRel) continue;
    const absPath = path.join(repoInfo.repoTopLevel, repoRel);
    const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });

    if (isSensitiveFilePath(wsRel)) {
      removals.add(repoRel);
      if (stat) {
        specialFiles.set(wsRel, {
          kind: 'sensitive',
          size: stat.size,
          digest: stat.isSymbolicLink()
            ? hashString(`symlink:${fs.readlinkSync(absPath)}`)
            : stat.isFile()
              ? hashFileBounded(absPath, stat.size)
              : 'non-file',
        });
      }
      continue;
    }

    if (!stat) {
      removals.add(repoRel);
      continue;
    }

    if (stat.isSymbolicLink()) {
      symlinksToAdd.push({ repoRel, target: fs.readlinkSync(absPath) });
      continue;
    }

    if (stat.isFile()) {
      if (stat.size > MAX_SNAPSHOT_FILE_BYTES) {
        removals.add(repoRel);
        specialFiles.set(wsRel, {
          kind: 'oversized',
          size: stat.size,
          digest: hashFileBounded(absPath, stat.size),
        });
        continue;
      }
      const mode = (stat.mode & 0o111) !== 0 ? '100755' : '100644';
      regularToHash.push({ repoRel, absPath, mode });
      continue;
    }

    // Directories / sockets / FIFOs cannot be staged directly; drop any conflict stage.
    complete = false;
    removals.add(repoRel);
  }

  const indexUpdates: string[] = [];
  for (const repoRel of removals) {
    indexUpdates.push(`0 ${ZERO_OID}\t${repoRel}\0`);
  }

  for (let i = 0; i < regularToHash.length; i += HASH_BATCH_SIZE) {
    const batch = regularToHash.slice(i, i + HASH_BATCH_SIZE);
    const oidsOut = await git(
      repoInfo.repoTopLevel,
      ['hash-object', '-w', '--no-filters', '--', ...batch.map((b) => b.absPath)],
      env,
    );
    const oids = oidsOut.trim().split(/\r?\n/);
    if (oids.length !== batch.length) {
      throw new Error('git hash-object returned unexpected OID count');
    }
    for (let j = 0; j < batch.length; j++) {
      indexUpdates.push(`${batch[j].mode} ${oids[j].trim()}\t${batch[j].repoRel}\0`);
    }
  }

  for (const link of symlinksToAdd) {
    const oid = (await gitWithStdin(repoInfo.repoTopLevel, ['hash-object', '-w', '--stdin'], link.target, env)).trim();
    indexUpdates.push(`120000 ${oid}\t${link.repoRel}\0`);
  }

  if (indexUpdates.length > 0) {
    await gitWithStdin(repoInfo.repoTopLevel, ['update-index', '-z', '--index-info'], indexUpdates.join(''), env);
  }

  const treeOid = (await git(repoInfo.repoTopLevel, ['write-tree'], env)).trim();
  return { treeOid, complete: complete && !specialFiles.size, specialFiles, untrackedSet };
}

function snapshotNonGitWorkspace(workspacePath: string): NonGitWorkspaceBaseline {
  const files = new Map<string, NonGitFileEntry>();
  let degradedReason: string | undefined;

  const walk = (dir: string): void => {
    if (degradedReason) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      degradedReason = `Directory read failed: ${error instanceof Error ? error.message : String(error)}`;
      return;
    }

    for (const entry of entries) {
      if (degradedReason) return;
      if (IGNORED_NON_GIT_DIRS.has(entry.name)) continue;
      const absPath = path.join(dir, entry.name);
      const relPath = path.relative(workspacePath, absPath).replaceAll(path.sep, '/');
      const stat = fs.lstatSync(absPath, { throwIfNoEntry: false });
      if (!stat) continue;

      if (stat.isSymbolicLink()) {
        if (files.size >= MAX_NON_GIT_FILES) {
          degradedReason = `Workspace exceeds ${MAX_NON_GIT_FILES} files`;
          return;
        }
        const linkTarget = fs.readlinkSync(absPath);
        files.set(relPath, {
          kind: isSensitiveFilePath(relPath) ? 'sensitive' : 'symlink',
          size: stat.size,
          digest: hashString(`symlink:${linkTarget}`),
          linkTarget: isSensitiveFilePath(relPath) ? undefined : linkTarget,
        });
        continue;
      }

      if (stat.isDirectory()) {
        walk(absPath);
        continue;
      }

      if (!stat.isFile()) continue;
      if (files.size >= MAX_NON_GIT_FILES) {
        degradedReason = `Workspace exceeds ${MAX_NON_GIT_FILES} files`;
        return;
      }

      if (isSensitiveFilePath(relPath)) {
        files.set(relPath, {
          kind: 'sensitive',
          size: stat.size,
          digest: hashFileBounded(absPath, stat.size),
        });
      } else if (stat.size > MAX_SNAPSHOT_FILE_BYTES) {
        files.set(relPath, {
          kind: 'oversized',
          size: stat.size,
          digest: hashFileBounded(absPath, stat.size),
        });
      } else {
        files.set(relPath, {
          kind: 'file',
          size: stat.size,
          digest: hashFileBounded(absPath, stat.size),
        });
      }
    }
  };

  walk(workspacePath);
  return {
    kind: 'non_git',
    workspacePath,
    files,
    degradedReason,
    cleanup: () => {},
  };
}

function parseDiffTreeNameStatus(raw: string): DiffTreeEntry[] {
  const tokens = raw.split('\0').filter(Boolean);
  const entries: DiffTreeEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (oldPath !== undefined && newPath !== undefined) {
        entries.push({ status, oldPath, path: newPath });
      }
      i += 2;
    } else {
      const filePath = tokens[i + 1];
      if (filePath !== undefined) {
        entries.push({ status, path: filePath });
      }
      i += 1;
    }
  }
  return entries;
}

function collectChangedSpecials(
  before: ReadonlyMap<string, SpecialFileEntry>,
  after: ReadonlyMap<string, SpecialFileEntry>,
): Array<{ status: string; path: string; reason: string }> {
  const keys = Array.from(new Set([...before.keys(), ...after.keys()])).sort();
  const changed: Array<{ status: string; path: string; reason: string }> = [];
  for (const key of keys) {
    const prev = before.get(key);
    const curr = after.get(key);
    if (!prev && curr) {
      changed.push({
        status: 'A',
        path: key,
        reason: curr.kind === 'sensitive' ? 'sensitive file redacted' : `oversized file ${curr.size}B`,
      });
    } else if (prev && !curr) {
      changed.push({
        status: 'D',
        path: key,
        reason: prev.kind === 'sensitive' ? 'sensitive file redacted' : `oversized file ${prev.size}B`,
      });
    } else if (prev && curr && (prev.kind !== curr.kind || prev.size !== curr.size || prev.digest !== curr.digest)) {
      changed.push({
        status: 'M',
        path: key,
        reason: curr.kind === 'sensitive' ? 'sensitive file redacted' : `oversized file ${curr.size}B`,
      });
    }
  }
  return changed;
}

function hashString(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function hashFileBounded(absPath: string, size: number): string {
  const hash = crypto.createHash('sha256');
  hash.update(String(size));
  hash.update(':');
  const fd = fs.openSync(absPath, 'r');
  try {
    if (size <= 128 * 1024) {
      const buf = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const read = fs.readSync(fd, buf, offset, size - offset, offset);
        if (read <= 0) break;
        offset += read;
      }
      hash.update(buf.subarray(0, offset));
    } else {
      const chunkSize = 64 * 1024;
      const head = Buffer.allocUnsafe(chunkSize);
      const tail = Buffer.allocUnsafe(chunkSize);
      const headRead = fs.readSync(fd, head, 0, chunkSize, 0);
      const tailRead = fs.readSync(fd, tail, 0, chunkSize, Math.max(0, size - chunkSize));
      hash.update(head.subarray(0, headRead));
      hash.update(tail.subarray(0, tailRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const sliced = new TextDecoder().decode(buf.subarray(0, maxBytes), { stream: true });
  return `${sliced}\n\n[diff truncated at ${maxBytes} bytes]`;
}

async function git(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  maxBuffer = 2 * 1024 * 1024,
): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, env, timeout: 10_000, maxBuffer });
  return stdout;
}

function gitWithStdin(
  cwd: string,
  args: string[],
  stdinData: string,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      { cwd, env, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
    child.stdin?.end(stdinData);
  });
}

async function textPreview(file: string, limit: number): Promise<string | undefined> {
  try {
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return;
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(limit));
      const bytes = buffer.subarray(0, bytesRead);
      if (bytes.includes(0)) return;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: stat.size > bytesRead });
      return stat.size > bytesRead ? text + '\n[truncated]' : text;
    } finally {
      await handle.close();
    }
  } catch {
    // Keep unreadable, non-text and symlink entries in the listing only.
    return;
  }
}
