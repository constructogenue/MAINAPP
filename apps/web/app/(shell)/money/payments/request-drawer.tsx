'use client';

import { useState, type ReactNode } from 'react';
import { formatIndianRupees, formatRupeesOrEmpty } from '@cog/money';
import { Drawer, Form, Icon, MoneyField, Notes } from '@cog/design-system';
import { createPaymentRequestAction } from './actions';

export interface VendorChoice {
  readonly id: string;
  readonly name: string;
}

export interface OrderChoice {
  readonly id: string;
  readonly number: string;
  readonly vendorId: string;
  readonly projectId: string | null;
  readonly projectName: string;
  readonly gross: string;
  readonly paid: string;
  readonly balance: string;
}

export function NewPaymentRequestDrawer({
  vendors,
  orders,
}: {
  vendors: readonly VendorChoice[];
  orders: readonly OrderChoice[];
}): ReactNode {
  const [open, setOpen] = useState(false);
  const [vendorId, setVendorId] = useState('');
  const [orderId, setOrderId] = useState('');
  const [amountKey, setAmountKey] = useState(0);
  const [prefillAmount, setPrefillAmount] = useState('');

  function changeOrder(id: string) {
    setOrderId(id);
    setPrefillAmount('');
    setAmountKey((key) => key + 1);
  }

  const selectedVendor = vendors.find((v) => v.id === vendorId);
  const vendorOrders = orders.filter((o) => o.vendorId === vendorId);
  const selectedOrder = vendorOrders.find((o) => o.id === orderId) ?? null;

  return (
    <>
      <button type="button" className="btn primary" onClick={() => setOpen(true)}>
        <Icon name="plus" />
        New Request
      </button>
      <Drawer
        title="New payment request"
        sub="Choose a vendor and check the outstanding balance before submitting."
        wide
        open={open}
        onClose={() => setOpen(false)}
      >
        <Form action={createPaymentRequestAction} submitLabel="Submit Payment Request" pendingLabel="Submitting…">
          <input type="hidden" name="vendorName" value={selectedVendor?.name ?? ''} />
          <input type="hidden" name="purchaseOrderId" value={selectedOrder?.id ?? ''} />
          <input type="hidden" name="poNumber" value={selectedOrder?.number ?? ''} />
          <input type="hidden" name="poValue" value={selectedOrder?.gross ?? '0'} />
          <input type="hidden" name="projectId" value={selectedOrder?.projectId ?? ''} />
          <input type="hidden" name="projectName" value={selectedOrder?.projectName ?? ''} />

          <div className="card">
            <div className="card-h">
              <span className="ct">1. Vendor and purchase order</span>
            </div>
            <div className="card-b stack">
              <div className="row">
                <div className="field">
                  <label htmlFor="pr-vendor">Vendor</label>
                  <select
                    id="pr-vendor"
                    name="vendorId"
                    required
                    value={vendorId}
                    onChange={(e) => {
                      setVendorId(e.target.value);
                      changeOrder('');
                    }}
                  >
                    <option value="">Select vendor…</option>
                    {vendors.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field">
                  <label htmlFor="pr-po">Purchase Order</label>
                  <select
                    id="pr-po"
                    value={orderId}
                    disabled={!vendorId}
                    onChange={(e) => changeOrder(e.target.value)}
                  >
                    <option value="">General / No specific PO</option>
                    {vendorOrders.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.number} — {o.projectName || 'General'} ({formatIndianRupees(o.gross)})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {selectedOrder ? (
                <dl className="kv">
                  <dt>P.O Value</dt>
                  <dd><strong>{formatIndianRupees(selectedOrder.gross)}</strong></dd>
                  <dt>Paid to Date</dt>
                  <dd>{formatIndianRupees(selectedOrder.paid)}</dd>
                  <dt>Current Balance</dt>
                  <dd>
                    <strong>{formatIndianRupees(selectedOrder.balance)}</strong>{' '}
                    {BigInt(selectedOrder.balance) > 0n ? (
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => {
                          setPrefillAmount(formatRupeesOrEmpty(selectedOrder.balance));
                          setAmountKey((k) => k + 1);
                        }}
                      >
                        Use balance
                      </button>
                    ) : null}
                  </dd>
                </dl>
              ) : null}
            </div>
          </div>

          <div className="card" key={vendorId + '/' + orderId}>
            <div className="card-h">
              <span className="ct">2. Payment details</span>
            </div>
            <div className="card-b stack">
              <div className="row">
                <div className="field">
                  <label htmlFor="pr-mode">Payment Mode</label>
                  <select id="pr-mode" name="paymentMode" defaultValue="NEFT">
                    <option value="NEFT">NEFT</option>
                    <option value="RTGS">RTGS</option>
                    <option value="IMPS">IMPS</option>
                    <option value="UPI">UPI</option>
                    <option value="Cheque">Cheque</option>
                  </select>
                </div>
                <MoneyField
                  key={amountKey}
                  name="requestedAmount"
                  label="Requested Amount"
                  defaultValue={prefillAmount}
                  required
                />
                <MoneyField name="tdsAmount" label="TDS Deduction (optional)" />
              </div>

              <Notes name="remarks" label="Remarks / Invoice Ref" rows={2} />
            </div>
          </div>
        </Form>
      </Drawer>
    </>
  );
}
