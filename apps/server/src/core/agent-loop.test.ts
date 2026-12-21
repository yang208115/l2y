import assert from 'node:assert/strict';
import test from 'node:test';
import { tool } from 'ai';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';
import {
  AgentSteerController,
  runAgentLoop,
  type AgentLoopEvent,
} from './agent-loop.js';

const stopFinish = (input = 5, output = 3) => ({
  type: 'finish' as const,
  finishReason: { unified: 'stop' as const, raw: 'stop' },
  usage: {
    inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: output, text: output, reasoning: 0 },
  },
});

test('runAgentLoop executes multi-step tools and snapshots inputMessages before onStepEnd', async () => {
  const controller = new AbortController();
  const events: AgentLoopEvent[] = [];
  const model = new MockLanguageModelV4({
    doStream: [
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 's0' },
          { type: 'text-delta', id: 's0', delta: 'reading ' },
          { type: 'text-end', id: 's0' },
          {
            type: 'tool-call',
            toolName: 'echo',
            toolCallId: 'c1',
            input: JSON.stringify({ value: 'ping' }),
          },
          {
            type: 'finish',
            finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 4, text: 4, reasoning: 0 },
            },
          },
        ]),
      },
      {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 's1' },
          { type: 'text-delta', id: 's1', delta: 'done' },
          { type: 'text-end', id: 's1' },
          stopFinish(18, 6),
        ]),
      },
    ],
  });

  const result = await runAgentLoop({
    model,
    instructions: 'Be brief.',
    messages: [{ role: 'user', content: 'run echo' }],
    tools: {
      echo: tool({
        description: 'Echoes text',
        inputSchema: z.object({ value: z.string() }),
        execute: async ({ value }) => `echo:${value}`,
      }),
    },
    signal: controller.signal,
    maxSteps: 5,
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.aborted, false);
  assert.equal(result.completedSteps, 2);
  assert.equal(result.text, 'reading done');
  assert.equal(result.finishReason, 'stop');

  const stepUsages = events.filter(
    (e): e is Extract<AgentLoopEvent, { type: 'step_usage' }> => e.type === 'step_usage',
  );
  assert.equal(stepUsages.length, 2);
  assert.equal(stepUsages[0].inputMessagesSnapshot.length, 1);
  assert.ok(stepUsages[1].inputMessagesSnapshot.length > stepUsages[0].inputMessagesSnapshot.length);
  assert.equal(events.some((e) => e.type === 'request_start'), true);
  assert.equal(events.some((e) => e.type === 'attempt_usage'), false);
  assert.deepEqual(
    events.find((e) => e.type === 'tool_end'),
    { type: 'tool_end', toolCallId: 'c1', toolName: 'echo', isError: false, outputText: 'echo:ping' },
  );
});

test('runAgentLoop retries mid-stream drops with overlap dedup and respects tool-call & canRetry guards', async (t) => {
  // 1. Mid-stream retry deduplicates overlapped tail text and suppresses continuation reasoning.
  {
    const controller = new AbortController();
    const events: AgentLoopEvent[] = [];
    let releaseErr!: () => void;
    let notifyReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      notifyReady = resolve;
    });
    const model = new MockLanguageModelV4({
      doStream: [
        {
          stream: new ReadableStream({
            async start(c) {
              c.enqueue({ type: 'text-start', id: 'a1' });
              c.enqueue({ type: 'text-delta', id: 'a1', delta: '你好世界半截' });
              notifyReady();
              await new Promise<void>((resolve) => {
                releaseErr = resolve;
              });
              c.error(Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }));
            },
          }),
        },
        {
          stream: convertArrayToReadableStream([
            { type: 'reasoning-start', id: 'r2' },
            { type: 'reasoning-delta', id: 'r2', delta: 'hidden retry thought' },
            { type: 'reasoning-end', id: 'r2' },
            { type: 'text-start', id: 'a2' },
            { type: 'text-delta', id: 'a2', delta: '世界半截补全内容。' },
            { type: 'text-end', id: 'a2' },
            stopFinish(),
          ]),
        },
      ],
    });

    const runPromise = runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'hi' }],
      signal: controller.signal,
      maxSteps: 3,
      retry: { retryBaseDelayMs: 0 },
      onEvent: (e) => events.push(e),
    });
    await ready;
    await t.waitFor(() =>
      assert.ok(events.some((e) => e.type === 'text_delta' && e.delta === '你好世界半截')),
    );
    releaseErr();
    const result = await runPromise;

    assert.equal(result.text, '你好世界半截补全内容。');
    assert.equal(events.some((e) => e.type === 'reasoning_delta'), false);
    assert.equal(events.filter((e) => e.type === 'retry').length, 1);
  }

  // 2. tool-call in current step blocks retry.
  {
    let attempts = 0;
    await assert.rejects(
      () =>
        runAgentLoop({
          model: new MockLanguageModelV4(),
          messages: [{ role: 'user', content: 'hi' }],
          signal: new AbortController().signal,
          maxSteps: 3,
          retry: { retryBaseDelayMs: 0 },
          onEvent: () => {},
          streamText: () => {
            attempts++;
            return {
              fullStream: (async function* () {
                yield { type: 'tool-call', toolCallId: 'tc1', toolName: 'noop', input: {} } as never;
                throw Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
              })(),
            };
          },
        }),
      /other side closed/,
    );
    assert.equal(attempts, 1);
  }

  // 3. canRetry() returning false blocks retry.
  {
    let attempts = 0;
    let allowRetry = true;
    await assert.rejects(
      () =>
        runAgentLoop({
          model: new MockLanguageModelV4(),
          messages: [{ role: 'user', content: 'hi' }],
          signal: new AbortController().signal,
          maxSteps: 3,
          retry: { retryBaseDelayMs: 0 },
          canRetry: () => allowRetry,
          onEvent: () => {},
          streamText: () => {
            attempts++;
            return {
              fullStream: (async function* () {
                allowRetry = false;
                throw Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
              })(),
            };
          },
        }),
      /other side closed/,
    );
    assert.equal(attempts, 1);
  }
});

test('AgentSteerController delivers across retries and settles pending entries on finish', async (t) => {
  // 1. Pending steer queued during attempt 1 is delivered on retry attempt 2.
  {
    const controller = new AbortController();
    const steerCtrl = new AgentSteerController(controller.signal);
    const events: AgentLoopEvent[] = [];
    let releaseAttempt1!: () => void;
    let notifyReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      notifyReady = resolve;
    });

    const model = new MockLanguageModelV4({
      doStream: [
        {
          stream: new ReadableStream({
            async start(c) {
              c.enqueue({ type: 'text-start', id: 's1' });
              c.enqueue({ type: 'text-delta', id: 's1', delta: 'p1' });
              notifyReady();
              await new Promise<void>((resolve) => {
                releaseAttempt1 = resolve;
              });
              c.error(Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }));
            },
          }),
        },
        {
          stream: convertArrayToReadableStream([
            { type: 'text-start', id: 's2' },
            { type: 'text-delta', id: 's2', delta: 'p2' },
            { type: 'text-end', id: 's2' },
            stopFinish(),
          ]),
        },
      ],
    });

    const runPromise = runAgentLoop({
      model,
      messages: [{ role: 'user', content: 'start' }],
      signal: controller.signal,
      maxSteps: 3,
      retry: { retryBaseDelayMs: 0 },
      steering: steerCtrl,
      onEvent: (e) => events.push(e),
    });
    await ready;
    await t.waitFor(() =>
      assert.ok(events.some((e) => e.type === 'text_delta' && e.delta === 'p1')),
    );

    const steerRes = await steerCtrl.steer({ role: 'user', content: 'extra note' });
    assert.equal(steerRes.steered, true);
    releaseAttempt1();
    const result = await runPromise;
    steerCtrl.finish();

    assert.equal(await steerRes.delivery, 'delivered');
    assert.equal(result.text, 'p1\n\np2');
    assert.equal(events.some((e) => e.type === 'steering_delivered'), true);
  }

  // 2. finish() settles undelivered steer entries as not_delivered and rejects subsequent steers.
  {
    const controller = new AbortController();
    const steerCtrl = new AgentSteerController(controller.signal);
    const pending = await steerCtrl.steer({ role: 'user', content: 'queued' });
    assert.equal(pending.steered, true);
    steerCtrl.finish();
    assert.equal(await pending.delivery, 'not_delivered');
    assert.equal((await steerCtrl.steer({ role: 'user', content: 'late' })).steered, false);
  }
});

test('runAgentLoop distinguishes abort from normal completion and rethrows unrecoverable errors', async () => {
  // Pre-aborted signal returns aborted: true without calling streamText.
  {
    const controller = new AbortController();
    controller.abort();
    let called = false;
    const res = await runAgentLoop({
      model: new MockLanguageModelV4(),
      messages: [{ role: 'user', content: 'hi' }],
      signal: controller.signal,
      maxSteps: 2,
      onEvent: () => {},
      streamText: () => {
        called = true;
        throw new Error('should not run');
      },
    });
    assert.equal(called, false);
    assert.equal(res.aborted, true);
  }

  // SDK abort part returns aborted: true.
  {
    const res = await runAgentLoop({
      model: new MockLanguageModelV4(),
      messages: [{ role: 'user', content: 'hi' }],
      signal: new AbortController().signal,
      maxSteps: 2,
      onEvent: () => {},
      streamText: () => ({
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'a', text: 'half' } as never;
          yield { type: 'abort' } as never;
        })(),
      }),
    });
    assert.equal(res.aborted, true);
    assert.equal(res.text, 'half');
  }

  // Unrecoverable error rejects cleanly.
  await assert.rejects(
    () =>
      runAgentLoop({
        model: new MockLanguageModelV4(),
        messages: [{ role: 'user', content: 'hi' }],
        signal: new AbortController().signal,
        maxSteps: 2,
        onEvent: () => {},
        streamText: () => ({
          fullStream: (async function* () {
            throw Object.assign(new Error('invalid_request_error'), { statusCode: 400 });
          })(),
        }),
      }),
    /invalid_request_error/,
  );
});
