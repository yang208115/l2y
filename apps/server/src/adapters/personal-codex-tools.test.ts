import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { ArtifactStore } from '../core/artifacts.js';
import { RoomEventBus } from '../core/events.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import {
  MemorySecretBackend,
  SIWC_DIRECT_SCOPE,
  SiwcAuthManager,
  SiwcCredentialStore,
} from '../siwc/index.js';
import { PersonalAgentAdapter } from './personal.js';
import { fixture } from './test-support.js';
import {
  makePersonalPng,
  readReqBody,
  setup,
  startPersonalMockServer,
  toolModel,
} from './personal.test-helpers.js';

test('web_search, web_fetch, and generate_image are gated exclusively by siwc.isCodexReadySync', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-codex-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new SiwcCredentialStore({ directory: dir, backend: new MemorySecretBackend() });
  const siwc = new SiwcAuthManager({ store });

  const captureTools = async (withSiwc: SiwcAuthManager | undefined): Promise<string[]> => {
    const { ctx } = setup(t, ['read_file', 'web_search', 'web_fetch', 'generate_image']);
    let mountedTools: string[] = [];
    await new PersonalAgentAdapter({
      siwc: withSiwc,
      resolveModel: () => new MockLanguageModelV4(),
      streamText: (opts) => {
        mountedTools = Object.keys((opts.tools as Record<string, unknown> | undefined) ?? {});
        return {
          fullStream: (async function* () {
            yield { type: 'text-delta', id: 'm', text: 'ok' };
          })(),
        };
      },
    }).run(ctx);
    return mountedTools;
  };

  // No SIWC instance -> not mounted
  const noSiwcTools = await captureTools(undefined);
  assert.equal(noSiwcTools.includes('read_file'), true);
  assert.equal(noSiwcTools.includes('web_search'), false);
  assert.equal(noSiwcTools.includes('web_fetch'), false);
  assert.equal(noSiwcTools.includes('generate_image'), false);

  // Legacy SIWC profile -> not mounted
  await store.update((prev) => ({
    ...prev,
    activeProfileId: 'p-siwc',
    profiles: [
      {
        profileId: 'p-siwc',
        label: 'SIWC',
        authMode: 'siwc',
        accountId: null,
        issuer: 'https://auth.openai.com',
        subject: 'u-siwc',
        email: 'siwc@example.com',
        name: 'SIWC',
        clientId: 'client-siwc',
        needsReauth: false,
        lastAuthError: null,
        tokens: {
          accessToken: 'at-siwc',
          refreshToken: null,
          idToken: null,
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          scopes: ['openid', SIWC_DIRECT_SCOPE],
          savedAt: new Date().toISOString(),
        },
      },
    ],
  }));
  const legacyTools = await captureTools(siwc);
  assert.equal(legacyTools.includes('web_search'), false);
  assert.equal(legacyTools.includes('web_fetch'), false);
  assert.equal(legacyTools.includes('generate_image'), false);

  // Codex profile -> mounted regardless of persona.provider
  await store.update((prev) => ({
    ...prev,
    activeProfileId: 'p-codex',
    profiles: [
      {
        profileId: 'p-codex',
        label: 'Codex',
        authMode: 'codex',
        accountId: 'acct-gate',
        issuer: 'https://auth.openai.com',
        subject: 'u-codex',
        email: 'codex@example.com',
        name: 'Codex',
        clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
        needsReauth: false,
        lastAuthError: null,
        tokens: {
          accessToken: 'at-codex',
          refreshToken: null,
          idToken: null,
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          scopes: ['openid', 'offline_access'],
          savedAt: new Date().toISOString(),
        },
      },
    ],
  }));
  const codexTools = await captureTools(siwc);
  assert.equal(codexTools.includes('web_search'), true);
  assert.equal(codexTools.includes('web_fetch'), true);
  assert.equal(codexTools.includes('generate_image'), true);
});

test('generate_image saves generated_image artifact and enforces room artifact & workspace reference boundaries', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-genimg-test-'));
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
  const room = repos.rooms.create({ title: 'Image Room' }, 'default-personal');
  const otherRoom = repos.rooms.create({ title: 'Other Room' }, 'default-personal');

  const refPng = makePersonalPng(16, 16);
  const outPng = makePersonalPng(32, 32);

  const roomArt = store.saveBuffer({
    roomId: room.id,
    taskId: 'user-upload',
    producer: 'user',
    type: 'uploaded_file',
    title: 'room-ref.png',
    summary: 'image/png · 32 B',
    mimeType: 'image/png',
    originalFilename: 'room-ref.png',
    data: refPng,
  });
  const otherArt = store.saveBuffer({
    roomId: otherRoom.id,
    taskId: 'user-upload',
    producer: 'user',
    type: 'uploaded_file',
    title: 'secret-other.png',
    summary: 'image/png · 32 B',
    mimeType: 'image/png',
    originalFilename: 'secret-other.png',
    data: refPng,
  });

  let editsJsonHits = 0;
  let generationsHits = 0;
  const baseUrl = await startPersonalMockServer(t, async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/backend-api/codex/images/generations' && req.method === 'POST') {
      generationsHits += 1;
      await readReqBody(req);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ model: 'gpt-image-2', data: [{ b64_json: outPng.toString('base64') }] }));
      return;
    }
    if (reqUrl.pathname === '/backend-api/codex/images/edits' && req.method === 'POST') {
      editsJsonHits += 1;
      const bodyJson = JSON.parse((await readReqBody(req)).toString('utf8')) as { images?: unknown[] };
      assert.ok(Array.isArray(bodyJson.images) && bodyJson.images.length === 2);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ model: 'gpt-image-2', data: [{ b64_json: outPng.toString('base64') }] }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const credDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-genimg-cred-'));
  t.after(() => fs.rmSync(credDir, { recursive: true, force: true }));
  const credStore = new SiwcCredentialStore({ directory: credDir, backend: new MemorySecretBackend() });
  await credStore.update((prev) => ({
    ...prev,
    activeProfileId: 'p-codex',
    profiles: [
      {
        profileId: 'p-codex',
        label: 'Img',
        authMode: 'codex',
        accountId: 'acct-img-tool',
        issuer: 'https://auth.openai.com',
        subject: 'u',
        email: 'img@example.com',
        name: 'Img',
        clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
        needsReauth: false,
        lastAuthError: null,
        tokens: {
          accessToken: 'at-img-tool',
          refreshToken: null,
          idToken: null,
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          scopes: ['openid', 'offline_access'],
          savedAt: new Date().toISOString(),
        },
      },
    ],
  }));
  const siwc = new SiwcAuthManager({
    store: credStore,
    endpoints: { codexBackendBaseUrl: `${baseUrl}/backend-api` },
  });

  // 1. Fresh image generation saves artifact + emits artifact_created
  {
    const { ctx, events } = setup(t, ['generate_image']);
    ctx.task.roomId = room.id;
    ctx.artifacts = store;
    await new PersonalAgentAdapter({
      siwc,
      artifactsRepo: repos.artifacts,
      resolveModel: () => toolModel('generate_image', { prompt: 'draw a neon cat' }),
    }).run(ctx);
    assert.equal(generationsHits, 1);
    const toolEnd = events.find((e) => e.type === 'tool_end');
    assert.equal(toolEnd?.isError, false);
    const created = events.find((e) => e.type === 'artifact_created');
    assert.ok(created && created.type === 'artifact_created');
    assert.equal(created.artifact.type, 'generated_image');
    assert.equal(created.artifact.mimeType, 'image/png');
  }

  // 2. Editing with valid room artifactId + workspace filePath hits /edits
  {
    const { ctx, events, workspacePath } = setup(t, ['generate_image']);
    ctx.task.roomId = room.id;
    ctx.artifacts = store;
    fs.writeFileSync(path.join(workspacePath, 'local-ref.png'), refPng);
    await new PersonalAgentAdapter({
      siwc,
      artifactsRepo: repos.artifacts,
      resolveModel: () =>
        toolModel('generate_image', {
          prompt: 'blend both',
          referenceImages: [{ artifactId: roomArt.id }, { filePath: 'local-ref.png' }],
        }),
    }).run(ctx);
    assert.equal(editsJsonHits, 1);
    const toolEnd = events.find((e) => e.type === 'tool_end');
    assert.equal(toolEnd?.isError, false);
  }

  // 3. Cross-room artifactId is rejected
  {
    const { ctx, events } = setup(t, ['generate_image']);
    ctx.task.roomId = room.id;
    ctx.artifacts = store;
    await new PersonalAgentAdapter({
      siwc,
      artifactsRepo: repos.artifacts,
      resolveModel: () =>
        toolModel('generate_image', {
          prompt: 'steal cross-room ref',
          referenceImages: [{ artifactId: otherArt.id }],
        }),
    }).run(ctx);
    const toolEnd = events.find((e) => e.type === 'tool_end');
    assert.equal(toolEnd?.isError, true);
    assert.match(toolEnd!.outputSummary, /找不到指定参考图产物|artifact/);
  }

  // 4. Escaping symlink filePath is rejected
  {
    const { ctx, events, workspacePath } = setup(t, ['generate_image']);
    ctx.task.roomId = room.id;
    ctx.artifacts = store;
    const outsideDir = fixture(t, 'personal').workspacePath;
    fs.writeFileSync(path.join(outsideDir, 'outside.png'), refPng);
    fs.symlinkSync(outsideDir, path.join(workspacePath, 'escape-dir'), 'dir');
    await new PersonalAgentAdapter({
      siwc,
      artifactsRepo: repos.artifacts,
      resolveModel: () =>
        toolModel('generate_image', {
          prompt: 'steal outside symlink',
          referenceImages: [{ filePath: 'escape-dir/outside.png' }],
        }),
    }).run(ctx);
    const toolEnd = events.find((e) => e.type === 'tool_end');
    assert.equal(toolEnd?.isError, true);
    assert.match(toolEnd!.outputSummary, /workspace boundary/);
  }
});

test('chatgpt-oauth routes Codex profiles to /codex/responses with required Codex headers and instructions', async (t) => {
  let capturedHeaders: Record<string, string | string[] | undefined> = {};
  let capturedBody: Record<string, unknown> = {};
  const baseUrl = await startPersonalMockServer(t, async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/backend-api/codex/responses' && req.method === 'POST') {
      capturedHeaders = req.headers;
      capturedBody = JSON.parse((await readReqBody(req)).toString('utf8')) as Record<string, unknown>;
      res.setHeader('Content-Type', 'text/event-stream');
      const sse = [
        `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_c1', created_at: 1, model: 'gpt-5.4' } })}\n\n`,
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } })}\n\n`,
        `event: response.content_part.added\ndata: ${JSON.stringify({ type: 'response.content_part.added', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } })}\n\n`,
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'Hello from Codex' })}\n\n`,
        `event: response.output_text.done\ndata: ${JSON.stringify({ type: 'response.output_text.done', item_id: 'msg_1', output_index: 0, content_index: 0, text: 'Hello from Codex' })}\n\n`,
        `event: response.content_part.done\ndata: ${JSON.stringify({ type: 'response.content_part.done', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: 'Hello from Codex' } })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Hello from Codex' }] } })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_c1', status: 'completed', incomplete_details: null, usage: { input_tokens: 5, output_tokens: 3 } } })}\n\n`,
      ].join('');
      res.end(sse);
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const { ctx, persona, events } = setup(t);
  persona.provider = 'chatgpt-oauth';
  persona.model = 'gpt-5.4';

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-codex-stream-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new SiwcCredentialStore({ directory: dir, backend: new MemorySecretBackend() });
  await store.update((prev) => ({
    ...prev,
    activeProfileId: 'p-codex',
    profiles: [
      {
        profileId: 'p-codex',
        label: 'Stream User',
        authMode: 'codex',
        accountId: 'acct-stream-42',
        issuer: 'https://auth.openai.com',
        subject: 'u-stream',
        email: 'stream@example.com',
        name: 'Stream User',
        clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
        needsReauth: false,
        lastAuthError: null,
        tokens: {
          accessToken: 'at-stream-42',
          refreshToken: null,
          idToken: null,
          tokenType: 'Bearer',
          expiresAt: Date.now() + 3600_000,
          scopes: ['openid', 'offline_access'],
          savedAt: new Date().toISOString(),
        },
      },
    ],
  }));

  const siwc = new SiwcAuthManager({
    store,
    endpoints: { codexBackendBaseUrl: `${baseUrl}/backend-api` },
  });

  await new PersonalAgentAdapter({ siwc }).run(ctx);

  assert.equal(capturedHeaders['chatgpt-account-id'], 'acct-stream-42');
  assert.equal(capturedHeaders.originator, 'pi');
  assert.equal(capturedHeaders['openai-beta'], 'responses=experimental');
  assert.equal(typeof capturedBody.instructions, 'string');
  assert.equal(capturedBody.store, false);
  assert.equal(capturedBody.stream, true);
  assert.deepEqual(events, [
    { type: 'text_delta', delta: 'Hello from Codex' },
    {
      type: 'usage_updated',
      usage: {
        inputTokens: 5,
        outputTokens: 3,
        totalTokens: 8,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        contextUsed: 8,
      },
    },
    { type: 'completed', finalText: 'Hello from Codex' },
  ]);
});

test('PersonalAgentAdapter accumulates multi-step and custom subagent token usage without overwriting parent contextUsed', async (t) => {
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
  const subAgent = repos.customAgents.create({
    slug: 'reviewer',
    name: 'Reviewer',
    description: 'Reviews code',
    systemPrompt: 'Review carefully.',
    enabledTools: [],
  });

  const { ctx, events } = setup(t, ['delegate_agent']);
  ctx.persona!.enabledAgentIds = [subAgent.id];

  const parentModel = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          {
            type: 'tool-call',
            toolName: 'delegate_agent',
            toolCallId: 'del-1',
            input: JSON.stringify({ agent: 'reviewer', task: 'check src' }),
          },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
            usage: {
              inputTokens: { total: 40, noCache: 30, cacheRead: 10, cacheWrite: 0 },
              outputTokens: { total: 15, text: 10, reasoning: 5 },
            },
          },
        ]),
      },
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'm-final' },
          { type: 'text-delta', id: 'm-final', delta: 'all good' },
          { type: 'text-end', id: 'm-final' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 60, noCache: 40, cacheRead: 20, cacheWrite: 0 },
              outputTokens: { total: 20, text: 12, reasoning: 8 },
            },
          },
        ]),
      },
    ],
  });

  const subModel = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 's-1' },
          { type: 'text-delta', id: 's-1', delta: 'looks clean' },
          { type: 'text-end', id: 's-1' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 500, noCache: 450, cacheRead: 50, cacheWrite: 0 },
              outputTokens: { total: 100, text: 80, reasoning: 20 },
            },
          },
        ]),
      },
    ],
  });

  let callCount = 0;
  await new PersonalAgentAdapter({
    customAgents: repos.customAgents,
    resolveModel: (selected) => {
      callCount++;
      if (selected?.id === `custom:${subAgent.id}`) return subModel;
      return parentModel;
    },
  }).run(ctx);

  assert.equal(callCount, 2);
  const usageEvents = events.filter(
    (e): e is Extract<typeof e, { type: 'usage_updated' }> => e.type === 'usage_updated',
  );
  assert.equal(usageEvents.length, 3);
  assert.deepEqual(usageEvents[0].usage, {
    inputTokens: 500,
    outputTokens: 100,
    totalTokens: 600,
    cachedInputTokens: 50,
    cacheWriteTokens: 0,
    reasoningTokens: 20,
  });
  assert.equal('contextUsed' in usageEvents[0].usage, false);
  assert.deepEqual(usageEvents[1].usage, {
    inputTokens: 540,
    outputTokens: 115,
    totalTokens: 655,
    cachedInputTokens: 60,
    cacheWriteTokens: 0,
    reasoningTokens: 25,
    contextUsed: 55,
  });
  assert.deepEqual(usageEvents[2].usage, {
    inputTokens: 600,
    outputTokens: 135,
    totalTokens: 735,
    cachedInputTokens: 80,
    cacheWriteTokens: 0,
    reasoningTokens: 33,
    contextUsed: 80,
  });
});
