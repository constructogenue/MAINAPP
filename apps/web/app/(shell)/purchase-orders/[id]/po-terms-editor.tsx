'use client';

import { useEffect, useState } from 'react';

export function PoTermsEditor({ orderId, canEdit }: { orderId: string; canEdit: boolean }) {
  const [paymentTerms, setPaymentTerms] = useState('');
  const [generalTerms, setGeneralTerms] = useState('');
  const [expectedDeliveryDate, setExpectedDeliveryDate] = useState('');
  const [referenceNumber, setReferenceNumber] = useState('');
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    fetch(`/api/erp/purchase-orders/${orderId}/terms`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d) return;
        setPaymentTerms(d.paymentTerms ?? '');
        setGeneralTerms(d.generalTerms ?? '');
        setExpectedDeliveryDate(d.expectedDeliveryDate ?? '');
        setReferenceNumber(d.referenceNumber ?? '');
      })
      .catch(() => {});
  }, [orderId]);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setMsg('');
    try {
      const res = await fetch(`/api/erp/purchase-orders/${orderId}/terms`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          paymentTerms,
          generalTerms,
          expectedDeliveryDate: expectedDeliveryDate || null,
          referenceNumber,
        }),
      });
      setMsg(res.ok ? 'Payment & general terms saved for this PO.' : 'Could not save terms.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={handleSave} className="erp-card" style={{ marginTop: '16px' }}>
      <div className="erp-card-head">
        <span>Payment Terms &amp; General Terms</span>
        {msg && <span className="erp-badge erp-badge-green">{msg}</span>}
      </div>
      <div className="erp-card-body erp-form">
        <div className="erp-form-row">
          <div style={{ flex: 2, minWidth: '220px' }}>
            <label className="erp-kpi-label" htmlFor="edit-po-payment-terms">Payment Terms</label>
            <input
              id="edit-po-payment-terms"
              list="edit-po-payment-terms-list"
              disabled={!canEdit}
              value={paymentTerms}
              onChange={(e) => setPaymentTerms(e.target.value)}
              placeholder="e.g. 50% advance, 50% on delivery"
              className="erp-input"
            />
            <datalist id="edit-po-payment-terms-list">
              <option value="100% against delivery" />
              <option value="50% advance, 50% on delivery" />
              <option value="30% advance, 70% on delivery" />
              <option value="30 days net credit" />
              <option value="45 days net credit" />
            </datalist>
          </div>
          <div style={{ flex: 1, minWidth: '160px' }}>
            <label className="erp-kpi-label" htmlFor="edit-po-delivery-date">Expected Delivery</label>
            <input
              id="edit-po-delivery-date"
              type="date"
              disabled={!canEdit}
              value={expectedDeliveryDate}
              onChange={(e) => setExpectedDeliveryDate(e.target.value)}
              className="erp-input"
            />
          </div>
          <div style={{ flex: 1, minWidth: '160px' }}>
            <label className="erp-kpi-label" htmlFor="edit-po-ref">Reference / Quote #</label>
            <input
              id="edit-po-ref"
              disabled={!canEdit}
              value={referenceNumber}
              onChange={(e) => setReferenceNumber(e.target.value)}
              placeholder="Vendor quote ref"
              className="erp-input"
            />
          </div>
        </div>
        <div>
          <label className="erp-kpi-label" htmlFor="edit-po-general-terms">General Terms &amp; Conditions</label>
          <textarea
            id="edit-po-general-terms"
            rows={3}
            disabled={!canEdit}
            value={generalTerms}
            onChange={(e) => setGeneralTerms(e.target.value)}
            placeholder="Delivery schedule, warranty, inspection, or special PO clauses..."
            className="erp-input"
          />
        </div>
        {canEdit && (
          <div>
            <button type="submit" disabled={saving} className="erp-btn erp-btn-primary">
              {saving ? 'Saving...' : 'Save Terms'}
            </button>
          </div>
        )}
      </div>
    </form>
  );
}
