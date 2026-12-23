import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  clearTeamworkTopologyCache,
  hasAliveSubagents,
  readTeamworkAgentTranscript,
  readTeamworkMessageFull,
  readTeamworkSnapshot,
  readTeamworkTopology,
  readTeamworkWorkspaceFile,
  resolveBrainRoot,
  resolveSubagentOrigin,
} from './reader.js';

const ROOT_ID = '11111111-1111-4111-8111-111111111111';
const COORD_ID = '22222222-2222-4222-8222-222222222222';
const MINER_ID = '33333333-3333-4333-8333-333333333333';
const KILL_ID = '44444444-4444-4444-8444-444444444444';

function makeTempAgyHome(t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-teamwork-test-'));
  t.after(() => {
    clearTeamworkTopologyCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data), 'utf8');
}

function seedTree(agyHome: string): void {
  const brain = resolveBrainRoot(agyHome);

  // Root -> Coordinator
  writeJson(
    path.join(brain, ROOT_ID, '.system_generated', 'subagents', `${COORD_ID}.json`),
    {
      conversationId: COORD_ID,
      spawnStepIndex: 10,
      state: 'SUBAGENT_STATE_ALIVE',
      subagentDescriptor: { typeName: 'teamwork', role: 'Teamwork Coordinator' },
      workspaceUris: ['file:///repo'],
    },
  );

  // Coordinator -> Spec Miner (ALIVE), Interviewer (KILLED), and cycle back to ROOT_ID
  writeJson(
    path.join(brain, COORD_ID, '.system_generated', 'subagents', `${MINER_ID}.json`),
    {
      conversationId: MINER_ID,
      spawnStepIndex: 20,
      state: 'SUBAGENT_STATE_ALIVE',
      subagentDescriptor: { typeName: 'teamwork_spec_miner', role: 'Spec Miner' },
    },
  );
  writeJson(
    path.join(brain, COORD_ID, '.system_generated', 'subagents', `${KILL_ID}.json`),
    {
      conversationId: KILL_ID,
      spawnStepIndex: 5,
      state: 'SUBAGENT_STATE_KILLED',
      subagentDescriptor: { typeName: 'teamwork_interviewer', role: 'Task Interviewer' },
    },
  );
  writeJson(
    path.join(brain, COORD_ID, '.system_generated', 'subagents', `${ROOT_ID}.json`),
    {
      conversationId: ROOT_ID,
      spawnStepIndex: 99,
      state: 'SUBAGENT_STATE_ALIVE',
      subagentDescriptor: { typeName: 'root', role: 'Fake Cycle Root' },
    },
  );

  // Messages across nodes
  const longText = 'A'.repeat(2500);
  writeJson(
    path.join(brain, COORD_ID, '.system_generated', 'messages', 'msg-agent-1.json'),
    {
      id: 'msg-agent-1',
      sender: ROOT_ID,
      recipient: COORD_ID,
      timestamp: '2026-12-21T08:00:01Z',
      hideFromUser: false,
      renderDetails: { messageTitle: 'Start Refactor' },
      content: longText,
    },
  );
  writeJson(
    path.join(brain, COORD_ID, '.system_generated', 'messages', 'read.json'),
    { 'msg-agent-1': true },
  );
  // Duplicate copy in another folder must deduplicate cleanly
  writeJson(
    path.join(brain, MINER_ID, '.system_generated', 'messages', 'msg-agent-1.json'),
    {
      id: 'msg-agent-1',
      sender: ROOT_ID,
      recipient: COORD_ID,
      timestamp: '2026-12-21T08:00:01Z',
      content: longText,
    },
  );
  // Undelivered message
  writeJson(
    path.join(brain, MINER_ID, '.system_generated', 'messages', 'undelivered', 'msg-agent-2.json'),
    {
      id: 'msg-agent-2',
      sender: COORD_ID,
      recipient: MINER_ID,
      timestamp: '2026-12-21T08:00:02Z',
      content: 'Analyze module graph',
    },
  );
  // Background task message
  writeJson(
    path.join(brain, MINER_ID, '.system_generated', 'messages', 'msg-bg-1.json'),
    {
      id: 'msg-bg-1',
      sender: `${MINER_ID}/task-5`,
      recipient: MINER_ID,
      timestamp: '2026-12-21T08:00:03Z',
      content: 'Command exited with code 0.',
    },
  );
  // System message
  writeJson(
    path.join(brain, ROOT_ID, '.system_generated', 'messages', 'msg-sys-1.json'),
    {
      id: 'msg-sys-1',
      sender: 'system',
      recipient: ROOT_ID,
      timestamp: '2026-12-21T08:00:04Z',
      hideFromUser: true,
      content: '[Notice] subagents stopped',
    },
  );
  // User message (must be filtered out)
  writeJson(
    path.join(brain, ROOT_ID, '.system_generated', 'messages', 'msg-user-1.json'),
    {
      id: 'msg-user-1',
      sender: 'user',
      recipient: ROOT_ID,
      timestamp: '2026-12-21T08:00:00Z',
      content: '',
      stepPayload: 'base64stuff',
    },
  );
  // Half-written malformed JSON must be ignored gracefully
  fs.writeFileSync(
    path.join(brain, ROOT_ID, '.system_generated', 'messages', 'msg-broken.json'),
    '{"id": "broken"',
    'utf8',
  );

  // Transcript + transcript_full for Spec Miner
  const logsDir = path.join(brain, MINER_ID, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        created_at: '2026-12-21T08:00:01Z',
        content: 'boot',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        model: 'gemini-4-neon',
        input_tokens: 100,
        output_tokens: 50,
        cache_read_tokens: 20,
        thinking: 'short thinking',
        truncated_fields: ['thinking'],
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"ls -la"', toolSummary: '"List files"' } },
          { name: 'read_file', args: { Path: '"/repo/Sidebar.tsx"', StartLine: '1', EndLine: '50' } },
        ],
      }),
      '{"partial_line":',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(logsDir, 'transcript_full.jsonl'),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      model: 'gemini-4-neon',
      thinking: 'FULL_UNTRUNCATED_THINKING_' + 'X'.repeat(5000),
      tool_calls: [
        { name: 'run_command', args: { CommandLine: '"ls -la"', toolSummary: '"List files"' } },
        { name: 'read_file', args: { Path: '"/repo/Sidebar.tsx"', StartLine: '1', EndLine: '50' } },
      ],
    }) + '\n',
    'utf8',
  );

  // Coordinator shared teamwork docs
  const specFile = path.join(brain, COORD_ID, 'scratch', '.agents', 'teamwork', 'SPEC.md');
  fs.mkdirSync(path.dirname(specFile), { recursive: true });
  fs.writeFileSync(specFile, '# Specification\n\nAll good.', 'utf8');
}

test('readTeamworkTopology traverses tree, handles cycles, and resolves roles', async (t) => {
  const agyHome = makeTempAgyHome(t);
  seedTree(agyHome);

  assert.deepEqual(await readTeamworkTopology(agyHome, 'not-a-uuid'), []);
  const nodes = await readTeamworkTopology(agyHome, ROOT_ID);
  assert.equal(nodes.length, 4);
  assert.deepEqual(
    nodes.map((n) => ({ id: n.conversationId, depth: n.depth, role: n.role, state: n.state })),
    [
      { id: ROOT_ID, depth: 0, role: 'Root (@agy)', state: 'alive' },
      { id: COORD_ID, depth: 1, role: 'Teamwork Coordinator', state: 'alive' },
      { id: MINER_ID, depth: 2, role: 'Spec Miner', state: 'alive' },
      { id: KILL_ID, depth: 2, role: 'Task Interviewer', state: 'killed' },
    ],
  );
  assert.deepEqual(await hasAliveSubagents(agyHome, ROOT_ID), { alive: true, count: 2 });
  assert.deepEqual(await resolveSubagentOrigin(agyHome, ROOT_ID, MINER_ID), {
    conversationId: MINER_ID,
    role: 'Spec Miner',
    typeName: 'teamwork_spec_miner',
  });
});

test('readTeamworkSnapshot classifies, deduplicates, filters user, and reads full content', async (t) => {
  const agyHome = makeTempAgyHome(t);
  seedTree(agyHome);

  const snap = await readTeamworkSnapshot(agyHome, 'room-1', ROOT_ID, {
    state: 'background_teamwork',
    sessionId: ROOT_ID,
    aliveSubagentCount: 0,
  });
  assert.equal(snap.hasTeamwork, true);
  assert.equal(snap.aliveSubagentCount, 2);
  assert.equal(snap.keepAlive.aliveSubagentCount, 2);
  assert.equal(snap.totalMessages, 4);
  assert.deepEqual(
    snap.messages.map((m) => ({
      id: m.id,
      kind: m.kind,
      read: m.readByRecipient,
      delivered: m.delivered,
      truncated: m.truncated,
    })),
    [
      { id: 'msg-agent-1', kind: 'agent_message', read: true, delivered: true, truncated: true },
      { id: 'msg-agent-2', kind: 'agent_message', read: false, delivered: false, truncated: false },
      { id: 'msg-bg-1', kind: 'background_task', read: false, delivered: true, truncated: false },
      { id: 'msg-sys-1', kind: 'system_notice', read: false, delivered: true, truncated: false },
    ],
  );
  assert.equal(snap.messages[0].sender.label, 'Root (@agy)');
  assert.equal(snap.messages[0].recipient.label, 'Teamwork Coordinator');
  assert.equal(snap.messages[2].sender.label, 'Spec Miner · task-5');
  assert.equal(snap.files.length, 1);
  assert.equal(snap.files[0].relativePath, 'SPEC.md');

  const full = await readTeamworkMessageFull(agyHome, ROOT_ID, 'msg-agent-1');
  assert.equal(full?.content.length, 2500);
  assert.equal(full?.title, 'Start Refactor');
  assert.equal(await readTeamworkMessageFull(agyHome, ROOT_ID, '../secret'), null);
});

test('transcript pagination, transcript_full lookup, and workspace file traversal protection', async (t) => {
  const agyHome = makeTempAgyHome(t);
  seedTree(agyHome);

  const tx = await readTeamworkAgentTranscript(agyHome, ROOT_ID, MINER_ID, { fullStepIndex: 1 });
  assert.ok(tx);
  assert.equal(tx.totalSteps, 2);
  assert.equal(tx.steps[1].hasTruncatedFields, true);
  assert.ok(tx.steps[1].thinking?.startsWith('FULL_UNTRUNCATED_THINKING_'));
  assert.equal(tx.steps[1].toolCalls?.[0].argsPreview, 'List files · ls -la');
  assert.equal(tx.steps[1].toolCalls?.[1].argsPreview, '/repo/Sidebar.tsx:L1-50');

  const filtered = await readTeamworkAgentTranscript(agyHome, ROOT_ID, MINER_ID, { afterStep: 0 });
  assert.equal(filtered?.steps.length, 1);
  assert.equal(filtered?.steps[0].stepIndex, 1);

  assert.equal(await readTeamworkWorkspaceFile(agyHome, ROOT_ID, '../escape.md'), null);
  assert.equal(await readTeamworkWorkspaceFile(agyHome, ROOT_ID, '/etc/passwd'), null);
  const spec = await readTeamworkWorkspaceFile(agyHome, ROOT_ID, 'SPEC.md');
  assert.ok(spec?.content.includes('# Specification'));
});

test('rejects symlink escapes outside brain root', async (t) => {
  const agyHome = makeTempAgyHome(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const outsideFile = path.join(outside, 'secret.md');
  fs.writeFileSync(outsideFile, 'TOP_SECRET', 'utf8');

  const teamworkDir = path.join(
    resolveBrainRoot(agyHome),
    COORD_ID,
    'scratch',
    '.agents',
    'teamwork',
  );
  fs.mkdirSync(teamworkDir, { recursive: true });
  writeJson(
    path.join(resolveBrainRoot(agyHome), ROOT_ID, '.system_generated', 'subagents', `${COORD_ID}.json`),
    {
      conversationId: COORD_ID,
      state: 'SUBAGENT_STATE_ALIVE',
      subagentDescriptor: { typeName: 'teamwork', role: 'Coordinator' },
    },
  );
  fs.symlinkSync(outsideFile, path.join(teamworkDir, 'leak.md'));

  assert.equal(await readTeamworkWorkspaceFile(agyHome, ROOT_ID, 'leak.md'), null);
});

test('readTeamworkAgentTranscript walks back past leading GENERIC steps and formats edit_file counts', async (t) => {
  const agyHome = makeTempAgyHome(t);
  seedTree(agyHome);

  const logsDir = path.join(
    resolveBrainRoot(agyHome),
    MINER_ID,
    '.system_generated',
    'logs',
  );
  fs.writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        content: 'boot',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        tool_calls: [
          {
            name: 'edit_file',
            args: {
              Path: '"/repo/App.tsx"',
              Edits: [{ Target: 'a', Replacement: 'b' }, { Target: 'c', Replacement: 'd' }],
            },
          },
          { name: 'read_file', args: { Path: '"/repo/index.css"' } },
          { name: 'read_file', args: { Path: '"/repo/main.tsx"' } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'Applied 2 edits' }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', content: 'Showing lines 1-10 of 10' }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', content: 'Showing lines 1-5 of 5' }),
    ].join('\n'),
    'utf8',
  );

  const tx = await readTeamworkAgentTranscript(agyHome, ROOT_ID, MINER_ID, { limit: 2 });
  assert.ok(tx);
  assert.equal(tx.steps[0]?.stepIndex, 1);
  assert.equal(tx.steps[0]?.type, 'PLANNER_RESPONSE');
  assert.equal(tx.steps[0]?.toolCalls?.[0]?.argsPreview, '/repo/App.tsx (2 处编辑)');
  assert.equal(tx.hasMore, true);
});

test('subagent runtime state distinguishes idle, undelivered-alive, server-restart stopped, and revived', async (t) => {
  const agyHome = makeTempAgyHome(t);
  seedTree(agyHome);
  clearTeamworkTopologyCache();

  const brain = resolveBrainRoot(agyHome);
  const nowSec = Date.now() / 1000;
  const setMtime = (filePath: string, ms: number) => {
    const sec = ms / 1000;
    fs.utimesSync(filePath, sec, sec);
  };

  // Make COORD_ID finished (PLANNER_RESPONSE DONE, no tool_calls) and no undelivered messages.
  const coordLog = path.join(brain, COORD_ID, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(coordLog), { recursive: true });
  fs.writeFileSync(
    coordLog,
    JSON.stringify({
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'All work complete.',
    }) + '\n',
    'utf8',
  );
  const coordSubFile = path.join(brain, ROOT_ID, '.system_generated', 'subagents', `${COORD_ID}.json`);
  const oldMs = Math.round(nowSec * 1000) - 60_000;
  setMtime(coordLog, oldMs);
  setMtime(coordSubFile, oldMs);

  // Make MINER_ID finished too, but it already has msg-agent-2.json inside undelivered/ from seedTree.
  const minerLog = path.join(brain, MINER_ID, '.system_generated', 'logs', 'transcript.jsonl');
  fs.writeFileSync(
    minerLog,
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'Waiting.',
    }) + '\n',
    'utf8',
  );
  const minerSubFile = path.join(brain, COORD_ID, '.system_generated', 'subagents', `${MINER_ID}.json`);
  setMtime(minerLog, oldMs);
  setMtime(minerSubFile, oldMs);

  // Without restart notice: COORD_ID is idle (or stopped if keepAlive=none), MINER_ID is alive because of undelivered msg.
  assert.deepEqual(await hasAliveSubagents(agyHome, ROOT_ID), { alive: true, count: 1 });
  const warmSnap = await readTeamworkSnapshot(agyHome, 'room-1', ROOT_ID, {
    state: 'idle_warm',
    sessionId: ROOT_ID,
    aliveSubagentCount: 0,
  });
  assert.equal(warmSnap.agents.find((a) => a.conversationId === COORD_ID)?.state, 'idle');
  assert.equal(warmSnap.agents.find((a) => a.conversationId === MINER_ID)?.state, 'alive');
  assert.equal(warmSnap.aliveSubagentCount, 1);

  const deadSnap = await readTeamworkSnapshot(agyHome, 'room-1', ROOT_ID, {
    state: 'none',
    aliveSubagentCount: 0,
  });
  assert.equal(deadSnap.agents.find((a) => a.conversationId === COORD_ID)?.state, 'stopped');

  // Remove MINER_ID undelivered message -> both finished -> no alive subagents!
  fs.rmSync(path.join(brain, MINER_ID, '.system_generated', 'messages', 'undelivered', 'msg-agent-2.json'));
  clearTeamworkTopologyCache();
  assert.deepEqual(await hasAliveSubagents(agyHome, ROOT_ID), { alive: false, count: 0 });

  // Add a newer server-restart notice on Root -> even a running transcript is classified stopped.
  const minerUndel = path.join(brain, MINER_ID, '.system_generated', 'messages', 'undelivered', 'msg-new.json');
  fs.writeFileSync(minerUndel, JSON.stringify({ id: 'msg-new', sender: COORD_ID, recipient: MINER_ID, content: 'wake' }));
  const restartMs = oldMs + 30_000;
  writeJson(
    path.join(brain, ROOT_ID, '.system_generated', 'messages', 'msg-restart.json'),
    {
      id: 'msg-restart',
      sender: 'system',
      recipient: ROOT_ID,
      timestamp: new Date(restartMs).toISOString(),
      hideFromUser: true,
      content: '[Notice] All your subagents and background tasks have been stopped due to server restart.',
    },
  );
  clearTeamworkTopologyCache();
  assert.deepEqual(await hasAliveSubagents(agyHome, ROOT_ID), { alive: false, count: 0 });
  const restartedSnap = await readTeamworkSnapshot(agyHome, 'room-1', ROOT_ID, {
    state: 'idle_warm',
    sessionId: ROOT_ID,
    aliveSubagentCount: 0,
  });
  assert.equal(restartedSnap.agents.find((a) => a.conversationId === MINER_ID)?.state, 'stopped');

  // Revive MINER_ID with newer transcript activity AFTER the restart notice -> alive again!
  setMtime(minerLog, restartMs + 10_000);
  clearTeamworkTopologyCache();
  assert.deepEqual(await hasAliveSubagents(agyHome, ROOT_ID), { alive: true, count: 1 });
  const revivedSnap = await readTeamworkSnapshot(agyHome, 'room-1', ROOT_ID, {
    state: 'background_teamwork',
    sessionId: ROOT_ID,
    aliveSubagentCount: 0,
  });
  assert.equal(revivedSnap.agents.find((a) => a.conversationId === MINER_ID)?.state, 'alive');
});

test('clearTeamworkTopologyCache(rootSessionId) evicts related subagent tail cache only', async (t) => {
  const agyHome = makeTempAgyHome(t);
  const brain = resolveBrainRoot(agyHome);
  const OTHER_ROOT_ID = '55555555-5555-4555-8555-555555555555';
  const OTHER_SUB_ID = '66666666-6666-4666-8666-666666666666';
  const fixedTime = new Date(Date.now() - 60_000);

  const seedRootWithSub = (rootId: string, subId: string) => {
    writeJson(
      path.join(brain, rootId, '.system_generated', 'subagents', `${subId}.json`),
      {
        conversationId: subId,
        spawnStepIndex: 1,
        state: 'SUBAGENT_STATE_ALIVE',
        subagentDescriptor: { typeName: 'worker', role: 'Worker' },
      },
    );
    const logPath = path.join(brain, subId, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    return logPath;
  };

  const runningLine = '{"type":"PLANNER_RESPONSE","status":"RUNNING","pad":"xx"}\n';
  const idleLine = '{"type":"PLANNER_RESPONSE","status":"DONE","pad":"xxxxx"}\n';
  assert.equal(Buffer.byteLength(runningLine), Buffer.byteLength(idleLine));

  const targetLog = seedRootWithSub(ROOT_ID, COORD_ID);
  const otherLog = seedRootWithSub(OTHER_ROOT_ID, OTHER_SUB_ID);
  fs.writeFileSync(targetLog, runningLine, 'utf8');
  fs.writeFileSync(otherLog, runningLine, 'utf8');
  fs.utimesSync(targetLog, fixedTime, fixedTime);
  fs.utimesSync(otherLog, fixedTime, fixedTime);

  const warm = (sessionId: string) => ({
    state: 'idle_warm' as const,
    sessionId,
    aliveSubagentCount: 0,
  });

  assert.equal(
    (await readTeamworkSnapshot(agyHome, 'room-a', ROOT_ID, warm(ROOT_ID))).agents.find((a) => a.conversationId === COORD_ID)?.state,
    'alive',
  );
  assert.equal(
    (await readTeamworkSnapshot(agyHome, 'room-b', OTHER_ROOT_ID, warm(OTHER_ROOT_ID))).agents.find((a) => a.conversationId === OTHER_SUB_ID)?.state,
    'alive',
  );

  // Rewrite with identical byte length and mtime so only cache eviction exposes the change.
  fs.writeFileSync(targetLog, idleLine, 'utf8');
  fs.writeFileSync(otherLog, idleLine, 'utf8');
  fs.utimesSync(targetLog, fixedTime, fixedTime);
  fs.utimesSync(otherLog, fixedTime, fixedTime);

  clearTeamworkTopologyCache(ROOT_ID);

  assert.equal(
    (await readTeamworkSnapshot(agyHome, 'room-a', ROOT_ID, warm(ROOT_ID))).agents.find((a) => a.conversationId === COORD_ID)?.state,
    'idle',
  );
  assert.equal(
    (await readTeamworkSnapshot(agyHome, 'room-b', OTHER_ROOT_ID, warm(OTHER_ROOT_ID))).agents.find((a) => a.conversationId === OTHER_SUB_ID)?.state,
    'alive',
  );
});

test('concurrent forceFresh rediscovers new subagents and missing roots never poison cache', async (t) => {
  const agyHome = makeTempAgyHome(t);
  const brain = resolveBrainRoot(agyHome);

  // Missing root must return empty without poisoning cache once created.
  assert.deepEqual(await readTeamworkTopology(agyHome, ROOT_ID), []);
  writeJson(
    path.join(brain, ROOT_ID, '.system_generated', 'subagents', `${COORD_ID}.json`),
    {
      conversationId: COORD_ID,
      state: 'SUBAGENT_STATE_ALIVE',
      subagentDescriptor: { typeName: 'teamwork', role: 'Coordinator' },
    },
  );
  const createdNodes = await readTeamworkTopology(agyHome, ROOT_ID);
  assert.equal(createdNodes.length, 2);

  // Launch concurrent read + forceFresh after adding a new subagent, and ensure fresh read sees it.
  const firstRead = readTeamworkTopology(agyHome, ROOT_ID);
  writeJson(
    path.join(brain, ROOT_ID, '.system_generated', 'subagents', `${MINER_ID}.json`),
    {
      conversationId: MINER_ID,
      state: 'SUBAGENT_STATE_ALIVE',
      subagentDescriptor: { typeName: 'teamwork_spec_miner', role: 'Spec Miner' },
    },
  );
  const [freshOrigin, initialNodes] = await Promise.all([
    resolveSubagentOrigin(agyHome, ROOT_ID, MINER_ID),
    firstRead,
  ]);
  assert.ok(initialNodes.length >= 2);
  assert.deepEqual(freshOrigin, {
    conversationId: MINER_ID,
    role: 'Spec Miner',
    typeName: 'teamwork_spec_miner',
  });

  // Clearing cache while a read is in flight must not bleed stale data into post-clear reads.
  const inFlight = readTeamworkTopology(agyHome, ROOT_ID);
  clearTeamworkTopologyCache(ROOT_ID);
  const postClear = await readTeamworkTopology(agyHome, ROOT_ID);
  await inFlight;
  assert.equal(postClear.length, 3);
});

test('readTeamworkWorkspaceFile handles 0-byte files without error', async (t) => {
  const agyHome = makeTempAgyHome(t);
  seedTree(agyHome);
  const emptyFile = path.join(
    resolveBrainRoot(agyHome),
    COORD_ID,
    'scratch',
    '.agents',
    'teamwork',
    'EMPTY.md',
  );
  fs.writeFileSync(emptyFile, '', 'utf8');

  const preview = await readTeamworkWorkspaceFile(agyHome, ROOT_ID, 'EMPTY.md');
  assert.deepEqual(preview, {
    relativePath: 'EMPTY.md',
    content: '',
    byteSize: 0,
    truncated: false,
  });
});
