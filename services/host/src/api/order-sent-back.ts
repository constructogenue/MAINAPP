import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { principalsHoldingRole } from '@cog/identity';
import { PURCHASE_ORDER_ENTITY_TYPE, PurchaseOrderNotFound, loadApprovalSubject } from '@cog/procurement';
import { tenantOf, txOf } from '@cog/service-kit';
import { loadStages, notifiableStaff, notify } from '@cog/workflow';

/**
 * Changing what an order says sends it back to draft (RPT-D-4), and the people it concerned were told it was approved, or
 * asked to approve it. The route belongs to procurement, which may not import workflow or identity, so the composition root
 * tells them: after the handler, in the edit's own transaction, only if the edit sent it back.
 */
export function tellWhenSentBack(): MiddlewareHandler {
  return async (c, next) => {
    const id = c.req.param('id') ?? '';
    if (c.req.method !== 'PATCH' || !z.uuid().safeParse(id).success) return next();

    const tx = txOf(c);
    const before = await loadApprovalSubject(tx, id).catch((error: unknown) => {
      if (error instanceof PurchaseOrderNotFound) return null;
      throw error;
    });
    await next();
    if (c.res.status !== 200 || before === null || (before.state !== 'approved' && before.state !== 'pending_approval')) return;
    if ((await loadApprovalSubject(tx, id)).state !== 'draft') return;

    const ctx = tenantOf(c);
    const tell = async (recipientId: string, summary: string): Promise<void> => {
      if (recipientId === ctx.principal.id) return;
      await notify(tx, ctx.tenantId, { recipientId, actorId: ctx.principal.id, kind: 'approval_decided', summary, entityType: 'purchase_order', entityId: id });
    };

    for (const raiser of await notifiableStaff(tx, [before.requesterId])) {
      await tell(raiser, 'Your purchase order was changed, so it is a draft again and needs sending for approval.');
    }
    // whoever was asked at submission: they are the ones with a request that no longer stands
    if (before.state === 'pending_approval') {
      const first = [...(await loadStages(tx, PURCHASE_ORDER_ENTITY_TYPE))].sort((a, b) => a.sequence - b.sequence)[0];
      if (first !== undefined && first.approverRole !== '') {
        for (const approver of await principalsHoldingRole(tx, first.approverRole)) {
          if (approver === before.requesterId) continue;
          await tell(approver, 'A purchase order you were asked to approve was changed. It is a draft again, and nothing waits for you on it.');
        }
      }
    }
  };
}
