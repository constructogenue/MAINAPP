'use client';

import { useState, type ChangeEvent, type ReactNode } from 'react';
import { Field, Form, MoneyField } from '@cog/design-system';
import { acknowledgeBill, payBill, returnBillToVendor } from './actions';

interface ScanState {
  readonly key: number;
  readonly taxable: string;
  readonly gst: string;
  readonly status: string | null;
  readonly busy: boolean;
}

/**
 * Acknowledging a bill: the split the invoice shows, and when it is due.
 * The server refuses a split that does not add up to what was claimed.
 */
export function AcknowledgeBillForm({ billId }: { billId: string }): ReactNode {
  const [scan, setScan] = useState<ScanState>({ key: 0, taxable: '', gst: '', status: null, busy: false });

  async function onScanFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.target.files?.[0];
    if (file === undefined) return;
    setScan((prev) => ({ ...prev, busy: true, status: 'Reading bill…' }));
    try {
      const body = new FormData();
      body.append('file', file);
      const res = await fetch('/api/ai/parse-invoice', { method: 'POST', body });
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        fields?: { taxableAmount?: string; gstAmount?: string; totalAmount?: string };
      };
      if (!res.ok || data.ok !== true) {
        setScan((prev) => ({ ...prev, busy: false, status: data.error ?? 'Could not parse bill.' }));
        return;
      }
      const taxable = data.fields?.taxableAmount ?? '';
      const gst = data.fields?.gstAmount ?? '';
      const foundAny = taxable !== '' || gst !== '';
      setScan((prev) => ({
        key: prev.key + 1,
        taxable: taxable !== '' ? taxable : prev.taxable,
        gst: gst !== '' ? gst : prev.gst,
        busy: false,
        status: foundAny
          ? 'Auto-filled from uploaded bill — review before acknowledging.'
          : 'No taxable/GST figures detected automatically; please enter manually.',
      }));
    } catch {
      setScan((prev) => ({ ...prev, busy: false, status: 'Upload failed while parsing bill.' }));
    }
  }

  return (
    <Form action={acknowledgeBill.bind(null, billId)} submitLabel="Acknowledge the bill" pendingLabel="Saving…">
      <div className="field">
        <label htmlFor={`scan-${billId}`}>Auto-fill from bill PDF / image (optional)</label>
        <input
          id={`scan-${billId}`}
          type="file"
          accept=".pdf,image/*"
          disabled={scan.busy}
          onChange={(e) => void onScanFile(e)}
        />
        {scan.status === null ? null : <p className="hint">{scan.status}</p>}
      </div>
      <div key={scan.key} className="row">
        <MoneyField name="taxableAmount" label="Taxable value" required defaultValue={scan.taxable} />
        <MoneyField
          name="gstAmount"
          label="GST shown on the invoice"
          required
          defaultValue={scan.gst}
          hint="The two together must equal what the vendor claimed."
        />
      </div>
      <Field name="dueOn" label="Due on" type="date" required hint="The date it is payable. Due this week is read from this." />
    </Form>
  );
}

/** Returning a bill waiting to be acknowledged (J-07): a wrong or duplicate invoice goes back with why. */
export function ReturnBillForm({ billId }: { billId: string }): ReactNode {
  return (
    <Form action={returnBillToVendor.bind(null, billId)} submitLabel="Return to vendor" pendingLabel="Returning…">
      <Field name="reason" label="Reason" required hint="The vendor reads this in their portal, beside the bill." />
    </Form>
  );
}

/**
 * Paying an acknowledged bill in full. The tax, the retention and the net are
 * the server's, worked out on the provisional rates and shown on the voucher.
 */
export function PayBillForm({ billId }: { billId: string }): ReactNode {
  return (
    <Form action={payBill.bind(null, billId)} submitLabel="Pay this bill" pendingLabel="Paying…">
      <div className="row">
        <Field name="paidOn" label="Paid on" type="date" required />
        <Field name="reference" label="Bank reference" hint="The UTR or cheque number." />
      </div>
      <p className="hint u-m0">
        Tax is deducted and retention withheld at the provisional rates; the voucher shows how.
      </p>
    </Form>
  );
}
