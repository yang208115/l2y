import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DailyTokenStatsPoint } from '@l2y/shared';

process.env.NODE_ENV = 'test';
const { createMemoryHistory } = await import('@tanstack/react-router');

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../'))
      && specifier.endsWith('.js')
      && context.parentURL?.startsWith('file:')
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
  buildTimelineDays,
  computeNiceAxisMax,
  formatShortDateLabel,
  resolveTimeRangeSinceMs,
} = await import('../src/components/settings/globalUsageHelpers.ts');

const { buildRouteTree, createTypedRouter } = await import('../src/router/route-tree.ts');
const {
  createNavigationController,
  extractNavigationIdentity,
} = await import('../src/router/navigation.ts');

function sampleDay(date: string, totalTokens: number): DailyTokenStatsPoint {
  return {
    date,
    taskCount: 2,
    stepCount: 5,
    inputTokens: Math.floor(totalTokens * 0.8),
    outputTokens: totalTokens - Math.floor(totalTokens * 0.8),
    totalTokens,
    cachedInputTokens: Math.floor(totalTokens * 0.5),
    reasoningTokens: 100,
    byAgentTokens: {
      personal: 0,
      codex: Math.floor(totalTokens * 0.4),
      agy: totalTokens - Math.floor(totalTokens * 0.4),
    },
  };
}

test('resolveTimeRangeSinceMs anchors today, 7d, and 30d at local midnight', () => {
  const now = new Date(2026, 11, 26, 16, 7, 35, 123);
  assert.equal(resolveTimeRangeSinceMs('all', now), undefined);

  const todayMs = resolveTimeRangeSinceMs('today', now);
  assert.equal(todayMs, new Date(2026, 11, 26, 0, 0, 0, 0).getTime());

  const sevenDaysMs = resolveTimeRangeSinceMs('7d', now);
  assert.equal(sevenDaysMs, new Date(2026, 11, 20, 0, 0, 0, 0).getTime());

  const thirtyDaysMs = resolveTimeRangeSinceMs('30d', now);
  assert.equal(thirtyDaysMs, new Date(2026, 10, 27, 0, 0, 0, 0).getTime());
});

test('buildTimelineDays and computeNiceAxisMax produce clean calendar timelines and axis scales', () => {
  const now = new Date(2026, 11, 26, 16, 0, 0, 0);
  const sparse = [
    sampleDay('2026-12-22', 12_000),
    sampleDay('2026-12-26', 48_000),
  ];

  const todayTimeline = buildTimelineDays(sparse, 'today', now);
  assert.equal(todayTimeline.length, 1);
  assert.equal(todayTimeline[0].date, '2026-12-26');
  assert.equal(todayTimeline[0].totalTokens, 48_000);

  const weekTimeline = buildTimelineDays(sparse, '7d', now);
  assert.equal(weekTimeline.length, 7);
  assert.equal(weekTimeline[0].date, '2026-12-20');
  assert.equal(weekTimeline[0].totalTokens, 0);
  assert.equal(weekTimeline[2].date, '2026-12-22');
  assert.equal(weekTimeline[2].totalTokens, 12_000);
  assert.equal(weekTimeline[6].date, '2026-12-26');
  assert.equal(weekTimeline[6].totalTokens, 48_000);

  const shortAll = buildTimelineDays(sparse, 'all', now);
  assert.equal(shortAll.length, 5);
  assert.equal(shortAll[0].date, '2026-12-22');
  assert.equal(shortAll[4].date, '2026-12-26');

  const longHistory = [
    sampleDay('2026-10-01', 9000),
    sampleDay('2026-12-25', 30_000),
  ];
  const cappedAll = buildTimelineDays(longHistory, 'all', now);
  assert.equal(cappedAll.length, 30);
  assert.equal(cappedAll[0].date, '2026-11-27');
  assert.equal(cappedAll[28].date, '2026-12-25');

  assert.equal(formatShortDateLabel('2026-12-05'), '12/5');
  assert.equal(computeNiceAxisMax(0), 0);
  assert.equal(computeNiceAxisMax(83_200_000), 100_000_000);
  assert.equal(computeNiceAxisMax(61_550_000), 80_000_000);
  assert.equal(computeNiceAxisMax(21_000), 25_000);
});

test('/usage dedicated page route preserves origin room context and composes cleanly with Settings modal', async () => {
  const noop = () => null;
  const routeTree = buildRouteTree({
    RootComponent: noop,
    NotFoundComponent: noop,
    NewChatComponent: noop,
    ChatRoomComponent: noop,
    PluginsLayoutComponent: noop,
    UsageComponent: noop,
  });
  const history = createMemoryHistory({ initialEntries: ['/chat/room-abc'] });
  const router = createTypedRouter(routeTree, {
    history,
    isServer: false,
    origin: 'http://localhost',
  });
  await router.load();
  const nav = createNavigationController(router, { storage: null });
  const settle = async () => {
    await Promise.resolve();
    await router.load();
  };

  nav.openUsageStats();
  await settle();
  assert.equal(router.state.location.pathname, '/usage');
  assert.deepEqual(extractNavigationIdentity(router), {
    kind: 'usage',
    roomId: 'room-abc',
  });

  // Opening Settings while on /usage keeps /usage and preserves ?room=room-abc
  nav.openSettings('General');
  await settle();
  assert.equal(router.state.location.pathname, '/usage');
  assert.match(router.state.location.searchStr, /room=room-abc/);
  assert.match(router.state.location.searchStr, /settings=general/);

  nav.closeSettings();
  await settle();
  assert.equal(router.state.location.pathname, '/usage');
  assert.doesNotMatch(router.state.location.searchStr, /settings=/);

  // Switching from /usage to /plugins carries over the same source room
  nav.openPluginConsole();
  await settle();
  assert.equal(router.state.location.pathname, '/plugins');
  assert.deepEqual(extractNavigationIdentity(router), {
    kind: 'plugin-console',
    roomId: 'room-abc',
  });
});
