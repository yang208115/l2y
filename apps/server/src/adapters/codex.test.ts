import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import {
  extractToolInputDetail,
  stripCodexDirectives,
  summarizeToolInput,
  type AgentEvent,
  type ApprovalRequest,
  type RoomStreamEvent,
} from '@l2y/shared';
import { ApprovalGate } from '../core/approvals.js';
import { ArtifactStore } from '../core/artifacts.js';
import { RoomEventBus } from '../core/events.js';
import { RoomHub } from '../core/hub.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { createApprovalRoutes } from '../routes/approvals.js';
import { createAgentRoutes } from '../routes/agents.js';
import { createHookRoutes } from '../routes/hooks.js';
import { buildCodexExecArgs, buildCodexHookConfigSnippet, CodexAdapter, resolveCodexSandboxMode } from './codex.js';
import {
  buildCodexReviewArgs,
  discoverCodexCustomPrompts,
  expandCodexPromptTemplate,
  parseCodexCommandInput,
  probeCodexCapabilities,
} from './codex-commands.js';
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
  const base = ['exec', '--json', '-s', 'danger-full-access', '-C', '/work', '-o', 'out'];
  assert.deepEqual(buildCodexExecArgs('/work', 'out', 'go', true), [...base, 'go']);
  assert.deepEqual(buildCodexExecArgs('/work', 'out', 'go', false), [...base, '--skip-git-repo-check', 'go']);
  assert.deepEqual(buildCodexExecArgs('/work', 'out', 'go', false, 'id'),
    ['exec', '-s', 'danger-full-access', 'resume', 'id', '--json', '-o', 'out', 'go']);
  assert.deepEqual(buildCodexExecArgs('/work', 'out', '-x', true), [...base, '--', '-x']);

  assert.deepEqual(
    buildCodexExecArgs('/work', 'out', 'go', true, undefined, 'workspace-write'),
    ['exec', '--json', '-s', 'workspace-write', '-C', '/work', '-o', 'out', 'go'],
  );
  assert.deepEqual(
    buildCodexExecArgs('/work', 'out', 'go', true, undefined, 'read-only'),
    ['exec', '--json', '-s', 'read-only', '-C', '/work', '-o', 'out', 'go'],
  );
  assert.deepEqual(
    buildCodexExecArgs('/work', 'out', 'go', false, 'id', 'workspace-write'),
    ['exec', '-s', 'workspace-write', 'resume', 'id', '--json', '-o', 'out', 'go'],
  );
  assert.deepEqual(
    buildCodexExecArgs('/work', 'out', 'go', false, 'id', 'read-only'),
    ['exec', '-s', 'read-only', 'resume', 'id', '--json', '-o', 'out', 'go'],
  );

  for (const raw of [undefined, '', '0', 'false', 'off', 'danger-full-access', 'unknown']) {
    assert.equal(resolveCodexSandboxMode(raw), 'danger-full-access');
  }
  for (const raw of ['1', 'true', 'on', 'workspace-write', ' WORKSPACE-WRITE ']) {
    assert.equal(resolveCodexSandboxMode(raw), 'workspace-write');
  }
  assert.equal(resolveCodexSandboxMode('read-only'), 'read-only');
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
    assert.deepEqual(args, ['exec', '-s', 'danger-full-access', 'resume', 'sid', '--json', '-o', output, 'check this']);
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

const fakeAppServerScript = String.raw`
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
        return send({ id: msg.id, result: { data: [{ id: 'fast' }, { id: 'other', hidden: true }] } });
      }
      return send({ id: msg.id, result: {
        data: [{ id: 'alias', model: 'smart', displayName: 'Smart', isDefault: true }],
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
    if (msg.id === 2 && msg.method === 'thread/start') {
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
  assert.deepEqual(caps.models, [{ value: 'smart', name: 'Smart' }, { value: 'fast', name: 'fast' }]);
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

test('summarizeToolInput, extractToolInputDetail, and CodexStream format file_change arrays cleanly without [object Object]', () => {
  const rawChanges = [
    { path: 'docs/plugins.md', kind: { type: 'add' }, diff: 'x'.repeat(2500) },
    { path: 'apps/server/src/index.ts', kind: 'update', diff: '+line' },
  ];
  assert.equal(
    summarizeToolInput(rawChanges, 'file_change'),
    'add docs/plugins.md, update apps/server/src/index.ts',
  );
  assert.equal(
    summarizeToolInput({ changes: rawChanges }, 'file_change'),
    'add docs/plugins.md, update apps/server/src/index.ts',
  );
  const detail = extractToolInputDetail(rawChanges, 'file_change');
  assert.ok(detail);
  assert.ok(!detail.includes('[object Object]'));
  assert.match(detail, /<2500 chars>/);

  const events: AgentEvent[] = [];
  const stream = new CodexStream((event) => events.push(event));
  stream.accept({
    type: 'item.started',
    item: { id: 'fc_1', type: 'file_change', changes: [{ path: 'docs/plugins.md', kind: 'add' }] },
  });
  stream.accept({
    type: 'item.completed',
    item: { id: 'fc_1', type: 'file_change', changes: [{ path: 'docs/plugins.md', kind: 'add' }], status: 'completed' },
  });
  stream.accept({
    type: 'item.completed',
    item: {
      id: 'q_async',
      type: 'agent_message',
      text: 'Pick\n- A',
      questions: [{ title: 'Pick', options: ['A', 'B'] }],
    },
  });

  const started = events.find((e) => e.type === 'tool_start');
  assert.ok(started && started.type === 'tool_start');
  assert.equal(summarizeToolInput(started.input, started.toolName), 'add docs/plugins.md');

  const ended = events.find((e) => e.type === 'tool_end');
  assert.ok(ended && ended.type === 'tool_end');
  assert.equal(ended.outputSummary, 'add docs/plugins.md');

  const qEvt = events.find((e) => e.type === 'questions_asked');
  assert.ok(qEvt && qEvt.type === 'questions_asked');
  assert.equal(qEvt.prompt.questions[0].question, 'Pick');
  assert.deepEqual(qEvt.prompt.questions[0].options, ['A', 'B']);
  assert.equal(stream.text, '');
});

test('CodexAdapter app-server transport streams turns, handles async & blocking questions with steer, and cancels via turn/interrupt', { timeout: 8000 }, async (t) => {
  // 1. Full turn with reasoning, commandExecution, fileChange, tokenUsage dedupe, and deltas
  {
    const { ctx, events } = fixture(t, 'codex');
    ctx.artifacts.captureGitDiff = async () => undefined;
    const adapter = new CodexAdapter({
      transport: 'app-server',
      spawnAppServer: (_cmd, _args, opts) =>
        spawn(process.execPath, ['-e', fakeAppServerScript, 'app-turn'], opts),
    });
    await adapter.run(ctx);
    assert.ok(events.some((e) => e.type === 'session_bound' && e.externalSessionId === 'thr-app-1'));
    assert.ok(events.some((e) => e.type === 'reasoning_delta' && e.delta.includes('Inspecting files')));
    const fileStart = events.find((e) => e.type === 'tool_start' && e.toolName === 'file_change');
    assert.ok(fileStart && fileStart.type === 'tool_start');
    assert.equal(summarizeToolInput(fileStart.input, 'file_change'), 'add docs/plugins.md');
    const usageEvents = events.filter((e) => e.type === 'usage_updated');
    assert.equal(usageEvents.length, 1);
    assert.equal(usageEvents[0].type === 'usage_updated' ? usageEvents[0].usage.contextSize : 0, 200000);
    const completed = events.find((e) => e.type === 'completed');
    assert.ok(completed && completed.type === 'completed');
    assert.equal(completed.finalText, 'Done! Created docs/plugins.md');
  }

  // 2. Async request_user_input_async emits questions_asked without duplicate bullet text and steers live turn
  {
    const { ctx, events } = fixture(t, 'codex');
    ctx.artifacts.captureGitDiff = async () => undefined;
    const wireLog = path.join(ctx.task.workspacePath, 'aq-wire.jsonl');
    let adapter!: CodexAdapter;
    const origEmit = ctx.emit;
    ctx.emit = (event) => {
      origEmit(event);
      if (event.type === 'questions_asked') {
        void adapter.steer(ctx.task.id, { prompt: '关于「Pick scope」：UI', inputArtifacts: [] });
      }
    };
    adapter = new CodexAdapter({
      transport: 'app-server',
      spawnAppServer: (_cmd, _args, opts) =>
        spawn(process.execPath, ['-e', fakeAppServerScript, 'app-async-question', wireLog], opts),
    });
    await adapter.run(ctx);
    const qEvt = events.find((e) => e.type === 'questions_asked');
    assert.ok(qEvt && qEvt.type === 'questions_asked');
    assert.equal(qEvt.prompt.questions[0].question, 'Pick scope');
    const completed = events.find((e) => e.type === 'completed');
    assert.ok(completed && completed.type === 'completed');
    assert.equal(completed.finalText, 'Checking options...\n\nGot: 关于「Pick scope」：UI');
    const wire = fs.readFileSync(wireLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(wire.some((m) => m.method === 'turn/steer' && m.params.expectedTurnId === 'turn-aq-1'));
  }

  // 3. Blocking item/tool/requestUserInput waits until adapter.steer maps answer back to Codex labels
  {
    const { ctx, events } = fixture(t, 'codex');
    ctx.artifacts.captureGitDiff = async () => undefined;
    const wireLog = path.join(ctx.task.workspacePath, 'blk-wire.jsonl');
    let adapter!: CodexAdapter;
    const origEmit = ctx.emit;
    ctx.emit = (event) => {
      origEmit(event);
      if (event.type === 'questions_asked') {
        void adapter.steer(ctx.task.id, {
          prompt: '关于「范围：优先做哪块？」：Plugin — 插件系统',
          inputArtifacts: [],
        });
      }
    };
    adapter = new CodexAdapter({
      transport: 'app-server',
      spawnAppServer: (_cmd, _args, opts) =>
        spawn(process.execPath, ['-e', fakeAppServerScript, 'app-blocking-question', wireLog], opts),
    });
    await adapter.run(ctx);
    const completed = events.find((e) => e.type === 'completed');
    assert.ok(completed && completed.type === 'completed');
    assert.match(completed.finalText, /Picked: Plugin/);
    const wire = fs.readFileSync(wireLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const reply = wire.find((m) => m.id === 99 && m.result);
    assert.deepEqual(reply?.result?.answers, { scope: { answers: ['Plugin'] } });
  }

  // 4. Resuming existing session uses thread/resume and cancel sends turn/interrupt
  {
    const { ctx } = fixture(t, 'codex');
    ctx.artifacts.captureGitDiff = async () => undefined;
    ctx.task.externalSessionId = 'thr-old-1';
    const wireLog = path.join(ctx.task.workspacePath, 'rc-wire.jsonl');
    const adapter = new CodexAdapter({
      transport: 'app-server',
      spawnAppServer: (_cmd, _args, opts) =>
        spawn(process.execPath, ['-e', fakeAppServerScript, 'app-resume-cancel', wireLog], opts),
    });
    const runPromise = adapter.run(ctx);
    while (!fs.existsSync(wireLog) || !fs.readFileSync(wireLog, 'utf8').includes('turn/start')) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await adapter.cancel(ctx.task.id);
    await runPromise;
    const wire = fs.readFileSync(wireLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(wire.some((m) => m.method === 'thread/resume' && m.params.threadId === 'thr-old-1'));
    assert.ok(wire.some((m) => m.method === 'turn/interrupt' && m.params.turnId === 'turn-rc-1'));
  }
});

test('RoomHub live QuestionCard flow steers active Codex app-server turn cleanly', { timeout: 8000 }, async (t) => {
  const { adapters, room, repos, bus, gate, store } = createRoomFixture(t);
  store.captureGitDiff = async () => undefined;
  adapters.register(
    new CodexAdapter({
      transport: 'app-server',
      spawnAppServer: (_cmd, _args, opts) =>
        spawn(process.execPath, ['-e', fakeAppServerScript, 'app-blocking-question'], opts),
    }),
  );

  const hub = new RoomHub(repos, bus, gate, store, adapters);

  const events: RoomStreamEvent[] = [];
  let sawQuestionEvent = false;
  let activeTaskId = '';
  bus.subscribe(room.id, (evt) => {
    events.push(evt);
    if (evt.type === 'agent_event' && evt.event.type === 'questions_asked') {
      sawQuestionEvent = true;
    }
  });
  t.after(async () => {
    if (activeTaskId) {
      await hub.cancelTask(activeTaskId).catch(() => {});
    }
  });

  const dispatched = hub.dispatchMessage(room.id, {
    content: '@codex 帮我评估',
    targetAgent: 'codex',
    inputArtifactIds: [],
  });
  activeTaskId = dispatched.task.id;

  while (!sawQuestionEvent || !hub.getDraft(room.id)?.questions?.questions.length) {
    await new Promise((r) => setTimeout(r, 10));
  }

  const enqueued = hub.enqueueMessage(room.id, {
    content: '关于「范围：优先做哪块？」：Plugin — 插件系统',
    targetAgent: 'codex',
    inputArtifactIds: [],
  });
  assert.equal(enqueued.queued, true);
  if (enqueued.queued) {
    const sent = await hub.sendQueuedMessageNow(room.id, enqueued.queuedMessage.id);
    assert.equal(sent.mode, 'steered');
  }

  while (!events.some((e) => e.type === 'task_updated' && e.task.status === 'completed')) {
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.equal(hub.getDraft(room.id), undefined);
  const msgs = repos.messages.listByRoom(room.id);
  assert.equal(msgs.length, 4);
  assert.equal(msgs[0].senderType, 'user');
  assert.equal(msgs[1].senderType, 'codex');
  assert.equal(msgs[1].questions?.questions[0]?.question, '范围：优先做哪块？');
  assert.equal(msgs[2].senderType, 'user');
  assert.match(msgs[2].content, /Plugin/);
  assert.equal(msgs[3].senderType, 'codex');
  assert.match(msgs[3].content, /Picked: Plugin/);
});
