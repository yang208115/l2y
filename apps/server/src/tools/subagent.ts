import { z } from 'zod';
import type { LocalToolDef } from './registry.js';

export const delegateAgentTool: LocalToolDef<
  z.ZodObject<{
    agent: z.ZodString;
    task: z.ZodString;
    context: z.ZodOptional<z.ZodString>;
  }>
> = {
  name: 'delegate_agent',
  label: '委派自定义智能体',
  description:
    'Delegate a focused sub-task to one of the enabled Custom Agents (sub-agents) and get back its final report.',
  userDescription: '将子任务委派给已启用的自定义智能体（Sub-Agent）独立执行并汇总结果。',
  scope: 'always',
  category: 'agents',
  requiresApproval: false,
  inputSchema: z.object({
    agent: z.string().trim().min(1).describe('Target custom agent slug or name'),
    task: z.string().trim().min(1).max(12_000).describe('Clear, self-contained task instruction for the sub-agent'),
    context: z.string().max(16_000).optional().describe('Optional background facts or file excerpts'),
  }),
  async execute(input, ctx) {
    ctx.signal?.throwIfAborted();
    if (!ctx.delegateAgent) {
      throw new Error('Custom sub-agent delegation is not available in this context.');
    }
    return ctx.delegateAgent(input, ctx);
  },
};
