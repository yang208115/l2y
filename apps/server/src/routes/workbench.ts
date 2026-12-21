import { Hono } from 'hono';
import { registerWorkbenchFileRoutes } from './workbench/file-ops.js';
import { parseUnifiedGitDiff, registerWorkbenchGitDiffRoutes } from './workbench/git-diff.js';
import { registerWorkbenchTerminalRoutes } from './workbench/terminal-routes.js';
import {
  isAllowedLocalRequest,
  type GitDiffScope,
  type GitFileStatus,
  type WorkbenchFilePayload,
  type WorkbenchGitDiffFile,
  type WorkbenchGitDiffResponse,
  type WorkbenchRoutesOptions,
  type WorkbenchTreeEntry,
} from './workbench/types-and-guards.js';

export type {
  GitDiffScope,
  GitFileStatus,
  WorkbenchFilePayload,
  WorkbenchGitDiffFile,
  WorkbenchGitDiffResponse,
  WorkbenchRoutesOptions,
  WorkbenchTreeEntry,
};
export { parseUnifiedGitDiff };

export function createWorkbenchRoutes(options: WorkbenchRoutesOptions): Hono {
  const app = new Hono();

  app.use('*', async (c, next) => {
    if (!options.available) {
      return c.json(
        {
          error: '工作台本地能力仅在回环地址（127.0.0.1）模式下可用',
          code: 'LOOPBACK_ONLY',
        },
        403,
      );
    }
    if (!isAllowedLocalRequest(c)) {
      return c.json({ error: '禁止跨站访问本地工作台接口', code: 'FORBIDDEN_ORIGIN' }, 403);
    }
    await next();
  });

  registerWorkbenchFileRoutes(app);
  registerWorkbenchGitDiffRoutes(app);
  registerWorkbenchTerminalRoutes(app, options);

  return app;
}
