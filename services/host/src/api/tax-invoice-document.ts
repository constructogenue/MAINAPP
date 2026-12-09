import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { HTTP_STATUS, type PurchaseOrderDocumentResponse } from '@cog/contracts';
import { CTX_LOGGER, StorageNotConfigured, tenantOf, txOf, type Logger, type ObjectStore, requestIdFor } from '@cog/service-kit';
import { ClientInvoiceNotFound, getClientInvoice, type ClientInvoice } from '@cog/finance';
import { currentTenantName, getCompanyProfile } from '@cog/tenancy';
import { latestRender, requestRender, taxInvoiceRenderRequest, type RenderQueue, type RenderRow } from '@cog/worker';

/** The render record's kind for a tax invoice (0114 holds any kind; the worker keys a render on it and the invoice's id). */
export const TAX_INVOICE_ENTITY_TYPE = 'client_invoice';

const LINK_TTL_SECONDS = 300;

/** The render queue is not reachable: pg-boss's schema is not built yet, or its settings are missing. */
export class RenderingUnavailable extends Error {
  override readonly name = 'RenderingUnavailable';
}

/**
 * A tax invoice's PDF (O-03): finance's invoice as it was issued, handed to the worker. Every particular is the invoice's
 * own, kept when it was raised, the supplier among them (0142): a firm that edits its profile later does not turn one invoice
 * number into two documents. An invoice issued before 0142 kept no supplier, so its document names the firm as registered now,
 * and nobody as its signatory: who signed it then was never recorded (0158), and a name is not invented for it.
 * Asking is what renders it, and an unchanged invoice asked again is the same render (renders are keyed on their inputs).
 *
 * No second go-live gate here: an invoice that exists passed `assertStatutoryOutputAllowed('tax_invoice', …)` when it was
 * raised, and its document carries the same draft mark (`provisional`) the invoice does. The staff routes are here; the
 * client's own, behind the portal's scope, in `portal.ts`.
 */
export async function renderTaxInvoice(c: Context, invoice: ClientInvoice, queue: RenderQueue | undefined): Promise<RenderRow> {
  const tx = txOf(c);
  const ctx = tenantOf(c);
  // as issued (0142); an invoice issued before then kept none, and names the firm as registered now
  let supplier: { readonly name: string; readonly address: string; readonly gstin: string | null; readonly signatory: string | null };
  if (invoice.supplier !== null) {
    supplier = invoice.supplier;
  } else {
    const name = await currentTenantName(tx);
    const company = await getCompanyProfile(tx);
    supplier = { name, address: company.address, gstin: company.gstin, signatory: null };
  }
  const request = taxInvoiceRenderRequest({ ...invoice, supplier });
  // the render and its job commit together or not at all: a refusal below answers 503, and the request's transaction is
  // rolled back on any 4xx or 5xx (`tenant-middleware.ts`), so no render is left waiting on a job that was never added
  const { render, enqueue } = await requestRender(tx, ctx, { entityType: TAX_INVOICE_ENTITY_TYPE, entityId: invoice.id, request });
  if (enqueue) {
    if (queue === undefined) throw new RenderingUnavailable('document rendering is not configured on this server');
    try {
      await queue.enqueue(tx, { tenantId: ctx.tenantId, renderId: render.id });
    } catch (err) {
      // why goes to the log, never the answer: a queue's message names hosts and roles, as the order's document says (RPT-D-13)
      (c.get(CTX_LOGGER) as Logger | undefined)?.warn({ err }, 'a document render could not be queued');
      throw new RenderingUnavailable('document rendering is not available');
    }
  }
  return render;
}

export async function latestTaxInvoiceRender(c: Context, invoiceId: string): Promise<RenderRow | null> {
  return latestRender(txOf(c), TAX_INVOICE_ENTITY_TYPE, invoiceId);
}

/** The render as an answer: its state and, once rendered, links minted now. `snapshot: false` for a caller who reads only the PDF. */
export function invoiceDocumentView(render: RenderRow | null, number: string, storage: ObjectStore | null, snapshot = true): PurchaseOrderDocumentResponse {
  if (render === null) return { render: null, pdf: null, snapshot: null };
  const archived = storage !== null && render.state === 'rendered' && render.pdfKey !== null && render.snapshotKey !== null;
  const fileName = number.replace(/[^A-Za-z0-9._-]/g, '-');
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
    pdf: archived ? storage.presignGet({ key: render.pdfKey, ttlSeconds: LINK_TTL_SECONDS, fileName: `${fileName}.pdf`, contentType: 'application/pdf' }) : null,
    snapshot:
      archived && snapshot
        ? storage.presignGet({ key: render.snapshotKey, ttlSeconds: LINK_TTL_SECONDS, fileName: `${fileName}.json`, contentType: 'application/json' })
        : null,
  };
}

/** What a render failure answers: 503, with the reason, as the order's document does. */
export function renderingRefusal(c: Context, error: unknown): Response | null {
  if (error instanceof RenderingUnavailable || error instanceof StorageNotConfigured) {
    return c.json({ code: 'DEPENDENCY_UNAVAILABLE' as const, message: error.message, requestId: requestIdFor(c) }, HTTP_STATUS.DEPENDENCY_UNAVAILABLE as 503);
  }
  return null;
}

async function invoiceOrNull(c: Context, id: string): Promise<ClientInvoice | null> {
  try {
    return await getClientInvoice(txOf(c), id);
  } catch (error) {
    if (error instanceof ClientInvoiceNotFound) return null;
    throw error;
  }
}

function notFound(c: Context): Response {
  return c.json({ code: 'NOT_FOUND' as const, message: 'No such invoice.', requestId: requestIdFor(c) }, HTTP_STATUS.NOT_FOUND as 404);
}

export function taxInvoiceDocumentRoutes(options: { readonly queue: RenderQueue | undefined; readonly storage: ObjectStore }): Hono {
  const app = new Hono();

  app.post('/money/client-invoices/:invoiceId/document', async (c) => {
    const id = c.req.param('invoiceId');
    if (!z.uuid().safeParse(id).success) return notFound(c);
    const invoice = await invoiceOrNull(c, id);
    if (invoice === null) return notFound(c);
    const render = await renderTaxInvoice(c, invoice, options.queue);
    return c.json(invoiceDocumentView(render, invoice.number, null), render.state === 'rendered' ? 200 : 202);
  });

  app.get('/money/client-invoices/:invoiceId/document', async (c) => {
    const id = c.req.param('invoiceId');
    if (!z.uuid().safeParse(id).success) return notFound(c);
    const invoice = await invoiceOrNull(c, id);
    if (invoice === null) return notFound(c);
    return c.json(invoiceDocumentView(await latestTaxInvoiceRender(c, id), invoice.number, options.storage));
  });

  app.onError((error, c) => {
    const refusal = renderingRefusal(c, error);
    if (refusal !== null) return refusal;
    throw error;
  });

  return app;
}
