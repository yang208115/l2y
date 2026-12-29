import assert from 'node:assert/strict';
import test from 'node:test';
import type { AskQuestionPrompt, StreamingDraft } from '@l2y/shared';
import {
  buildPrimaryQuestionOwnerMap,
  isUniqueQuestionToolCallId,
} from '../src/components/chat-timeline/questionDedup.ts';

function makePrompt(toolCallId: string, question = '按钮放哪里？'): AskQuestionPrompt {
  return {
    toolCallId,
    questions: [{ question, options: ['A', 'B'], isMultiSelect: false }],
  };
}

function makeDraft(questions?: AskQuestionPrompt): StreamingDraft {
  return {
    taskId: 'task-2',
    agent: 'agy',
    content: '正在修改...',
    reasoning: '',
    reasoningDurationMs: 0,
    toolCalls: [],
    status: 'running',
    startedAt: 1000,
    questions,
  };
}

test('buildPrimaryQuestionOwnerMap keeps first unique toolCallId owner and suppresses duplicate replays', () => {
  const prompt = makePrompt('call_8057892456770562805');
  const messages = [
    { id: 'msg-ask', questions: prompt },
    { id: 'msg-user' },
    { id: 'msg-after-answer', questions: prompt },
  ];

  const owners = buildPrimaryQuestionOwnerMap(messages);
  assert.equal(owners.forMessage(messages[0]), prompt);
  assert.equal(owners.forMessage(messages[1]), undefined);
  assert.equal(owners.forMessage(messages[2]), undefined);

  const staleDraft = owners.forDraft(makeDraft(prompt));
  assert.equal(staleDraft.questions, undefined);

  const freshPrompt = makePrompt('call_999999999');
  const freshDraft = owners.forDraft(makeDraft(freshPrompt));
  assert.equal(freshDraft.questions, freshPrompt);
});

test('buildPrimaryQuestionOwnerMap preserves generic fallback toolCallIds across separate messages', () => {
  assert.equal(isUniqueQuestionToolCallId('ask_question'), false);
  assert.equal(isUniqueQuestionToolCallId('codex_ask_question'), false);
  assert.equal(isUniqueQuestionToolCallId('call_123'), true);

  const p1 = makePrompt('ask_question', 'First?');
  const p2 = makePrompt('ask_question', 'Second?');
  const messages = [
    { id: 'm1', questions: p1 },
    { id: 'm2', questions: p2 },
  ];
  const owners = buildPrimaryQuestionOwnerMap(messages);
  assert.equal(owners.forMessage(messages[0]), p1);
  assert.equal(owners.forMessage(messages[1]), p2);
});
