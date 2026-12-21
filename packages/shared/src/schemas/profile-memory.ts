import { z } from 'zod';

export const ProfileAtomCategorySchema = z.enum(['fact', 'preference', 'project', 'style']);

export const ProfileCapsuleSchema = z.object({
  id: z.string().trim().min(1),
  category: z.string().trim().min(1),
  trigger: z.string().trim().min(1),
  content: z.string().trim().min(1),
  updated_at: z.string().trim().min(1),
});

export const ProfileAtomSchema = z.object({
  id: z.string().trim().min(1),
  category: ProfileAtomCategorySchema.optional(),
  topic: z.string().trim().optional(),
  statement: z.string().trim().min(1),
  current_state: z.string().trim().optional(),
  evolution: z.string().trim().optional(),
  key_entities: z.array(z.string().trim().min(1)).optional(),
  confidence: z.string().trim().optional(),
  latest_month: z.string().trim().optional(),
  month: z.string().trim().optional(),
  updated_at: z.string().trim().optional(),
  source: z.string().trim().optional(),
});

export const ProfileMemoryProposalSchema = z.object({
  proposal_id: z.string().min(1),
  created_at: z.string().min(1),
  month: z.string().regex(/^\d{4}-\d{2}$/),
  category: ProfileAtomCategorySchema,
  topic: z.string().min(1),
  statement: z.string().min(1),
  target_capsule_id: z.string().optional(),
  source: z.string().optional(),
  archived_at: z.string().optional(),
});

export const ProfileValidationIssueSchema = z.object({
  code: z.string().min(1),
  severity: z.enum(['error', 'warning']),
  field: z.string().min(1),
  message: z.string().min(1),
});

export const ProfileBundleValidationSchema = z.object({
  ok: z.boolean(),
  errors: z.array(ProfileValidationIssueSchema),
  warnings: z.array(ProfileValidationIssueSchema),
});

export const ProfilePathSourceSchema = z.enum(['settings', 'env', 'default']);
export const ProfileArchiveSourceSchema = z.enum(['settings', 'env', 'bundle']);

export const ProfileFileStateSchema = z.object({
  exists: z.boolean(),
  bytes: z.number().int().nonnegative().optional(),
  chars: z.number().int().nonnegative().optional(),
  count: z.number().int().nonnegative().optional(),
  parseError: z.string().optional(),
});

export const ProfileMemoryStatusSchema = z.object({
  enabled: z.boolean(),
  dir: z.string(),
  dirSource: ProfilePathSourceSchema,
  dirExists: z.boolean(),
  defaultDir: z.string(),
  archiveDbPath: z.string(),
  archiveDbSource: ProfileArchiveSourceSchema,
  archiveAvailable: z.boolean(),
  archiveEntryCount: z.number().int().nonnegative().optional(),
  files: z.object({
    coreProfile: ProfileFileStateSchema,
    capsules: ProfileFileStateSchema,
    atomsReduced: ProfileFileStateSchema,
    preferenceRubric: ProfileFileStateSchema,
    archiveDb: ProfileFileStateSchema,
    inbox: ProfileFileStateSchema,
    inboxArchived: ProfileFileStateSchema,
    localPrivacyTerms: ProfileFileStateSchema,
    c2cAliasMap: ProfileFileStateSchema,
  }),
  coreProfileChars: z.number().int().nonnegative(),
  coreProfilePreview: z.string(),
  atomCounts: z.object({
    fact: z.number().int().nonnegative(),
    preference: z.number().int().nonnegative(),
    project: z.number().int().nonnegative(),
    style: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  capsules: z.array(ProfileCapsuleSchema),
  inbox: z.array(ProfileMemoryProposalSchema),
  validation: ProfileBundleValidationSchema,
});

export const UpdateProfileMemoryConfigInputSchema = z.object({
  profileMemoryDir: z.string().trim().max(1000).optional(),
  profileArchiveDbPath: z.string().trim().max(1000).optional(),
});

export const ImportProfileMemoryInputSchema = z.object({
  sourceDir: z.string().trim().min(1).max(1000),
  mode: z.enum(['copy', 'bind']).default('copy'),
  overwrite: z.boolean().default(true),
});

export const ProfileAtomUpsertSchema = z
  .object({
    id: z.string().trim().min(1).optional(),
    category: ProfileAtomCategorySchema,
    topic: z.string().trim().max(160).optional(),
    statement: z.string().trim().min(1).max(2000).optional(),
    current_state: z.string().trim().min(1).max(2000).optional(),
    evolution: z.string().trim().max(2000).optional(),
    key_entities: z.array(z.string().trim().min(1).max(120)).optional(),
    confidence: z.string().trim().max(40).optional(),
    latest_month: z.string().trim().regex(/^\d{4}-\d{2}$/).optional(),
    month: z.string().trim().regex(/^\d{4}-\d{2}$/).optional(),
    updated_at: z.string().trim().optional(),
  })
  .refine((val) => Boolean(val.statement?.trim() || val.current_state?.trim()), {
    message: 'Either statement or current_state is required.',
  });

export const ProfileCapsuleUpsertSchema = z.object({
  id: z.string().trim().min(1).max(120),
  category: z.string().trim().min(1).max(80),
  trigger: z.string().trim().min(1).max(600),
  content: z.string().trim().min(1).max(2000),
  updated_at: z.string().trim().optional(),
});

export const ProfileMemoryPatchSchema = z.object({
  atoms_upsert: z.array(ProfileAtomUpsertSchema).optional(),
  atoms_delete: z.array(z.string().trim().min(1)).optional(),
  capsules_upsert: z.array(ProfileCapsuleUpsertSchema).optional(),
  capsules_delete: z.array(z.string().trim().min(1)).optional(),
  core_profile_markdown: z.string().optional(),
  consumed_proposal_ids: z.array(z.string().trim().min(1)).optional(),
});

export const ApplyProfileMemoryPatchInputSchema = z.object({
  dryRun: z.boolean().default(false),
  allowDelete: z.boolean().default(false),
  archiveInbox: z.boolean().default(true),
  patch: ProfileMemoryPatchSchema.optional(),
  atoms_upsert: z.array(ProfileAtomUpsertSchema).optional(),
  atoms_delete: z.array(z.string().trim().min(1)).optional(),
  capsules_upsert: z.array(ProfileCapsuleUpsertSchema).optional(),
  capsules_delete: z.array(z.string().trim().min(1)).optional(),
  core_profile_markdown: z.string().optional(),
  consumed_proposal_ids: z.array(z.string().trim().min(1)).optional(),
});

export const ApplyProfileMemoryPatchResultSchema = z.object({
  ok: z.boolean(),
  dryRun: z.boolean(),
  applied: z.boolean(),
  snapshotDir: z.string().optional(),
  archivedCount: z.number().int().nonnegative(),
  validation: ProfileBundleValidationSchema,
  diff: z.string(),
  diffs: z.record(z.string(), z.string()),
  summary: z.object({
    coreProfileChanged: z.boolean(),
    atomsUpserted: z.number().int().nonnegative(),
    atomsDeleted: z.number().int().nonnegative(),
    capsulesUpserted: z.number().int().nonnegative(),
    capsulesDeleted: z.number().int().nonnegative(),
    inboxArchived: z.number().int().nonnegative(),
  }),
  error: z.string().optional(),
});

export const CompileSyncPromptInputSchema = z.object({
  proposalIds: z.array(z.string().trim().min(1)).optional(),
});

export const CompileSyncPromptResultSchema = z.object({
  prompt: z.string(),
  proposalCount: z.number().int().nonnegative(),
  capsuleCount: z.number().int().nonnegative(),
  atomCount: z.number().int().nonnegative(),
});
