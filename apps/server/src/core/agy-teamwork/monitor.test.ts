import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { RoomStreamEvent, TeamworkSessionKeepAlive } from '@l2y/shared';
import { createRepositories } from '../../db/repos.js';
import { initDatabase } from '../../db/sqlite.js';
import { RoomEventBus } from '../events.js';
import { AgyTeamworkMonitor } from './monitor.js';
import { clearTeamworkTopologyCache, resolveBrainRoot } from './reader.js';

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const SUB_A = '33333333-3333-4333-8333-333333333333';
const SUB_B = '44444444-4444-4444-8444-444444444444';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function setupMonitorEnv(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-monitor-test-'));
  const agyHome = path.join(dir, 'agy-home');
  const db = initDatabase({
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbPath: ':memory:',
    artifactsDir: path.join(dir, 'artifacts'),
    defaultModel: 'test',
    defaultProvider: 'openai',
  });
  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const room = repos.rooms.create({ title: 'mon', workspacePath: '', participants: ['agy'] }, 'default-personal');

  const brain = resolveBrainRoot(agyHome);
  const seedSub = (rootId: string, subId: string, role: string) => {
    const file = path.join(brain, rootId, '.system_generated', 'subagents', `${subId}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        conversationId: subId,
        state: 'SUBAGENT_STATE_ALIVE',
        subagentDescriptor: { typeName: 'worker', role },
      }),
    );
  };
  seedSub(SESSION_A, SUB_A, 'Worker A');
  seedSub(SESSION_B, SUB_B, 'Worker B');

  t.after(() => {
    clearTeamworkTopologyCache();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { agyHome, repos, bus, room };
}

test('AgyTeamworkMonitor prevents poll overlap and reruns queued pendingPoll', async (t) => {
  const { agyHome, repos, bus, room } = setupMonitorEnv(t);
  let active = 0;
  let maxActive = 0;
  let callCount = 0;
  const firstGate = createDeferred<TeamworkSessionKeepAlive>();

  const monitor = new AgyTeamworkMonitor({
    repos,
    bus,
    agyHomeDir: agyHome,
    pollIntervalMs: 20,
    getKeepAliveStatus: async () => {
      callCount += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (callCount === 1) {
          return await firstGate.promise;
        }
        return { state: 'idle_warm', sessionId: SESSION_A, aliveSubagentCount: 1 };
      } finally {
        active -= 1;
      }
    },
  });
  t.after(() => monitor.closeAll());

  monitor.setActiveSession(room.id, SESSION_A);
  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (ev) => events.push(ev));

  const release = monitor.acquireWatch(room.id);
  t.after(release);

  await t.waitFor(() => assert.equal(callCount, 1));
  monitor.notifyActivity(room.id);
  monitor.notifyActivity(room.id);
  await new Promise((r) => setTimeout(r, 70));

  assert.equal(callCount, 1);
  assert.equal(maxActive, 1);

  firstGate.resolve({ state: 'background_teamwork', sessionId: SESSION_A, aliveSubagentCount: 1 });
  await t.waitFor(() => assert.ok(callCount >= 2));
  assert.equal(maxActive, 1);

  await t.waitFor(() =>
    assert.ok(events.some((ev) => ev.type === 'teamwork_updated' && ev.snapshot.keepAlive.state === 'idle_warm')),
  );
});

test('AgyTeamworkMonitor drops stale in-flight poll when active session switches', async (t) => {
  const { agyHome, repos, bus, room } = setupMonitorEnv(t);
  let callCount = 0;
  const firstGate = createDeferred<TeamworkSessionKeepAlive>();
  const secondGate = createDeferred<TeamworkSessionKeepAlive>();

  const monitor = new AgyTeamworkMonitor({
    repos,
    bus,
    agyHomeDir: agyHome,
    pollIntervalMs: 5000,
    getKeepAliveStatus: async () => {
      callCount += 1;
      if (callCount === 1) return firstGate.promise;
      if (callCount === 2) return secondGate.promise;
      return { state: 'background_teamwork', sessionId: SESSION_B, aliveSubagentCount: 1 };
    },
  });
  t.after(() => monitor.closeAll());

  monitor.setActiveSession(room.id, SESSION_A);
  const emittedSessionIds: Array<string | undefined> = [];
  bus.subscribe(room.id, (ev) => {
    if (ev.type === 'teamwork_updated') {
      emittedSessionIds.push(ev.snapshot.rootSessionId);
    }
  });

  const release = monitor.acquireWatch(room.id);
  t.after(release);

  await t.waitFor(() => assert.equal(callCount, 1));
  // Switch session while poll #1 (SESSION_A) is still pending.
  monitor.setActiveSession(room.id, SESSION_B);
  // Resolving poll #1 must be discarded and trigger a fresh poll for SESSION_B.
  firstGate.resolve({ state: 'background_teamwork', sessionId: SESSION_A, aliveSubagentCount: 1 });
  await t.waitFor(() => assert.equal(callCount, 2));
  assert.deepEqual(emittedSessionIds, []);

  secondGate.resolve({ state: 'background_teamwork', sessionId: SESSION_B, aliveSubagentCount: 1 });
  await t.waitFor(() => assert.deepEqual(emittedSessionIds, [SESSION_B]));
});

test('AgyTeamworkMonitor suppresses in-flight poll results after release or closeAll', async (t) => {
  const { agyHome, repos, bus, room } = setupMonitorEnv(t);
  let callCount = 0;
  const gate1 = createDeferred<TeamworkSessionKeepAlive>();
  const gate2 = createDeferred<TeamworkSessionKeepAlive>();

  const monitor = new AgyTeamworkMonitor({
    repos,
    bus,
    agyHomeDir: agyHome,
    pollIntervalMs: 5000,
    getKeepAliveStatus: async () => {
      callCount += 1;
      return callCount === 1 ? gate1.promise : gate2.promise;
    },
  });

  monitor.setActiveSession(room.id, SESSION_A);
  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (ev) => events.push(ev));

  const release1 = monitor.acquireWatch(room.id);
  await t.waitFor(() => assert.equal(callCount, 1));
  monitor.notifyActivity(room.id);
  release1();
  gate1.resolve({ state: 'background_teamwork', sessionId: SESSION_A, aliveSubagentCount: 1 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(events.length, 0);

  const release2 = monitor.acquireWatch(room.id);
  t.after(release2);
  await t.waitFor(() => assert.equal(callCount, 2));
  monitor.notifyActivity(room.id);
  monitor.closeAll();
  gate2.resolve({ state: 'background_teamwork', sessionId: SESSION_A, aliveSubagentCount: 1 });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(events.length, 0);
});
