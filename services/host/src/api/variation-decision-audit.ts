import type { MiddlewareHandler } from 'hono';
import { tenantOf, txOf } from '@cog/service-kit';
import { auditRecord, insertAuditRecord } from '@cog/workflow';
import { CTX_CHECKED_EVIDENCE } from './client-decision-evidence.js';

/**
 * A client's decision on a variation goes on the audit trail, whether staff recorded it (RPT-C-28) or the client signed it in
 * the portal.
 *
 * The decision raises the contract value, and until it named who recorded it nothing did: the staff route stored the
 * signatory's typed name and nobody to answer for it. The route belongs to projects, which may not import workflow, so
 * the composition root writes the audit row: after the handler, in the same transaction as the decision, only when the
 * decision was recorded (200). The actor is the context's principal (`auditRecord`), never anything in the request.
 */
export function auditClientDecision(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    if (c.req.method !== 'POST' || c.res.status !== 200) return;
    const decided = (await c.res.clone().json()) as { id: string; state: string; signedBy: string | null };
    // The document an approval was recorded against, if `requireClientDecisionEvidence` checked one. Never the body: a client
    // signing in the portal is asked for no evidence, so whatever their request carried would go on the trail unchecked.
    const checked = c.get(CTX_CHECKED_EVIDENCE as never) as string | undefined;
    const evidence = checked === undefined ? {} : { evidenceDocumentId: checked };
    await insertAuditRecord(
      txOf(c),
      auditRecord(tenantOf(c), {
        action: 'change_order.decided',
        entityType: 'change_order',
        entityId: decided.id,
        before: { state: 'pending_client' },
        after: { state: decided.state, signedBy: decided.signedBy, ...evidence },
      }),
    );
  };
}
