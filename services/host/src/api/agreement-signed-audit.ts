import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { getAgreement, listProjectBudgets } from '@cog/projects';
import { tenantOf, txOf } from '@cog/service-kit';
import { auditRecord, insertAuditRecord } from '@cog/workflow';

/**
 * Signing an agreement sets what the project's contract is worth (`contract-value.ts`), as a client's decision on a variation
 * moves it, and that goes on the trail for the same reason (RPT-C-28): what it was, and what it became. The route belongs to
 * projects, which may not import workflow, so the composition root writes the row: after the handler, in the same transaction,
 * only if this request signed it.
 */
export function auditAgreementSigned(): MiddlewareHandler {
  return async (c, next) => {
    const projectId = c.req.param('projectId') ?? '';
    // a path that is no id goes to the route, which says so: asked here, Postgres would abort the request's transaction
    if (c.req.method !== 'POST' || !z.uuid().safeParse(projectId).success) return next();
    const tx = txOf(c);
    const before = await getAgreement(tx, projectId);
    // by the id on the row: a path can spell one id several ways, and Postgres reads them all
    const was = before === null ? undefined : (await listProjectBudgets(tx, [before.projectId]))[0];
    await next();
    if (c.res.status >= 300 || before === null || before.status === 'signed') return;
    const agreement = await getAgreement(tx, projectId);
    if (agreement?.status !== 'signed') return;
    await insertAuditRecord(
      tx,
      auditRecord(tenantOf(c), {
        action: 'commercial_agreement.signed',
        entityType: 'project',
        entityId: agreement.projectId,
        before: { agreedValuePaise: was?.agreedValue === undefined || was.agreedValue === null ? null : String(was.agreedValue) },
        after: { contractValuePaise: agreement.contractValuePaise, signedOn: agreement.signedOn },
      }),
    );
  };
}
