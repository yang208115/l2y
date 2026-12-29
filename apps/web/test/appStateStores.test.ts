import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Room, UtilityAiSettingsStatus, Workspace } from '@l2y/shared';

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
  IDLE_PET_SIGNAL,
  createCollapsedWorkspacesStore,
  createPetSignalStore,
  deriveApprovalMode,
  deriveRecentWorkspaces,
  deriveSafetyGuardReady,
  deriveSelectedAgent,
  deriveSessionKey,
  isWorkspaceCollapsed,
  resolveEffectivePetSignal,
} = await import('../src/app/state/stores.ts');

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

test('createPetSignalStore initializes idle, deduplicates identical updates, notifies on changes, and resets', () => {
  const store = createPetSignalStore();
  let notifications = 0;
  const unsubscribe = store.subscribe(() => {
    notifications += 1;
  });

  assert.deepEqual(store.getSnapshot(), IDLE_PET_SIGNAL);

  store.report({ mood: 'idle', approvalCount: 0, eventId: 0 });
  assert.equal(notifications, 0);

  const working = {
    mood: 'working' as const,
    agent: 'codex' as const,
    label: '执行中',
    approvalCount: 0,
    eventId: 1,
  };
  store.report(working);
  assert.equal(notifications, 1);
  assert.deepEqual(store.getSnapshot(), working);

  store.report({ ...working });
  assert.equal(notifications, 1);

  store.report({ ...working, label: '思考中...' });
  assert.equal(notifications, 2);

  store.report({ ...working, label: '思考中...', agent: 'agy' });
  assert.equal(notifications, 3);

  store.report({ ...working, label: '思考中...', agent: 'agy', approvalCount: 2 });
  assert.equal(notifications, 4);

  store.report({ ...working, label: '思考中...', agent: 'agy', approvalCount: 2, eventId: 9 });
  assert.equal(notifications, 5);

  store.reset();
  assert.equal(notifications, 6);
  assert.deepEqual(store.getSnapshot(), IDLE_PET_SIGNAL);

  unsubscribe();
  store.report(working);
  assert.equal(notifications, 6);
});

test('resolveEffectivePetSignal overrides idle signal on error and preserves active signals', () => {
  assert.deepEqual(resolveEffectivePetSignal(IDLE_PET_SIGNAL, '', 3), IDLE_PET_SIGNAL);
  assert.deepEqual(resolveEffectivePetSignal(IDLE_PET_SIGNAL, 'boom', 7), {
    mood: 'error',
    label: '哎呀出错了',
    approvalCount: 0,
    eventId: 7,
  });

  for (const mood of ['working', 'waiting_approval', 'question', 'celebrate'] as const) {
    const active = { mood, agent: 'personal' as const, label: mood, approvalCount: 1, eventId: 2 };
    assert.strictEqual(resolveEffectivePetSignal(active, 'boom', 8), active);
  }
});

test('createCollapsedWorkspacesStore defaults unseen workspaces to collapsed, expands, toggles, and batches', () => {
  let readCount = 0;
  const persisted: Record<string, boolean>[] = [];
  let notifications = 0;

  const store = createCollapsedWorkspacesStore(
    () => {
      readCount += 1;
      return { '/repo/a': true };
    },
    (next) => {
      persisted.push(next);
    },
  );
  store.subscribe(() => {
    notifications += 1;
  });

  assert.equal(readCount, 0);
  assert.deepEqual(store.getSnapshot(), { '/repo/a': true });
  assert.equal(readCount, 1);

  // Unseen workspaces default to collapsed
  assert.equal(isWorkspaceCollapsed(store.getSnapshot(), '/repo/a'), true);
  assert.equal(isWorkspaceCollapsed(store.getSnapshot(), '/repo/b'), true);

  store.expand('');
  assert.equal(persisted.length, 0);
  assert.equal(notifications, 0);

  // Expanding an unseen workspace persists false; repeating is a no-op
  store.expand('/repo/b');
  assert.deepEqual(store.getSnapshot(), { '/repo/a': true, '/repo/b': false });
  assert.equal(isWorkspaceCollapsed(store.getSnapshot(), '/repo/b'), false);
  assert.equal(persisted.length, 1);
  assert.equal(notifications, 1);

  store.expand('/repo/b');
  assert.equal(persisted.length, 1);
  assert.equal(notifications, 1);

  // Expanding an explicitly collapsed workspace flips it to false
  store.expand('/repo/a');
  assert.deepEqual(store.getSnapshot(), { '/repo/a': false, '/repo/b': false });
  assert.equal(persisted.length, 2);
  assert.equal(notifications, 2);

  // Toggle flips expanded <-> collapsed on both seen and unseen paths
  store.toggle('/repo/a');
  assert.equal(isWorkspaceCollapsed(store.getSnapshot(), '/repo/a'), true);
  assert.equal(persisted.length, 3);
  assert.equal(notifications, 3);

  store.toggle('/repo/c');
  assert.equal(isWorkspaceCollapsed(store.getSnapshot(), '/repo/c'), false);
  assert.equal(persisted.length, 4);
  assert.equal(notifications, 4);

  // Batch collapseAll / expandAll and no-op guards
  store.collapseAll(['/repo/a', '/repo/b', '/repo/c']);
  assert.deepEqual(store.getSnapshot(), { '/repo/a': true, '/repo/b': true, '/repo/c': true });
  assert.equal(persisted.length, 5);
  assert.equal(notifications, 5);

  store.collapseAll(['/repo/a', '/repo/b', '/repo/c']);
  assert.equal(persisted.length, 5);
  assert.equal(notifications, 5);

  store.expandAll(['/repo/a', '/repo/c']);
  assert.deepEqual(store.getSnapshot(), { '/repo/a': false, '/repo/b': true, '/repo/c': false });
  assert.equal(persisted.length, 6);
  assert.equal(notifications, 6);

  store.expandAll(['/repo/a', '/repo/c']);
  assert.equal(persisted.length, 6);
  assert.equal(notifications, 6);
});

test('deriveSafetyGuardReady handles explicit flag, apiKeySource fallback, and undefined', () => {
  assert.equal(deriveSafetyGuardReady(undefined), false);

  const base = { configured: true } as UtilityAiSettingsStatus;
  assert.equal(deriveSafetyGuardReady({ ...base, safetyGuardReady: true, apiKeySource: 'none' }), true);
  assert.equal(deriveSafetyGuardReady({ ...base, safetyGuardReady: false, apiKeySource: 'env' }), false);
  assert.equal(deriveSafetyGuardReady({ ...base, apiKeySource: 'none' }), false);
  assert.equal(deriveSafetyGuardReady({ ...base, apiKeySource: 'oauth' }), false);
  assert.equal(deriveSafetyGuardReady({ ...base, apiKeySource: 'env' }), true);
});

test('deriveApprovalMode resolves room explicit mode, legacy autoApprove, draft, and default', () => {
  assert.equal(deriveApprovalMode(makeRoom({ approvalMode: 'guard', autoApprove: true }), 'auto', 'manual'), 'guard');
  assert.equal(deriveApprovalMode(makeRoom({ approvalMode: undefined, autoApprove: true }), 'manual', 'manual'), 'auto');
  assert.equal(deriveApprovalMode(makeRoom({ approvalMode: undefined, autoApprove: false }), 'auto', 'auto'), 'manual');
  assert.equal(deriveApprovalMode(undefined, 'guard', 'manual'), 'guard');
  assert.equal(deriveApprovalMode(undefined, undefined, 'auto'), 'auto');
});

test('deriveRecentWorkspaces deduplicates, preserves order, skips empty paths, and limits output', () => {
  const workspaces = [makeWorkspace('/w1'), makeWorkspace('/w2'), makeWorkspace('/w1')];
  const rooms = [
    makeRoom({ id: 'r1', workspacePath: '' }),
    makeRoom({ id: 'r2', workspacePath: '/w2' }),
    makeRoom({ id: 'r3', workspacePath: '/w3' }),
    makeRoom({ id: 'r4', workspacePath: '/w4' }),
    makeRoom({ id: 'r5', workspacePath: '/w5' }),
    makeRoom({ id: 'r6', workspacePath: '/w6' }),
    makeRoom({ id: 'r7', workspacePath: '/w7' }),
  ];

  assert.deepEqual(deriveRecentWorkspaces(workspaces, rooms), [
    '/w1',
    '/w2',
    '/w3',
    '/w4',
    '/w5',
    '/w6',
  ]);
  assert.deepEqual(deriveRecentWorkspaces(workspaces, rooms, 3), ['/w1', '/w2', '/w3']);
});

test('deriveSessionKey and deriveSelectedAgent resolve room vs draft and empty workspace fallback', () => {
  const room = makeRoom({ id: 'room-42', workspacePath: '/repo/a' });
  assert.equal(deriveSessionKey(room, '/draft'), 'room-42');
  assert.equal(deriveSessionKey(undefined, '/draft'), 'draft:/draft');

  const agents = { 'room-42': 'agy' as const, 'draft:/draft': 'codex' as const };
  assert.equal(deriveSelectedAgent('/repo/a', 'room-42', agents), 'agy');
  assert.equal(deriveSelectedAgent('/draft', 'draft:/draft', agents), 'codex');
  assert.equal(deriveSelectedAgent('/other', 'draft:/other', agents), 'personal');
  assert.equal(deriveSelectedAgent('', 'room-42', agents), 'personal');
});
