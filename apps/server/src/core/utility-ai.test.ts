import assert from 'node:assert/strict';
import test from 'node:test';
import { MockLanguageModelV4 } from 'ai/test';
import {
  buildTitleContextPrompt,
  buildUtilityNoThinkingOptions,
  createUtilityLanguageModel,
  detectInvalidTranslation,
  sanitizeGeneratedTitle,
  sanitizeTranslatedText,
  shouldSkipAutoTranslation,
  splitLongPlanChunks,
} from './utility-ai.js';
import { createHarness } from './utility-ai.test-helpers.js';

test('Utility AI settings manage dedicated vs global/env keys without leaking secrets', async (t) => {
  const { repos, app } = createHarness(t);
  const prevOpenaiKey = process.env.OPENAI_API_KEY;
  t.after(() => {
    if (prevOpenaiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenaiKey;
  });
  delete process.env.OPENAI_API_KEY;

  const res0 = await app.request('/api/settings/utility-ai');
  assert.equal(res0.status, 200);
  const s0 = (await res0.json()) as Record<string, unknown>;
  assert.equal(s0.configured, false);
  assert.equal(s0.apiKeySource, 'none');
  assert.equal(s0.hasDedicatedApiKey, false);
  assert.equal(s0.targetLanguage, '简体中文');
  assert.equal(s0.safetyGuardAskUserReview, true);

  const resToggleOff = await app.request('/api/settings/utility-ai', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ safetyGuardAskUserReview: false }),
  });
  assert.equal(resToggleOff.status, 200);
  assert.equal(((await resToggleOff.json()) as Record<string, unknown>).safetyGuardAskUserReview, false);

  const resToggleOn = await app.request('/api/settings/utility-ai', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ safetyGuardAskUserReview: true }),
  });
  assert.equal(resToggleOn.status, 200);
  assert.equal(((await resToggleOn.json()) as Record<string, unknown>).safetyGuardAskUserReview, true);

  process.env.OPENAI_API_KEY = 'sk-env-secret-9999';
  const resEnv = await app.request('/api/settings/utility-ai', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: 'openai-compatible',
      model: 'gpt-4o-mini',
      translateReasoning: true,
      translatePlan: true,
      autoTitleOnPlan: true,
    }),
  });
  assert.equal(resEnv.status, 200);
  const sEnv = (await resEnv.json()) as Record<string, unknown>;
  assert.equal(sEnv.configured, true);
  assert.equal(sEnv.apiKeySource, 'env');
  assert.equal(sEnv.apiKeyHint, '••••9999');
  assert.equal(JSON.stringify(sEnv).includes('sk-env-secret-9999'), false);

  repos.settings.setMany({ openaiApiKey: 'sk-global-1234' });
  const resGlobal = await app.request('/api/settings/utility-ai');
  const sGlobal = (await resGlobal.json()) as Record<string, unknown>;
  assert.equal(sGlobal.apiKeySource, 'global');
  assert.equal(sGlobal.apiKeyHint, '••••1234');

  const resDedicated = await app.request('/api/settings/utility-ai', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      apiKey: 'sk-dedicated-abcd',
      baseUrl: 'https://proxy.example.com/v1/',
    }),
  });
  assert.equal(resDedicated.status, 200);
  const sDed = (await resDedicated.json()) as Record<string, unknown>;
  assert.equal(sDed.hasDedicatedApiKey, true);
  assert.equal(sDed.apiKeySource, 'dedicated');
  assert.equal(sDed.apiKeyHint, '••••abcd');
  assert.equal(sDed.baseUrl, 'https://proxy.example.com/v1');
  assert.equal(JSON.stringify(sDed).includes('sk-dedicated-abcd'), false);

  const resClear = await app.request('/api/settings/utility-ai', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ apiKey: '' }),
  });
  assert.equal(resClear.status, 200);
  const sClear = (await resClear.json()) as Record<string, unknown>;
  assert.equal(sClear.hasDedicatedApiKey, false);
  assert.equal(sClear.apiKeySource, 'global');

  const badUrlRes = await app.request('/api/settings/utility-ai', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ baseUrl: 'ftp://invalid.local' }),
  });
  assert.equal(badUrlRes.status, 400);
});

test('Utility AI models and connection test routes support live responses and fallback presets', async (t) => {
  const { app } = createHarness(t, {
    resolveModel: () => new MockLanguageModelV4({ modelId: 'mock-utility' }),
    streamText: () => ({
      fullStream: (async function* () {
        yield { type: 'text-delta', id: 'u1', text: 'OK' };
      })(),
    }),
    fetch: (async (url) => {
      assert.equal(String(url), 'https://custom.local/v1/models');
      return new Response(
        JSON.stringify({ data: [{ id: 'fast-mini' }, { id: 'fast-lite' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof globalThis.fetch,
  });

  const modelsRes = await app.request('/api/settings/utility-ai/models', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: 'openai-compatible',
      baseUrl: 'https://custom.local/v1',
      apiKey: 'sk-inline',
    }),
  });
  assert.equal(modelsRes.status, 200);
  const modelsBody = (await modelsRes.json()) as {
    source: string;
    models: Array<{ id: string }>;
  };
  assert.equal(modelsBody.source, 'live');
  assert.deepEqual(
    modelsBody.models.map((m) => m.id),
    ['fast-mini', 'fast-lite'],
  );

  const testRes = await app.request('/api/settings/utility-ai/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      provider: 'openai-compatible',
      model: 'fast-mini',
      apiKey: 'sk-inline',
    }),
  });
  assert.equal(testRes.status, 200);
  const testBody = (await testRes.json()) as { ok: boolean; reply?: string };
  assert.equal(testBody.ok, true);
  assert.equal(testBody.reply, 'OK');
});

test('Utility AI pure helpers handle target-language skipping, title sanitization, context building, and plan chunking', () => {
  assert.equal(shouldSkipAutoTranslation('我先检查路由配置，然后再修改数据库结构。', '简体中文'), true);
  assert.equal(
    shouldSkipAutoTranslation('I will inspect the router first and check how sessions are persisted.', '简体中文'),
    false,
  );
  assert.equal(
    shouldSkipAutoTranslation(
      'The user asked "帮我重构这个模块", so let me inspect the repository structure and run tests first.',
      '简体中文',
    ),
    false,
  );
  assert.equal(
    shouldSkipAutoTranslation('```ts\nconst x = 1;\n```\n`apps/server/src/index.ts`', '简体中文'),
    true,
  );
  assert.equal(
    shouldSkipAutoTranslation('Checking how the database handles migrations.', 'English'),
    true,
  );

  assert.equal(sanitizeGeneratedTitle('标题：「添加暗黑模式与快捷键」。'), '添加暗黑模式与快捷键');
  assert.equal(sanitizeGeneratedTitle('# Plan: Refactor Auth Flow\nExtra line'), 'Plan: Refactor Auth Flow');
  assert.equal(Array.from(sanitizeGeneratedTitle('一'.repeat(60))).length, 40);

  const prompt = buildTitleContextPrompt({
    workspacePath: '/home/yang/project/l2y',
    messages: [
      {
        id: 'm1',
        roomId: 'r1',
        senderType: 'user',
        senderName: '主人',
        content: '帮我加一个专业 AI 来做思考翻译和计划标题',
        artifactIds: [],
        createdAt: 1,
      },
      {
        id: 'm2',
        roomId: 'r1',
        senderType: 'system',
        senderName: 'system',
        content: 'system noise',
        artifactIds: [],
        createdAt: 2,
      },
    ],
    currentPrompt: '请输出详细实施计划',
    plan: '# Plan: Add Utility AI\n\n## Step 1\nUpdate shared schemas.',
    targetLanguage: '简体中文',
  });
  assert.match(prompt, /工作区目录：l2y/);
  assert.match(prompt, /帮我加一个专业 AI 来做思考翻译和计划标题/);
  assert.doesNotMatch(prompt, /system noise/);
  assert.match(prompt, /请输出详细实施计划/);
  assert.match(prompt, /# Plan: Add Utility AI/);

  const longPlan = `## Section A\n${'a'.repeat(120)}\n## Section B\n${'b'.repeat(120)}`;
  const chunks = splitLongPlanChunks(longPlan, 150);
  assert.equal(chunks.length, 2);

  // sanitizeTranslatedText strips conversational preambles, dividers after preambles, tags, and echoes.
  assert.equal(
    sanitizeTranslatedText('Here is the translation:\n\n适配器集成周围的 Traceback 重复提示存在隐藏异常。'),
    '适配器集成周围的 Traceback 重复提示存在隐藏异常。',
  );
  assert.equal(
    sanitizeTranslatedText('Here is the translation:\n\n---\n\n主动规划协议要求限制为只读调查。'),
    '主动规划协议要求限制为只读调查。',
  );
  assert.equal(
    sanitizeTranslatedText('<think>internal reasoning</think>\n\nHere is the translation:\n\n最终译文'),
    '最终译文',
  );
  assert.equal(sanitizeTranslatedText('<translation>\n译文正文\n</translation>'), '译文正文');
  const echoedSource =
    'Traceback repetitions around adapter integration suggest a hidden exception during wrapper application.';
  assert.equal(
    sanitizeTranslatedText(
      `${echoedSource}\n\n适配器集成周围的 Traceback 重复表明存在隐藏异常。`,
      { source: echoedSource },
    ),
    '适配器集成周围的 Traceback 重复表明存在隐藏异常。',
  );
  assert.equal(sanitizeTranslatedText('以下是译文：直接正文'), '直接正文');
  assert.equal(
    sanitizeTranslatedText('# 计划标题\n\n---\n\n- 步骤一', { preserveMarkdown: true }),
    '# 计划标题\n\n---\n\n- 步骤一',
  );
  assert.equal(sanitizeTranslatedText('"a" and "b"'), '"a" and "b"');

  // detectInvalidTranslation catches leaks, prompt echoes, wrong tasks, and untranslated outputs.
  assert.equal(
    detectInvalidTranslation(
      echoedSource,
      '**Thinking Process:**\n\nThe user wants me to translate...',
      '简体中文',
    ),
    'thinking_leak',
  );
  assert.equal(
    detectInvalidTranslation(
      echoedSource,
      'You are a precise technical translator. Translate the AI internal reasoning below into 简体中文.',
      '简体中文',
    ),
    'prompt_echo',
  );
  assert.equal(
    detectInvalidTranslation(
      echoedSource,
      'Here is a polished version of your text:\n\nTraceback repetitions...',
      '简体中文',
    ),
    'wrong_task',
  );
  assert.equal(
    detectInvalidTranslation(
      echoedSource,
      '以下是几个不同长度和风格的英文版本，供你参考：\n\n1. Concise version',
      '简体中文',
    ),
    'wrong_task',
  );
  assert.equal(
    detectInvalidTranslation(
      echoedSource,
      'Traceback repetitions around adapter integration suggest a hidden exception during wrapper application and injection.',
      '简体中文',
    ),
    'wrong_language',
  );
  assert.equal(
    detectInvalidTranslation(
      echoedSource,
      '适配器集成周围的 Traceback 重复提示在 `wrapper` 应用期间存在隐藏异常，正在检查 `model_wrapper` 兼容性。',
      '简体中文',
    ),
    null,
  );
  assert.equal(
    detectInvalidTranslation(
      'First English thought block explaining architecture.',
      '【译#1】<source_text>\nFirst ',
      '简体中文',
    ),
    null,
  );
});

test('Utility AI disables thinking by default across providers, falls back on HTTP 400, and raises title maxOutputTokens', async (t) => {
  assert.deepEqual(
    buildUtilityNoThinkingOptions({
      provider: 'openai-compatible',
      model: 'qwen4-35b-a3b',
      baseUrl: 'https://llm-509x.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    }),
    {
      providerOptions: {
        utilityOpenaiCompatible: { enable_thinking: false },
      },
    },
  );
  assert.deepEqual(
    buildUtilityNoThinkingOptions({
      provider: 'openai-compatible',
      model: 'doubao-seed-1.6',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    }),
    {
      providerOptions: {
        utilityOpenaiCompatible: { thinking: { type: 'disabled' } },
      },
    },
  );
  assert.deepEqual(
    buildUtilityNoThinkingOptions({
      provider: 'openai',
      model: 'gpt-4o-mini',
    }),
    { reasoning: 'none' },
  );
  assert.deepEqual(
    buildUtilityNoThinkingOptions({
      provider: 'anthropic',
      model: 'claude-3-5-haiku-latest',
    }),
    { reasoning: 'none' },
  );
  assert.deepEqual(
    buildUtilityNoThinkingOptions({
      provider: 'google',
      model: 'gemini-2.5-flash',
    }),
    { reasoning: 'none' },
  );
  assert.deepEqual(
    buildUtilityNoThinkingOptions({
      provider: 'chatgpt-oauth',
      model: 'gpt-5-mini',
    }),
    { reasoning: 'none' },
  );

  const observedCalls: Array<{
    reasoning?: unknown;
    providerOptions?: unknown;
    maxOutputTokens?: number;
  }> = [];

  const { repos, utilityAi } = createHarness(t, {
    resolveModel: () => new MockLanguageModelV4({ modelId: 'mock-utility' }),
    streamText: (opts) => {
      observedCalls.push({
        reasoning: opts.reasoning,
        providerOptions: opts.providerOptions,
        maxOutputTokens: opts.maxOutputTokens,
      });
      const callIdx = observedCalls.length;
      return {
        fullStream: (async function* () {
          if (callIdx === 1) {
            const err = Object.assign(new Error('HTTP 400: extra_forbidden enable_thinking'), {
              statusCode: 400,
            });
            throw err;
          }
          yield { type: 'text-delta', id: `ok-${callIdx}`, text: '精简标题结果' };
        })(),
      };
    },
  });

  repos.settings.setMany({
    openaiApiKey: 'sk-test-key',
    utilityAiProvider: 'openai-compatible',
    utilityAiModel: 'qwen4-35b-a3b',
  });

  // First call tries enable_thinking: false, hits HTTP 400, retries once without it and succeeds.
  const title1 = await utilityAi.generateSessionTitle({
    messages: [],
    plan: '# Plan: Speed Optimization\n\n- Disable thinking',
  });
  assert.equal(title1, '精简标题结果');
  assert.equal(observedCalls.length, 2);
  assert.deepEqual(observedCalls[0].providerOptions, {
    utilityOpenaiCompatible: { enable_thinking: false },
  });
  assert.equal(observedCalls[0].maxOutputTokens, 256);
  assert.equal(observedCalls[1].providerOptions, undefined);
  assert.equal(observedCalls[1].maxOutputTokens, 256);

  // Subsequent call for the same target skips enable_thinking immediately due to cached fallback.
  const translated = await utilityAi.translateReasoning('Checking cache bypass after 400 fallback.');
  assert.equal(translated, '精简标题结果');
  assert.equal(observedCalls.length, 3);
  assert.equal(observedCalls[2].providerOptions, undefined);
});

test('createUtilityLanguageModel preserves utility-openai-compatible provider name and error messages', async () => {
  const compatModel = createUtilityLanguageModel({
    provider: 'openai-compatible',
    model: 'qwen-plus',
    apiKey: 'sk-util-test',
    baseUrl: 'https://compat.example.com/v1',
    hasDedicatedApiKey: true,
    apiKeySource: 'dedicated',
    configured: true,
    targetLanguage: '简体中文',
    translateReasoning: false,
    translatePlan: false,
    autoTitleOnPlan: false,
    safetyGuardAskUserReview: true,
  });
  assert.ok(typeof compatModel !== 'string');
  assert.equal(compatModel.provider, 'utility-openai-compatible.chat');
  assert.ok('prepareRequest' in compatModel && typeof compatModel.prepareRequest === 'function');
  const prepared = await compatModel.prepareRequest({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
    providerOptions: buildUtilityNoThinkingOptions({
      provider: 'openai-compatible',
      model: 'qwen4-35b-a3b',
      baseUrl: 'https://compat.example.com/v1',
    }).providerOptions,
  });
  assert.deepEqual(prepared.warnings, []);
  assert.equal(prepared.body.enable_thinking, false);

  assert.throws(
    () =>
      createUtilityLanguageModel({
        provider: 'chatgpt-oauth',
        model: 'gpt-5-mini',
        hasDedicatedApiKey: false,
        apiKeySource: 'oauth',
        configured: true,
        targetLanguage: '简体中文',
        translateReasoning: false,
        translatePlan: false,
        autoTitleOnPlan: false,
        safetyGuardAskUserReview: true,
      }),
    /当前服务端未启用 ChatGPT 订阅授权/,
  );
});
