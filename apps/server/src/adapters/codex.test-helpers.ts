import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ApprovalGate } from '../core/approvals.js';
import { ArtifactStore } from '../core/artifacts.js';
import { RoomEventBus } from '../core/events.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { fixture } from './test-support.js';
import { AdapterRegistry } from './types.js';

const bridge = fileURLToPath(new URL('./codex-hook.mjs', import.meta.url));

// Regular file descriptors also work when a sandbox restricts Node's IPC sockets.
export function runBridge(cwd: string, args: string[], input: string, env: NodeJS.ProcessEnv) {
  const [stdin, stdout, stderr] = ['stdin', 'stdout', 'stderr'].map((name) => path.join(cwd, name));
  fs.writeFileSync(stdin, input);
  const stdio = [fs.openSync(stdin, 'r'), fs.openSync(stdout, 'w'), fs.openSync(stderr, 'w')];
  try {
    const result = spawnSync(process.execPath, [...args, bridge], { cwd, stdio, env, timeout: 3000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0);
    return { stdout: fs.readFileSync(stdout, 'utf8'), stderr: fs.readFileSync(stderr, 'utf8') };
  } finally {
    stdio.forEach((fd) => fs.closeSync(fd));
  }
}

export function createRoomFixture(t: TestContext) {
  const { workspacePath } = fixture(t, 'codex');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-codex-data-'));
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const config = {
    dataDir, artifactsDir, dbPath: ':memory:',
    host: '127.0.0.1', port: 4321, defaultModel: 'test', defaultProvider: 'openai' as const,
  };
  const db = initDatabase(config);
  t.after(() => db.close());
  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const gate = new ApprovalGate(repos.approvals, bus, 2500);
  const store = new ArtifactStore(config, repos.artifacts, bus);
  const adapters = new AdapterRegistry();
  const room = repos.rooms.create({ title: 'room', workspacePath, participants: ['codex'] }, 'default-personal');
  return { adapters, room, repos, bus, gate, store, workspacePath };
}

export const fakeAppServerScript = String.raw`
const fs = require('node:fs');
const lines = require('node:readline').createInterface({ input: fs.createReadStream(null, { fd: 0 }) });
const mode = process.argv[1];
const wirePath = process.argv[2];
const send = (msg) => fs.writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
lines.on('line', (line) => {
  const msg = JSON.parse(line);
  if (wirePath) fs.appendFileSync(wirePath, JSON.stringify(msg) + '\n');
  if (msg.id === 1 && msg.method === 'initialize') {
    return send({ id: 1, result: { userAgent: 'codex-test' } });
  }
  if (mode === 'caps' || mode === 'no-models' || mode === 'models-only') {
    if (mode === 'models-only' && (msg.id === 2 || msg.id === 3)) {
      return send({ id: msg.id, error: { message: 'unsupported' } });
    }
    if (msg.method === 'model/list') {
      if (mode === 'no-models') return send({ id: msg.id, error: { message: 'unsupported' } });
      if (msg.params.cursor === 'next') {
        return send({ id: msg.id, result: { data: [
          { id: 'fast', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
          { id: 'other', hidden: true },
        ] } });
      }
      return send({ id: msg.id, result: {
        data: [{
          id: 'alias', model: 'smart', displayName: 'Smart', isDefault: true,
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low', description: 'Fast' }, { reasoningEffort: 'medium' },
            { reasoningEffort: 'high' }, { reasoningEffort: 'persistent' },
            { reasoningEffort: 'high' }, {}, { reasoningEffort: 'invalid value' },
          ],
        }],
        nextCursor: 'next',
      } });
    }
    if (msg.id === 2 && msg.method === 'skills/list') {
      return send({
        id: 2,
        result: {
          data: [
            {
              cwd: process.cwd(),
              skills: [
                { name: 'frontend-design', description: 'Build crisp UIs', scope: 'user', enabled: true, pluginId: null },
                { name: 'disabled-skill', description: 'Should skip', scope: 'user', enabled: false, pluginId: null },
                { name: 'plan:plan', description: 'Long desc', interface: { shortDescription: 'Build planning brief' }, scope: 'user', enabled: true, pluginId: 'plan@openai' },
                { name: 'skill-creator', description: 'Create skills', scope: 'system', enabled: true, pluginId: null },
              ],
            },
          ],
        },
      });
    }
    if (msg.id === 3 && msg.method === 'config/read') {
      return send({ id: 3, result: { config: { model: 'gpt-6.3-astra', model_reasoning_effort: 'high' } } });
    }
  } else if (mode === 'compact') {
    if (msg.id === 2 && msg.method === 'thread/resume') {
      return send({ id: 2, result: {} });
    }
    if (msg.id === 3 && msg.method === 'thread/compact/start') {
      send({ id: 3, result: {} });
      return send({ method: 'thread/compacted', params: { threadId: msg.params.threadId, turnId: 't1' } });
    }
  } else if (mode === 'sample-ok' || mode === 'sample-null') {
    if (msg.id === 2 && msg.method === 'thread/resume') {
      return send({ id: 2, result: { thread: { id: msg.params.threadId, turns: [{ id: 'turn-latest-1' }] } } });
    }
    if (msg.id === 3 && msg.method === 'thread/sample') {
      if (mode === 'sample-null') {
        return send({ id: 3, result: { sourceTurnId: 'turn-latest-1', responseId: 'r1', text: null } });
      }
      send({ method: 'thread/sample/textDelta', params: { requestId: 3, delta: 'Sample ' } });
      return send({ id: 3, result: { sourceTurnId: 'turn-latest-1', responseId: 'r1', text: 'Sample answer!' } });
    }
  } else if (mode === 'app-turn') {
    if (msg.id === 2 && (msg.method === 'thread/start' || msg.method === 'thread/resume')) {
      return send({ id: 2, result: { thread: { id: 'thr-app-1' }, model: 'gpt-6.3-astra', modelProvider: 'openai' } });
    }
    if (msg.id === 3 && msg.method === 'turn/start') {
      send({ id: 3, result: { turn: { id: 'turn-app-1', status: 'inProgress', items: [] } } });
      send({ method: 'turn/started', params: { threadId: 'thr-app-1', turn: { id: 'turn-app-1' } } });
      send({ method: 'item/reasoning/summaryTextDelta', params: { threadId: 'thr-app-1', turnId: 'turn-app-1', itemId: 'r1', summaryIndex: 0, delta: 'Inspecting files' } });
      send({ method: 'item/started', params: { threadId: 'thr-app-1', turnId: 'turn-app-1', item: { id: 'cmd1', type: 'commandExecution', command: 'ls -la', cwd: process.cwd(), commandActions: [], status: 'inProgress' } } });
      send({ method: 'item/commandExecution/outputDelta', params: { threadId: 'thr-app-1', turnId: 'turn-app-1', itemId: 'cmd1', delta: 'docs\n' } });
      send({ method: 'item/completed', params: { threadId: 'thr-app-1', turnId: 'turn-app-1', item: { id: 'cmd1', type: 'commandExecution', command: 'ls -la', cwd: process.cwd(), commandActions: [], status: 'completed', exitCode: 0, aggregatedOutput: 'docs\n' } } });
      send({ method: 'item/started', params: { threadId: 'thr-app-1', turnId: 'turn-app-1', item: { id: 'fc1', type: 'fileChange', changes: [{ path: 'docs/plugins.md', kind: { type: 'add' }, diff: '+hello' }], status: 'inProgress' } } });
      send({ method: 'item/completed', params: { threadId: 'thr-app-1', turnId: 'turn-app-1', item: { id: 'fc1', type: 'fileChange', changes: [{ path: 'docs/plugins.md', kind: { type: 'add' }, diff: '+hello' }], status: 'completed' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-app-1', turnId: 'turn-app-1', itemId: 'msg1', delta: 'Done! ' } });
      send({ method: 'item/completed', params: { threadId: 'thr-app-1', turnId: 'turn-app-1', item: { id: 'msg1', type: 'agentMessage', text: 'Done! Created docs/plugins.md' } } });
      const tu = { last: { inputTokens: 120, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 30, reasoningOutputTokens: 5, totalTokens: 150 }, total: { inputTokens: 120, cachedInputTokens: 20, cacheWriteInputTokens: 0, outputTokens: 30, reasoningOutputTokens: 5, totalTokens: 150 }, modelContextWindow: 200000 };
      send({ method: 'thread/tokenUsage/updated', params: { threadId: 'thr-app-1', turnId: 'turn-app-1', tokenUsage: tu } });
      send({ method: 'thread/tokenUsage/updated', params: { threadId: 'thr-app-1', turnId: 'turn-app-1', tokenUsage: tu } });
      return send({ method: 'turn/completed', params: { threadId: 'thr-app-1', turn: { id: 'turn-app-1', status: 'completed', items: [] } } });
    }
  } else if (mode === 'app-async-question') {
    if (msg.id === 2 && msg.method === 'thread/start') {
      return send({ id: 2, result: { thread: { id: 'thr-aq-1' }, model: 'gpt-6.3-astra', modelProvider: 'openai' } });
    }
    if (msg.id === 3 && msg.method === 'turn/start') {
      send({ id: 3, result: { turn: { id: 'turn-aq-1', status: 'inProgress', items: [] } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-aq-1', turnId: 'turn-aq-1', itemId: 'm0', delta: 'Checking options...' } });
      send({ method: 'item/completed', params: { threadId: 'thr-aq-1', turnId: 'turn-aq-1', item: { id: 'm0', type: 'agentMessage', text: 'Checking options...' } } });
      return send({
        method: 'item/completed',
        params: {
          threadId: 'thr-aq-1',
          turnId: 'turn-aq-1',
          item: {
            id: 'q1',
            type: 'agentMessage',
            delivery: 'async',
            text: 'Pick scope\n- Plugins\n- UI',
            questions: [{ title: 'Pick scope', options: ['Plugins', 'UI'] }],
          },
        },
      });
    }
    if (msg.method === 'turn/steer') {
      send({ id: msg.id, result: { turnId: 'turn-aq-1' } });
      const ans = msg.params.input?.[0]?.text || '';
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-aq-1', turnId: 'turn-aq-1', itemId: 'm2', delta: 'Got: ' + ans } });
      send({ method: 'item/completed', params: { threadId: 'thr-aq-1', turnId: 'turn-aq-1', item: { id: 'm2', type: 'agentMessage', text: 'Got: ' + ans } } });
      return send({ method: 'turn/completed', params: { threadId: 'thr-aq-1', turn: { id: 'turn-aq-1', status: 'completed', items: [] } } });
    }
  } else if (mode === 'app-blocking-question') {
    if (msg.id === 2 && msg.method === 'thread/start') {
      return send({ id: 2, result: { thread: { id: 'thr-blk-1' }, model: 'gpt-6.3-astra', modelProvider: 'openai' } });
    }
    if (msg.id === 3 && msg.method === 'turn/start') {
      send({ id: 3, result: { turn: { id: 'turn-blk-1', status: 'inProgress', items: [] } } });
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-blk-1', turnId: 'turn-blk-1', itemId: 'm0', delta: 'Need clarification' } });
      send({ method: 'item/completed', params: { threadId: 'thr-blk-1', turnId: 'turn-blk-1', item: { id: 'm0', type: 'agentMessage', text: 'Need clarification' } } });
      return send({
        id: 99,
        method: 'item/tool/requestUserInput',
        params: {
          threadId: 'thr-blk-1',
          turnId: 'turn-blk-1',
          itemId: 'ui-1',
          isBlocking: true,
          questions: [{ id: 'scope', header: '范围', question: '优先做哪块？', options: [{ label: 'Plugin', description: '插件系统' }, { label: 'UI', description: '界面' }] }],
        },
      });
    }
    if (msg.id === 99 && msg.result) {
      const picked = msg.result.answers?.scope?.answers?.join(',') || '';
      send({ method: 'item/agentMessage/delta', params: { threadId: 'thr-blk-1', turnId: 'turn-blk-1', itemId: 'm1', delta: 'Picked: ' + picked } });
      send({ method: 'item/completed', params: { threadId: 'thr-blk-1', turnId: 'turn-blk-1', item: { id: 'm1', type: 'agentMessage', text: 'Picked: ' + picked } } });
      return send({ method: 'turn/completed', params: { threadId: 'thr-blk-1', turn: { id: 'turn-blk-1', status: 'completed', items: [] } } });
    }
  } else if (mode === 'app-resume-cancel') {
    if (msg.id === 2 && msg.method === 'thread/resume') {
      return send({ id: 2, result: { thread: { id: msg.params.threadId }, model: 'gpt-6.3-astra', modelProvider: 'openai' } });
    }
    if (msg.id === 3 && msg.method === 'turn/start') {
      return send({ id: 3, result: { turn: { id: 'turn-rc-1', status: 'inProgress', items: [] } } });
    }
    if (msg.method === 'turn/interrupt') {
      send({ id: msg.id, result: {} });
      return send({ method: 'turn/completed', params: { threadId: 'thr-old-1', turn: { id: 'turn-rc-1', status: 'interrupted', items: [] } } });
    }
  }
});
`;
