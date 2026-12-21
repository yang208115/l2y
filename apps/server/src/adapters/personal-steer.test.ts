import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test';
import type { Artifact } from '@l2y/shared';
import { PersonalAgentAdapter } from './personal.js';
import { setup, toolModel } from './personal.test-helpers.js';

test('PersonalAgentAdapter.steer injects messages at step boundaries without aborting tools or active turns', async (t) => {
  // 1. Steer while write_file tool approval is pending -> tool finishes and step 2 receives both tool result and steered message
  {
    const { ctx, events, workspacePath } = setup(t, ['write_file']);
    const adapter = new PersonalAgentAdapter({
      resolveModel: () => toolModel('write_file', { path: 'steered.txt', content: 'ok' }),
    });
    let steerResult: Awaited<ReturnType<PersonalAgentAdapter['steer']>> | undefined;
    ctx.requestApproval = async () => {
      steerResult = await adapter.steer(ctx.task.id, {
        prompt: 'Also verify steered.txt',
        inputArtifacts: [],
      });
      return true;
    };
    await adapter.run(ctx);
    assert.equal(steerResult?.steered, true);
    assert.equal(await steerResult?.delivery, 'delivered');
    assert.equal(fs.readFileSync(path.join(workspacePath, 'steered.txt'), 'utf8'), 'ok');
    assert.deepEqual(events.at(-1), { type: 'completed', finalText: 'done' });
  }

  // 2. Steer during a text-only step -> streamText runs an extra step and separates text segments cleanly
  {
    const { ctx, events } = setup(t);
    let notifyStep1Ready!: () => void;
    const step1Ready = new Promise<void>((resolve) => {
      notifyStep1Ready = resolve;
    });
    let releaseStep1!: () => void;
    const step1Done = new Promise<void>((resolve) => {
      releaseStep1 = resolve;
    });

    const finish = {
      type: 'finish' as const,
      finishReason: { unified: 'stop' as const, raw: 'stop' },
      usage: {
        inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
    };

    let callIdx = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        const idx = callIdx++;
        if (idx === 0) {
          return {
            stream: new ReadableStream({
              async start(controller) {
                controller.enqueue({ type: 'text-start', id: 'm1' });
                controller.enqueue({ type: 'text-delta', id: 'm1', delta: 'first part' });
                notifyStep1Ready();
                await step1Done;
                controller.enqueue({ type: 'text-end', id: 'm1' });
                controller.enqueue(finish);
                controller.close();
              },
            }),
          };
        }
        return {
          stream: convertArrayToReadableStream([
            { type: 'text-start', id: 'm2' },
            { type: 'text-delta', id: 'm2', delta: 'second part' },
            { type: 'text-end', id: 'm2' },
            finish,
          ]),
        };
      },
    });

    const adapter = new PersonalAgentAdapter({ resolveModel: () => model });
    const runPromise = adapter.run(ctx);
    await step1Ready;
    const steerResult = await adapter.steer(ctx.task.id, {
      prompt: 'follow up steer',
      inputArtifacts: [],
    });
    assert.equal(steerResult.steered, true);
    releaseStep1();
    await runPromise;

    assert.equal(await steerResult.delivery, 'delivered');
    assert.equal(model.doStreamCalls.length, 2);
    assert.match(JSON.stringify(model.doStreamCalls[1].prompt), /follow up steer/);
    assert.deepEqual(events.at(-1), { type: 'completed', finalText: 'first part\n\nsecond part' });
  }
});

test('TaskSteerSession preserves pending and delivered steering messages across retry attempts without reusing steering instances', async (t) => {
  // 1. Steer queued while Step 0 is streaming, then Step 0 fails with UND_ERR_SOCKET -> Retry Attempt 2 delivers steer
  {
    const { ctx, events } = setup(t);
    let releaseAttempt1!: () => void;
    let notifyAttempt1Ready!: () => void;
    const attempt1Ready = new Promise<void>((resolve) => {
      notifyAttempt1Ready = resolve;
    });
    const finish = {
      type: 'finish' as const,
      finishReason: { unified: 'stop' as const, raw: 'stop' },
      usage: {
        inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 2, text: 2, reasoning: 0 },
      },
    };

    let callIdx = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        const idx = callIdx++;
        if (idx === 0) {
          return {
            stream: new ReadableStream({
              async start(controller) {
                controller.enqueue({ type: 'text-start', id: 'a1' });
                controller.enqueue({ type: 'text-delta', id: 'a1', delta: 'part1' });
                notifyAttempt1Ready();
                await new Promise<void>((resolve) => {
                  releaseAttempt1 = resolve;
                });
                controller.error(
                  Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
                );
              },
            }),
          };
        }
        return {
          stream: convertArrayToReadableStream([
            { type: 'text-start', id: 'a2' },
            { type: 'text-delta', id: 'a2', delta: 'part2' },
            { type: 'text-end', id: 'a2' },
            finish,
          ]),
        };
      },
    });

    const adapter = new PersonalAgentAdapter({ resolveModel: () => model, retryBaseDelayMs: 0 });
    const runPromise = adapter.run(ctx);
    await attempt1Ready;
    await t.waitFor(() =>
      assert.ok(events.some((e) => e.type === 'text_delta' && e.delta === 'part1')),
    );

    const steerRes = await adapter.steer(ctx.task.id, {
      prompt: '请附带示例',
      inputArtifacts: [],
    });
    assert.equal(steerRes.steered, true);
    releaseAttempt1();
    await runPromise;

    assert.equal(await steerRes.delivery, 'delivered');
    assert.match(JSON.stringify(model.doStreamCalls[1].prompt), /请附带示例/);
    assert.deepEqual(events.at(-1), { type: 'completed', finalText: 'part1\n\npart2' });
  }

  // 2. Steer delivered at Step 1 boundary, then Step 1 disconnects before finish-step -> Retry Attempt 2 retains steered prompt
  {
    const { ctx, events } = setup(t);
    let releaseStep0!: () => void;
    let notifyStep0Ready!: () => void;
    const step0Ready = new Promise<void>((resolve) => {
      notifyStep0Ready = resolve;
    });
    const finish = {
      type: 'finish' as const,
      finishReason: { unified: 'stop' as const, raw: 'stop' },
      usage: {
        inputTokens: { total: 3, noCache: 3, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 2, text: 2, reasoning: 0 },
      },
    };

    let callIdx = 0;
    const model = new MockLanguageModelV4({
      doStream: async () => {
        const idx = callIdx++;
        if (idx === 0) {
          return {
            stream: new ReadableStream({
              async start(controller) {
                controller.enqueue({ type: 'text-start', id: 's0' });
                controller.enqueue({ type: 'text-delta', id: 's0', delta: 'step0' });
                notifyStep0Ready();
                await new Promise<void>((resolve) => {
                  releaseStep0 = resolve;
                });
                controller.enqueue({ type: 'text-end', id: 's0' });
                controller.enqueue(finish);
                controller.close();
              },
            }),
          };
        }
        if (idx === 1) {
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: 'text-start', id: 's1' });
                controller.enqueue({ type: 'text-delta', id: 's1', delta: 'steer半截' });
                void t
                  .waitFor(() =>
                    assert.ok(events.some((e) => e.type === 'text_delta' && e.delta === 'steer半截')),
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
            { type: 'text-start', id: 's2' },
            { type: 'text-delta', id: 's2', delta: 'steer半截' },
            { type: 'text-delta', id: 's2', delta: '完成' },
            { type: 'text-end', id: 's2' },
            finish,
          ]),
        };
      },
    });

    const adapter = new PersonalAgentAdapter({ resolveModel: () => model, retryBaseDelayMs: 0 });
    const runPromise = adapter.run(ctx);
    await step0Ready;
    await t.waitFor(() =>
      assert.ok(events.some((e) => e.type === 'text_delta' && e.delta === 'step0')),
    );

    const steerRes = await adapter.steer(ctx.task.id, {
      prompt: '追加要求',
      inputArtifacts: [],
    });
    assert.equal(steerRes.steered, true);
    releaseStep0();
    await runPromise;

    assert.equal(await steerRes.delivery, 'delivered');
    assert.equal(callIdx, 3);
    assert.match(JSON.stringify(model.doStreamCalls[2].prompt), /追加要求/);
    assert.match(JSON.stringify(model.doStreamCalls[2].prompt), /Continue seamlessly/);
    assert.deepEqual(events.at(-1), { type: 'completed', finalText: 'step0\n\nsteer半截完成' });
  }
});

test('steering with image attachment survives retry and delivers inline image exactly once', async (t) => {
  const { ctx, events } = setup(t);
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
  const imgArtifact: Artifact = {
    id: 'img-steer-1',
    roomId: 'room',
    taskId: 'task',
    producer: 'user',
    type: 'uploaded_file',
    mimeType: 'image/png',
    title: 'sketch.png',
    summary: 'PNG image',
    filePath: path.join(ctx.task.workspacePath, 'sketch.png'),
    byteSize: pngBytes.byteLength,
    createdAt: 1,
  };
  ctx.artifacts.readBuffer = (art) => (art.id === imgArtifact.id ? pngBytes : undefined);

  let releaseAttempt1!: () => void;
  let notifyAttempt1Ready!: () => void;
  const attempt1Ready = new Promise<void>((resolve) => {
    notifyAttempt1Ready = resolve;
  });
  const finish = {
    type: 'finish' as const,
    finishReason: { unified: 'stop' as const, raw: 'stop' },
    usage: {
      inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 2, text: 2, reasoning: 0 },
    },
  };

  let callIdx = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const idx = callIdx++;
      if (idx === 0) {
        return {
          stream: new ReadableStream({
            async start(controller) {
              controller.enqueue({ type: 'text-start', id: 'img-s1' });
              controller.enqueue({ type: 'text-delta', id: 'img-s1', delta: 'first' });
              notifyAttempt1Ready();
              await new Promise<void>((resolve) => {
                releaseAttempt1 = resolve;
              });
              controller.error(
                Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
              );
            },
          }),
        };
      }
      return {
        stream: convertArrayToReadableStream([
          { type: 'text-start', id: 'img-s2' },
          { type: 'text-delta', id: 'img-s2', delta: 'second' },
          { type: 'text-end', id: 'img-s2' },
          finish,
        ]),
      };
    },
  });

  const adapter = new PersonalAgentAdapter({ resolveModel: () => model, retryBaseDelayMs: 0 });
  const runPromise = adapter.run(ctx);
  await attempt1Ready;
  await t.waitFor(() =>
    assert.ok(events.some((e) => e.type === 'text_delta' && e.delta === 'first')),
  );

  const steerRes = await adapter.steer(ctx.task.id, {
    prompt: '结合这张图',
    inputArtifacts: [imgArtifact],
  });
  assert.equal(steerRes.steered, true);
  releaseAttempt1();
  await runPromise;

  assert.equal(await steerRes.delivery, 'delivered');
  assert.equal(model.doStreamCalls.length, 2);
  const retryPrompt = model.doStreamCalls[1].prompt;
  const matchingSteerMsgs = retryPrompt.filter(
    (msg) => msg.role === 'user' && JSON.stringify(msg.content).includes('结合这张图'),
  );
  assert.equal(matchingSteerMsgs.length, 1);
  const contentParts = Array.isArray(matchingSteerMsgs[0].content) ? matchingSteerMsgs[0].content : [];
  assert.ok(
    contentParts.some((part) => part && typeof part === 'object' && 'type' in part && part.type === 'file'),
    'expected inline image file part in steered user message',
  );
  assert.deepEqual(events.at(-1), { type: 'completed', finalText: 'first\n\nsecond' });
});

test('SDK abort and unrecoverable error after mutation settle pending steering and preserve artifact capture', async (t) => {
  // Case A: SDK abort without external cancellation rejects and settles pending steering.
  {
    const { ctx, events } = setup(t);
    let emitAbortPart!: () => void;
    let notifyReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      notifyReady = resolve;
    });
    const adapter = new PersonalAgentAdapter({
      resolveModel: () => new MockLanguageModelV4(),
      streamText: () => ({
        fullStream: (async function* () {
          yield { type: 'text-delta', id: 'ab1', text: 'partial' } as never;
          notifyReady();
          await new Promise<void>((resolve) => {
            emitAbortPart = resolve;
          });
          yield { type: 'abort' } as never;
        })(),
      }),
    });

    const runPromise = adapter.run(ctx);
    await ready;
    await t.waitFor(() =>
      assert.ok(events.some((e) => e.type === 'text_delta' && e.delta === 'partial')),
    );
    const steerRes = await adapter.steer(ctx.task.id, { prompt: 'never delivered', inputArtifacts: [] });
    assert.equal(steerRes.steered, true);
    emitAbortPart();
    await assert.rejects(runPromise, /aborted/i);

    assert.equal(await steerRes.delivery, 'not_delivered');
    assert.equal(events.some((e) => e.type === 'completed'), false);
    const postAbortSteer = await adapter.steer(ctx.task.id, { prompt: 'after exit', inputArtifacts: [] });
    assert.equal(postAbortSteer.steered, false);
  }

  // Case B: Unrecoverable error after an approved mutation -> error propagates, captureChanges runs, steer settles not_delivered.
  {
    const { ctx, events } = setup(t, ['write_file']);
    ctx.requestApproval = async () => true;
    let capturedDiff = false;
    const origCapture = ctx.artifacts.captureGitDiff;
    ctx.artifacts.captureGitDiff = async (...args) => {
      capturedDiff = true;
      return origCapture(...args);
    };

    let releaseErr!: () => void;
    let notifyReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      notifyReady = resolve;
    });
    let step = 0;
    const adapter = new PersonalAgentAdapter({
      resolveModel: () => new MockLanguageModelV4(),
      retryBaseDelayMs: 0,
      streamText: (opts) => {
        step++;
        if (step === 1) {
          return {
            fullStream: (async function* () {
              await opts.tools!.write_file!.execute!(
                { path: 'mutated.txt', content: 'hello' },
                { toolCallId: 'w-1', messages: [], context: undefined },
              );
              notifyReady();
              await new Promise<void>((resolve) => {
                releaseErr = resolve;
              });
              throw Object.assign(new Error('invalid_request_error: bad payload'), { statusCode: 400 });
            })(),
          };
        }
        throw new Error('should not retry non-retryable 400');
      },
    });

    const runPromise = adapter.run(ctx);
    await ready;
    const steerRes = await adapter.steer(ctx.task.id, { prompt: 'late steer', inputArtifacts: [] });
    assert.equal(steerRes.steered, true);
    releaseErr();
    await assert.rejects(() => runPromise, /invalid_request_error/);

    assert.equal(step, 1);
    assert.equal(capturedDiff, true);
    assert.equal(events.some((e) => e.type === 'artifact_created'), true);
    assert.equal(await steerRes.delivery, 'not_delivered');
    assert.equal((await adapter.steer(ctx.task.id, { prompt: 'gone', inputArtifacts: [] })).steered, false);
  }
});
