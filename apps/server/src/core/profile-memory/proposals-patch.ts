import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ApplyProfileMemoryPatchInput,
  ApplyProfileMemoryPatchResult,
  CompileSyncPromptResult,
  ProfileAtom,
  ProfileBundleValidation,
  ProfileCapsule,
  ProfileMemoryProposal,
} from '@l2y/shared';
import {
  cloneAtomBuckets,
  emptyAtomBuckets,
  normalizePatchInput,
  parseAtomsJson,
  parseCapsulesJson,
  parseInboxJsonl,
  serializeAtomsBuckets,
} from './parsers.js';
import {
  buildUnifiedDiff,
  countChars,
  formatUtcPlus8Timestamp,
  scanPrivacyAndSecrets,
  temporaryFilePath,
  writeFileAtomic,
} from './privacy-diff.js';
import {
  ATOM_CATEGORIES,
  ATOMS_FILE,
  CAPSULES_FILE,
  CORE_PROFILE_FILE,
  INBOX_ARCHIVED_FILE,
  INBOX_FILE,
  PROFILE_CAPSULE_CONTENT_MAX_CHARS,
  PROFILE_CAPSULE_CONTENT_MIN_CHARS,
  PROFILE_CAPSULES_MAX,
  PROFILE_CAPSULES_MIN,
  PROFILE_L0_MAX_CHARS,
  PROFILE_L0_MIN_CHARS,
  type AppendProposalInput,
  type AppendProposalResult,
  type ParsedAtomsData,
  type ResolvedProfileMemoryPaths,
  type ValidateBundleCandidate,
} from './types.js';

export function appendProfileProposal(params: {
  paths: ResolvedProfileMemoryPaths;
  localTerms: readonly string[];
  input: AppendProposalInput;
  onInboxChanged: (inboxPath: string) => void;
}): AppendProposalResult {
  const { paths, localTerms, input, onInboxChanged } = params;
  if (!paths.dirExists) {
    return {
      accepted: false,
      reason: `个人记忆包目录未启用或不存在: ${paths.dir}`,
    };
  }

  const topic = input.topic.trim();
  const statement = input.statement.trim();
  const targetCapsuleId = input.target_capsule_id?.trim() || undefined;
  if (!topic || !statement) {
    return {
      accepted: false,
      reason: '提案的 topic 与 statement 均不能为空。',
    };
  }

  const combined = `${topic}\n${statement}\n${targetCapsuleId ?? ''}`;
  const scan = scanPrivacyAndSecrets(combined, localTerms);
  if (!scan.clean) {
    return {
      accepted: false,
      reason: `提案包含敏感密钥或现实个人隐私信息，已被本地安全门禁拦截（命中：${scan.violations.map((v) => v.label).join('、')}）。请移除具体账号、密钥、联系方式或个人隐私后再试。`,
      violations: scan.violations,
    };
  }

  const ts = formatUtcPlus8Timestamp();
  const proposal: ProfileMemoryProposal = {
    proposal_id: `prop_${ts.compact}_${crypto.randomBytes(3).toString('hex')}`,
    created_at: ts.iso,
    month: ts.month,
    category: input.category,
    topic,
    statement,
    ...(targetCapsuleId ? { target_capsule_id: targetCapsuleId } : {}),
    source: input.source?.trim() || 'l2y_tool',
  };

  const inboxPath = path.join(paths.dir, INBOX_FILE);
  const existingRaw = fs.existsSync(inboxPath) ? fs.readFileSync(inboxPath, 'utf8') : '';
  const prefix = existingRaw.length > 0 && !existingRaw.endsWith('\n') ? `${existingRaw}\n` : existingRaw;
  writeFileAtomic(inboxPath, `${prefix}${JSON.stringify(proposal)}\n`);
  onInboxChanged(inboxPath);

  return {
    accepted: true,
    proposal,
  };
}

export function deleteProfileProposal(params: {
  paths: ResolvedProfileMemoryPaths;
  proposalId: string;
  onInboxChanged: (inboxPath: string) => void;
}): { deleted: boolean; remainingCount: number } {
  const { paths, proposalId, onInboxChanged } = params;
  if (!paths.dirExists) {
    return { deleted: false, remainingCount: 0 };
  }
  const inboxPath = path.join(paths.dir, INBOX_FILE);
  if (!fs.existsSync(inboxPath)) {
    return { deleted: false, remainingCount: 0 };
  }

  const parsed = parseInboxJsonl(fs.readFileSync(inboxPath, 'utf8'));
  if (parsed.parseError) {
    throw new Error(parsed.parseError);
  }

  const next = parsed.entries.filter((item) => item.proposal_id !== proposalId);
  const deleted = next.length !== parsed.entries.length;
  if (deleted) {
    const content = next.length > 0 ? `${next.map((item) => JSON.stringify(item)).join('\n')}\n` : '';
    writeFileAtomic(inboxPath, content);
    onInboxChanged(inboxPath);
  }
  return { deleted, remainingCount: next.length };
}

export function compileProfileSyncPrompt(params: {
  core: string;
  capsules: readonly ProfileCapsule[];
  atomsData: ParsedAtomsData;
  allInbox: readonly ProfileMemoryProposal[];
  proposalIds?: readonly string[];
}): CompileSyncPromptResult {
  const { core, capsules, atomsData, allInbox, proposalIds } = params;
  const selectedInbox = proposalIds && proposalIds.length > 0
    ? allInbox.filter((item) => proposalIds.includes(item.proposal_id))
    : allInbox;

  const capsuleIndex = capsules.map((c) => ({
    id: c.id,
    category: c.category,
    chars: countChars(c.content),
    updated_at: c.updated_at,
    trigger: c.trigger,
  }));

  const atomIndex = ATOM_CATEGORIES.flatMap((cat) =>
    atomsData.buckets[cat].map((atom) => {
      const latestMonth = atom.latest_month ?? atom.month;
      return {
        id: atom.id,
        category: cat,
        ...(atom.topic ? { topic: atom.topic } : {}),
        ...(latestMonth ? { latest_month: latestMonth } : {}),
        current_state: atom.current_state ?? atom.statement,
        ...(atom.evolution ? { evolution: atom.evolution } : {}),
        ...(atom.key_entities ? { key_entities: atom.key_entities } : {}),
        ...(atom.confidence ? { confidence: atom.confidence } : {}),
      };
    }),
  );

  const prompt = [
    '# 任务：将待合并增量提案合入三层个人记忆包并输出严格 JSON Patch',
    '',
    '请根据以下待处理的 `inbox.jsonl` 增量提案、现有 L0/L1/原子底座约束，生成可直接提交给 `POST /api/memories/profile/apply` 的增量补丁 JSON。',
    '',
    '## 硬性门禁约束',
    `- **隐私与密钥零容忍**：严禁出现 API Key/Token/私钥、裸 IPv4、手机号、邮箱、7~11位疑似个人账号、\`私聊好友_\\d+\`、具体年龄或亲属隐私词及本机敏感词。`,
    `- **L0 \`core_profile_markdown\`**：若修改，正文字数必须控制在 ${PROFILE_L0_MIN_CHARS}~${PROFILE_L0_MAX_CHARS} 字符，保持稳定无痕交互规范。`,
    `- **L1 \`capsules\`**：总数保持在 ${PROFILE_CAPSULES_MIN}~${PROFILE_CAPSULES_MAX} 颗；每颗 \`content\` 字数严格控制在 ${PROFILE_CAPSULE_CONTENT_MIN_CHARS}~${PROFILE_CAPSULE_CONTENT_MAX_CHARS} 字符；\`trigger\` 必须包含正向触发锚点词与明确的“排除：…”边界。`,
    `- **禁止无授权删除**：除非确有必要淘汰过时条目，否则不要填写 \`atoms_delete\` / \`capsules_delete\`（服务端默认开启 \`allowDelete=false\` 防呆保护）。`,
    '',
    '## 待合并提案 (`inbox.jsonl`)',
    '```json',
    JSON.stringify(selectedInbox, null, 2),
    '```',
    '',
    '## 当前 L1 胶囊轻量索引',
    '```json',
    JSON.stringify(capsuleIndex, null, 2),
    '```',
    '',
    `## 当前 L0 画像摘要 (${countChars(core)} 字符)`,
    core ? `\`\`\`markdown\n${core}\n\`\`\`` : '_（当前无 core_profile.md）_',
    '',
    `## 当前原子底座 (${atomIndex.length} 条)`,
    '```json',
    JSON.stringify(atomIndex, null, 2),
    '```',
    '',
    '## 输出格式要求（仅输出一个合法 JSON 对象）',
    '```json',
    JSON.stringify(
      {
        atoms_upsert: [
          {
            id: 'atom_id_optional',
            category: 'project',
            topic: 'topic_name',
            statement: '增量事实或偏好陈述',
            month: formatUtcPlus8Timestamp().month,
          },
        ],
        capsules_upsert: [
          {
            id: 'existing_or_new_capsule_id',
            category: 'project',
            trigger: '正向场景词/锚点词；排除：纯客观科普、基础语法问答。',
            content: '250~500字结构化胶囊正文',
          },
        ],
        consumed_proposal_ids: selectedInbox.map((p) => p.proposal_id),
      },
      null,
      2,
    ),
    '```',
  ].join('\n');

  return {
    prompt,
    proposalCount: selectedInbox.length,
    capsuleCount: capsules.length,
    atomCount: atomIndex.length,
  };
}

export function applyProfilePatch(params: {
  paths: ResolvedProfileMemoryPaths;
  input: ApplyProfileMemoryPatchInput;
  validateBundle: (candidate?: ValidateBundleCandidate) => ProfileBundleValidation;
  invalidateCacheForDir: (dir: string) => void;
}): ApplyProfileMemoryPatchResult {
  const { paths, input, validateBundle, invalidateCacheForDir } = params;
  if (!paths.dirExists) {
    throw new Error(`个人记忆包目录未启用或不存在: ${paths.dir}`);
  }

  const dryRun = Boolean(input.dryRun);
  const allowDelete = Boolean(input.allowDelete);
  const archiveInbox = input.archiveInbox !== false;
  const patch = normalizePatchInput(input);

  if (!allowDelete && (patch.atomsDelete.length > 0 || patch.capsulesDelete.length > 0)) {
    const emptyValidation = validateBundle();
    return {
      ok: false,
      dryRun,
      applied: false,
      archivedCount: 0,
      validation: emptyValidation,
      diff: '',
      diffs: {},
      summary: {
        coreProfileChanged: false,
        atomsUpserted: 0,
        atomsDeleted: 0,
        capsulesUpserted: 0,
        capsulesDeleted: 0,
        inboxArchived: 0,
      },
      error: '检测到删除操作 (atoms_delete / capsules_delete)，需显式传入 allowDelete=true 才允许执行。',
    };
  }

  const corePath = path.join(paths.dir, CORE_PROFILE_FILE);
  const capsulesPath = path.join(paths.dir, CAPSULES_FILE);
  const atomsPath = path.join(paths.dir, ATOMS_FILE);
  const inboxPath = path.join(paths.dir, INBOX_FILE);
  const inboxArchivedPath = path.join(paths.dir, INBOX_ARCHIVED_FILE);

  const hasCoreBefore = fs.existsSync(corePath);
  const beforeCore = hasCoreBefore ? fs.readFileSync(corePath, 'utf8') : '';

  const hasCapsulesBefore = fs.existsSync(capsulesPath);
  const beforeCapsulesRaw = hasCapsulesBefore ? fs.readFileSync(capsulesPath, 'utf8') : '';
  const parsedCapsulesBefore = hasCapsulesBefore
    ? parseCapsulesJson(beforeCapsulesRaw)
    : { capsules: [] };
  if (parsedCapsulesBefore.parseError) {
    throw new Error(parsedCapsulesBefore.parseError);
  }

  const hasAtomsBefore = fs.existsSync(atomsPath);
  const beforeAtomsRaw = hasAtomsBefore ? fs.readFileSync(atomsPath, 'utf8') : '';
  const parsedAtomsBefore = hasAtomsBefore
    ? parseAtomsJson(beforeAtomsRaw)
    : { buckets: emptyAtomBuckets(), format: 'root' as const };
  if (parsedAtomsBefore.parseError) {
    throw new Error(parsedAtomsBefore.parseError);
  }

  const hasInboxBefore = fs.existsSync(inboxPath);
  const beforeInboxRaw = hasInboxBefore ? fs.readFileSync(inboxPath, 'utf8') : '';
  const parsedInboxBefore = hasInboxBefore
    ? parseInboxJsonl(beforeInboxRaw)
    : { entries: [] };
  if (parsedInboxBefore.parseError) {
    throw new Error(parsedInboxBefore.parseError);
  }

  const ts = formatUtcPlus8Timestamp();

  // 1. Apply L0 update
  const afterCore = patch.coreProfileMarkdown !== undefined
    ? `${patch.coreProfileMarkdown.trimEnd()}\n`
    : beforeCore;
  const hasCoreAfter = hasCoreBefore || patch.coreProfileMarkdown !== undefined;
  const coreProfileChanged = afterCore !== beforeCore;

  // 2. Apply atoms patch in memory
  const nextBuckets = cloneAtomBuckets(parsedAtomsBefore.buckets);
  let atomsDeleted = 0;
  if (patch.atomsDelete.length > 0) {
    const deleteSet = new Set(patch.atomsDelete);
    for (const category of ATOM_CATEGORIES) {
      const beforeLen = nextBuckets[category].length;
      nextBuckets[category] = nextBuckets[category].filter((item) => !deleteSet.has(item.id));
      atomsDeleted += beforeLen - nextBuckets[category].length;
    }
  }

  let atomsUpserted = 0;
  for (const upsert of patch.atomsUpsert) {
    const targetCategory = upsert.category;
    const primaryText = (upsert.current_state ?? upsert.statement ?? '').trim();
    const atomId = upsert.id?.trim()
      || `${targetCategory}_${crypto.createHash('sha1').update(`${upsert.topic ?? ''}:${primaryText}`).digest('hex').slice(0, 8)}`;

    // Preserve untouched optional metadata if updating an existing atom by ID.
    let existingAtom: ProfileAtom | undefined;
    for (const cat of ATOM_CATEGORIES) {
      const match = nextBuckets[cat].find((item) => item.id === atomId);
      if (match && !existingAtom) existingAtom = match;
      nextBuckets[cat] = nextBuckets[cat].filter((item) => item.id !== atomId);
    }

    const topic = upsert.topic?.trim() || existingAtom?.topic;
    const latestMonth = upsert.latest_month?.trim()
      || upsert.month?.trim()
      || existingAtom?.latest_month
      || existingAtom?.month
      || ts.month;
    const evolution = upsert.evolution?.trim() || existingAtom?.evolution;
    const keyEntities = upsert.key_entities && upsert.key_entities.length > 0
      ? upsert.key_entities.map((item) => item.trim()).filter(Boolean)
      : existingAtom?.key_entities;
    const confidence = upsert.confidence?.trim() || existingAtom?.confidence;
    const updatedAt = upsert.updated_at?.trim() || existingAtom?.updated_at || ts.iso;

    nextBuckets[targetCategory].push({
      id: atomId,
      category: targetCategory,
      ...(topic ? { topic } : {}),
      statement: primaryText,
      ...(parsedAtomsBefore.format === 'categories' || upsert.current_state
        ? { current_state: primaryText }
        : {}),
      ...(evolution ? { evolution } : {}),
      ...(keyEntities && keyEntities.length > 0 ? { key_entities: keyEntities } : {}),
      ...(confidence ? { confidence } : {}),
      ...(latestMonth ? { month: latestMonth, latest_month: latestMonth } : {}),
      updated_at: updatedAt,
    });
    atomsUpserted++;
  }
  const atomsMutated = atomsUpserted > 0 || atomsDeleted > 0;
  const hasAtomsAfter = hasAtomsBefore || atomsMutated;
  const afterAtomsRaw = atomsMutated
    ? serializeAtomsBuckets(nextBuckets, parsedAtomsBefore.format, parsedAtomsBefore.rootMeta)
    : beforeAtomsRaw;

  // 3. Apply capsules patch in memory
  let nextCapsules = parsedCapsulesBefore.capsules.map((cap) => ({ ...cap }));
  let capsulesDeleted = 0;
  if (patch.capsulesDelete.length > 0) {
    const deleteSet = new Set(patch.capsulesDelete);
    const beforeLen = nextCapsules.length;
    nextCapsules = nextCapsules.filter((cap) => !deleteSet.has(cap.id));
    capsulesDeleted = beforeLen - nextCapsules.length;
  }

  let capsulesUpserted = 0;
  for (const upsert of patch.capsulesUpsert) {
    const item: ProfileCapsule = {
      id: upsert.id.trim(),
      category: upsert.category.trim(),
      trigger: upsert.trigger.trim(),
      content: upsert.content.trim(),
      updated_at: upsert.updated_at?.trim() || ts.iso,
    };
    const existingIdx = nextCapsules.findIndex((c) => c.id === item.id);
    if (existingIdx >= 0) {
      nextCapsules[existingIdx] = item;
    } else {
      nextCapsules.push(item);
    }
    capsulesUpserted++;
  }
  const hasCapsulesAfter = hasCapsulesBefore || capsulesUpserted > 0 || capsulesDeleted > 0;
  const afterCapsulesRaw = hasCapsulesAfter
    ? `${JSON.stringify(nextCapsules, null, 2)}\n`
    : beforeCapsulesRaw;

  // 4. Determine inbox proposals to archive
  const hasPatchContentChanges =
    coreProfileChanged || atomsUpserted > 0 || atomsDeleted > 0 || capsulesUpserted > 0 || capsulesDeleted > 0;
  let consumedIds: Set<string>;
  if (patch.consumedProposalIds !== undefined) {
    consumedIds = new Set(patch.consumedProposalIds);
  } else if (archiveInbox && hasPatchContentChanges) {
    consumedIds = new Set(parsedInboxBefore.entries.map((entry) => entry.proposal_id));
  } else {
    consumedIds = new Set();
  }

  const remainingInbox = parsedInboxBefore.entries.filter(
    (entry) => !consumedIds.has(entry.proposal_id),
  );
  const inboxChanged = remainingInbox.length < parsedInboxBefore.entries.length;
  const hasArchiveBefore = fs.existsSync(inboxArchivedPath);
  const existingArchivedRaw = inboxChanged && hasArchiveBefore
    ? fs.readFileSync(inboxArchivedPath, 'utf8')
    : '';
  // A previous interrupted apply may have archived a proposal still present in the inbox.
  const archivedIds = new Set(
    parseInboxJsonl(existingArchivedRaw).entries.map((entry) => entry.proposal_id),
  );
  const toArchive = parsedInboxBefore.entries.filter(({ proposal_id }) => {
    if (!consumedIds.has(proposal_id) || archivedIds.has(proposal_id)) return false;
    archivedIds.add(proposal_id);
    return true;
  });
  const afterInboxRaw = remainingInbox.length > 0
    ? `${remainingInbox.map((entry) => JSON.stringify(entry)).join('\n')}\n`
    : '';

  // 5. Run full validation gate on simulated post-patch state
  const validation = validateBundle({
    coreProfileText: afterCore,
    hasCoreProfile: hasCoreAfter,
    capsules: nextCapsules,
    hasCapsules: hasCapsulesAfter,
    atoms: nextBuckets,
    inbox: remainingInbox,
  });

  // 6. Compute Unified Diffs
  const diffs: Record<string, string> = {};
  if (coreProfileChanged) {
    const d = buildUnifiedDiff(CORE_PROFILE_FILE, beforeCore, afterCore);
    if (d) diffs[CORE_PROFILE_FILE] = d;
  }
  if (hasCapsulesAfter && afterCapsulesRaw !== beforeCapsulesRaw) {
    const d = buildUnifiedDiff(CAPSULES_FILE, beforeCapsulesRaw, afterCapsulesRaw);
    if (d) diffs[CAPSULES_FILE] = d;
  }
  if (hasAtomsAfter && afterAtomsRaw !== beforeAtomsRaw) {
    const d = buildUnifiedDiff(ATOMS_FILE, beforeAtomsRaw, afterAtomsRaw);
    if (d) diffs[ATOMS_FILE] = d;
  }
  if (hasInboxBefore && afterInboxRaw !== beforeInboxRaw) {
    const d = buildUnifiedDiff(INBOX_FILE, beforeInboxRaw, afterInboxRaw);
    if (d) diffs[INBOX_FILE] = d;
  }
  const diff = Object.values(diffs).join('\n\n');

  const summary = {
    coreProfileChanged,
    atomsUpserted,
    atomsDeleted,
    capsulesUpserted,
    capsulesDeleted,
    inboxArchived: toArchive.length,
  };

  if (!validation.ok) {
    return {
      ok: false,
      dryRun,
      applied: false,
      archivedCount: 0,
      validation,
      diff,
      diffs,
      summary,
      error: validation.errors.map((e) => e.message).join('；'),
    };
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      applied: false,
      archivedCount: toArchive.length,
      validation,
      diff,
      diffs,
      summary,
    };
  }

  // 7. Backup old files to .snapshots/<timestamp>/ before atomic writes
  const changedFiles: Array<{ name: string; fullPath: string; existed: boolean; nextRaw: string }> = [];
  if (coreProfileChanged) {
    changedFiles.push({
      name: CORE_PROFILE_FILE,
      fullPath: corePath,
      existed: hasCoreBefore,
      nextRaw: afterCore,
    });
  }
  if (hasCapsulesAfter && afterCapsulesRaw !== beforeCapsulesRaw) {
    changedFiles.push({
      name: CAPSULES_FILE,
      fullPath: capsulesPath,
      existed: hasCapsulesBefore,
      nextRaw: afterCapsulesRaw,
    });
  }
  if (hasAtomsAfter && afterAtomsRaw !== beforeAtomsRaw) {
    changedFiles.push({
      name: ATOMS_FILE,
      fullPath: atomsPath,
      existed: hasAtomsBefore,
      nextRaw: afterAtomsRaw,
    });
  }
  if (toArchive.length > 0) {
    const archivePrefix =
      existingArchivedRaw.length > 0 && !existingArchivedRaw.endsWith('\n')
        ? `${existingArchivedRaw}\n`
        : existingArchivedRaw;
    const archivedLines = toArchive
      .map((entry) => JSON.stringify({ ...entry, archived_at: ts.iso }))
      .join('\n');
    changedFiles.push({
      name: INBOX_ARCHIVED_FILE,
      fullPath: inboxArchivedPath,
      existed: hasArchiveBefore,
      nextRaw: `${archivePrefix}${archivedLines}\n`,
    });
  }
  if (inboxChanged) {
    changedFiles.push({
      name: INBOX_FILE,
      fullPath: inboxPath,
      existed: true,
      nextRaw: afterInboxRaw,
    });
  }

  let snapshotDir: string | undefined;
  if (changedFiles.some((f) => f.existed)) {
    snapshotDir = path.join(paths.dir, '.snapshots', ts.compact);
    fs.mkdirSync(snapshotDir, { recursive: true });
    for (const file of changedFiles) {
      if (file.existed) {
        fs.copyFileSync(file.fullPath, path.join(snapshotDir, file.name));
      }
    }
    if (hasArchiveBefore && toArchive.length === 0) {
      fs.copyFileSync(inboxArchivedPath, path.join(snapshotDir, INBOX_ARCHIVED_FILE));
    }
    writeFileAtomic(
      path.join(snapshotDir, 'meta.json'),
      JSON.stringify({ reason: 'apply_patch', created_at: ts.iso, summary }, null, 2),
    );
  }

  // Stage every write before replacing any live file. Only undo successful renames.
  const staged = changedFiles.map((file) => ({ ...file, tmpPath: temporaryFilePath(file.fullPath) }));
  const committed: typeof staged = [];
  try {
    for (const file of staged) fs.writeFileSync(file.tmpPath, file.nextRaw, 'utf8');
    for (const file of staged) {
      fs.renameSync(file.tmpPath, file.fullPath);
      committed.push(file);
    }
  } catch (err) {
    const rollbackErrors: unknown[] = [];
    for (const file of committed.reverse()) {
      try {
        if (file.existed) {
          fs.copyFileSync(path.join(snapshotDir!, file.name), file.tmpPath);
          fs.renameSync(file.tmpPath, file.fullPath);
        } else {
          fs.unlinkSync(file.fullPath);
        }
      } catch (rollbackErr) {
        rollbackErrors.push(rollbackErr);
      }
    }
    for (const file of staged) {
      try {
        fs.rmSync(file.tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError([err, ...rollbackErrors], '记忆补丁写入失败，部分文件未能回滚', { cause: err });
    }
    throw err;
  } finally {
    invalidateCacheForDir(paths.dir);
  }

  return {
    ok: true,
    dryRun: false,
    applied: true,
    ...(snapshotDir ? { snapshotDir } : {}),
    archivedCount: toArchive.length,
    validation,
    diff,
    diffs,
    summary,
  };
}
