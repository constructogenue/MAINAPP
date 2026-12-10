import { orderStateLabel } from '../../purchase-orders/status';
import { myEntitlements } from '../../../../lib/may-export';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES } from '@cog/contracts';
import { apiAsCaller } from '../../../../lib/api';
import { columnsIn, terms } from '../../../../lib/terms';
import { MoneyExact, Notice, PageHeader, Pill, Section, answer, load } from '@cog/design-system';
import { DeleteVendorForm, EditVendorForm, TransporterDeclarationForm, VendorTdsProfileForm } from '../forms';
import { NoteOpened } from '../../../_components/note-opened';

export const dynamic = 'force-dynamic';

/**
 * One vendor — `docs/design/07-buying.html`, Procurement › Vendors, the record:
 * the header with the vendor's facts, then what the firm holds about them.
 */
export default async function VendorPage({ params }: { params: Promise<{ vendorId: string }> }): Promise<ReactNode> {
  const { vendorId } = await params;
  const client = await apiAsCaller();
  const [t, vendor, declarations, me, orders] = await Promise.all([
    terms(),
    load(client, API_ROUTES.getVendor, { params: { vendorId } }),
    load(client, API_ROUTES.listTransporterDeclarations, { params: { vendorId } }),
    myEntitlements(),
    load(client, API_ROUTES.listPurchaseOrders, { query: { vendorId, limit: '5' } }),
  ]);

  if (vendor.kind !== 'ok') return answer(vendor, { what: 'This vendor', backHref: '/vendors', backLabel: `Back to ${t.vendors}` });

  const v = vendor.data;

  // a vendor's TDS profile and its transporter declarations answer to `approve_payment` on the server
  // (`route-grants.ts`): the forms are drawn only for who holds it, the facts for everyone who reaches the vendor
  const mayPay = me.kind === 'ok' && me.data.actions.includes('approve_payment');
  const modules = me.kind === 'ok' ? me.data.modules : [];
  const vendorQuery = new URLSearchParams({ vendor: v.id });

  return (
    <>
      {/* the shell's Recent lists the vendor opened (CF-RG-10); a vendor is the firm's, on no project */}
      <NoteOpened kind="vendor" id={v.id} title={v.name} subtitle={v.code} href={`/vendors/${v.id}`} projectId={null} />
      <PageHeader
        crumbs={[
          { href: '/purchase-orders', label: 'Procurement' },
          { href: '/vendors', label: t.vendors },
        ]}
        title={v.name}
        status={<Pill tone={v.status === 'active' ? 'ok' : 'idle'}>{v.status === 'active' ? 'Active' : 'Inactive'}</Pill>}
        facts={[
          ['Code', <span key="c" className="nowrap">{v.code}</span>],
          ['GSTIN', v.gstin === null ? <span key="g" className="muted">Not on file</span> : <span key="g" className="nowrap">{v.gstin}</span>],
          ['PAN', v.pan === null ? <span key="p" className="muted">Not on file</span> : <span key="p" className="nowrap">{v.pan}</span>],
          ['Deducted under', v.tdsSection === null ? <span key="t" className="muted">Not set</span> : v.tdsSection],
        ]}
      />

      {modules.some((key) => key === 'purchase_orders' || key === 'vendors' || key === 'payments') ? (
        <nav className="workspace-links" aria-label="Vendor activity">
          {modules.includes('purchase_orders') ? (
            <>
              <Link className="btn" href={`/purchase-orders?${vendorQuery}`}>Purchase orders</Link>
            </>
          ) : null}
          {modules.includes('vendors') ? <Link className="btn" href={`/vendors/rate-contracts?${vendorQuery}`}>Agreed rates</Link> : null}
          {modules.includes('payments') ? (
            <>
              <Link className="btn" href={`/money/bills?${vendorQuery}`}>Vendor bills</Link>
              <Link className="btn" href={`/money/payments?${vendorQuery}`}>Payments</Link>
            </>
          ) : null}
        </nav>
      ) : null}
      <div className="vendor-overview">
        <section className="card card-b">
          <h2>Contact and registration</h2>
          <dl className="kv">
            <dt>Email</dt><dd>{v.email || 'Not on file'}</dd>
            <dt>Phone</dt><dd>{v.phone || 'Not on file'}</dd>
            <dt>Address</dt><dd>{v.address || 'Not on file'}</dd>
            <dt>Tax details</dt><dd>{v.constitutionMismatch ? 'Check PAN and constitution' : !v.pan ? 'PAN missing' : 'PAN on file'}</dd>
          </dl>
        </section>
        {modules.includes('purchase_orders') ? <section className="card card-b">
          <h2>Recent orders</h2>
          {orders.kind !== 'ok' ? <p role="alert">Order history could not be loaded.</p> :
            orders.data.items.length === 0 ? <p>No orders for this vendor yet.</p> :
            orders.data.items.map((o) => (
              <Link className="vendor-order" key={o.id} href={'/purchase-orders/' + o.id}>
                <strong>{o.number}</strong><span>{orderStateLabel(o.state)}</span><MoneyExact wire={o.gross} />
              </Link>
            ))}
          <Link href={'/purchase-orders?' + vendorQuery.toString()}>View all orders</Link>
        </section> : null}
      </div>
      <Section title="Edit vendor details">
        <div>
          {/* Editing a vendor has never worked in the legacy: VEND-01, the
              fourth instance of a write naming a column no migration creates. */}
          <EditVendorForm
            vendor={{
              id: v.id,
              code: v.code,
              name: v.name,
              status: v.status,
              gstin: v.gstin ?? '',
              pan: v.pan ?? '',
              email: v.email ?? '',
              phone: v.phone ?? '',
              address: v.address ?? '',
              version: String(v.version),
            }}
          />
        </div>
      </Section>

      <Section title="Tax deducted at source" sub="rates are provisional — Settings › Tax">
        <div>
          {v.constitutionMismatch ? (
            <Notice tone="warn" title="The PAN reads differently">
              The PAN&rsquo;s fourth character reads as {CONSTITUTION_LABELS[v.constitutionFromPan ?? 'other']}, and
              the vendor is recorded as {CONSTITUTION_LABELS[v.constitution ?? 'other']}. The recorded constitution
              decides the 194C rate — check which is right.
            </Notice>
          ) : null}
          {mayPay ? (
            <VendorTdsProfileForm
              vendorId={v.id}
              version={String(v.version)}
              current={{
                tdsSection: v.tdsSection ?? 'none',
                tdsPayeeClass: v.tdsPayeeClass ?? 'none',
                panStatus: v.panInoperative ? 'inoperative' : 'operative',
                constitution: v.constitution ?? 'none',
              }}
            />
          ) : (
            <p className="muted">Changing how this vendor is taxed needs the &ldquo;Approve payments&rdquo; permission.</p>
          )}
        </div>
      </Section>

      <Section title="194C(6) transporter declarations" sub="one a financial year, with its evidence — provisional">
        <div>
          {declarations.kind !== 'ok' ? (
            <p className="muted">The declarations could not be read.</p>
          ) : (
            <>
              <p className="showing">
                {declarations.data.count} declaration{declarations.data.count === 1 ? '' : 's'} on record
              </p>
              {declarations.data.count === 0 ? null : (
                <table className="tbl">
                  <thead>
                    <tr>
                      <th scope="col">Year</th>
                      <th scope="col">Dated</th>
                      <th scope="col">PAN</th>
                      <th scope="col">Evidence</th>
                    </tr>
                  </thead>
                  <tbody>
                    {declarations.data.items.map((d) => (
                      <tr key={d.id}>
                        <td>{d.financialYear}</td>
                        <td>{d.declaredOn}</td>
                        <td>{d.pan}</td>
                        <td>{d.evidenceFileName ?? 'no longer in the vault'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {v.tdsSection !== '194C' ? (
                <p className="muted">A declaration applies only to a vendor deducted under 194C.</p>
              ) : declarations.data.evidence.length === 0 ? (
                <p className="muted">
                  Register the signed declaration under <Link href="/documents">Documents</Link>, in the folder
                  vendor with this vendor&rsquo;s id, {v.id}, and it can be recorded here.
                </p>
              ) : !mayPay ? (
                <p className="muted">Recording a declaration needs the &ldquo;Approve payments&rdquo; permission.</p>
              ) : (
                <TransporterDeclarationForm
                  vendorId={v.id}
                  financialYear={declarations.data.currentFinancialYear}
                  evidence={declarations.data.evidence}
                />
              )}
            </>
          )}
        </div>
      </Section>

      <Section title="Remove">
        <DeleteVendorForm vendorId={v.id} name={v.name} />
      </Section>
    </>
  );
}

const CONSTITUTION_LABELS: Record<string, string> = {
  individual: 'an individual',
  huf: 'a Hindu undivided family',
  firm: 'a firm',
  company: 'a company',
  other: 'something other than an individual, an HUF, a firm or a company',
};
