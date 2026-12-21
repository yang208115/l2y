import type {
  ApplyProfileMemoryPatchInput,
  ProfileAtom,
  ProfileAtomCategory,
  ProfileCapsule,
  ProfileMemoryProposal,
} from '@l2y/shared';
import { formatUtcPlus8Timestamp } from './privacy-diff.js';
import {
  ATOM_CATEGORIES,
  type AtomsFileFormat,
  type NormalizedPatch,
  type ParsedAtomsData,
  type ParsedCapsulesData,
  type ParsedInboxData,
} from './types.js';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function emptyAtomBuckets(): Record<ProfileAtomCategory, ProfileAtom[]> {
  return { fact: [], preference: [], project: [], style: [] };
}

function cloneAtomItem(item: ProfileAtom): ProfileAtom {
  return {
    ...item,
    ...(item.key_entities ? { key_entities: [...item.key_entities] } : {}),
  };
}

export function cloneAtomBuckets(
  source: Record<ProfileAtomCategory, ProfileAtom[]>,
): Record<ProfileAtomCategory, ProfileAtom[]> {
  return {
    fact: source.fact.map(cloneAtomItem),
    preference: source.preference.map(cloneAtomItem),
    project: source.project.map(cloneAtomItem),
    style: source.style.map(cloneAtomItem),
  };
}

function normalizeAtomItem(
  raw: unknown,
  fallbackCategory?: ProfileAtomCategory,
): ProfileAtom | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const currentState = typeof raw.current_state === 'string' ? raw.current_state.trim() : '';
  const statementField = typeof raw.statement === 'string'
    ? raw.statement.trim()
    : typeof raw.content === 'string'
      ? raw.content.trim()
      : '';
  const statement = currentState || statementField;
  if (!id || !statement) return null;

  const rawCategory = typeof raw.category === 'string' ? raw.category.trim() : '';
  const category = ATOM_CATEGORIES.includes(rawCategory as ProfileAtomCategory)
    ? (rawCategory as ProfileAtomCategory)
    : fallbackCategory;

  const rawMonth = typeof raw.latest_month === 'string' && raw.latest_month.trim()
    ? raw.latest_month.trim()
    : typeof raw.month === 'string' && raw.month.trim()
      ? raw.month.trim()
      : undefined;

  const keyEntities = Array.isArray(raw.key_entities)
    ? raw.key_entities
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean)
    : undefined;

  return {
    id,
    ...(category ? { category } : {}),
    ...(typeof raw.topic === 'string' && raw.topic.trim() ? { topic: raw.topic.trim() } : {}),
    statement,
    ...(currentState ? { current_state: currentState } : {}),
    ...(typeof raw.evolution === 'string' && raw.evolution.trim()
      ? { evolution: raw.evolution.trim() }
      : {}),
    ...(keyEntities && keyEntities.length > 0 ? { key_entities: keyEntities } : {}),
    ...(typeof raw.confidence === 'string' && raw.confidence.trim()
      ? { confidence: raw.confidence.trim() }
      : {}),
    ...(typeof raw.latest_month === 'string' && raw.latest_month.trim()
      ? { latest_month: raw.latest_month.trim() }
      : {}),
    ...(rawMonth ? { month: rawMonth } : {}),
    ...(typeof raw.updated_at === 'string' && raw.updated_at.trim()
      ? { updated_at: raw.updated_at.trim() }
      : {}),
    ...(typeof raw.source === 'string' && raw.source.trim() ? { source: raw.source.trim() } : {}),
  };
}

export function parseAtomsJson(rawText: string): ParsedAtomsData {
  try {
    const parsed: unknown = JSON.parse(rawText);
    const buckets = emptyAtomBuckets();
    let format: AtomsFileFormat = 'root';
    let rootMeta: Record<string, unknown> | undefined;

    let sourceObj: Record<string, unknown> | undefined;
    if (isRecord(parsed)) {
      if (isRecord(parsed.categories)) {
        format = 'categories';
        sourceObj = parsed.categories;
        const meta: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(parsed)) {
          if (key !== 'categories') meta[key] = val;
        }
        rootMeta = meta;
      } else if (isRecord(parsed.atoms)) {
        format = 'atoms';
        sourceObj = parsed.atoms;
        const meta: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(parsed)) {
          if (key !== 'atoms') meta[key] = val;
        }
        rootMeta = meta;
      } else {
        sourceObj = parsed;
      }
    }

    if (sourceObj) {
      for (const category of ATOM_CATEGORIES) {
        const list = sourceObj[category];
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          const normalized = normalizeAtomItem(item, category);
          if (normalized) buckets[category].push(normalized);
        }
      }
      return { buckets, format, ...(rootMeta ? { rootMeta } : {}) };
    }

    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const normalized = normalizeAtomItem(item, 'fact');
        if (normalized) {
          const cat = normalized.category ?? 'fact';
          buckets[cat].push(normalized);
        }
      }
      return { buckets, format: 'root' };
    }

    return {
      buckets,
      format: 'root',
      parseError: 'atoms_reduced.json 根节点必须为对象或数组',
    };
  } catch (err) {
    return {
      buckets: emptyAtomBuckets(),
      format: 'root',
      parseError: err instanceof Error ? err.message : 'atoms_reduced.json JSON 解析失败',
    };
  }
}

function serializeAtomForCategoriesFormat(atom: ProfileAtom): Record<string, unknown> {
  const latestMonth = atom.latest_month ?? atom.month;
  const currentState = atom.current_state ?? atom.statement;
  return {
    ...(atom.confidence ? { confidence: atom.confidence } : {}),
    current_state: currentState,
    ...(atom.evolution ? { evolution: atom.evolution } : {}),
    id: atom.id,
    ...(atom.key_entities ? { key_entities: atom.key_entities } : {}),
    ...(latestMonth ? { latest_month: latestMonth } : {}),
    ...(atom.topic ? { topic: atom.topic } : {}),
    ...(atom.updated_at ? { updated_at: atom.updated_at } : {}),
    ...(atom.source ? { source: atom.source } : {}),
  };
}

export function serializeAtomsBuckets(
  buckets: Record<ProfileAtomCategory, ProfileAtom[]>,
  format: AtomsFileFormat,
  rootMeta?: Record<string, unknown>,
): string {
  if (format === 'categories') {
    const reducedCounts = {
      fact: buckets.fact.length,
      preference: buckets.preference.length,
      project: buckets.project.length,
      style: buckets.style.length,
    };
    const reducedTotal =
      reducedCounts.fact + reducedCounts.preference + reducedCounts.project + reducedCounts.style;
    const categories = {
      fact: buckets.fact.map(serializeAtomForCategoriesFormat),
      preference: buckets.preference.map(serializeAtomForCategoriesFormat),
      project: buckets.project.map(serializeAtomForCategoriesFormat),
      style: buckets.style.map(serializeAtomForCategoriesFormat),
    };
    const payload: Record<string, unknown> = {
      ...(rootMeta ?? {}),
      reduced_counts: reducedCounts,
      reduced_total: reducedTotal,
      categories,
    };
    return `${JSON.stringify(payload, null, 2)}\n`;
  }

  if (format === 'atoms') {
    const payload: Record<string, unknown> = {
      ...(rootMeta ?? {}),
      atoms: buckets,
    };
    return `${JSON.stringify(payload, null, 2)}\n`;
  }

  return `${JSON.stringify(buckets, null, 2)}\n`;
}

export function parseCapsulesJson(rawText: string): ParsedCapsulesData {
  try {
    const parsed: unknown = JSON.parse(rawText);
    const items: unknown[] | undefined = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.capsules)
        ? parsed.capsules
        : undefined;
    if (!items) {
      return { capsules: [], parseError: 'capsules.json 必须为数组或包含 capsules 数组' };
    }

    const capsules: ProfileCapsule[] = [];
    for (const item of items) {
      if (!isRecord(item)) continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      const category = typeof item.category === 'string' ? item.category.trim() : 'general';
      const trigger = typeof item.trigger === 'string' ? item.trigger.trim() : '';
      const content = typeof item.content === 'string' ? item.content.trim() : '';
      const updatedAt = typeof item.updated_at === 'string' ? item.updated_at.trim() : '';
      if (!id && !content && !trigger) continue;
      capsules.push({
        id: id || `capsule-${capsules.length + 1}`,
        category: category || 'general',
        trigger,
        content,
        updated_at: updatedAt,
      });
    }
    return { capsules };
  } catch (err) {
    return {
      capsules: [],
      parseError: err instanceof Error ? err.message : 'capsules.json JSON 解析失败',
    };
  }
}

export function parseInboxJsonl(rawText: string): ParsedInboxData {
  const entries: ProfileMemoryProposal[] = [];
  const lines = rawText.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx].trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) {
        return { entries, parseError: `inbox.jsonl 第 ${idx + 1} 行不是合法 JSON 对象` };
      }
      const proposalId = typeof parsed.proposal_id === 'string' ? parsed.proposal_id.trim() : '';
      const createdAt = typeof parsed.created_at === 'string' ? parsed.created_at.trim() : '';
      const month = typeof parsed.month === 'string' ? parsed.month.trim() : '';
      const rawCat = typeof parsed.category === 'string' ? parsed.category.trim() : 'fact';
      const category: ProfileAtomCategory = ATOM_CATEGORIES.includes(rawCat as ProfileAtomCategory)
        ? (rawCat as ProfileAtomCategory)
        : 'fact';
      const topic = typeof parsed.topic === 'string' ? parsed.topic.trim() : '';
      const statement = typeof parsed.statement === 'string' ? parsed.statement.trim() : '';
      if (!proposalId || !statement) continue;
      entries.push({
        proposal_id: proposalId,
        created_at: createdAt || formatUtcPlus8Timestamp().iso,
        month: /^\d{4}-\d{2}$/.test(month) ? month : formatUtcPlus8Timestamp().month,
        category,
        topic: topic || 'general',
        statement,
        ...(typeof parsed.target_capsule_id === 'string' && parsed.target_capsule_id.trim()
          ? { target_capsule_id: parsed.target_capsule_id.trim() }
          : {}),
        ...(typeof parsed.source === 'string' && parsed.source.trim()
          ? { source: parsed.source.trim() }
          : {}),
        ...(typeof parsed.archived_at === 'string' && parsed.archived_at.trim()
          ? { archived_at: parsed.archived_at.trim() }
          : {}),
      });
    } catch (err) {
      return {
        entries,
        parseError: `inbox.jsonl 第 ${idx + 1} 行解析失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { entries };
}

export function collectStringsFromJson(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length >= 2) out.add(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringsFromJson(item, out);
    return;
  }
  if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      const key = k.trim();
      if (key.length >= 2) out.add(key);
      collectStringsFromJson(v, out);
    }
  }
}

export function normalizePatchInput(input: ApplyProfileMemoryPatchInput): NormalizedPatch {
  const nested = input.patch;
  return {
    atomsUpsert: nested?.atoms_upsert ?? input.atoms_upsert ?? [],
    atomsDelete: nested?.atoms_delete ?? input.atoms_delete ?? [],
    capsulesUpsert: nested?.capsules_upsert ?? input.capsules_upsert ?? [],
    capsulesDelete: nested?.capsules_delete ?? input.capsules_delete ?? [],
    coreProfileMarkdown: nested?.core_profile_markdown ?? input.core_profile_markdown,
    consumedProposalIds: nested?.consumed_proposal_ids ?? input.consumed_proposal_ids,
  };
}
