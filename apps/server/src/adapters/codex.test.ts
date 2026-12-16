import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { stripCodexDirectives, type AgentEvent, type ApprovalRequest } from '@l2y/shared';
import { ApprovalGate } from '../core/approvals.js';
import { ArtifactStore } from '../core/artifacts.js';
import { RoomEventBus } from '../core/events.js';
import { RoomHub } from '../core/hub.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createApprovalRoutes } from '../routes/approvals.js';
import { createHookRoutes } from '../routes/hooks.js';
import { buildCodexExecArgs, buildCodexHookConfigSnippet, CodexAdapter } from './codex.js';
import { CodexStream } from './codex-stream.js';
import { buildAgentPrompt } from './prompt-builder.js';
import { fixture } from './test-support.js';
import { AdapterRegistry } from './types.js';

test('prompt includes only selected metadata and a UTF-8 safe excerpt per artifact', (t) => {
  const { artifact } = fixture(t, 'codex');
  const content = '三'.repeat(3000) + 'tail';
  artifact.byteSize = Buffer.byteLength(content);
  const store = { readContent: () => content };
  assert.equal(buildAgentPrompt('task', [], store), 'task');
  const prompt = buildAgentPrompt('task', [artifact], store);
  const [entry] = JSON.parse(prompt.split('\n\n').at(-1)!);
  assert.deepEqual(entry, {
    title: 'changes', producer: 'codex', type: 'git_diff', summary: 'one file',
    filePath: artifact.filePath, excerpt: '三'.repeat(2730), truncated: true,
  });
  assert.equal(prompt, buildAgentPrompt('task', [artifact], store));
});

test('exec separates fresh-only flags from resume and protects option-like prompts', () => {
  const base = ['exec', '--json', '-s', 'workspace-write', '-C', '/work', '-o', 'out'];
  assert.deepEqual(buildCodexExecArgs('/work', 'out', 'go', true), [...base, 'go']);
  assert.deepEqual(buildCodexExecArgs('/work', 'out', 'go', false), [...base, '--skip-git-repo-check', 'go']);
  assert.deepEqual(buildCodexExecArgs('/work', 'out', 'go', false, 'id'),
    ['exec', 'resume', 'id', '--json', '-o', 'out', 'go']);
  assert.deepEqual(buildCodexExecArgs('/work', 'out', '-x', true), [...base, '--', '-x']);
});

test('JSONL joins deltas and final snapshots once and reports tool failures', () => {
  const events: AgentEvent[] = [];
  const stream = new CodexStream((event) => events.push(event));
  stream.accept({ session_id: 'sid' });
  stream.accept({ type: 'response.output_text.delta', item_id: 'msg', delta: 'one' });
  stream.accept({ type: 'agent_message_delta', item_id: 'msg', delta: ' ' });
  stream.accept({ type: 'item.completed', item: { id: 'msg', type: 'agent_message', text: 'one two' } });
  const item = { id: 'tool', type: 'mcp_tool_call', tool: 'list', arguments: { path: '.' } };
  stream.accept({ type: 'item.started', item });
  stream.accept({ type: 'item.completed', item: { ...item, error: { message: 'bad' } } });
  assert.equal(stream.text, 'one two');
  assert.deepEqual(events, [
    { type: 'session_bound', externalSessionId: 'sid' },
    { type: 'text_delta', delta: 'one' }, { type: 'text_delta', delta: ' ' }, { type: 'text_delta', delta: 'two' },
    { type: 'tool_start', toolCallId: 'tool', toolName: 'list', input: { path: '.' } },
    { type: 'tool_end', toolCallId: 'tool', toolName: 'list', outputSummary: 'bad', isError: true },
  ]);
});

test('distinct agent messages are separated in both streamed and final text', () => {
  let live = '';
  const stream = new CodexStream((event) => {
    if (event.type === 'text_delta') live += event.delta;
  });
  stream.accept({ type: 'item.completed', item: { id: 'a', type: 'agent_message', text: 'before' } });
  stream.accept({ type: 'item.completed', item: { id: 'tool', type: 'command_execution' } });
  stream.accept({ type: 'agent_message_delta', item_id: 'b', delta: 'af' });
  stream.accept({ type: 'item.completed', item: { id: 'b', type: 'agent_message', text: 'after' } });
  assert.equal(stream.text, 'before\n\nafter');
  assert.equal(live, stream.text);
});

test('fake exec ignores stdin, scopes hooks, parses split JSONL and cleans output', async (t) => {
  const { ctx, artifact, events, workspacePath } = fixture(t, 'codex');
  ctx.inputArtifacts = [artifact];
  // Keep the fixture outside the parent Git checkout even with TMPDIR under the repo.
  const previous = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = path.dirname(workspacePath);
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previous;
  });
  let output = '';
  const adapter = new CodexAdapter((command, args, options) => {
    assert.equal(command, 'codex');
    assert.equal(options.cwd, workspacePath);
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(options.env.L2Y_TASK_ID, ctx.task.id);
    assert.equal(options.env.L2Y_ROOM_ID, ctx.task.roomId);
    assert.equal(options.env.L2Y_CALLBACK_URL, ctx.callbackUrl);
    assert.equal(options.env.L2Y_TOKEN, ctx.hookToken);
    assert.ok(args.includes('--skip-git-repo-check'));
    assert.match(args.at(-1)!, /patch/);
    output = args[args.indexOf('-o') + 1];
    return spawn(process.execPath, ['-e', String.raw`
      require('node:fs').writeFileSync(process.argv[1], 'ignored');
      const write = (text) => require('node:fs').writeSync(1, text);
      write('banner\n{bad\n{"type":"thread.started","thread_id":"sid"}\n');
      write('{"type":"item.started","item":{"id":"c","type":"command_execution","command":"ls"}}\n');
      write('{"type":"item.completed","item":{"id":"c","type":"command_execution","exit_code":0,"aggregated_output":"a"}}\n');
      write('{"type":"item.com');
      setImmediate(() => write('pleted","item":{"type":"agent_message","text":"ok"}}'));
    `, output], options);
  });
  await adapter.run(ctx);
  assert.ok(output && !fs.existsSync(path.dirname(output)));
  assert.deepEqual(events, [
    { type: 'session_bound', externalSessionId: 'sid' },
    { type: 'tool_start', toolCallId: 'c', toolName: 'command_execution', input: 'ls' },
    { type: 'tool_end', toolCallId: 'c', toolName: 'command_execution', outputSummary: 'a', isError: false },
    { type: 'text_delta', delta: 'ok' },
    { type: 'artifact_created', artifact },
    { type: 'completed', finalText: 'ok' },
  ]);
});

test('Git subdirectory omits skip check, empty stream falls back to last message', async (t) => {
  const { ctx, workspacePath, events } = fixture(t, 'codex');
  execFileSync('git', ['init', '-q', workspacePath], { stdio: 'ignore' });
  ctx.task.workspacePath = path.join(workspacePath, 'nested');
  fs.mkdirSync(ctx.task.workspacePath);
  ctx.artifacts.captureGitDiff = async () => undefined;
  const adapter = new CodexAdapter((_, args, opts) => {
    assert.ok(!args.includes('--skip-git-repo-check'));
    const output = args[args.indexOf('-o') + 1];
    return spawn(process.execPath, ['-e', "require('node:fs').writeFileSync(process.argv[1], 'fallback')", output], opts);
  });
  await adapter.run(ctx);
  assert.deepEqual(events, [{ type: 'text_delta', delta: 'fallback' }, { type: 'completed', finalText: 'fallback' }]);
});

test('resume with a failed turn and exit 0 still captures changes and clears temp files', async (t) => {
  const { ctx, events, artifact } = fixture(t, 'codex');
  ctx.task.externalSessionId = 'sid';
  let output = '';
  const adapter = new CodexAdapter((_, args, opts) => {
    output = args[args.indexOf('-o') + 1];
    assert.deepEqual(args, ['exec', 'resume', 'sid', '--json', '-o', output, 'check this']);
    return spawn(process.execPath, ['-e', "require('fs').writeSync(1, JSON.stringify({type:'turn.failed',error:{message:'failed turn'}}))"], opts);
  });
  await assert.rejects(adapter.run(ctx), /failed turn/);
  assert.ok(!fs.existsSync(path.dirname(output)));
  assert.deepEqual(events, [{ type: 'artifact_created', artifact }]);
});

test('cancel terminates the tracked child and skips completion', { timeout: 5000 }, async (t) => {
  const { ctx, events } = fixture(t, 'codex');
  let output = '';
  let stopped: NodeJS.Signals | null = null;
  const adapter = new CodexAdapter((_, args, opts) => {
    output = args[args.indexOf('-o') + 1];
    const child = spawn(process.execPath, ['-e', `
      require('fs').writeSync(1, JSON.stringify({thread_id:'ready'}) + '\\n');
      setInterval(() => {}, 1000);
    `], opts);
    child.on('exit', (_, signal) => { stopped = signal; });
    return child;
  });
  ctx.emit = (event) => {
    events.push(event);
    if (event.type === 'session_bound') void adapter.cancel(ctx.task.id);
  };
  await adapter.run(ctx);
  await adapter.cancel(ctx.task.id);
  assert.equal(stopped, 'SIGTERM');
  assert.ok(!fs.existsSync(path.dirname(output)));
  assert.ok(!events.some((e) => e.type === 'completed'));
});

const bridge = fileURLToPath(new URL('./codex-hook.mjs', import.meta.url));

// Regular file descriptors also work when a sandbox restricts Node's IPC sockets.
function runBridge(cwd: string, args: string[], input: string, env: NodeJS.ProcessEnv) {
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

test('hook config is opt-in and the script exits silently without task scope or valid JSON', (t) => {
  const { workspacePath } = fixture(t, 'codex');
  const { hooks } = buildCodexHookConfigSnippet("/a b/it's.mjs");
  assert.ok(hooks.PermissionRequest[0].hooks[0].timeout > 300);
  assert.match(hooks.Stop[0].hooks[0].command, / Stop$/);
  for (const env of [{ L2Y_CALLBACK_URL: 'http://invalid' }, { L2Y_TASK_ID: 'task' },
    { L2Y_CALLBACK_URL: 'http://invalid', L2Y_TASK_ID: 'task' }]) {
    const result = runBridge(workspacePath, [], '{invalid', env);
    assert.equal(result.stdout + result.stderr, '');
  }
});

test('hook bridge forwards authenticated JSON, uses event timeouts and prints only decisions', (t) => {
  const { ctx } = fixture(t, 'codex');
  const script = `
    const timeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms) => { console.error(ms); return timeout(ms); };
    globalThis.fetch = async (url, opts) => {
      console.error(JSON.stringify([url, opts.headers['x-l2y-token'], JSON.parse(opts.body)]));
      if (JSON.parse(opts.body).eventName === 'Stop') throw new Error('offline');
      return Response.json({ hookSpecificOutput: { decision: { behavior: 'allow' } } });
    };
    await import(process.argv[1]);
  `;
  for (const eventName of ['Stop', 'PermissionRequest']) {
    const payload = { hook_event_name: eventName, tool_input: { path: 'file' } };
    const result = runBridge(ctx.task.workspacePath, ['--input-type=module', '-e', script], JSON.stringify(payload), {
      L2Y_TASK_ID: ctx.task.id, L2Y_CALLBACK_URL: ctx.callbackUrl, L2Y_TOKEN: ctx.hookToken,
    });
    const [timeout, body] = result.stderr.trim().split('\n');
    assert.equal(Number(timeout), eventName === 'Stop' ? 1500 : 305000);
    assert.deepEqual(JSON.parse(body), [ctx.callbackUrl, ctx.hookToken, { taskId: ctx.task.id, eventName, payload }]);
    if (eventName === 'Stop') assert.equal(result.stdout, '');
    else assert.equal(JSON.parse(result.stdout).hookSpecificOutput.decision.behavior, 'allow');
  }
});

function createRoomFixture(t: TestContext) {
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

test('a zero-exit process changing a Git workspace creates a persisted task and message artifact',
  { timeout: 5000 }, async (t) => {
    const { adapters, room, repos, bus, gate, store, workspacePath } = createRoomFixture(t);
    execFileSync('git', ['init', '-q', workspacePath], { stdio: 'ignore' });
    fs.writeFileSync(path.join(workspacePath, 'file.txt'), 'before\n');
    execFileSync('git', ['add', 'file.txt'], { cwd: workspacePath, stdio: 'ignore' });
    adapters.register(new CodexAdapter((_, args, opts) => {
      assert.ok(!args.includes('--skip-git-repo-check'));
      return spawn(process.execPath, ['-e', `
        require('node:fs').writeFileSync('file.txt', 'after');
        require('fs').writeSync(1, JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'done'}}));
      `], opts);
    }));
    const hub = new RoomHub(repos, bus, gate, store, adapters);
    const finished = new Promise<void>((resolve) => {
      bus.subscribe(room.id, (event) => {
        if (event.type === 'task_updated' && event.task.finishedAt) resolve();
      });
    });
    const { task } = hub.dispatchMessage(room.id, { content: '@codex change', inputArtifactIds: [] });
    await finished;
    const result = repos.tasks.getById(task.id)!;
    assert.equal(result.status, 'completed');
    const [diff] = repos.artifacts.listByRoom(room.id);
    assert.equal(diff.type, 'git_diff');
    assert.match(store.readContent(diff), /-before\n\+after/);
    assert.deepEqual(result.outputArtifactIds, [diff.id]);
    assert.deepEqual(repos.messages.listByRoom(room.id).at(-1)?.artifactIds, [diff.id]);
  });

test('a task leaving pre-existing dirty and untracked files untouched creates no artifact', async (t) => {
  const { adapters, room, repos, bus, gate, store, workspacePath } = createRoomFixture(t);
  execFileSync('git', ['init', '-q', workspacePath], { stdio: 'ignore' });
  fs.writeFileSync(path.join(workspacePath, 'dirty'), 'staged');
  execFileSync('git', ['add', 'dirty'], { cwd: workspacePath, stdio: 'ignore' });
  fs.writeFileSync(path.join(workspacePath, 'dirty'), 'unstaged');
  fs.writeFileSync(path.join(workspacePath, 'untracked'), 'old');
  adapters.register(new CodexAdapter((_, _args, opts) => spawn(process.execPath, ['-e', ''], opts)));
  const hub = new RoomHub(repos, bus, gate, store, adapters);
  const finished = new Promise<string>((resolve) => {
    bus.subscribe(room.id, (event) => {
      if (event.type === 'task_updated' && event.task.finishedAt) resolve(event.task.status);
    });
  });
  hub.dispatchMessage(room.id, { content: '@codex inspect', inputArtifactIds: [] });
  assert.equal(await finished, 'completed');
  assert.deepEqual(repos.artifacts.listByRoom(room.id), []);
});

for (const hasHead of [false, true]) {
  test(`git diff captures staged edits and bounded untracked previews (HEAD=${hasHead})`, async (t) => {
    const { store, room, workspacePath } = createRoomFixture(t);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workspacePath, stdio: 'ignore' });
    git('init', '-q');
    const dir = path.join(workspacePath, 'nested');
    fs.mkdirSync(dir);
    const write = (name: string, data: string) => fs.writeFileSync(path.join(dir, name), data);
    write('existing', 'original');
    write('stage me', 'old');
    git('add', 'nested');
    if (hasHead) git('-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '--no-gpg-sign', '-qm', 'base');
    write('existing', 'unrelated');
    write('scratch', 'unrelated');
    const baseline = await store.snapshotWorkspace(dir);
    write('stage me', 'staged edit');
    git('add', 'nested/stage me');
    write('new file', 'hello world' + 'x'.repeat(9000) + 'omitted tail');
    write('binary', '\0binary body');
    fs.symlinkSync('scratch', path.join(dir, 'link'));
    const diff = await store.captureGitDiff(room.id, 'task', 'codex', dir, baseline);
    assert.equal(diff?.type, 'git_diff');
    const content = store.readContent(diff!);
    assert.match(content, /\+staged edit/);
    assert.match(content, /\?\? new file/);
    assert.match(content, /hello world/);
    assert.match(content, /\[truncated\]/);
    assert.doesNotMatch(content, /omitted tail|existing|scratch|unrelated|binary body/);
  });
}

test('authenticated hooks persist session, drive Web approvals and revoke token on cancellation',
  { timeout: 5000 }, async (t) => {
    const { adapters, room, repos, bus, gate, store } = createRoomFixture(t);
    const url = 'http://127.0.0.1:1234/internal/hooks/codex';
    let token = '';
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
    adapters.register({
      kind: 'codex',
      healthCheck: async () => ({ kind: 'codex', ok: true }),
      cancel: async () => {},
      run: async (ctx) => {
        assert.equal(ctx.callbackUrl, url);
        token = ctx.hookToken;
        notifyStarted();
        await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve()));
      },
    });
    const hub = new RoomHub(repos, bus, gate, store, adapters, url);
    const app = new Hono();
    app.route('/internal/hooks', createHookRoutes(hub));
    app.route('/api/approvals', createApprovalRoutes(repos.approvals, gate));
    const events: AgentEvent[] = [];
    bus.subscribe(room.id, (event) => {
      if (event.type === 'agent_event') events.push(event.event);
    });
    const { task } = hub.dispatchMessage(room.id, { content: '@codex hello', inputArtifactIds: [] });
    const tool = { tool_use_id: 't1', tool_name: 'shell', tool_input: { command: 'pwd' } };
    const send = (eventName: string, payload: object, secret = token) => app.request('/internal/hooks/codex', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-l2y-token': secret },
      body: JSON.stringify({ taskId: task.id, eventName, payload }),
    });
    await started;
    assert.ok(token);
    assert.equal((await send('PreToolUse', tool, '')).status, 401);
    assert.equal((await send('PreToolUse', tool, 'x'.repeat(token.length))).status, 401);
    assert.equal(events.length, 0);
    assert.equal((await send('SessionStart', { session_id: 's1' })).status, 200);
    assert.equal(repos.tasks.getById(task.id)?.externalSessionId, 's1');
    await send('PreToolUse', tool);
    await send('PostToolUse', { ...tool, tool_response: 'done' });
    assert.deepEqual(events, [
      { type: 'session_bound', externalSessionId: 's1' },
      { type: 'tool_start', toolCallId: 't1', toolName: 'shell', input: tool.tool_input },
      { type: 'tool_end', toolCallId: 't1', toolName: 'shell', outputSummary: 'done', isError: false },
    ]);

    for (const approved of [true, false, 'cancel']) {
      const requested = new Promise<ApprovalRequest>((resolve) => {
        const unsubscribe = bus.subscribe(room.id, (event) => {
          if (event.type === 'approval_requested') {
            unsubscribe();
            resolve(event.approval);
          }
        });
      });
      const waiting = send('PermissionRequest', tool);
      const approval = await requested;
      assert.equal(approval.description, 'pwd');
      assert.equal(approval.agent, 'codex');
      assert.equal(repos.tasks.getById(task.id)?.status, 'waiting_approval');
      if (approved === 'cancel') {
        await hub.cancelTask(task.id);
      } else {
        const response = await app.request('/api/approvals/' + approval.id + '/resolve', {
          method: 'POST', body: JSON.stringify({ approved }), headers: { 'content-type': 'application/json' },
        });
        assert.equal(response.status, 200);
      }
      const decision = (await (await waiting).json()).hookSpecificOutput;
      assert.equal(decision.hookEventName, 'PermissionRequest');
      assert.equal(decision.decision.behavior, approved === true ? 'allow' : 'deny');
      assert.equal(repos.approvals.listPending().length, 0);
      if (approved === 'cancel') break;
      assert.equal(repos.tasks.getById(task.id)?.status, 'running');
      const name = approved ? 'Stop' : 'Interrupt';
      await send(name, { last_assistant_message: name + ' summary' });
      assert.equal(repos.tasks.getById(task.id)?.summary, name + ' summary');
      assert.deepEqual(events.at(-1), { type: 'status', status: 'running', detail: 'Codex ' + name });
    }
    assert.equal(repos.tasks.getById(task.id)?.status, 'cancelled');
    assert.equal((await send('PreToolUse', tool)).status, 401);
  });

test('cancel escalates if Codex ignores SIGTERM', { timeout: 6000 }, async (t) => {
  const { ctx, controller } = fixture(t, 'codex');
  let signal: NodeJS.Signals | null = null;
  const adapter = new CodexAdapter((_, _args, opts) => {
    const child = spawn(process.execPath, ['-e', `
      process.on('SIGTERM', () => {});
      require('fs').writeSync(1, JSON.stringify({thread_id:'ready'}) + '\\n');
      setInterval(() => {}, 1000);
    `], opts);
    child.on('exit', (_, exitSignal) => { signal = exitSignal; });
    return child;
  });
  ctx.emit = (event) => {
    if (event.type === 'session_bound') controller.abort();
  };
  await adapter.run(ctx);
  assert.equal(signal, 'SIGKILL');
});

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
