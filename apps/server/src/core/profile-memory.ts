import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ApplyProfileMemoryPatchInput,
  ApplyProfileMemoryPatchResult,
  CompileSyncPromptResult,
  ImportProfileMemoryInput,
  ProfileArchiveSource,
  ProfileBundleValidation,
  ProfileCapsule,
  ProfileFileState,
  ProfileMemoryProposal,
  ProfileMemoryStatus,
  ProfilePathSource,
  UpdateProfileMemoryConfigInput,
} from '@l2y/shared';
import { readArchiveEntryCount, searchProfileArchive } from './profile-memory/archive-fts.js';
import {
  collectStringsFromJson,
  emptyAtomBuckets,
  parseAtomsJson,
  parseCapsulesJson,
  parseInboxJsonl,
} from './profile-memory/parsers.js';
import {
  countChars,
  expandUserPath,
  formatUtcPlus8Timestamp,
  isInsideDir,
  writeFileAtomic,
} from './profile-memory/privacy-diff.js';
import {
  appendProfileProposal,
  applyProfilePatch,
  compileProfileSyncPrompt,
  deleteProfileProposal,
} from './profile-memory/proposals-patch.js';
import {
  ARCHIVE_DB_FILE,
  ATOMS_FILE,
  CAPSULES_FILE,
  CORE_PROFILE_FILE,
  IMPORTABLE_FILES,
  INBOX_ARCHIVED_FILE,
  INBOX_FILE,
  LOCAL_ALIAS_MAP_FILE,
  LOCAL_PRIVACY_TERMS_FILE,
  RUBRIC_FILE,
  SETTING_KEY_PROFILE_ARCHIVE_DB_PATH,
  SETTING_KEY_PROFILE_MEMORY_DIR,
  type AppendProposalInput,
  type AppendProposalResult,
  type FileCacheEntry,
  type ParsedAtomsData,
  type ParsedCapsulesData,
  type ParsedInboxData,
  type ProfileArchiveSearchParams,
  type ProfileArchiveSearchResult,
  type ProfileMemoryServiceOptions,
  type ResolvedProfileMemoryPaths,
  type ValidateBundleCandidate,
} from './profile-memory/types.js';
import { validateProfileBundleData } from './profile-memory/validation.js';

export {
  PROFILE_CAPSULES_MAX,
  PROFILE_CAPSULES_MIN,
  PROFILE_CAPSULE_CONTENT_MAX_CHARS,
  PROFILE_CAPSULE_CONTENT_MIN_CHARS,
  PROFILE_EXCLUSION_MARKER_RE,
  PROFILE_L0_MAX_CHARS,
  PROFILE_L0_MIN_CHARS,
  SETTING_KEY_PROFILE_ARCHIVE_DB_PATH,
  SETTING_KEY_PROFILE_MEMORY_DIR,
  type AppendProposalInput,
  type AppendProposalResult,
  type PrivacyCategory,
  type PrivacyScanResult,
  type PrivacyViolation,
  type ProfileArchiveHit,
  type ProfileArchiveSearchParams,
  type ProfileArchiveSearchResult,
  type ProfileMemoryServiceOptions,
  type ResolvedProfileMemoryPaths,
} from './profile-memory/types.js';
export {
  buildUnifiedDiff,
  countChars,
  expandUserPath,
  formatUtcPlus8Timestamp,
  redactPrivacyAndSecrets,
  scanPrivacyAndSecrets,
  writeFileAtomic,
} from './profile-memory/privacy-diff.js';

export class ProfileMemoryService {
  private readonly textCache = new Map<string, FileCacheEntry<string>>();
  private readonly capsulesCache = new Map<string, FileCacheEntry<ParsedCapsulesData>>();
  private readonly atomsCache = new Map<string, FileCacheEntry<ParsedAtomsData>>();
  private readonly inboxCache = new Map<string, FileCacheEntry<ParsedInboxData>>();
  private readonly termsCache = new Map<string, FileCacheEntry<string[]>>();

  constructor(private readonly options: ProfileMemoryServiceOptions) {}

  private getEnv(key: string): string | undefined {
    const source = this.options.env ?? process.env;
    return source[key];
  }

  getDefaultDir(): string {
    return path.join(this.options.dataDir, 'profile-memory');
  }

  resolvePaths(): ResolvedProfileMemoryPaths {
    const defaultDir = this.getDefaultDir();
    const settingDir = this.options.settings?.get(SETTING_KEY_PROFILE_MEMORY_DIR)?.trim();
    const envDir = this.getEnv('L2Y_PROFILE_MEMORY_DIR')?.trim();

    let dir = defaultDir;
    let dirSource: ProfilePathSource = 'default';
    if (settingDir) {
      dir = expandUserPath(settingDir);
      dirSource = 'settings';
    } else if (envDir) {
      dir = expandUserPath(envDir);
      dirSource = 'env';
    }

    let dirExists = false;
    try {
      dirExists = fs.statSync(dir).isDirectory();
    } catch {
      dirExists = false;
    }

    const settingDb = this.options.settings?.get(SETTING_KEY_PROFILE_ARCHIVE_DB_PATH)?.trim();
    const envDb = this.getEnv('L2Y_ARCHIVE_DB_PATH')?.trim();
    let archiveDbPath = path.join(dir, ARCHIVE_DB_FILE);
    let archiveDbSource: ProfileArchiveSource = 'bundle';
    if (settingDb) {
      archiveDbPath = expandUserPath(settingDb);
      archiveDbSource = 'settings';
    } else if (envDb) {
      archiveDbPath = expandUserPath(envDb);
      archiveDbSource = 'env';
    }

    let archiveAvailable = false;
    try {
      archiveAvailable = fs.statSync(archiveDbPath).isFile();
    } catch {
      archiveAvailable = false;
    }

    return {
      dir,
      dirSource,
      dirExists,
      defaultDir,
      archiveDbPath,
      archiveDbSource,
      archiveAvailable,
    };
  }

  isEnabled(): boolean {
    return this.resolvePaths().dirExists;
  }

  isArchiveAvailable(): boolean {
    return this.resolvePaths().archiveAvailable;
  }

  private readCached<T>(
    cache: Map<string, FileCacheEntry<T>>,
    filePath: string,
    parser: (rawText: string) => T,
  ): T | undefined {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      cache.delete(filePath);
      return undefined;
    }
    if (!stat.isFile()) {
      cache.delete(filePath);
      return undefined;
    }
    const existing = cache.get(filePath);
    if (
      existing
      && existing.filePath === filePath
      && existing.mtimeMs === stat.mtimeMs
      && existing.size === stat.size
      && existing.ino === stat.ino
    ) {
      return existing.value;
    }
    const rawText = fs.readFileSync(filePath, 'utf8');
    const parsed = parser(rawText);
    cache.set(filePath, {
      filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
      value: parsed,
    });
    return parsed;
  }

  invalidateCacheForDir(dir: string): void {
    const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
    for (const map of [
      this.textCache,
      this.capsulesCache,
      this.atomsCache,
      this.inboxCache,
      this.termsCache,
    ]) {
      for (const key of map.keys()) {
        if (key.startsWith(prefix)) {
          map.delete(key);
        }
      }
    }
  }

  getCoreProfile(): string {
    const { dir, dirExists } = this.resolvePaths();
    if (!dirExists) return '';
    const filePath = path.join(dir, CORE_PROFILE_FILE);
    return this.readCached(this.textCache, filePath, (raw) => raw.trim()) ?? '';
  }

  getCapsules(): ProfileCapsule[] {
    const { dir, dirExists } = this.resolvePaths();
    if (!dirExists) return [];
    const filePath = path.join(dir, CAPSULES_FILE);
    const parsed = this.readCached(this.capsulesCache, filePath, parseCapsulesJson);
    return parsed?.capsules ?? [];
  }

  getAtoms(): ParsedAtomsData {
    const { dir, dirExists } = this.resolvePaths();
    if (!dirExists) return { buckets: emptyAtomBuckets(), format: 'root' };
    const filePath = path.join(dir, ATOMS_FILE);
    return (
      this.readCached(this.atomsCache, filePath, parseAtomsJson) ?? {
        buckets: emptyAtomBuckets(),
        format: 'root',
      }
    );
  }

  getInbox(): ProfileMemoryProposal[] {
    const { dir, dirExists } = this.resolvePaths();
    if (!dirExists) return [];
    const filePath = path.join(dir, INBOX_FILE);
    return this.readCached(this.inboxCache, filePath, parseInboxJsonl)?.entries ?? [];
  }

  getLocalPrivacyTerms(): string[] {
    const { dir, dirExists } = this.resolvePaths();
    if (!dirExists) return [];

    const terms = new Set<string>();
    const termsPath = path.join(dir, LOCAL_PRIVACY_TERMS_FILE);
    const plainTerms = this.readCached(this.termsCache, termsPath, (raw) =>
      raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length >= 2 && !line.startsWith('#')),
    );
    if (plainTerms) {
      for (const item of plainTerms) terms.add(item);
    }

    const aliasPath = path.join(dir, LOCAL_ALIAS_MAP_FILE);
    const aliasTerms = this.readCached(this.termsCache, aliasPath, (raw) => {
      try {
        const parsed: unknown = JSON.parse(raw);
        const collected = new Set<string>();
        collectStringsFromJson(parsed, collected);
        return Array.from(collected);
      } catch {
        return [];
      }
    });
    if (aliasTerms) {
      for (const item of aliasTerms) terms.add(item);
    }

    return Array.from(terms);
  }

  private getFileState(filePath: string, extra?: Partial<ProfileFileState>): ProfileFileState {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return { exists: false };
      return {
        exists: true,
        bytes: stat.size,
        ...extra,
      };
    } catch {
      return { exists: false };
    }
  }

  validateBundle(candidate?: ValidateBundleCandidate): ProfileBundleValidation {
    const paths = this.resolvePaths();
    const localTerms = candidate?.localTerms ?? this.getLocalPrivacyTerms();

    const corePath = path.join(paths.dir, CORE_PROFILE_FILE);
    const coreText = candidate?.coreProfileText ?? this.getCoreProfile();
    const hasCore = candidate?.hasCoreProfile ?? fs.existsSync(corePath);

    const capsulesPath = path.join(paths.dir, CAPSULES_FILE);
    const parsedCapsules = this.readCached(this.capsulesCache, capsulesPath, parseCapsulesJson);
    const capsules = candidate?.capsules ?? parsedCapsules?.capsules ?? [];
    const hasCapsules = candidate?.hasCapsules ?? fs.existsSync(capsulesPath);
    const capsulesParseError = candidate?.capsulesParseError ?? parsedCapsules?.parseError;

    const atomsData = this.getAtoms();
    const atoms = candidate?.atoms ?? atomsData.buckets;
    const atomsParseError = candidate?.atomsParseError ?? atomsData.parseError;

    const inboxPath = path.join(paths.dir, INBOX_FILE);
    const parsedInbox = this.readCached(this.inboxCache, inboxPath, parseInboxJsonl);
    const inbox = candidate?.inbox ?? parsedInbox?.entries ?? [];
    const inboxParseError = candidate?.inboxParseError ?? parsedInbox?.parseError;

    return validateProfileBundleData({
      coreText,
      hasCore,
      capsules,
      hasCapsules,
      capsulesParseError,
      atoms,
      atomsParseError,
      inbox,
      inboxParseError,
      localTerms,
    });
  }

  getStatus(): ProfileMemoryStatus {
    const paths = this.resolvePaths();
    const coreText = this.getCoreProfile();
    const coreChars = countChars(coreText);

    const capsulesPath = path.join(paths.dir, CAPSULES_FILE);
    const capsulesData = paths.dirExists
      ? this.readCached(this.capsulesCache, capsulesPath, parseCapsulesJson)
      : undefined;
    const capsules = capsulesData?.capsules ?? [];

    const atomsData = this.getAtoms();
    const atomCounts = {
      fact: atomsData.buckets.fact.length,
      preference: atomsData.buckets.preference.length,
      project: atomsData.buckets.project.length,
      style: atomsData.buckets.style.length,
      total:
        atomsData.buckets.fact.length
        + atomsData.buckets.preference.length
        + atomsData.buckets.project.length
        + atomsData.buckets.style.length,
    };

    const inboxPath = path.join(paths.dir, INBOX_FILE);
    const inboxData = paths.dirExists
      ? this.readCached(this.inboxCache, inboxPath, parseInboxJsonl)
      : undefined;
    const inbox = inboxData?.entries ?? [];

    const inboxArchivedPath = path.join(paths.dir, INBOX_ARCHIVED_FILE);
    const inboxArchivedCount = paths.dirExists && fs.existsSync(inboxArchivedPath)
      ? parseInboxJsonl(fs.readFileSync(inboxArchivedPath, 'utf8')).entries.length
      : undefined;

    const localTerms = this.getLocalPrivacyTerms();
    const archiveEntryCount = paths.archiveAvailable
      ? readArchiveEntryCount(paths.archiveDbPath)
      : undefined;

    const validation = this.validateBundle({
      coreProfileText: coreText,
      hasCoreProfile: paths.dirExists && fs.existsSync(path.join(paths.dir, CORE_PROFILE_FILE)),
      capsules,
      hasCapsules: paths.dirExists && fs.existsSync(capsulesPath),
      capsulesParseError: capsulesData?.parseError,
      atoms: atomsData.buckets,
      atomsParseError: atomsData.parseError,
      inbox,
      inboxParseError: inboxData?.parseError,
      localTerms,
    });

    return {
      enabled: paths.dirExists,
      dir: paths.dir,
      dirSource: paths.dirSource,
      dirExists: paths.dirExists,
      defaultDir: paths.defaultDir,
      archiveDbPath: paths.archiveDbPath,
      archiveDbSource: paths.archiveDbSource,
      archiveAvailable: paths.archiveAvailable,
      ...(archiveEntryCount !== undefined ? { archiveEntryCount } : {}),
      files: {
        coreProfile: this.getFileState(path.join(paths.dir, CORE_PROFILE_FILE), {
          chars: coreChars,
        }),
        capsules: this.getFileState(capsulesPath, {
          count: capsules.length,
          ...(capsulesData?.parseError ? { parseError: capsulesData.parseError } : {}),
        }),
        atomsReduced: this.getFileState(path.join(paths.dir, ATOMS_FILE), {
          count: atomCounts.total,
          ...(atomsData.parseError ? { parseError: atomsData.parseError } : {}),
        }),
        preferenceRubric: this.getFileState(path.join(paths.dir, RUBRIC_FILE)),
        archiveDb: this.getFileState(paths.archiveDbPath, {
          ...(archiveEntryCount !== undefined ? { count: archiveEntryCount } : {}),
        }),
        inbox: this.getFileState(inboxPath, {
          count: inbox.length,
          ...(inboxData?.parseError ? { parseError: inboxData.parseError } : {}),
        }),
        inboxArchived: this.getFileState(inboxArchivedPath, {
          ...(inboxArchivedCount !== undefined ? { count: inboxArchivedCount } : {}),
        }),
        localPrivacyTerms: this.getFileState(path.join(paths.dir, LOCAL_PRIVACY_TERMS_FILE), {
          count: localTerms.length,
        }),
        c2cAliasMap: this.getFileState(path.join(paths.dir, LOCAL_ALIAS_MAP_FILE)),
      },
      coreProfileChars: coreChars,
      coreProfilePreview: coreText.slice(0, 600),
      atomCounts,
      capsules,
      inbox,
      validation,
    };
  }

  updateConfig(input: UpdateProfileMemoryConfigInput): ProfileMemoryStatus {
    if (!this.options.settings) {
      throw new Error('Settings repository is not available.');
    }
    const updates: Record<string, string | undefined> = {};

    if (input.profileMemoryDir !== undefined) {
      const raw = input.profileMemoryDir.trim();
      if (!raw) {
        updates[SETTING_KEY_PROFILE_MEMORY_DIR] = '';
      } else {
        const resolved = expandUserPath(raw);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(resolved);
        } catch {
          throw new Error(`记忆包目录不存在: ${resolved}`);
        }
        if (!stat.isDirectory()) {
          throw new Error(`记忆包路径不是有效目录: ${resolved}`);
        }
        updates[SETTING_KEY_PROFILE_MEMORY_DIR] = resolved;
      }
    }

    if (input.profileArchiveDbPath !== undefined) {
      const raw = input.profileArchiveDbPath.trim();
      if (!raw) {
        updates[SETTING_KEY_PROFILE_ARCHIVE_DB_PATH] = '';
      } else {
        const resolved = expandUserPath(raw);
        let stat: fs.Stats;
        try {
          stat = fs.statSync(resolved);
        } catch {
          throw new Error(`L2 归档数据库文件不存在: ${resolved}`);
        }
        if (!stat.isFile()) {
          throw new Error(`L2 归档数据库路径不是有效文件: ${resolved}`);
        }
        updates[SETTING_KEY_PROFILE_ARCHIVE_DB_PATH] = resolved;
      }
    }

    const prevPaths = this.resolvePaths();
    this.options.settings.setMany(updates);
    this.invalidateCacheForDir(prevPaths.dir);
    const nextPaths = this.resolvePaths();
    this.invalidateCacheForDir(nextPaths.dir);
    return this.getStatus();
  }

  importBundle(input: ImportProfileMemoryInput): {
    status: ProfileMemoryStatus;
    importedFiles: string[];
    snapshotDir?: string;
    mode: 'copy' | 'bind';
  } {
    const sourceResolved = expandUserPath(input.sourceDir);
    let sourceStat: fs.Stats;
    try {
      sourceStat = fs.statSync(sourceResolved);
    } catch {
      throw new Error(`源记忆目录不存在: ${sourceResolved}`);
    }
    if (!sourceStat.isDirectory()) {
      throw new Error(`源路径不是有效目录: ${sourceResolved}`);
    }
    const sourceReal = fs.realpathSync(sourceResolved);

    const foundFiles: string[] = [];
    for (const fileName of IMPORTABLE_FILES) {
      const candidate = path.join(sourceResolved, fileName);
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(candidate);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink()) {
        const real = fs.realpathSync(candidate);
        if (!isInsideDir(sourceReal, real)) {
          throw new Error(`拒绝导入指向源目录外部的符号链接: ${fileName}`);
        }
        if (!fs.statSync(real).isFile()) continue;
      } else if (!lstat.isFile()) {
        continue;
      }
      foundFiles.push(fileName);
    }

    if (foundFiles.length === 0) {
      throw new Error(
        `源目录中未找到任何标准记忆文件（需至少包含 core_profile.md、capsules.json、atoms_reduced.json 或 archive.db 之一）`,
      );
    }

    if (foundFiles.includes(CAPSULES_FILE)) {
      const capCheck = parseCapsulesJson(
        fs.readFileSync(path.join(sourceResolved, CAPSULES_FILE), 'utf8'),
      );
      if (capCheck.parseError) {
        throw new Error(`源目录 capsules.json 校验失败: ${capCheck.parseError}`);
      }
    }
    if (foundFiles.includes(ATOMS_FILE)) {
      const atomCheck = parseAtomsJson(
        fs.readFileSync(path.join(sourceResolved, ATOMS_FILE), 'utf8'),
      );
      if (atomCheck.parseError) {
        throw new Error(`源目录 atoms_reduced.json 校验失败: ${atomCheck.parseError}`);
      }
    }

    const mode = input.mode ?? 'copy';
    if (mode === 'bind') {
      const status = this.updateConfig({ profileMemoryDir: sourceResolved });
      return { status, importedFiles: foundFiles, mode: 'bind' };
    }

    const defaultDir = this.getDefaultDir();
    fs.mkdirSync(defaultDir, { recursive: true });
    const defaultReal = fs.realpathSync(defaultDir);
    if (sourceReal === defaultReal) {
      throw new Error('源目录与默认托管目录相同，无需重复导入。');
    }

    const overwrite = input.overwrite ?? true;
    const existingToBackup: string[] = [];
    for (const fileName of foundFiles) {
      const destPath = path.join(defaultDir, fileName);
      if (fs.existsSync(destPath)) {
        if (!overwrite) {
          throw new Error(`目标目录已存在 ${fileName}（overwrite=false，已取消导入）`);
        }
        existingToBackup.push(fileName);
      }
    }

    let snapshotDir: string | undefined;
    if (existingToBackup.length > 0) {
      const { compact, iso } = formatUtcPlus8Timestamp();
      snapshotDir = path.join(defaultDir, '.snapshots', `import-${compact}`);
      fs.mkdirSync(snapshotDir, { recursive: true });
      for (const fileName of existingToBackup) {
        fs.copyFileSync(path.join(defaultDir, fileName), path.join(snapshotDir, fileName));
      }
      writeFileAtomic(
        path.join(snapshotDir, 'meta.json'),
        JSON.stringify({ reason: 'import_overwrite', created_at: iso, files: existingToBackup }, null, 2),
      );
    }

    for (const fileName of foundFiles) {
      const srcPath = path.join(sourceResolved, fileName);
      const destPath = path.join(defaultDir, fileName);
      const tmpPath = `${destPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.copyFileSync(srcPath, tmpPath);
      fs.renameSync(tmpPath, destPath);
    }

    if (this.options.settings) {
      const updates: Record<string, string> = {
        [SETTING_KEY_PROFILE_MEMORY_DIR]: '',
      };
      if (foundFiles.includes(ARCHIVE_DB_FILE)) {
        updates[SETTING_KEY_PROFILE_ARCHIVE_DB_PATH] = '';
      }
      this.options.settings.setMany(updates);
    }

    this.invalidateCacheForDir(defaultDir);
    return {
      status: this.getStatus(),
      importedFiles: foundFiles,
      ...(snapshotDir ? { snapshotDir } : {}),
      mode: 'copy',
    };
  }

  searchArchive(params: ProfileArchiveSearchParams): ProfileArchiveSearchResult {
    const { archiveDbPath, archiveAvailable } = this.resolvePaths();
    return searchProfileArchive({
      archiveDbPath,
      archiveAvailable,
      localTerms: this.getLocalPrivacyTerms(),
      search: params,
    });
  }

  appendProposal(input: AppendProposalInput): AppendProposalResult {
    return appendProfileProposal({
      paths: this.resolvePaths(),
      localTerms: this.getLocalPrivacyTerms(),
      input,
      onInboxChanged: (inboxPath) => this.inboxCache.delete(inboxPath),
    });
  }

  deleteProposal(proposalId: string): { deleted: boolean; remainingCount: number } {
    return deleteProfileProposal({
      paths: this.resolvePaths(),
      proposalId,
      onInboxChanged: (inboxPath) => this.inboxCache.delete(inboxPath),
    });
  }

  compileSyncPrompt(proposalIds?: readonly string[]): CompileSyncPromptResult {
    return compileProfileSyncPrompt({
      core: this.getCoreProfile(),
      capsules: this.getCapsules(),
      atomsData: this.getAtoms(),
      allInbox: this.getInbox(),
      proposalIds,
    });
  }

  applyPatch(input: ApplyProfileMemoryPatchInput): ApplyProfileMemoryPatchResult {
    return applyProfilePatch({
      paths: this.resolvePaths(),
      input,
      validateBundle: (candidate) => this.validateBundle(candidate),
      invalidateCacheForDir: (dir) => this.invalidateCacheForDir(dir),
    });
  }
}
