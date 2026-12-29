import { Hono } from 'hono';
import type { ContextAnalysisService } from '../core/context-analysis.js';
import { resolveWorkspacePath } from './workspaces.js';

export const INDEPENDENT_WORKSPACE_SENTINEL = '__independent__';

export function createStatsRoutes(analyzer: ContextAnalysisService): Hono {
  const app = new Hono();

  app.get('/global', (c) => {
    const rawSince = c.req.query('sinceMs');
    const parsedSince = rawSince !== undefined && rawSince.trim() !== '' ? Number(rawSince) : undefined;
    const sinceMs =
      parsedSince !== undefined && Number.isFinite(parsedSince) && parsedSince > 0
        ? Math.trunc(parsedSince)
        : undefined;

    const rawTz = c.req.query('tzOffsetMinutes');
    const parsedTz = rawTz !== undefined && rawTz.trim() !== '' ? Number(rawTz) : undefined;
    const tzOffsetMinutes =
      parsedTz !== undefined && Number.isFinite(parsedTz) ? Math.trunc(parsedTz) : undefined;

    const rawWs = c.req.query('workspace');
    let workspacePath: string | undefined;
    if (rawWs !== undefined) {
      const trimmed = rawWs.trim();
      if (trimmed === INDEPENDENT_WORKSPACE_SENTINEL) {
        workspacePath = '';
      } else if (trimmed !== '') {
        workspacePath = resolveWorkspacePath(trimmed);
      }
    }

    c.header('Cache-Control', 'no-store');
    return c.json({
      stats: analyzer.getGlobalTokenStats({
        sinceMs,
        workspacePath,
        tzOffsetMinutes,
      }),
    });
  });

  return app;
}
