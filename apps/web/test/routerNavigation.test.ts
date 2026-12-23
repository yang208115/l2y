import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { InstalledPlugin, PluginPreview, Room, Workspace } from '@l2y/shared';

// Must run before importing @tanstack/react-router so @tanstack/router-core/isServer
// respects each router instance's `isServer: false` option under Node.js.
process.env.NODE_ENV = 'test';

const { createMemoryHistory, rootRouteId } = await import('@tanstack/react-router');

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

const {
  SETTINGS_TAB_TO_URL,
  SETTINGS_URL_TABS,
  SETTINGS_URL_TO_TAB,
  parseSettingsUrlTab,
  resolveSettingsTabFromUrl,
  settingsTabToUrl,
  urlToSettingsTab,
} = await import('../src/router/settings.ts');

const { parsePluginRoomParam, validatePluginsSearch, validateRootSearch } = await import(
  '../src/router/search.ts'
);

const { buildRouteTree, createTypedRouter } = await import('../src/router/route-tree.ts');

const {
  createConsumedDraftsStore,
  createNavigationController,
  extractNavigationIdentity,
  isSameNavigationIdentity,
  resolveChatRouteViewState,
  resolvePluginSourceRoomState,
  resolveRoomDeletionTarget,
} = await import('../src/router/navigation.ts');

const { executeAddWorkspaceAction, executeSaveWorkspaceModalAction } = await import(
  '../src/app/room-action-guards.ts'
);

const {
  applyRoomReplacement,
  createRoomSyncTracker,
  deriveDraftKey,
  deriveSessionKey,
  deriveSessionViewKey,
  executeRefreshExtensions,
  resolveShareModalCloseOnRouteChange,
  resolveWorkspaceScopedPlugins,
} = await import('../src/app/state/stores.ts');

const {
  executeCheckPluginUpdate,
  executeConfirmPluginUpdate,
  resolveVisiblePendingUpdate,
} = await import('../src/components/plugin-console-guards.ts');

function makeRoom(overrides: Partial<Room> = {}): Room {
  return {
    id: 'room-1',
    title: 'Test Room',
    workspacePath: '/repo/a',
    defaultPersonaId: 'default-personal',
    participants: ['personal', 'codex', 'agy'],
    autoApprove: false,
    approvalMode: 'manual',
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeWorkspace(path: string, updatedAt = 1000): Workspace {
  return { path, createdAt: 1000, updatedAt };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function createTestRouter(initialEntries: string[] = ['/'], initialIndex?: number) {
  const noop = () => null;
  const routeTree = buildRouteTree({
    RootComponent: noop,
    NotFoundComponent: noop,
    NewChatComponent: noop,
    ChatRoomComponent: noop,
    PluginsLayoutComponent: noop,
  });
  const history = createMemoryHistory({
    initialEntries,
    ...(initialIndex !== undefined ? { initialIndex } : {}),
  });
  const router = createTypedRouter(routeTree, {
    history,
    isServer: false,
    origin: 'http://localhost',
  });
  await router.load();
  const nav = createNavigationController(router);
  return { router, history, nav };
}

async function waitForRouter(router: { load: () => Promise<void> }) {
  await Promise.resolve();
  await router.load();
}

function getRootSearch(router: { state: { matches: Array<{ routeId: string; search: unknown }> } }) {
  return (router.state.matches.find((m) => m.routeId === rootRouteId)?.search ?? {}) as Record<
    string,
    unknown
  >;
}

function getPluginsSearch(router: {
  state: { matches: Array<{ routeId: string; search: unknown }> };
}) {
  return (router.state.matches.find((m) => m.routeId === '/plugins')?.search ?? {}) as Record<
    string,
    unknown
  >;
}

function isGlobalNotFound(router: {
  state: { matches: Array<{ routeId: string; _notFound?: boolean }> };
}): boolean {
  return Boolean(router.state.matches.find((m) => m.routeId === rootRouteId)?._notFound);
}

test('settings tab URL mapping round-trips all 9 tabs and rejects invalid or prototype keys', () => {
  const tabs = Object.keys(SETTINGS_TAB_TO_URL) as Array<keyof typeof SETTINGS_TAB_TO_URL>;
  assert.equal(tabs.length, 9);
  assert.equal(SETTINGS_URL_TABS.length, 9);

  for (const tab of tabs) {
    const slug = settingsTabToUrl(tab);
    assert.equal(SETTINGS_URL_TO_TAB[slug], tab);
    assert.equal(urlToSettingsTab(slug), tab);
    assert.equal(resolveSettingsTabFromUrl(slug), tab);
    assert.equal(parseSettingsUrlTab(slug), slug);
    assert.equal(parseSettingsUrlTab(`  ${slug.toUpperCase()}  `), slug);
  }

  for (const bad of ['', 'unknown', 'constructor', '__proto__', 'toString', 123, null, {}]) {
    assert.equal(parseSettingsUrlTab(bad), undefined);
    assert.equal(resolveSettingsTabFromUrl(bad), undefined);
  }
});

test('search validators explicitly override invalid root settings and plugins room params', async () => {
  assert.deepEqual(validateRootSearch({ settings: 'models', extra: 'ignored' }), {
    settings: 'models',
  });
  assert.deepEqual(validateRootSearch({ settings: '  MCP ' }), { settings: 'mcp' });
  assert.deepEqual(validateRootSearch({ settings: 'invalid' }), { settings: undefined });
  assert.deepEqual(validateRootSearch({ settings: 'constructor' }), { settings: undefined });
  assert.deepEqual(validateRootSearch({ settings: '__proto__' }), { settings: undefined });
  assert.deepEqual(validateRootSearch({ settings: '' }), { settings: undefined });
  assert.deepEqual(validateRootSearch({ settings: 42 }), { settings: undefined });

  assert.equal(parsePluginRoomParam(' room-123 '), 'room-123');
  assert.equal(parsePluginRoomParam(12345), '12345');
  assert.equal(parsePluginRoomParam('   '), undefined);
  assert.equal(parsePluginRoomParam(Number.NaN), undefined);
  assert.equal(parsePluginRoomParam(false), undefined);

  assert.deepEqual(validatePluginsSearch({ room: 'room-a', other: 1 }), { room: 'room-a' });
  assert.deepEqual(validatePluginsSearch({ room: 98765 }), { room: '98765' });
  assert.deepEqual(validatePluginsSearch({ room: '' }), { room: undefined });
  assert.deepEqual(validatePluginsSearch({}), { room: undefined });

  // End-to-end through TanStack Router's search merge (regression for /?settings=constructor).
  for (const slug of ['constructor', '__proto__', 'toString']) {
    const { router } = await createTestRouter([`/?settings=${slug}`]);
    assert.equal(getRootSearch(router).settings, undefined);
    assert.equal(resolveSettingsTabFromUrl(getRootSearch(router).settings), undefined);
  }
  const emptyRoom = await createTestRouter(['/plugins?room=']);
  assert.equal(getPluginsSearch(emptyRoom.router).room, undefined);
});

test('direct entry resolves chat, plugins, draft, and unmatched 404 paths', async () => {
  const r1 = await createTestRouter(['/']);
  assert.deepEqual(extractNavigationIdentity(r1.router), {
    kind: 'draft',
    draftWorkspacePath: '',
    draftToken: '',
  });
  assert.equal(isGlobalNotFound(r1.router), false);

  const r2 = await createTestRouter(['/chat/room-a']);
  assert.deepEqual(extractNavigationIdentity(r2.router), { kind: 'room', roomId: 'room-a' });
  assert.equal(isGlobalNotFound(r2.router), false);

  const r3 = await createTestRouter(['/plugins']);
  assert.deepEqual(extractNavigationIdentity(r3.router), { kind: 'plugin-console' });
  assert.equal(isGlobalNotFound(r3.router), false);

  const r4 = await createTestRouter(['/plugins/onebot-v11?room=room-a']);
  assert.deepEqual(extractNavigationIdentity(r4.router), {
    kind: 'plugin-console',
    pluginId: 'onebot-v11',
    roomId: 'room-a',
  });
  assert.equal(isGlobalNotFound(r4.router), false);

  for (const badPath of ['/unknown', '/chat/a/extra', '/plugins/a/extra']) {
    const r = await createTestRouter([badPath]);
    assert.equal(isGlobalNotFound(r.router), true, `expected 404 for ${badPath}`);
    assert.deepEqual(extractNavigationIdentity(r.router), { kind: 'other', pathname: badPath });
  }
});

test('destructured controller methods work without `this` binding', async () => {
  const { router, nav } = await createTestRouter(['/plugins/onebot-v11?room=A']);
  const { backToChat, openSettings, switchSettingsTab, closeSettings } = nav;

  openSettings('Plugins');
  await waitForRouter(router);
  assert.equal(getRootSearch(router).settings, 'plugins');

  switchSettingsTab('MCP');
  await waitForRouter(router);
  assert.equal(getRootSearch(router).settings, 'mcp');

  closeSettings();
  await waitForRouter(router);
  assert.equal(getRootSearch(router).settings, undefined);

  backToChat('A');
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/chat/A');

  backToChat(undefined);
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/');
});

test('chat navigation replaces consumed draft so Back skips empty draft', async () => {
  const { router, history, nav } = await createTestRouter(['/chat/A']);
  assert.equal(history.length, 1);

  nav.openChat('B');
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/chat/B');
  assert.equal(history.length, 2);

  nav.newChat('/repo/a');
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/');
  assert.equal(history.length, 3);
  const draftIdentity = nav.getCurrentIdentity();
  assert.equal(draftIdentity.kind, 'draft');
  if (draftIdentity.kind === 'draft') {
    assert.equal(draftIdentity.draftWorkspacePath, '/repo/a');
    assert.ok(draftIdentity.draftToken.length > 0);
  }

  nav.replaceWithChat('C');
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/chat/C');
  assert.equal(history.length, 3);

  history.back();
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/chat/B');

  history.back();
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/chat/A');
});

test('draft workspace state updates via replace and repeated newChat gets fresh draftToken without stacking history', async () => {
  const { router, history, nav } = await createTestRouter(['/']);
  assert.equal(history.length, 1);

  nav.setDraftWorkspace('/repo/a');
  await waitForRouter(router);
  assert.equal(history.length, 1);
  const id1 = nav.getCurrentIdentity();
  assert.equal(id1.kind, 'draft');
  if (id1.kind === 'draft') {
    assert.equal(id1.draftWorkspacePath, '/repo/a');
  }

  nav.newChat('/repo/a');
  await waitForRouter(router);
  assert.equal(history.length, 1);
  const id1Repeated = nav.getCurrentIdentity();
  assert.equal(id1Repeated.kind, 'draft');
  if (id1.kind === 'draft' && id1Repeated.kind === 'draft') {
    assert.equal(id1Repeated.draftWorkspacePath, '/repo/a');
    assert.notEqual(id1Repeated.draftToken, id1.draftToken);
  }

  nav.newChat('/repo/b');
  await waitForRouter(router);
  assert.equal(history.length, 2);
  const id2 = nav.getCurrentIdentity();
  assert.equal(id2.kind, 'draft');
  if (id2.kind === 'draft') {
    assert.equal(id2.draftWorkspacePath, '/repo/b');
  }

  nav.setDraftWorkspace('/repo/c');
  await waitForRouter(router);
  assert.equal(history.length, 2);
  const id3 = nav.getCurrentIdentity();
  assert.equal(id3.kind, 'draft');
  if (id3.kind === 'draft' && id2.kind === 'draft') {
    assert.equal(id3.draftWorkspacePath, '/repo/c');
    assert.equal(id3.draftToken, id2.draftToken);
  }
});

test('settings modal pushes once on open, replaces on tab switches, and backs cleanly on close', async () => {
  const { router, history, nav } = await createTestRouter(['/chat/A']);
  assert.equal(history.length, 1);

  nav.openSettings('General');
  await waitForRouter(router);
  assert.equal(history.length, 2);
  assert.equal(router.state.location.pathname, '/chat/A');
  assert.equal(getRootSearch(router).settings, 'general');

  nav.switchSettingsTab('API & Models');
  await waitForRouter(router);
  assert.equal(history.length, 2);
  assert.equal(getRootSearch(router).settings, 'models');

  nav.switchSettingsTab('Personas');
  await waitForRouter(router);
  assert.equal(history.length, 2);
  assert.equal(getRootSearch(router).settings, 'personas');

  nav.closeSettings();
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/chat/A');
  assert.equal(getRootSearch(router).settings, undefined);
});

test('direct entry settings link closes via replace without exiting to previous history entry', async () => {
  const direct = await createTestRouter(['/chat/A?settings=models']);
  assert.equal(getRootSearch(direct.router).settings, 'models');
  direct.nav.closeSettings();
  await waitForRouter(direct.router);
  assert.equal(direct.router.state.location.pathname, '/chat/A');
  assert.equal(getRootSearch(direct.router).settings, undefined);

  // Even when a prior external-like history entry exists without settingsOpenedInApp, replace stays inside /chat/A.
  const withPrior = await createTestRouter(['https://example.com', '/chat/A?settings=models'], 1);
  withPrior.nav.closeSettings();
  await waitForRouter(withPrior.router);
  assert.equal(withPrior.router.state.location.pathname, '/chat/A');
  assert.equal(getRootSearch(withPrior.router).settings, undefined);
  assert.equal(withPrior.history.length, 2);
});

test('draft conversion while Settings is open replaces the consumed draft entry (sync and async popstate)', async () => {
  for (const asyncBack of [false, true]) {
    const { router, history, nav } = await createTestRouter(['/chat/old']);
    if (asyncBack) {
      const originalBack = history.back.bind(history);
      history.back = (opts) => {
        queueMicrotask(() => originalBack(opts));
      };
    }

    nav.newChat('/repo/a');
    await waitForRouter(router);
    const beforeSettings = nav.getCurrentIdentity();

    nav.openSettings('Personas');
    await waitForRouter(router);
    assert.equal(getRootSearch(router).settings, 'personas');
    assert.equal(isSameNavigationIdentity(beforeSettings, nav.getCurrentIdentity()), true);

    nav.switchSettingsTab('General');
    await waitForRouter(router);
    assert.equal(getRootSearch(router).settings, 'general');

    nav.replaceWithChat('C');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await waitForRouter(router);
    assert.equal(router.state.location.pathname, '/chat/C');
    assert.equal(getRootSearch(router).settings, 'general');

    nav.closeSettings();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await waitForRouter(router);
    assert.equal(router.state.location.pathname, '/chat/C');
    assert.equal(getRootSearch(router).settings, undefined);

    history.back();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await waitForRouter(router);
    assert.equal(
      router.state.location.pathname,
      '/chat/old',
      `expected Back to skip consumed draft (asyncBack=${asyncBack})`,
    );
  }
});

test('delayed async workspace bind and addWorkspace never overwrite or hijack another route', async () => {
  const { router, history, nav } = await createTestRouter(['/']);
  nav.newChat('/repo/1');
  await waitForRouter(router);
  const draftATarget = {
    kind: 'bind-draft' as const,
    originNav: nav.getCurrentIdentity(),
    initialWorkspacePath: '/repo/1',
  };

  const addedWorkspaces: string[] = [];
  const expandedWorkspaces: string[] = [];
  const delayedBind = createDeferred<Workspace>();

  const bindPromise = executeSaveWorkspaceModalAction({
    mode: 'bind',
    workspacePath: '/repo/LATE',
    target: draftATarget,
    nav,
    addWorkspaceFn: () => delayedBind.promise,
    updateRoomFn: async () => {
      throw new Error('should not update room for draft bind');
    },
    upsertWorkspaceState: (ws) => addedWorkspaces.push(ws.path),
    expandWorkspace: (p) => expandedWorkspaces.push(p),
    replaceRoom: () => {},
    startDraft: (ws) => nav.newChat(ws),
  });

  nav.newChat('/repo/2');
  await waitForRouter(router);
  const draftBIdentity = nav.getCurrentIdentity();
  assert.equal(draftBIdentity.kind, 'draft');

  delayedBind.resolve(makeWorkspace('/repo/LATE'));
  await bindPromise;
  await waitForRouter(router);

  assert.deepEqual(addedWorkspaces, ['/repo/LATE']);
  assert.deepEqual(expandedWorkspaces, ['/repo/LATE']);
  assert.deepEqual(nav.getCurrentIdentity(), draftBIdentity);

  // Delayed addWorkspace initiated on /chat/A must not hijack /chat/B.
  nav.openChat('A');
  await waitForRouter(router);
  const originRoomA = nav.getCurrentIdentity();
  const delayedAdd = createDeferred<Workspace>();

  const addPromise = executeAddWorkspaceAction({
    workspacePath: '/repo/new',
    originNav: originRoomA,
    nav,
    addWorkspaceFn: () => delayedAdd.promise,
    upsertWorkspaceState: (ws) => addedWorkspaces.push(ws.path),
    expandWorkspace: (p) => expandedWorkspaces.push(p),
    startDraft: (ws) => nav.newChat(ws),
  });

  nav.openChat('B');
  await waitForRouter(router);
  delayedAdd.resolve(makeWorkspace('/repo/new'));
  await addPromise;
  await waitForRouter(router);

  assert.equal(router.state.location.pathname, '/chat/B');
  assert.ok(addedWorkspaces.includes('/repo/new'));

  // Captured room-bind target must abort if user pressed Back before saving.
  let updateRoomCalled = false;
  nav.openChat('A');
  await waitForRouter(router);
  const roomATarget = {
    kind: 'bind-room' as const,
    roomId: 'A',
    originNav: nav.getCurrentIdentity(),
    initialWorkspacePath: '/repo/a',
  };
  history.back();
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/chat/B');

  await executeSaveWorkspaceModalAction({
    mode: 'bind',
    workspacePath: '/repo/wrong',
    target: roomATarget,
    currentRoom: makeRoom({ id: 'B', workspacePath: '/repo/b' }),
    nav,
    addWorkspaceFn: async (p) => makeWorkspace(p),
    updateRoomFn: async () => {
      updateRoomCalled = true;
      return makeRoom({ id: 'A', workspacePath: '/repo/wrong' });
    },
    upsertWorkspaceState: () => {},
    expandWorkspace: () => {},
    replaceRoom: () => {},
    startDraft: () => {},
  });
  assert.equal(updateRoomCalled, false);
});

test('settings preserve plugin room param and plugin console navigation works cleanly', async () => {
  const pluginCtx = await createTestRouter(['/plugins/onebot-v11?room=A']);
  pluginCtx.nav.openSettings('Plugins');
  await waitForRouter(pluginCtx.router);
  assert.equal(pluginCtx.router.state.location.pathname, '/plugins/onebot-v11');
  assert.equal(getPluginsSearch(pluginCtx.router).room, 'A');
  assert.equal(getRootSearch(pluginCtx.router).settings, 'plugins');

  pluginCtx.nav.switchSettingsTab('MCP');
  await waitForRouter(pluginCtx.router);
  assert.equal(getPluginsSearch(pluginCtx.router).room, 'A');
  assert.equal(getRootSearch(pluginCtx.router).settings, 'mcp');

  pluginCtx.nav.closeSettings();
  await waitForRouter(pluginCtx.router);
  assert.equal(pluginCtx.router.state.location.pathname, '/plugins/onebot-v11');
  assert.equal(getPluginsSearch(pluginCtx.router).room, 'A');
  assert.equal(getRootSearch(pluginCtx.router).settings, undefined);

  const { router, history, nav } = await createTestRouter(['/chat/A']);
  nav.openSettings('General');
  await waitForRouter(router);

  nav.openPluginConsole(undefined);
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/plugins');
  assert.equal(getPluginsSearch(router).room, 'A');
  assert.equal(getRootSearch(router).settings, undefined);
  const lenBeforeAutoSelect = history.length;

  nav.openSettings('Plugins');
  await waitForRouter(router);
  nav.selectPlugin('onebot-v11', { replace: true });
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/plugins/onebot-v11');
  assert.equal(getPluginsSearch(router).room, 'A');
  assert.equal(getRootSearch(router).settings, 'plugins');
  assert.equal(history.length, lenBeforeAutoSelect + 1);

  nav.selectPlugin('other-plugin');
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/plugins/other-plugin');
  assert.equal(getPluginsSearch(router).room, 'A');
  assert.equal(getRootSearch(router).settings, undefined);

  history.back();
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/plugins/onebot-v11');

  nav.clearPluginRoom();
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/plugins/onebot-v11');
  assert.equal(getPluginsSearch(router).room, undefined);

  nav.backToChat('A');
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/chat/A');

  nav.backToChat(undefined);
  await waitForRouter(router);
  assert.equal(router.state.location.pathname, '/');
});

test('async race identity check ignores settings changes and catches route or draft switches', async () => {
  const { router, nav } = await createTestRouter(['/']);
  nav.newChat('/repo/a');
  await waitForRouter(router);
  const originDraft = nav.getCurrentIdentity();

  nav.openSettings('General');
  await waitForRouter(router);
  assert.equal(isSameNavigationIdentity(originDraft, nav.getCurrentIdentity()), true);

  nav.switchSettingsTab('Skills');
  await waitForRouter(router);
  assert.equal(isSameNavigationIdentity(originDraft, nav.getCurrentIdentity()), true);

  nav.closeSettings();
  await waitForRouter(router);
  assert.equal(isSameNavigationIdentity(originDraft, nav.getCurrentIdentity()), true);

  nav.newChat('/repo/a');
  await waitForRouter(router);
  assert.equal(isSameNavigationIdentity(originDraft, nav.getCurrentIdentity()), false);

  nav.newChat('/repo/b');
  await waitForRouter(router);
  assert.equal(isSameNavigationIdentity(originDraft, nav.getCurrentIdentity()), false);

  nav.openChat('B');
  await waitForRouter(router);
  assert.equal(isSameNavigationIdentity(originDraft, nav.getCurrentIdentity()), false);

  nav.openPluginConsole('onebot-v11');
  await waitForRouter(router);
  assert.equal(isSameNavigationIdentity(originDraft, nav.getCurrentIdentity()), false);
});

test('draft key, SessionView key, plugin workspace scope, and share modal preservation helpers behave cleanly', () => {
  // Initial draft key remains stable across workspace bind/unbind.
  assert.equal(deriveDraftKey(''), 'token:initial');
  assert.equal(deriveDraftKey('tok-1'), 'token:tok-1');

  // Same-workspace new draft gets a distinct SessionView mount key while sharing persistence key.
  assert.equal(deriveSessionKey(undefined, '/repo/a'), 'draft:/repo/a');
  assert.notEqual(
    deriveSessionViewKey(undefined, deriveDraftKey('tok-1')),
    deriveSessionViewKey(undefined, deriveDraftKey('tok-2')),
  );
  const room = makeRoom({ id: 'room-9' });
  assert.equal(deriveSessionViewKey(room, deriveDraftKey('tok-1')), 'room-9');

  // Plugin console immediately hides stale plugins from another workspace.
  const loaded = { workspacePath: '/repo/a', items: [{ id: 'p1' }] };
  assert.deepEqual(resolveWorkspaceScopedPlugins(loaded, '/repo/a'), [{ id: 'p1' }]);
  assert.deepEqual(resolveWorkspaceScopedPlugins(loaded, '/repo/b'), []);

  // Share modal stays open only when navigating to the explicitly preserved room path.
  assert.equal(resolveShareModalCloseOnRouteChange('/chat/new-room', '/chat/new-room'), false);
  assert.equal(resolveShareModalCloseOnRouteChange('/chat/new-room', '/chat/other'), true);
  assert.equal(resolveShareModalCloseOnRouteChange(null, '/chat/new-room'), true);
});

test('resolveRoomDeletionTarget follows workspace-first fallback and skips non-active views', () => {
  const wsA1 = makeRoom({ id: 'ws-a-1', workspacePath: '/repo/a' });
  const wsA2 = makeRoom({ id: 'ws-a-2', workspacePath: '/repo/a' });
  const ind1 = makeRoom({ id: 'ind-1', workspacePath: '' });
  const ind2 = makeRoom({ id: 'ind-2', workspacePath: '' });

  assert.deepEqual(
    resolveRoomDeletionTarget({
      deletedRoom: wsA1,
      remainingRooms: [ind1, wsA2],
      currentIdentity: { kind: 'room', roomId: wsA1.id },
    }),
    { kind: 'room', roomId: 'ws-a-2' },
  );

  assert.deepEqual(
    resolveRoomDeletionTarget({
      deletedRoom: wsA1,
      remainingRooms: [ind1],
      currentIdentity: { kind: 'room', roomId: wsA1.id },
    }),
    { kind: 'draft', workspacePath: '/repo/a' },
  );

  assert.deepEqual(
    resolveRoomDeletionTarget({
      deletedRoom: ind1,
      remainingRooms: [wsA1, ind2],
      currentIdentity: { kind: 'room', roomId: ind1.id },
    }),
    { kind: 'room', roomId: 'ind-2' },
  );

  assert.deepEqual(
    resolveRoomDeletionTarget({
      deletedRoom: ind1,
      remainingRooms: [wsA1],
      currentIdentity: { kind: 'room', roomId: ind1.id },
    }),
    { kind: 'draft', workspacePath: '' },
  );

  assert.equal(
    resolveRoomDeletionTarget({
      deletedRoom: wsA1,
      remainingRooms: [wsA2],
      currentIdentity: { kind: 'room', roomId: wsA2.id },
    }),
    null,
  );

  assert.equal(
    resolveRoomDeletionTarget({
      deletedRoom: wsA1,
      remainingRooms: [wsA2],
      currentIdentity: { kind: 'plugin-console', pluginId: 'onebot-v11', roomId: wsA1.id },
    }),
    null,
  );
});

test('route state helpers distinguish loading, error, missing, and ready', () => {
  assert.equal(resolveChatRouteViewState({ roomExists: true, loadState: 'loading' }), 'ready');
  assert.equal(resolveChatRouteViewState({ roomExists: false, loadState: 'loading' }), 'loading');
  assert.equal(resolveChatRouteViewState({ roomExists: false, loadState: 'error' }), 'error');
  assert.equal(resolveChatRouteViewState({ roomExists: false, loadState: 'ready' }), 'not_found');

  assert.equal(
    resolvePluginSourceRoomState({ roomId: undefined, roomExists: false, loadState: 'loading' }),
    'none',
  );
  assert.equal(
    resolvePluginSourceRoomState({ roomId: 'r1', roomExists: true, loadState: 'loading' }),
    'found',
  );
  assert.equal(
    resolvePluginSourceRoomState({ roomId: 'r1', roomExists: false, loadState: 'loading' }),
    'loading',
  );
  assert.equal(
    resolvePluginSourceRoomState({ roomId: 'r1', roomExists: false, loadState: 'error' }),
    'error',
  );
  assert.equal(
    resolvePluginSourceRoomState({ roomId: 'r1', roomExists: false, loadState: 'ready' }),
    'missing',
  );
});

test('room and workspace sync tracker prevents stale reload snapshots from erasing mutations', () => {
  const tracker = createRoomSyncTracker();
  const baseline = tracker.captureLoadBaseline();

  // Room C created while slow initial load is in flight with stale snapshot [].
  const roomC = makeRoom({ id: 'C', title: 'New C', updatedAt: 5000 });
  tracker.recordRoomUpsert(roomC);
  const reconciledEmpty = tracker.reconcileRooms([], baseline);
  assert.deepEqual(reconciledEmpty.map((r) => r.id), ['C']);
  assert.equal(
    resolveChatRouteViewState({
      roomExists: reconciledEmpty.some((r) => r.id === 'C'),
      loadState: 'ready',
    }),
    'ready',
  );

  // Room A deleted and Room B renamed while snapshot still holds old A and old B.
  const b2 = tracker.captureLoadBaseline();
  const oldA = makeRoom({ id: 'A', title: 'Old A', updatedAt: 1000 });
  const oldB = makeRoom({ id: 'B', title: 'Old B', updatedAt: 2000 });
  const renamedB = makeRoom({ id: 'B', title: 'Renamed B', updatedAt: 6000 });
  tracker.recordRoomDelete('A');
  tracker.recordRoomUpsert(renamedB);
  const reconciled = tracker.reconcileRooms([oldA, oldB], b2);
  assert.deepEqual(
    reconciled.map((r) => ({ id: r.id, title: r.title })),
    [{ id: 'B', title: 'Renamed B' }],
  );

  // Fresh reload after mutations sees authoritative snapshot cleanly.
  const b3 = tracker.captureLoadBaseline();
  assert.deepEqual(tracker.reconcileRooms([oldB], b3).map((r) => r.title), ['Old B']);

  // Workspace mutations survive stale reload snapshots too.
  const wb = tracker.captureLoadBaseline();
  tracker.recordWorkspaceDelete('/repo/old');
  tracker.recordWorkspaceUpsert(makeWorkspace('/repo/new', 3000));
  assert.deepEqual(
    tracker.reconcileWorkspaces([makeWorkspace('/repo/old')], wb).map((w) => w.path),
    ['/repo/new'],
  );
});

test('plugin update check and confirm ignore stale cross-plugin and cross-workspace responses', async () => {
  const makePlugin = (id: string, sourceDir: string): InstalledPlugin => ({
    id,
    name: `Plugin ${id}`,
    version: '1.0.0',
    sourceDir,
  } as InstalledPlugin);

  const makePreview = (sourceDir: string, digest: string): PluginPreview => ({
    sourceDir,
    digest,
    manifest: { name: `Preview ${sourceDir}`, version: '2.0.0' },
  } as unknown as PluginPreview);

  const pluginA = makePlugin('a', 'src/a');
  const delayedPreview = createDeferred<PluginPreview>();
  let currentCtx = { workspacePath: '/repo/1', pluginId: 'a' };
  let currentSeq = 1;

  // Same-workspace switch A -> B while A's preview is in flight.
  const checkPromise = executeCheckPluginUpdate({
    plugin: pluginA,
    workspacePath: '/repo/1',
    seq: 1,
    getCurrentContext: () => currentCtx,
    getCurrentSeq: () => currentSeq,
    previewPluginFn: () => delayedPreview.promise,
  });

  currentCtx = { workspacePath: '/repo/1', pluginId: 'b' };
  currentSeq = 2;
  delayedPreview.resolve(makePreview('src/a', 'a-digest'));
  assert.deepEqual(await checkPromise, { kind: 'stale' });

  // Cross-workspace switch /repo/1 -> /repo/2 while A's preview is in flight.
  const delayedCrossWs = createDeferred<PluginPreview>();
  currentCtx = { workspacePath: '/repo/1', pluginId: 'a' };
  currentSeq = 3;
  const crossWsCheck = executeCheckPluginUpdate({
    plugin: pluginA,
    workspacePath: '/repo/1',
    seq: 3,
    getCurrentContext: () => currentCtx,
    getCurrentSeq: () => currentSeq,
    previewPluginFn: () => delayedCrossWs.promise,
  });
  currentCtx = { workspacePath: '/repo/2', pluginId: 'a' };
  currentSeq = 4;
  delayedCrossWs.resolve(makePreview('src/a', 'a-digest'));
  assert.deepEqual(await crossWsCheck, { kind: 'stale' });

  // Pending update for A is hidden on B and confirm refuses to install A from B.
  const pendingA = {
    workspacePath: '/repo/1',
    pluginId: 'a',
    preview: makePreview('src/a', 'a-digest'),
  };
  assert.equal(resolveVisiblePendingUpdate(pendingA, { workspacePath: '/repo/1', pluginId: 'b' }), null);
  assert.equal(resolveVisiblePendingUpdate(pendingA, { workspacePath: '/repo/2', pluginId: 'a' }), null);
  assert.deepEqual(
    resolveVisiblePendingUpdate(pendingA, { workspacePath: '/repo/1', pluginId: 'a' }),
    pendingA,
  );

  let installCalls = 0;
  const aborted = await executeConfirmPluginUpdate({
    pending: pendingA,
    currentContext: { workspacePath: '/repo/1', pluginId: 'b' },
    seq: 5,
    getCurrentContext: () => ({ workspacePath: '/repo/1', pluginId: 'b' }),
    getCurrentSeq: () => 5,
    installPluginFn: async () => {
      installCalls += 1;
      return { plugin: pluginA };
    },
  });
  assert.deepEqual(aborted, { kind: 'aborted' });
  assert.equal(installCalls, 0);

  // When context matches A, check + confirm succeeds.
  currentCtx = { workspacePath: '/repo/1', pluginId: 'a' };
  currentSeq = 6;
  const validCheck = await executeCheckPluginUpdate({
    plugin: pluginA,
    workspacePath: '/repo/1',
    seq: 6,
    getCurrentContext: () => currentCtx,
    getCurrentSeq: () => currentSeq,
    previewPluginFn: async () => makePreview('src/a', 'a-digest'),
  });
  assert.equal(validCheck.kind, 'update_available');
  const installed = await executeConfirmPluginUpdate({
    pending: validCheck.kind === 'update_available' ? validCheck.pending : null,
    currentContext: currentCtx,
    seq: 7,
    getCurrentContext: () => currentCtx,
    getCurrentSeq: () => 7,
    installPluginFn: async (input) => {
      installCalls += 1;
      assert.deepEqual(input, { sourceDir: 'src/a', expectedDigest: 'a-digest' });
      return { plugin: pluginA };
    },
  });
  assert.equal(installCalls, 1);
  assert.deepEqual(installed, {
    kind: 'installed',
    plugin: pluginA,
    isStillCurrent: true,
    sameWorkspace: true,
  });
});

test('Forward after closing Settings and promoting draft skips consumed draft and handles deleted room', async () => {
  // Explicit draft created with newChat().
  const r1 = await createTestRouter(['/chat/old']);
  r1.nav.newChat('/repo/a');
  await waitForRouter(r1.router);
  r1.nav.openSettings('General');
  await waitForRouter(r1.router);
  r1.nav.closeSettings();
  await waitForRouter(r1.router);
  r1.nav.replaceWithChat('C');
  await waitForRouter(r1.router);
  assert.equal(r1.router.state.location.pathname, '/chat/C');

  r1.history.forward();
  await waitForRouter(r1.router);
  assert.equal(r1.router.state.location.pathname, '/chat/C');
  assert.equal(getRootSearch(r1.router).settings, undefined);

  // Initial `/` draft (empty draftToken).
  const r2 = await createTestRouter(['/']);
  r2.nav.openSettings('General');
  await waitForRouter(r2.router);
  r2.nav.closeSettings();
  await waitForRouter(r2.router);
  r2.nav.replaceWithChat('C');
  await waitForRouter(r2.router);
  r2.history.forward();
  await waitForRouter(r2.router);
  assert.equal(r2.router.state.location.pathname, '/chat/C');
  assert.equal(getRootSearch(r2.router).settings, undefined);

  // If the promoted room was later deleted, Forward replaces stale entry with a fresh draft.
  const r3 = await createTestRouter(['/chat/old']);
  r3.nav.newChat('/repo/a');
  await waitForRouter(r3.router);
  r3.nav.openSettings('General');
  await waitForRouter(r3.router);
  r3.nav.closeSettings();
  await waitForRouter(r3.router);
  r3.nav.replaceWithChat('C');
  await waitForRouter(r3.router);
  r3.nav.markRoomDeleted('C');
  r3.history.forward();
  await waitForRouter(r3.router);
  assert.equal(r3.router.state.location.pathname, '/');
  assert.equal(getRootSearch(r3.router).settings, undefined);
  const freshDraft = r3.nav.getCurrentIdentity();
  assert.equal(freshDraft.kind, 'draft');
  if (freshDraft.kind === 'draft') {
    assert.ok(freshDraft.draftToken.length > 0);
  }
});

test('async BACK during draft promotion tolerates Settings tab switch/close and cancels on leave', async () => {
  const setupAsyncBack = async () => {
    const ctx = await createTestRouter(['/chat/old']);
    const originalBack = ctx.history.back.bind(ctx.history);
    const triggerBack: Array<() => void> = [];
    ctx.history.back = (opts) => {
      triggerBack.push(() => originalBack(opts));
    };
    ctx.nav.newChat('/repo/a');
    await waitForRouter(ctx.router);
    ctx.nav.openSettings('Personas');
    await waitForRouter(ctx.router);
    return {
      ...ctx,
      flushBack: () => {
        const next = triggerBack.shift();
        next?.();
      },
    };
  };

  // Case A: switching Settings tab while BACK is pending must not abort draft promotion.
  const caseA = await setupAsyncBack();
  caseA.nav.replaceWithChat('C');
  caseA.nav.switchSettingsTab('General');
  await waitForRouter(caseA.router);
  caseA.flushBack();
  await waitForRouter(caseA.router);
  assert.equal(caseA.router.state.location.pathname, '/chat/C');
  assert.equal(getRootSearch(caseA.router).settings, 'general');

  caseA.nav.closeSettings();
  caseA.flushBack();
  await waitForRouter(caseA.router);
  assert.equal(caseA.router.state.location.pathname, '/chat/C');
  assert.equal(getRootSearch(caseA.router).settings, undefined);

  caseA.history.back();
  caseA.flushBack();
  await waitForRouter(caseA.router);
  assert.equal(caseA.router.state.location.pathname, '/chat/old');

  // Case B: closing Settings while BACK is pending must land on /chat/C without overshooting.
  const caseB = await setupAsyncBack();
  caseB.nav.replaceWithChat('C');
  caseB.nav.closeSettings();
  caseB.flushBack();
  await waitForRouter(caseB.router);
  assert.equal(caseB.router.state.location.pathname, '/chat/C');
  assert.equal(getRootSearch(caseB.router).settings, undefined);

  // Case C: navigating to another room while BACK is pending cancels the promotion cleanly.
  const caseC = await setupAsyncBack();
  caseC.nav.replaceWithChat('C');
  caseC.nav.openChat('B');
  await waitForRouter(caseC.router);
  caseC.flushBack();
  await waitForRouter(caseC.router);
  assert.equal(caseC.router.state.location.pathname, '/chat/B');
});

test('executeRefreshExtensions reads latest workspace context and rejects stale responses', async () => {
  let currentCtx = { workspacePath: '/repo/A', personaId: 'p1' };
  let currentSeq = 0;
  const requestedWorkspaces: string[] = [];

  const stableRefresh = () => {
    const seq = ++currentSeq;
    return executeRefreshExtensions({
      seq,
      getCurrentSeq: () => currentSeq,
      getCurrentContext: () => currentCtx,
      fetchCapabilities: async ({ workspacePath }) => {
        requestedWorkspaces.push(workspacePath);
        if (workspacePath === '/repo/A') {
          await delayedA.promise;
          return { skills: ['skill-A'] };
        }
        return { skills: ['skill-B'] };
      },
      fetchPlugins: async () => null,
    });
  };

  const delayedA = createDeferred<void>();
  const staleAPromise = stableRefresh();

  // Switch to workspace B while A is still in flight.
  currentCtx = { workspacePath: '/repo/B', personaId: 'p1' };
  const bResult = await stableRefresh();
  assert.deepEqual(bResult, {
    kind: 'applied',
    context: { workspacePath: '/repo/B', personaId: 'p1' },
    capabilities: { skills: ['skill-B'] },
    pluginRes: null,
  });

  // Late completion from workspace A must be discarded.
  delayedA.resolve();
  assert.deepEqual(await staleAPromise, { kind: 'stale' });

  // Calling the previously captured stable callback after entering B fetches B, never A.
  const afterSwitchResult = await stableRefresh();
  assert.deepEqual(afterSwitchResult, {
    kind: 'applied',
    context: { workspacePath: '/repo/B', personaId: 'p1' },
    capabilities: { skills: ['skill-B'] },
    pluginRes: null,
  });
  assert.deepEqual(requestedWorkspaces, ['/repo/A', '/repo/B', '/repo/B']);
});

test('applyRoomReplacement never resurrects deleted or missing rooms', () => {
  const tracker = createRoomSyncTracker();
  const roomC = makeRoom({ id: 'C', title: 'Original C', updatedAt: 2000 });
  const renamedC = makeRoom({ id: 'C', title: 'Renamed C', updatedAt: 3000 });

  // Normal update on existing room succeeds and survives a stale reload.
  const baseline1 = tracker.captureLoadBaseline();
  const updatedRes = applyRoomReplacement([roomC], renamedC, tracker);
  assert.equal(updatedRes.applied, true);
  assert.equal(updatedRes.rooms[0]?.title, 'Renamed C');
  assert.equal(tracker.reconcileRooms([roomC], baseline1)[0]?.title, 'Renamed C');

  // Delete C -> late PATCH rename must not re-insert C or clear tombstone.
  const baseline2 = tracker.captureLoadBaseline();
  tracker.recordRoomDelete('C');
  const lateAfterDelete = applyRoomReplacement([], renamedC, tracker);
  assert.equal(lateAfterDelete.applied, false);
  assert.deepEqual(lateAfterDelete.rooms, []);
  assert.equal(tracker.isRoomDeleted('C'), true);
  assert.deepEqual(tracker.reconcileRooms([roomC], baseline2), []);

  // Even after a fresh reload clears tombstones, missing rooms are never re-inserted by replaceRoom.
  assert.deepEqual(tracker.reconcileRooms([], tracker.captureLoadBaseline()), []);
  const lateAfterFreshReload = applyRoomReplacement([], renamedC, tracker);
  assert.equal(lateAfterFreshReload.applied, false);
  assert.deepEqual(lateAfterFreshReload.rooms, []);
});

test('consumed draft guard persists across router reload via sessionStorage with TTL and cap', async () => {
  const storageMap = new Map<string, string>();
  const mockStorage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storageMap.set(key, value);
    },
  };

  let clock = 1_000_000;
  const noop = () => null;
  const makeRouteTree = () =>
    buildRouteTree({
      RootComponent: noop,
      NotFoundComponent: noop,
      NewChatComponent: noop,
      ChatRoomComponent: noop,
      PluginsLayoutComponent: noop,
    });

  const history = createMemoryHistory({ initialEntries: ['/chat/old'] });
  const router1 = createTypedRouter(makeRouteTree(), {
    history,
    isServer: false,
    origin: 'http://localhost',
  });
  await router1.load();
  const nav1 = createNavigationController(router1, { storage: mockStorage, now: () => clock });

  nav1.newChat('/repo/a');
  await waitForRouter(router1);
  nav1.openSettings('General');
  await waitForRouter(router1);
  nav1.closeSettings();
  await waitForRouter(router1);
  nav1.replaceWithChat('C');
  await waitForRouter(router1);
  assert.equal(router1.state.location.pathname, '/chat/C');

  // Simulate full page reload on /chat/C with preserved history stack and sessionStorage.
  const router2 = createTypedRouter(makeRouteTree(), {
    history,
    isServer: false,
    origin: 'http://localhost',
  });
  await router2.load();
  createNavigationController(router2, { storage: mockStorage, now: () => clock });

  history.forward();
  await waitForRouter(router2);
  assert.equal(router2.state.location.pathname, '/chat/C');
  assert.equal(getRootSearch(router2).settings, undefined);

  // Verify TTL expiration and maxEntries bound.
  const boundedStore = createConsumedDraftsStore({
    storage: mockStorage,
    now: () => clock,
    maxEntries: 2,
    ttlMs: 1000,
  });
  boundedStore.markConsumed('t1', 'r1');
  clock += 10;
  boundedStore.markConsumed('t2', 'r2');
  clock += 10;
  boundedStore.markConsumed('t3', 'r3');
  assert.equal(boundedStore.getConsumedRoom('t1'), undefined);
  assert.equal(boundedStore.getConsumedRoom('t2'), 'r2');
  assert.equal(boundedStore.getConsumedRoom('t3'), 'r3');
  clock += 1500;
  assert.equal(boundedStore.getConsumedRoom('t3'), undefined);

  // Opening a fresh `/` at index 0 clears any stale `__initial__` consumed marker.
  const freshStore = createConsumedDraftsStore({ storage: mockStorage, now: () => clock });
  freshStore.markConsumed('__initial__', 'room-old');
  const freshHistory = createMemoryHistory({ initialEntries: ['/'] });
  const freshRouter = createTypedRouter(makeRouteTree(), {
    history: freshHistory,
    isServer: false,
    origin: 'http://localhost',
  });
  await freshRouter.load();
  const freshNav = createNavigationController(freshRouter, {
    storage: mockStorage,
    now: () => clock,
  });
  freshNav.openSettings('General');
  await waitForRouter(freshRouter);
  freshNav.closeSettings();
  await waitForRouter(freshRouter);
  assert.equal(freshRouter.state.location.pathname, '/');
  assert.equal(getRootSearch(freshRouter).settings, undefined);
});
