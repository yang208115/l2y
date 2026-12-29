import type { Room } from '@l2y/shared';
import { rootRouteId, type HistoryState } from '@tanstack/react-router';
import type { SettingsTab } from '../components/settings/types.js';
import type { AppRouter } from './route-tree.js';
import { parsePluginRoomParam } from './search.js';
import { parseSettingsUrlTab, settingsTabToUrl, type SettingsUrlTab } from './settings.js';

export type ActiveAppView = 'chat' | 'plugin-console' | 'usage' | 'not-found';
export type RoomsLoadState = 'loading' | 'ready' | 'error';
export type ChatRouteViewState = 'ready' | 'loading' | 'error' | 'not_found';
export type PluginSourceRoomState = 'none' | 'loading' | 'found' | 'missing' | 'error';

export interface AppHistoryState {
  draftWorkspacePath?: string;
  draftToken?: string;
  settingsOpenedInApp?: boolean;
}

export type NavigationIdentity =
  | { kind: 'draft'; draftWorkspacePath: string; draftToken: string }
  | { kind: 'room'; roomId: string }
  | { kind: 'plugin-console'; pluginId?: string; roomId?: string }
  | { kind: 'usage'; roomId?: string }
  | { kind: 'other'; pathname: string };

export type RoomDeletionTarget =
  | { kind: 'room'; roomId: string }
  | { kind: 'draft'; workspacePath: string }
  | null;

interface RouteSnapshot {
  kind: 'draft' | 'room' | 'plugins' | 'plugin-detail' | 'usage' | 'not-found';
  pathname: string;
  hash: string;
  searchStr: string;
  settings?: SettingsUrlTab;
  roomId?: string;
  pluginId?: string;
  pluginRoomId?: string;
  usageRoomId?: string;
  draftWorkspacePath: string;
  draftToken: string;
  settingsOpenedInApp: boolean;
  tsrIndex: number;
}

const INITIAL_DRAFT_TOKEN = '__initial__';
export const CONSUMED_DRAFTS_STORAGE_KEY = 'l2y.consumedDrafts.v1';
export const CONSUMED_DRAFTS_MAX_ENTRIES = 64;
export const CONSUMED_DRAFTS_TTL_MS = 24 * 60 * 60 * 1000;

export interface KeyValueStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export interface ConsumedDraftsStoreOptions {
  storage?: KeyValueStorage | null;
  now?: () => number;
  maxEntries?: number;
  ttlMs?: number;
}

export interface ConsumedDraftsStore {
  getConsumedRoom: (token: string) => string | undefined;
  markConsumed: (token: string, roomId: string) => void;
  clearConsumedToken: (token: string) => void;
  isRoomDeleted: (roomId: string) => boolean;
  markRoomDeleted: (roomId: string) => void;
}

interface PersistedConsumedEntry {
  token: string;
  roomId: string;
  at: number;
}

interface PersistedDeletedEntry {
  roomId: string;
  at: number;
}

function getDefaultSessionStorage(): KeyValueStorage | null {
  try {
    return typeof globalThis.sessionStorage === 'object' && globalThis.sessionStorage
      ? globalThis.sessionStorage
      : null;
  } catch {
    return null;
  }
}

export function createConsumedDraftsStore(
  options?: ConsumedDraftsStoreOptions,
): ConsumedDraftsStore {
  const storage = options?.storage === undefined ? getDefaultSessionStorage() : options.storage;
  const now = options?.now ?? Date.now;
  const maxEntries = options?.maxEntries ?? CONSUMED_DRAFTS_MAX_ENTRIES;
  const ttlMs = options?.ttlMs ?? CONSUMED_DRAFTS_TTL_MS;

  const consumed = new Map<string, { roomId: string; at: number }>();
  const deleted = new Map<string, number>();

  function pruneAndSort<T extends { at: number }>(entries: T[], currentTime: number): T[] {
    return entries
      .filter((item) => Number.isFinite(item.at) && currentTime - item.at <= ttlMs)
      .sort((a, b) => b.at - a.at)
      .slice(0, maxEntries);
  }

  function load(): void {
    if (!storage) return;
    try {
      const raw = storage.getItem(CONSUMED_DRAFTS_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as {
        consumed?: unknown;
        deleted?: unknown;
      };
      const currentTime = now();
      if (Array.isArray(parsed?.consumed)) {
        const valid = parsed.consumed.filter(
          (item): item is PersistedConsumedEntry =>
            typeof item === 'object' &&
            item !== null &&
            typeof (item as PersistedConsumedEntry).token === 'string' &&
            typeof (item as PersistedConsumedEntry).roomId === 'string' &&
            typeof (item as PersistedConsumedEntry).at === 'number',
        );
        for (const item of pruneAndSort(valid, currentTime)) {
          consumed.set(item.token, { roomId: item.roomId, at: item.at });
        }
      }
      if (Array.isArray(parsed?.deleted)) {
        const valid = parsed.deleted.filter(
          (item): item is PersistedDeletedEntry =>
            typeof item === 'object' &&
            item !== null &&
            typeof (item as PersistedDeletedEntry).roomId === 'string' &&
            typeof (item as PersistedDeletedEntry).at === 'number',
        );
        for (const item of pruneAndSort(valid, currentTime)) {
          deleted.set(item.roomId, item.at);
        }
      }
    } catch {
      // Ignore storage access or malformed JSON errors.
    }
  }

  function persist(): void {
    const currentTime = now();
    const consumedList = pruneAndSort(
      Array.from(consumed.entries()).map(([token, entry]) => ({
        token,
        roomId: entry.roomId,
        at: entry.at,
      })),
      currentTime,
    );
    consumed.clear();
    for (const item of consumedList) {
      consumed.set(item.token, { roomId: item.roomId, at: item.at });
    }

    const deletedList = pruneAndSort(
      Array.from(deleted.entries()).map(([roomId, at]) => ({ roomId, at })),
      currentTime,
    );
    deleted.clear();
    for (const item of deletedList) {
      deleted.set(item.roomId, item.at);
    }

    if (!storage) return;
    try {
      storage.setItem(
        CONSUMED_DRAFTS_STORAGE_KEY,
        JSON.stringify({ consumed: consumedList, deleted: deletedList }),
      );
    } catch {
      // Ignore quota or restricted storage errors.
    }
  }

  load();

  return {
    getConsumedRoom(token) {
      const entry = consumed.get(token);
      if (!entry) return undefined;
      if (now() - entry.at > ttlMs) {
        consumed.delete(token);
        persist();
        return undefined;
      }
      return entry.roomId;
    },

    markConsumed(token, roomId) {
      const currentTime = now();
      consumed.set(token, { roomId, at: currentTime });
      deleted.delete(roomId);
      persist();
    },

    clearConsumedToken(token) {
      if (!consumed.delete(token)) return;
      persist();
    },

    isRoomDeleted(roomId) {
      const at = deleted.get(roomId);
      if (at === undefined) return false;
      if (now() - at > ttlMs) {
        deleted.delete(roomId);
        persist();
        return false;
      }
      return true;
    },

    markRoomDeleted(roomId) {
      deleted.set(roomId, now());
      persist();
    },
  };
}

interface PendingDraftPromotion {
  roomId: string;
  draftToken: string;
  expectedBackIndex: number;
  settingsSlug?: SettingsUrlTab;
  keepSettingsOpen: boolean;
  afterBack?: () => void;
}

interface RouterNavState {
  store: ConsumedDraftsStore;
  pendingPromotion: PendingDraftPromotion | null;
  handlingGuard: boolean;
}

const routerNavStates = new WeakMap<AppRouter, RouterNavState>();

function normalizeDraftToken(token: string): string {
  return token || INITIAL_DRAFT_TOKEN;
}

function readStringParam(params: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = params?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readAppHistoryState(state: unknown): AppHistoryState & { __TSR_index?: number } {
  if (!state || typeof state !== 'object') return {};
  return state as AppHistoryState & { __TSR_index?: number };
}

/**
 * `@tanstack/router-core` declares `HistoryState` in the transitive `@tanstack/history`
 * package, which cannot be augmented cleanly under strict pnpm without adding a direct dep.
 */
function toRouterState(state: AppHistoryState): HistoryState {
  return state as unknown as HistoryState;
}

export function readDraftHistoryState(state: unknown): {
  draftWorkspacePath: string;
  draftToken: string;
} {
  const parsed = readAppHistoryState(state);
  return {
    draftWorkspacePath: typeof parsed.draftWorkspacePath === 'string' ? parsed.draftWorkspacePath : '',
    draftToken: typeof parsed.draftToken === 'string' ? parsed.draftToken : '',
  };
}

function readRouteSnapshot(router: AppRouter): RouteSnapshot {
  const { matches, location } = router.state;
  const rawState = readAppHistoryState(location.state);
  const rootMatch = matches.find((m) => m.routeId === rootRouteId);
  const rootSearch = rootMatch?.search as Record<string, unknown> | undefined;
  const settings = parseSettingsUrlTab(rootSearch?.settings);
  const { draftWorkspacePath, draftToken } = readDraftHistoryState(rawState);
  const settingsOpenedInApp = rawState.settingsOpenedInApp === true;
  const tsrIndex = typeof rawState.__TSR_index === 'number' ? rawState.__TSR_index : 0;

  if (rootMatch?._notFound) {
    return {
      kind: 'not-found',
      pathname: location.pathname,
      hash: location.hash,
      searchStr: location.searchStr,
      settings,
      draftWorkspacePath: '',
      draftToken: '',
      settingsOpenedInApp,
      tsrIndex,
    };
  }

  const chatMatch = matches.find((m) => m.routeId === '/chat/$roomId');
  if (chatMatch) {
    return {
      kind: 'room',
      pathname: location.pathname,
      hash: location.hash,
      searchStr: location.searchStr,
      settings,
      roomId: readStringParam(chatMatch.params as Record<string, unknown>, 'roomId'),
      draftWorkspacePath: '',
      draftToken: '',
      settingsOpenedInApp,
      tsrIndex,
    };
  }

  const pluginDetailMatch = matches.find((m) => m.routeId === '/plugins/$pluginId');
  const pluginsMatch = matches.find((m) => m.routeId === '/plugins');
  if (pluginDetailMatch || pluginsMatch) {
    const pluginsSearch = pluginsMatch?.search as Record<string, unknown> | undefined;
    const pluginRoomId = parsePluginRoomParam(pluginsSearch?.room);
    if (pluginDetailMatch) {
      return {
        kind: 'plugin-detail',
        pathname: location.pathname,
        hash: location.hash,
        searchStr: location.searchStr,
        settings,
        pluginId: readStringParam(pluginDetailMatch.params as Record<string, unknown>, 'pluginId'),
        pluginRoomId,
        draftWorkspacePath: '',
        draftToken: '',
        settingsOpenedInApp,
        tsrIndex,
      };
    }
    return {
      kind: 'plugins',
      pathname: location.pathname,
      hash: location.hash,
      searchStr: location.searchStr,
      settings,
      pluginRoomId,
      draftWorkspacePath: '',
      draftToken: '',
      settingsOpenedInApp,
      tsrIndex,
    };
  }

  const usageMatch = matches.find((m) => m.routeId === '/usage');
  if (usageMatch) {
    const usageSearch = usageMatch.search as Record<string, unknown> | undefined;
    return {
      kind: 'usage',
      pathname: location.pathname,
      hash: location.hash,
      searchStr: location.searchStr,
      settings,
      usageRoomId: parsePluginRoomParam(usageSearch?.room),
      draftWorkspacePath: '',
      draftToken: '',
      settingsOpenedInApp,
      tsrIndex,
    };
  }

  const indexMatch = matches.find((m) => m.routeId === '/');
  if (indexMatch) {
    return {
      kind: 'draft',
      pathname: location.pathname,
      hash: location.hash,
      searchStr: location.searchStr,
      settings,
      draftWorkspacePath,
      draftToken,
      settingsOpenedInApp,
      tsrIndex,
    };
  }

  return {
    kind: 'not-found',
    pathname: location.pathname,
    hash: location.hash,
    searchStr: location.searchStr,
    settings,
    draftWorkspacePath: '',
    draftToken: '',
    settingsOpenedInApp,
    tsrIndex,
  };
}

export function extractNavigationIdentity(router: AppRouter): NavigationIdentity {
  const snap = readRouteSnapshot(router);
  if (snap.kind === 'draft') {
    return {
      kind: 'draft',
      draftWorkspacePath: snap.draftWorkspacePath,
      draftToken: snap.draftToken,
    };
  }
  if (snap.kind === 'room' && snap.roomId) {
    return { kind: 'room', roomId: snap.roomId };
  }
  if (snap.kind === 'plugins' || snap.kind === 'plugin-detail') {
    return {
      kind: 'plugin-console',
      ...(snap.pluginId ? { pluginId: snap.pluginId } : {}),
      ...(snap.pluginRoomId ? { roomId: snap.pluginRoomId } : {}),
    };
  }
  if (snap.kind === 'usage') {
    return {
      kind: 'usage',
      ...(snap.usageRoomId ? { roomId: snap.usageRoomId } : {}),
    };
  }
  return { kind: 'other', pathname: snap.pathname };
}

export function isSameNavigationIdentity(
  a: NavigationIdentity,
  b: NavigationIdentity,
): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'draft' && b.kind === 'draft') {
    return a.draftWorkspacePath === b.draftWorkspacePath && a.draftToken === b.draftToken;
  }
  if (a.kind === 'room' && b.kind === 'room') {
    return a.roomId === b.roomId;
  }
  if (a.kind === 'plugin-console' && b.kind === 'plugin-console') {
    return a.pluginId === b.pluginId && a.roomId === b.roomId;
  }
  if (a.kind === 'usage' && b.kind === 'usage') {
    return a.roomId === b.roomId;
  }
  if (a.kind === 'other' && b.kind === 'other') {
    return a.pathname === b.pathname;
  }
  return false;
}

export function resolveChatRouteViewState(params: {
  roomExists: boolean;
  loadState: RoomsLoadState;
}): ChatRouteViewState {
  if (params.roomExists) return 'ready';
  if (params.loadState === 'loading') return 'loading';
  if (params.loadState === 'error') return 'error';
  return 'not_found';
}

export function resolvePluginSourceRoomState(params: {
  roomId?: string;
  roomExists: boolean;
  loadState: RoomsLoadState;
}): PluginSourceRoomState {
  if (!params.roomId) return 'none';
  if (params.roomExists) return 'found';
  if (params.loadState === 'loading') return 'loading';
  if (params.loadState === 'error') return 'error';
  return 'missing';
}

export function resolveRoomDeletionTarget(params: {
  deletedRoom: Room;
  remainingRooms: readonly Room[];
  currentIdentity: NavigationIdentity;
}): RoomDeletionTarget {
  const { deletedRoom, remainingRooms, currentIdentity } = params;
  if (currentIdentity.kind !== 'room' || currentIdentity.roomId !== deletedRoom.id) {
    return null;
  }
  if (deletedRoom.workspacePath) {
    const sameWs = remainingRooms.find((r) => r.workspacePath === deletedRoom.workspacePath);
    return sameWs
      ? { kind: 'room', roomId: sameWs.id }
      : { kind: 'draft', workspacePath: deletedRoom.workspacePath };
  }
  const nextIndependent = remainingRooms.find((r) => !r.workspacePath);
  return nextIndependent
    ? { kind: 'room', roomId: nextIndependent.id }
    : { kind: 'draft', workspacePath: '' };
}

let draftTokenSeq = 0;

export function createDraftToken(): string {
  draftTokenSeq += 1;
  return `${Date.now().toString(36)}-${draftTokenSeq.toString(36)}`;
}

function getOrCreateRouterNavState(
  router: AppRouter,
  options?: Pick<ConsumedDraftsStoreOptions, 'storage' | 'now'>,
): RouterNavState {
  const existing = routerNavStates.get(router);
  if (existing) return existing;

  const store = createConsumedDraftsStore(options);
  const initLoc = router.history.location;
  const initState = readAppHistoryState(initLoc.state);
  const initIndex = typeof initState.__TSR_index === 'number' ? initState.__TSR_index : 0;
  // Opening a brand-new `/` at index 0 in the same tab should not inherit an older consumed initial draft.
  if (
    initLoc.pathname === '/' &&
    readDraftHistoryState(initState).draftToken === '' &&
    initIndex === 0
  ) {
    store.clearConsumedToken(INITIAL_DRAFT_TOKEN);
  }

  const navState: RouterNavState = {
    store,
    pendingPromotion: null,
    handlingGuard: false,
  };
  routerNavStates.set(router, navState);

  router.history.subscribe(({ action, location }) => {
    if (navState.handlingGuard) return;

    const locState = readAppHistoryState(location.state);
    const locIndex = typeof locState.__TSR_index === 'number' ? locState.__TSR_index : 0;

    if (navState.pendingPromotion !== null) {
      const pending = navState.pendingPromotion;
      if (action.type === 'REPLACE') {
        const currentDraftToken = normalizeDraftToken(readDraftHistoryState(locState).draftToken);
        if (location.pathname === '/' && currentDraftToken === pending.draftToken) {
          // Keep waiting for the in-flight BACK; just mirror any Settings tab switch/close.
          const nextSlug = parseSettingsUrlTab(new URLSearchParams(location.search).get('settings'));
          pending.settingsSlug = nextSlug;
          pending.keepSettingsOpen = Boolean(nextSlug);
          return;
        }
        navState.pendingPromotion = null;
      } else if (action.type === 'BACK' && locIndex === pending.expectedBackIndex) {
        navState.pendingPromotion = null;
        navState.handlingGuard = true;
        try {
          // Sync router's latestLocation before navigating so commitLocation does not treat
          // replacing a stale history entry with the active room URL as a no-op.
          router.updateLatestLocation();
          void router.navigate({
            to: '/chat/$roomId',
            params: { roomId: pending.roomId },
            search: {},
            state: toRouterState({ settingsOpenedInApp: false }),
            replace: true,
          });
          router.history.flush();
          if (pending.afterBack) {
            pending.afterBack();
          } else if (pending.keepSettingsOpen && pending.settingsSlug) {
            void router.navigate({
              to: '/chat/$roomId',
              params: { roomId: pending.roomId },
              search: { settings: pending.settingsSlug },
              state: toRouterState({ settingsOpenedInApp: true }),
              replace: false,
            });
          }
        } finally {
          navState.handlingGuard = false;
        }
        return;
      } else {
        navState.pendingPromotion = null;
      }
    }

    if (
      (action.type === 'FORWARD' || action.type === 'BACK' || action.type === 'GO') &&
      location.pathname === '/'
    ) {
      const token = normalizeDraftToken(readDraftHistoryState(locState).draftToken);
      const targetRoomId = navState.store.getConsumedRoom(token);
      if (!targetRoomId) return;

      navState.handlingGuard = true;
      try {
        router.updateLatestLocation();
        if (navState.store.isRoomDeleted(targetRoomId)) {
          void router.navigate({
            to: '/',
            search: {},
            state: toRouterState({
              draftWorkspacePath: '',
              draftToken: createDraftToken(),
              settingsOpenedInApp: false,
            }),
            replace: true,
          });
        } else {
          void router.navigate({
            to: '/chat/$roomId',
            params: { roomId: targetRoomId },
            search: {},
            state: toRouterState({ settingsOpenedInApp: false }),
            replace: true,
          });
        }
      } finally {
        navState.handlingGuard = false;
      }
    }
  });

  return navState;
}

export interface NavigationController {
  getCurrentIdentity: () => NavigationIdentity;
  markRoomDeleted: (roomId: string) => void;
  openChat: (roomId: string) => void;
  replaceWithChat: (roomId: string) => void;
  newChat: (workspacePath?: string) => void;
  replaceWithDraft: (workspacePath?: string) => void;
  setDraftWorkspace: (workspacePath: string) => void;
  openPluginConsole: (pluginId?: string, options?: { roomId?: string }) => void;
  openUsageStats: (options?: { roomId?: string }) => void;
  selectPlugin: (pluginId: string, options?: { replace?: boolean }) => void;
  clearPluginRoom: () => void;
  backToChat: (resolvedRoomId?: string) => void;
  openSettings: (tab: SettingsTab) => void;
  switchSettingsTab: (tab: SettingsTab) => void;
  closeSettings: () => void;
}

export function createNavigationController(
  router: AppRouter,
  options?: Pick<ConsumedDraftsStoreOptions, 'storage' | 'now'>,
): NavigationController {
  const navState = getOrCreateRouterNavState(router, options);

  function canRouterGoBack(): boolean {
    if (typeof router.history.canGoBack === 'function') {
      return router.history.canGoBack();
    }
    return readRouteSnapshot(router).tsrIndex > 0;
  }

  function updateSettingsSearch(
    nextSettings: SettingsUrlTab | undefined,
    options: { replace: boolean; settingsOpenedInApp: boolean },
  ): void {
    const snap = readRouteSnapshot(router);
    const settingsSearch = { settings: nextSettings };
    const settingsState: AppHistoryState = { settingsOpenedInApp: options.settingsOpenedInApp };

    if (snap.kind === 'draft') {
      void router.navigate({
        to: '/',
        search: settingsSearch,
        state: toRouterState({
          draftWorkspacePath: snap.draftWorkspacePath,
          draftToken: snap.draftToken,
          ...settingsState,
        }),
        replace: options.replace,
      });
      return;
    }

    if (snap.kind === 'room' && snap.roomId) {
      void router.navigate({
        to: '/chat/$roomId',
        params: { roomId: snap.roomId },
        search: settingsSearch,
        state: toRouterState(settingsState),
        replace: options.replace,
      });
      return;
    }

    if (snap.kind === 'plugin-detail' && snap.pluginId) {
      void router.navigate({
        to: '/plugins/$pluginId',
        params: { pluginId: snap.pluginId },
        search: {
          room: snap.pluginRoomId,
          ...settingsSearch,
        },
        state: toRouterState(settingsState),
        replace: options.replace,
      });
      return;
    }

    if (snap.kind === 'plugins') {
      void router.navigate({
        to: '/plugins',
        search: {
          room: snap.pluginRoomId,
          ...settingsSearch,
        },
        state: toRouterState(settingsState),
        replace: options.replace,
      });
      return;
    }

    if (snap.kind === 'usage') {
      void router.navigate({
        to: '/usage',
        search: {
          room: snap.usageRoomId,
          ...settingsSearch,
        },
        state: toRouterState(settingsState),
        replace: options.replace,
      });
      return;
    }

    const params = new URLSearchParams(snap.searchStr);
    if (nextSettings) {
      params.set('settings', nextSettings);
    } else {
      params.delete('settings');
    }
    const qs = params.toString();
    const href = `${snap.pathname}${qs ? `?${qs}` : ''}${snap.hash}`;
    void router.navigate({
      href,
      state: toRouterState(settingsState),
      replace: options.replace,
    });
  }

  function getCurrentIdentity(): NavigationIdentity {
    return extractNavigationIdentity(router);
  }

  function markRoomDeleted(roomId: string): void {
    navState.store.markRoomDeleted(roomId);
  }

  function runOrDeferAfterPendingBack(action: () => void): void {
    if (navState.pendingPromotion !== null) {
      navState.pendingPromotion.keepSettingsOpen = false;
      navState.pendingPromotion.settingsSlug = undefined;
      navState.pendingPromotion.afterBack = action;
      return;
    }
    action();
  }

  function openChat(roomId: string): void {
    runOrDeferAfterPendingBack(() => {
      void router.navigate({
        to: '/chat/$roomId',
        params: { roomId },
        search: {},
        state: toRouterState({ settingsOpenedInApp: false }),
      });
    });
  }

  function replaceWithChat(roomId: string): void {
    navState.pendingPromotion = null;
    const snap = readRouteSnapshot(router);
    if (snap.kind === 'draft') {
      navState.store.markConsumed(normalizeDraftToken(snap.draftToken), roomId);
    }

    // When Settings was pushed on top of a draft, step back once to replace the consumed draft
    // entry itself, then re-push the Settings entry on top of the new room so closing Settings
    // and pressing Back skips the empty draft cleanly.
    if (snap.kind === 'draft' && snap.settings && snap.settingsOpenedInApp && canRouterGoBack()) {
      navState.pendingPromotion = {
        roomId,
        draftToken: normalizeDraftToken(snap.draftToken),
        expectedBackIndex: snap.tsrIndex - 1,
        settingsSlug: snap.settings,
        keepSettingsOpen: true,
      };
      router.history.flush();
      router.history.back();
      return;
    }

    void router.navigate({
      to: '/chat/$roomId',
      params: { roomId },
      search: snap.settings ? { settings: snap.settings } : {},
      state: toRouterState({ settingsOpenedInApp: false }),
      replace: true,
    });
  }

  function newChat(workspacePath = ''): void {
    runOrDeferAfterPendingBack(() => {
      const snap = readRouteSnapshot(router);
      const sameDraft =
        snap.kind === 'draft' &&
        snap.draftWorkspacePath === workspacePath &&
        !snap.settings;
      void router.navigate({
        to: '/',
        search: {},
        state: toRouterState({
          draftWorkspacePath: workspacePath,
          draftToken: createDraftToken(),
          settingsOpenedInApp: false,
        }),
        replace: sameDraft,
      });
    });
  }

  function replaceWithDraft(workspacePath = ''): void {
    runOrDeferAfterPendingBack(() => {
      void router.navigate({
        to: '/',
        search: {},
        state: toRouterState({
          draftWorkspacePath: workspacePath,
          draftToken: createDraftToken(),
          settingsOpenedInApp: false,
        }),
        replace: true,
      });
    });
  }

  function setDraftWorkspace(workspacePath: string): void {
    const snap = readRouteSnapshot(router);
    if (snap.kind !== 'draft') return;
    void router.navigate({
      to: '/',
      search: snap.settings ? { settings: snap.settings } : {},
      state: toRouterState({
        draftWorkspacePath: workspacePath,
        draftToken: snap.draftToken,
        settingsOpenedInApp: snap.settingsOpenedInApp,
      }),
      replace: true,
    });
  }

  function openPluginConsole(pluginId?: string, options?: { roomId?: string }): void {
    const snap = readRouteSnapshot(router);
    const targetRoomId =
      options?.roomId ??
      (snap.kind === 'room'
        ? snap.roomId
        : snap.kind === 'plugins' || snap.kind === 'plugin-detail'
          ? snap.pluginRoomId
          : snap.kind === 'usage'
            ? snap.usageRoomId
            : undefined);
    const search = targetRoomId ? { room: targetRoomId } : {};
    runOrDeferAfterPendingBack(() => {
      if (pluginId) {
        void router.navigate({
          to: '/plugins/$pluginId',
          params: { pluginId },
          search,
          state: toRouterState({ settingsOpenedInApp: false }),
        });
      } else {
        void router.navigate({
          to: '/plugins',
          search,
          state: toRouterState({ settingsOpenedInApp: false }),
        });
      }
    });
  }

  function openUsageStats(options?: { roomId?: string }): void {
    const snap = readRouteSnapshot(router);
    const targetRoomId =
      options?.roomId ??
      (snap.kind === 'room'
        ? snap.roomId
        : snap.kind === 'plugins' || snap.kind === 'plugin-detail'
          ? snap.pluginRoomId
          : snap.kind === 'usage'
            ? snap.usageRoomId
            : undefined);
    const search = targetRoomId ? { room: targetRoomId } : {};
    runOrDeferAfterPendingBack(() => {
      void router.navigate({
        to: '/usage',
        search,
        state: toRouterState({ settingsOpenedInApp: false }),
      });
    });
  }

  function selectPlugin(pluginId: string, options?: { replace?: boolean }): void {
    const snap = readRouteSnapshot(router);
    const replace = Boolean(options?.replace);
    const preserveSettings = replace && Boolean(snap.settings);
    void router.navigate({
      to: '/plugins/$pluginId',
      params: { pluginId },
      search: {
        room: snap.pluginRoomId,
        settings: preserveSettings ? snap.settings : undefined,
      },
      state: toRouterState({
        settingsOpenedInApp: preserveSettings ? snap.settingsOpenedInApp : false,
      }),
      replace,
    });
  }

  function clearPluginRoom(): void {
    const snap = readRouteSnapshot(router);
    const search = {
      room: undefined,
      settings: snap.settings,
    };
    const state = toRouterState({ settingsOpenedInApp: snap.settingsOpenedInApp });
    if (snap.kind === 'plugin-detail' && snap.pluginId) {
      void router.navigate({
        to: '/plugins/$pluginId',
        params: { pluginId: snap.pluginId },
        search,
        state,
        replace: true,
      });
    } else if (snap.kind === 'plugins') {
      void router.navigate({
        to: '/plugins',
        search,
        state,
        replace: true,
      });
    }
  }

  function backToChat(resolvedRoomId?: string): void {
    if (resolvedRoomId) {
      openChat(resolvedRoomId);
    } else {
      newChat('');
    }
  }

  function openSettings(tab: SettingsTab): void {
    const snap = readRouteSnapshot(router);
    const slug = settingsTabToUrl(tab);
    if (snap.settings) {
      updateSettingsSearch(slug, {
        replace: true,
        settingsOpenedInApp: snap.settingsOpenedInApp,
      });
      return;
    }
    updateSettingsSearch(slug, {
      replace: false,
      settingsOpenedInApp: true,
    });
  }

  function switchSettingsTab(tab: SettingsTab): void {
    const snap = readRouteSnapshot(router);
    updateSettingsSearch(settingsTabToUrl(tab), {
      replace: true,
      settingsOpenedInApp: snap.settingsOpenedInApp,
    });
  }

  function closeSettings(): void {
    if (navState.pendingPromotion !== null) {
      // The draft promotion BACK is already in flight; clear the settings flag instead of
      // issuing a second history.back() that would overshoot the promoted room.
      navState.pendingPromotion.keepSettingsOpen = false;
      navState.pendingPromotion.settingsSlug = undefined;
      return;
    }
    const snap = readRouteSnapshot(router);
    if (snap.settingsOpenedInApp && canRouterGoBack()) {
      router.history.back();
      return;
    }
    updateSettingsSearch(undefined, {
      replace: true,
      settingsOpenedInApp: false,
    });
  }

  return {
    getCurrentIdentity,
    markRoomDeleted,
    openChat,
    replaceWithChat,
    newChat,
    replaceWithDraft,
    setDraftWorkspace,
    openPluginConsole,
    openUsageStats,
    selectPlugin,
    clearPluginRoom,
    backToChat,
    openSettings,
    switchSettingsTab,
    closeSettings,
  };
}
