import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { HTTP_STATUS, type PurchaseOrderDocumentResponse } from '@cog/contracts';
import { StorageNotConfigured, tenantOf, txOf, type Logger, type ObjectStore, requestIdFor } from '@cog/service-kit';
import { PURCHASE_ORDER_ENTITY_TYPE, purchaseOrderForDocument } from '@cog/procurement';
import { currentTenantName, getCompanyProfile, getTerminology } from '@cog/tenancy';
import { projectForInvoice } from '@cog/projects';
import {
  latestRender,
  purchaseOrderRenderRequest,
  requestRender,
  type RenderQueue,
  type RenderRow,
} from '@cog/worker';

/**
 * An order's PDF (later-list item 13, ADR-0013): four services' parts,
 * composed here. Procurement reads the order as its page shows it (with its
 * vendor's registration and the retention held under it), tenancy gives the
 * firm's words and the buyer's registration and terms, projects the project's
 * code, and the worker's render record and queue take it from there. The render is asked for in the request's transaction and its
 * job is added in the same one, so the two commit together.
 *
 * Not a tax invoice, and the PDF says so. It shows only figures the server
 * already computed and the order page already shows.
 */

/** The render queue is not reachable: pg-boss's schema is not built yet, or its settings are missing. */
class RenderingUnavailable extends Error {
  override readonly name = 'RenderingUnavailable';
}

const LINK_TTL_SECONDS = 300;

export function purchaseOrderDocumentRoutes(options: { readonly queue: RenderQueue | undefined; readonly storage: ObjectStore; readonly logger?: Logger }): Hono {
  const app = new Hono();

  app.post('/purchase-orders/:id/document', async (c) => {
    const id = c.req.param('id');
    if (!z.uuid().safeParse(id).success) return notFound(c);
    const tx = txOf(c);
    const ctx = tenantOf(c);
    const order = await purchaseOrderForDocument(tx, id);
    if (order === null) return notFound(c);
    const [name, company, project, poTermRows] = await Promise.all([
      currentTenantName(tx),
      getCompanyProfile(tx),
      order.projectId === null ? Promise.resolve(null) : projectForInvoice(tx, order.projectId),
      tx.query<{ payment_terms: string; general_terms: string; expected_delivery_date: string | null; reference_number: string }>(
        `SELECT payment_terms, general_terms, expected_delivery_date::text, reference_number
           FROM procurement.purchase_orders WHERE id = $1`,
        [id],
      ),
    ]);
    const pt = poTermRows[0];
    const combinedTerms = [
      pt?.payment_terms ? `Payment Terms: ${pt.payment_terms}` : '',
      pt?.expected_delivery_date ? `Expected Delivery: ${pt.expected_delivery_date}` : '',
      pt?.reference_number ? `Reference / Quote #: ${pt.reference_number}` : '',
      pt?.general_terms || company.documentFooter || '',
    ].filter(Boolean).join('\n');
    const request = purchaseOrderRenderRequest(
      {
        ...order,
        buyer: { name, gstin: company.gstin, address: company.address, terms: combinedTerms, signatory: company.signatory },
        projectCode: project?.code ?? null,
      },
      await getTerminology(tx),
    );
    const { render, enqueue } = await requestRender(tx, ctx, { entityType: PURCHASE_ORDER_ENTITY_TYPE, entityId: id, request });
    if (enqueue) {
      if (options.queue === undefined) throw new RenderingUnavailable('document rendering is not configured on this server');
      try {
        await options.queue.enqueue(tx, { tenantId: ctx.tenantId, renderId: render.id });
      } catch (err) {
        // what the queue said is the log's, not the caller's (RPT-D-13)
        options.logger?.warn({ err }, 'a document render could not be queued');
        throw new RenderingUnavailable('document rendering is not available');
      }
    }
    return c.json(view(render, order.number, null), render.state === 'rendered' ? 200 : 202);
  });

  app.get('/purchase-orders/:id/document', async (c) => {
    const id = c.req.param('id');
    if (!z.uuid().safeParse(id).success) return notFound(c);
    const tx = txOf(c);
    const order = await purchaseOrderForDocument(tx, id);
    if (order === null) return notFound(c);
    const render = await latestRender(tx, PURCHASE_ORDER_ENTITY_TYPE, id);
    return c.json(view(render, order.number, options.storage));
  });

  app.onError((error, c) => {
    if (error instanceof RenderingUnavailable || error instanceof StorageNotConfigured) {
      return c.json(
        { code: 'DEPENDENCY_UNAVAILABLE' as const, message: error.message, requestId: requestId(c) },
        HTTP_STATUS.DEPENDENCY_UNAVAILABLE as 503,
      );
    }
    throw error;
  });

  return app;
}

function view(render: RenderRow | null, number: string, storage: ObjectStore | null): PurchaseOrderDocumentResponse {
  if (render === null) return { render: null, pdf: null, snapshot: null };
  const archived = storage !== null && render.state === 'rendered' && render.pdfKey !== null && render.snapshotKey !== null;
  const fileName = `${number.replace(/[^A-Za-z0-9._-]/g, '-')}`;
  return {
    render: {
      id: render.id,
      state: render.state,
      template: render.template,
      templateVersion: render.templateVersion,
      attempts: render.attempts,
      checksum: render.checksum,
      createdAt: render.createdAt,
      renderedAt: render.renderedAt,
    },
    pdf: archived
      ? storage.presignGet({ key: render.pdfKey, ttlSeconds: LINK_TTL_SECONDS, fileName: `${fileName}.pdf`, contentType: 'application/pdf' })
      : null,
    snapshot: archived
      ? storage.presignGet({ key: render.snapshotKey, ttlSeconds: LINK_TTL_SECONDS, fileName: `${fileName}.json`, contentType: 'application/json' })
      : null,
  };
}

function requestId(c: Context): string {
  return requestIdFor(c);
}

function notFound(c: Context): Response {
  return c.json(
    { code: 'NOT_FOUND' as const, message: 'No such purchase order.', requestId: requestId(c) },
    HTTP_STATUS.NOT_FOUND as 404,
  );
}
