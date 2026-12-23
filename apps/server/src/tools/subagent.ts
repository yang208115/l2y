import { z } from 'zod';
import type { LocalToolDef } from './registry.js';

export const DelegateAgentInputSchema = z.object({
  role: z.string().trim().min(1).max(80).optional()
    .describe('Short display label for the temporary sub-agent (e.g. "Concurrency Reviewer", "Frontend Auditor")'),
  task: z.string().trim().min(1).max(12_000)
    .describe('Clear, self-contained task instruction for the sub-agent'),
  instructions: z.string().trim().max(8_000).optional()
    .describe('Optional role-specific system instructions for a temporary sub-agent (ignored when targeting a plugin agent)'),
  context: z.string().max(16_000).optional()
    .describe('Optional background facts, constraints, or file excerpts'),
  tools: z.array(z.string().trim().min(1).max(120)).max(32).optional()
    .describe('Optional tool allowlist narrowing sub-agent permissions (intersected with parent allowed tools; defaults to safe read-only subset)'),
  maxSteps: z.number().int().min(1).max(20).optional()
    .describe('Optional maximum reasoning/tool steps (1-20, default 12)'),
  agent: z.string().trim().min(1).max(80).optional()
    .describe('Optional enabled plugin agent slug/id; omit to spawn a temporary sub-agent on demand'),
});

export type DelegateAgentInput = z.infer<typeof DelegateAgentInputSchema>;

export const delegateAgentTool: LocalToolDef<typeof DelegateAgentInputSchema> = {
  name: 'delegate_agent',
  label: '委派子智能体',
  description:
    'Spawn an ephemeral temporary sub-agent (omit "agent") with isolated context and narrowed tools to handle a focused sub-task, or optionally delegate to an enabled plugin agent by passing "agent". Multiple independent delegate_agent calls may be issued in parallel in the same turn (runtime enforces bounded concurrency).',
  userDescription: '按需创建临时子智能体（或委派已启用的插件智能体）以独立上下文并行处理子任务并汇总结果。',
  scope: 'always',
  category: 'agents',
  requiresApproval: false,
  inputSchema: DelegateAgentInputSchema,
  async execute(input, ctx) {
    ctx.signal?.throwIfAborted();
    if (!ctx.delegateAgent) {
      throw new Error('Sub-agent delegation is not available in this context.');
    }
    return ctx.delegateAgent(input, ctx);
  },
};
