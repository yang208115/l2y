import { Hono } from 'hono';
import { ResolveApprovalInputSchema } from '@l2y/shared';
import type { ApprovalGate } from '../core/approvals.js';
import type { ApprovalRepo } from '../db/repos.js';

export function createApprovalRoutes(repo: ApprovalRepo, gate: ApprovalGate): Hono {
  const app = new Hono();

  app.get('/pending', (c) => {
    const roomId = c.req.query('roomId');
    return c.json({ approvals: repo.listPending(roomId) });
  });

  app.post('/:id/resolve', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json();
    const parsed = ResolveApprovalInputSchema.parse(body);
    const result = gate.resolveDetailed(id, parsed.approved);
    if (!result) {
      return c.json({ error: 'Approval request not found' }, 404);
    }
    const requestedStatus = parsed.approved ? 'approved' : 'denied';
    if (!result.transitioned && result.approval.status !== requestedStatus) {
      return c.json(
        {
          error: `Approval request already resolved as ${result.approval.status}`,
          approval: result.approval,
        },
        409,
      );
    }
    return c.json({ approval: result.approval });
  });

  return app;
}
