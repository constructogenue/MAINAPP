'use client';

import { useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { formatRupeesOrEmpty } from '@cog/money';
import { MoneyField, Notes, ActionButton, MoneyExact, Drawer, Field, Form, Pill } from '@cog/design-system';
import {
  decidePaymentRequestAction,
  postPaymentRequestAction,
  remitPaymentRequestAction,
} from './actions';

export function RequestDecisionButtons({
  request,
  poPaid = null,
  poBalance = null,
  projectInflow = null,
  projectOutflow = null,
  projectCollectionPct = null,
}: {
  request: import('@cog/contracts').PaymentRequestRecord;
  poPaid?: string | null;
  poBalance?: string | null;
  projectInflow?: string | null;
  projectOutflow?: string | null;
  projectCollectionPct?: number | null;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const [reject, setReject] = useState(false);
  const pending = ['procurement', 'finance', 'director'].includes(request.stage);
  return (
    <>
      <button type="button" className="btn sm" onClick={() => { setReject(false); setOpen(true); }}>{pending ? 'Review' : 'History'}</button>
      <Drawer title={request.requestNo} sub={request.vendorName} open={open} onClose={() => setOpen(false)}>
        <dl className="kv">
          <dt>Project</dt><dd>{request.projectName || 'General'}</dd>
          <dt>Purchase order</dt><dd>{request.poNumber || 'No PO'}</dd>
          {request.purchaseOrderId ? (
            <>
              <dt>PO value</dt><dd><MoneyExact wire={request.poValue} /></dd>
              <dt>Already paid</dt><dd>{poPaid === null ? '—' : <MoneyExact wire={poPaid} />}</dd>
              <dt>Current PO balance</dt><dd>{poBalance === null ? '—' : <MoneyExact wire={poBalance} />}</dd>
            </>
          ) : null}
          <dt>Stage</dt><dd>{request.stage}</dd>
          <dt>Requested</dt><dd><MoneyExact wire={request.requestedAmount} /></dd>
          <dt>TDS</dt><dd><MoneyExact wire={request.tdsAmount} /></dd>
          <dt>Net payable</dt><dd><strong><MoneyExact wire={request.netAmount} /></strong></dd>
          <dt>Payment method</dt><dd>{request.paymentMode}</dd>
          {projectInflow !== null || projectOutflow !== null ? (
            <>
              <dt>Project inflow</dt>
              <dd>
                {projectInflow === null ? '—' : <MoneyExact wire={projectInflow} />}
                {projectCollectionPct !== null ? ` (${projectCollectionPct}% collected)` : ''}
              </dd>
              <dt>Project outflow</dt>
              <dd>{projectOutflow === null ? '—' : <MoneyExact wire={projectOutflow} />}</dd>
            </>
          ) : null}
          <dt>Remarks</dt><dd>{request.remarks || 'None'}</dd>
        </dl>
        {request.decisions?.length ? (
          <section aria-label="Decision history">
            <h3>Decision history</h3>
            {request.decisions.map((entry) => (
              <div key={entry.at} className="card card-b">
                <strong>{entry.stage} · {entry.decision === 'approve' ? 'Approved' : 'Rejected'}</strong>
                <p>{new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(entry.at))} IST</p>
                <p>Amount <MoneyExact wire={entry.amount} /> · TDS <MoneyExact wire={entry.tds} /></p>
                {entry.reason ? <p>{entry.reason}</p> : null}
                <small>Reviewer ID {entry.actor}</small>
              </div>
            ))}
          </section>
        ) : null}
        {pending && request.decisions === undefined ? <p role="alert">Review controls require the updated payment service. Refresh after the upgrade.</p> : null}
        {pending && request.decisions !== undefined ? (
          <div className="card card-b">
            <div className="actions">
              <button type="button" className="btn" aria-pressed={!reject} onClick={() => setReject(false)}>Approve</button>
              <button type="button" className="btn" aria-pressed={reject} onClick={() => setReject(true)}>Reject</button>
            </div>
            <Form key={String(reject)} action={decidePaymentRequestAction.bind(null, request.id, request.stage, reject ? 'reject' : 'approve')}
              submitLabel={reject ? 'Confirm rejection' : 'Confirm approval'} pendingLabel="Saving decision...">
              {!reject ? <>
                <MoneyField name="approvedAmount" label="Approved amount before TDS" required defaultValue={formatRupeesOrEmpty(request.reviewedAmount ?? request.requestedAmount)} />
                <MoneyField name="tdsAmount" label="TDS amount" defaultValue={formatRupeesOrEmpty(request.tdsAmount)} />
              </> : null}
              <Notes name="reason" label={reject ? 'Reason for rejection (required)' : 'Review note (optional)'} rows={3} />
            </Form>
          </div>
        ) : null}
      </Drawer>
    </>
  );
}

export function RemitRequestDrawer({
  requestId,
  requestNo,
  vendorName,
}: {
  requestId: string;
  requestNo: string;
  vendorName: string;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const today = new Date().toISOString().slice(0, 10);

  return (
    <>
      <button type="button" className="btn primary sm" onClick={() => setOpen(true)}>
        Remit / Mark Paid
      </button>
      <Drawer title={`Remit ${requestNo}`} sub={vendorName} open={open} onClose={() => setOpen(false)}>
        <Form
          action={remitPaymentRequestAction.bind(null, requestId)}
          submitLabel="Confirm Remittance & Post"
          pendingLabel="Remitting…"
        >
          <Field name="utrReference" label="UTR / Bank Reference" required placeholder="e.g. HDFCN2612345678" />
          <Field name="paidOn" label="Remittance Date" type="date" required defaultValue={today} />
        </Form>
      </Drawer>
    </>
  );
}

export function PostRequestButton({ requestId, posted }: { requestId: string; posted: boolean }): ReactNode {
  if (posted) {
    return <Pill tone="ok">Posted</Pill>;
  }
  return (
    <ActionButton
      action={postPaymentRequestAction.bind(null, requestId)}
      label="Post"
      pendingLabel="Posting…"
      className="btn sm"
    />
  );
}

export interface EditVendorOption {
  readonly id: string;
  readonly name: string;
}

export interface EditPoOption {
  readonly id: string;
  readonly number: string;
  readonly gross: string;
  readonly projectId: string | null;
  readonly projectName: string;
  readonly vendorId: string;
}

export function EditRemitRequestDrawer({
  request,
  vendors,
  orders,
}: {
  request: import('@cog/contracts').PaymentRequestRecord;
  vendors: readonly EditVendorOption[];
  orders: readonly EditPoOption[];
}): ReactNode {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [vendorId, setVendorId] = useState(request.vendorId);
  const [purchaseOrderId, setPurchaseOrderId] = useState(request.purchaseOrderId ?? '');
  const [paymentMode, setPaymentMode] = useState(request.paymentMode || 'NEFT');
  const [utrReference, setUtrReference] = useState(request.utrReference || '');
  const [paidOn, setPaidOn] = useState(request.paidOn ? request.paidOn.slice(0, 10) : '');
  const [remarks, setRemarks] = useState(request.remarks || '');
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setMsg('');
    try {
      const v = vendors.find((x) => x.id === vendorId);
      const po = orders.find((x) => x.id === purchaseOrderId);
      const res = await fetch(`/api/erp/money/payment-requests/${request.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          vendorId,
          vendorName: v?.name ?? request.vendorName,
          purchaseOrderId: purchaseOrderId || null,
          poNumber: po ? po.number : '',
          poValue: po ? po.gross : '0',
          projectId: po ? po.projectId : null,
          projectName: po ? po.projectName : 'General',
          paymentMode,
          utrReference,
          paidOn: paidOn || null,
          remarks,
        }),
      });
      if (res.ok) {
        setOpen(false);
        router.refresh();
      } else {
        setMsg('Could not update payment.');
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <button type="button" className="btn sm" onClick={() => setOpen(true)}>
        Edit
      </button>
      <Drawer title={`Edit ${request.requestNo}`} sub="Change vendor, PO, UTR, mode or remittance date" open={open} onClose={() => setOpen(false)}>
        <form onSubmit={handleSave} className="erp-form">
          {msg ? <div className="erp-notice erp-notice-error">{msg}</div> : null}
          <div>
            <label className="erp-kpi-label" htmlFor={`ed-v-${request.id}`}>Vendor</label>
            <select
              id={`ed-v-${request.id}`}
              className="erp-select"
              value={vendorId}
              onChange={(e) => setVendorId(e.target.value)}
            >
              {vendors.map((v) => (
                <option key={v.id} value={v.id}>{v.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="erp-kpi-label" htmlFor={`ed-po-${request.id}`}>Purchase Order</label>
            <select
              id={`ed-po-${request.id}`}
              className="erp-select"
              value={purchaseOrderId}
              onChange={(e) => {
                const nextPoId = e.target.value;
                setPurchaseOrderId(nextPoId);
                const matched = orders.find((o) => o.id === nextPoId);
                if (matched?.vendorId) setVendorId(matched.vendorId);
              }}
            >
              <option value="">No PO (General)</option>
              {orders.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.number} — {o.projectName || 'General'}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="erp-kpi-label" htmlFor={`ed-mode-${request.id}`}>Payment Mode</label>
            <select
              id={`ed-mode-${request.id}`}
              className="erp-select"
              value={paymentMode}
              onChange={(e) => setPaymentMode(e.target.value)}
            >
              <option value="NEFT">NEFT</option>
              <option value="RTGS">RTGS</option>
              <option value="IMPS">IMPS</option>
              <option value="UPI">UPI</option>
              <option value="Cheque">Cheque</option>
              <option value="Cash">Cash</option>
            </select>
          </div>
          <div>
            <label className="erp-kpi-label" htmlFor={`ed-utr-${request.id}`}>UTR / Bank Reference</label>
            <input
              id={`ed-utr-${request.id}`}
              className="erp-input"
              value={utrReference}
              onChange={(e) => setUtrReference(e.target.value)}
              placeholder="e.g. HDFCN2612345678"
            />
          </div>
          <div>
            <label className="erp-kpi-label" htmlFor={`ed-date-${request.id}`}>Remittance Date</label>
            <input
              id={`ed-date-${request.id}`}
              type="date"
              className="erp-input"
              value={paidOn}
              onChange={(e) => setPaidOn(e.target.value)}
            />
          </div>
          <div>
            <label className="erp-kpi-label" htmlFor={`ed-rem-${request.id}`}>Remarks</label>
            <textarea
              id={`ed-rem-${request.id}`}
              rows={2}
              className="erp-input"
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
            />
          </div>
          <button type="submit" disabled={saving} className="erp-btn erp-btn-primary">
            {saving ? 'Saving...' : 'Save Changes'}
          </button>
        </form>
      </Drawer>
    </>
  );
}
