import type { ReactNode } from 'react';
import { API_ROUTES } from '@cog/contracts';
import { Empty, Money, Notice, Pill, Refusal, UnreachableState, load } from '@cog/design-system';
import { apiAsCaller } from '../../../../../lib/api';

export const dynamic = 'force-dynamic';

/**
 * Documents — the project's tax invoices, each as the contractor issued it (O-03).
 *
 * The contractor's other files (the signed agreement, drawings, material selections, reports) live in its own vault, and
 * nothing decides yet which of them a client may see, so none is listed here: the page says so rather than showing an empty
 * list that reads as "there are none" (T-CP-017).
 */
export default async function ClientDocumentsPage({ params }: { params: Promise<{ projectId: string }> }): Promise<ReactNode> {
  const { projectId } = await params;
  const billing = await load(await apiAsCaller(), API_ROUTES.clientPortalBilling, { params: { projectId } });
  if (billing.kind === 'unreachable') return <UnreachableState />;
  if (billing.kind === 'refused') return <Refusal error={billing.error} />;
  const { invoices } = billing.data;

  return (
    <>
      <div className="pgh">
        <h1 className="pt">Documents</h1>
        <p className="ps">your tax invoices for this project</p>
      </div>

      {invoices.length === 0 ? (
        <Empty illustration="documents" title="No tax invoices yet">
          Each tax invoice your contractor raises for this project is listed here, to download as it was issued.
        </Empty>
      ) : (
        <ul className="card-list">
          {invoices.map((invoice) => (
            <li className="card" key={invoice.id}>
              <div className="top">
                <div>
                  <b>Tax invoice {invoice.number}</b>
                  <small>
                    {invoice.invoiceDate} · <Money wire={invoice.total} />
                  </small>
                </div>
                {/* as Billing marks it: a cancelled invoice's PDF is stamped Cancelled too */}
                {invoice.state === 'cancelled' ? <Pill tone="idle">Cancelled</Pill> : null}
              </div>
              <a className="btn" href={`/projects/${projectId}/billing/${invoice.id}/download`}>
                Download the tax invoice
              </a>
            </li>
          ))}
        </ul>
      )}

      <Notice tone="info" title="Other files are not shared here yet">
        The signed agreement, drawings and reports for this project still reach you the way they do today.
      </Notice>
    </>
  );
}
