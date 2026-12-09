import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { HTTP_STATUS, decideChangeOrderInput, type ErrorCode } from '@cog/contracts';
import { tenantOf, txOf } from '@cog/service-kit';
import { loadEntitlements, loadPrincipalRoles } from '@cog/identity';
import { ChangeOrderNotFound, getChangeOrder } from '@cog/projects';
import { documentById, documentsFor } from '@cog/workflow';

/**
 * A client's approval of a variation, recorded by staff, is recorded with its evidence (RPT-C-28).
 *
 * The report's remedy: "a client approval only through the client portal or with captured evidence". The portal is the
 * client deciding for themselves; on the staff side the evidence is the client's signed approval, a document in the
 * vault registered against the variation, and the approval names it (`evidenceDocumentId`). An approval without it, or
 * naming a document that is not this variation's, is refused before anything is written. A rejection needs none: it
 * raises nothing. Once the variation is decided its documents are its record, and are kept.
 *
 * **In the host because it is composition**: the variation is projects', its evidence is workflow's, and neither may
 * import the other (the transporter declaration's evidence is held the same way, `vendor-declarations.ts`).
 */

const CHANGE_ORDER_ENTITY = 'change_order';

function refuse(c: Context, code: ErrorCode, message: string): Response {
  return c.json({ code, message, requestId: tenantOf(c).requestId }, HTTP_STATUS[code] as 400);
}

/** The variation, or `null` when there is none (another tenant's reads as none, under RLS). */
async function changeOrderOrNull(c: Context, id: string): Promise<Awaited<ReturnType<typeof getChangeOrder>> | null> {
  return getChangeOrder(txOf(c), id).catch((error: unknown) => {
    if (error instanceof ChangeOrderNotFound) return null;
    throw error;
  });
}

export const CTX_CHECKED_EVIDENCE = 'cog.checked-evidence' as const;

/** On the staff route that records a client's decision: an approval names a document registered against the variation. */
export function requireClientDecisionEvidence(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== 'POST') return next();
    // the route's own input: a body it will refuse anyway (no signatory, an unknown decision) is the route's to answer,
    // in its own words and details, so the evidence is judged only for a decision the route would record
    const body = decideChangeOrderInput.safeParse(await c.req.json().catch(() => null));
    if (!body.success || body.data.decision !== 'approve') return next();
    // from the path: a middleware's params are not always the route's (`role-change-guard.ts` met it on a wildcard mount)
    const [, projectId = '', changeOrderId = ''] = /\/projects\/([^/]+)\/change-orders\/([^/]+)\/decide$/.exec(c.req.path) ?? [];
    // a variation that is not under this project, or not at all, is the route's to answer (404, CF-RG-29): the evidence
    // is judged only for a variation the route would decide
    if (!z.uuid().safeParse(changeOrderId).success) return next();
    const changeOrder = await changeOrderOrNull(c, changeOrderId);
    if (changeOrder === null || changeOrder.projectId !== projectId) return next();
    // one no longer waiting on the client is the route's to refuse too (409: decided once, CO-04)
    if (changeOrder.state !== 'pending_client') return next();
    if (body.data.evidenceDocumentId === undefined) {
      return refuse(
        c,
        'VALIDATION_FAILED',
        "Attach the client's signed approval to this variation and choose it: an approval is recorded with its evidence.",
      );
    }
    const evidence = await documentById(txOf(c), body.data.evidenceDocumentId);
    if (evidence === null || evidence.entityType !== CHANGE_ORDER_ENTITY || evidence.entityId !== changeOrderId) {
      return refuse(c, 'CONFLICT', 'That document is not attached to this variation. Attach the signed approval here, then choose it.');
    }
    // paper older than the sending is about an earlier figure: a declined variation can be revised and sent again (CF-PRJ-17)
    if (changeOrder.submittedAt !== null && new Date(evidence.createdAt) < changeOrder.submittedAt) {
      return refuse(c, 'CONFLICT', `${evidence.fileName} was attached before this variation was last sent, so it cannot be the client's approval of it. Attach what they signed.`);
    }
    // what the trail may say was checked: only ever this, never what a request body claims (`auditClientDecision`)
    c.set(CTX_CHECKED_EVIDENCE as never, evidence.id as never);
    return next();
  };
}

/**
 * On deleting a document: one registered against a variation that has been decided is that decision's record — the
 * client's signed approval an approval names — and is kept. Before the decision it can be replaced like any upload.
 */
export function keepDecidedVariationRecords(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method !== 'DELETE') return next();
    const documentId = /\/workflow\/documents\/([^/]+)$/.exec(c.req.path)?.[1] ?? '';
    if (!z.uuid().safeParse(documentId).success) return next();
    const document = await documentById(txOf(c), documentId);
    if (document === null || document.entityType !== CHANGE_ORDER_ENTITY || !z.uuid().safeParse(document.entityId).success) return next();
    const changeOrder = await changeOrderOrNull(c, document.entityId);
    if (changeOrder === null || changeOrder.state === 'pending_client') return next();
    // before it has ever gone to the client it can be replaced like any upload; one revised after a client's no keeps the paper of that no
    if ((changeOrder.state === 'draft' || changeOrder.state === 'pending_review') && changeOrder.submittedAt === null) return next();
    if (changeOrder.state === 'withdrawn' && changeOrder.decidedAt === null) {
      return refuse(c, 'CONFLICT', `${document.fileName} is on the record of a withdrawn variation (${changeOrder.number}), so it is kept.`);
    }
    return refuse(c, 'CONFLICT', `${document.fileName} is the record of a decided variation (${changeOrder.number}), so it is kept.`);
  };
}

/** The documents registered against one variation, newest first: what an approval may name as its evidence. */
export function clientDecisionEvidenceRoutes(): Hono {
  const app = new Hono();

  app.get('/projects/:projectId/change-orders/:changeOrderId/evidence', async (c) => {
    const projectId = c.req.param('projectId');
    const changeOrderId = c.req.param('changeOrderId');
    if (!z.uuid().safeParse(projectId).success || !z.uuid().safeParse(changeOrderId).success) {
      return refuse(c, 'NOT_FOUND', 'No such variation.');
    }
    const tx = txOf(c);
    // the files are the vault's: their names answer to Documents as well as to Variations (the grant), or this would be
    // a read of Documents by another name (N-01)
    const { modules } = await loadEntitlements(tx, await loadPrincipalRoles(tx, tenantOf(c).principal.id));
    if (!modules.includes('documents')) return refuse(c, 'FORBIDDEN', 'You cannot see documents.');
    // a variation of another project is reported exactly as a missing one (CF-RG-29)
    const changeOrder = await changeOrderOrNull(c, changeOrderId);
    if (changeOrder === null || changeOrder.projectId !== projectId) return refuse(c, 'NOT_FOUND', 'No such variation.');
    const documents = await documentsFor(tx, CHANGE_ORDER_ENTITY, changeOrderId);
    return c.json({ items: documents.map((d) => ({ id: d.id, fileName: d.fileName, createdAt: d.createdAt })) });
  });

  return app;
}
