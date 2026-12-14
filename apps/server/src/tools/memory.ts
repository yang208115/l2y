import path from 'node:path';
import { MemoryCategorySchema, MemoryScopeSchema } from '@l2y/shared';
import { z } from 'zod';
import type { LocalToolDef } from './registry.js';

export const rememberTool: LocalToolDef<
  z.ZodObject<{
    content: z.ZodString;
    scope: z.ZodDefault<typeof MemoryScopeSchema>;
    category: z.ZodDefault<typeof MemoryCategorySchema>;
    key: z.ZodOptional<z.ZodString>;
    pinned: z.ZodDefault<z.ZodBoolean>;
  }>
> = {
  name: 'remember',
  label: '写入长期记忆',
  description: 'Save or update a durable memory item across sessions (preference, fact, project convention, or instruction).',
  userDescription: '自动保存或按 key 更新跨会话长期记忆（支持全局与工作区隔离）。',
  scope: 'always',
  category: 'memory',
  requiresApproval: false,
  inputSchema: z.object({
    content: z.string().trim().min(1).max(2000),
    scope: MemoryScopeSchema.default('global'),
    category: MemoryCategorySchema.default('note'),
    key: z.string().trim().max(120).optional(),
    pinned: z.boolean().default(false),
  }),
  async execute(input, ctx) {
    ctx.signal?.throwIfAborted();
    if (!ctx.memories) {
      throw new Error('Memory store is not available.');
    }
    const requestedWorkspace = input.scope === 'workspace';
    const hasWorkspace = Boolean(ctx.workspacePath?.trim());
    const effectiveScope = requestedWorkspace && !hasWorkspace ? 'global' : input.scope;
    const { memory, updated } = ctx.memories.upsert({
      scope: effectiveScope,
      workspacePath: effectiveScope === 'workspace' ? ctx.workspacePath : '',
      category: input.category,
      key: input.key,
      content: input.content,
      pinned: input.pinned,
      source: 'agent',
    });

    const fallbackNote =
      requestedWorkspace && !hasWorkspace
        ? ' (no workspace bound, saved to global scope instead)'
        : '';
    return `${updated ? 'Updated' : 'Saved'} memory ${memory.id} [${memory.scope}/${memory.category}${memory.key ? `, key=${memory.key}` : ''}]${fallbackNote}: ${memory.content}`;
  },
};

export const recallMemoryTool: LocalToolDef<
  z.ZodObject<{
    query: z.ZodOptional<z.ZodString>;
    scope: z.ZodDefault<z.ZodEnum<{ all: 'all'; global: 'global'; workspace: 'workspace' }>>;
    limit: z.ZodDefault<z.ZodNumber>;
  }>
> = {
  name: 'recall_memory',
  label: '检索长期记忆',
  description: 'Search saved global and current-workspace long-term memories by keyword or list recent entries.',
  userDescription: '按关键字检索或列出全局与当前工作区的长期记忆条目。',
  scope: 'always',
  category: 'memory',
  requiresApproval: false,
  inputSchema: z.object({
    query: z.string().trim().optional(),
    scope: z.enum(['all', 'global', 'workspace']).default('all'),
    limit: z.number().int().min(1).max(50).default(15),
  }),
  async execute(input, ctx) {
    ctx.signal?.throwIfAborted();
    if (!ctx.memories) {
      throw new Error('Memory store is not available.');
    }
    const workspacePath = ctx.workspacePath?.trim() || '';
    if (input.scope === 'workspace' && !workspacePath) {
      return 'No workspace is bound to this session, so there are no workspace-scoped memories.';
    }

    const effectiveScope = !workspacePath
      ? 'global'
      : input.scope === 'all'
        ? undefined
        : input.scope;

    const list = ctx.memories.list({
      scope: effectiveScope,
      workspacePath: workspacePath || undefined,
      query: input.query,
      limit: input.limit,
    });

    if (list.length === 0) {
      return input.query
        ? `No matching memories found for "${input.query}".`
        : 'No memories stored yet.';
    }

    return list
      .map((item) => {
        const meta = [
          item.scope,
          item.category,
          item.pinned ? 'pinned' : '',
          item.key ? `key=${item.key}` : '',
        ]
          .filter(Boolean)
          .join('/');
        return `- [${item.id}] (${meta}) ${item.content}`;
      })
      .join('\n');
  },
};

export const forgetMemoryTool: LocalToolDef<
  z.ZodObject<{
    id: z.ZodOptional<z.ZodString>;
    key: z.ZodOptional<z.ZodString>;
  }>
> = {
  name: 'forget_memory',
  label: '遗忘长期记忆',
  description: 'Delete an outdated or incorrect memory entry by id or key.',
  userDescription: '按 ID 或 key 删除过时、错误的长期记忆条目。',
  scope: 'always',
  category: 'memory',
  requiresApproval: false,
  inputSchema: z
    .object({
      id: z.string().trim().min(1).optional(),
      key: z.string().trim().min(1).optional(),
    })
    .refine((val) => Boolean(val.id || val.key), {
      message: 'Either id or key must be provided.',
    }),
  async execute(input, ctx) {
    ctx.signal?.throwIfAborted();
    if (!ctx.memories) {
      throw new Error('Memory store is not available.');
    }
    const resolvedWs = ctx.workspacePath?.trim() ? path.resolve(ctx.workspacePath.trim()) : '';

    if (input.id) {
      const existing = ctx.memories.getById(input.id);
      if (!existing) {
        return `Memory ${input.id} was not found.`;
      }
      if (existing.scope === 'workspace' && existing.workspacePath !== resolvedWs) {
        throw new Error('Cannot delete memory belonging to a different workspace.');
      }
      const deleted = ctx.memories.delete(input.id);
      return deleted ? `Deleted memory ${input.id}.` : `Memory ${input.id} was not found.`;
    }

    const removed = ctx.memories.deleteByKey(input.key!, undefined, resolvedWs);
    return removed > 0
      ? `Deleted ${removed} memory entry(s) for key "${input.key}".`
      : `No accessible memory found for key "${input.key}".`;
  },
};
