import type { ReactNode } from 'react';
import { API_ROUTES } from '@cog/contracts';
import { formatIndianRupees, formatQuantity } from '@cog/money';
import { NotFoundState, UnreachableState, indiaDay, load } from '@cog/design-system';
import { apiAsCaller, apiBaseUrl, thisBrowser } from '../../../lib/api';
import { currentCredential } from '../../../lib/session';
import { orderStateLabel } from '../../(shell)/purchase-orders/status';
import { PrintActions } from './print-actions';
import './po-sheet.css';

export const dynamic = 'force-dynamic';

const ONES = [
  '', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
  'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function digitVal(ch: string | undefined): number {
  if (ch === undefined) return 0;
  const code = ch.charCodeAt(0) - 48;
  return code >= 0 && code <= 9 ? code : 0;
}

function twoDigitStr(s: string): string {
  const padded = s.padStart(2, '0').slice(-2);
  const d1 = digitVal(padded[0]);
  const d2 = digitVal(padded[1]);
  const val = d1 * 10 + d2;
  if (val === 0) return '';
  if (val < 20) return ONES[val] ?? '';
  const t = TENS[d1] ?? '';
  const o = ONES[d2] ?? '';
  return o ? `${t} ${o}` : t;
}

function threeDigitStr(s: string): string {
  const padded = s.padStart(3, '0').slice(-3);
  const h = digitVal(padded[0]);
  const rest = twoDigitStr(padded.slice(1));
  if (h === 0) return rest;
  return rest ? `${ONES[h] ?? ''} Hundred ${rest}` : `${ONES[h] ?? ''} Hundred`;
}

function rupeesToWords(wirePaise: string): string {
  const digits = wirePaise.replace(/[^0-9]/g, '');
  if (digits === '' || /^0+$/.test(digits)) return 'Zero Rupees Only';
  const padded = digits.padStart(3, '0');
  const paiseStr = padded.slice(-2);
  const rupeeDigits = padded.slice(0, -2).replace(/^0+/, '') || '0';
  if (rupeeDigits === '0') {
    const pWords = twoDigitStr(paiseStr);
    return pWords ? `${pWords} Paise Only` : 'Zero Rupees Only';
  }
  const rPad = rupeeDigits.padStart(9, '0');
  const crore = twoDigitStr(rPad.slice(0, -7));
  const lakh = twoDigitStr(rPad.slice(-7, -5));
  const thousand = twoDigitStr(rPad.slice(-5, -3));
  const rest = threeDigitStr(rPad.slice(-3));
  const parts = [
    crore ? `${crore} Crore` : '',
    lakh ? `${lakh} Lakh` : '',
    thousand ? `${thousand} Thousand` : '',
    rest,
  ].filter(Boolean);
  const rupeeText = `${parts.join(' ')} Rupees`;
  const pWords = twoDigitStr(paiseStr);
  return pWords ? `${rupeeText} and ${pWords} Paise Only` : `${rupeeText} Only`;
}

export default async function PurchaseOrderPrintPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<ReactNode> {
  const { id } = await params;
  const client = await apiAsCaller();

  const one = await load(client, API_ROUTES.getPurchaseOrder, { params: { id } });
  if (one.kind === 'unreachable') return <UnreachableState />;
  if (one.kind === 'refused') return <NotFoundState what="Purchase order" backHref="/purchase-orders" backLabel="Back to Orders" />;

  const order = one.data;
  const credential = await currentCredential();
  const [linesRes, vendorRes, projectRes, companyRes, tenantRes, termsRes] = await Promise.all([
    load(client, API_ROUTES.purchaseOrderLines, { params: { id } }),
    load(client, API_ROUTES.getVendor, { params: { vendorId: order.vendorId } }),
    order.projectId ? load(client, API_ROUTES.getProject, { params: { projectId: order.projectId } }) : Promise.resolve(null),
    load(client, API_ROUTES.companyProfile, {}),
    load(client, API_ROUTES.tenantSettings, {}),
    credential
      ? fetch(`${apiBaseUrl()}/api/v1/purchase-orders/${id}/terms`, {
          headers: { ...(await thisBrowser()), authorization: `Bearer ${credential}` },
          cache: 'no-store',
        })
          .then((r) => (r.ok ? (r.json() as Promise<{ paymentTerms?: string; generalTerms?: string; expectedDeliveryDate?: string | null; referenceNumber?: string }>) : null))
          .catch(() => null)
      : Promise.resolve(null),
  ]);

  const lines = linesRes.kind === 'ok' ? linesRes.data.items : [];
  const vendor = vendorRes.kind === 'ok' ? vendorRes.data : null;
  const project = projectRes && projectRes.kind === 'ok' ? projectRes.data : null;
  const company = companyRes.kind === 'ok' ? companyRes.data : null;
  const firmName = tenantRes.kind === 'ok' ? tenantRes.data.legalName : 'THE PARALLEL SPACE PRIVATE LIMITED';
  const registeredAddress = company?.address?.trim() || 'G-04, Ground Floor, Plot No-41, Block-B, Sector-63, Noida - 201301';

  return (
    <div className="po-sheet-page">
      <PrintActions backHref={`/purchase-orders/${order.id}`} />

      <div className="po-sheet">
        {order.state === 'draft' ? <div className="po-draft-watermark">DRAFT ORDER</div> : null}

        <header className="po-header">
          <div className="po-brand-block">
            <div className="po-brand-lockup" aria-label="The Parallel Space">
              <svg width="26" height="44" viewBox="0 0 26 44" aria-hidden="true">
                <rect x="2" y="2" width="5" height="40" fill="#292820" />
                <rect x="12" y="2" width="5" height="40" fill="#B99C6C" />
              </svg>
              <div className="po-brand-stack">
                <span>THE</span>
                <span>PARALLEL</span>
                <span>SPACE</span>
              </div>
            </div>
            <div>
              <h1 className="po-company-name">{firmName}</h1>
              <div className="po-company-meta">
                <div>{registeredAddress}</div>
                <div>
                  <span><strong>Phone:</strong> +91 8368239112</span>
                  {' · '}
                  <span><strong>Email:</strong> business@theparallelspace.in</span>
                  {' · '}
                  <span><strong>Web:</strong> https://theparallelspace.in</span>
                </div>
                <div className="po-tax-ids">
                  <span><strong>CIN:</strong> U74102UW2026PTC262271</span>
                  {company?.gstin ? <span><strong>GSTIN:</strong> {company.gstin}</span> : null}
                  {company?.pan ? <span><strong>PAN:</strong> {company.pan}</span> : null}
                </div>
              </div>
            </div>
          </div>

          <div className="po-doc-meta">
            <h2 className="po-doc-title">Purchase Order</h2>
            <div className="po-doc-kv">
              <div>PO NO: <strong>{order.number}</strong></div>
              <div>DATE: <strong>{indiaDay(order.createdAt)}</strong></div>
              <div>STATUS: <span className="po-status-text">{orderStateLabel(order.state)}</span></div>
            </div>
          </div>
        </header>

        <section className="po-parties">
          <div className="po-party-card">
            <h3 className="po-party-heading">Vendor / Supplier</h3>
            <p className="po-party-name">{vendor?.name ?? order.vendorName ?? 'Vendor'}</p>
            {vendor?.code ? <div><strong>Code:</strong> {vendor.code}</div> : null}
            {vendor?.gstin ? <div><strong>GSTIN:</strong> {vendor.gstin}</div> : null}
            {vendor?.pan ? <div><strong>PAN:</strong> {vendor.pan}</div> : null}
            {vendor?.address ? <div>{vendor.address}</div> : null}
          </div>

          <div className="po-party-card">
            <h3 className="po-party-heading">Shipping &amp; Project Info</h3>
            <p className="po-party-name">{project ? project.name : firmName}</p>
            <div><strong>Project Ref:</strong> {project?.code ?? '—'}</div>
            <div><strong>Client:</strong> {project?.clientName ?? '—'}</div>
            <div><strong>Delivery:</strong> {project ? `Site Delivery, C/O ${project.name}` : (company?.address || '—')}</div>
          </div>
        </section>

        <table className="po-items-table">
          <thead>
            <tr>
              <th className="po-center">#</th>
              <th>Description</th>
              <th className="po-center">HSN/SAC</th>
              <th className="po-center">Qty</th>
              <th className="po-center">Unit</th>
              <th className="po-num">Rate (INR)</th>
              <th className="po-num">Amount</th>
            </tr>
          </thead>
          <tbody>
            {lines.length === 0 ? (
              <tr>
                <td colSpan={7} className="po-center">No line items specified</td>
              </tr>
            ) : (
              lines.map((line, index) => (
                <tr key={line.lineNo}>
                  <td className="po-center">{index + 1}</td>
                  <td>{line.description}</td>
                  <td className="po-center">{line.hsnSac || '—'}</td>
                  <td className="po-center">{formatQuantity(line.quantityMicros)}</td>
                  <td className="po-center">{line.uom ?? 'Nos'}</td>
                  <td className="po-num">{formatIndianRupees(line.unitRate)}</td>
                  <td className="po-num">{formatIndianRupees(line.amount)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>

        <section className="po-summary-grid">
          <div className="po-words-box">
            <div className="po-words-label">Total in Words:</div>
            <p className="po-words-text">{rupeesToWords(order.gross)}</p>
          </div>

          <div className="po-totals-box">
            <div className="po-total-row">
              <span>Subtotal (Taxable):</span>
              <strong>{formatIndianRupees(order.taxable)}</strong>
            </div>
            <div className="po-total-row">
              <span>GST:</span>
              <strong>{formatIndianRupees(order.gst)}</strong>
            </div>
            <div className="po-grand-row">
              <span>Grand Total:</span>
              <span className="po-grand-value">{formatIndianRupees(order.gross)}</span>
            </div>
          </div>
        </section>

        <footer className="po-terms">
          {(termsRes?.paymentTerms || termsRes?.expectedDeliveryDate || termsRes?.referenceNumber) ? (
            <div style={{ marginBottom: '12px', padding: '8px 10px', border: '1px solid #d6d3d1', borderRadius: '4px', fontSize: '12px' }}>
              {termsRes.paymentTerms ? <div><strong>Payment Terms:</strong> {termsRes.paymentTerms}</div> : null}
              {termsRes.expectedDeliveryDate ? <div><strong>Expected Delivery:</strong> {termsRes.expectedDeliveryDate}</div> : null}
              {termsRes.referenceNumber ? <div><strong>Reference / Quote #:</strong> {termsRes.referenceNumber}</div> : null}
            </div>
          ) : null}
          <h3>General Terms &amp; Conditions</h3>
          {termsRes?.generalTerms ? (
            <p style={{ whiteSpace: 'pre-line' }}>{termsRes.generalTerms}</p>
          ) : company?.documentFooter ? (
            <p>{company.documentFooter}</p>
          ) : (
            <ol>
              <li>Material must match specifications exactly; any deviations require written approval prior to dispatch.</li>
              <li>Delivery to be completed on or before the agreed schedule.</li>
              <li>Invoice must reference this Purchase Order number and should be sent to billing.</li>
              <li>Payment will be processed strictly as per the agreed payment terms.</li>
            </ol>
          )}

          <div className="po-signatures">
            <div className="po-sig-box">
              <div className="po-sig-line">
                <p className="po-sig-title">Vendor Acceptance</p>
                <p className="po-sig-sub">Signature &amp; Company Seal</p>
              </div>
            </div>
            <div className="po-sig-box">
              <div className="po-sig-line">
                <p className="po-sig-title">{company?.signatory || 'Authorised Signatory'}</p>
                <p className="po-sig-sub">For {firmName}</p>
              </div>
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}
