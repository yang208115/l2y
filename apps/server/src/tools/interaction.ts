import crypto from 'node:crypto';
import { AskQuestionItemSchema } from '@l2y/shared';
import { z } from 'zod';
import type { LocalToolDef } from './registry.js';

export const askQuestionTool: LocalToolDef<
  z.ZodObject<{
    questions: z.ZodArray<typeof AskQuestionItemSchema>;
  }>
> = {
  name: 'ask_question',
  label: '交互式提问',
  description: 'Present structured single-choice or multi-choice confirmation questions to the user in the chat UI and pause for their answer.',
  userDescription: '向主人弹出结构化单选/多选确认卡片，便于需求澄清与方案拍板。',
  scope: 'always',
  category: 'interaction',
  requiresApproval: false,
  inputSchema: z.object({
    questions: z.array(AskQuestionItemSchema).min(1).max(5),
  }),
  async execute(input, ctx) {
    ctx.signal?.throwIfAborted();
    ctx.emitQuestion?.({
      toolCallId: ctx.toolCallId || crypto.randomUUID(),
      questions: input.questions,
    });
    return 'Questions shown to the user in an interactive card. Waiting for the user to respond.';
  },
};
