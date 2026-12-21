import type {
  ProfileAtom,
  ProfileAtomCategory,
  ProfileBundleValidation,
  ProfileCapsule,
  ProfileMemoryProposal,
  ProfileValidationIssue,
} from '@l2y/shared';
import { countChars, scanPrivacyAndSecrets } from './privacy-diff.js';
import {
  ATOM_CATEGORIES,
  ATOMS_FILE,
  CAPSULES_FILE,
  CORE_PROFILE_FILE,
  INBOX_FILE,
  PROFILE_CAPSULE_CONTENT_MAX_CHARS,
  PROFILE_CAPSULE_CONTENT_MIN_CHARS,
  PROFILE_CAPSULES_MAX,
  PROFILE_CAPSULES_MIN,
  PROFILE_EXCLUSION_MARKER_RE,
  PROFILE_L0_MAX_CHARS,
  PROFILE_L0_MIN_CHARS,
} from './types.js';

export function validateProfileBundleData(params: {
  coreText: string;
  hasCore: boolean;
  capsules: readonly ProfileCapsule[];
  hasCapsules: boolean;
  capsulesParseError?: string;
  atoms: Record<ProfileAtomCategory, ProfileAtom[]>;
  atomsParseError?: string;
  inbox: readonly ProfileMemoryProposal[];
  inboxParseError?: string;
  localTerms: readonly string[];
}): ProfileBundleValidation {
  const {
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
  } = params;

  const errors: ProfileValidationIssue[] = [];
  const warnings: ProfileValidationIssue[] = [];

  if (capsulesParseError) {
    errors.push({
      code: 'CAPSULES_PARSE_ERROR',
      severity: 'error',
      field: CAPSULES_FILE,
      message: capsulesParseError,
    });
  }
  if (atomsParseError) {
    errors.push({
      code: 'ATOMS_PARSE_ERROR',
      severity: 'error',
      field: ATOMS_FILE,
      message: atomsParseError,
    });
  }
  if (inboxParseError) {
    errors.push({
      code: 'INBOX_PARSE_ERROR',
      severity: 'error',
      field: INBOX_FILE,
      message: inboxParseError,
    });
  }

  if (!hasCore) {
    warnings.push({
      code: 'CORE_PROFILE_MISSING',
      severity: 'warning',
      field: CORE_PROFILE_FILE,
      message: '未检测到 core_profile.md（L0 静态画像未注入）',
    });
  } else {
    const coreChars = countChars(coreText);
    if (coreChars < PROFILE_L0_MIN_CHARS || coreChars > PROFILE_L0_MAX_CHARS) {
      errors.push({
        code: 'CORE_PROFILE_LENGTH',
        severity: 'error',
        field: CORE_PROFILE_FILE,
        message: `L0 画像字数 (${coreChars}) 必须介于 ${PROFILE_L0_MIN_CHARS} ~ ${PROFILE_L0_MAX_CHARS} 字符之间`,
      });
    }
    const scan = scanPrivacyAndSecrets(coreText, localTerms);
    if (!scan.clean) {
      errors.push({
        code: 'PRIVACY_OR_SECRET_LEAK',
        severity: 'error',
        field: CORE_PROFILE_FILE,
        message: `core_profile.md 触发隐私/密钥拦截: ${scan.violations.map((v) => v.label).join('、')}`,
      });
    }
  }

  if (!hasCapsules) {
    warnings.push({
      code: 'CAPSULES_MISSING',
      severity: 'warning',
      field: CAPSULES_FILE,
      message: '未检测到 capsules.json（L1 前置路由未激活）',
    });
  } else if (!capsulesParseError) {
    if (capsules.length < PROFILE_CAPSULES_MIN || capsules.length > PROFILE_CAPSULES_MAX) {
      errors.push({
        code: 'CAPSULES_COUNT',
        severity: 'error',
        field: CAPSULES_FILE,
        message: `L1 胶囊数量 (${capsules.length}) 必须介于 ${PROFILE_CAPSULES_MIN} ~ ${PROFILE_CAPSULES_MAX} 颗之间`,
      });
    }
    const seenIds = new Set<string>();
    for (const cap of capsules) {
      if (!cap.id.trim()) {
        errors.push({
          code: 'CAPSULE_EMPTY_ID',
          severity: 'error',
          field: CAPSULES_FILE,
          message: '存在缺少 id 的记忆胶囊',
        });
      } else if (seenIds.has(cap.id)) {
        errors.push({
          code: 'CAPSULE_DUPLICATE_ID',
          severity: 'error',
          field: `${CAPSULES_FILE}#${cap.id}`,
          message: `胶囊 id "${cap.id}" 重复`,
        });
      } else {
        seenIds.add(cap.id);
      }

      const contentChars = countChars(cap.content);
      if (
        contentChars < PROFILE_CAPSULE_CONTENT_MIN_CHARS
        || contentChars > PROFILE_CAPSULE_CONTENT_MAX_CHARS
      ) {
        errors.push({
          code: 'CAPSULE_CONTENT_LENGTH',
          severity: 'error',
          field: `${CAPSULES_FILE}#${cap.id}`,
          message: `胶囊 "${cap.id}" 正文字数 (${contentChars}) 必须介于 ${PROFILE_CAPSULE_CONTENT_MIN_CHARS} ~ ${PROFILE_CAPSULE_CONTENT_MAX_CHARS} 字符之间`,
        });
      }

      if (!cap.trigger.trim() || !PROFILE_EXCLUSION_MARKER_RE.test(cap.trigger)) {
        errors.push({
          code: 'CAPSULE_TRIGGER_EXCLUSION_MISSING',
          severity: 'error',
          field: `${CAPSULES_FILE}#${cap.id}`,
          message: `胶囊 "${cap.id}" 的 trigger 必须包含“排除：…”等明确负向边界`,
        });
      }

      const capScan = scanPrivacyAndSecrets(`${cap.trigger}\n${cap.content}`, localTerms);
      if (!capScan.clean) {
        errors.push({
          code: 'PRIVACY_OR_SECRET_LEAK',
          severity: 'error',
          field: `${CAPSULES_FILE}#${cap.id}`,
          message: `胶囊 "${cap.id}" 触发隐私/密钥拦截: ${capScan.violations.map((v) => v.label).join('、')}`,
        });
      }
    }
  }

  for (const category of ATOM_CATEGORIES) {
    for (const atom of atoms[category]) {
      const textParts = [
        atom.topic,
        atom.statement,
        atom.current_state && atom.current_state !== atom.statement ? atom.current_state : undefined,
        atom.evolution,
        ...(atom.key_entities ?? []),
      ].filter((part): part is string => Boolean(part));
      const atomScan = scanPrivacyAndSecrets(
        textParts.join('\n'),
        localTerms,
      );
      if (!atomScan.clean) {
        errors.push({
          code: 'PRIVACY_OR_SECRET_LEAK',
          severity: 'error',
          field: `${ATOMS_FILE}#${atom.id}`,
          message: `原子记忆 "${atom.id}" 触发隐私/密钥拦截: ${atomScan.violations.map((v) => v.label).join('、')}`,
        });
      }
    }
  }

  for (const proposal of inbox) {
    const inboxScan = scanPrivacyAndSecrets(
      `${proposal.topic}\n${proposal.statement}\n${proposal.target_capsule_id ?? ''}`,
      localTerms,
    );
    if (!inboxScan.clean) {
      errors.push({
        code: 'PRIVACY_OR_SECRET_LEAK',
        severity: 'error',
        field: `${INBOX_FILE}#${proposal.proposal_id}`,
        message: `待合并提案 "${proposal.proposal_id}" 触发隐私/密钥拦截: ${inboxScan.violations.map((v) => v.label).join('、')}`,
      });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}
