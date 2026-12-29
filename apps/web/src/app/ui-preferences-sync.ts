import type {
  UiPreferences,
  UpdateUiPreferencesInput,
} from '@l2y/shared';
import { getUiPreferences, updateUiPreferences } from '../api/settings.js';

export const STASH_DRAFT_PREFIX = 'l2y.draft.';
const PENDING_DRAFT_PREFIX = 'l2y.pendingDraft.';
type DraftPatch = NonNullable<UpdateUiPreferencesInput['stashedDrafts']>;

export type UiPreferenceScalarKey = 'colorScheme' | 'soundEnabled' | 'pets';
export type UiPreferenceMapKey = 'collapsedWorkspaces' | 'agentBySession' | 'stashedDrafts';

export interface DirtyUiPreferenceState {
  scalars: ReadonlySet<UiPreferenceScalarKey>;
  maps: Record<UiPreferenceMapKey, ReadonlySet<string>>;
}

export interface UiPreferencesHydrationHandlers {
  readLocal: () => UiPreferences;
  applyColorScheme: (next: NonNullable<UiPreferences['colorScheme']>) => void;
  applySoundEnabled: (next: NonNullable<UiPreferences['soundEnabled']>) => void;
  applyPets: (next: NonNullable<UiPreferences['pets']>) => void;
  applyCollapsedWorkspaces: (
    serverMap: Record<string, boolean>,
    dirtyKeys: ReadonlySet<string>,
  ) => void;
  applyAgentBySession: (
    serverMap: NonNullable<UiPreferences['agentBySession']>,
    dirtyKeys: ReadonlySet<string>,
  ) => void;
  applyStashedDrafts: (
    serverMap: Record<string, string>,
    dirtyKeys: ReadonlySet<string>,
  ) => void;
}

export function reconcileUiPreferencesHydration(
  server: UiPreferences,
  local: UiPreferences,
  dirty: DirtyUiPreferenceState,
): { apply: UiPreferences; seed: UpdateUiPreferencesInput } {
  const apply: UiPreferences = {};
  const seed: UpdateUiPreferencesInput = {};

  if (server.colorScheme !== undefined) {
    if (!dirty.scalars.has('colorScheme')) {
      apply.colorScheme = server.colorScheme;
    }
  } else if (local.colorScheme !== undefined) {
    seed.colorScheme = local.colorScheme;
  }

  if (server.soundEnabled !== undefined) {
    if (!dirty.scalars.has('soundEnabled')) {
      apply.soundEnabled = server.soundEnabled;
    }
  } else if (local.soundEnabled !== undefined) {
    seed.soundEnabled = local.soundEnabled;
  }

  if (server.pets !== undefined) {
    if (!dirty.scalars.has('pets')) {
      apply.pets = server.pets;
    }
  } else if (local.pets !== undefined) {
    seed.pets = local.pets;
  }

  if (server.collapsedWorkspaces !== undefined) {
    const filtered: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(server.collapsedWorkspaces)) {
      if (!dirty.maps.collapsedWorkspaces.has(k)) {
        filtered[k] = v;
      }
    }
    apply.collapsedWorkspaces = filtered;
  } else if (local.collapsedWorkspaces && Object.keys(local.collapsedWorkspaces).length > 0) {
    seed.collapsedWorkspaces = { ...local.collapsedWorkspaces };
  }

  if (server.agentBySession !== undefined) {
    const filtered: NonNullable<UiPreferences['agentBySession']> = {};
    for (const [k, v] of Object.entries(server.agentBySession)) {
      if (!dirty.maps.agentBySession.has(k)) {
        filtered[k] = v;
      }
    }
    apply.agentBySession = filtered;
  } else if (local.agentBySession && Object.keys(local.agentBySession).length > 0) {
    seed.agentBySession = { ...local.agentBySession };
  }

  if (server.stashedDrafts !== undefined) {
    const filtered: Record<string, string> = {};
    for (const [k, v] of Object.entries(server.stashedDrafts)) {
      if (!dirty.maps.stashedDrafts.has(k)) {
        filtered[k] = v;
      }
    }
    apply.stashedDrafts = filtered;
  } else if (local.stashedDrafts) {
    const unsynced = Object.entries(local.stashedDrafts).filter(
      ([key]) => !dirty.maps.stashedDrafts.has(key),
    );
    if (unsynced.length) seed.stashedDrafts = Object.fromEntries(unsynced);
  }

  return { apply, seed };
}

const dirtyScalars = new Set<UiPreferenceScalarKey>();
const dirtyMaps: Record<UiPreferenceMapKey, Set<string>> = {
  collapsedWorkspaces: new Set<string>(),
  agentBySession: new Set<string>(),
  stashedDrafts: new Set<string>(),
};

let pendingPatch: UpdateUiPreferencesInput | null = null;
let flushing = false;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let retryDelayMs = 1000;

// Draft text already lives in localStorage. Keep a separate marker even for deletions.
function markPendingDrafts(drafts: DraftPatch): void {
  for (const [id, value] of Object.entries(drafts)) {
    dirtyMaps.stashedDrafts.add(id);
    try {
      localStorage.setItem(PENDING_DRAFT_PREFIX + id, value === null ? 'delete' : 'save');
    } catch {
      // The in-memory queue still works when browser storage is unavailable.
    }
  }
}

function restorePendingDrafts(): void {
  const drafts: DraftPatch = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(PENDING_DRAFT_PREFIX)) continue;
      const id = key.slice(PENDING_DRAFT_PREFIX.length);
      if (!id || dirtyMaps.stashedDrafts.has(id)) continue;
      const value = localStorage.getItem(STASH_DRAFT_PREFIX + id);
      if (value !== null || localStorage.getItem(key) === 'delete') {
        drafts[id] = value;
      }
    }
  } catch {
    // Storage may be disabled.
  }
  if (Object.keys(drafts).length) queueUiPreferencesPatch({ stashedDrafts: drafts });
}

function acknowledgeDrafts(drafts: DraftPatch): void {
  try {
    for (const [id, value] of Object.entries(drafts)) {
      // A newer edit may have landed while this request was in flight.
      if (localStorage.getItem(STASH_DRAFT_PREFIX + id) === value) {
        localStorage.removeItem(PENDING_DRAFT_PREFIX + id);
      }
    }
  } catch {
    // Replaying an acknowledged save or deletion is idempotent.
  }
}

function mergePatch(
  base: UpdateUiPreferencesInput,
  incoming: UpdateUiPreferencesInput,
): UpdateUiPreferencesInput {
  const next: UpdateUiPreferencesInput = { ...base };
  if (incoming.colorScheme !== undefined) next.colorScheme = incoming.colorScheme;
  if (incoming.soundEnabled !== undefined) next.soundEnabled = incoming.soundEnabled;
  if (incoming.pets !== undefined) next.pets = incoming.pets;
  if (incoming.collapsedWorkspaces !== undefined) {
    next.collapsedWorkspaces = {
      ...(base.collapsedWorkspaces ?? {}),
      ...incoming.collapsedWorkspaces,
    };
  }
  if (incoming.agentBySession !== undefined) {
    next.agentBySession = {
      ...(base.agentBySession ?? {}),
      ...incoming.agentBySession,
    };
  }
  if (incoming.stashedDrafts !== undefined) {
    next.stashedDrafts = {
      ...(base.stashedDrafts ?? {}),
      ...incoming.stashedDrafts,
    };
  }
  return next;
}

async function flushPatchQueue(): Promise<void> {
  if (flushing) return;
  if (retryTimer !== undefined) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    window.removeEventListener('online', flushPatchQueue);
  }
  flushing = true;
  try {
    while (pendingPatch) {
      const batch = pendingPatch;
      pendingPatch = null;
      try {
        await updateUiPreferences(batch);
        if (batch.stashedDrafts) acknowledgeDrafts(batch.stashedDrafts);
        retryDelayMs = 1000;
      } catch (error) {
        // A rejected payload must not indefinitely block later, valid edits.
        const status = (error as { status?: number })?.status;
        if (status === 400 || status === 413) continue;
        pendingPatch = mergePatch(batch, pendingPatch ?? {});
        window.addEventListener('online', flushPatchQueue, { once: true });
        retryTimer = setTimeout(flushPatchQueue, retryDelayMs);
        retryDelayMs = Math.min(60_000, retryDelayMs * 2);
        return;
      }
    }
  } finally {
    flushing = false;
  }
}

export function queueUiPreferencesPatch(patch: UpdateUiPreferencesInput): void {
  if (typeof window === 'undefined') return;
  if (patch.colorScheme !== undefined) dirtyScalars.add('colorScheme');
  if (patch.soundEnabled !== undefined) dirtyScalars.add('soundEnabled');
  if (patch.pets !== undefined) dirtyScalars.add('pets');
  if (patch.collapsedWorkspaces) {
    for (const k of Object.keys(patch.collapsedWorkspaces)) {
      dirtyMaps.collapsedWorkspaces.add(k);
    }
  }
  if (patch.agentBySession) {
    for (const k of Object.keys(patch.agentBySession)) {
      dirtyMaps.agentBySession.add(k);
    }
  }
  if (patch.stashedDrafts) markPendingDrafts(patch.stashedDrafts);
  pendingPatch = pendingPatch ? mergePatch(pendingPatch, patch) : mergePatch({}, patch);
  void flushPatchQueue();
}

export async function hydrateUiPreferences(
  handlers: UiPreferencesHydrationHandlers,
): Promise<void> {
  if (typeof window === 'undefined') return;
  let server: UiPreferences;
  try {
    server = await getUiPreferences();
  } catch {
    return;
  } finally {
    // Read the server snapshot before replay so an empty server can still be seeded.
    // Schedule retries even when this first GET failed offline.
    restorePendingDrafts();
  }

  const local = handlers.readLocal();
  const { apply, seed } = reconcileUiPreferencesHydration(server, local, {
    scalars: dirtyScalars,
    maps: dirtyMaps,
  });

  if (apply.colorScheme !== undefined) {
    handlers.applyColorScheme(apply.colorScheme);
  }
  if (apply.soundEnabled !== undefined) {
    handlers.applySoundEnabled(apply.soundEnabled);
  }
  if (apply.pets !== undefined) {
    handlers.applyPets(apply.pets);
  }
  if (apply.collapsedWorkspaces !== undefined) {
    handlers.applyCollapsedWorkspaces(apply.collapsedWorkspaces, dirtyMaps.collapsedWorkspaces);
  }
  if (apply.agentBySession !== undefined) {
    handlers.applyAgentBySession(apply.agentBySession, dirtyMaps.agentBySession);
  }
  if (apply.stashedDrafts !== undefined) {
    handlers.applyStashedDrafts(apply.stashedDrafts, dirtyMaps.stashedDrafts);
  }

  if (Object.keys(seed).length > 0) {
    queueUiPreferencesPatch(seed);
  }
}
