import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { GlobalTokenStatsSchema } from '@l2y/shared';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { AdapterRegistry } from '../adapters/types.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createRoomRoutes } from '../routes/rooms.js';
import { createStatsRoutes } from '../routes/stats.js';
import { clearAgyTelemetryCache } from './agy-session-telemetry.js';
import { ApprovalGate } from './approvals.js';
import { ArtifactStore } from './artifacts.js';
import { ContextAnalysisService } from './context-analysis.js';
import { RoomEventBus } from './events.js';
import { RoomHub } from './hub.js';
import { pbBytes, pbDuration, pbInt } from './task-telemetry.test-helpers.js';

function setupGlobalStatsEnv(t: TestContext) {
  clearAgyTelemetryCache();
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-global-stats-test-'));
  const dataDir = path.join(rootDir, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  const wsAlpha = path.join(rootDir, 'ws-alpha');
  const wsBeta = path.join(rootDir, 'ws-beta');
  const userHomeDir = path.join(rootDir, 'home');
  const codexSessionsDir = path.join(userHomeDir, '.codex', 'sessions');
  const agyHomeDir = path.join(userHomeDir, '.gemini');

  for (const dir of [artifactsDir, wsAlpha, wsBeta, codexSessionsDir, agyHomeDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  t.after(() => {
    clearAgyTelemetryCache();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const config = {
    dataDir,
    artifactsDir,
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4322,
    defaultModel: 'gpt-5',
    defaultProvider: 'openai' as const,
  };
  const db = initDatabase(config);
  t.after(() => db.close());

  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const adapters = new AdapterRegistry();
  const artifacts = new ArtifactStore(config, repos.artifacts, bus);
  const hub = new RoomHub(repos, bus, new ApprovalGate(repos.approvals, bus), artifacts, adapters);
  const service = new ContextAnalysisService({
    repos,
    dataDir,
    userHomeDir,
    codexSessionsDir,
    agyHomeDir,
  });

  const app = new Hono()
    .route('/api/stats', createStatsRoutes(service))
    .route('/api/rooms', createRoomRoutes(repos, bus, hub, artifacts, service));

  return {
    db,
    repos,
    service,
    app,
    wsAlpha,
    wsBeta,
    codexSessionsDir,
    agyHomeDir,
  };
}

function encodeAgyGen(opts: {
  modelEnum: number;
  uncachedIn: number;
  cacheIn: number;
  out: number;
  thinking?: number;
  stepIdx: number;
  ttftMs?: number;
  streamingMs?: number;
}): Buffer {
  const usage = Buffer.concat([
    pbInt(2, opts.uncachedIn),
    pbInt(3, opts.out),
    pbInt(5, opts.cacheIn),
    ...(opts.thinking ? [pbInt(9, opts.thinking)] : []),
  ]);
  const chat = Buffer.concat([
    pbInt(3, opts.modelEnum),
    pbBytes(4, usage),
    pbBytes(11, pbDuration(opts.ttftMs ?? 900)),
    pbBytes(12, pbDuration(opts.streamingMs ?? 2000)),
  ]);
  return Buffer.concat([pbBytes(1, chat), pbInt(2, opts.stepIdx)]);
}

test('GET /api/stats/global aggregates across agents, models, workspaces, days, filters, and preserves deleted rooms via archive trigger', async (t) => {
  const env = setupGlobalStatsEnv(t);
  const { repos, service, app, wsAlpha, wsBeta, codexSessionsDir, agyHomeDir } = env;

  // Empty initial state
  const emptyRes = await app.request('/api/stats/global?tzOffsetMinutes=-480');
  assert.equal(emptyRes.status, 200);
  const emptyBody = (await emptyRes.json()) as { stats: unknown };
  const emptyStats = GlobalTokenStatsSchema.parse(emptyBody.stats);
  assert.equal(emptyStats.hasAnyGlobalActivity, false);
  assert.equal(emptyStats.totals.totalTokens, 0);
  assert.equal(emptyStats.totals.roomCount, 0);

  // Fixed UTC+8 timestamps across two local calendar days:
  // Day 1: 2026-12-25 14:00:00 +08:00
  // Day 2: 2026-12-26 10:00:00 +08:00
  const day1Ms = Date.parse('2026-12-25T14:00:00+08:00');
  const day2MidnightMs = Date.parse('2026-12-26T00:00:00+08:00');
  const day2Ms = Date.parse('2026-12-26T10:00:00+08:00');

  // Room 1 (wsAlpha): @personal + @codex (with rollout file enrichment)
  const roomAlpha = repos.rooms.create(
    { title: 'Alpha Refactor', workspacePath: wsAlpha, participants: ['personal', 'codex'] },
    'default-personal',
  );

  repos.tasks.create({
    id: 't-personal-1',
    roomId: roomAlpha.id,
    agent: 'personal',
    workspacePath: wsAlpha,
    prompt: 'confidential prompt text that must never be needed or retained on room delete',
    inputArtifactIds: [],
    usage: {
      inputTokens: 10_000,
      outputTokens: 2000,
      totalTokens: 12_000,
      cachedInputTokens: 6000,
      reasoningTokens: 400,
    },
    telemetry: {
      model: 'gpt-5.4',
      provider: 'openai',
      stepCount: 2,
      modelTimeMs: 4000,
      decodeTimeMs: 3200,
      toolTimeMs: 500,
      firstTokenMs: 800,
      steps: [
        {
          stepIndex: 0,
          model: 'gpt-5.4',
          startedAt: day1Ms,
          finishedAt: day1Ms + 2200,
          firstTokenMs: 800,
          streamingMs: 1400,
          modelTimeMs: 2200,
          decodeTimeMs: 1400,
          inputTokens: 4000,
          cachedInputTokens: 2000,
          outputTokens: 800,
          reasoningTokens: 150,
        },
        {
          stepIndex: 1,
          model: 'gpt-5.4',
          startedAt: day1Ms + 3000,
          finishedAt: day1Ms + 4800,
          firstTokenMs: 700,
          streamingMs: 1800,
          modelTimeMs: 1800,
          decodeTimeMs: 1800,
          inputTokens: 6000,
          cachedInputTokens: 4000,
          outputTokens: 1200,
          reasoningTokens: 250,
        },
      ],
    },
    status: 'completed',
    round: 1,
    outputArtifactIds: [],
    startedAt: day1Ms,
    finishedAt: day1Ms + 5000,
  });

  // Codex rollout file for sid '0195f3c0-1111-7222-8333-444455556666'
  const codexSid = '0195f3c0-1111-7222-8333-444455556666';
  const codexDayDir = path.join(codexSessionsDir, '2026', '12', '25');
  fs.mkdirSync(codexDayDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDayDir, `rollout-2026-12-25-${codexSid}.jsonl`),
    [
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.3-codex' } }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 15_000, output_tokens: 1500 },
            total_token_usage: {
              input_tokens: 15_000,
              cached_input_tokens: 10_000,
              output_tokens: 1500,
              total_tokens: 16_500,
            },
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 15_000, output_tokens: 1500 },
            total_token_usage: {
              input_tokens: 30_000,
              cached_input_tokens: 22_000,
              output_tokens: 3000,
              total_tokens: 33_000,
            },
          },
        },
      }),
    ].join('\n'),
  );

  repos.tasks.create({
    id: 't-codex-1',
    roomId: roomAlpha.id,
    agent: 'codex',
    workspacePath: wsAlpha,
    prompt: 'implement codex task',
    inputArtifactIds: [],
    externalSessionId: codexSid,
    usage: {
      inputTokens: 30_000,
      outputTokens: 3000,
      totalTokens: 33_000,
      cachedInputTokens: 22_000,
      reasoningTokens: 1000,
    },
    status: 'completed',
    round: 2,
    outputArtifactIds: [],
    startedAt: day1Ms + 10_000,
    finishedAt: day1Ms + 25_000,
  });

  // Room 2 (wsBeta): @agy with multi-model, multi-day SQLite DB ground truth
  const agySid = '11111111-2222-4333-8444-555555555555';
  const convDir = path.join(agyHomeDir, 'antigravity-cli', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const agyDb = new Database(path.join(convDir, `${agySid}.db`));
  agyDb.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
  `);
  // Step 1 on Day 1: modelEnum 1427 = 'Gemini 4 Carbon (High)' -> in 20k (4k uncached + 16k cache) + out 2k = 22k
  agyDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    0,
    encodeAgyGen({
      modelEnum: 1427,
      uncachedIn: 4000,
      cacheIn: 16_000,
      out: 2000,
      thinking: 500,
      stepIdx: 1,
    }),
  );
  agyDb
    .prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)')
    .run(1, 15, 3, pbBytes(1, pbDuration(day1Ms + 30_000)), null);

  // Step 2 on Day 2: modelEnum 1026 = 'Claude Opus 4.6 (Thinking)' -> in 50k (10k uncached + 40k cache) + out 5k = 55k
  agyDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
    1,
    encodeAgyGen({
      modelEnum: 1026,
      uncachedIn: 10_000,
      cacheIn: 40_000,
      out: 5000,
      thinking: 1200,
      stepIdx: 2,
    }),
  );
  agyDb
    .prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)')
    .run(2, 15, 3, pbBytes(1, pbDuration(day2Ms)), null);
  agyDb.close();

  const roomBeta = repos.rooms.create(
    { title: 'Beta Agy Architecture', workspacePath: wsBeta, participants: ['agy'] },
    'default-personal',
  );
  repos.tasks.create({
    id: 't-agy-day1',
    roomId: roomBeta.id,
    agent: 'agy',
    workspacePath: wsBeta,
    prompt: 'day 1 design',
    inputArtifactIds: [],
    externalSessionId: agySid,
    status: 'completed',
    round: 1,
    outputArtifactIds: [],
    startedAt: day1Ms + 29_000,
    finishedAt: day1Ms + 40_000,
  });
  repos.tasks.create({
    id: 't-agy-day2',
    roomId: roomBeta.id,
    agent: 'agy',
    workspacePath: wsBeta,
    prompt: 'day 2 implementation',
    inputArtifactIds: [],
    externalSessionId: agySid,
    status: 'completed',
    round: 2,
    outputArtifactIds: [],
    startedAt: day2Ms - 1000,
    finishedAt: day2Ms + 10_000,
  });

  // Room 3 (Independent chat, workspacePath = ''): legacy @personal task without telemetry/model
  const roomInd = repos.rooms.create(
    { title: 'Independent Quick Q&A', workspacePath: '', participants: ['personal'] },
    'default-personal',
  );
  repos.tasks.create({
    id: 't-ind-legacy',
    roomId: roomInd.id,
    agent: 'personal',
    workspacePath: '',
    prompt: 'quick question',
    inputArtifactIds: [],
    usage: {
      inputTokens: 3000,
      outputTokens: 1000,
      totalTokens: 4000,
      cachedInputTokens: 0,
    },
    status: 'completed',
    round: 1,
    outputArtifactIds: [],
    startedAt: day2Ms + 20_000,
    finishedAt: day2Ms + 22_000,
  });

  // 1. All-time global stats must match the exact sum of enriched room stats across all rooms
  const rAlphaStats = service.getEnrichedRoomStats(roomAlpha.id);
  const rBetaStats = service.getEnrichedRoomStats(roomBeta.id);
  const rIndStats = service.getEnrichedRoomStats(roomInd.id);
  const expectedTotalTokens =
    rAlphaStats.totals.totalTokens + rBetaStats.totals.totalTokens + rIndStats.totals.totalTokens;
  // 12,000 + 33,000 + (22,000 + 55,000) + 4,000 = 126,000
  assert.equal(expectedTotalTokens, 126_000);

  const allRes = await app.request('/api/stats/global?tzOffsetMinutes=-480');
  assert.equal(allRes.status, 200);
  const allStats = GlobalTokenStatsSchema.parse(((await allRes.json()) as { stats: unknown }).stats);

  assert.equal(allStats.hasAnyGlobalActivity, true);
  assert.equal(allStats.totals.roomCount, 3);
  assert.equal(allStats.totals.activeRoomCount, 3);
  assert.equal(allStats.totals.archivedRoomCount, 0);
  assert.equal(allStats.totals.workspaceCount, 2);
  assert.equal(allStats.totals.totalTokens, expectedTotalTokens);

  // Every dimensional breakdown must sum to the exact same `totals.totalTokens`
  assert.equal(
    allStats.byAgent.reduce((sum, a) => sum + a.totalTokens, 0),
    expectedTotalTokens,
  );
  assert.equal(
    allStats.byModel.reduce((sum, m) => sum + m.totalTokens, 0),
    expectedTotalTokens,
  );
  assert.equal(
    allStats.byWorkspace.reduce((sum, w) => sum + w.totalTokens, 0),
    expectedTotalTokens,
  );
  assert.equal(
    allStats.topRooms.reduce((sum, r) => sum + r.totalTokens, 0),
    expectedTotalTokens,
  );
  assert.equal(
    allStats.daily.reduce((sum, d) => sum + d.totalTokens, 0),
    expectedTotalTokens,
  );

  // Verify multi-model breakdown (5 models: Claude Opus 4.6, gpt-5.3-codex, Gemini 4 Carbon, gpt-5.4, 未记录模型)
  assert.equal(allStats.byModel.length, 5);
  assert.equal(allStats.byModel[0].model, 'Claude Opus 4.6 (Thinking)');
  assert.equal(allStats.byModel[0].totalTokens, 55_000);
  assert.equal(allStats.byModel[1].model, 'gpt-5.3-codex');
  assert.equal(allStats.byModel[1].totalTokens, 33_000);
  assert.equal(allStats.byModel[2].model, 'Gemini 4 Carbon (High)');
  assert.equal(allStats.byModel[2].totalTokens, 22_000);
  assert.equal(allStats.byModel[3].model, 'gpt-5.4');
  assert.equal(allStats.byModel[3].totalTokens, 12_000);
  assert.equal(allStats.byModel[4].model, '未记录模型');
  assert.equal(allStats.byModel[4].totalTokens, 4000);

  // Verify local calendar day bucketing (2026-12-25 vs 2026-12-26)
  assert.equal(allStats.daily.length, 2);
  assert.equal(allStats.daily[0].date, '2026-12-25');
  // Day 1: 12k personal + 33k codex + 22k agy = 67k
  assert.equal(allStats.daily[0].totalTokens, 67_000);
  assert.deepEqual(allStats.daily[0].byAgentTokens, {
    personal: 12_000,
    codex: 33_000,
    agy: 22_000,
  });
  assert.equal(allStats.daily[1].date, '2026-12-26');
  // Day 2: 55k agy + 4k independent personal = 59k
  assert.equal(allStats.daily[1].totalTokens, 59_000);
  assert.deepEqual(allStats.daily[1].byAgentTokens, {
    personal: 4000,
    codex: 0,
    agy: 55_000,
  });

  // 2. Time-window filter (`sinceMs` = Day 2 midnight) isolates Day 2 tokens even inside multi-day Agy session
  const day2Res = await app.request(
    `/api/stats/global?sinceMs=${day2MidnightMs}&tzOffsetMinutes=-480`,
  );
  assert.equal(day2Res.status, 200);
  const day2Stats = GlobalTokenStatsSchema.parse(
    ((await day2Res.json()) as { stats: unknown }).stats,
  );
  assert.equal(day2Stats.totals.totalTokens, 59_000);
  assert.equal(day2Stats.daily.length, 1);
  assert.equal(day2Stats.daily[0].date, '2026-12-26');

  // 3. Workspace filter (`wsAlpha` vs `__independent__`)
  const alphaRes = await app.request(
    `/api/stats/global?workspace=${encodeURIComponent(wsAlpha)}&tzOffsetMinutes=-480`,
  );
  const alphaStats = GlobalTokenStatsSchema.parse(
    ((await alphaRes.json()) as { stats: unknown }).stats,
  );
  assert.equal(alphaStats.totals.totalTokens, 45_000);
  assert.equal(alphaStats.totals.roomCount, 1);
  // `availableWorkspaces` must still list both wsAlpha and wsBeta even while filtered
  assert.equal(alphaStats.availableWorkspaces.length, 2);

  const indRes = await app.request(
    '/api/stats/global?workspace=__independent__&tzOffsetMinutes=-480',
  );
  const indStats = GlobalTokenStatsSchema.parse(
    ((await indRes.json()) as { stats: unknown }).stats,
  );
  assert.equal(indStats.totals.totalTokens, 4000);
  assert.equal(indStats.totals.roomCount, 1);

  // 4. Deleting a room removes tasks/prompts from `tasks` but preserves historical global token stats via archive trigger
  const delRes = await app.request(`/api/rooms/${roomAlpha.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.equal(repos.rooms.getById(roomAlpha.id), undefined);
  assert.equal(repos.tasks.listAllByRoom(roomAlpha.id).length, 0);

  // Verify `archived_task_stats` has no prompt column or prompt text stored
  const archivedCols = env.db.pragma('table_info(archived_task_stats)') as Array<{ name: string }>;
  assert.equal(
    archivedCols.some((col) => col.name === 'prompt' || col.name === 'summary'),
    false,
  );

  const afterDelRes = await app.request('/api/stats/global?tzOffsetMinutes=-480');
  const afterDelStats = GlobalTokenStatsSchema.parse(
    ((await afterDelRes.json()) as { stats: unknown }).stats,
  );
  assert.equal(afterDelStats.totals.totalTokens, expectedTotalTokens);
  assert.equal(afterDelStats.totals.roomCount, 3);
  assert.equal(afterDelStats.totals.activeRoomCount, 2);
  assert.equal(afterDelStats.totals.archivedRoomCount, 1);

  const archivedLeaderboardEntry = afterDelStats.topRooms.find((r) => r.roomId === roomAlpha.id);
  assert.ok(archivedLeaderboardEntry);
  assert.equal(archivedLeaderboardEntry.archived, true);
  assert.equal(archivedLeaderboardEntry.title, 'Alpha Refactor');
  assert.equal(archivedLeaderboardEntry.totalTokens, 45_000);
});

test('workspace totals follow each task across moves and deletion without duplicating rooms', (t) => {
  const { repos, service, wsAlpha, wsBeta } = setupGlobalStatsEnv(t);
  const room = repos.rooms.create({ title: 'Moved', workspacePath: '' }, 'default-personal');
  const visits = [['', 50], [wsAlpha, 100], [wsBeta, 200], [wsAlpha, 25]] as const;
  for (const [index, [workspacePath, totalTokens]] of visits.entries()) {
    repos.rooms.update(room.id, { workspacePath });
    repos.tasks.create({
      id: `move-${index}`, roomId: room.id, workspacePath, agent: 'personal',
      prompt: 'test', inputArtifactIds: [], outputArtifactIds: [], round: 1,
      status: 'completed', startedAt: 1000 + index, finishedAt: 1001 + index,
      usage: { inputTokens: totalTokens - 5, outputTokens: 5, totalTokens },
    });
  }

  for (const archived of [false, true]) {
    if (archived) repos.rooms.delete(room.id);
    const stats = service.getGlobalTokenStats();
    assert.deepEqual(
      stats.byWorkspace.map((w) => [w.workspacePath, w.roomCount, w.taskCount, w.totalTokens]),
      [[wsBeta, 1, 1, 200], [wsAlpha, 1, 2, 125], ['', 1, 1, 50]],
    );
    for (const w of stats.byWorkspace) {
      const filtered = service.getGlobalTokenStats({ workspacePath: w.workspacePath });
      assert.deepEqual(filtered.byWorkspace, [w]);
    }
    assert.equal(stats.totals.workspaceCount, 2);
    assert.equal(stats.totals.roomCount, 1);
    assert.equal(stats.topRooms.length, 1);
    assert.equal(stats.topRooms[0].totalTokens, 375);
    assert.equal(stats.topRooms[0].taskCount, 4);
    assert.equal(stats.topRooms[0].archived, archived);
    assert.equal(stats.topRooms[0].workspacePath, wsAlpha);
  }
});

test('AGY model turns count tasks, including multiple generations and filtered sessions', (t) => {
  const { repos, service, wsAlpha, agyHomeDir } = setupGlobalStatsEnv(t);
  const sid = '11111111-2222-4333-8444-555555555556';
  const dir = path.join(agyHomeDir, 'antigravity-cli', 'conversations');
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, `${sid}.db`));
  const start = Date.parse('2026-12-25T12:00:00Z');
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    `);
    for (const [idx, offset] of [1000, 11000, 12000, 13000].entries()) {
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(idx, encodeAgyGen({
        modelEnum: 1427, uncachedIn: 100, cacheIn: 0, out: 50, stepIdx: idx + 1,
      }));
      db.prepare('INSERT INTO steps VALUES (?, 15, 3, ?, NULL)')
        .run(idx + 1, pbBytes(1, pbDuration(start + offset)));
    }
  } finally {
    db.close();
  }
  const room = repos.rooms.create({ workspacePath: wsAlpha }, 'default-personal');
  for (const offset of [0, 10000]) {
    repos.tasks.create({
      id: `agy-${offset}`, roomId: room.id, agent: 'agy', workspacePath: wsAlpha,
      prompt: 'test', inputArtifactIds: [], outputArtifactIds: [], round: 1,
      status: 'completed', externalSessionId: sid,
      startedAt: start + offset, finishedAt: start + offset + 5000,
    });
  }
  const all = service.getGlobalTokenStats();
  const recent = service.getGlobalTokenStats({ sinceMs: start + 9000 });
  assert.deepEqual(all.byModel.map((m) => [m.turnCount, m.stepCount, m.totalTokens]), [[2, 4, 600]]);
  assert.deepEqual(recent.byModel.map((m) => [m.turnCount, m.stepCount, m.totalTokens]), [[1, 3, 450]]);
});

test('Codex skips excluded sessions and looks up missing rollouts once per query', (t) => {
  const { repos, service, wsAlpha, wsBeta, codexSessionsDir } = setupGlobalStatsEnv(t);
  const room = repos.rooms.create({ workspacePath: wsAlpha }, 'default-personal');
  for (let i = 0; i < 100; i++) {
    repos.tasks.create({
      id: `codex-${i}`, roomId: room.id, agent: 'codex', workspacePath: wsAlpha,
      prompt: 'test', inputArtifactIds: [], outputArtifactIds: [], round: 1,
      status: 'completed', externalSessionId: 'missing_0001', startedAt: i + 1,
    });
  }
  const scan = t.mock.method(fs, 'readdirSync');
  const readCount = () => scan.mock.calls.filter((call) => call.arguments[0] === codexSessionsDir).length;
  service.getGlobalTokenStats({ workspacePath: wsBeta });
  service.getGlobalTokenStats({ sinceMs: 1000 });
  assert.equal(readCount(), 0);
  service.getGlobalTokenStats();
  assert.equal(readCount(), 1);
  service.getGlobalTokenStats();
  assert.equal(readCount(), 2);
});
