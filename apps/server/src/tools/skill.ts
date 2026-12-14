import path from 'node:path';
import { z } from 'zod';
import type { LocalToolDef } from './registry.js';

export const useSkillTool: LocalToolDef<
  z.ZodObject<{
    name: z.ZodString;
  }>
> = {
  name: 'use_skill',
  label: '加载技能指令',
  description:
    'Load the full instructions of an available skill by its slug or name when a task matches that skill.',
  userDescription: '按需加载已启用技能（Skill）的完整 Markdown 操作指南，支持渐进式披露。',
  scope: 'always',
  category: 'skills',
  requiresApproval: false,
  inputSchema: z.object({
    name: z.string().trim().min(1).describe('Skill slug or name, e.g. code-review'),
  }),
  async execute(input, ctx) {
    ctx.signal?.throwIfAborted();
    const skills = ctx.availableSkills ?? [];
    if (skills.length === 0) {
      return 'No skills are currently available for this agent.';
    }

    const needle = input.name.trim().toLowerCase().replace(/^\/+/, '');
    const match = skills.find(
      (s) =>
        s.slug.toLowerCase() === needle
        || s.id.toLowerCase() === needle
        || s.name.toLowerCase() === needle,
    );

    if (!match) {
      const available = skills.map((s) => `${s.slug} (${s.name})`).join(', ');
      return `Skill "${input.name}" was not found. Available skills: ${available}`;
    }

    const headerLines = [
      `# Skill: ${match.name} (${match.slug})`,
      ...(match.description ? [`Description: ${match.description}`] : []),
      ...(match.filePath ? [`Source directory: ${path.dirname(match.filePath)}`] : []),
      '',
      match.content,
    ];
    return headerLines.join('\n');
  },
};
