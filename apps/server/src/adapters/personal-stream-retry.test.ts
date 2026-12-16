import assert from 'node:assert/strict';
import test from 'node:test';
import { APICallError, NoOutputGeneratedError } from 'ai';
import {
  buildContinuationPrompt,
  computeStreamRetryDelayMs,
  createContinuationOverlapDeduper,
  isRetryableStreamError,
  sleepWithSignal,
} from './personal-stream-retry.js';

test('isRetryableStreamError distinguishes mid-stream socket drops and transient HTTP errors from permanent failures', () => {
  const undSocket = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
  const terminated = new TypeError('terminated', { cause: undSocket });
  const wrappedStreamDrop = new APICallError({
    message: 'Failed to process successful response',
    url: 'https://chatgpt.com/backend-api/codex/responses',
    requestBodyValues: {},
    statusCode: 200,
    cause: terminated,
    isRetryable: true,
  });
  assert.equal(isRetryableStreamError(wrappedStreamDrop), true);

  for (const code of ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_BODY_TIMEOUT']) {
    assert.equal(
      isRetryableStreamError(Object.assign(new Error('socket fail'), { code })),
      true,
      `expected ${code} to be retryable`,
    );
  }

  assert.equal(isRetryableStreamError(new NoOutputGeneratedError()), true);

  for (const statusCode of [408, 409, 429, 500, 502, 503, 504]) {
    assert.equal(
      isRetryableStreamError(Object.assign(new Error(`HTTP ${statusCode}`), { statusCode })),
      true,
      `expected HTTP ${statusCode} to be retryable`,
    );
  }

  // Non-retryable cases
  const abortErr = new Error('aborted');
  abortErr.name = 'AbortError';
  assert.equal(isRetryableStreamError(abortErr), false);

  for (const statusCode of [400, 401, 403, 404, 422]) {
    assert.equal(
      isRetryableStreamError(Object.assign(new Error(`HTTP ${statusCode}`), { statusCode })),
      false,
      `expected HTTP ${statusCode} NOT to be retryable`,
    );
  }

  assert.equal(
    isRetryableStreamError(new Error('You exceeded your current quota, insufficient_quota')),
    false,
  );
  assert.equal(
    isRetryableStreamError(new Error('ChatGPT 订阅额度或请求频率已达上限，请稍后再试')),
    false,
  );
  assert.equal(
    isRetryableStreamError(new Error('ChatGPT 订阅授权已失效，请重新登录')),
    false,
  );
  assert.equal(
    isRetryableStreamError(new Error('ChatGPT 拒绝了本次订阅请求（HTTP 403）')),
    false,
  );
  assert.equal(
    isRetryableStreamError(new Error('请求在到达 ChatGPT 前被网络或 Cloudflare 拦截（HTTP 403）')),
    false,
  );
  assert.equal(
    isRetryableStreamError(new Error('Missing OPENAI_API_KEY for openai.')),
    false,
  );
  assert.equal(
    isRetryableStreamError(
      new APICallError({
        message: 'bad request',
        url: 'https://api.openai.com/v1/responses',
        requestBodyValues: {},
        statusCode: 500,
        isRetryable: false,
      }),
    ),
    false,
  );
});

test('computeStreamRetryDelayMs applies exponential backoff, respects Retry-After, and sleepWithSignal aborts immediately', async () => {
  const err = new Error('terminated');
  assert.equal(computeStreamRetryDelayMs(err, 1, 1000), 1000);
  assert.equal(computeStreamRetryDelayMs(err, 2, 1000), 2000);
  assert.equal(computeStreamRetryDelayMs(err, 3, 1000), 4000);
  assert.equal(computeStreamRetryDelayMs(err, 10, 1000), 10_000);
  assert.equal(computeStreamRetryDelayMs(err, 1, 0), 0);

  const retryAfterErr = Object.assign(new Error('rate limit'), {
    statusCode: 503,
    responseHeaders: { 'Retry-After': '3' },
  });
  assert.equal(computeStreamRetryDelayMs(retryAfterErr, 1, 1000), 3000);

  const cappedRetryAfter = Object.assign(new Error('rate limit'), {
    retryAfterMs: 60_000,
  });
  assert.equal(computeStreamRetryDelayMs(cappedRetryAfter, 1, 1000), 10_000);

  const controller = new AbortController();
  const start = Date.now();
  setTimeout(() => controller.abort(), 15);
  await sleepWithSignal(5000, controller.signal);
  assert.ok(Date.now() - start < 500);
});

test('buildContinuationPrompt embeds cutoff tail and strict non-repetition instructions', () => {
  const prompt = buildContinuationPrompt('我建议分成三个等级。\n\nLevel 1: 串行协同\n\n第一版');
  assert.match(prompt, /第一版/);
  assert.match(prompt, /Output ONLY the remaining continuation/);
  assert.match(prompt, /Do NOT repeat or rephrase/);
});

test('createContinuationOverlapDeduper strips repeated suffix cleanly without blocking non-overlapping streams or stripping Markdown delimiters', () => {
  // 1. Immediate non-overlapping emit
  {
    const d = createContinuationOverlapDeduper('第一版');
    assert.equal(d.push('可以先做'), '可以先做');
    assert.equal(d.done, true);
    assert.equal(d.push('串行编排。'), '串行编排。');
    assert.equal(d.flush(), '');
  }

  // 2. Exact CJK suffix repetition across split delta chunks
  {
    const d = createContinuationOverlapDeduper('Level 1: 串行协同\n\n第一版');
    const out = [
      d.push('第'),
      d.push('一'),
      d.push('版'),
      d.push('可以先做'),
      d.flush(),
    ].join('');
    assert.equal(out, '可以先做');
  }

  // 3. Leading newline before repeated tail is stripped
  {
    const d = createContinuationOverlapDeduper('Level 1: 串行协同\n\n第一版');
    const out = [d.push('\n'), d.push('第一版'), d.push('可以先做'), d.flush()].join('');
    assert.equal(out, '可以先做');
  }

  // 4. Leading newline followed by genuinely new content preserves newline
  {
    const d = createContinuationOverlapDeduper('Level 1: 串行协同\n\n第一版');
    const out = [d.push('\n\n'), d.push('第二版'), d.flush()].join('');
    assert.equal(out, '\n\n第二版');
  }

  // 5. Markdown punctuation / fences without alphanumerics are never stripped
  {
    const d = createContinuationOverlapDeduper('这里有**粗体**');
    const out = [d.push('**下一项**'), d.flush()].join('');
    assert.equal(out, '**下一项**');
  }

  // 6. Partial prefix that diverges keeps all characters
  {
    const d = createContinuationOverlapDeduper('第一版');
    const out = [d.push('第一'), d.push('步'), d.flush()].join('');
    assert.equal(out, '第一步');
  }

  // 7. Flush handles buffered partial overlap when stream ends right after
  {
    const d = createContinuationOverlapDeduper('我建议分成三个等级');
    assert.equal(d.push('三个'), '');
    assert.equal(d.flush(), '三个');
  }
});
