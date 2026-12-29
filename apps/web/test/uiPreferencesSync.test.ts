import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AgentKind, UiPetsSettings, UiPreferences } from '@l2y/shared';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      specifier.endsWith('.js') &&
      context.parentURL?.startsWith('file:')
    ) {
      const tsSpecifier = `${specifier.slice(0, -3)}.ts`;
      if (existsSync(fileURLToPath(new URL(tsSpecifier, context.parentURL)))) {
        return nextResolve(tsSpecifier, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

const { reconcileUiPreferencesHydration } = await import('../src/app/ui-preferences-sync.ts');
const { createAgentBySessionStore, createCollapsedWorkspacesStore } = await import(
  '../src/app/state/stores.ts'
);

const samplePets: UiPetsSettings = {
  enabled: true,
  paused: false,
  size: 'md',
  showBubbles: true,
  reactToSession: true,
  followCursor: true,
  showVortexOrb: true,
  activePets: [{ id: 'p1', speciesId: 'shiori', name: '栞' }],
  customTemplates: [],
};

const emptyDirty = () => ({
  scalars: new Set<'colorScheme' | 'soundEnabled' | 'pets'>(),
  maps: {
    collapsedWorkspaces: new Set<string>(),
    agentBySession: new Set<string>(),
    stashedDrafts: new Set<string>(),
  },
});

test('reconcileUiPreferencesHydration hydrates fresh remote browser from populated server', () => {
  const server: UiPreferences = {
    colorScheme: 'dark',
    soundEnabled: false,
    pets: samplePets,
    collapsedWorkspaces: { '/repo/a': false },
    agentBySession: { 'room-1': 'codex' },
    stashedDrafts: { 'room-1': 'hello' },
  };
  const { apply, seed } = reconcileUiPreferencesHydration(server, {}, emptyDirty());
  assert.deepEqual(apply, server);
  assert.deepEqual(seed, {});
});

test('reconcileUiPreferencesHydration seeds empty server from existing host localStorage', () => {
  const local: UiPreferences = {
    colorScheme: 'dark',
    soundEnabled: false,
    pets: samplePets,
    collapsedWorkspaces: { '/repo/a': false },
    agentBySession: { 'room-1': 'agy' },
    stashedDrafts: { 'room-1': 'draft' },
  };
  const { apply, seed } = reconcileUiPreferencesHydration({}, local, emptyDirty());
  assert.deepEqual(apply, {});
  assert.deepEqual(seed, local);
});

test('reconcileUiPreferencesHydration preserves dirty scalar and map keys during hydration race', () => {
  const server: UiPreferences = {
    colorScheme: 'dark',
    soundEnabled: false,
    pets: samplePets,
    collapsedWorkspaces: { '/repo/a': false, '/repo/b': true },
    agentBySession: { 'room-1': 'codex', 'room-2': 'agy' },
    stashedDrafts: {},
  };
  const dirty = {
    scalars: new Set<'colorScheme' | 'soundEnabled' | 'pets'>(['colorScheme']),
    maps: {
      collapsedWorkspaces: new Set<string>(['/repo/a']),
      agentBySession: new Set<string>(['room-1']),
      stashedDrafts: new Set<string>(),
    },
  };
  const { apply, seed } = reconcileUiPreferencesHydration(server, {}, dirty);
  assert.equal(apply.colorScheme, undefined);
  assert.equal(apply.soundEnabled, false);
  assert.deepEqual(apply.pets, samplePets);
  assert.deepEqual(apply.collapsedWorkspaces, { '/repo/b': true });
  assert.deepEqual(apply.agentBySession, { 'room-2': 'agy' });
  // Empty server map still propagates so stale non-dirty local entries clear
  assert.deepEqual(apply.stashedDrafts, {});
  assert.deepEqual(seed, {});
});

test('reconcileUiPreferencesHydration produces empty apply and seed when both sides are empty', () => {
  const { apply, seed } = reconcileUiPreferencesHydration({}, {}, emptyDirty());
  assert.deepEqual(apply, {});
  assert.deepEqual(seed, {});
});

test('collapsedWorkspacesStore emits patches and respects dirtyKeys during hydrate', () => {
  const patches: Record<string, boolean>[] = [];
  let persisted: Record<string, boolean> = {};
  const store = createCollapsedWorkspacesStore(
    () => ({ '/repo/dirty': false }),
    (next) => {
      persisted = next;
    },
    (patch) => {
      patches.push(patch);
    },
  );

  store.toggle('/repo/dirty'); // false -> true
  assert.deepEqual(patches, [{ '/repo/dirty': true }]);

  store.hydrate(
    { '/repo/dirty': false, '/repo/clean': false },
    new Set(['/repo/dirty']),
  );
  assert.deepEqual(store.getSnapshot(), { '/repo/dirty': true, '/repo/clean': false });
  assert.deepEqual(persisted, { '/repo/dirty': true, '/repo/clean': false });
  // hydrate must not re-emit patch
  assert.equal(patches.length, 1);
});

test('agentBySessionStore sets, removes, emits patches, and respects dirtyKeys during hydrate', () => {
  const patches: Record<string, AgentKind | null>[] = [];
  const store = createAgentBySessionStore(
    () => ({ 'room-1': 'personal' }),
    () => {},
    (patch) => {
      patches.push(patch);
    },
  );

  store.set('room-1', 'personal'); // no-op
  assert.equal(patches.length, 0);

  store.set('room-1', 'codex');
  store.remove('room-2'); // no-op
  store.set('room-3', 'agy');
  store.remove('room-3');
  assert.deepEqual(patches, [
    { 'room-1': 'codex' },
    { 'room-3': 'agy' },
    { 'room-3': null },
  ]);

  store.hydrate(
    { 'room-1': 'personal', 'room-4': 'agy' },
    new Set(['room-1']),
  );
  assert.deepEqual(store.getSnapshot(), { 'room-1': 'codex', 'room-4': 'agy' });
  assert.equal(patches.length, 3);
});

function mockDraftBrowser(t: TestContext) {
  const values = new Map<string, string>();
  const storage = {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
  const previous = ['window', 'localStorage'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  t.after(() => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const reload = async (n: number) => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
    return import(`../src/app/ui-preferences-sync.ts?reload=${n}`);
  };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return { reload, storage };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test('failed draft saves and deletions survive reload, retry online and clear after acknowledgement', async (t) => {
  const { reload, storage } = mockDraftBrowser(t);
  let offline = true;
  const patches: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'PATCH') {
      if (offline) throw new TypeError('offline');
      patches.push(JSON.parse(String(init.body)));
      return Response.json({});
    }
    return Response.json({ stashedDrafts: { saved: 'old', removed: 'stale', other: 'remote' } });
  });
  const { readRawStashedDrafts, hydrateStashedDrafts } = await import('../src/app/storage.ts');
  const handlers = { readLocal: () => ({ stashedDrafts: readRawStashedDrafts() }), applyStashedDrafts: hydrateStashedDrafts };
  storage.setItem('l2y.draft.saved', 'new');
  const first = await reload(1);
  first.queueUiPreferencesPatch({ stashedDrafts: { saved: 'new', removed: null } });
  await flush();

  const second = await reload(2);
  await second.hydrateUiPreferences(handlers);
  await flush();
  assert.deepEqual(readRawStashedDrafts(), { saved: 'new', other: 'remote' });
  offline = false;
  window.dispatchEvent(new Event('online'));
  await flush();
  assert.deepEqual(patches, [{ stashedDrafts: { saved: 'new', removed: null } }]);

  const third = await reload(3);
  await third.hydrateUiPreferences(handlers);
  await flush();
  assert.deepEqual(readRawStashedDrafts(), { saved: 'old', removed: 'stale', other: 'remote' });
  assert.equal(patches.length, 1);
});

test('a failed in-flight save retries with the newest edits and backs off until success', async (t) => {
  const { reload, storage } = mockDraftBrowser(t);
  const sync = await reload(4);
  const patches: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    patches.push(JSON.parse(String(init.body)));
    return Response.json({}, { status: patches.length < 3 ? 503 : 200 });
  });
  storage.setItem('l2y.draft.room', 'first');
  sync.queueUiPreferencesPatch({ stashedDrafts: { room: 'first', deleted: null } });
  storage.setItem('l2y.draft.room', 'latest');
  sync.queueUiPreferencesPatch({ stashedDrafts: { room: 'latest' } });
  await flush();
  assert.equal(patches.length, 1);
  t.mock.timers.tick(1000);
  await flush();
  const expected = { stashedDrafts: { room: 'latest', deleted: null } };
  assert.deepEqual(patches[1], expected);
  t.mock.timers.tick(1999);
  await flush();
  assert.equal(patches.length, 2);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(patches[2], expected);
  assert.equal(storage.length, 1);
  window.dispatchEvent(new Event('online'));
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(patches.length, 3);
});
