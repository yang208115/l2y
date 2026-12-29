import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { extractAgyLatestStepCacheFromAcpRecords, type ContextBreakdownItem } from '@l2y/shared';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { ApprovalGate } from './approvals.js';
import { ArtifactStore } from './artifacts.js';
import { clearAgyTelemetryCache } from './agy-session-telemetry.js';
import {
  AGY_AUTO_COMPACT_CONTEXT_WINDOW,
  buildCacheBreakdown,
  CONTEXT_CATEGORY_LABELS,
  ContextAnalysisService,
  estimateTokens,
  reconcileBreakdownToTotal,
  resolveAgyEffectiveContextWindow,
  resolveModelContextWindow,
} from './context-analysis.js';
import { pbBytes, pbDuration, pbInt } from './task-telemetry.test-helpers.js';
import { RoomEventBus } from './events.js';
import { RoomHub } from './hub.js';
import { AdapterRegistry } from '../adapters/types.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createContextRoutes, createRoomRoutes } from '../routes/rooms.js';

function setupEnv(t: TestContext) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-ctx-test-'));
  const dataDir = path.join(rootDir, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  const workspacePath = path.join(rootDir, 'workspace');
  const userHomeDir = path.join(rootDir, 'home');
  const codexSessionsDir = path.join(userHomeDir, '.codex', 'sessions');
  const agyHomeDir = path.join(userHomeDir, '.gemini');

  fs.mkdirSync(artifactsDir, { recursive: true });
  fs.mkdirSync(workspacePath, { recursive: true });
  fs.mkdirSync(codexSessionsDir, { recursive: true });
  fs.mkdirSync(agyHomeDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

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
    .route('/api/context', createContextRoutes(service))
    .route('/api/rooms', createRoomRoutes(repos, bus, hub, artifacts, service));

  return {
    rootDir,
    dataDir,
    workspacePath,
    userHomeDir,
    codexSessionsDir,
    agyHomeDir,
    repos,
    service,
    app,
  };
}

test('estimateTokens handles empty, ASCII, CJK, and mixed strings reasonably', () => {
  assert.equal(estimateTokens(''), 0);
  const en = estimateTokens('Hello world, this is a simple English sentence.');
  assert.ok(en >= 10 && en <= 20);
  const zh = estimateTokens('这是一段用于测试中文分项占用估算的文本内容。');
  assert.ok(zh >= 10 && zh <= 25);
});

test('reconcileBreakdownToTotal preserves exact total whether under or over target', () => {
  const base: ContextBreakdownItem[] = [
    { key: 'messages', label: CONTEXT_CATEGORY_LABELS.messages, tokens: 600, estimated: true },
    { key: 'system_prompt', label: CONTEXT_CATEGORY_LABELS.system_prompt, tokens: 300, estimated: true },
    { key: 'skills', label: CONTEXT_CATEGORY_LABELS.skills, tokens: 100, estimated: true },
  ];

  // Under target -> puts remainder into Other
  const expanded = reconcileBreakdownToTotal(base, 1500);
  assert.equal(expanded.reduce((s, i) => s + i.tokens, 0), 1500);
  assert.equal(expanded.find((i) => i.key === 'other')?.tokens, 500);

  // Over target -> scales down proportionally and preserves integer sum === target
  const scaled = reconcileBreakdownToTotal(base, 333);
  assert.equal(scaled.reduce((s, i) => s + i.tokens, 0), 333);
  assert.equal(scaled.find((i) => i.key === 'other'), undefined);
});

test('buildCacheBreakdown computes exact percentages summing to 100%', () => {
  assert.equal(buildCacheBreakdown(0, 0), undefined);
  assert.equal(buildCacheBreakdown(1000, undefined), undefined);

  const cache = buildCacheBreakdown(47000, 44200, 0);
  assert.deepEqual(cache, {
    cachedTokens: 44200,
    newInputTokens: 2800,
    cacheWriteTokens: 0,
    cachedPercent: 94.0,
    newInputPercent: 6.0,
  });

  // Clamps cachedTokens that exceed inputTokens
  const clamped = buildCacheBreakdown(1000, 1200);
  assert.equal(clamped?.cachedTokens, 1000);
  assert.equal(clamped?.newInputTokens, 0);
  assert.equal(clamped?.cachedPercent, 100);
});

test('extractAgyLatestStepCacheFromAcpRecords computes exact step deltas across cumulative usage_update frames', () => {
  const step1 = {
    sessionUpdate: 'usage_update',
    payload: {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'usage_update',
          used: 113209,
          size: 1048576,
          _meta: {
            antigravity: {
              turnUsage: {
                inputTokens: 112726,
                outputTokens: 3460,
                cachedReadTokens: 219614,
                cachedWriteTokens: 0,
                totalTokens: 335800,
              },
            },
          },
        },
      },
    },
  };
  const step2 = {
    sessionUpdate: 'usage_update',
    payload: {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'usage_update',
          used: 124743,
          size: 1048576,
          _meta: {
            antigravity: {
              turnUsage: {
                inputTokens: 124362,
                outputTokens: 3850,
                cachedReadTokens: 332331,
                cachedWriteTokens: 0,
                totalTokens: 460543,
              },
            },
          },
        },
      },
    },
  };

  const latest = extractAgyLatestStepCacheFromAcpRecords([step1, step2]);
  assert.deepEqual(latest, {
    inputTokens: (124362 - 112726) + (332331 - 219614),
    cachedInputTokens: 332331 - 219614,
    cacheWriteTokens: 0,
    contextUsed: 124743,
    contextSize: 1048576,
  });
});

test('ContextAnalysisService analyzes Personal preview, live runtime snapshots, Codex rollouts, Agy telemetry, and HTTP routes', async (t) => {
  const { workspacePath, codexSessionsDir, agyHomeDir, repos, service, app } = setupEnv(t);

  // 1. Draft preview HTTP route
  const previewRes = await app.request(
    `/api/context/preview?workspacePath=${encodeURIComponent(workspacePath)}`,
  );
  assert.equal(previewRes.status, 200);
  const previewBody = (await previewRes.json()) as { context: ReturnType<ContextAnalysisService['previewDraftContext']> };
  assert.equal(previewBody.context.agent, 'personal');
  assert.equal(previewBody.context.source, 'estimated');
  assert.equal(previewBody.context.isEstimate, true);
  assert.ok(previewBody.context.usedTokens > 0);
  assert.ok(previewBody.context.categories.some((c) => c.key === 'system_prompt'));
  assert.ok(previewBody.context.categories.some((c) => c.key === 'system_tools'));

  // 2. Unknown room returns 404
  assert.equal((await app.request('/api/rooms/missing-room/context')).status, 404);

  // Create room + tasks for all 3 agents
  const room = repos.rooms.create(
    { title: 'Ctx Room', workspacePath, participants: ['personal', 'codex', 'agy'] },
    'default-personal',
  );
  repos.messages.create({
    roomId: room.id,
    senderType: 'user',
    senderName: 'User',
    content: 'Analyze context window usage across all agents.',
    artifactIds: [],
  });
  const now = Date.now();

  // Personal task + live runtime snapshot
  const personalTask = repos.tasks.create({
    id: 't-personal-1',
    roomId: room.id,
    agent: 'personal',
    workspacePath,
    prompt: 'Analyze context',
    inputArtifactIds: [],
    status: 'completed',
    round: 1,
    outputArtifactIds: [],
    startedAt: now + 10,
    finishedAt: now + 50,
  });
  service.recordPersonalSnapshot(room.id, {
    taskId: personalTask.id,
    model: 'gpt-5',
    provider: 'openai',
    usedTokens: 47000,
    contextWindow: 400000,
    categories: [
      { key: 'messages', label: 'Messages', tokens: 20000, estimated: true },
      { key: 'system_prompt', label: 'System prompt', tokens: 12000, estimated: true },
      { key: 'system_tools', label: 'System tools', tokens: 15000, estimated: true },
    ],
    cache: {
      cachedTokens: 42000,
      newInputTokens: 3000,
      cachedPercent: 93.3,
      newInputPercent: 6.7,
    },
    messageCount: 1,
    updatedAt: now + 40,
  });

  // Codex task + rollout session JSONL
  const codexSid = '01a27a51-08b8-7e63-8481-9f54ee498f19';
  const codexDayDir = path.join(codexSessionsDir, '2026', '12', '16');
  fs.mkdirSync(codexDayDir, { recursive: true });
  const codexRolloutPath = path.join(codexDayDir, `rollout-2026-12-16T09-00-00-${codexSid}.jsonl`);
  fs.writeFileSync(
    codexRolloutPath,
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { id: codexSid, base_instructions: { text: 'Base Codex system instructions '.repeat(40) } },
      }),
      JSON.stringify({
        type: 'turn_context',
        payload: { model: 'gpt-6.3-astra' },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'additional_tools',
          tools: [
            { name: 'exec_command', description: 'Run shell command', parameters: { type: 'object' } },
            { name: 'mcp__collab__collab_read', description: 'Read collab notes', parameters: { type: 'object' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: '# AGENTS.md instructions for /workspace\nAlways run tests.' }],
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Please inspect the codebase and summarize.' }],
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 353400,
            last_token_usage: {
              input_tokens: 58000,
              cached_input_tokens: 54000,
              cache_write_input_tokens: 0,
              output_tokens: 2000,
              total_tokens: 60000,
            },
          },
        },
      }),
    ].join('\n'),
  );
  repos.tasks.create({
    id: 't-codex-1',
    roomId: room.id,
    agent: 'codex',
    workspacePath,
    prompt: 'Inspect codebase',
    inputArtifactIds: [],
    externalSessionId: codexSid,
    status: 'completed',
    round: 2,
    outputArtifactIds: [],
    startedAt: now + 100,
    finishedAt: now + 200,
  });

  // Agy task + acp_messages + transcript + local skills/rules
  const agySid = '7ef31e3f-584e-4813-80d8-e97e6958a968';
  const agyTranscriptDir = path.join(agyHomeDir, 'antigravity-cli', 'brain', agySid, '.system_generated', 'logs');
  fs.mkdirSync(agyTranscriptDir, { recursive: true });
  fs.writeFileSync(
    path.join(agyTranscriptDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Build context window breakdown UI' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'Gemini 4 Neon High',
        thinking: 'Checking architecture and token breakdown',
        content: 'Let me inspect the repository.',
      }),
    ].join('\n'),
  );
  fs.writeFileSync(path.join(workspacePath, 'AGENTS.md'), '# Repo Rules\nFollow strict TypeScript.');
  const agyBuiltinSkillDir = path.join(agyHomeDir, 'antigravity-cli', 'builtin', 'skills', 'demo-skill');
  fs.mkdirSync(agyBuiltinSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(agyBuiltinSkillDir, 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo skill for context analysis test\n---\nBody',
  );

  repos.tasks.create({
    id: 't-agy-1',
    roomId: room.id,
    agent: 'agy',
    workspacePath,
    prompt: 'Build UI',
    inputArtifactIds: [],
    externalSessionId: agySid,
    usage: {
      inputTokens: 45000,
      outputTokens: 2000,
      totalTokens: 47000,
      cachedInputTokens: 40000,
      cacheWriteTokens: 0,
      contextUsed: 47000,
      contextSize: 512000,
    },
    status: 'completed',
    round: 3,
    outputArtifactIds: [],
    startedAt: now + 300,
    finishedAt: now + 400,
  });
  repos.acpMessages.append({
    roomId: room.id,
    taskId: 't-agy-1',
    externalSessionId: agySid,
    method: 'session/update',
    sessionUpdate: 'usage_update',
    payload: {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: agySid,
        update: {
          sessionUpdate: 'usage_update',
          used: 47000,
          size: 512000,
          _meta: {
            antigravity: {
              turnUsage: {
                inputTokens: 2800,
                outputTokens: 2000,
                cachedReadTokens: 44200,
                cachedWriteTokens: 0,
                totalTokens: 49000,
              },
            },
          },
        },
      },
    },
  });

  // Query GET /api/rooms/:id/context
  const roomRes = await app.request(`/api/rooms/${room.id}/context`);
  assert.equal(roomRes.status, 200);
  const { context } = (await roomRes.json()) as {
    context: ReturnType<ContextAnalysisService['analyzeRoomContext']>;
  };

  // Personal assertions
  assert.equal(context.agents.personal.source, 'live_runtime');
  assert.equal(context.agents.personal.usedTokens, 47000);
  assert.equal(context.agents.personal.contextWindow, 400000);
  assert.equal(context.agents.personal.cache?.cachedTokens, 42000);

  // Codex assertions
  assert.equal(context.agents.codex.source, 'codex_session');
  assert.equal(context.agents.codex.model, 'gpt-6.3-astra');
  assert.equal(context.agents.codex.usedTokens, 60000);
  assert.equal(context.agents.codex.contextWindow, 353400);
  assert.equal(context.agents.codex.categories.reduce((s, c) => s + c.tokens, 0), 60000);
  assert.ok(context.agents.codex.categories.some((c) => c.key === 'rules'));
  assert.ok(context.agents.codex.categories.some((c) => c.key === 'mcp_tools'));
  assert.equal(context.agents.codex.cache?.cachedTokens, 54000);
  assert.equal(context.agents.codex.cache?.newInputTokens, 4000);

  // Agy assertions
  assert.equal(context.agents.agy.source, 'acp_telemetry');
  assert.equal(context.agents.agy.model, 'Gemini 4 Neon High');
  assert.equal(context.agents.agy.usedTokens, 47000);
  assert.equal(context.agents.agy.contextWindow, 500000);
  assert.equal(context.agents.agy.freeTokens, 453000);
  assert.equal(context.agents.agy.usedPercent, 9.4);
  assert.match(context.agents.agy.note ?? '', /500k/);
  assert.equal(context.agents.agy.categories.reduce((s, c) => s + c.tokens, 0), 47000);
  assert.ok(context.agents.agy.categories.some((c) => c.key === 'rules'));
  assert.ok(context.agents.agy.categories.some((c) => c.key === 'skills'));
  assert.equal(context.agents.agy.cache?.cachedTokens, 44200);
  assert.equal(context.agents.agy.cache?.newInputTokens, 2800);
  assert.equal(context.agents.agy.cache?.cachedPercent, 94.0);
});

test('ContextAnalysisService clears snapshot on DELETE /api/rooms/:id and recovers when codexSessionsDir appears later', async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-ctx-regress-'));
  const dataDir = path.join(rootDir, 'data');
  const artifactsDir = path.join(dataDir, 'artifacts');
  const workspacePath = path.join(rootDir, 'workspace');
  const userHomeDir = path.join(rootDir, 'home');
  const lateCodexDir = path.join(userHomeDir, '.codex', 'sessions');
  const agyHomeDir = path.join(userHomeDir, '.gemini');

  fs.mkdirSync(artifactsDir, { recursive: true });
  fs.mkdirSync(workspacePath, { recursive: true });
  fs.mkdirSync(agyHomeDir, { recursive: true });
  // Intentionally do NOT create lateCodexDir yet.
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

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
    codexSessionsDir: lateCodexDir,
    agyHomeDir,
  });

  const app = new Hono();
  app.route('/api/rooms', createRoomRoutes(repos, bus, hub, artifacts, service));

  const now = Date.now();
  const room = repos.rooms.create(
    {
      title: 'Regression Room',
      workspacePath,
      participants: ['personal', 'codex'],
    },
    'default-personal',
  );
  repos.tasks.create({
    id: 't-personal-regress',
    roomId: room.id,
    agent: 'personal',
    workspacePath,
    prompt: 'Hello',
    inputArtifactIds: [],
    status: 'completed',
    round: 1,
    outputArtifactIds: [],
    startedAt: now,
    finishedAt: now + 50,
  });

  service.recordPersonalSnapshot(room.id, {
    taskId: 't-personal-regress',
    model: 'gpt-5',
    provider: 'openai',
    usedTokens: 12345,
    contextWindow: 400000,
    categories: [{ key: 'messages', label: CONTEXT_CATEGORY_LABELS.messages, tokens: 12345, estimated: true }],
    messageCount: 1,
    updatedAt: now + 50,
  });

  const codexSid = '019f0000-0000-7000-8000-000000000099';
  repos.tasks.create({
    id: 't-codex-regress',
    roomId: room.id,
    agent: 'codex',
    workspacePath,
    prompt: 'Check',
    inputArtifactIds: [],
    externalSessionId: codexSid,
    status: 'completed',
    round: 2,
    outputArtifactIds: [],
    startedAt: now + 60,
    finishedAt: now + 90,
  });

  // 1. Before lateCodexDir exists, codex should gracefully return none (without poisoning cache)
  const initialCtx = service.analyzeRoomContext(room.id);
  assert.equal(initialCtx.agents.personal.source, 'live_runtime');
  assert.equal(initialCtx.agents.personal.usedTokens, 12345);
  assert.equal(initialCtx.agents.codex.source, 'none');

  // 2. Once lateCodexDir and the rollout file are created, subsequent lookup finds the rollout
  const rolloutDir = path.join(lateCodexDir, '2026', '12', '16');
  fs.mkdirSync(rolloutDir, { recursive: true });
  fs.writeFileSync(
    path.join(rolloutDir, `rollout-2026-12-16-${codexSid}.jsonl`),
    [
      JSON.stringify({
        type: 'turn_context',
        payload: { model: 'gpt-6.3-astra', model_context_window: 353400 },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: 'Hello Codex' },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            model_context_window: 353400,
            last_token_usage: {
              input_tokens: 8000,
              cached_input_tokens: 6000,
              output_tokens: 500,
              total_tokens: 8500,
            },
          },
        },
      }),
    ].join('\n'),
  );

  const recoveredCtx = service.analyzeRoomContext(room.id);
  assert.equal(recoveredCtx.agents.codex.source, 'codex_session');
  assert.equal(recoveredCtx.agents.codex.usedTokens, 8500);

  // 3. Deleting the room clears its in-memory personal runtime snapshot
  const delRes = await app.request(`/api/rooms/${room.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);

  // Re-insert a room row with the same ID and verify stale live_runtime snapshot is gone
  db.prepare(`
    INSERT INTO rooms (
      id, title, title_source, workspace_path, default_persona_id, participants_json, auto_approve, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    room.id,
    'Recreated Room',
    'manual',
    workspacePath,
    'default-personal',
    JSON.stringify(['personal']),
    0,
    now,
    now,
  );
  const afterDeleteCtx = service.analyzeRoomContext(room.id);
  assert.equal(afterDeleteCtx.agents.personal.source, 'estimated');
  assert.notEqual(afterDeleteCtx.agents.personal.usedTokens, 12345);
});

test('AGY effective context window caps at 500k auto-compaction limit while preserving smaller models and Personal Google windows', (t) => {
  assert.equal(AGY_AUTO_COMPACT_CONTEXT_WINDOW, 500_000);
  assert.equal(resolveAgyEffectiveContextWindow(1_048_576), 500_000);
  assert.equal(resolveAgyEffectiveContextWindow(200_000), 200_000);
  assert.equal(resolveAgyEffectiveContextWindow(undefined), 500_000);
  assert.equal(resolveModelContextWindow('google', 'gemini-2.5-pro'), 1_048_576);

  const { workspacePath, repos, service } = setupEnv(t);

  const createRoomWithAgyTask = (
    title: string,
    taskId: string,
    round: number,
    contextUsed: number,
    contextSize: number,
  ) => {
    const now = Date.now() + round * 1000;
    const room = repos.rooms.create(
      { title, workspacePath, participants: ['personal', 'agy'] },
      'default-personal',
    );
    repos.tasks.create({
      id: taskId,
      roomId: room.id,
      agent: 'agy',
      workspacePath,
      prompt: 'Check context window',
      inputArtifactIds: [],
      usage: {
        inputTokens: contextUsed - 1000,
        outputTokens: 1000,
        totalTokens: contextUsed,
        contextUsed,
        contextSize,
      },
      status: 'completed',
      round,
      outputArtifactIds: [],
      startedAt: now,
      finishedAt: now + 100,
    });
    return room;
  };

  // 1. 1M-class AGY session capped to 500k (263k / 500k = 52.6%)
  const cappedRoom = createRoomWithAgyTask('AGY 1M Capped', 't-agy-cap-1', 1, 263000, 1048576);
  const cappedCtx = service.analyzeRoomContext(cappedRoom.id);
  assert.equal(cappedCtx.agents.agy.contextWindow, 500000);
  assert.equal(cappedCtx.agents.agy.freeTokens, 237000);
  assert.equal(cappedCtx.agents.agy.usedPercent, 52.6);
  assert.match(cappedCtx.agents.agy.note ?? '', /500k/);

  // 2. Momentarily exceeding 500k right before compaction clamps freeTokens=0 and usedPercent=100
  const overRoom = createRoomWithAgyTask('AGY Over 500k', 't-agy-over-1', 2, 510000, 1048576);
  const overCtx = service.analyzeRoomContext(overRoom.id);
  assert.equal(overCtx.agents.agy.contextWindow, 500000);
  assert.equal(overCtx.agents.agy.freeTokens, 0);
  assert.equal(overCtx.agents.agy.usedPercent, 100);

  // 3. Smaller 200k model keeps 200k window and does not claim 500k cap
  const smallRoom = createRoomWithAgyTask('AGY 200k Model', 't-agy-200k-1', 3, 40000, 200000);
  const smallCtx = service.analyzeRoomContext(smallRoom.id);
  assert.equal(smallCtx.agents.agy.contextWindow, 200000);
  assert.equal(smallCtx.agents.agy.freeTokens, 160000);
  assert.equal(smallCtx.agents.agy.usedPercent, 20);
  assert.doesNotMatch(smallCtx.agents.agy.note ?? '', /500k/);
});

test('ContextAnalysisService estimates post-compaction AGY context and resets transcript history on CHECKPOINT', (t) => {
  const { agyHomeDir, workspacePath, repos, service } = setupEnv(t);

  // 1. Legacy or newly completed /compact task must estimate post-compaction usage instead of locking at 100%
  {
    const now = Date.now();
    const sid = '384074ca-6a24-4b63-8592-be9f0df5a5e3';
    const transcriptDir = path.join(agyHomeDir, 'antigravity-cli', 'brain', sid, '.system_generated', 'logs');
    fs.mkdirSync(transcriptDir, { recursive: true });
    fs.writeFileSync(
      path.join(transcriptDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'x'.repeat(200_000) }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', content: 'y'.repeat(200_000) }),
        JSON.stringify({ step_index: 2, type: 'CHECKPOINT', output_tokens: 4926, content: '# Resuming from a compaction' }),
      ].join('\n'),
    );

    const room = repos.rooms.create(
      { title: 'AGY Compacted', workspacePath, participants: ['personal', 'agy'] },
      'default-personal',
    );
    repos.tasks.create({
      id: 't-agy-pre-compact',
      roomId: room.id,
      agent: 'agy',
      workspacePath,
      prompt: 'Previous task',
      inputArtifactIds: [],
      externalSessionId: sid,
      usage: {
        inputTokens: 458000,
        outputTokens: 2810,
        totalTokens: 460810,
        contextUsed: 460810,
        contextSize: 1048576,
      },
      status: 'completed',
      round: 1,
      outputArtifactIds: [],
      startedAt: now,
      finishedAt: now + 100,
    });
    repos.tasks.create({
      id: 't-agy-compact-1',
      roomId: room.id,
      agent: 'agy',
      workspacePath,
      prompt: '/compact',
      inputArtifactIds: [],
      externalSessionId: sid,
      // Simulate legacy persisted usage where contextUsed was mistakenly recorded as 505887
      usage: {
        inputTokens: 500961,
        outputTokens: 4926,
        totalTokens: 505887,
        reasoningTokens: 529,
        contextUsed: 505887,
        contextSize: 1048576,
      },
      status: 'completed',
      round: 2,
      outputArtifactIds: [],
      startedAt: now + 200,
      finishedAt: now + 300,
    });

    const ctx = service.analyzeRoomContext(room.id);
    assert.equal(ctx.agents.agy.hasData, true);
    assert.equal(ctx.agents.agy.isEstimate, true);
    assert.equal(ctx.agents.agy.source, 'estimated');
    assert.equal(ctx.agents.agy.contextWindow, 500000);
    assert.ok(ctx.agents.agy.usedTokens < 50000, `expected < 50000, got ${ctx.agents.agy.usedTokens}`);
    assert.ok((ctx.agents.agy.usedPercent ?? 100) < 15, `expected < 15%, got ${ctx.agents.agy.usedPercent}`);
    assert.equal(ctx.agents.agy.cache, undefined);
    const messagesCat = ctx.agents.agy.categories.find((c) => c.key === 'messages');
    assert.equal(messagesCat?.tokens, 4397);
    assert.match(ctx.agents.agy.note ?? '', /已压缩/);
    assert.match(ctx.agents.agy.note ?? '', /500k/);

    // 2. Subsequent normal turn uses CHECKPOINT + new turn tokens only (pre-compaction history discarded)
    fs.appendFileSync(
      path.join(transcriptDir, 'transcript.jsonl'),
      '\n' + JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: 'next turn' }),
    );
    repos.tasks.create({
      id: 't-agy-post-compact',
      roomId: room.id,
      agent: 'agy',
      workspacePath,
      prompt: 'next turn',
      inputArtifactIds: [],
      externalSessionId: sid,
      usage: {
        inputTokens: 16000,
        outputTokens: 500,
        totalTokens: 16500,
        contextUsed: 16500,
        contextSize: 1048576,
      },
      status: 'completed',
      round: 3,
      outputArtifactIds: [],
      startedAt: now + 400,
      finishedAt: now + 500,
    });

    const postCtx = service.analyzeRoomContext(room.id);
    assert.equal(postCtx.agents.agy.source, 'acp_telemetry');
    assert.equal(postCtx.agents.agy.usedTokens, 16500);
    assert.equal(postCtx.agents.agy.model, 'gemini-4-neon-high');
    const postMessages = postCtx.agents.agy.categories.find((c) => c.key === 'messages');
    assert.ok(postMessages && postMessages.tokens < 6000, `expected pre-compaction turns discarded, got ${postMessages?.tokens}`);
  }

  // 3. Unbound /compact task with no prior AGY task reports no data yet
  {
    const room = repos.rooms.create(
      { title: 'AGY Unbound Compact', workspacePath, participants: ['personal', 'agy'] },
      'default-personal',
    );
    const now = Date.now();
    repos.tasks.create({
      id: 't-agy-unbound-compact',
      roomId: room.id,
      agent: 'agy',
      workspacePath,
      prompt: '/compact',
      inputArtifactIds: [],
      status: 'completed',
      round: 1,
      outputArtifactIds: [],
      startedAt: now,
      finishedAt: now + 10,
    });
    const ctx = service.analyzeRoomContext(room.id);
    assert.equal(ctx.agents.agy.hasData, false);
  }
});

test('ContextAnalysisService decodes AGY SQLite context_window_metadata, preserves planner model, handles multi-step /compact, and avoids -- on pending turns', (t) => {
  clearAgyTelemetryCache();
  t.after(() => clearAgyTelemetryCache());
  const { agyHomeDir, workspacePath, repos, service } = setupEnv(t);
  const convDir = path.join(agyHomeDir, 'antigravity-cli', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });

  const encodeCtxGroup = (label: string, tokens: number, children: Array<[string, number]> = []) =>
    Buffer.concat([
      pbBytes(1, label),
      pbInt(4, tokens),
      ...children.map(([cl, ct]) => pbBytes(5, Buffer.concat([pbBytes(1, cl), pbInt(3, ct)]))),
    ]);

  const encodeGenWithCtx = (opts: {
    modelEnum: number;
    execModelEnum?: number;
    modelName?: string;
    uncachedIn: number;
    cacheIn: number;
    out: number;
    stepIdx: number;
    usedTokens: number;
    maxTokens: number;
    groups: Buffer[];
  }) => {
    const usage = Buffer.concat([
      pbInt(2, opts.uncachedIn),
      pbInt(3, opts.out),
      pbInt(5, opts.cacheIn),
    ]);
    const breakdown = Buffer.concat(opts.groups.map((g) => pbBytes(1, g)));
    const ctxMeta = Buffer.concat([
      pbInt(1, opts.usedTokens),
      pbBytes(3, breakdown),
      pbInt(4, opts.maxTokens),
    ]);
    const chat = Buffer.concat([
      pbInt(3, opts.modelEnum),
      pbBytes(4, usage),
      pbBytes(9, pbBytes(10, ctxMeta)),
      ...(opts.modelName ? [pbBytes(21, opts.modelName)] : []),
      pbBytes(11, pbDuration(1800)),
      pbBytes(12, pbDuration(3500)),
    ]);
    const parts = [pbBytes(1, chat), pbInt(2, opts.stepIdx)];
    if (opts.execModelEnum) {
      parts.push(pbBytes(3, pbBytes(60, pbInt(1, opts.execModelEnum))));
    }
    return Buffer.concat(parts);
  };

  // 1. Claude Opus 5.5 DB with maxTokens=840000, real categories, multi-step /compact follow-up, and pending new turn fallback
  {
    const sid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const agyDb = new Database(path.join(convDir, `${sid}.db`));
    agyDb.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    `);
    const baseTs = Date.now() - 60_000;
    agyDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
      0,
      encodeGenWithCtx({
        modelEnum: 1402,
        uncachedIn: 5000,
        cacheIn: 68_000,
        out: 2000,
        stepIdx: 5,
        usedTokens: 74_000,
        maxTokens: 840_000,
        groups: [
          encodeCtxGroup('System Prompt', 12_000, [['identity', 2000], ['skills', 10_000]]),
          encodeCtxGroup('Tools', 9000),
          encodeCtxGroup('Mcp Tools', 3000),
          encodeCtxGroup('Rules', 1000),
          encodeCtxGroup('Unspecified', 500, [['acp_system_prompt', 500]]),
          encodeCtxGroup('Chat Messages', 48_500),
        ],
      }),
    );
    agyDb.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(
      5,
      15,
      3,
      pbBytes(1, pbDuration(baseTs)),
      null,
    );
    agyDb.close();

    const room = repos.rooms.create(
      { title: 'AGY DB Context Opus', workspacePath, participants: ['personal', 'agy'] },
      'default-personal',
    );
    repos.tasks.create({
      id: 't-agy-multi-compact',
      roomId: room.id,
      agent: 'agy',
      workspacePath,
      prompt: '/compact please continue working',
      inputArtifactIds: [],
      externalSessionId: sid,
      usage: {
        inputTokens: 73_000,
        outputTokens: 2000,
        totalTokens: 75_000,
        cachedInputTokens: 68_000,
        contextUsed: 75_000,
        contextSize: 1_000_000,
      },
      telemetry: {
        stepCount: 5,
        modelTimeMs: 12_000,
        decodeTimeMs: 10_000,
        toolTimeMs: 2000,
      },
      status: 'completed',
      round: 1,
      outputArtifactIds: [],
      startedAt: baseTs,
      finishedAt: baseTs + 15_000,
    });

    const ctx = service.analyzeRoomContext(room.id).agents.agy;
    assert.equal(ctx.source, 'acp_telemetry');
    assert.equal(ctx.isEstimate, false);
    assert.equal(ctx.usedTokens, 75_000);
    assert.equal(ctx.contextWindow, 840_000);
    assert.equal(ctx.model, 'Claude Opus 5.5 (High)');
    assert.equal(ctx.categories.find((c) => c.key === 'other'), undefined);
    assert.equal(ctx.categories.reduce((s, c) => s + c.tokens, 0), 75_000);
    assert.ok((ctx.categories.find((c) => c.key === 'skills')?.tokens ?? 0) > 9000);
    assert.ok((ctx.categories.find((c) => c.key === 'system_prompt')?.tokens ?? 0) > 2000);
    assert.match(ctx.note ?? '', /840k/);
    assert.match(ctx.note ?? '', /1M/);

    // New running turn with no usage yet must fall back to previous turn instead of returning hasData=false
    repos.tasks.create({
      id: 't-agy-pending-turn',
      roomId: room.id,
      agent: 'agy',
      workspacePath,
      prompt: 'next question',
      inputArtifactIds: [],
      externalSessionId: sid,
      status: 'running',
      round: 2,
      outputArtifactIds: [],
      startedAt: baseTs + 20_000,
    });
    const pendingCtx = service.analyzeRoomContext(room.id).agents.agy;
    assert.equal(pendingCtx.hasData, true);
    assert.equal(pendingCtx.usedTokens, 75_000);
    assert.equal(pendingCtx.contextWindow, 840_000);
    assert.match(pendingCtx.note ?? '', /新轮次执行中，暂沿用上一轮实测/);
  }

  // 2. Orchestrator (Neon) keeps primary planner model name, uses 512k window, and detects compactedPending checkpoint
  {
    const sid = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    const agyDb = new Database(path.join(convDir, `${sid}.db`));
    agyDb.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    `);
    const baseTs = Date.now() - 30_000;
    agyDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
      0,
      encodeGenWithCtx({
        modelEnum: 1537,
        execModelEnum: 1669,
        modelName: 'Orchestrator (Neon)',
        uncachedIn: 4000,
        cacheIn: 120_000,
        out: 1000,
        stepIdx: 2,
        usedTokens: 125_000,
        maxTokens: 512_000,
        groups: [encodeCtxGroup('System Prompt', 10_000), encodeCtxGroup('Chat Messages', 115_000)],
      }),
    );
    agyDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
      1,
      encodeGenWithCtx({
        modelEnum: 1669,
        modelName: 'gemini-flash-worker-agy',
        uncachedIn: 2000,
        cacheIn: 124_000,
        out: 800,
        stepIdx: 4,
        usedTokens: 126_000,
        maxTokens: 512_000,
        groups: [encodeCtxGroup('System Prompt', 10_000), encodeCtxGroup('Chat Messages', 116_000)],
      }),
    );
    agyDb.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(
      4,
      15,
      3,
      pbBytes(1, pbDuration(baseTs)),
      null,
    );
    agyDb.close();

    const room = repos.rooms.create(
      { title: 'AGY DB Orchestrator', workspacePath, participants: ['personal', 'agy'] },
      'default-personal',
    );
    repos.tasks.create({
      id: 't-agy-orch-1',
      roomId: room.id,
      agent: 'agy',
      workspacePath,
      prompt: 'orchestrate',
      inputArtifactIds: [],
      externalSessionId: sid,
      usage: {
        inputTokens: 126_000,
        outputTokens: 800,
        totalTokens: 126_800,
        contextUsed: 126_800,
        contextSize: 1_048_576,
      },
      status: 'completed',
      round: 1,
      outputArtifactIds: [],
      startedAt: baseTs,
      finishedAt: baseTs + 5000,
    });
    const orchCtx = service.analyzeRoomContext(room.id).agents.agy;
    assert.equal(orchCtx.model, 'Orchestrator (Neon)');
    assert.equal(orchCtx.contextWindow, 512_000);
    assert.equal(orchCtx.categories.find((c) => c.key === 'other'), undefined);

    // Append compaction checkpoint at step 5 (> latest gen step 4) -> compactedPending triggers estimated mode
    const agyDb2 = new Database(path.join(convDir, `${sid}.db`));
    agyDb2.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)').run(
      5,
      23,
      3,
      pbBytes(1, pbDuration(baseTs + 6000)),
      pbBytes(30, pbBytes(5, 'Compacted summary text '.repeat(60))),
    );
    agyDb2.close();

    const cpCtx = service.analyzeRoomContext(room.id).agents.agy;
    assert.equal(cpCtx.source, 'estimated');
    assert.equal(cpCtx.isEstimate, true);
    assert.equal(cpCtx.contextWindow, 512_000);
    assert.ok(cpCtx.usedTokens < 20_000, `expected compact estimate < 20k, got ${cpCtx.usedTokens}`);
    assert.match(cpCtx.note ?? '', /512k 有效窗口/);
  }
});
