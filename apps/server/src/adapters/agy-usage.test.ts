import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AgyUsageService,
  agyQuotaRefreshMs,
  formatAgyUsageError,
  parseAgyUsagePayload,
} from './agy-usage.js';

const SAMPLE_AGY_USAGE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response:
    'Gemini Models\tWeekly Limit Remaining\t15%\t2026-12-20T04:04:29Z\n'
    + 'Gemini Models\tFive Hour Limit Remaining\t94%\t2026-12-19T09:39:02Z\n'
    + 'Claude and GPT models\tWeekly Limit Remaining\t45%\t2026-12-23T14:47:39Z\n'
    + 'Claude and GPT models\tFive Hour Limit Remaining\t100%\t\n',
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description:
            'Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen, Orchestrator (Neon), Orchestrator (Carbon)',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              description: 'You have used some of your weekly limit, it will fully refresh in 22 hours, 31 minutes.',
              window: 'weekly',
              remaining_fraction: 0.15090663731098175,
              reset_time: '2026-12-20T04:04:29Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.943121612071991,
              reset_time: '2026-12-19T09:39:02Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.44867128133773804,
              reset_time: '2026-12-23T14:47:39Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
});

test('parseAgyUsagePayload parses structured JSON groups, models, fractions, and reset timestamps', () => {
  const snapshot = parseAgyUsagePayload(SAMPLE_AGY_USAGE_JSON, 1_700_000_000_000);
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.fetchedAt, 1_700_000_000_000);
  assert.match(snapshot.description ?? '', /weekly limit/i);
  assert.equal(snapshot.groups.length, 2);

  const gemini = snapshot.groups[0];
  assert.equal(gemini.name, 'Gemini Models');
  assert.deepEqual(gemini.models, [
    'Gemini Neon',
    'Gemini Carbon',
    'Gemini Helium',
    'Gemini Hydrogen',
    'Orchestrator (Neon)',
    'Orchestrator (Carbon)',
  ]);
  assert.equal(gemini.buckets[0].id, 'gemini-weekly');
  assert.equal(gemini.buckets[0].window, 'weekly');
  assert.equal(gemini.buckets[0].remainingPercent, 15.09);
  assert.equal(gemini.buckets[0].resetsAt, Date.parse('2026-12-20T04:04:29Z'));

  const thirdParty = snapshot.groups[1];
  assert.equal(thirdParty.buckets[1].id, '3p-5h');
  assert.equal(thirdParty.buckets[1].remainingPercent, 100);
  assert.equal(thirdParty.buckets[1].resetsAt, undefined);
});

test('parseAgyUsagePayload falls back to TSV response when command.data.groups is absent', () => {
  const raw = JSON.stringify({
    status: 'SUCCESS',
    response:
      'Gemini Models\tWeekly Limit Remaining\t15%\t2026-12-20T04:04:29Z\n'
      + 'Gemini Models\tFive Hour Limit Remaining\t94%\t2026-12-19T09:39:02Z\n'
      + 'Claude and GPT models\tFive Hour Limit Remaining\t100%\t\n',
  });
  const snapshot = parseAgyUsagePayload(raw, 1000);
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.groups.length, 2);
  assert.equal(snapshot.groups[0].buckets[0].window, 'weekly');
  assert.equal(snapshot.groups[0].buckets[0].remainingPercent, 15);
  assert.equal(snapshot.groups[0].buckets[0].remainingFraction, 0.15);
  assert.equal(snapshot.groups[0].buckets[0].resetsAt, Date.parse('2026-12-20T04:04:29Z'));
  assert.equal(snapshot.groups[1].buckets[0].window, '5h');
  assert.equal(snapshot.groups[1].buckets[0].resetsAt, undefined);
});

test('parseAgyUsagePayload surfaces non-SUCCESS status and invalid JSON cleanly', () => {
  const failed = parseAgyUsagePayload(
    JSON.stringify({ status: 'ERROR', error: 'Not logged in' }),
    123,
  );
  assert.equal(failed.available, false);
  assert.equal(failed.error, 'Not logged in');
  assert.deepEqual(failed.groups, []);

  const badJson = parseAgyUsagePayload('not json at all', 456);
  assert.equal(badJson.available, false);
  assert.match(badJson.error ?? '', /解析 agy usage 输出失败/);
});

test('formatAgyUsageError maps ENOENT, timeout, and auth failures to concise messages', () => {
  assert.match(formatAgyUsageError({ code: 'ENOENT' }), /未检测到 agy CLI/);
  assert.match(formatAgyUsageError({ killed: true, signal: 'SIGTERM', message: 'Command failed' }), /超时/);
  assert.match(formatAgyUsageError({ message: 'Command failed', stderr: 'User is not logged in' }), /agy login/);
  assert.equal(formatAgyUsageError(new Error('network blip')), 'network blip');
});

test('agyQuotaRefreshMs scales caching TTL by minimum remaining percentage', () => {
  assert.equal(agyQuotaRefreshMs([{ name: 'G', models: [], buckets: [{ id: '1', name: 'W', window: 'weekly', remainingFraction: 0.5, remainingPercent: 50 }] }]), 60_000);
  assert.equal(agyQuotaRefreshMs([{ name: 'G', models: [], buckets: [{ id: '1', name: 'W', window: 'weekly', remainingFraction: 0.2, remainingPercent: 20 }] }]), 30_000);
  assert.equal(agyQuotaRefreshMs([{ name: 'G', models: [], buckets: [{ id: '1', name: 'W', window: 'weekly', remainingFraction: 0.05, remainingPercent: 5 }] }]), 15_000);
});

test('AgyUsageService supports adaptive TTL cache, refresh bypass, invalidateCache, failure backoff, and single-flight coalescing', async () => {
  let now = 10_000;
  let calls = 0;

  // Single-flight coalescing across concurrent reads
  let resolveGate!: () => void;
  const gate = new Promise<void>((resolve) => { resolveGate = resolve; });
  const customExecService = new AgyUsageService({
    now: () => now,
    failureTtlMs: 10_000,
    execUsage: async () => {
      calls += 1;
      await gate;
      return { stdout: SAMPLE_AGY_USAGE_JSON, stderr: '' };
    },
  });

  const readPromise = Promise.all([customExecService.read(), customExecService.read()]);
  resolveGate();
  const [first, second] = await readPromise;
  assert.equal(calls, 1);
  assert.equal(first.available, true);
  assert.equal(second.available, true);

  // Within adaptive 30s TTL (min remaining is 15.09% <= 20%)
  now += 29_000;
  await customExecService.read();
  assert.equal(calls, 1);

  // Past 30s TTL -> re-fetches
  now += 2_000;
  await customExecService.read();
  assert.equal(calls, 2);

  // invalidateCache forces next read to fetch without touching CLI immediately
  customExecService.invalidateCache();
  assert.equal(calls, 2);
  await customExecService.read();
  assert.equal(calls, 3);

  // refresh=true bypasses fresh cache
  await customExecService.read({ refresh: true });
  assert.equal(calls, 4);

  // Failure backoff prevents hammering CLI on repeated errors
  const failService = new AgyUsageService({
    now: () => now,
    failureTtlMs: 10_000,
    execUsage: async () => {
      calls += 1;
      throw new Error('boom');
    },
  });
  const err1 = await failService.read();
  assert.equal(err1.available, false);
  assert.equal(calls, 5);
  now += 5_000;
  const err2 = await failService.read();
  assert.equal(err2.available, false);
  assert.equal(calls, 5);
  now += 6_000;
  await failService.read();
  assert.equal(calls, 6);
});

test('AgyUsageService supports peekCache and maxAgeMs cache cap', async () => {
  let now = 100_000;
  let calls = 0;
  const service = new AgyUsageService({
    now: () => now,
    execUsage: async () => {
      calls += 1;
      return { stdout: SAMPLE_AGY_USAGE_JSON, stderr: '' };
    },
  });

  assert.equal(service.peekCache(), undefined);

  await service.read();
  assert.equal(calls, 1);

  const freshPeek = service.peekCache();
  assert.ok(freshPeek);
  assert.equal(freshPeek.fresh, true);
  assert.equal(freshPeek.snapshot.available, true);

  // Within adaptive 30s TTL and within maxAgeMs 15s -> reuse cache
  now += 10_000;
  await service.read({ maxAgeMs: 15_000 });
  assert.equal(calls, 1);

  // Still within adaptive 30s TTL (age 20s) but exceeds maxAgeMs 15s -> re-fetch
  now += 10_000;
  await service.read({ maxAgeMs: 15_000 });
  assert.equal(calls, 2);

  // invalidateCache marks cached entry as stale while preserving snapshot for inspection
  service.invalidateCache();
  const stalePeek = service.peekCache();
  assert.ok(stalePeek);
  assert.equal(stalePeek.fresh, false);
  assert.equal(stalePeek.snapshot.available, true);
});
