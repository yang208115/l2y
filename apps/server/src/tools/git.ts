import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { resolveInWorkspace } from './fs.js';
import type { LocalToolDef } from './registry.js';

const execFileAsync = promisify(execFile);
const MAX_DIFF_CHARS = 40 * 1024;

export const gitStatusDiffTool: LocalToolDef<
  z.ZodObject<{
    statOnly: z.ZodOptional<z.ZodBoolean>;
    staged: z.ZodOptional<z.ZodBoolean>;
    includeLog: z.ZodOptional<z.ZodBoolean>;
    path: z.ZodOptional<z.ZodString>;
  }>
> = {
  name: 'git_status_diff',
  label: '查看 Git 状态与差异',
  description: 'Inspect git status, unstaged or staged diff, and optional recent commits in the bound workspace.',
  userDescription: '检查当前工作区 Git 状态、暂存/未暂存差异及最近提交记录。',
  scope: 'workspace',
  category: 'workspace_read',
  requiresApproval: false,
  inputSchema: z.object({
    statOnly: z.boolean().optional(),
    staged: z.boolean().optional(),
    includeLog: z.boolean().optional(),
    path: z.string().optional(),
  }),
  async execute(input, ctx) {
    ctx.signal?.throwIfAborted();
    if (!ctx.workspacePath?.trim()) {
      throw new Error('Workspace path is not bound.');
    }

    let inRepo = false;
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], {
        cwd: ctx.workspacePath,
        signal: ctx.signal,
        timeout: 5000,
      });
      inRepo = stdout.trim() === 'true';
    } catch {
      inRepo = false;
    }

    if (!inRepo) {
      return 'Current workspace is not a Git repository.';
    }

    let pathspec: string[] = [];
    if (input.path?.trim()) {
      const absTarget = resolveInWorkspace(ctx.workspacePath, input.path);
      const rel = path.relative(path.resolve(ctx.workspacePath), absTarget) || '.';
      pathspec = ['--', rel];
    }

    const { stdout: status } = await execFileAsync('git', ['status', '--short', ...pathspec], {
      cwd: ctx.workspacePath,
      signal: ctx.signal,
      timeout: 5000,
    });

    const diffArgs = ['diff'];
    if (input.staged) diffArgs.push('--cached');
    if (input.statOnly) diffArgs.push('--stat');
    diffArgs.push(...pathspec);

    const { stdout: rawDiff } = await execFileAsync('git', diffArgs, {
      cwd: ctx.workspacePath,
      signal: ctx.signal,
      timeout: 5000,
      maxBuffer: 2 * 1024 * 1024,
    });

    const diff = rawDiff.length > MAX_DIFF_CHARS
      ? `${rawDiff.slice(0, MAX_DIFF_CHARS)}\n... (diff truncated at 40 KiB)`
      : rawDiff;

    const sections = [
      '# git status --short',
      status.trim() || '(clean)',
      '',
      `# git ${diffArgs.join(' ')}`,
      diff.trim() || (input.staged ? '(no staged diff)' : '(no unstaged diff)'),
    ];

    if (input.includeLog) {
      const logOut = await execFileAsync('git', ['log', '--oneline', '-n', '5', ...pathspec], {
        cwd: ctx.workspacePath,
        signal: ctx.signal,
        timeout: 5000,
      })
        .then((res) => res.stdout.trim())
        .catch(() => '');
      sections.push('', '# git log --oneline -n 5', logOut || '(no commits yet)');
    }

    return sections.join('\n');
  },
};
