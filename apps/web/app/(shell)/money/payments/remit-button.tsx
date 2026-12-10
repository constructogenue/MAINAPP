'use client';

import { useState, type ReactNode } from 'react';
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
