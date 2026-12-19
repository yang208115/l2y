import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgyQuotaGroup, AgyUsageSnapshot } from '@l2y/shared';
import {
  formatAgyBucketLabel,
  formatAgyResetCountdown,
  getAgyQuotaLevel,
  matchAgyGroupForModel,
  summarizeAgyQuota,
} from '../src/agyUsage.ts';

const SAMPLE_GROUPS: AgyQuotaGroup[] = [
  {
    name: 'Gemini Models',
    models: [
      'Gemini Neon',
      'Gemini Carbon',
      'Gemini Helium',
      'Gemini Hydrogen',
      'Orchestrator (Neon)',
      'Orchestrator (Carbon)',
    ],
    buckets: [
      {
        id: 'gemini-weekly',
        name: 'Weekly Limit Remaining',
        window: 'weekly',
        remainingFraction: 0.15,
        remainingPercent: 15,
      },
      {
        id: 'gemini-5h',
        name: 'Five Hour Limit Remaining',
        window: '5h',
        remainingFraction: 0.94,
        remainingPercent: 94,
      },
    ],
  },
  {
    name: 'Claude and GPT models',
    models: ['Claude Opus 5.5', 'Claude Sonnet 5.5'],
    buckets: [
      {
        id: '3p-weekly',
        name: 'Weekly Limit Remaining',
        window: 'weekly',
        remainingFraction: 0.45,
        remainingPercent: 45,
      },
      {
        id: '3p-5h',
        name: 'Five Hour Limit Remaining',
        window: '5h',
        remainingFraction: 1,
        remainingPercent: 100,
      },
    ],
  },
];

test('getAgyQuotaLevel maps remaining percentage to ok, warn, and danger thresholds', () => {
  assert.equal(getAgyQuotaLevel(100), 'ok');
  assert.equal(getAgyQuotaLevel(21), 'ok');
  assert.equal(getAgyQuotaLevel(20), 'warn');
  assert.equal(getAgyQuotaLevel(6), 'warn');
  assert.equal(getAgyQuotaLevel(5), 'danger');
  assert.equal(getAgyQuotaLevel(0), 'danger');
});

test('formatAgyBucketLabel returns concise Chinese labels for weekly and 5h windows', () => {
  assert.equal(formatAgyBucketLabel({ window: 'weekly', name: 'Weekly Limit Remaining' }), '周限额');
  assert.equal(formatAgyBucketLabel({ window: '5h', name: 'Five Hour Limit Remaining' }), '5 小时限额');
  assert.equal(formatAgyBucketLabel({ window: 'other', name: 'Daily Cap' }), 'Daily Cap');
});

test('formatAgyResetCountdown formats expired, sub-minute, minutes, hours, and days cleanly', () => {
  const now = 1_700_000_000_000;
  assert.equal(formatAgyResetCountdown(undefined, now), '');
  assert.equal(formatAgyResetCountdown(now - 1000, now), '即将重置');
  assert.equal(formatAgyResetCountdown(now + 20_000, now), '1分钟内重置');
  assert.equal(formatAgyResetCountdown(now + 12 * 60_000, now), '12分钟后重置');
  assert.equal(formatAgyResetCountdown(now + (4 * 60 + 7) * 60_000, now), '4小时 7分后重置');
  assert.equal(formatAgyResetCountdown(now + 2 * 60 * 60_000, now), '2小时后重置');
  assert.equal(formatAgyResetCountdown(now + (4 * 24 + 9) * 60 * 60_000, now), '4天 9小时后重置');
  assert.equal(formatAgyResetCountdown(now + 3 * 24 * 60 * 60_000, now), '3天后重置');
});

test('matchAgyGroupForModel matches exact, thought-suffixed, Orchestrator, and keyword-fallback models', () => {
  assert.equal(matchAgyGroupForModel(SAMPLE_GROUPS, 'Gemini Neon (Medium)')?.name, 'Gemini Models');
  assert.equal(matchAgyGroupForModel(SAMPLE_GROUPS, 'Orchestrator (Neon)')?.name, 'Gemini Models');
  assert.equal(matchAgyGroupForModel(SAMPLE_GROUPS, 'Claude Opus 5.5 High')?.name, 'Claude and GPT models');
  assert.equal(matchAgyGroupForModel(SAMPLE_GROUPS, undefined, 'gemini-future-model')?.name, 'Gemini Models');
  assert.equal(matchAgyGroupForModel(SAMPLE_GROUPS, undefined, 'claude-next')?.name, 'Claude and GPT models');
  assert.equal(matchAgyGroupForModel(SAMPLE_GROUPS, 'Unknown Model', 'foo-bar'), undefined);
});

test('summarizeAgyQuota computes minimum remaining percent, level, and tooltip', () => {
  assert.equal(summarizeAgyQuota(null), null);
  const usage: AgyUsageSnapshot = {
    available: true,
    fetchedAt: 1_700_000_000_000,
    groups: SAMPLE_GROUPS,
  };

  const geminiSummary = summarizeAgyQuota(usage, 'Gemini Neon Medium');
  assert.ok(geminiSummary);
  assert.equal(geminiSummary.activeGroup?.name, 'Gemini Models');
  assert.equal(geminiSummary.minRemainingPercent, 15);
  assert.equal(geminiSummary.level, 'warn');
  assert.match(geminiSummary.tooltip, /周限额剩余 15%/);
  assert.match(geminiSummary.tooltip, /5 小时限额剩余 94%/);

  const claudeSummary = summarizeAgyQuota(usage, 'Claude Sonnet 5.5');
  assert.ok(claudeSummary);
  assert.equal(claudeSummary.minRemainingPercent, 45);
  assert.equal(claudeSummary.level, 'ok');
});
