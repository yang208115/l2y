import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stripCodexDirectives, type AgentEvent } from '@l2y/shared';
import { createAgentRoutes } from '../routes/agents.js';
import { CodexAdapter } from './codex.js';
import {
  buildCodexReviewArgs,
  discoverCodexCustomPrompts,
  expandCodexPromptTemplate,
  parseCodexCommandInput,
  probeCodexCapabilities,
} from './codex-commands.js';
import { CodexStream } from './codex-stream.js';
import { fixture } from './test-support.js';
import { createRoomFixture, fakeAppServerScript } from './codex.test-helpers.js';

test('CodexStream emits tool_output on item.updated and item.delta for command_execution', () => {
  const events: AgentEvent[] = [];
  const stream = new CodexStream((event) => events.push(event));

  stream.accept({
    type: 'item.started',
    item: { id: 'cmd-1', type: 'command_execution', command: 'npm test' },
  });
  stream.accept({
    type: 'item.updated',
    item: { id: 'cmd-1', type: 'command_execution', aggregated_output: 'running tests...\n' },
  });
  stream.accept({
    type: 'item.delta',
    item: { id: 'cmd-1', type: 'command_execution' },
    delta: '1 passed\n',
  });
  stream.accept({
    type: 'item.completed',
    item: { id: 'cmd-1', type: 'command_execution', exit_code: 0, aggregated_output: 'running tests...\n1 passed\n' },
  });

  assert.deepEqual(events, [
    { type: 'tool_start', toolCallId: 'cmd-1', toolName: 'command_execution', input: 'npm test' },
    { type: 'tool_output', toolCallId: 'cmd-1', toolName: 'command_execution', output: 'running tests...\n', mode: 'replace' },
    { type: 'tool_output', toolCallId: 'cmd-1', toolName: 'command_execution', output: '1 passed\n', mode: 'append' },
    { type: 'tool_end', toolCallId: 'cmd-1', toolName: 'command_execution', outputSummary: 'running tests...\n1 passed\n', isError: false },
  ]);
});

test('CodexStream omits standalone ::browser-complete commentary between messages', () => {
  const events: AgentEvent[] = [];
  const stream = new CodexStream((event) => events.push(event));

  stream.accept({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'before' } });
  stream.accept({
    type: 'item.completed',
    item: {
      id: 'm2',
      type: 'agent_message',
      text: '::browser-complete{title="Checked browser access availability"}',
    },
  });
  stream.accept({ type: 'item.completed', item: { id: 'm3', type: 'agent_message', text: 'after' } });

  assert.equal(stream.text, 'before\n\nafter');
  assert.deepEqual(events, [
    { type: 'text_delta', delta: 'before' },
    { type: 'text_delta', delta: '\n\nafter', newSegment: true },
  ]);
});

test('CodexStream buffers potential ::browser-complete deltas without emitting directives or dropping false positives', () => {
  const events: AgentEvent[] = [];
  const stream = new CodexStream((event) => events.push(event));

  stream.accept({ type: 'agent_message_delta', item_id: 'dir-only', delta: '::browser-' });
  stream.accept({ type: 'agent_message_delta', item_id: 'dir-only', delta: 'complete{title="Done"}' });
  stream.accept({
    type: 'item.completed',
    item: { id: 'dir-only', type: 'agent_message', text: '::browser-complete{title="Done"}' },
  });
  assert.equal(stream.text, '');
  assert.deepEqual(events, []);

  stream.accept({ type: 'agent_message_delta', item_id: 'fp', delta: ':' });
  assert.deepEqual(events, []);
  stream.accept({ type: 'agent_message_delta', item_id: 'fp', delta: ') ok' });
  stream.accept({ type: 'item.completed', item: { id: 'fp', type: 'agent_message', text: ':) ok' } });
  assert.equal(stream.text, ':) ok');
  assert.deepEqual(events, [{ type: 'text_delta', delta: ':) ok' }]);
});

test('CodexStream strips directives in mixed messages without duplicating trailing text', () => {
  const mixed = [
    '::browser-complete{title="Started"}',
    '',
    'First paragraph.',
    '::browser-complete{title="Middle step"}',
    'Second paragraph.',
    '',
    '::browser-complete{title="Finished"}',
  ].join('\n');

  const events: AgentEvent[] = [];
  const stream = new CodexStream((event) => events.push(event));
  for (const part of ['::browser-complete{title="Started"}\n\nFirst paragraph.', '\n::browser-complete{title="Middle step"}\nSecond paragraph.\n\n', '::browser-complete{title="Finished"}']) {
    stream.accept({ type: 'agent_message_delta', item_id: 'mix', delta: part });
  }
  stream.accept({ type: 'item.completed', item: { id: 'mix', type: 'agent_message', text: mixed } });

  const live = events.filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta').map((e) => e.delta).join('');
  assert.equal(stream.text, 'First paragraph.\nSecond paragraph.');
  assert.equal(live, 'First paragraph.\nSecond paragraph.');

  // Trailing directive arriving after trailing newlines were already emitted must not duplicate text.
  const trailingEvents: AgentEvent[] = [];
  const trailingStream = new CodexStream((event) => trailingEvents.push(event));
  trailingStream.accept({ type: 'agent_message_delta', item_id: 'tr', delta: 'First paragraph.\n\n' });
  trailingStream.accept({ type: 'agent_message_delta', item_id: 'tr', delta: '::browser-complete{title="Finished"}' });
  trailingStream.accept({
    type: 'item.completed',
    item: { id: 'tr', type: 'agent_message', text: 'First paragraph.\n\n::browser-complete{title="Finished"}' },
  });
  const trailingLive = trailingEvents
    .filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta')
    .map((e) => e.delta)
    .join('');
  assert.equal(trailingStream.text, 'First paragraph.\n\n');
  assert.equal(trailingLive, 'First paragraph.\n\n');
});

test('stripCodexDirectives preserves fenced code blocks and inline code mentions', () => {
  const sample = [
    'Use `::browser-complete{title="inline"}` in docs.',
    '',
    '```md',
    '::browser-complete{title="inside backtick fence"}',
    '```',
    '',
    '~~~txt',
    '::browser-complete{title="inside tilde fence"}',
    '~~~',
    '',
    '::browser-complete{title="outside"}',
    '',
    'Done.',
  ].join('\n');

  assert.equal(
    stripCodexDirectives(sample),
    [
      'Use `::browser-complete{title="inline"}` in docs.',
      '',
      '```md',
      '::browser-complete{title="inside backtick fence"}',
      '```',
      '',
      '~~~txt',
      '::browser-complete{title="inside tilde fence"}',
      '~~~',
      '',
      'Done.',
    ].join('\n'),
  );
});

test('CodexAdapter fallback last-message.txt also strips ::browser-complete directives', async (t) => {
  const { ctx, workspacePath, events } = fixture(t, 'codex');
  execFileSync('git', ['init', '-q', workspacePath], { stdio: 'ignore' });
  ctx.artifacts.captureGitDiff = async () => undefined;
  const adapter = new CodexAdapter((_, args, opts) => {
    const output = args[args.indexOf('-o') + 1];
    const body = '::browser-complete{title="Checked"}\n\nFinal reply';
    return spawn(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], process.argv[2])', output, body], opts);
  });
  await adapter.run(ctx);
  assert.deepEqual(events, [
    { type: 'text_delta', delta: 'Final reply' },
    { type: 'completed', finalText: 'Final reply' },
  ]);
});

test('CodexStream parses turn.completed token usage and accumulates across multiple turns', () => {
  const events: AgentEvent[] = [];
  const stream = new CodexStream((event) => events.push(event));

  stream.accept({ type: 'turn.started' });
  stream.accept({ type: 'turn.completed', usage: {} });
  stream.accept({
    type: 'turn.completed',
    usage: {
      input_tokens: 1200,
      cached_input_tokens: 900,
      cache_write_input_tokens: 50,
      output_tokens: 300,
      reasoning_output_tokens: 80,
    },
  });
  stream.accept({
    type: 'turn.completed',
    usage: {
      input_tokens: 800,
      cached_input_tokens: 600,
      cache_write_input_tokens: 0,
      output_tokens: 150,
      reasoning_output_tokens: 20,
    },
  });

  assert.deepEqual(events, [
    {
      type: 'usage_updated',
      usage: {
        inputTokens: 1200,
        outputTokens: 300,
        totalTokens: 1500,
        cachedInputTokens: 900,
        cacheWriteTokens: 50,
        reasoningTokens: 80,
      },
    },
    {
      type: 'usage_updated',
      usage: {
        inputTokens: 2000,
        outputTokens: 450,
        totalTokens: 2450,
        cachedInputTokens: 1500,
        cacheWriteTokens: 50,
        reasoningTokens: 100,
      },
    },
  ]);
});

test('CodexStream emits newSegment only on the first delta of a subsequent itemId', () => {
  const events: AgentEvent[] = [];
  const stream = new CodexStream((event) => events.push(event));

  stream.accept({ type: 'agent_message_delta', item_id: 'm1', delta: 'progress' });
  stream.accept({ type: 'agent_message_delta', item_id: 'm2', delta: 'final' });
  stream.accept({ type: 'agent_message_delta', item_id: 'm2', delta: '!' });

  assert.equal(stream.text, 'progress\n\nfinal!');
  assert.deepEqual(events, [
    { type: 'text_delta', delta: 'progress' },
    { type: 'text_delta', delta: '\n\nfinal', newSegment: true },
    { type: 'text_delta', delta: '!' },
  ]);
});

test('probeCodexCapabilities combines built-ins, custom prompts, and app-server skills with filesystem fallback', { timeout: 5000 }, async (t) => {
  const { workspacePath } = fixture(t, 'codex');
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-codex-home-'));
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }));

  fs.mkdirSync(path.join(workspacePath, '.codex', 'prompts'), { recursive: true });
  fs.writeFileSync(
    path.join(workspacePath, '.codex', 'prompts', 'release.md'),
    '---\ndescription: Workspace release flow\nargument-hint: <version>\n---\nRelease $1 with notes: $ARGUMENTS',
  );
  fs.mkdirSync(path.join(codexHome, 'prompts'), { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, 'prompts', 'release.md'),
    '---\ndescription: Global release flow\n---\nGlobal release',
  );
  fs.writeFileSync(
    path.join(codexHome, 'prompts', 'check.md'),
    'Run project checks carefully.',
  );

  fs.mkdirSync(path.join(codexHome, 'skills', 'fallback-skill'), { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, 'skills', 'fallback-skill', 'SKILL.md'),
    '---\nname: fallback-skill\ndescription: Local FS skill\n---\nDo fallback',
  );

  const prompts = discoverCodexCustomPrompts(workspacePath, codexHome);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].name, 'prompts:check');
  assert.equal(prompts[1].name, 'prompts:release');
  assert.equal(prompts[1].description, 'Workspace release flow');
  assert.equal(prompts[1].inputHint, '<version>');
  assert.equal(expandCodexPromptTemplate(prompts[1].body, 'v1.2 hotfix'), 'Release v1.2 with notes: v1.2 hotfix');
  assert.equal(expandCodexPromptTemplate('Check repo.', 'focus tests'), 'Check repo.\n\nfocus tests');

  const caps = await probeCodexCapabilities(workspacePath, {
    codexHome,
    spawn: (_cmd, _args, opts) => spawn(process.execPath, ['-e', fakeAppServerScript, 'caps'], opts),
  });
  assert.equal(caps.available, true);
  assert.equal(caps.model, 'gpt-6.3-astra');
  assert.deepEqual(caps.models, [
    {
      value: 'smart', name: 'Smart', defaultReasoningEffort: 'medium',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'persistent'],
    },
    { value: 'fast', name: 'fast', supportedReasoningEfforts: ['low'] },
  ]);
  assert.equal(caps.reasoningEffort, 'high');
  assert.ok(caps.commands.some((c) => c.name === 'btw' && c.category === 'builtin'));
  assert.ok(caps.commands.some((c) => c.name === 'review' && c.category === 'builtin'));
  assert.ok(caps.commands.some((c) => c.name === 'prompts:release' && c.category === 'prompt'));
  assert.ok(caps.commands.some((c) => c.name === 'frontend-design' && c.trigger === '$' && c.category === 'skill'));
  assert.ok(caps.commands.some((c) => c.name === 'plan:plan' && c.source === 'codex-plugin' && c.description === 'Build planning brief'));
  assert.ok(!caps.commands.some((c) => c.name === 'disabled-skill'));

  // Fallback when app-server spawn fails
  const fallback = await probeCodexCapabilities(workspacePath, {
    codexHome,
    spawn: (_cmd, _args, opts) => spawn(process.execPath, ['-e', 'process.exit(1)'], opts),
  });
  assert.equal(fallback.available, true);
  assert.ok(fallback.commands.some((c) => c.name === 'fallback-skill' && c.trigger === '$'));
});

test('Codex model list failure preserves skills and CLI config', async (t) => {
  const { workspacePath } = fixture(t, 'codex');
  const caps = await probeCodexCapabilities(workspacePath, {
    spawn: (_, _args, opts) => spawn(process.execPath, ['-e', fakeAppServerScript, 'no-models'], opts),
  });
  assert.equal(caps.modelsError, 'unsupported');
  assert.equal(caps.model, 'gpt-6.3-astra');
  assert.ok(caps.commands.some((cmd) => cmd.name === 'frontend-design'));
});

test('Codex allows resetting a saved effort when the model catalog is unavailable', async (t) => {
  const { repos, workspacePath } = createRoomFixture(t);
  repos.settings.setMany({ [`codexReasoningEffort:${workspacePath}`]: 'low' });
  const adapter = new CodexAdapter({
    settings: repos.settings,
    spawnAppServer: (_, _args, opts) => spawn(process.execPath, ['-e', fakeAppServerScript, 'no-models'], opts),
  });
  assert.equal((await adapter.getCapabilities({ cwd: workspacePath })).selectedReasoningEffort, 'low');
  assert.equal(await adapter.updateConfig({ reasoningEffort: 'medium' }, workspacePath), undefined);
  const reset = await adapter.updateConfig({ reasoningEffort: null }, workspacePath);
  assert.equal(reset?.selectedReasoningEffort, undefined);
  assert.equal(reset?.reasoningEffort, 'high');
});

test('Codex picker keeps the catalog default when skills and config are unavailable', async (t) => {
  const { workspacePath } = fixture(t, 'codex');
  const caps = await probeCodexCapabilities(workspacePath, {
    codexHome: workspacePath,
    spawn: (_, _args, opts) => spawn(process.execPath, ['-e', fakeAppServerScript, 'models-only'], opts),
  });
  assert.equal(caps.model, 'smart');
  assert.equal(caps.models.length, 2);
  assert.equal(caps.modelsError, undefined);
});

test('Codex model selection persists by workspace and applies to exec and resume until cleared', async (t) => {
  const { repos, adapters } = createRoomFixture(t);
  const { workspacePath, ctx } = fixture(t, 'codex');
  const other = fixture(t, 'codex');
  const seen: string[][] = [];
  const makeAdapter = () => new CodexAdapter({
    settings: repos.settings,
    spawnAppServer: (_, _args, opts) => spawn(process.execPath, ['-e', fakeAppServerScript, 'caps'], opts),
    spawn: (_, args, opts) => {
      seen.push(args);
      return spawn(process.execPath, ['-e', "require('fs').writeFileSync(process.argv[1], 'ok')", args[args.indexOf('-o') + 1]], opts);
    },
  });
  const app = createAgentRoutes(adapters, undefined, repos.settings, undefined, undefined, makeAdapter());
  const patch = (model: unknown) => app.request('/codex/config?cwd=' + encodeURIComponent(workspacePath), {
    method: 'PATCH', body: JSON.stringify({ model }),
  });
  assert.equal((await patch('smart')).status, 200);
  assert.equal((await patch('other')).status, 400);
  assert.equal((await patch('')).status, 400);
  const adapter = makeAdapter();
  assert.equal((await adapter.getCapabilities({ cwd: workspacePath })).selectedModel, 'smart');
  await adapter.run(ctx);
  ctx.task.externalSessionId = 'thread1';
  await adapter.run(ctx);
  await adapter.run(other.ctx);
  assert.deepEqual(seen[0].slice(0, 3), ['exec', '--model', 'smart']);
  assert.deepEqual(seen[1].slice(0, 7), ['exec', '--model', 'smart', '-s', 'danger-full-access', 'resume', 'thread1']);
  assert.ok(!seen[2].includes('--model'));
  assert.equal((await patch(null)).status, 200);
  assert.equal((await adapter.getCapabilities({ cwd: workspacePath })).selectedModel, undefined);
  await adapter.run(ctx);
  assert.ok(!seen[3].includes('--model'));
});

test('Codex effort patches are independent, validated against the target model and scoped to the workspace', async (t) => {
  const { repos, adapters } = createRoomFixture(t);
  const { workspacePath, ctx } = fixture(t, 'codex');
  const other = fixture(t, 'codex');
  const seen: string[][] = [];
  const adapter = new CodexAdapter({
    settings: repos.settings,
    spawnAppServer: (_, _args, opts) => spawn(process.execPath, ['-e', fakeAppServerScript, 'models-only'], opts),
    spawn: (_, args, opts) => {
      seen.push(args);
      return spawn(process.execPath, ['-e', "require('fs').writeFileSync(process.argv[1], 'ok')", args[args.indexOf('-o') + 1]], opts);
    },
  });
  const app = createAgentRoutes(adapters, undefined, repos.settings, undefined, undefined, adapter);
  const patch = (input: object) => app.request('/codex/config?cwd=' + encodeURIComponent(workspacePath), {
    method: 'PATCH', body: JSON.stringify(input),
  });
  const caps = () => adapter.getCapabilities({ cwd: workspacePath });
  assert.equal((await caps()).reasoningEffort, 'medium');
  assert.equal((await patch({})).status, 400);
  assert.equal((await patch({ reasoningEffort: '' })).status, 400);
  assert.equal((await patch({ reasoningEffort: 'unknown' })).status, 400);
  assert.equal((await patch({ reasoningEffort: 'persistent' })).status, 200);
  assert.equal((await patch({ model: 'fast', reasoningEffort: 'high' })).status, 400);
  assert.equal((await caps()).selectedModel, undefined);
  assert.equal((await caps()).selectedReasoningEffort, 'persistent');
  await adapter.run(ctx);
  ctx.task.externalSessionId = 'thread1';
  await adapter.run(ctx);
  await adapter.run(other.ctx);
  for (const args of seen.slice(0, 2)) {
    assert.deepEqual(args.slice(0, 3), ['exec', '-c', 'model_reasoning_effort="persistent"']);
  }
  assert.ok(!seen[2].includes('-c'));
  assert.equal((await patch({ model: 'fast' })).status, 200);
  assert.equal((await caps()).selectedReasoningEffort, undefined);
  assert.equal((await patch({ reasoningEffort: 'low' })).status, 200);
  assert.equal((await caps()).selectedModel, 'fast');
  assert.equal((await patch({ model: 'smart' })).status, 200);
  assert.equal((await caps()).reasoningEffort, 'low');
  assert.equal((await patch({ reasoningEffort: null })).status, 200);
  assert.equal((await caps()).selectedModel, 'smart');
  assert.equal((await caps()).reasoningEffort, 'medium');
  await adapter.run(ctx);
  assert.ok(!seen[3].includes('-c'));
});

test('buildCodexReviewArgs and parseCodexCommandInput handle flags, mentions, and defaults', () => {
  assert.deepEqual(parseCodexCommandInput('@codex /review --base main check auth'), {
    kind: 'slash',
    name: 'review',
    args: '--base main check auth',
  });
  assert.deepEqual(parseCodexCommandInput('@codex $frontend-design card'), {
    kind: 'skill',
    name: 'frontend-design',
    args: 'card',
  });
  assert.deepEqual(buildCodexReviewArgs('/ws', 'out', '', true), [
    'exec', '-C', '/ws', 'review', '--json', '-o', 'out', '--uncommitted',
  ]);
  assert.deepEqual(buildCodexReviewArgs('/ws', 'out', '--base main --title "Auth PR" focus security', false), [
    'exec', '-C', '/ws', 'review', '--json', '-o', 'out', '--skip-git-repo-check', '--base', 'main', '--title', 'Auth PR', 'focus security',
  ]);
});

test('CodexAdapter executes /diff, /status, /compact, /review, /plan, /prompts:*, and /<skill>', { timeout: 5000 }, async (t) => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-codex-run-home-'));
  t.after(() => fs.rmSync(codexHome, { recursive: true, force: true }));
  fs.mkdirSync(path.join(codexHome, 'prompts'), { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, 'prompts', 'audit.md'),
    '---\ndescription: Security audit\n---\nAudit target: $ARGUMENTS',
  );

  // 1. /diff in git repo without spawning codex
  {
    const { ctx, events, workspacePath } = fixture(t, 'codex');
    execFileSync('git', ['init', '-q', workspacePath], { stdio: 'ignore' });
    fs.writeFileSync(path.join(workspacePath, 'a.txt'), 'v1\n');
    execFileSync('git', ['add', 'a.txt'], { cwd: workspacePath, stdio: 'ignore' });
    fs.writeFileSync(path.join(workspacePath, 'a.txt'), 'v2\n');
    ctx.task.prompt = '/diff';
    let spawned = false;
    const adapter = new CodexAdapter({
      codexHome,
      spawn: () => {
        spawned = true;
        throw new Error('should not spawn codex');
      },
    });
    await adapter.run(ctx);
    assert.equal(spawned, false);
    const completed = events.find((e) => e.type === 'completed');
    assert.ok(completed && completed.type === 'completed');
    assert.match(completed.finalText, /\+v2/);
  }

  // 2. /status without spawning codex exec
  {
    const { ctx, events } = fixture(t, 'codex');
    ctx.task.prompt = '@codex /status';
    ctx.task.externalSessionId = 'thr-123';
    const adapter = new CodexAdapter({
      codexHome,
      spawnAppServer: (_cmd, _args, opts) => spawn(process.execPath, ['-e', fakeAppServerScript, 'caps'], opts),
      spawn: () => {
        throw new Error('should not spawn codex exec');
      },
    });
    t.mock.method(adapter, 'healthCheck', async () => ({ ok: true, version: 'test' }));
    await adapter.run(ctx);
    const completed = events.find((e) => e.type === 'completed');
    assert.ok(completed && completed.type === 'completed');
    assert.match(completed.finalText, /gpt-6\.3-astra/);
    assert.match(completed.finalText, /danger-full-access/);
    assert.match(completed.finalText, /thr-123/);
  }

  // 3. /compact without session and with bound session via app-server
  {
    const { ctx, events } = fixture(t, 'codex');
    ctx.task.prompt = '/compact';
    const wireLog = path.join(codexHome, 'compact-wire.jsonl');
    const adapter = new CodexAdapter({
      codexHome,
      spawnAppServer: (_cmd, _args, opts) => spawn(process.execPath, ['-e', fakeAppServerScript, 'compact', wireLog], opts),
    });
    await adapter.run(ctx);
    const noSid = events.find((e) => e.type === 'completed');
    assert.ok(noSid && noSid.type === 'completed');
    assert.match(noSid.finalText, /还没有已绑定的 Codex 线程/);

    const withSid = fixture(t, 'codex');
    withSid.ctx.task.prompt = '/compact';
    withSid.ctx.task.externalSessionId = 'thr-compact-1';
    await adapter.run(withSid.ctx);
    const okSid = withSid.events.find((e) => e.type === 'completed');
    assert.ok(okSid && okSid.type === 'completed');
    assert.match(okSid.finalText, /thr-compact-1/);
    const wire = fs.readFileSync(wireLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(wire.some((m) => m.method === 'thread/compact/start' && m.params.threadId === 'thr-compact-1'));
  }

  // 4. /review, /plan (read-only sandbox), /prompts:audit, and /frontend-design -> $frontend-design
  {
    const seenArgs: string[][] = [];
    const adapter = new CodexAdapter({
      codexHome,
      spawnAppServer: (_cmd, _args, opts) => spawn(process.execPath, ['-e', fakeAppServerScript, 'caps'], opts),
      spawn: (_cmd, args, opts) => {
        seenArgs.push(args);
        const output = args[args.indexOf('-o') + 1];
        return spawn(process.execPath, ['-e', "require('node:fs').writeFileSync(process.argv[1], 'ok')", output], opts);
      },
    });

    for (const prompt of [
      '@codex /review --base main check edge cases',
      '/plan refactor auth module',
      '/prompts:audit auth flow',
      '/frontend-design build card',
    ]) {
      const f = fixture(t, 'codex');
      f.ctx.artifacts.captureGitDiff = async () => undefined;
      f.ctx.task.prompt = prompt;
      await adapter.run(f.ctx);
    }

    assert.ok(seenArgs[0].includes('review'));
    assert.ok(seenArgs[0].includes('--base'));
    assert.ok(!seenArgs[0].includes('-s'));

    const planSandIdx = seenArgs[1].indexOf('-s');
    assert.equal(seenArgs[1][planSandIdx + 1], 'read-only');
    assert.match(seenArgs[1].at(-1)!, /Plan Mode/);

    assert.match(seenArgs[2].at(-1)!, /Audit target: auth flow/);
    assert.match(seenArgs[3].at(-1)!, /^\$frontend-design build card/);

    // /plan forces read-only even on resumed sessions; configured sandboxMode governs regular prompts
    const resumedPlan = fixture(t, 'codex');
    resumedPlan.ctx.artifacts.captureGitDiff = async () => undefined;
    resumedPlan.ctx.task.prompt = '/plan inspect resumed session';
    resumedPlan.ctx.task.externalSessionId = 'thr-plan-1';
    await adapter.run(resumedPlan.ctx);
    const resumedPlanArgs = seenArgs[4];
    assert.equal(resumedPlanArgs[resumedPlanArgs.indexOf('-s') + 1], 'read-only');
    assert.ok(resumedPlanArgs.indexOf('-s') < resumedPlanArgs.indexOf('resume'));

    const restrictedSeenArgs: string[][] = [];
    const restrictedAdapter = new CodexAdapter({
      codexHome,
      sandboxMode: 'workspace-write',
      spawn: (_cmd, args, opts) => {
        restrictedSeenArgs.push(args);
        const output = args[args.indexOf('-o') + 1];
        return spawn(process.execPath, ['-e', "require('node:fs').writeFileSync(process.argv[1], 'ok')", output], opts);
      },
    });
    const restricted = fixture(t, 'codex');
    restricted.ctx.artifacts.captureGitDiff = async () => undefined;
    restricted.ctx.task.prompt = 'check status';
    await restrictedAdapter.run(restricted.ctx);
    assert.equal(restrictedSeenArgs[0][restrictedSeenArgs[0].indexOf('-s') + 1], 'workspace-write');
  }
});

test('CodexAdapter.askSideQuestion uses thread/sample when active thread exists and falls back to ephemeral exec', { timeout: 5000 }, async (t) => {
  // 1. Native thread/sample path streams textDelta and avoids spawning codex exec
  {
    const { ctx } = fixture(t, 'codex');
    const wireLog = path.join(ctx.task.workspacePath, 'sample-wire.jsonl');
    const deltas: string[] = [];
    const adapter = new CodexAdapter({
      spawnAppServer: (_cmd, _args, opts) => spawn(process.execPath, ['-e', fakeAppServerScript, 'sample-ok', wireLog], opts),
      spawn: () => {
        throw new Error('should not invoke codex exec when thread/sample succeeds');
      },
    });
    const answer = await adapter.askSideQuestion({
      roomId: ctx.task.roomId,
      workspacePath: ctx.task.workspacePath,
      question: 'What does this file export?',
      externalSessionId: 'thr-live-1',
      history: [],
      liveDraftText: 'scanning routes...',
      signal: new AbortController().signal,
      onDelta: (d) => deltas.push(d),
    });
    assert.equal(answer, 'Sample answer!');
    assert.deepEqual(deltas, ['Sample ', 'answer!']);
    const wire = fs.readFileSync(wireLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const sampleReq = wire.find((m) => m.method === 'thread/sample');
    assert.equal(sampleReq?.params.expectedTurnId, 'turn-latest-1');
    assert.equal(sampleReq?.params.allowInProgressTurn, true);
    assert.equal(sampleReq?.params.disableMcp, true);
  }

  // 2. Fallback to `codex exec --ephemeral -s read-only` (without L2Y_* hook vars) when thread/sample returns null
  {
    const { ctx } = fixture(t, 'codex');
    const deltas: string[] = [];
    let capturedArgs: string[] = [];
    let capturedHasHookEnv = true;
    const adapter = new CodexAdapter({
      spawnAppServer: (_cmd, _args, opts) => spawn(process.execPath, ['-e', fakeAppServerScript, 'sample-null'], opts),
      spawn: (_cmd, args, opts) => {
        capturedArgs = args;
        capturedHasHookEnv = Boolean(opts.env.L2Y_TASK_ID || opts.env.L2Y_CALLBACK_URL);
        const output = args[args.indexOf('-o') + 1];
        return spawn(process.execPath, ['-e', String.raw`
          require('node:fs').writeFileSync(process.argv[1], 'ephemeral fallback');
          require('node:fs').writeSync(1, JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'ephemeral answer' } }) + '\n');
        `, output], opts);
      },
    });
    const answer = await adapter.askSideQuestion({
      roomId: ctx.task.roomId,
      workspacePath: ctx.task.workspacePath,
      question: 'Quick question',
      externalSessionId: 'thr-null-1',
      history: [],
      signal: new AbortController().signal,
      onDelta: (d) => deltas.push(d),
    });
    assert.equal(answer, 'ephemeral answer');
    assert.deepEqual(deltas, ['ephemeral answer']);
    assert.equal(capturedHasHookEnv, false);
    assert.ok(capturedArgs.includes('--ephemeral'));
    assert.equal(capturedArgs[capturedArgs.indexOf('-s') + 1], 'read-only');
  }
});
