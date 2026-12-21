import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { ApprovalGate } from '../core/approvals.js';
import { ArtifactStore } from '../core/artifacts.js';
import { RoomEventBus } from '../core/events.js';
import { RoomHub } from '../core/hub.js';
import { createRepositories } from '../db/repos.js';
import { initDatabase } from '../db/sqlite.js';
import { PersonalAgentAdapter } from './personal.js';
import { AdapterRegistry } from './types.js';
import {
  makeCodexAuthManager,
  readReqBody,
  setup,
  startPersonalMockServer,
} from './personal.test-helpers.js';

test('chatgpt-oauth automatically retries real mid-stream UND_ERR_SOCKET disconnects, suppresses continuation reasoning, deduplicates overlap, and finishes seamlessly', async (t) => {
  const capturedRequests: Array<Record<string, unknown>> = [];
  let attempt = 0;

  const baseUrl = await startPersonalMockServer(t, async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/backend-api/codex/responses' && req.method === 'POST') {
      attempt += 1;
      const body = JSON.parse((await readReqBody(req)).toString('utf8')) as Record<string, unknown>;
      capturedRequests.push(body);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      });

      if (attempt === 1) {
        const partial = '我建议分成三个等级。\n\nLevel 1: 串行协同\n\n第一版';
        const sse = [
          `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1', created_at: 1, model: 'gpt-5.4' } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] } })}\n\n`,
          `event: response.content_part.added\ndata: ${JSON.stringify({ type: 'response.content_part.added', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: partial })}\n\n`,
        ].join('');
        res.write(sse);
        // Simulate abrupt upstream socket close mid-stream (UND_ERR_SOCKET: other side closed).
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }

      const sse = [
        `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_2', created_at: 2, model: 'gpt-5.4' } })}\n\n`,
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_2', summary: [] } })}\n\n`,
        `event: response.reasoning_summary_part.added\ndata: ${JSON.stringify({ type: 'response.reasoning_summary_part.added', item_id: 'rs_2', output_index: 0, summary_index: 0, part: { type: 'summary_text', text: '' } })}\n\n`,
        `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', item_id: 'rs_2', output_index: 0, summary_index: 0, delta: 'internal continuation thought' })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_2', summary: [{ type: 'summary_text', text: 'internal continuation thought' }] } })}\n\n`,
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_2', role: 'assistant', status: 'in_progress', content: [] } })}\n\n`,
        `event: response.content_part.added\ndata: ${JSON.stringify({ type: 'response.content_part.added', item_id: 'msg_2', output_index: 1, content_index: 0, part: { type: 'output_text', text: '' } })}\n\n`,
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_2', output_index: 1, content_index: 0, delta: '第一版' })}\n\n`,
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_2', output_index: 1, content_index: 0, delta: '可以先做串行编排。' })}\n\n`,
        `event: response.output_text.done\ndata: ${JSON.stringify({ type: 'response.output_text.done', item_id: 'msg_2', output_index: 1, content_index: 0, text: '第一版可以先做串行编排。' })}\n\n`,
        `event: response.content_part.done\ndata: ${JSON.stringify({ type: 'response.content_part.done', item_id: 'msg_2', output_index: 1, content_index: 0, part: { type: 'output_text', text: '第一版可以先做串行编排。' } })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 1, item: { type: 'message', id: 'msg_2', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '第一版可以先做串行编排。' }] } })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_2', status: 'completed', incomplete_details: null, usage: { input_tokens: 12, output_tokens: 9 } } })}\n\n`,
      ].join('');
      res.end(sse);
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const siwc = await makeCodexAuthManager(t, baseUrl);
  const { ctx, persona, events } = setup(t);
  persona.provider = 'chatgpt-oauth';
  persona.model = 'gpt-5.4';
  persona.reasoningEffort = 'medium';

  await new PersonalAgentAdapter({ siwc, retryBaseDelayMs: 0 }).run(ctx);

  assert.equal(attempt, 2);
  assert.equal(capturedRequests.length, 2);
  const retryInput = capturedRequests[1].input as Array<{ role?: string; content?: unknown }>;
  const serializedRetry = JSON.stringify(retryInput);
  assert.match(serializedRetry, /Level 1: 串行协同/);
  assert.match(serializedRetry, /Continue seamlessly from the exact cutoff point/);
  assert.equal(retryInput.at(-1)?.role, 'user');

  const statusEvents = events.filter((e) => e.type === 'status');
  assert.ok(statusEvents.some((e) => e.detail?.includes('正在自动重试续接 (1/3)')));
  assert.equal(
    events.some((e) => e.type === 'reasoning_delta'),
    false,
    'continuation reasoning_delta must be suppressed to avoid splitting text',
  );

  const completed = events.find((e) => e.type === 'completed');
  assert.deepEqual(completed, {
    type: 'completed',
    finalText: '我建议分成三个等级。\n\nLevel 1: 串行协同\n\n第一版可以先做串行编排。',
  });
});

test('chatgpt-oauth retries pre-output HTTP 502 without continuation prompt and fails fast on 403/429', async (t) => {
  let mode: '502-then-ok' | '403' | '429' = '502-then-ok';
  let hits = 0;
  let secondBody: Record<string, unknown> | undefined;

  const baseUrl = await startPersonalMockServer(t, async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/backend-api/codex/responses' && req.method === 'POST') {
      hits += 1;
      const body = JSON.parse((await readReqBody(req)).toString('utf8')) as Record<string, unknown>;
      if (mode === '502-then-ok' && hits === 1) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Bad Gateway' } }));
        return;
      }
      if (mode === '403') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Plan denied' } }));
        return;
      }
      if (mode === '429') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { resets_in_seconds: 120 } }));
        return;
      }

      secondBody = body;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        [
          `event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_ok', created_at: 1, model: 'gpt-5.4' } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_ok', role: 'assistant', status: 'in_progress', content: [] } })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_ok', output_index: 0, content_index: 0, delta: 'Recovered 502' })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_ok', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Recovered 502' }] } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_ok', status: 'completed', usage: { input_tokens: 4, output_tokens: 2 } } })}\n\n`,
        ].join(''),
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const siwc = await makeCodexAuthManager(t, baseUrl);
  const adapter = new PersonalAgentAdapter({ siwc, retryBaseDelayMs: 0 });

  {
    const { ctx, persona, events } = setup(t);
    persona.provider = 'chatgpt-oauth';
    persona.model = 'gpt-5.4';
    await adapter.run(ctx);
    assert.equal(hits, 2);
    assert.doesNotMatch(JSON.stringify(secondBody?.input ?? []), /Continue seamlessly/);
    assert.deepEqual(events.at(-1), { type: 'completed', finalText: 'Recovered 502' });
  }

  for (const nextMode of ['403', '429'] as const) {
    mode = nextMode;
    hits = 0;
    const { ctx, persona } = setup(t);
    persona.provider = 'chatgpt-oauth';
    persona.model = 'gpt-5.4';
    await assert.rejects(adapter.run(ctx));
    assert.equal(hits, 1, `expected HTTP ${nextMode} not to retry`);
  }
});

test('multi-step tool execution commits completed step and retries mid-stream drop on next step without re-running tools', async (t) => {
  const { ctx, events, workspacePath } = setup(t, ['read_file']);
  fs.writeFileSync(path.join(workspacePath, 'note.txt'), 'secret-alpha');

  const finish = (unified: 'tool-calls' | 'stop') => ({
    type: 'finish' as const,
    finishReason: { unified, raw: unified },
    usage: {
      inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 3, text: 3, reasoning: 0 },
    },
  });

  let callIdx = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const idx = callIdx++;
      if (idx === 0) {
        return {
          stream: convertArrayToReadableStream([
            {
              type: 'tool-call',
              toolName: 'read_file',
              toolCallId: 'call-read-1',
              input: JSON.stringify({ path: 'note.txt' }),
            },
            finish('tool-calls'),
          ]),
        };
      }
      if (idx === 1) {
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'text-start', id: 't1' });
              controller.enqueue({ type: 'text-delta', id: 't1', delta: '文件内容开头：' });
              void t
                .waitFor(() =>
                  assert.ok(events.some((e) => e.type === 'text_delta' && e.delta === '文件内容开头：')),
                )
                .then(() => {
                  const und = Object.assign(new Error('other side closed'), {
                    code: 'UND_ERR_SOCKET',
                  });
                  controller.error(new TypeError('terminated', { cause: und }));
                });
            },
          }),
        };
      }
      return {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 't2' },
          { type: 'text-delta', id: 't2', delta: '文件内容开头：' },
          { type: 'text-delta', id: 't2', delta: 'secret-alpha。' },
          { type: 'text-end', id: 't2' },
          finish('stop'),
        ]),
      };
    },
  });

  await new PersonalAgentAdapter({
    resolveModel: () => model,
    retryBaseDelayMs: 0,
  }).run(ctx);

  assert.equal(callIdx, 3);
  assert.equal(events.filter((e) => e.type === 'tool_start').length, 1);
  assert.equal(events.filter((e) => e.type === 'tool_end').length, 1);
  assert.match(JSON.stringify(model.doStreamCalls[2].prompt), /secret-alpha/);
  assert.match(JSON.stringify(model.doStreamCalls[2].prompt), /Continue seamlessly/);
  assert.equal(
    events.filter((e) => e.type === 'text_delta' && e.delta === '文件内容开头：').length,
    1,
  );
  assert.deepEqual(events.at(-1), {
    type: 'completed',
    finalText: '文件内容开头：secret-alpha。',
  });
});

test('adapter refuses to retry when a step already started a tool call or hits a non-retryable error', async (t) => {
  // 1. Mid-step tool call failure does not retry
  {
    const { ctx } = setup(t, ['read_file']);
    let attempts = 0;
    const adapter = new PersonalAgentAdapter({
      resolveModel: () => new MockLanguageModelV4(),
      retryBaseDelayMs: 0,
      streamText: () => {
        attempts += 1;
        return {
          fullStream: (async function* () {
            yield {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'read_file',
              input: { path: 'a.txt' },
            };
            throw Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
          })(),
        };
      },
    });
    await assert.rejects(adapter.run(ctx), /other side closed/);
    assert.equal(attempts, 1);
  }

  // 2. Non-retryable HTTP 400 fails immediately without retry
  {
    const { ctx } = setup(t);
    let attempts = 0;
    const adapter = new PersonalAgentAdapter({
      resolveModel: () => new MockLanguageModelV4(),
      retryBaseDelayMs: 0,
      streamText: () => {
        attempts += 1;
        return {
          fullStream: (async function* () {
            throw Object.assign(new Error('invalid_request_error'), { statusCode: 400 });
          })(),
        };
      },
    });
    await assert.rejects(adapter.run(ctx), /invalid_request_error/);
    assert.equal(attempts, 1);
  }
});

test('exhausted retries preserve accumulated partial output across attempts in RoomHub before Task error', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2y-retry-exhaust-'));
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
  const adapters = new AdapterRegistry();
  const store = new ArtifactStore(config, repos.artifacts, bus);

  let attempts = 0;
  adapters.register(
    new PersonalAgentAdapter({
      maxStreamRetries: 2,
      retryBaseDelayMs: 0,
      resolveModel: () => new MockLanguageModelV4(),
      streamText: () => {
        attempts += 1;
        return {
          fullStream: (async function* () {
            if (attempts === 1) {
              yield { type: 'text-delta', id: 'm', text: '前半部分输出' };
            } else if (attempts === 2) {
              yield { type: 'text-delta', id: 'm', text: '，中段续写' };
            }
            const root = Object.assign(new Error('other side closed'), {
              code: 'UND_ERR_SOCKET',
            });
            throw new TypeError('terminated', { cause: root });
          })(),
        };
      },
    }),
  );

  const hub = new RoomHub(repos, bus, new ApprovalGate(repos.approvals, bus), store, adapters);
  const room = repos.rooms.create(
    { title: 'ExhaustRetry', participants: ['personal'] },
    'default-personal',
  );

  hub.dispatchMessage(room.id, { content: '开始分析', inputArtifactIds: [] });
  await t.waitFor(() => assert.equal(hub.isRoomBusy(room.id), false));

  assert.equal(attempts, 3);
  const messages = repos.messages.listByRoom(room.id);
  assert.equal(messages.length, 3);
  assert.equal(messages[1].senderType, 'personal');
  assert.equal(messages[1].content, '前半部分输出，中段续写');
  assert.equal(messages[2].senderType, 'system');
  assert.match(messages[2].content, /Task error \(personal\): terminated \(UND_ERR_SOCKET: other side closed\)/);
});

test('aborting during retry backoff exits cleanly without launching another stream attempt', async (t) => {
  const { ctx, controller } = setup(t);
  let attempts = 0;

  const adapter = new PersonalAgentAdapter({
    maxStreamRetries: 3,
    retryBaseDelayMs: 5000,
    resolveModel: () => new MockLanguageModelV4(),
    streamText: () => {
      attempts += 1;
      return {
        fullStream: (async function* () {
          throw Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
        })(),
      };
    },
  });

  const runPromise = adapter.run(ctx);
  await t.waitFor(() => assert.equal(attempts, 1));
  controller.abort();
  await runPromise;
  assert.equal(attempts, 1);
});

test('custom subagent (delegate_agent) automatically retries mid-stream socket drops and continues seamlessly', async (t) => {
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
    slug: 'helper',
    name: 'Helper',
    description: 'Helps',
    systemPrompt: 'Help concisely.',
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
            toolCallId: 'del-retry-1',
            input: JSON.stringify({ agent: 'helper', task: 'summarize' }),
          },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 5, text: 5, reasoning: 0 },
            },
          },
        ]),
      },
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'p-final' },
          { type: 'text-delta', id: 'p-final', delta: 'done' },
          { type: 'text-end', id: 'p-final' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 5, text: 5, reasoning: 0 },
            },
          },
        ]),
      },
    ],
  });

  let subCalls = 0;
  const subModel = new MockLanguageModelV4({
    doStream: async () => {
      subCalls += 1;
      if (subCalls === 1) {
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'text-start', id: 'sub-1' });
              controller.enqueue({ type: 'text-delta', id: 'sub-1', delta: '子智能体前半段' });
              void t
                .waitFor(() =>
                  assert.ok(
                    events.some(
                      (e) => e.type === 'tool_output' && e.output.includes('子智能体前半段'),
                    ),
                  ),
                )
                .then(() => {
                  controller.error(
                    Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
                  );
                });
            },
          }),
        };
      }
      return {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'sub-2' },
          { type: 'text-delta', id: 'sub-2', delta: '子智能体前半段' },
          { type: 'text-delta', id: 'sub-2', delta: '与后半段。' },
          { type: 'text-end', id: 'sub-2' },
          {
            type: 'finish',
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 15, noCache: 15, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 8, text: 8, reasoning: 0 },
            },
          },
        ]),
      };
    },
  });

  await new PersonalAgentAdapter({
    customAgents: repos.customAgents,
    retryBaseDelayMs: 0,
    resolveModel: (selected) =>
      selected?.id === `custom:${subAgent.id}` ? subModel : parentModel,
  }).run(ctx);

  assert.equal(subCalls, 2);
  assert.match(JSON.stringify(subModel.doStreamCalls[1].prompt), /Continue seamlessly/);
  const delEnd = events.find(
    (e): e is Extract<typeof e, { type: 'tool_end' }> =>
      e.type === 'tool_end' && e.toolName === 'delegate_agent',
  );
  assert.equal(delEnd?.isError, false);
  assert.match(delEnd?.outputSummary ?? '', /子智能体前半段与后半段。/);
  assert.deepEqual(events.at(-1), { type: 'completed', finalText: 'done' });
});
