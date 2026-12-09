import { API_ROUTES } from '@cog/contracts';
import { identifiesNobody, load } from '@cog/design-system';
import { apiAsCaller } from '../../../../../lib/api';

export const dynamic = 'force-dynamic';

/** About as long as a person waits on a press. The worker takes a moment; a queue that is behind says so rather than hanging. */
const WAIT_MS = 500;
const DEADLINE_MS = 12_000;

/**
 * `GET /purchase-orders/<id>/document` — to the PDF, by way of a link minted now, as `documents/<id>/download` does.
 *
 * Asking is what renders it: the API answers an order's newest render when its inputs have not changed, and queues one when they
 * have, so a page carries this address and never a storage URL, which would not need a session. Whatever else came of it goes back
 * to the order, which says so: a bare text page is no place to leave someone.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await params;
  return orderDocument(request, id, `/purchase-orders/${id}`);
}

/**
 * The PDF for order `id`, or back to the order's page — `orderPath`, the page the button was pressed on: the firm's, or the
 * project's own when the order was opened inside its project (N-11), so a notice is read where the person is.
 */
export async function orderDocument(request: Request, id: string, orderPath: string): Promise<Response> {
  const client = await apiAsCaller();
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const back = (pdf: string): Response => {
    const to = new URL(`${orderPath}?pdf=${pdf}`, request.url);
    return new Response(null, { status: 303, headers: { location: `${to.pathname}${to.search}`, 'cache-control': 'no-store' } });
  };
  let answer = await load(client, API_ROUTES.requestPurchaseOrderDocument, { params: { id }, signal });
  while (answer.kind === 'ok' && answer.data.pdf === null && answer.data.render?.state !== 'failed' && !signal.aborted) {
    await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
    if (signal.aborted) return back('waiting');
    answer = await load(client, API_ROUTES.purchaseOrderDocument, { params: { id }, signal });
  }
  if (answer.kind === 'unreachable') return back(signal.aborted ? 'waiting' : 'unreachable');
  if (answer.kind === 'refused') {
    // a session that has ended goes to sign in, as every page does
    if (identifiesNobody(answer)) return new Response(null, { status: 303, headers: { location: '/sign-in', 'cache-control': 'no-store' } });
    return back('refused');
  }
  if (answer.data.pdf !== null) {
    return new Response(null, { status: 303, headers: { location: answer.data.pdf.url, 'cache-control': 'no-store' } });
  }
  return back(answer.data.render?.state === 'failed' ? 'failed' : 'waiting');
}
