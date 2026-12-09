import { API_ROUTES } from '@cog/contracts';
import { identifiesNobody, load } from '@cog/design-system';
import { apiAsCaller } from '../../../../../../../lib/api';

export const dynamic = 'force-dynamic';

/** About as long as a person waits on a press. The contractor's worker takes a moment; a queue that is behind says so. */
const WAIT_MS = 500;
const DEADLINE_MS = 12_000;

/**
 * `GET /projects/<project>/billing/<invoice>/download` — to one of the client's own tax invoices as a PDF (O-03), by way of
 * a link minted now. Asking is what renders it; the API answers only for an invoice on a project this login is linked to.
 * Whatever else came of it goes back to Billing, which says so.
 */
export async function GET(request: Request, { params }: { params: Promise<{ projectId: string; invoiceId: string }> }): Promise<Response> {
  const { projectId, invoiceId } = await params;
  const client = await apiAsCaller();
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const back = (pdf: string): Response => {
    const to = new URL(`/projects/${encodeURIComponent(projectId)}/billing?pdf=${pdf}`, request.url);
    return new Response(null, { status: 303, headers: { location: `${to.pathname}${to.search}`, 'cache-control': 'no-store' } });
  };
  let answer = await load(client, API_ROUTES.clientPortalRequestTaxInvoice, { params: { projectId, invoiceId }, signal });
  while (answer.kind === 'ok' && answer.data.pdf === null && answer.data.render?.state !== 'failed' && !signal.aborted) {
    await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
    if (signal.aborted) return back('waiting');
    answer = await load(client, API_ROUTES.clientPortalTaxInvoice, { params: { projectId, invoiceId }, signal });
  }
  if (answer.kind === 'unreachable') return back(signal.aborted ? 'waiting' : 'unreachable');
  if (answer.kind === 'refused') {
    if (identifiesNobody(answer)) return new Response(null, { status: 303, headers: { location: '/sign-in', 'cache-control': 'no-store' } });
    return back('refused');
  }
  if (answer.data.pdf !== null) {
    return new Response(null, { status: 303, headers: { location: answer.data.pdf.url, 'cache-control': 'no-store' } });
  }
  return back(answer.data.render?.state === 'failed' ? 'failed' : 'waiting');
}
