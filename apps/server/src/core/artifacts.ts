import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Artifact } from '@l2y/shared';
import type { AppConfig } from '../config.js';
import type { ArtifactRepo } from '../db/repos.js';
import type { RoomEventBus } from './events.js';
import {
  buildGitSnapshotEnv,
  buildGitTreeSnapshot,
  collectChangedSpecials,
  git,
  parseDiffTreeNameStatus,
  probeGitRepo,
} from './artifacts/git-snapshot.js';
import {
  EXT_BY_TYPE,
  MAX_DIFF_BYTES,
  MAX_UNTRACKED_PREVIEW_BYTES,
  MAX_UNTRACKED_TOTAL_BYTES,
  resolveBinaryExt,
  type GitTreeSnapshot,
  type GitWorkspaceBaseline,
  type NonGitFileEntry,
  type NonGitWorkspaceBaseline,
  type SaveArtifactParams,
  type SaveBinaryArtifactParams,
  type WorkspaceBaseline,
} from './artifacts/mime-and-types.js';
import {
  snapshotNonGitWorkspace,
  textPreview,
  truncateUtf8,
} from './artifacts/non-git-snapshot.js';

export {
  inferMimeType,
  isSensitiveFilePath,
  type DegradedWorkspaceBaseline,
  type GitWorkspaceBaseline,
  type NonGitWorkspaceBaseline,
  type SaveArtifactParams,
  type SaveBinaryArtifactParams,
  type WorkspaceBaseline,
} from './artifacts/mime-and-types.js';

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
