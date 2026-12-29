import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  evaluateAgy5hQuotaBreach,
  type AgyUsageSnapshot,
  type RoomStreamEvent,
} from '@l2y/shared';
import { Hono } from 'hono';
import { AgyUsageService } from '../adapters/agy-usage.js';
import { AdapterRegistry, type AgentAdapter } from '../adapters/types.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createSettingsRoutes } from '../routes/settings.js';
import { AgyQuotaGuard, defaultAgyQuotaPollMs } from './agy-quota-guard.js';
import { ApprovalGate } from './approvals.js';
import { ArtifactStore } from './artifacts.js';
import { RoomEventBus } from './events.js';
import { RoomHub } from './hub.js';

function makeUsagePayload(options: {
  geminiWeekly?: number;
  gemini5h?: number;
  gemini5hResetTime?: string;
  claudeWeekly?: number;
  claude5h?: number;
  claude5hResetTime?: string;
}): string {
  const {
    geminiWeekly = 0.8,
    gemini5h = 0.5,
    gemini5hResetTime = new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
    claudeWeekly = 0.9,
    claude5h = 1,
    claude5hResetTime,
  } = options;

  return JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description:
              'Models within this group: Gemini Neon, Gemini Carbon, Orchestrator (Neon), Orchestrator (Carbon)',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: geminiWeekly,
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: gemini5h,
                reset_time: gemini5hResetTime,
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
                remaining_fraction: claudeWeekly,
              },
              {
                id: '3p-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: claude5h,
                ...(claude5hResetTime ? { reset_time: claude5hResetTime } : {}),
              },
            ],
          },
        ],
      },
    },
  });
}

function createHubFixture(
  t: TestContext,
  options: {
    execUsage: () => Promise<{ stdout: string; stderr: string }>;
    usageNow?: () => number;
    usageTtlMs?: number;
    pollMs?: (remaining5hPercent: number | undefined, thresholdPercent: number) => number;
    adapter: AgentAdapter;
  },
) {
  const workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-agy-guard-ws-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-agy-guard-data-'));
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(workspacePath, { recursive: true, force: true }));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const config = {
    dataDir,
    artifactsDir,
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test',
    defaultProvider: 'openai' as const,
  };
  const db = initDatabase(config);
  t.after(() => db.close());
  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const adapters = new AdapterRegistry();
  adapters.register(options.adapter);
  const store = new ArtifactStore(config, repos.artifacts, bus);
  const usageService = new AgyUsageService({
    execUsage: options.execUsage,
    now: options.usageNow,
    ttlMs: options.usageTtlMs,
    failureTtlMs: 5,
  });
  const guard = new AgyQuotaGuard({
    usageService,
    settings: repos.settings,
    now: options.usageNow,
    pollMs: options.pollMs ?? (() => 15),
  });
  const hub = new RoomHub(
    repos,
    bus,
    new ApprovalGate(repos.approvals, bus),
    store,
    adapters,
    undefined,
    undefined,
    undefined,
    undefined,
    dataDir,
    guard,
  );
  const app = new Hono().route('/api/settings', createSettingsRoutes(repos.settings));
  const room = repos.rooms.create({ workspacePath, participants: ['agy'] }, 'default-personal');

  const events: RoomStreamEvent[] = [];
  const unsubscribe = bus.subscribe(room.id, (evt) => {
    events.push(evt);
  });
  t.after(unsubscribe);

  return { repos, bus, hub, app, room, workspacePath, usageService, guard, events };
}

test('evaluateAgy5hQuotaBreach handles strict threshold, weekly isolation, group matching, and fail-open states', () => {
  assert.equal(evaluateAgy5hQuotaBreach(null, { thresholdPercent: 5 }).breached, false);
  const unavailable: AgyUsageSnapshot = {
    available: false,
    fetchedAt: 1000,
    groups: [],
    error: 'boom',
  };
  assert.equal(evaluateAgy5hQuotaBreach(unavailable, { thresholdPercent: 5 }).breached, false);
  assert.equal(
    evaluateAgy5hQuotaBreach({ available: true, fetchedAt: 1000, groups: [] }, { thresholdPercent: 5 }).breached,
    false,
  );

  const makeSnapshot = (gemini5h: number, claude5h: number, geminiWeekly = 50): AgyUsageSnapshot => ({
    available: true,
    fetchedAt: 1000,
    groups: [
      {
        name: 'Gemini Models',
        models: ['Gemini Neon', 'Orchestrator (Neon)'],
        buckets: [
          {
            id: 'gemini-weekly',
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remainingFraction: geminiWeekly / 100,
            remainingPercent: geminiWeekly,
          },
          {
            id: 'gemini-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remainingFraction: gemini5h / 100,
            remainingPercent: gemini5h,
          },
        ],
      },
      {
        name: 'Claude and GPT models',
        models: ['Claude Opus 5.5'],
        buckets: [
          {
            id: '3p-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remainingFraction: claude5h / 100,
            remainingPercent: claude5h,
          },
        ],
      },
    ],
  });

  // Strict `<`: exactly 5% does NOT trip, 4.99% and 0% trip
  assert.equal(evaluateAgy5hQuotaBreach(makeSnapshot(5, 100), { thresholdPercent: 5 }).breached, false);
  assert.equal(evaluateAgy5hQuotaBreach(makeSnapshot(4.99, 100), { thresholdPercent: 5 }).breached, true);
  assert.equal(evaluateAgy5hQuotaBreach(makeSnapshot(0, 100), { thresholdPercent: 5 }).breached, true);

  // Weekly < 5% with 5h >= 5% does NOT trip
  assert.equal(evaluateAgy5hQuotaBreach(makeSnapshot(20, 100, 1), { thresholdPercent: 5 }).breached, false);

  // Model-group isolation
  const splitSnapshot = makeSnapshot(3, 100);
  const geminiEval = evaluateAgy5hQuotaBreach(splitSnapshot, {
    thresholdPercent: 5,
    modelName: 'Gemini Neon (Medium)',
  });
  assert.equal(geminiEval.breached, true);
  assert.equal(geminiEval.matchedGroup?.name, 'Gemini Models');

  const claudeEval = evaluateAgy5hQuotaBreach(splitSnapshot, {
    thresholdPercent: 5,
    modelName: 'Claude Opus 5.5',
  });
  assert.equal(claudeEval.breached, false);
  assert.equal(claudeEval.matchedGroup?.name, 'Claude and GPT models');

  const unknownEval = evaluateAgy5hQuotaBreach(splitSnapshot, {
    thresholdPercent: 5,
    modelName: 'Mystery Model',
  });
  assert.equal(unknownEval.breached, true);
  assert.equal(unknownEval.remainingPercent, 3);
});

test('defaultAgyQuotaPollMs scales interval relative to threshold', () => {
  assert.equal(defaultAgyQuotaPollMs(8, 5), 15_000);
  assert.equal(defaultAgyQuotaPollMs(10, 5), 15_000);
  assert.equal(defaultAgyQuotaPollMs(15, 5), 30_000);
  assert.equal(defaultAgyQuotaPollMs(20, 5), 30_000);
  assert.equal(defaultAgyQuotaPollMs(50, 5), 60_000);
  assert.equal(defaultAgyQuotaPollMs(undefined, 5), 60_000);
  assert.equal(defaultAgyQuotaPollMs(22, 10), 30_000);
});

test('mid-task 5h quota breach cancels AGY task, preserves partial output order, and skips queue drain', async (t) => {
  let pollCount = 0;
  let cancelCalled = 0;
  let runCalls = 0;
  let releaseReady!: () => void;
  const ready = new Promise<void>((resolve) => { releaseReady = resolve; });

  const adapter: AgentAdapter = {
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    resolveActiveModel: () => ({ model: 'Gemini Neon', provider: 'google' }),
    run: async (ctx) => {
      runCalls += 1;
      ctx.emit({ type: 'reasoning_delta', delta: '正在排查问题' });
      ctx.emit({ type: 'text_delta', delta: '已经定位了一半' });
      ctx.emit({ type: 'tool_start', toolCallId: 'tool-1', toolName: 'run_command', input: { cmd: 'sleep 10' } });
      releaseReady();
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) return resolve();
        ctx.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
    cancel: async () => {
      cancelCalled += 1;
    },
  };

  const { hub, repos, room, events } = createHubFixture(t, {
    adapter,
    usageTtlMs: 0,
    execUsage: async () => {
      pollCount += 1;
      const gemini5h = pollCount === 1 ? 0.08 : 0.042;
      return { stdout: makeUsagePayload({ gemini5h }), stderr: '' };
    },
  });

  const { task } = hub.dispatchMessage(room.id, { content: '@agy run long task', inputArtifactIds: [] });
  await ready;
  hub.enqueueMessage(room.id, { content: '@agy queued follow-up', inputArtifactIds: [] });

  await t.waitFor(() => {
    assert.ok(!hub.isRoomBusy(room.id));
    assert.equal(repos.tasks.getById(task.id)?.status, 'cancelled');
  });

  assert.equal(runCalls, 1);
  assert.ok(cancelCalled >= 1);
  assert.ok(pollCount >= 2);

  const settled = repos.tasks.getById(task.id)!;
  assert.equal(settled.status, 'cancelled');
  assert.match(settled.error ?? '', /4\.2%/);
  assert.match(settled.error ?? '', /5%/);

  const messages = repos.messages.listByRoom(room.id);
  const partialMsg = messages.find((m) => m.senderType === 'agy' && m.taskId === task.id);
  const tripMsg = messages.find((m) => m.senderType === 'system' && m.senderName === '额度熔断');
  assert.ok(partialMsg);
  assert.equal(partialMsg.content, '已经定位了一半');
  assert.ok(tripMsg);
  assert.match(tripMsg.content, /已自动掐断当前任务/);
  assert.match(tripMsg.content, /4\.2%/);

  const partialIdx = events.findIndex((e) => e.type === 'message_created' && e.message.id === partialMsg.id);
  const cancelledIdx = events.findIndex(
    (e) => e.type === 'task_updated' && e.task.id === task.id && e.task.status === 'cancelled',
  );
  const tripIdx = events.findIndex((e) => e.type === 'message_created' && e.message.id === tripMsg.id);
  assert.ok(partialIdx >= 0);
  assert.ok(cancelledIdx > partialIdx);
  assert.ok(tripIdx > cancelledIdx);

  // Queued message must remain queued and not auto-drain after circuit-breaker abort
  assert.equal(hub.listQueuedMessages(room.id).length, 1);
  assert.equal(runCalls, 1);
});

test('pre-flight warm cache below threshold blocks AGY task without calling adapter.run', async (t) => {
  let runCalls = 0;
  let execCalls = 0;
  const adapter: AgentAdapter = {
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    resolveActiveModel: () => ({ model: 'Gemini Neon', provider: 'google' }),
    run: async (ctx) => {
      runCalls += 1;
      ctx.emit({ type: 'completed', finalText: 'should not run' });
    },
    cancel: async () => {},
  };

  const { hub, repos, room, usageService } = createHubFixture(t, {
    adapter,
    usageTtlMs: 60_000,
    execUsage: async () => {
      execCalls += 1;
      return { stdout: makeUsagePayload({ gemini5h: 0.03 }), stderr: '' };
    },
  });

  await usageService.read();
  assert.equal(execCalls, 1);

  const { task } = hub.dispatchMessage(room.id, { content: '@agy start task', inputArtifactIds: [] });
  await t.waitFor(() => {
    assert.ok(!hub.isRoomBusy(room.id));
    assert.equal(repos.tasks.getById(task.id)?.status, 'cancelled');
  });

  assert.equal(runCalls, 0);
  assert.equal(execCalls, 1);
  const tripMsg = repos.messages
    .listByRoom(room.id)
    .find((m) => m.senderType === 'system' && m.senderName === '额度熔断');
  assert.ok(tripMsg);
  assert.match(tripMsg.content, /已自动拦截当前任务/);
  assert.match(tripMsg.content, /3%/);
});

test('pre-flight refreshes stale or post-reset cache and runs task when quota recovered', async (t) => {
  let now = 1_700_000_000_000;
  let call = 0;
  let runCalls = 0;
  const adapter: AgentAdapter = {
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    resolveActiveModel: () => ({ model: 'Gemini Neon', provider: 'google' }),
    run: async (ctx) => {
      runCalls += 1;
      ctx.emit({ type: 'completed', finalText: 'recovered ok' });
    },
    cancel: async () => {},
  };

  const { hub, repos, room, usageService } = createHubFixture(t, {
    adapter,
    usageNow: () => now,
    usageTtlMs: 60_000,
    execUsage: async () => {
      call += 1;
      if (call === 1) {
        return {
          stdout: makeUsagePayload({
            gemini5h: 0.03,
            gemini5hResetTime: new Date(now + 10_000).toISOString(),
          }),
          stderr: '',
        };
      }
      return { stdout: makeUsagePayload({ gemini5h: 1 }), stderr: '' };
    },
  });

  await usageService.read();
  // Advance past reset timestamp (even though TTL of 60s has not elapsed)
  now += 15_000;

  const { task } = hub.dispatchMessage(room.id, { content: '@agy run after reset', inputArtifactIds: [] });
  await t.waitFor(() => {
    assert.ok(!hub.isRoomBusy(room.id));
    assert.equal(repos.tasks.getById(task.id)?.status, 'completed');
  });

  assert.equal(call, 2);
  assert.equal(runCalls, 1);
});

test('model-group isolation allows Claude model when Gemini 5h quota is breached', async (t) => {
  let runCalls = 0;
  const adapter: AgentAdapter = {
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    resolveActiveModel: () => ({ model: 'Claude Opus 5.5', provider: 'google' }),
    run: async (ctx) => {
      runCalls += 1;
      ctx.emit({ type: 'completed', finalText: 'claude ok' });
    },
    cancel: async () => {},
  };

  const { hub, repos, room, usageService } = createHubFixture(t, {
    adapter,
    usageTtlMs: 60_000,
    execUsage: async () => ({ stdout: makeUsagePayload({ gemini5h: 0.02, claude5h: 1 }), stderr: '' }),
  });

  repos.settings.setMany({ agyModel: 'Claude Opus 5.5' });
  await usageService.read();

  const { task } = hub.dispatchMessage(room.id, { content: '@agy use claude', inputArtifactIds: [] });
  await t.waitFor(() => {
    assert.ok(!hub.isRoomBusy(room.id));
    assert.equal(repos.tasks.getById(task.id)?.status, 'completed');
  });

  assert.equal(runCalls, 1);
});

test('bare @agy /usage bypasses pre-flight circuit breaker even at 1% 5h quota', async (t) => {
  let runCalls = 0;
  const adapter: AgentAdapter = {
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    resolveActiveModel: () => ({ model: 'Gemini Neon', provider: 'google' }),
    run: async (ctx) => {
      runCalls += 1;
      ctx.emit({ type: 'completed', finalText: 'usage output' });
    },
    cancel: async () => {},
  };

  const { hub, repos, room, usageService } = createHubFixture(t, {
    adapter,
    usageTtlMs: 60_000,
    execUsage: async () => ({ stdout: makeUsagePayload({ gemini5h: 0.01 }), stderr: '' }),
  });

  await usageService.read();
  const { task } = hub.dispatchMessage(room.id, { content: '@agy /usage', inputArtifactIds: [] });
  await t.waitFor(() => {
    assert.ok(!hub.isRoomBusy(room.id));
    assert.equal(repos.tasks.getById(task.id)?.status, 'completed');
  });

  assert.equal(runCalls, 1);
});

test('settings API validates and persists AGY circuit breaker config dynamically', async (t) => {
  let execCalls = 0;
  const adapter: AgentAdapter = {
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    resolveActiveModel: () => ({ model: 'Gemini Neon', provider: 'google' }),
    run: async (ctx) => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 40);
        ctx.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      if (!ctx.signal.aborted) {
        ctx.emit({ type: 'completed', finalText: 'finished' });
      }
    },
    cancel: async () => {},
  };

  const { app, hub, repos, room } = createHubFixture(t, {
    adapter,
    usageTtlMs: 0,
    execUsage: async () => {
      execCalls += 1;
      return { stdout: makeUsagePayload({ gemini5h: 0.08 }), stderr: '' };
    },
  });

  const initial = await (await app.request('/api/settings')).json() as {
    agyQuotaCircuitBreakerEnabled: boolean;
    agyQuotaCircuitBreakerMin5hPercent: number;
  };
  assert.equal(initial.agyQuotaCircuitBreakerEnabled, true);
  assert.equal(initial.agyQuotaCircuitBreakerMin5hPercent, 5);

  for (const invalid of [0, 51, 3.5, -1]) {
    const res = await app.request('/api/settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agyQuotaCircuitBreakerMin5hPercent: invalid }),
    });
    assert.equal(res.status, 400);
  }

  // Disable breaker -> task runs cleanly without invoking execUsage
  const disableRes = await app.request('/api/settings', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agyQuotaCircuitBreakerEnabled: false }),
  });
  assert.equal(disableRes.status, 200);
  const { task: t1 } = hub.dispatchMessage(room.id, { content: '@agy allowed when off', inputArtifactIds: [] });
  await t.waitFor(() => {
    assert.ok(!hub.isRoomBusy(room.id));
    assert.equal(repos.tasks.getById(t1.id)?.status, 'completed');
  });
  assert.equal(execCalls, 0);

  // Re-enable with threshold 10% -> 8% trips
  const raiseRes = await app.request('/api/settings', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      agyQuotaCircuitBreakerEnabled: true,
      agyQuotaCircuitBreakerMin5hPercent: 10,
    }),
  });
  assert.equal(raiseRes.status, 200);
  const { task: t2 } = hub.dispatchMessage(room.id, { content: '@agy trips at 8%', inputArtifactIds: [] });
  await t.waitFor(() => {
    assert.ok(!hub.isRoomBusy(room.id));
    assert.equal(repos.tasks.getById(t2.id)?.status, 'cancelled');
  });
  assert.ok(execCalls >= 1);
  assert.match(repos.tasks.getById(t2.id)?.error ?? '', /8% < 10%/);
});

test('mid-task AGY usage CLI failure fails open and does not abort the task', async (t) => {
  let execCalls = 0;
  const adapter: AgentAdapter = {
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    resolveActiveModel: () => ({ model: 'Gemini Neon', provider: 'google' }),
    run: async (ctx) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      ctx.emit({ type: 'completed', finalText: 'still ok' });
    },
    cancel: async () => {
      throw new Error('cancel should not be called on CLI error');
    },
  };

  const { hub, repos, room } = createHubFixture(t, {
    adapter,
    usageTtlMs: 0,
    execUsage: async () => {
      execCalls += 1;
      throw new Error('cli transient failure');
    },
  });

  const { task } = hub.dispatchMessage(room.id, { content: '@agy fail open', inputArtifactIds: [] });
  await t.waitFor(() => {
    assert.ok(!hub.isRoomBusy(room.id));
    assert.equal(repos.tasks.getById(task.id)?.status, 'completed');
  });
  assert.ok(execCalls >= 1);
});
