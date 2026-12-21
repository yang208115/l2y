import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createAgentRoutes } from '../routes/agents.js';
import { DEFAULT_ACP_PROGRESS_PROMPT, parseAcpAvailableCommands, probeAcpModels, type AcpOptions } from './acp-client.js';
import { AgyAcpAdapter } from './agy-acp.js';
import { AdapterRegistry } from './types.js';
import { fixture } from './test-support.js';

// A separate Node peer exercises real pipe framing, bidirectional RPC and EOF.
const peer = String.raw`
const fs = require('node:fs');
const input = fs.createReadStream(null, { fd: 0 });
const lines = require('node:readline').createInterface({ input });
const logLine = (line) => fs.writeSync(1, line + '\n');
const scenario = process.argv[1];
const wirePath = process.argv[2];
if (!wirePath) {
  throw new Error('Missing wirePath argument for fake ACP peer');
}
const send = (msg) => logLine(JSON.stringify({ jsonrpc: '2.0', ...msg }));
const log = (msg) => fs.appendFileSync(wirePath, JSON.stringify(msg) + '\n');
let sessionId, promptId, permissionReceived, unknownReceived, promptCount = 0;
const update = (sessionUpdate, fields) => send({
  method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } },
});
lines.on('close', () => log({ method: 'EOF' }));
lines.on('line', (line) => {
  const msg = JSON.parse(line);
  log(msg);
  const { id, method, params } = msg;
  if (method === 'initialize') {
    if (scenario === 'crash') {
      fs.writeSync(2, 'old' + 'x'.repeat(8000) + 'diagnostic');
      process.exitCode = 9;
      input.destroy();
      return;
    }
    logLine('noise\n{broken');
    if (scenario.startsWith('antigravity-meta') || scenario.startsWith('btw')) {
      return send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            ...(scenario === 'btw-no-fork' ? {} : { sessionCapabilities: { fork: {} } }),
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
        },
      });
    }
    return send({ id, result: { protocolVersion: 1 } });
  }
  if (method === 'session/fork') {
    if (scenario === 'btw-fork-err') {
      return send({ id, error: { code: -32601, message: 'session not found' } });
    }
    sessionId = 'forked-btw-id';
    return send({ id, result: { sessionId } });
  }
  if (method === 'session/resume' || method === 'session/load') {
    if (scenario === 'replaced-session') {
      return send({ id, result: { sessionId: 'other-id' } });
    }
    if (scenario === 'new' || scenario === 'antigravity-meta' || (scenario === 'load' && method === 'session/resume')) {
      return send({ id, error: { code: -32601, message: 'unsupported' } });
    }
    sessionId = params.sessionId;
    return send({ id, result: {} });
  }
  if (method === 'session/new') {
    sessionId = 'new-id';
    send({
      id,
      result: {
        sessionId,
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [
            { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
            { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
            { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
            { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
          ],
        },
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-4-neon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
            ],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra' },
            ],
          },
        ],
      },
    });
    if (scenario === 'with-commands') {
      update('available_commands_update', {
        availableCommands: [
          { name: 'frontend-design', description: 'Design UI' },
          { name: 'usage', description: 'Show usage and quota' },
          { name: '/plan', description: 'Plan before acting', input: { hint: '<task>' } },
          { name: 'USAGE', description: 'duplicate case-insensitive' },
        ],
      });
    }
    return;
  }
  if (method === 'session/set_mode') return send({ id, result: null });
  if (method === 'session/set_config_option') {
    const isClaude = params.configId === 'model' && params.value === 'claude-opus-5-5';
    return send({
      id,
      result: {
        configOptions: [
          { id: 'model', category: 'model', currentValue: params.configId === 'model' ? params.value : 'gemini-4-neon' },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: params.configId === 'thought_level' ? params.value : 'high',
            options: isClaude
              ? [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }]
              : [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }],
          },
        ],
      },
    });
  }
  if (method === 'session/close') return send({ id, result: {} });
  if (method === 'session/prompt') {
    promptCount++;
    if (scenario === 'final-usage' || scenario === 'steer-final-usage') {
      if (scenario === 'steer-final-usage') {
        if (promptCount === 1) {
          promptId = id;
          return update('agent_message_chunk', { content: { type: 'text', text: 'first' } });
        }
        send({ id: promptId, result: { stopReason: 'end_turn' } });
      }
      return send({
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
      });
    }
    if (scenario === 'steer-usage') {
      if (promptCount === 1) {
        promptId = id;
        update('usage_update', { used: 0, size: 100000 });
        update('usage_update', {
          used: 1200,
          size: 100000,
          _meta: {
            antigravity: {
              turnUsage: {
                inputTokens: 200,
                cachedReadTokens: 800,
                cachedWriteTokens: 50,
                outputTokens: 150,
                thoughtTokens: 40,
                totalTokens: 1200,
              },
            },
          },
        });
        update('agent_message_chunk', { content: { type: 'text', text: 'first-' } });
      } else {
        send({
          id: promptId,
          result: {
            stopReason: 'cancelled',
            usage: {
              inputTokens: 200,
              cachedReadTokens: 800,
              cachedWriteTokens: 50,
              outputTokens: 150,
              thoughtTokens: 40,
              totalTokens: 1200,
            },
          },
        });
        update('usage_update', {
          used: 1800,
          size: 100000,
          _meta: {
            antigravity: {
              turnUsage: {
                inputTokens: 100,
                cachedReadTokens: 400,
                cachedWriteTokens: 0,
                outputTokens: 100,
                thoughtTokens: 20,
                totalTokens: 600,
              },
            },
          },
        });
        update('agent_message_chunk', { content: { type: 'text', text: 'second' } });
        send({
          id,
          result: {
            stopReason: 'end_turn',
            usage: {
              inputTokens: 100,
              cachedReadTokens: 400,
              cachedWriteTokens: 0,
              outputTokens: 100,
              thoughtTokens: 20,
              totalTokens: 600,
            },
          },
        });
      }
      return;
    }
    if (scenario === 'steer-p1-cancelled') {
      if (promptCount === 1) {
        promptId = id;
        update('agent_message_chunk', { content: { type: 'text', text: 'part1-' } });
      } else {
        send({ id: promptId, result: { stopReason: 'cancelled' } });
        update('agent_message_chunk', { content: { type: 'text', text: 'steered2' } });
        send({ id, result: { stopReason: 'end_turn' } });
      }
      return;
    }
    if (scenario === 'steer-ack-fast') {
      if (promptCount === 1) {
        promptId = id;
        update('agent_message_chunk', { content: { type: 'text', text: 'alpha-' } });
      } else {
        send({ id, result: { stopReason: 'end_turn' } });
        update('agent_message_chunk', { content: { type: 'text', text: 'beta' } });
        send({ id: promptId, result: { stopReason: 'end_turn' } });
      }
      return;
    }
    if (scenario === 'steer-reject-32603') {
      if (promptCount === 1) {
        promptId = id;
        update('agent_message_chunk', { content: { type: 'text', text: 'initial-' } });
      } else {
        send({ id, error: { code: -32603, message: 'Cannot steer right now' } });
        setTimeout(() => {
          update('agent_message_chunk', { content: { type: 'text', text: 'finished' } });
          send({ id: promptId, result: { stopReason: 'end_turn' } });
        }, 40);
      }
      return;
    }
    promptId = id;
    if (scenario === 'terminal-tool-call') {
      update('tool_call', {
        toolCallId: 'call_fast_read',
        name: 'read_file',
        status: 'completed',
        title: 'File apps/server/src/adapters/personal.ts',
        rawInput: { Path: '/tmp/personal.ts' },
        rawOutput: 'Showing lines 1-10',
      });
      // Duplicate follow-up terminal update must be ignored idempotently
      update('tool_call_update', {
        toolCallId: 'call_fast_read',
        name: 'read_file',
        status: 'completed',
        rawOutput: 'Showing lines 1-10',
      });
      update('tool_call', {
        toolCallId: 'call_bad_cmd',
        name: ' run_command',
        status: 'failed',
        title: 'Run  run_command',
        rawInput: { CommandLine: 'ls' },
        rawOutput: 'unknown tool: " run_command"',
      });
      update('agent_message_chunk', { content: { type: 'text', text: 'done' } });
      return send({ id, result: { stopReason: 'end_turn' } });
    }
    if (scenario === 'compact-empty') {
      update('usage_update', {
        used: 505887,
        size: 1048576,
        _meta: {
          antigravity: {
            turnUsage: {
              inputTokens: 500961,
              outputTokens: 4926,
              cachedReadTokens: 0,
              cachedWriteTokens: 0,
              thoughtTokens: 529,
              totalTokens: 505887,
            },
          },
        },
      });
      return send({
        id,
        result: {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 500961,
            outputTokens: 4926,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            thoughtTokens: 529,
            totalTokens: 505887,
          },
        },
      });
    }
    if (scenario === 'progress-rich') {
      update('tool_call', {
        toolCallId: 'call_steps',
        name: 'update_steps',
        status: 'in_progress',
        kind: 'other',
        args: { steps: [{ title: 'Inspect files', status: 'in_progress' }, { title: 'Run build', status: 'pending' }] },
      });
      update('tool_call_update', {
        toolCallId: 'call_steps',
        name: 'update_steps',
        status: 'completed',
        kind: 'other',
        args: { steps: [{ title: 'Inspect files', status: 'done' }, { title: 'Run build', status: 'in_progress' }] },
      });
      update('tool_call', {
        toolCallId: 'call_focus',
        name: 'update_focus',
        status: 'in_progress',
        kind: 'other',
        args: { focus: 'Running package build' },
      });
      update('tool_call_update', {
        toolCallId: 'call_focus',
        name: 'update_focus',
        status: 'completed',
        kind: 'other',
        args: { focus: 'Running package build' },
      });
      update('tool_call', {
        toolCallId: 'call_cmd',
        name: 'run_command',
        status: 'in_progress',
        kind: 'execute',
        title: 'npm run build',
        rawInput: { CommandLine: 'npm run build', WaitMsBeforeAsync: 5000 },
      });
      update('tool_call_update', {
        toolCallId: 'call_cmd',
        name: 'run_command',
        status: 'in_progress',
        kind: 'execute',
        title: 'npm run build',
        rawOutput: { output: 'step 1\n' },
      });
      update('tool_call_update', {
        toolCallId: 'call_cmd',
        name: 'run_command',
        status: 'completed',
        kind: 'execute',
        title: 'npm run build',
        rawOutput: { output: 'Command exited with code 0.\n\nCommand output:\nstep 1\nstep 2' },
      });
      update('tool_call', {
        toolCallId: 'call_edit',
        name: 'edit_file',
        status: 'in_progress',
        kind: 'edit',
        title: 'File a.ts',
        rawInput: { Path: '/tmp/a.ts', Target: 'old', Replacement: 'new' },
      });
      update('tool_call_update', {
        toolCallId: 'call_edit',
        name: 'edit_file',
        status: 'completed',
        kind: 'edit',
        title: 'File a.ts',
        rawOutput: {},
        content: [{ type: 'diff', path: '/tmp/a.ts', oldText: 'old', newText: 'new' }],
      });
      update('agent_message_chunk', { content: { type: 'text', text: 'finished' } });
      return send({ id: promptId, result: { stopReason: 'end_turn' } });
    }
    if (scenario === 'btw-truncated-on-deny') {
      promptId = id;
      if (promptCount === 1) {
        update('agent_message_chunk', {
          messageId: 'm1',
          content: { type: 'text', text: '让我只读检查一下实时进度喵~' },
        });
        update('tool_call', {
          toolCallId: 'T_cmd',
          name: 'run_command',
          status: 'in_progress',
          rawInput: { CommandLine: 'ls -la' },
        });
        send({
          id: 'btw-perm-truncate',
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: { toolCallId: 'T_cmd', name: 'run_command', kind: 'execute' },
            options: [
              { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
              { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
            ],
          },
        });
        return;
      }
      update('tool_call', {
        toolCallId: 'T_read',
        name: 'read_file',
        status: 'in_progress',
        rawInput: { Path: '/tmp/atoms_reduced.json' },
      });
      update('tool_call_update', {
        toolCallId: 'T_read',
        name: 'read_file',
        status: 'completed',
        rawOutput: '85 atoms',
      });
      update('agent_message_chunk', {
        messageId: 'm2',
        content: { type: 'text', text: '当前已完成 80%（共 85 条原子）喵！' },
      });
      return send({ id: promptId, result: { stopReason: 'end_turn' } });
    }
    if (scenario === 'btw-fork' || scenario === 'btw-fork-err' || scenario === 'btw-no-fork') {
      promptId = id;
      update('agent_message_chunk', { content: { type: 'text', text: 'side ' } });
      send({
        id: 'btw-perm',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'T1', name: 'edit', kind: 'edit' },
          options: [
            { optionId: 'yes', kind: 'allow_once', name: 'Yes' },
            { optionId: 'no', kind: 'reject_once', name: 'No' },
          ],
        },
      });
      return;
    }
    if (scenario === 'thought') {
      update('agent_thought_chunk', { content: { type: 'text', text: 'thinking...' } });
      update('agent_message_chunk', { content: { type: 'text', text: 'done' } });
      return send({ id: promptId, result: { stopReason: 'end_turn' } });
    }
    if (scenario === 'ask_question') {
      const args = {
        questions: [
          {
            is_multi_select: false,
            question: '喜欢哪种饮品？',
            options: ['(Recommended) 奶茶', '咖啡'],
          },
          {
            is_multi_select: true,
            question: '周末想做什么？',
            options: ['写代码', '打游戏'],
          },
        ],
      };
      update('tool_call', {
        toolCallId: 'call_q1',
        name: 'ask_question',
        status: 'in_progress',
        kind: 'other',
        args,
        rawInput: args,
      });
      update('tool_call_update', {
        toolCallId: 'call_q1',
        name: 'ask_question',
        status: 'pending',
        kind: 'other',
        args,
        rawInput: args,
      });
      update('agent_message_chunk', {
        content: {
          type: 'text',
          text: '\n喜欢哪种饮品？\n- [1] (Recommended) 奶茶\n- [2] 咖啡\n\n周末想做什么？\n- [1] 写代码\n- [2] 打游戏\n',
        },
      });
      return send({ id: promptId, result: { stopReason: 'end_turn' } });
    }
    if (scenario === 'message-id-split') {
      update('agent_message_chunk', { messageId: 'step-1', content: { type: 'text', text: '正在检查' } });
      update('agent_message_chunk', { messageId: 'step-1', content: { type: 'text', text: '中...' } });
      update('agent_message_chunk', { messageId: 'step-2', content: { type: 'text', text: '最终结果' } });
      update('agent_message_chunk', { messageId: 'step-2', content: { type: 'text', text: '完成！' } });
      return send({ id: promptId, result: { stopReason: 'end_turn' } });
    }
    if (scenario === 'exit-plan-mode') {
      update('tool_call', {
        toolCallId: 'call_read',
        name: 'read_file',
        status: 'in_progress',
        kind: 'read',
        rawInput: { Path: '/tmp/a.ts' },
      });
      update('tool_call_update', {
        toolCallId: 'call_read',
        name: 'read_file',
        status: 'completed',
        kind: 'read',
        rawOutput: { output: 'ok' },
      });
      update('tool_call', {
        toolCallId: 'call_plan_1',
        name: 'exit_plan_mode',
        status: 'in_progress',
        kind: 'other',
        title: 'Run exit_plan_mode',
        args: { plan: '# Plan: Alpha\n\nStep 1' },
        rawInput: { plan: '# Plan: Alpha\n\nStep 1' },
      });
      update('tool_call_update', {
        toolCallId: 'call_plan_1',
        name: 'exit_plan_mode',
        status: 'completed',
        kind: 'other',
        title: 'Run exit_plan_mode',
        args: { plan: '# Plan: Alpha\n\nStep 1' },
        rawInput: { plan: '# Plan: Alpha\n\nStep 1' },
      });
      update('tool_call', {
        toolCallId: 'call_plan_2',
        name: 'exit_plan_mode',
        status: 'completed',
        kind: 'other',
        title: 'Run exit_plan_mode',
        args: { plan: '# Plan: Beta' },
      });
      update('tool_call', {
        toolCallId: 'call_plan_3',
        name: 'exit_plan_mode',
        status: 'in_progress',
        kind: 'other',
        title: 'Run exit_plan_mode',
        rawInput: {},
      });
      update('tool_call_update', {
        toolCallId: 'call_plan_3',
        status: 'completed',
        kind: 'other',
        title: 'Run exit_plan_mode',
        rawInput: { plan: '# Plan: Gamma' },
      });
      update('tool_call', {
        toolCallId: 'call_edit',
        name: 'edit_file',
        status: 'in_progress',
        kind: 'edit',
        rawInput: { Path: '/tmp/a.ts' },
      });
      update('tool_call_update', {
        toolCallId: 'call_edit',
        name: 'edit_file',
        status: 'completed',
        kind: 'edit',
        rawOutput: {},
        content: [{ type: 'diff', path: '/tmp/a.ts', oldText: 'a', newText: 'b' }],
      });
      update('agent_message_chunk', { content: { type: 'text', text: 'Done!' } });
      return send({ id: promptId, result: { stopReason: 'end_turn' } });
    }
    update('agent_message_chunk', { content: { type: 'text', text: '喵' } });
    update('tool_call', { toolCallId: 'T', name: 'edit', rawInput: { path: 'a' } });
    update('tool_call_update', { toolCallId: 'T', status: 'in_progress' });
    update('tool_call_update', { toolCallId: 'T', status: 'completed' });
    update('current_mode_update', { currentModeId: 'plan' });
    send({ id: 'perm', method: 'session/request_permission', params: {
      sessionId, toolCall: {
        toolCallId: 'T', name: 'edit', kind: 'edit', title: 'Edit file',
        args: { Path: 'file' }, rawInput: { text: 'hello' }, locations: [{ path: 'a' }],
      },
      options: [
        { optionId: 'forever', kind: 'allow_always', name: 'Always' },
        { optionId: 'yes', kind: 'allow_once', name: 'Yes' },
        { optionId: 'no', kind: 'reject_once', name: 'No' },
      ],
    } });
    send({ id: 0, method: 'unsupported', params: {} });
  }
  if (id === 0 && msg.error) {
    unknownReceived = true;
    update('agent_message_chunk', { content: { text: '!' } });
  }
  if (id === 'btw-perm-truncate') {
    // Real agy --acp halts the turn with zero post-deny text chunks when a permission prompt is rejected.
    return send({ id: promptId, result: { stopReason: 'cancelled' } });
  }
  if (id === 'btw-perm') {
    update('agent_message_chunk', { content: { type: 'text', text: msg.result?.outcome?.optionId || 'none' } });
    return send({ id: promptId, result: { stopReason: 'end_turn' } });
  }
  if (id === 'perm') permissionReceived = true;
  if (unknownReceived && permissionReceived && scenario !== 'cancel') {
    send({ id: promptId, result: { stopReason: 'end_turn' } });
  }
});
`;

function createTempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup(t: TestContext, scenario: string, options: AcpOptions = {}) {
  const data = fixture(t, 'agy');
  const logDir = createTempDir(t, 'l2y-acp-wire-');
  const wirePath = path.join(logDir, 'wire.jsonl');
  const adapter = new AgyAcpAdapter({
    ...options,
    spawn(command, args, opts) {
      assert.equal(command, 'agy');
      assert.deepEqual(args, options.sandbox ? ['acp', '--stdio', '--sandbox'] : ['acp', '--stdio']);
      assert.equal(opts.cwd, data.workspacePath);
      return spawn(process.execPath, ['-e', peer, scenario, wirePath], opts);
    },
  });
  const wire = () => fs.readFileSync(wirePath, 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  return { ...data, adapter, wire };
}

for (const approved of [true, false]) {
  test(`ACP new, updates, unknown request and approval=${approved}`, { timeout: 5000 }, async (t) => {
    const { ctx, events, adapter, wire, workspacePath, artifact } = setup(t, 'new', { sandbox: true });
    const approve = t.mock.fn<typeof ctx.requestApproval>(async () => approved);
    ctx.requestApproval = approve;
    await adapter.run(ctx);
    const messages = wire();
    assert.deepEqual(messages.slice(0, 4).map((m) => m.method),
      ['initialize', 'session/new', 'session/set_mode', 'session/prompt']);
    assert.deepEqual(messages[0].params, { protocolVersion: 1, clientInfo: { name: 'l2y', version: '0.1.0' } });
    assert.deepEqual(messages[1].params, { cwd: workspacePath, mcpServers: [] });
    assert.deepEqual(messages[2].params, { sessionId: 'new-id', modeId: 'accept-edits' });
    assert.deepEqual(messages[3].params, { sessionId: 'new-id', prompt: [{ type: 'text', text: 'check this' }] });
    assert.deepEqual(messages.find((m) => m.id === 0), {
      jsonrpc: '2.0', id: 0, error: { code: -32601, message: 'Method not found' },
    });
    assert.deepEqual(messages.find((m) => m.id === 'perm').result.outcome,
      { outcome: 'selected', optionId: approved ? 'yes' : 'no' });
    assert.equal(messages.at(-1).method, 'EOF');
    assert.equal(approve.mock.callCount(), 1);
    const [request] = approve.mock.calls[0].arguments;
    assert.equal(request.description, 'file');
    assert.equal(request.payload.mode, 'plan');
    assert.deepEqual(request.payload.toolCall, {
      toolCallId: 'T', name: 'edit', kind: 'edit', title: 'Edit file',
      args: { Path: 'file' }, rawInput: { text: 'hello' }, locations: [{ path: 'a' }],
    });
    assert.deepEqual(events, [
      { type: 'session_bound', externalSessionId: 'new-id' },
      { type: 'text_delta', delta: '喵' },
      { type: 'tool_start', toolCallId: 'T', toolName: 'edit', input: { path: 'a' } },
      { type: 'tool_end', toolCallId: 'T', toolName: 'edit', isError: false, outputSummary: 'completed' },
      { type: 'text_delta', delta: '!' },
      { type: 'artifact_created', artifact },
      { type: 'completed', finalText: '喵!' },
    ]);
  });
}

for (const scenario of ['resume', 'load', 'new']) {
  test(`ACP restores mode after ${scenario} for existing sessions`, { timeout: 5000 }, async (t) => {
    const { ctx, adapter, wire } = setup(t, scenario, { mode: 'plan' });
    ctx.task.externalSessionId = 'old-id';
    await adapter.run(ctx);
    const messages = wire();
    const attempts = ['resume', 'load', 'new'];
    assert.deepEqual(messages.filter((m) => m.method?.startsWith('session/')).map((m) => m.method), [
      ...attempts.slice(0, attempts.indexOf(scenario) + 1).map((m) => 'session/' + m),
      'session/set_mode', 'session/prompt',
    ]);
    assert.deepEqual(messages.find((m) => m.method === 'session/set_mode').params,
      { sessionId: scenario === 'new' ? 'new-id' : 'old-id', modeId: 'plan' });
  });
}

test('ACP abort cancels pending permission without blocking unrelated RPCs', { timeout: 5000 }, async (t) => {
  const { adapter, ctx, controller, wire, events } = setup(t, 'cancel');
  ctx.requestApproval = () => new Promise(() => {});
  ctx.emit = (event) => {
    events.push(event);
    if (event.type === 'text_delta' && event.delta === '!') controller.abort();
  };
  await adapter.run(ctx);
  await adapter.cancel(ctx.task.id);
  const messages = wire();
  assert.deepEqual(messages.slice(-3), [
    { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'new-id' } },
    { jsonrpc: '2.0', id: 'perm', result: { outcome: { outcome: 'cancelled' } } },
    { method: 'EOF' },
  ]);
  assert.ok(!events.some((e) => e.type === 'completed'));
});

for (const cancel of [false, true]) {
  test(`ACP settles a prompt when final usage throws (cancel=${cancel})`, { timeout: 5000 }, async (t) => {
    const { adapter, ctx, controller, events, wire } = setup(t, 'final-usage');
    const failure = new Error('final usage failed');
    ctx.emit = (event) => {
      events.push(event);
      if (event.type === 'usage_updated') {
        if (cancel) controller.abort();
        throw failure;
      }
    };
    if (cancel) {
      await adapter.run(ctx);
      assert.ok(wire().some((m) => m.method === 'session/cancel'));
    } else {
      await assert.rejects(adapter.run(ctx), (error) => error === failure);
    }
    assert.equal(wire().at(-1).method, 'EOF');
    assert.ok(!events.some((event) => event.type === 'completed'));
    assert.equal((await adapter.steer(ctx.task.id, { prompt: 'late', inputArtifacts: [] })).steered, false);
  });
}

test('ACP rejects the turn if final steer usage fails after the initial prompt ends', { timeout: 5000 }, async (t) => {
  const { adapter, ctx, events } = setup(t, 'steer-final-usage');
  let steer: ReturnType<AgyAcpAdapter['steer']> | undefined;
  ctx.emit = (event) => {
    events.push(event);
    if (event.type === 'text_delta') {
      steer = adapter.steer(ctx.task.id, { prompt: 'continue', inputArtifacts: [] });
    }
    if (event.type === 'usage_updated') throw new Error('steer usage failed');
  };
  await assert.rejects(adapter.run(ctx), /steer usage failed/);
  assert.ok(steer);
  await steer;
  assert.ok(!events.some((event) => event.type === 'completed'));
});

test('ACP exit rejects pending initialization with bounded stderr', { timeout: 5000 }, async (t) => {
  const { adapter, ctx } = setup(t, 'crash');
  await assert.rejects(adapter.run(ctx), (err: Error) => {
    assert.match(err.message, /diagnostic/);
    assert.ok(err.message.length < 4200);
    return true;
  });
});

test('probeAcpModels reads models and per-model thoughtLevels and closes probe session', { timeout: 5000 }, async (t) => {
  const { workspacePath } = fixture(t, 'agy');
  const logDir = createTempDir(t, 'l2y-acp-probe-wire-');
  const wirePath = path.join(logDir, 'wire.jsonl');
  const probed = await probeAcpModels(workspacePath, {
    spawn: (_cmd, _args, opts) => {
      assert.equal(opts.cwd, workspacePath);
      return spawn(process.execPath, ['-e', peer, 'new', wirePath], opts);
    },
  });
  assert.equal(probed.defaultModel, 'gemini-4-neon');
  assert.equal(probed.defaultThoughtLevel, 'high');
  assert.deepEqual(probed.models, [
    {
      value: 'gemini-4-neon',
      name: 'Gemini 4 Neon',
      thoughtLevels: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ],
    },
    {
      value: 'claude-opus-5-5',
      name: 'Claude Opus 5.5',
      thoughtLevels: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ]);
  const messages = fs.readFileSync(wirePath, 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(messages.some((m) => m.method === 'session/close'), true);
});

test('AgyAcpAdapter applies configured model/thoughtLevel, skips unsupported levels, and streams agent_thought_chunk', { timeout: 5000 }, async (t) => {
  const { ctx, events, workspacePath } = fixture(t, 'agy');
  const dataDir = createTempDir(t, 'l2y-acp-data-');
  const logDir = createTempDir(t, 'l2y-acp-wire-');
  const wirePath = path.join(logDir, 'wire.jsonl');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  const db = initDatabase({
    dataDir,
    artifactsDir,
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test',
    defaultProvider: 'openai',
  });
  t.after(() => db.close());
  const repos = createRepositories(db);
  const adapter = new AgyAcpAdapter({
    settings: repos.settings,
    spawn: (_cmd, _args, opts) => {
      assert.equal(opts.cwd, workspacePath);
      return spawn(process.execPath, ['-e', peer, 'thought', wirePath], opts);
    },
  });

  const routes = createAgentRoutes(new AdapterRegistry(), adapter);
  const getRes = await routes.request(`/agy/models?cwd=${encodeURIComponent(workspacePath)}`);
  assert.equal(getRes.status, 200);
  const caps = (await getRes.json()) as { available: boolean; models: Array<{ value: string }> };
  assert.equal(caps.available, true);
  assert.deepEqual(caps.models.map((m) => m.value), ['gemini-4-neon', 'claude-opus-5-5']);

  // Select claude-opus-5-5 and xhigh; xhigh is unsupported by claude-opus-5-5 so it must be skipped cleanly.
  const patchRes = await routes.request(`/agy/config?cwd=${encodeURIComponent(workspacePath)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-5-5', thoughtLevel: 'xhigh' }),
  });
  assert.equal(patchRes.status, 200);

  await adapter.run(ctx);
  const wire = fs.readFileSync(wirePath, 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  const setConfigs = wire.filter((m) => m.method === 'session/set_config_option');
  assert.equal(setConfigs.length, 1);
  assert.deepEqual(setConfigs[0].params, { sessionId: 'new-id', configId: 'model', value: 'claude-opus-5-5' });
  assert.equal(events.some((e) => e.type === 'reasoning_delta' && e.delta === 'thinking...'), true);
});

test('AgyAcpAdapter persists all inbound ACP JSON frames and emits deduplicated questions_asked', { timeout: 5000 }, async (t) => {
  const { ctx, events, workspacePath } = fixture(t, 'agy');
  const dataDir = createTempDir(t, 'l2y-acp-data-');
  const logDir = createTempDir(t, 'l2y-acp-wire-');
  const wirePath = path.join(logDir, 'wire.jsonl');
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  const db = initDatabase({
    dataDir,
    artifactsDir,
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test',
    defaultProvider: 'openai',
  });
  t.after(() => db.close());
  const repos = createRepositories(db);
  const room = repos.rooms.create({ title: 'ask', workspacePath, participants: ['agy'] }, 'default-personal');
  ctx.task.roomId = room.id;

  const adapter = new AgyAcpAdapter({
    settings: repos.settings,
    acpMessages: repos.acpMessages,
    spawn: (_cmd, _args, opts) => {
      assert.equal(opts.cwd, workspacePath);
      return spawn(process.execPath, ['-e', peer, 'ask_question', wirePath], opts);
    },
  });

  await adapter.run(ctx);

  const questionEvents = events.filter((e) => e.type === 'questions_asked');
  assert.equal(questionEvents.length, 1);
  assert.equal(questionEvents[0].prompt.toolCallId, 'call_q1');
  assert.deepEqual(questionEvents[0].prompt.questions, [
    { question: '喜欢哪种饮品？', options: ['(Recommended) 奶茶', '咖啡'], isMultiSelect: false },
    { question: '周末想做什么？', options: ['写代码', '打游戏'], isMultiSelect: true },
  ]);
  assert.equal(events.some((e) => e.type === 'tool_start'), false);

  const rawRecords = repos.acpMessages.listByTask(ctx.task.id);
  assert.equal(rawRecords.length, 7);
  assert.deepEqual(
    rawRecords.map((r) => r.sessionUpdate ?? 'rpc-result'),
    ['rpc-result', 'rpc-result', 'rpc-result', 'tool_call', 'tool_call_update', 'agent_message_chunk', 'rpc-result'],
  );
  const toolCallRecord = rawRecords.find((r) => r.sessionUpdate === 'tool_call')!;
  assert.equal(toolCallRecord.method, 'session/update');
  assert.equal(toolCallRecord.externalSessionId, 'new-id');
  assert.equal((toolCallRecord.payload as { params: { update: { toolCallId: string } } }).params.update.toolCallId, 'call_q1');
});

test('ACP injects systemPrompt.append on new/resume when advertised, respects override/false, and skips probe', { timeout: 5000 }, async (t) => {
  const defaultRun = setup(t, 'antigravity-meta');
  await defaultRun.adapter.run(defaultRun.ctx);
  const newCall = defaultRun.wire().find((m) => m.method === 'session/new');
  assert.deepEqual(newCall.params, {
    cwd: defaultRun.workspacePath,
    mcpServers: [],
    _meta: { antigravity: { systemPrompt: { append: DEFAULT_ACP_PROGRESS_PROMPT } } },
  });

  const resumeCustom = setup(t, 'antigravity-meta-resume', { systemPromptAppend: 'Custom progress rule' });
  resumeCustom.ctx.task.externalSessionId = 'old-id';
  await resumeCustom.adapter.run(resumeCustom.ctx);
  const resumeCall = resumeCustom.wire().find((m) => m.method === 'session/resume');
  assert.deepEqual(resumeCall.params, {
    cwd: resumeCustom.workspacePath,
    mcpServers: [],
    sessionId: 'old-id',
    _meta: { antigravity: { systemPrompt: { append: 'Custom progress rule' } } },
  });

  const disabled = setup(t, 'antigravity-meta', { systemPromptAppend: false });
  await disabled.adapter.run(disabled.ctx);
  const disabledNew = disabled.wire().find((m) => m.method === 'session/new');
  assert.deepEqual(disabledNew.params, { cwd: disabled.workspacePath, mcpServers: [] });

  const logDir = createTempDir(t, 'l2y-acp-probe-meta-');
  const probeWirePath = path.join(logDir, 'wire.jsonl');
  await probeAcpModels(defaultRun.workspacePath, {
    spawn: (_cmd, _args, opts) => spawn(process.execPath, ['-e', peer, 'antigravity-meta', probeWirePath], opts),
  });
  const probeWire = fs.readFileSync(probeWirePath, 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(probeWire.find((m) => m.method === 'session/new').params, {
    cwd: defaultRun.workspacePath,
    mcpServers: [],
  });
});

test('ACP extracts object rawOutput, diff content, live tool_output, update_steps, and update_focus', { timeout: 5000 }, async (t) => {
  const { ctx, events, adapter } = setup(t, 'progress-rich');
  await adapter.run(ctx);

  const startedNames = events
    .filter((e) => e.type === 'tool_start')
    .map((e) => e.toolName);
  assert.deepEqual(startedNames, ['run_command', 'edit_file']);

  const stepsEvents = events.filter((e) => e.type === 'steps_updated');
  assert.equal(stepsEvents.length, 2);
  assert.deepEqual(stepsEvents[1].steps, [
    { title: 'Inspect files', status: 'done' },
    { title: 'Run build', status: 'in_progress' },
  ]);

  const statusEvents = events.filter((e) => e.type === 'status');
  assert.ok(statusEvents.some((e) => e.status === 'running' && e.detail === 'Running package build'));

  const outputEvents = events.filter((e) => e.type === 'tool_output');
  assert.deepEqual(outputEvents, [
    { type: 'tool_output', toolCallId: 'call_cmd', toolName: 'run_command', output: 'step 1\n', mode: 'replace' },
  ]);

  const cmdEnd = events.find((e) => e.type === 'tool_end' && e.toolCallId === 'call_cmd');
  assert.ok(cmdEnd && cmdEnd.type === 'tool_end');
  assert.match(cmdEnd.outputSummary, /step 1\nstep 2/);
  assert.notEqual(cmdEnd.outputSummary, 'npm run build');

  const editEnd = events.find((e) => e.type === 'tool_end' && e.toolCallId === 'call_edit');
  assert.ok(editEnd && editEnd.type === 'tool_end');
  assert.equal(editEnd.outputSummary, '--- /tmp/a.ts\n- old\n+ new');
});

test('AgyAcpAdapter.steer sends concurrent session/prompt without cancel for both early-cancel and fast-ACK peers', { timeout: 5000 }, async (t) => {
  // Pattern A: P1 resolves with cancelled when P2 arrives, P2 continues streaming until end_turn
  {
    const { ctx, events, adapter, wire } = setup(t, 'steer-p1-cancelled');
    let steeredPromise: ReturnType<AgyAcpAdapter['steer']> | undefined;
    ctx.emit = (event) => {
      events.push(event);
      if (event.type === 'text_delta' && event.delta === 'part1-' && !steeredPromise) {
        steeredPromise = adapter.steer(ctx.task.id, { prompt: 'follow up', inputArtifacts: [] });
      }
    };
    await adapter.run(ctx);
    assert.ok(steeredPromise);
    const steerRes = await steeredPromise;
    assert.deepEqual(steerRes, { steered: true });
    const messages = wire();
    assert.equal(messages.filter((m) => m.method === 'session/prompt').length, 2);
    assert.equal(messages.some((m) => m.method === 'session/cancel'), false);
    assert.deepEqual(events.at(-1), { type: 'completed', finalText: 'part1-steered2' });
  }

  // Pattern B: P2 resolves immediately as ACK while P1 keeps streaming until end_turn
  {
    const { ctx, events, adapter, wire } = setup(t, 'steer-ack-fast');
    let steeredPromise: ReturnType<AgyAcpAdapter['steer']> | undefined;
    ctx.emit = (event) => {
      events.push(event);
      if (event.type === 'text_delta' && event.delta === 'alpha-' && !steeredPromise) {
        steeredPromise = adapter.steer(ctx.task.id, { prompt: 'steer fast', inputArtifacts: [] });
      }
    };
    await adapter.run(ctx);
    assert.ok(steeredPromise);
    const steerRes = await steeredPromise;
    assert.deepEqual(steerRes, { steered: true });
    const messages = wire();
    assert.equal(messages.filter((m) => m.method === 'session/prompt').length, 2);
    assert.equal(messages.some((m) => m.method === 'session/cancel'), false);
    assert.deepEqual(events.at(-1), { type: 'completed', finalText: 'alpha-beta' });
  }
});

test('AgyAcpAdapter.steer rejects cleanly on ACP RPC error or pending permission without killing active turn', { timeout: 5000 }, async (t) => {
  // ACP -32603 rejection during steer keeps P1 alive
  {
    const { ctx, events, adapter } = setup(t, 'steer-reject-32603');
    let steeredPromise: ReturnType<AgyAcpAdapter['steer']> | undefined;
    ctx.emit = (event) => {
      events.push(event);
      if (event.type === 'text_delta' && event.delta === 'initial-' && !steeredPromise) {
        steeredPromise = adapter.steer(ctx.task.id, { prompt: 'blocked steer', inputArtifacts: [] });
      }
    };
    await adapter.run(ctx);
    assert.ok(steeredPromise);
    const steerRes = await steeredPromise;
    assert.equal(steerRes.steered, false);
    assert.match(steerRes.reason ?? '', /Cannot steer right now/);
    assert.deepEqual(events.at(-1), { type: 'completed', finalText: 'initial-finished' });
  }

  // Pending permission rejects steer before sending second prompt
  {
    const { ctx, events, adapter, wire } = setup(t, 'new');
    let permRejectRes: Awaited<ReturnType<AgyAcpAdapter['steer']>> | undefined;
    ctx.requestApproval = async () => {
      permRejectRes = await adapter.steer(ctx.task.id, { prompt: 'during perm', inputArtifacts: [] });
      return true;
    };
    await adapter.run(ctx);
    assert.equal(permRejectRes?.steered, false);
    assert.match(permRejectRes?.reason ?? '', /审批/);
    assert.equal(wire().filter((m) => m.method === 'session/prompt').length, 1);
    assert.deepEqual(events.at(-1), { type: 'completed', finalText: '喵!' });
  }
});

test('ACP intercepts exit_plan_mode as plan_exited without emitting tool_start or tool_end', { timeout: 5000 }, async (t) => {
  const { ctx, events, adapter } = setup(t, 'exit-plan-mode');
  await adapter.run(ctx);

  const startedTools = events.filter((e) => e.type === 'tool_start').map((e) => e.toolName);
  const endedTools = events.filter((e) => e.type === 'tool_end').map((e) => e.toolName);
  assert.deepEqual(startedTools, ['read_file', 'edit_file']);
  assert.deepEqual(endedTools, ['read_file', 'edit_file']);

  const planEvents = events
    .filter((e) => e.type === 'plan_exited')
    .map((e) => ({ toolCallId: e.toolCallId, plan: e.plan }));
  assert.deepEqual(planEvents, [
    { toolCallId: 'call_plan_1', plan: '# Plan: Alpha\n\nStep 1' },
    { toolCallId: 'call_plan_2', plan: '# Plan: Beta' },
    { toolCallId: 'call_plan_3', plan: '' },
    { toolCallId: 'call_plan_3', plan: '# Plan: Gamma' },
  ]);
  assert.deepEqual(events.at(-1), { type: 'completed', finalText: 'Done!' });
});

test('ACP normalizes Agy turnUsage (uncached + cached), deduplicates result.usage, and accumulates steered prompts', { timeout: 5000 }, async (t) => {
  const { ctx, events, adapter } = setup(t, 'steer-usage');
  let steerPromise: ReturnType<AgyAcpAdapter['steer']> | undefined;
  ctx.emit = (event) => {
    events.push(event);
    if (event.type === 'text_delta' && event.delta === 'first-' && !steerPromise) {
      steerPromise = adapter.steer(ctx.task.id, { prompt: 'continue', inputArtifacts: [] });
    }
  };
  await adapter.run(ctx);
  assert.ok(steerPromise);
  assert.deepEqual(await steerPromise, { steered: true });

  const usageEvents = events.filter(
    (e): e is Extract<typeof e, { type: 'usage_updated' }> => e.type === 'usage_updated',
  );
  assert.equal(usageEvents.length, 2);
  assert.deepEqual(usageEvents[0].usage, {
    inputTokens: 1050,
    outputTokens: 150,
    totalTokens: 1200,
    cachedInputTokens: 800,
    cacheWriteTokens: 50,
    reasoningTokens: 40,
    contextUsed: 1200,
    contextSize: 100000,
  });
  assert.deepEqual(usageEvents[1].usage, {
    inputTokens: 1550,
    outputTokens: 250,
    totalTokens: 1800,
    cachedInputTokens: 1200,
    cacheWriteTokens: 50,
    reasoningTokens: 60,
    contextUsed: 1800,
    contextSize: 100000,
  });
  assert.deepEqual(events.at(-1), { type: 'completed', finalText: 'first-second' });
});

test('ACP emits newSegment on messageId transitions without tagging chunks inside the same messageId', { timeout: 5000 }, async (t) => {
  const { ctx, events, adapter } = setup(t, 'message-id-split');
  await adapter.run(ctx);
  const textEvents = events.filter((e) => e.type === 'text_delta');
  assert.deepEqual(textEvents, [
    { type: 'text_delta', delta: '正在检查' },
    { type: 'text_delta', delta: '中...' },
    { type: 'text_delta', delta: '最终结果', newSegment: true },
    { type: 'text_delta', delta: '完成！' },
  ]);
});

test('probeAcpModels collects available_commands_update and AgyAcpAdapter caches per cwd', { timeout: 5000 }, async (t) => {
  const wsA = createTempDir(t, 'l2y-acp-ws-a-');
  const wsB = createTempDir(t, 'l2y-acp-ws-b-');
  const logDir = createTempDir(t, 'l2y-acp-cmds-wire-');
  let spawnCount = 0;

  const adapter = new AgyAcpAdapter({
    spawn: (_cmd, _args, opts) => {
      spawnCount++;
      const wirePath = path.join(logDir, `wire-${spawnCount}.jsonl`);
      return spawn(process.execPath, ['-e', peer, 'with-commands', wirePath], opts);
    },
  });

  const directParsed = parseAcpAvailableCommands([
    { name: '/compact', description: 'Compact context' },
    { name: 'custom-skill', description: 'Run skill' },
  ]);
  assert.deepEqual(directParsed, [
    {
      name: 'compact',
      description: 'Compact context',
      category: 'builtin',
      trigger: '/',
      insertText: '/compact ',
      source: 'agy-acp',
    },
    {
      name: 'custom-skill',
      description: 'Run skill',
      category: 'skill',
      trigger: '/',
      insertText: '/custom-skill ',
      source: 'agy-acp',
    },
  ]);

  const capsA1 = await adapter.getCapabilities({ cwd: wsA });
  assert.equal(capsA1.available, true);
  assert.deepEqual(capsA1.commands, [
    {
      name: 'btw',
      description: 'Ask a side question without interrupting the current task',
      category: 'builtin',
      trigger: '/',
      insertText: '/btw ',
      inputHint: '<question>',
      source: 'l2y-btw',
    },
    {
      name: 'plan',
      description: 'Plan before acting',
      category: 'builtin',
      trigger: '/',
      insertText: '/plan ',
      inputHint: '<task>',
      source: 'agy-acp',
    },
    {
      name: 'usage',
      description: 'Show usage and quota',
      category: 'builtin',
      trigger: '/',
      insertText: '/usage',
      source: 'agy-acp',
    },
    {
      name: 'frontend-design',
      description: 'Design UI',
      category: 'skill',
      trigger: '/',
      insertText: '/frontend-design ',
      source: 'agy-acp',
    },
  ]);
  assert.equal(spawnCount, 1);

  // Cached hit for wsA does not respawn; wsB triggers a separate probe; refresh=true forces respawn.
  await adapter.getCapabilities({ cwd: wsA });
  assert.equal(spawnCount, 1);
  await adapter.getCapabilities({ cwd: wsB });
  assert.equal(spawnCount, 2);
  await adapter.getCapabilities({ cwd: wsA, refresh: true });
  assert.equal(spawnCount, 3);
  assert.equal(adapter.getCachedCapabilities(wsA)?.commands.length, 4);
});

test('AgyAcpAdapter preserves leading slash commands and sends bare /usage without wrapper', { timeout: 5000 }, async (t) => {
  // 1. Bare /usage and `@agy /usage` strip mention and omit room/collaboration wrappers
  for (const rawPrompt of ['/usage', '@agy /usage']) {
    const { ctx, adapter, wire } = setup(t, 'thought');
    ctx.task.prompt = rawPrompt;
    ctx.collaboration = { participants: ['personal', 'agy'], remainingHops: 2 };
    ctx.history = [
      {
        id: 'm1',
        roomId: ctx.task.roomId,
        senderType: 'user',
        senderName: '主人',
        content: 'earlier chat',
        artifactIds: [],
        createdAt: Date.now(),
      },
    ];
    await adapter.run(ctx);
    const promptRpc = wire().find((m) => m.method === 'session/prompt');
    assert.equal(promptRpc?.params.prompt[0].text, '/usage');
  }

  // 2. Argument-bearing `/plan fix login` and `@agy /plan fix login` keep slash command at index 0 before context
  for (const rawPrompt of ['/plan fix login', '@agy /plan fix login']) {
    const { ctx, adapter, wire } = setup(t, 'thought');
    ctx.task.prompt = rawPrompt;
    ctx.collaboration = { participants: ['personal', 'agy'], remainingHops: 2 };
    ctx.history = [
      {
        id: 'm1',
        roomId: ctx.task.roomId,
        senderType: 'user',
        senderName: '主人',
        content: 'earlier chat',
        artifactIds: [],
        createdAt: Date.now(),
      },
    ];
    await adapter.run(ctx);
    const promptText = wire().find((m) => m.method === 'session/prompt')?.params.prompt[0].text as string;
    assert.ok(promptText.startsWith('/plan fix login\n\n'));
    assert.match(promptText, /\[Room context:/);
    assert.match(promptText, /\[l2y Room Collaboration:/);
  }
});

test('AgyAcpAdapter.askSideQuestion uses session/fork, auto-denies tools, closes fork, and falls back to session/new', { timeout: 5000 }, async (t) => {
  // 1. Native session/fork path when externalSessionId exists and peer supports fork
  {
    const { ctx, adapter, wire } = setup(t, 'btw-fork');
    const deltas: string[] = [];
    const answer = await adapter.askSideQuestion({
      roomId: ctx.task.roomId,
      workspacePath: ctx.task.workspacePath,
      question: 'Where is foo defined?',
      externalSessionId: 'main-agy-sid',
      history: [],
      liveDraftText: 'currently editing bar.ts',
      signal: new AbortController().signal,
      onDelta: (d) => deltas.push(d),
    });
    assert.equal(answer, 'side no');
    assert.deepEqual(deltas, ['side ', 'no']);
    const messages = wire();
    const forkCall = messages.find((m) => m.method === 'session/fork');
    assert.equal(forkCall?.params.sessionId, 'main-agy-sid');
    assert.equal(messages.some((m) => m.method === 'session/new'), false);
    assert.equal(messages.some((m) => m.method === 'session/set_mode'), false);
    const closeCall = messages.find((m) => m.method === 'session/close');
    assert.equal(closeCall?.params.sessionId, 'forked-btw-id');
  }

  // 2. Fallback to session/new with history when session/fork rejects
  {
    const { ctx, adapter, wire } = setup(t, 'btw-fork-err');
    const deltas: string[] = [];
    const answer = await adapter.askSideQuestion({
      roomId: ctx.task.roomId,
      workspacePath: ctx.task.workspacePath,
      question: 'Explain the bug',
      externalSessionId: 'expired-sid',
      history: [
        {
          id: 'h1',
          roomId: ctx.task.roomId,
          senderType: 'user',
          senderName: '主人',
          content: 'Check auth flow',
          artifactIds: [],
          createdAt: Date.now(),
        },
      ],
      signal: new AbortController().signal,
      onDelta: (d) => deltas.push(d),
    });
    assert.equal(answer, 'side no');
    const messages = wire();
    assert.equal(messages.some((m) => m.method === 'session/fork'), true);
    assert.equal(messages.some((m) => m.method === 'session/new'), true);
    const promptText = messages.find((m) => m.method === 'session/prompt')?.params.prompt[0].text as string;
    assert.match(promptText, /Check auth flow/);
    assert.match(promptText, /Explain the bug/);
  }

  // 3. Auto-recovery when a denied permission (e.g. run_command) truncates the turn with zero post-deny chunks
  {
    const { ctx, adapter, wire } = setup(t, 'btw-truncated-on-deny');
    const deltas: string[] = [];
    const toolLabels: Array<string | undefined> = [];
    const answer = await adapter.askSideQuestion({
      roomId: ctx.task.roomId,
      workspacePath: ctx.task.workspacePath,
      question: '现在什么进度',
      externalSessionId: 'main-agy-sid',
      history: [],
      signal: new AbortController().signal,
      onDelta: (d) => deltas.push(d),
      onToolActivity: (label) => toolLabels.push(label),
    });
    assert.equal(
      answer,
      '让我只读检查一下实时进度喵~\n\n当前已完成 80%（共 85 条原子）喵！',
    );
    assert.equal(deltas.join(''), answer);
    assert.ok(toolLabels.includes('read_file: atoms_reduced.json'));
    assert.equal(toolLabels.at(-1), undefined);
    const promptCalls = wire().filter((m) => m.method === 'session/prompt');
    assert.equal(promptCalls.length, 2);
    assert.match(String(promptCalls[1].params.prompt[0].text), /run_command/);
  }
});

test('AGY /compact requires the bound session and never falls back to session/new', { timeout: 5000 }, async (t) => {
  for (const scenario of ['new', 'replaced-session']) {
    const { ctx, events, adapter, wire } = setup(t, scenario);
    ctx.task.prompt = '@agy /compact';
    ctx.task.externalSessionId = 'old-id';
    await assert.rejects(adapter.run(ctx), /old-id/);
    const methods = wire().map((m) => m.method);
    assert.ok(methods.includes('session/resume'));
    if (scenario === 'new') assert.ok(methods.includes('session/load'));
    assert.ok(!methods.includes('session/new'));
    assert.ok(!methods.includes('session/prompt'));
    assert.ok(!events.some((e) => e.type === 'session_bound' || e.type === 'completed' || e.type === 'text_delta'));
  }
});

test('AGY /compact can load the bound session when resume is unsupported', { timeout: 5000 }, async (t) => {
  const { ctx, events, adapter, wire } = setup(t, 'load');
  ctx.task.prompt = '/compact';
  ctx.task.externalSessionId = 'old-id';
  await adapter.run(ctx);
  assert.deepEqual(wire().slice(1, 4).map((m) => m.method), ['session/resume', 'session/load', 'session/set_mode']);
  assert.equal(wire().find((m) => m.method === 'session/prompt').params.sessionId, 'old-id');
  assert.equal(events.at(-1)?.type, 'completed');
});

test('AgyAcpAdapter handles /compact cleanly without empty response or pre-compaction contextUsed', { timeout: 5000 }, async (t) => {
  // 1. Without an externalSessionId, /compact responds locally and does not spawn ACP
  {
    const { ctx, events, adapter, wire } = setup(t, 'compact-empty');
    ctx.task.prompt = '/compact';
    ctx.task.externalSessionId = undefined;
    await adapter.run(ctx);
    assert.throws(() => wire(), /ENOENT/);
    assert.deepEqual(events, [
      { type: 'text_delta', delta: '当前会话还没有已绑定的 Antigravity 会话，暂无需压缩上下文。' },
      { type: 'completed', finalText: '当前会话还没有已绑定的 Antigravity 会话，暂无需压缩上下文。' },
    ]);
  }

  // 2. Bound session sends bare /compact, strips contextUsed from usage_updated, and synthesizes friendly completion text
  for (const rawPrompt of ['/compact', '@agy /compact']) {
    const { ctx, events, adapter, wire } = setup(t, 'compact-empty');
    ctx.task.prompt = rawPrompt;
    ctx.task.externalSessionId = 'sid-compact-1';
    ctx.collaboration = { participants: ['personal', 'agy'], remainingHops: 2 };
    await adapter.run(ctx);

    const promptText = wire().find((m) => m.method === 'session/prompt')?.params.prompt[0].text as string;
    assert.equal(promptText, '/compact');

    const usageEvents = events.filter(
      (e): e is Extract<typeof e, { type: 'usage_updated' }> => e.type === 'usage_updated',
    );
    assert.ok(usageEvents.length >= 1);
    const lastUsage = usageEvents.at(-1)!.usage;
    assert.equal('contextUsed' in lastUsage, false);
    assert.equal(lastUsage.inputTokens, 500961);
    assert.equal(lastUsage.outputTokens, 4926);
    assert.equal(lastUsage.reasoningTokens, 529);
    assert.equal(lastUsage.totalTokens, 505887);
    assert.equal(lastUsage.contextSize, 1048576);

    const completed = events.at(-1);
    assert.equal(completed?.type, 'completed');
    if (completed?.type === 'completed') {
      assert.match(completed.finalText, /500,961/);
      assert.match(completed.finalText, /4,397/);
      assert.match(completed.finalText, /sid-compact-1/);
    }
    const textDeltas = events
      .filter((e): e is Extract<typeof e, { type: 'text_delta' }> => e.type === 'text_delta')
      .map((e) => e.delta)
      .join('');
    assert.equal(textDeltas, completed?.type === 'completed' ? completed.finalText : '');
  }
});

test('ACP emits tool_end immediately for single-frame terminal tool_call events without leaking running tools', { timeout: 5000 }, async (t) => {
  const { ctx, events, adapter } = setup(t, 'terminal-tool-call');
  await adapter.run(ctx);

  const toolEvents = events.filter(
    (e) => e.type === 'tool_start' || e.type === 'tool_end' || e.type === 'tool_output',
  );
  assert.deepEqual(toolEvents, [
    {
      type: 'tool_start',
      toolCallId: 'call_fast_read',
      toolName: 'read_file',
      input: { Path: '/tmp/personal.ts' },
    },
    {
      type: 'tool_end',
      toolCallId: 'call_fast_read',
      toolName: 'read_file',
      isError: false,
      outputSummary: 'Showing lines 1-10',
    },
    {
      type: 'tool_start',
      toolCallId: 'call_bad_cmd',
      toolName: ' run_command',
      input: { CommandLine: 'ls' },
    },
    {
      type: 'tool_end',
      toolCallId: 'call_bad_cmd',
      toolName: ' run_command',
      isError: true,
      outputSummary: 'unknown tool: " run_command"',
    },
  ]);
});
