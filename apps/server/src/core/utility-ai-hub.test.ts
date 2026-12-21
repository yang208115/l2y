import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { RoomStreamEvent } from '@l2y/shared';
import { MockLanguageModelV4 } from 'ai/test';
import { formatPlanPrefix, UTILITY_PLAN_SHARED_INSTRUCTIONS } from './utility-ai.js';
import { createHarness } from './utility-ai.test-helpers.js';

test('RoomHub auto-translates closed & trailing reasoning segments and reconciles post-completion arrivals', async (t) => {
  const calls: Array<{ instructions: string; prompt: string }> = [];
  let releaseSecondTranslation!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecondTranslation = resolve;
  });

  const { repos, bus, adapters, hub, workspacePath } = createHarness(t, {
    resolveModel: () => new MockLanguageModelV4({ modelId: 'mock-utility' }),
    streamText: (opts) => {
      const instructions = String(opts.instructions ?? '');
      const prompt = String((opts.messages?.[0] as { content?: unknown })?.content ?? '');
      calls.push({ instructions, prompt });
      const callIdx = calls.length;
      return {
        fullStream: (async function* () {
          if (callIdx === 2) {
            await secondGate;
          }
          yield {
            type: 'text-delta',
            id: `t-${callIdx}`,
            text: `【译#${callIdx}】${prompt.slice(0, 20)}`,
          };
        })(),
      };
    },
  });

  repos.settings.setMany({
    openaiApiKey: 'sk-test-key',
    utilityAiProvider: 'openai-compatible',
    utilityAiModel: 'fast-mini',
    utilityAiTranslateReasoning: '1',
    utilityAiTranslatePlan: '0',
    utilityAiAutoTitleOnPlan: '0',
  });

  adapters.register({
    kind: 'personal',
    healthCheck: async () => ({ kind: 'personal', ok: true }),
    run: async (ctx) => {
      ctx.emit({ type: 'reasoning_delta', delta: 'First English thought block explaining architecture.' });
      ctx.emit({ type: 'text_delta', delta: 'Middle status update.' });
      // Allow the first mid-turn translation to resolve before completing.
      await delay(30);
      ctx.emit({ type: 'reasoning_delta', delta: 'Second English thought block checking edge cases.' });
      ctx.emit({ type: 'completed', finalText: 'Middle status update.' });
    },
    cancel: async () => {},
  });

  const room = repos.rooms.create({ title: '新对话', workspacePath }, 'default-personal');
  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  hub.dispatchMessage(room.id, { content: 'Inspect reasoning translation', inputArtifactIds: [] });

  // Wait for message_created from completed turn before releasing the second translation.
  while (!events.some((e) => e.type === 'message_created' && e.message.senderType === 'personal')) {
    await delay(15);
  }
  const initialMsg = repos.messages.listByRoom(room.id).find((m) => m.senderType === 'personal')!;
  const initialReasoningSegs = initialMsg.segments?.filter((s) => s.type === 'reasoning') ?? [];
  assert.equal(initialReasoningSegs.length, 2);
  assert.match(initialReasoningSegs[0].translatedContent ?? '', /^【译#1】/);
  assert.equal(initialReasoningSegs[1].translatedContent, undefined);

  // Release the second translation after completion and verify message_updated & DB persistence.
  releaseSecondTranslation();
  while (
    !repos.messages
      .getById(initialMsg.id)
      ?.segments?.every((s) => s.type !== 'reasoning' || Boolean(s.translatedContent))
  ) {
    await delay(15);
  }
  const updatedMsg = repos.messages.getById(initialMsg.id)!;
  const updatedReasoningSegs = updatedMsg.segments?.filter((s) => s.type === 'reasoning') ?? [];
  assert.match(updatedReasoningSegs[0].translatedContent ?? '', /^【译#1】/);
  assert.match(updatedReasoningSegs[1].translatedContent ?? '', /^【译#2】/);
  assert.ok(updatedMsg.reasoningTranslated?.includes('【译#2】'));
});

test('RoomHub translates Agy plan and generates context-aware room title without overwriting manual or AI titles', async (t) => {
  const titlePrompts: string[] = [];
  const callSequence: Array<{ kind: 'plan' | 'title'; instructions: string; prompt: string }> = [];
  const { repos, bus, adapters, app, workspacePath } = createHarness(t, {
    resolveModel: () => new MockLanguageModelV4({ modelId: 'mock-utility' }),
    streamText: (opts) => {
      const instructions = String(opts.instructions ?? '');
      const prompt = String((opts.messages?.[0] as { content?: unknown })?.content ?? '');
      const isTitle = prompt.includes('session title');
      callSequence.push({ kind: isTitle ? 'title' : 'plan', instructions, prompt });
      return {
        fullStream: (async function* () {
          if (isTitle) {
            titlePrompts.push(prompt);
            yield { type: 'text-delta', id: 'title', text: '「认证模块重构与测试计划」' };
          } else {
            yield {
              type: 'text-delta',
              id: 'plan',
              text: '# 实施计划：认证模块重构\n\n- 更新 `src/auth.ts` 并补充单元测试',
            };
          }
        })(),
      };
    },
  });

  repos.settings.setMany({
    openaiApiKey: 'sk-test-key',
    utilityAiProvider: 'openai-compatible',
    utilityAiModel: 'fast-mini',
    utilityAiTranslateReasoning: '1',
    utilityAiTranslatePlan: '1',
    utilityAiAutoTitleOnPlan: '1',
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    run: async (ctx) => {
      // Empty plan update should be ignored; full plan update triggers translation + title.
      ctx.emit({ type: 'plan_exited', toolCallId: 'p_agy_1', plan: '' });
      ctx.emit({
        type: 'plan_exited',
        toolCallId: 'p_agy_1',
        plan: '# Plan: Refactor Auth Module\n\n- Update `src/auth.ts` and add unit tests',
      });
      ctx.emit({ type: 'completed', finalText: '' });
    },
    cancel: async () => {},
  });

  const room = repos.rooms.create({ title: '新对话', workspacePath }, 'default-personal');
  // Seed earlier user/assistant context to verify full room context reaches title generation.
  repos.messages.create({
    roomId: room.id,
    senderType: 'user',
    senderName: '主人',
    content: '我们先讨论下现有登录 token 过期逻辑的问题',
    artifactIds: [],
    createdAt: Date.now() - 2000,
  });

  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  const sendRes = await app.request(`/api/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      content: '@agy 请基于上下文输出重构计划',
      targetAgent: 'agy',
      inputArtifactIds: [],
    }),
  });
  assert.equal(sendRes.status, 201);

  while (
    repos.rooms.getById(room.id)?.title !== '认证模块重构与测试计划'
    || !repos.messages
      .listByRoom(room.id)
      .some((m) =>
        m.segments?.some((s) => s.type === 'plan_exit' && Boolean(s.translatedPlan)),
      )
  ) {
    await delay(15);
  }

  assert.equal(titlePrompts.length, 1);
  assert.match(titlePrompts[0], /我们先讨论下现有登录 token 过期逻辑的问题/);
  assert.match(titlePrompts[0], /请基于上下文输出重构计划/);
  assert.match(titlePrompts[0], /# Plan: Refactor Auth Module/);
  assert.equal(repos.rooms.getTitleSource(room.id), 'ai');

  // Verify translatePlan ran BEFORE generateSessionTitle and both share identical instructions & plan prefix.
  assert.equal(callSequence.length >= 2, true);
  assert.equal(callSequence[0].kind, 'plan');
  assert.equal(callSequence[1].kind, 'title');
  assert.equal(callSequence[0].instructions, UTILITY_PLAN_SHARED_INSTRUCTIONS);
  assert.equal(callSequence[1].instructions, UTILITY_PLAN_SHARED_INSTRUCTIONS);
  const expectedPrefix = formatPlanPrefix(
    '# Plan: Refactor Auth Module\n\n- Update `src/auth.ts` and add unit tests',
  );
  assert.equal(callSequence[0].prompt.startsWith(expectedPrefix), true);
  assert.equal(callSequence[1].prompt.startsWith(expectedPrefix), true);

  const agyMsg = repos.messages.listByRoom(room.id).find((m) => m.senderType === 'agy')!;
  const planSeg = agyMsg.segments?.find((s) => s.type === 'plan_exit');
  assert.equal(planSeg?.type, 'plan_exit');
  assert.match(planSeg.translatedPlan ?? '', /实施计划：认证模块重构/);

  // A second plan in the same room should NOT overwrite the AI-generated title.
  await app.request(`/api/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      content: '@agy 再补充第二个阶段计划',
      targetAgent: 'agy',
      inputArtifactIds: [],
    }),
  });
  await delay(60);
  assert.equal(titlePrompts.length, 1);
  assert.equal(repos.rooms.getById(room.id)?.title, '认证模块重构与测试计划');

  // Manually renamed room must never be overwritten by autoTitleOnPlan.
  const manualRoom = repos.rooms.create({ title: '我的固定标题', workspacePath }, 'default-personal');
  assert.equal(repos.rooms.getTitleSource(manualRoom.id), 'manual');
  await app.request(`/api/rooms/${manualRoom.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      content: '@agy 输出计划',
      targetAgent: 'agy',
      inputArtifactIds: [],
    }),
  });
  await delay(60);
  assert.equal(repos.rooms.getById(manualRoom.id)?.title, '我的固定标题');
  assert.equal(repos.rooms.getTitleSource(manualRoom.id), 'manual');
});

test('Utility AI failure does not break agent tasks and on-demand endpoints work for legacy plans & manual title', async (t) => {
  let shouldFail = true;
  const { repos, bus, adapters, app, hub, workspacePath } = createHarness(t, {
    resolveModel: () => new MockLanguageModelV4({ modelId: 'mock-utility' }),
    streamText: (opts) => {
      const prompt = String((opts.messages?.[0] as { content?: unknown })?.content ?? '');
      return {
        fullStream: (async function* () {
          if (shouldFail) {
            throw new Error('upstream utility rate limit');
          }
          if (prompt.includes('session title')) {
            yield { type: 'text-delta', id: 't', text: '手动提炼的会话标题' };
          } else {
            yield { type: 'text-delta', id: 'x', text: '手动翻译完成内容' };
          }
        })(),
      };
    },
  });

  repos.settings.setMany({
    openaiApiKey: 'sk-test-key',
    utilityAiProvider: 'openai-compatible',
    utilityAiModel: 'fast-mini',
    utilityAiTranslateReasoning: '1',
    utilityAiTranslatePlan: '1',
    utilityAiAutoTitleOnPlan: '1',
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    run: async (ctx) => {
      ctx.emit({ type: 'reasoning_delta', delta: 'English reasoning that will fail translation.' });
      ctx.emit({ type: 'plan_exited', toolCallId: 'p_err', plan: '# Plan: Fail Isolation' });
      ctx.emit({ type: 'completed', finalText: 'Agy finished cleanly.' });
    },
    cancel: async () => {},
  });

  const room = repos.rooms.create({ title: '新对话', workspacePath }, 'default-personal');
  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  hub.dispatchMessage(room.id, { content: '@agy run', targetAgent: 'agy', inputArtifactIds: [] });

  while (!events.some((e) => e.type === 'task_updated' && e.task.status === 'completed')) {
    await delay(15);
  }
  await delay(40);
  const agyMsg = repos.messages.listByRoom(room.id).find((m) => m.senderType === 'agy')!;
  assert.equal(agyMsg.content, 'Agy finished cleanly.');
  assert.ok(events.some((e) => e.type === 'translation_status' && e.status === 'error'));

  // Now recover utility AI and test manual translation on legacy hydrated exit_plan_mode message + manual title.
  shouldFail = false;
  const legacyRoom = repos.rooms.create({ title: '旧计划房间', workspacePath }, 'default-personal');
  repos.acpMessages.append({
    roomId: legacyRoom.id,
    taskId: 'legacy_task',
    direction: 'in',
    method: 'session/update',
    sessionUpdate: 'tool_call',
    payload: {
      params: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_legacy_plan',
          name: 'exit_plan_mode',
          rawInput: { plan: '# Plan: Legacy Migration\n\nDetails here' },
        },
      },
    },
  });
  const legacyMsg = repos.messages.create({
    roomId: legacyRoom.id,
    senderType: 'agy',
    senderName: 'agy',
    content: '',
    reasoning: 'Legacy English thought',
    toolCalls: [{ toolCallId: 'call_legacy_plan', toolName: 'exit_plan_mode', status: 'completed' }],
    taskId: 'legacy_task',
    artifactIds: [],
  });

  const translateLegacyPlanRes = await app.request(
    `/api/rooms/${legacyRoom.id}/messages/${legacyMsg.id}/translate`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'plan', toolCallId: 'call_legacy_plan', force: true }),
    },
  );
  assert.equal(translateLegacyPlanRes.status, 200);
  const translatedBody = (await translateLegacyPlanRes.json()) as {
    message: { segments?: Array<{ type: string; translatedPlan?: string }> };
  };
  assert.equal(
    translatedBody.message.segments?.find((s) => s.type === 'plan_exit')?.translatedPlan,
    '手动翻译完成内容',
  );

  const genTitleRes = await app.request(`/api/rooms/${legacyRoom.id}/generate-title`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(genTitleRes.status, 200);
  const genTitleBody = (await genTitleRes.json()) as { room: { title: string } };
  assert.equal(genTitleBody.room.title, '手动提炼的会话标题');
});

test('RoomHub still runs autoTitleOnPlan even if translatePlan fails', async (t) => {
  const { repos, bus, adapters, hub, workspacePath } = createHarness(t, {
    resolveModel: () => new MockLanguageModelV4({ modelId: 'mock-utility' }),
    streamText: (opts) => {
      const prompt = String((opts.messages?.[0] as { content?: unknown })?.content ?? '');
      const isTitle = prompt.includes('session title');
      return {
        fullStream: (async function* () {
          if (!isTitle) {
            throw new Error('plan translation failed');
          }
          yield { type: 'text-delta', id: 'title-ok', text: '容错后仍生成标题' };
        })(),
      };
    },
  });

  repos.settings.setMany({
    openaiApiKey: 'sk-test-key',
    utilityAiProvider: 'openai-compatible',
    utilityAiModel: 'fast-mini',
    utilityAiTranslateReasoning: '0',
    utilityAiTranslatePlan: '1',
    utilityAiAutoTitleOnPlan: '1',
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    run: async (ctx) => {
      ctx.emit({ type: 'plan_exited', toolCallId: 'p_resilient', plan: '# Plan: Resilient Title' });
      ctx.emit({ type: 'completed', finalText: '' });
    },
    cancel: async () => {},
  });

  const room = repos.rooms.create({ title: '新对话', workspacePath }, 'default-personal');
  const events: RoomStreamEvent[] = [];
  bus.subscribe(room.id, (evt) => events.push(evt));

  hub.dispatchMessage(room.id, { content: '@agy plan', targetAgent: 'agy', inputArtifactIds: [] });

  while (repos.rooms.getById(room.id)?.title !== '容错后仍生成标题') {
    await delay(15);
  }
  assert.equal(repos.rooms.getTitleSource(room.id), 'ai');
  assert.ok(events.some((e) => e.type === 'translation_status' && e.target === 'plan' && e.status === 'error'));
});

test('RoomHub auto-generates room title for Codex, Personal, and Agy non-plan Q&A turns without double-triggering or overwriting', async (t) => {
  const titlePrompts: string[] = [];
  let titleSeq = 0;
  const { repos, bus, adapters, hub, workspacePath } = createHarness(t, {
    resolveModel: () => new MockLanguageModelV4({ modelId: 'mock-utility' }),
    streamText: (opts) => {
      const prompt = String((opts.messages?.[0] as { content?: unknown })?.content ?? '');
      titlePrompts.push(prompt);
      const seq = ++titleSeq;
      return {
        fullStream: (async function* () {
          yield { type: 'text-delta', id: `title-${seq}`, text: `AI生成标题-${seq}` };
        })(),
      };
    },
  });

  repos.settings.setMany({
    openaiApiKey: 'sk-test-key',
    utilityAiProvider: 'openai-compatible',
    utilityAiModel: 'fast-mini',
    utilityAiTranslateReasoning: '0',
    utilityAiTranslatePlan: '0',
    utilityAiAutoTitleOnPlan: '1',
  });

  adapters.register({
    kind: 'codex',
    healthCheck: async () => ({ kind: 'codex', ok: true }),
    run: async (ctx) => {
      if (ctx.task.prompt.trim() === '/status') {
        ctx.emit({ type: 'completed', finalText: '### Codex Status\n- ready' });
        return;
      }
      if (ctx.task.prompt.includes('提问')) {
        ctx.emit({
          type: 'questions_asked',
          prompt: {
            toolCallId: 'q_codex_1',
            questions: [{ question: '需要修改前端还是后端？', options: ['前端', '后端'], isMultiSelect: false }],
          },
        });
        ctx.emit({ type: 'completed', finalText: '' });
        return;
      }
      ctx.emit({ type: 'completed', finalText: 'Codex 已评估插件架构方案并输出草案。' });
    },
    cancel: async () => {},
  });

  adapters.register({
    kind: 'agy',
    healthCheck: async () => ({ kind: 'agy', ok: true }),
    run: async (ctx) => {
      if (ctx.task.prompt.includes('出计划')) {
        ctx.emit({ type: 'plan_exited', toolCallId: 'p_agy_once', plan: '# Plan: Only Once' });
        ctx.emit({ type: 'completed', finalText: '已附上计划' });
        return;
      }
      ctx.emit({ type: 'completed', finalText: 'Agy 直接回答：不改代码，定位是相对路径解析问题。' });
    },
    cancel: async () => {},
  });

  // 1. Codex normal turn triggers auto-title once and includes Codex reply in prompt; second turn does not overwrite.
  const codexRoom = repos.rooms.create({ title: '新对话', workspacePath, participants: ['codex'] }, 'default-personal');
  hub.dispatchMessage(codexRoom.id, { content: '@codex 看看可不可以做插件设计', targetAgent: 'codex', inputArtifactIds: [] });
  while (repos.rooms.getTitleSource(codexRoom.id) !== 'ai') {
    await delay(15);
  }
  assert.equal(repos.rooms.getById(codexRoom.id)?.title, 'AI生成标题-1');
  assert.equal(titlePrompts.length, 1);
  assert.match(titlePrompts[0], /Codex 已评估插件架构方案并输出草案/);

  hub.dispatchMessage(codexRoom.id, { content: '@codex 第二轮追问', targetAgent: 'codex', inputArtifactIds: [] });
  await delay(60);
  assert.equal(titlePrompts.length, 1);
  assert.equal(repos.rooms.getById(codexRoom.id)?.title, 'AI生成标题-1');

  // 2. Agy pure Q&A turn without plan_exited triggers auto-title.
  const agyQaRoom = repos.rooms.create({ title: '新对话', workspacePath, participants: ['agy'] }, 'default-personal');
  hub.dispatchMessage(agyQaRoom.id, { content: '@agy 为什么不能侧边栏预览', targetAgent: 'agy', inputArtifactIds: [] });
  while (repos.rooms.getTitleSource(agyQaRoom.id) !== 'ai') {
    await delay(15);
  }
  assert.equal(repos.rooms.getById(agyQaRoom.id)?.title, 'AI生成标题-2');
  assert.equal(titlePrompts.length, 2);
  assert.match(titlePrompts[1], /Agy 直接回答：不改代码/);

  // 3. Housekeeping /status does NOT consume auto-title; subsequent real question DOES trigger it.
  const slashRoom = repos.rooms.create({ title: '新对话', workspacePath, participants: ['codex'] }, 'default-personal');
  const slashEvents: RoomStreamEvent[] = [];
  bus.subscribe(slashRoom.id, (evt) => slashEvents.push(evt));
  hub.dispatchMessage(slashRoom.id, { content: '/status', targetAgent: 'codex', inputArtifactIds: [] });
  while (!slashEvents.some((e) => e.type === 'task_updated' && e.task.status === 'completed')) {
    await delay(15);
  }
  await delay(50);
  assert.equal(titlePrompts.length, 2);
  assert.equal(repos.rooms.getTitleSource(slashRoom.id), 'first_message');

  hub.dispatchMessage(slashRoom.id, { content: '提问确认改造方向', targetAgent: 'codex', inputArtifactIds: [] });
  while (repos.rooms.getTitleSource(slashRoom.id) !== 'ai') {
    await delay(15);
  }
  assert.equal(titlePrompts.length, 3);
  assert.match(titlePrompts[2], /需要修改前端还是后端/);

  // 4. Agy turn WITH plan_exited triggers auto-title ONLY once (does not double-trigger on completed).
  const agyPlanRoom = repos.rooms.create({ title: '新对话', workspacePath, participants: ['agy'] }, 'default-personal');
  hub.dispatchMessage(agyPlanRoom.id, { content: '@agy 出计划', targetAgent: 'agy', inputArtifactIds: [] });
  while (repos.rooms.getTitleSource(agyPlanRoom.id) !== 'ai') {
    await delay(15);
  }
  await delay(50);
  assert.equal(titlePrompts.length, 4);
  assert.match(titlePrompts[3], /# Plan: Only Once/);
});
