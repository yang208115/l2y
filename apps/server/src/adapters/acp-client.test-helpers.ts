import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { AcpOptions } from './acp-client.js';
import { AgyAcpAdapter, type AgyAcpAdapterOptions } from './agy-acp.js';
import { fixture } from './test-support.js';

// A separate Node peer exercises real pipe framing, bidirectional RPC and EOF.
export const peer = String.raw`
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
        _meta: {
          antigravity: {
            tier: {
              id: 'g1-ultra-tier',
              name: 'Google AI Ultra',
              upgradeUri: '',
            },
          },
        },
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
    if (scenario === 'compact-followup') {
      update('usage_update', {
        used: 485037,
        size: 1000000,
        _meta: {
          antigravity: {
            turnUsage: {
              inputTokens: 480000,
              outputTokens: 5037,
              cachedReadTokens: 0,
              cachedWriteTokens: 0,
              thoughtTokens: 0,
              totalTokens: 485037,
            },
          },
        },
      });
      update('usage_update', {
        used: 50671,
        size: 1000000,
        _meta: {
          antigravity: {
            turnUsage: {
              inputTokens: 520000,
              outputTokens: 6708,
              cachedReadTokens: 10000,
              cachedWriteTokens: 0,
              thoughtTokens: 0,
              totalTokens: 536708,
            },
          },
        },
      });
      update('agent_message_chunk', { content: { type: 'text', text: 'continued after compact' } });
      return send({
        id,
        result: {
          stopReason: 'end_turn',
          usage: {
            inputTokens: 520000,
            outputTokens: 6708,
            cachedReadTokens: 10000,
            cachedWriteTokens: 0,
            thoughtTokens: 0,
            totalTokens: 536708,
          },
        },
      });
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
    if (scenario === 'unseen-acp-updates') {
      update('session_info_update', { title: '你好你是谁' });
      update('session_info_update', { title: '完善 ACP 事件适配' });
      update('config_option_update', {
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-pro-orchestrator-neon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
              { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
            ],
          },
          {
            id: 'mode',
            category: 'mode',
            currentValue: 'plan',
            options: [
              { value: 'default', name: 'Default' },
              { value: 'accept-edits', name: 'Accept edits' },
              { value: 'plan', name: 'Plan' },
            ],
          },
        ],
      });
      update('tool_call', {
        toolCallId: 'call_enter_plan_1',
        name: 'enter_plan_mode',
        status: 'in_progress',
        kind: 'other',
        title: 'Run enter_plan_mode',
        rawInput: { reason: 'Need to design ACP event handlers first.' },
      });
      update('tool_call_update', {
        toolCallId: 'call_enter_plan_1',
        name: 'enter_plan_mode',
        status: 'completed',
        kind: 'other',
        title: 'Run enter_plan_mode',
        rawInput: { reason: 'Need to design ACP event handlers first.' },
      });
      update('tool_call', {
        toolCallId: 'call_mcp_link',
        name: 'call_mcp_tool',
        status: 'in_progress',
        kind: 'execute',
        rawInput: { ServerName: 'agent-bridge', ToolName: 'read_agy_context' },
      });
      update('tool_call_update', {
        toolCallId: 'call_mcp_link',
        name: 'call_mcp_tool',
        status: 'completed',
        kind: 'execute',
        content: [
          {
            type: 'content',
            content: {
              type: 'resource_link',
              uri: 'file:///tmp/mcp-out.txt',
              name: 'mcp_tool_output',
              title: 'Output stored at file:///tmp/mcp-out.txt',
            },
          },
        ],
      });
      send({
        id: 'perm-autoreview',
        method: 'session/request_permission',
        params: {
          sessionId,
          _meta: {
            antigravity: {
              autoReview: {
                decision: 'escalated',
                mode: 'accept-edits',
                trigger: {
                  type: 'default_grant',
                  detail: 'write_file(/)',
                },
              },
            },
          },
          toolCall: {
            toolCallId: 'call_outside_write',
            name: 'edit_file',
            kind: 'edit',
            title: 'Edit outside workspace',
            args: { Path: '/etc/hosts' },
          },
          options: [
            { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
            { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
          ],
        },
      });
      return;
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
  if (id === 'perm-autoreview') {
    update('agent_message_chunk', { content: { type: 'text', text: 'All handled!' } });
    return send({ id: promptId, result: { stopReason: 'end_turn' } });
  }
  if (id === 'perm') permissionReceived = true;
  if (unknownReceived && permissionReceived && scenario !== 'cancel') {
    send({ id: promptId, result: { stopReason: 'end_turn' } });
  }
});
`;

export function createTempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function setup(t: TestContext, scenario: string, options: AgyAcpAdapterOptions = {}) {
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
