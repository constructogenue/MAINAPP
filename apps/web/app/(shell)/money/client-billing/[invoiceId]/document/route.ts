import { API_ROUTES } from '@cog/contracts';
import { identifiesNobody, load } from '@cog/design-system';
import { apiAsCaller } from '../../../../../../lib/api';

export const dynamic = 'force-dynamic';

/** About as long as a person waits on a press. The worker takes a moment; a queue that is behind says so rather than hanging. */
const WAIT_MS = 500;
const DEADLINE_MS = 12_000;

/**
 * `GET /money/client-billing/<id>/document` — to the tax invoice's PDF (O-03), by way of a link minted now, as an order's
 * document does (`purchase-orders/[id]/document`). Asking is what renders it: the API answers the invoice's newest render when
 * nothing on it has changed, and queues one when it has. Whatever else came of it goes back to the list it was pressed on, which
 * says so: the firm's, or a project's tab when `project` names one (only a project id, so the way back is never another site).
 */
export async function GET(request: Request, { params }: { params: Promise<{ invoiceId: string }> }): Promise<Response> {
  const { invoiceId } = await params;
  const client = await apiAsCaller();
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const ALLOWED_LISTS = new Set(['/sales/quotations', '/sales/proforma-invoices', '/sales/invoices', '/money/client-billing']);
  const url = new URL(request.url);
  const project = url.searchParams.get('project') ?? '';
  const from = url.searchParams.get('from') ?? '';
  const list = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(project)
    ? `/projects/${project}/client-billing`
    : ALLOWED_LISTS.has(from)
      ? from
      : '/money/client-billing';
  const back = (pdf: string): Response => {
    const to = new URL(`${list}?invoice=${encodeURIComponent(invoiceId)}&pdf=${pdf}`, request.url);
    return new Response(null, { status: 303, headers: { location: `${to.pathname}${to.search}`, 'cache-control': 'no-store' } });
  };
  let answer = await load(client, API_ROUTES.requestTaxInvoiceDocument, { params: { invoiceId }, signal });
  while (answer.kind === 'ok' && answer.data.pdf === null && answer.data.render?.state !== 'failed' && !signal.aborted) {
    await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
    if (signal.aborted) return back('waiting');
    answer = await load(client, API_ROUTES.taxInvoiceDocument, { params: { invoiceId }, signal });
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
