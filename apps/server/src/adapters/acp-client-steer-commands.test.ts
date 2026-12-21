import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { parseAcpAvailableCommands } from './acp-client.js';
import { AgyAcpAdapter } from './agy-acp.js';
import { createTempDir, peer, setup } from './acp-client.test-helpers.js';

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
