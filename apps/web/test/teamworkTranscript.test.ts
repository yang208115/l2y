import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatToolArgsForDisplay,
  groupTranscriptSteps,
  parseSystemMessageStep,
  stripGenericTimestamps,
  summarizeToolCallGroup,
} from '../src/components/workbench/teamwork-transcript.ts';

test('parseSystemMessageStep strips wrapper, extracts sender/timestamp, and detects server restart notices', () => {
  const wrapped = [
    'The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
    '',
    '<SYSTEM_MESSAGE>',
    '[Message] timestamp=2026-12-21T09:27:09Z sender=c86cac7f-bebb-4d8d-a528-26862a28b27a priority=MESSAGE_PRIORITY_HIGH content=You are Worker 3.',
    'Do the task cleanly.',
    '</SYSTEM_MESSAGE>',
  ].join('\n');

  const parsed = parseSystemMessageStep(wrapped);
  assert.equal(parsed.senderId, 'c86cac7f-bebb-4d8d-a528-26862a28b27a');
  assert.equal(parsed.timestamp, '2026-12-21T09:27:09Z');
  assert.equal(parsed.isServerRestartNotice, false);
  assert.equal(parsed.body, 'You are Worker 3.\nDo the task cleanly.');

  const restart = parseSystemMessageStep(
    '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-21T09:30:00Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>',
  );
  assert.equal(restart.isServerRestartNotice, true);
  assert.equal(restart.senderId, 'system');

  const plain = parseSystemMessageStep('Just plain text');
  assert.equal(plain.body, 'Just plain text');
  assert.equal(plain.isServerRestartNotice, false);
});

test('stripGenericTimestamps removes timestamps and extracts crisp summaries', () => {
  const readOut = stripGenericTimestamps(
    'Created At: 2026-12-21T17:27:13+08:00\nCompleted At: 2026-12-21T17:27:14+08:00\nShowing lines 1-200 of 500\nhello world',
  );
  assert.equal(readOut.summary, '第 1-200 / 500 行');
  assert.equal(readOut.body, 'Showing lines 1-200 of 500\nhello world');

  const cmdOut = stripGenericTimestamps(
    'Created At: 2026-12-21T17:27:13+08:00\nCommand exited with code 0\n\nOK',
  );
  assert.equal(cmdOut.summary, '退出码 0');

  const emptyOut = stripGenericTimestamps('Created At: 2026-12-21T17:27:13+08:00\n');
  assert.equal(emptyOut.summary, '无输出');
  assert.equal(emptyOut.body, '');
});

test('groupTranscriptSteps pairs PLANNER_RESPONSE tool calls with following GENERIC steps', () => {
  const rootId = 'c86cac7f-bebb-4d8d-a528-26862a28b27a';
  const items = groupTranscriptSteps(
    [
      {
        stepIndex: 0,
        type: 'SYSTEM_MESSAGE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-21T09:27:09Z sender=${rootId} priority=HIGH content=Start migration\n</SYSTEM_MESSAGE>`,
      },
      {
        stepIndex: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-flash',
        inputTokens: 1200,
        outputTokens: 300,
        thinking: 'Checking files first',
        content: '正在读取两个文件。',
        toolCalls: [
          { name: 'read_file', argsPreview: '/repo/a.ts' },
          { name: 'run_command', argsPreview: 'pnpm typecheck' },
        ],
      },
      {
        stepIndex: 2,
        type: 'GENERIC',
        content: 'Created At: 2026-12-21T17:27:13+08:00\nShowing lines 1-10 of 10\nconst a = 1;',
      },
      {
        stepIndex: 3,
        type: 'GENERIC',
        exitCode: 0,
        content: 'Created At: 2026-12-21T17:27:14+08:00\nCommand exited with code 0',
      },
      {
        stepIndex: 4,
        type: 'GENERIC',
        content: 'Created At: 2026-12-21T17:27:15+08:00\nUnpaired output',
      },
      {
        stepIndex: 5,
        type: 'USER_INPUT',
        content: '继续',
      },
    ],
    [
      {
        conversationId: rootId,
        parentId: null,
        depth: 0,
        role: 'Root (@agy)',
        state: 'alive',
        messageCount: 0,
        unreadCount: 0,
      },
    ],
  );

  assert.equal(items.length, 4);
  assert.equal(items[0].kind, 'system_message');
  assert.equal(items[0].label, '初始任务指令');
  assert.equal(items[0].senderLabel, 'Root (@agy)');
  assert.equal(items[0].body, 'Start migration');

  assert.equal(items[1].kind, 'agent_turn');
  assert.equal(items[1].toolCalls.length, 2);
  assert.equal(items[1].toolCalls[0].outputSummary, '第 1-10 / 10 行');
  assert.equal(items[1].toolCalls[1].exitCode, 0);
  assert.equal(items[1].content, '正在读取两个文件。');

  assert.equal(items[2].kind, 'standalone_tool_output');
  assert.equal(items[2].output, 'Unpaired output');

  assert.equal(items[3].kind, 'user_input');
  assert.equal(items[3].body, '继续');

  assert.equal(
    summarizeToolCallGroup([
      { name: 'read_file' },
      { name: 'read_file' },
      { name: 'edit_file' },
      { name: 'run_command' },
      { name: 'send_message' },
    ]),
    'read_file ×2, edit_file, run_command +1',
  );
});

test('formatToolArgsForDisplay decodes legacy JSON strings and trims workspacePath prefixes', () => {
  const ws = '/home/yang/project/l2y';
  assert.equal(
    formatToolArgsForDisplay(
      'read_file',
      JSON.stringify({ Path: `\"${ws}/apps/web/src/App.tsx\"`, StartLine: '1', EndLine: '80' }),
      ws,
    ),
    'apps/web/src/App.tsx:L1-80',
  );
  assert.equal(
    formatToolArgsForDisplay(
      'edit_file',
      JSON.stringify({
        Path: `\"${ws}/apps/web/src/App.tsx\"`,
        Edits: [{ Target: 'a', Replacement: 'b' }, { Target: 'c', Replacement: 'd' }],
      }),
      ws,
    ),
    'apps/web/src/App.tsx (2 处编辑)',
  );
  assert.equal(
    formatToolArgsForDisplay(
      'run_command',
      JSON.stringify({ CommandLine: '"pnpm typecheck"', toolSummary: '"Run typecheck"' }),
      ws,
    ),
    'Run typecheck · pnpm typecheck',
  );
  assert.equal(
    formatToolArgsForDisplay(
      'read_file',
      `${ws}/apps/web/src/index.css:L1-50`,
      ws,
    ),
    'apps/web/src/index.css:L1-50',
  );
  assert.equal(
    formatToolArgsForDisplay(
      'run_command',
      `Inspect CSS · cat ${ws}/apps/web/src/index.css`,
      ws,
    ),
    'Inspect CSS · cat apps/web/src/index.css',
  );
  assert.equal(formatToolArgsForDisplay('read_file', undefined, ws), undefined);
});
