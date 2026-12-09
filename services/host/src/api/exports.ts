import { Hono, type Context } from 'hono';
import { HTTP_STATUS, recordExportInput } from '@cog/contracts';
import { tenantOf, txOf } from '@cog/service-kit';
import { auditRecord, insertAuditRecord } from '@cog/workflow';

/**
 * `POST /api/v1/exports/:list`: a list taken away as a file goes on the trail (RPT-E-3), named by the list, with the rows the
 * file held and the filters it was read with.
 *
 * The web app assembles an export from the API's own reads, page by page, so no one read can say what the file held; the
 * app says it once, here, before it hands the file over, and hands over nothing when this is refused. The grant is the
 * export's own (`export_data`, `route-grants.ts`): reading a list on screen does not put an export on anyone's trail.
 */
/** A list's name as the web app's exports spell it: `payments`, `client-invoices`, a report's `report-receivablesAgeing`. */
const LIST = /^[a-z][a-zA-Z0-9-]{0,63}$/;

/** The request's id as the tenant middleware made it, the one the answer's header carries. */
function requestId(c: Context): string {
  return tenantOf(c).requestId;
}

export function exportRoutes(): Hono {
  const app = new Hono();

  app.post('/exports/:list', async (c) => {
    const list = c.req.param('list');
    if (!LIST.test(list)) {
      return c.json({ code: 'NOT_FOUND' as const, message: 'There is no export by that name.', requestId: requestId(c) }, HTTP_STATUS.NOT_FOUND as 404);
    }
    const parsed = recordExportInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          code: 'VALIDATION_FAILED' as const,
          message: 'An export names how many rows it held.',
          requestId: requestId(c),
          details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), reason: i.message })),
        },
        HTTP_STATUS.VALIDATION_FAILED as 400,
      );
    }
    await insertAuditRecord(
      txOf(c),
      auditRecord(tenantOf(c), {
        action: 'export.downloaded',
        entityType: 'export',
        entityId: list,
        after: { list, rows: parsed.data.rows, filters: parsed.data.filters ?? {} },
      }),
    );
    return c.json({ ok: true as const });
  });

  return app;
}
