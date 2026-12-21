import type {
  ProfileArchiveSource,
  ProfileAtom,
  ProfileAtomCategory,
  ProfileCapsule,
  ProfileMemoryPatch,
  ProfileMemoryProposal,
  ProfilePathSource,
} from '@l2y/shared';
import type { SettingsRepo } from '../../db/repos.js';

export const PROFILE_L0_MIN_CHARS = 1500;
export const PROFILE_L0_MAX_CHARS = 2200;
export const PROFILE_CAPSULES_MIN = 15;
export const PROFILE_CAPSULES_MAX = 22;
export const PROFILE_CAPSULE_CONTENT_MIN_CHARS = 250;
export const PROFILE_CAPSULE_CONTENT_MAX_CHARS = 500;

export const SETTING_KEY_PROFILE_MEMORY_DIR = 'profileMemoryDir';
export const SETTING_KEY_PROFILE_ARCHIVE_DB_PATH = 'profileArchiveDbPath';

export const PROFILE_EXCLUSION_MARKER_RE =
  /(?:排除|不触发|除外|避免)\s*[：:]|\bexclude\s*:/i;

export const ATOM_CATEGORIES: readonly ProfileAtomCategory[] = [
  'fact',
  'preference',
  'project',
  'style',
];

export const CORE_PROFILE_FILE = 'core_profile.md';
export const CAPSULES_FILE = 'capsules.json';
export const ATOMS_FILE = 'atoms_reduced.json';
export const RUBRIC_FILE = 'preference_rubric.md';
export const ARCHIVE_DB_FILE = 'archive.db';
export const INBOX_FILE = 'inbox.jsonl';
export const INBOX_ARCHIVED_FILE = 'inbox_archived.jsonl';
export const LOCAL_PRIVACY_TERMS_FILE = '.local_privacy_terms.txt';
export const LOCAL_ALIAS_MAP_FILE = '.c2c_alias_map.local.json';

export const IMPORTABLE_FILES = new Set<string>([
  CORE_PROFILE_FILE,
  CAPSULES_FILE,
  ATOMS_FILE,
  RUBRIC_FILE,
  ARCHIVE_DB_FILE,
  INBOX_FILE,
  INBOX_ARCHIVED_FILE,
  LOCAL_PRIVACY_TERMS_FILE,
  LOCAL_ALIAS_MAP_FILE,
]);

export type PrivacyCategory =
  | 'private_key'
  | 'secret'
  | 'email'
  | 'phone'
  | 'ipv4'
  | 'private_contact'
  | 'account_id'
  | 'age_kinship'
  | 'local_term';

export interface PrivacyViolation {
  category: PrivacyCategory;
  label: string;
  count: number;
}

export interface PrivacyScanResult {
  clean: boolean;
  redacted: string;
  violations: PrivacyViolation[];
}

export interface ResolvedProfileMemoryPaths {
  dir: string;
  dirSource: ProfilePathSource;
  dirExists: boolean;
  defaultDir: string;
  archiveDbPath: string;
  archiveDbSource: ProfileArchiveSource;
  archiveAvailable: boolean;
}

export interface ProfileArchiveSearchParams {
  query: string;
  source?: string;
  sinceMonth?: string;
  limit?: number;
}

export interface ProfileArchiveHit {
  id: string;
  source: string;
  month: string;
  title: string;
  excerpt: string;
  rank?: number;
}

export interface ProfileArchiveSearchResult {
  query: string;
  usedFallbackPhrase: boolean;
  hits: ProfileArchiveHit[];
}

export interface AppendProposalInput {
  category: ProfileAtomCategory;
  topic: string;
  statement: string;
  target_capsule_id?: string;
  source?: string;
}

export interface AppendProposalResult {
  accepted: boolean;
  proposal?: ProfileMemoryProposal;
  reason?: string;
  violations?: PrivacyViolation[];
}

export interface FileCacheEntry<T> {
  filePath: string;
  mtimeMs: number;
  size: number;
  ino: number;
  value: T;
}

export type AtomsFileFormat = 'root' | 'atoms' | 'categories';

export interface ParsedAtomsData {
  buckets: Record<ProfileAtomCategory, ProfileAtom[]>;
  format: AtomsFileFormat;
  rootMeta?: Record<string, unknown>;
  parseError?: string;
}

export interface ParsedCapsulesData {
  capsules: ProfileCapsule[];
  parseError?: string;
}

export interface ParsedInboxData {
  entries: ProfileMemoryProposal[];
  parseError?: string;
}

export interface NormalizedPatch {
  atomsUpsert: NonNullable<ProfileMemoryPatch['atoms_upsert']>;
  atomsDelete: string[];
  capsulesUpsert: NonNullable<ProfileMemoryPatch['capsules_upsert']>;
  capsulesDelete: string[];
  coreProfileMarkdown?: string;
  consumedProposalIds?: string[];
}

export interface ProfileMemoryServiceOptions {
  dataDir: string;
  settings?: SettingsRepo;
  env?: Record<string, string | undefined>;
}

export interface ValidateBundleCandidate {
  coreProfileText?: string;
  hasCoreProfile?: boolean;
  capsules?: readonly ProfileCapsule[];
  hasCapsules?: boolean;
  capsulesParseError?: string;
  atoms?: Record<ProfileAtomCategory, ProfileAtom[]>;
  atomsParseError?: string;
  inbox?: readonly ProfileMemoryProposal[];
  inboxParseError?: string;
  localTerms?: readonly string[];
}
