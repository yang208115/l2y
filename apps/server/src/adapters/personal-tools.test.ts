import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test';
import { ArtifactStore } from '../core/artifacts.js';
import { RoomEventBus } from '../core/events.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { PersonalAgentAdapter } from './personal.js';
import { buildPersonalModelMessages } from './prompt-builder.js';
import { setup, toolModel } from './personal.test-helpers.js';

test('edit_file shows diff preview, validates matches before prompting, and handles replaceAll', async (t) => {
  const { ctx, events, workspacePath } = setup(t, ['edit_file']);
  const filePath = path.join(workspacePath, 'sample.txt');
  fs.writeFileSync(filePath, 'alpha\nbeta\nbeta\ngamma\n');

  // 0 matches -> fails fast without prompting for approval
  const denyPrompt = t.mock.fn<typeof ctx.requestApproval>(async () => true);
  ctx.requestApproval = denyPrompt;
  await new PersonalAgentAdapter({
    resolveModel: () => toolModel('edit_file', { path: 'sample.txt', oldText: 'missing', newText: 'x' }),
  }).run(ctx);
  assert.equal(denyPrompt.mock.callCount(), 0);
  const notFoundEnd = events.find((e) => e.type === 'tool_end');
  assert.equal(notFoundEnd?.isError, true);
  assert.match(notFoundEnd!.outputSummary, /oldText not found/);

  // Ambiguous match without replaceAll -> fails fast without prompting
  events.length = 0;
  await new PersonalAgentAdapter({
    resolveModel: () => toolModel('edit_file', { path: 'sample.txt', oldText: 'beta', newText: 'BETA' }),
  }).run(ctx);
  assert.equal(denyPrompt.mock.callCount(), 0);
  const ambigEnd = events.find((e) => e.type === 'tool_end');
  assert.equal(ambigEnd?.isError, true);
  assert.match(ambigEnd!.outputSummary, /Found 2 matches/);

  // Approved edit with replaceAll=true -> shows diff in approval payload and edits file
  events.length = 0;
  const approve = t.mock.fn<typeof ctx.requestApproval>(async () => true);
  ctx.requestApproval = approve;
  await new PersonalAgentAdapter({
    resolveModel: () =>
      toolModel('edit_file', { path: 'sample.txt', oldText: 'beta', newText: 'BETA', replaceAll: true }),
  }).run(ctx);
  assert.equal(approve.mock.callCount(), 1);
  const req = approve.mock.calls[0].arguments[0];
  assert.equal(req.toolName, 'edit_file');
  assert.match(String(req.payload.diff), /-beta\n-beta\n\+BETA\n\+BETA/);
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'alpha\nBETA\nBETA\ngamma\n');
  assert.equal(events.some((e) => e.type === 'artifact_created'), true);

  // Denied edit leaves file untouched
  events.length = 0;
  ctx.requestApproval = async () => false;
  await new PersonalAgentAdapter({
    resolveModel: () => toolModel('edit_file', { path: 'sample.txt', oldText: 'alpha', newText: 'ALPHA' }),
  }).run(ctx);
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'alpha\nBETA\nBETA\ngamma\n');
  const deniedEnd = events.find((e) => e.type === 'tool_end');
  assert.equal(deniedEnd?.isError, true);
  assert.match(deniedEnd!.outputSummary, /denied by user/);
});

test('read_file line ranges, binary guard, find_files, search_text, and git_status_diff work reliably', async (t) => {
  const { ctx, events, workspacePath } = setup(t, [
    'read_file',
    'find_files',
    'search_text',
    'git_status_diff',
  ]);
  fs.mkdirSync(path.join(workspacePath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspacePath, 'src', 'a.ts'), 'line1\nTargetToken\nline3\nline4\n');
  fs.writeFileSync(path.join(workspacePath, 'src', 'b.md'), 'hello targettoken\n');
  fs.writeFileSync(path.join(workspacePath, 'bin.dat'), Buffer.from([0x01, 0x00, 0x02]));

  // Line range read
  await new PersonalAgentAdapter({
    resolveModel: () => toolModel('read_file', { path: 'src/a.ts', startLine: 2, endLine: 3 }),
  }).run(ctx);
  const readEnd = events.find((e) => e.type === 'tool_end');
  assert.equal(readEnd?.isError, false);
  assert.match(readEnd!.outputSummary, /\[src\/a\.ts\] lines 2-3 of 5\n2: TargetToken\n3: line3/);

  // Binary file rejected cleanly
  events.length = 0;
  await new PersonalAgentAdapter({
    resolveModel: () => toolModel('read_file', { path: 'bin.dat' }),
  }).run(ctx);
  assert.equal(events.find((e) => e.type === 'tool_end')?.isError, true);

  // find_files glob
  events.length = 0;
  await new PersonalAgentAdapter({
    resolveModel: () => toolModel('find_files', { pattern: '*.ts' }),
  }).run(ctx);
  assert.equal(events.find((e) => e.type === 'tool_end')?.outputSummary, 'src/a.ts');

  // search_text regex + case-insensitive + filePattern
  events.length = 0;
  await new PersonalAgentAdapter({
    resolveModel: () =>
      toolModel('search_text', {
        query: 'target\\w+',
        isRegex: true,
        caseSensitive: false,
        filePattern: '*.md',
      }),
  }).run(ctx);
  assert.equal(events.find((e) => e.type === 'tool_end')?.outputSummary, 'src/b.md:1: hello targettoken');

  // git_status_diff on non-git workspace degrades gracefully
  events.length = 0;
  await new PersonalAgentAdapter({
    resolveModel: () => toolModel('git_status_diff', {}),
  }).run(ctx);
  const nonGit = events.find((e) => e.type === 'tool_end');
  assert.equal(nonGit?.isError, false);
  assert.match(nonGit!.outputSummary, /not a Git repository/);

  // git_status_diff staged diff inside git repo
  execFileSync('git', ['init', '-q'], { cwd: workspacePath });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: workspacePath });
  execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: workspacePath });
  execFileSync('git', ['add', 'src/a.ts'], { cwd: workspacePath });
  events.length = 0;
  await new PersonalAgentAdapter({
    resolveModel: () => toolModel('git_status_diff', { staged: true, statOnly: true }),
  }).run(ctx);
  const stagedOut = events.find((e) => e.type === 'tool_end');
  assert.equal(stagedOut?.isError, false);
  assert.match(stagedOut!.outputSummary, /src\/a\.ts/);
});

test('run_command preserves non-zero exit output and creates command_log artifact on large output', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-cmd-test-'));
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const config = {
    dataDir,
    artifactsDir,
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test',
    defaultProvider: 'openai' as const,
  };
  const db = initDatabase(config);
  t.after(() => db.close());
  const repos = createRepositories(db);
  const bus = new RoomEventBus();
  const store = new ArtifactStore(config, repos.artifacts, bus);
  repos.rooms.create({ title: 'CmdRoom' }, 'default-personal');

  const { ctx, events } = setup(t, ['run_command']);
  ctx.task.roomId = repos.rooms.list()[0].id;
  ctx.artifacts = store;
  ctx.requestApproval = async () => true;

  // Non-zero exit code preserves STDOUT, STDERR, and EXIT_CODE
  await new PersonalAgentAdapter({
    resolveModel: () =>
      toolModel('run_command', {
        command: `${JSON.stringify(process.execPath)} -e "console.log('out-msg'); console.error('err-msg'); process.exit(2);"`,
      }),
  }).run(ctx);
  const nonZeroEnd = events.find((e) => e.type === 'tool_end');
  assert.equal(nonZeroEnd?.isError, false);
  assert.match(nonZeroEnd!.outputSummary, /EXIT_CODE: 2/);
  assert.match(nonZeroEnd!.outputSummary, /out-msg/);
  assert.match(nonZeroEnd!.outputSummary, /err-msg/);

  // > 4 KiB output saves a command_log artifact
  events.length = 0;
  await new PersonalAgentAdapter({
    resolveModel: () =>
      toolModel('run_command', {
        command: `${JSON.stringify(process.execPath)} -e "console.log('X'.repeat(5000));"`,
      }),
  }).run(ctx);
  const cmdArtifactEvt = events.find(
    (e) => e.type === 'artifact_created' && e.artifact.type === 'command_log',
  );
  assert.ok(cmdArtifactEvt && cmdArtifactEvt.type === 'artifact_created');
  assert.match(store.readContent(cmdArtifactEvt.artifact), /X{100}/);
});

test('ask_question emits questions_asked and halts the tool loop without another model step', async (t) => {
  const { ctx, events } = setup(t, ['ask_question']);
  const finish = (unified: 'tool-calls' | 'stop') => ({
    type: 'finish' as const,
    finishReason: { unified, raw: unified },
    usage: {
      inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
  });
  const model = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          {
            type: 'tool-call',
            toolName: 'ask_question',
            toolCallId: 'q-call-1',
            input: JSON.stringify({
              questions: [
                {
                  question: 'Which style do you prefer?',
                  options: ['(Recommended) Clean', 'Verbose'],
                  isMultiSelect: false,
                },
              ],
            }),
          },
          finish('tool-calls'),
        ]),
      },
      // Would fail or emit extra text if stopWhen did not stop after ask_question
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'm2' },
          { type: 'text-delta', id: 'm2', delta: 'SHOULD_NOT_RUN' },
          { type: 'text-end', id: 'm2' },
          finish('stop'),
        ]),
      },
    ],
  });

  await new PersonalAgentAdapter({ resolveModel: () => model }).run(ctx);
  assert.equal(model.doStreamCalls.length, 1);
  const qEvent = events.find((e) => e.type === 'questions_asked');
  assert.ok(qEvent && qEvent.type === 'questions_asked');
  assert.equal(qEvent.prompt.toolCallId, 'q-call-1');
  assert.equal(qEvent.prompt.questions[0].question, 'Which style do you prefer?');
  assert.equal(events.some((e) => e.type === 'text_delta' && e.delta.includes('SHOULD_NOT_RUN')), false);
});

test('memory tools auto-run without approval, isolate workspaces, and inject into instructions', async (t) => {
  const db = initDatabase({
    dataDir: os.tmpdir(),
    artifactsDir: os.tmpdir(),
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test',
    defaultProvider: 'openai',
  });
  t.after(() => db.close());
  const repos = createRepositories(db);

  const { ctx, events, workspacePath } = setup(t, ['remember', 'recall_memory', 'forget_memory']);
  const otherWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-other-ws-'));
  t.after(() => fs.rmSync(otherWorkspace, { recursive: true, force: true }));

  repos.memories.upsert({
    scope: 'workspace',
    workspacePath: otherWorkspace,
    category: 'project',
    key: 'secret-other',
    content: 'OTHER_WORKSPACE_ONLY',
    pinned: true,
    source: 'user',
  });
  const approve = t.mock.fn(async () => false);
  ctx.requestApproval = approve;

  const adapter = new PersonalAgentAdapter({
    memories: repos.memories,
    resolveModel: () =>
      toolModel('remember', {
        scope: 'workspace',
        category: 'preference',
        key: 'test-cmd',
        content: 'Use pnpm test',
        pinned: true,
      }),
  });
  await adapter.run(ctx);
  assert.equal(approve.mock.callCount(), 0);
  assert.equal(events.find((e) => e.type === 'tool_end')?.isError, false);

  // Subsequent turn injects matching global/workspace memory, but NOT otherWorkspace memory
  let capturedInstructions = '';
  const recallAdapter = new PersonalAgentAdapter({
    memories: repos.memories,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => {
      capturedInstructions = String(opts.instructions);
      return {
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'm', text: 'ok' };
        })(),
      };
    },
  });
  await recallAdapter.run(ctx);
  assert.match(capturedInstructions, /\[Personal Memory/);
  assert.match(capturedInstructions, /Use pnpm test/);
  assert.doesNotMatch(capturedInstructions, /OTHER_WORKSPACE_ONLY/);

  // In unbound chat mode, workspace tools are stripped while always-scoped tools stay available
  ctx.task.workspacePath = '';
  const unboundToolsSetup = setup(t, [
    'read_file',
    'edit_file',
    'run_command',
    'ask_question',
    'remember',
    'recall_memory',
    'forget_memory',
  ]);
  unboundToolsSetup.ctx.task.workspacePath = '';
  let seenToolNames: string[] = [];
  await new PersonalAgentAdapter({
    memories: repos.memories,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: (opts) => {
      seenToolNames = Object.keys(opts.tools ?? {}).sort();
      return {
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'm', text: 'chat' };
        })(),
      };
    },
  }).run(unboundToolsSetup.ctx);
  assert.deepEqual(seenToolNames, ['ask_question', 'forget_memory', 'recall_memory', 'remember']);
  assert.ok(workspacePath);
});

test('buildPersonalModelMessages attaches image/PDF artifacts as multimodal parts without binary text excerpts', (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-media-test-'));
  const artifactsDir = path.join(dataDir, 'artifacts');
  fs.mkdirSync(artifactsDir, { recursive: true });
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const config = {
    dataDir,
    artifactsDir,
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 4321,
    defaultModel: 'test',
    defaultProvider: 'openai' as const,
  };
  const db = initDatabase(config);
  t.after(() => db.close());
  const repos = createRepositories(db);
  const store = new ArtifactStore(config, repos.artifacts, new RoomEventBus());
  const room = repos.rooms.create({ title: 'Media' }, 'default-personal');

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const imageArt = store.saveBuffer({
    roomId: room.id,
    taskId: 'user-upload',
    producer: 'user',
    type: 'uploaded_file',
    title: 'screen.png',
    summary: 'image/png · 8 B',
    mimeType: 'image/png',
    originalFilename: 'screen.png',
    data: pngBytes,
  });
  const textArt = store.saveBuffer({
    roomId: room.id,
    taskId: 'user-upload',
    producer: 'user',
    type: 'uploaded_file',
    title: 'snippet.ts',
    summary: 'text/plain · 11 B',
    mimeType: 'text/plain',
    originalFilename: 'snippet.ts',
    data: Buffer.from('const x=1;\n', 'utf8'),
  });

  const { ctx } = setup(t);
  ctx.artifacts = store;
  ctx.inputArtifacts = [imageArt, textArt];
  const messages = buildPersonalModelMessages(ctx);
  const last = messages.at(-1)!;
  assert.equal(last.role, 'user');
  assert.ok(Array.isArray(last.content));
  assert.equal(last.content.length, 2);
  const textPart = last.content[0] as { type: string; text: string };
  const imagePart = last.content[1] as { type: string; image: Buffer; mediaType: string };
  assert.equal(textPart.type, 'text');
  assert.match(textPart.text, /"binary": true/);
  assert.match(textPart.text, /const x=1;/);
  assert.equal(imagePart.type, 'image');
  assert.equal(imagePart.mediaType, 'image/png');
  assert.deepEqual(imagePart.image, pngBytes);

  // Text-only artifacts keep plain string content for backwards compatibility
  ctx.inputArtifacts = [textArt];
  const textOnly = buildPersonalModelMessages(ctx).at(-1)!;
  assert.equal(typeof textOnly.content, 'string');
});

test('run_command emits incremental tool_output events before tool_end', async (t) => {
  const { ctx, events } = setup(t, ['run_command']);
  ctx.requestApproval = async () => true;

  await new PersonalAgentAdapter({
    resolveModel: () =>
      toolModel('run_command', {
        command: `${JSON.stringify(process.execPath)} -e "console.log('line-1'); setTimeout(() => { console.log('line-2'); }, 250);"`,
      }),
  }).run(ctx);

  const startIdx = events.findIndex((e) => e.type === 'tool_start');
  const outputIndices = events
    .map((e, i) => (e.type === 'tool_output' ? i : -1))
    .filter((i) => i >= 0);
  const endIdx = events.findIndex((e) => e.type === 'tool_end');

  assert.ok(startIdx >= 0);
  assert.ok(outputIndices.length >= 1, 'expected at least one incremental tool_output event');
  assert.ok(outputIndices[0] > startIdx && outputIndices.at(-1)! < endIdx);

  const combinedStream = events
    .filter((e): e is Extract<typeof e, { type: 'tool_output' }> => e.type === 'tool_output')
    .map((e) => e.output)
    .join('');
  assert.match(combinedStream, /line-1/);
  assert.match(combinedStream, /line-2/);
});
