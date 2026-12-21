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
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls -la' } }],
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
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls -la' } }],
    }) + '\n',
    'utf8',
  );

  // Coordinator shared teamwork docs
  const specFile = path.join(brain, COORD_ID, 'scratch', '.agents', 'teamwork', 'SPEC.md');
  fs.mkdirSync(path.dirname(specFile), { recursive: true });
  fs.writeFileSync(specFile, '# Specification\n\nAll good.', 'utf8');
}

test('readTeamworkTopology traverses tree, handles cycles, and resolves roles', (t) => {
  const agyHome = makeTempAgyHome(t);
  seedTree(agyHome);

  assert.deepEqual(readTeamworkTopology(agyHome, 'not-a-uuid'), []);
  const nodes = readTeamworkTopology(agyHome, ROOT_ID);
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
  assert.deepEqual(hasAliveSubagents(agyHome, ROOT_ID), { alive: true, count: 2 });
  assert.deepEqual(resolveSubagentOrigin(agyHome, ROOT_ID, MINER_ID), {
    conversationId: MINER_ID,
    role: 'Spec Miner',
    typeName: 'teamwork_spec_miner',
  });
});

test('readTeamworkSnapshot classifies, deduplicates, filters user, and reads full content', (t) => {
  const agyHome = makeTempAgyHome(t);
  seedTree(agyHome);

  const snap = readTeamworkSnapshot(agyHome, 'room-1', ROOT_ID, {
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

  const full = readTeamworkMessageFull(agyHome, ROOT_ID, 'msg-agent-1');
  assert.equal(full?.content.length, 2500);
  assert.equal(full?.title, 'Start Refactor');
  assert.equal(readTeamworkMessageFull(agyHome, ROOT_ID, '../secret'), null);
});

test('transcript pagination, transcript_full lookup, and workspace file traversal protection', (t) => {
  const agyHome = makeTempAgyHome(t);
  seedTree(agyHome);

  const tx = readTeamworkAgentTranscript(agyHome, ROOT_ID, MINER_ID, { fullStepIndex: 1 });
  assert.ok(tx);
  assert.equal(tx.totalSteps, 2);
  assert.equal(tx.steps[1].hasTruncatedFields, true);
  assert.ok(tx.steps[1].thinking?.startsWith('FULL_UNTRUNCATED_THINKING_'));

  const filtered = readTeamworkAgentTranscript(agyHome, ROOT_ID, MINER_ID, { afterStep: 0 });
  assert.equal(filtered?.steps.length, 1);
  assert.equal(filtered?.steps[0].stepIndex, 1);

  assert.equal(readTeamworkWorkspaceFile(agyHome, ROOT_ID, '../escape.md'), null);
  assert.equal(readTeamworkWorkspaceFile(agyHome, ROOT_ID, '/etc/passwd'), null);
  const spec = readTeamworkWorkspaceFile(agyHome, ROOT_ID, 'SPEC.md');
  assert.ok(spec?.content.includes('# Specification'));
});

test('rejects symlink escapes outside brain root', (t) => {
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

  assert.equal(readTeamworkWorkspaceFile(agyHome, ROOT_ID, 'leak.md'), null);
});
