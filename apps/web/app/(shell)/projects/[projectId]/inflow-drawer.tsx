'use client';

import { useState, type ReactNode } from 'react';
import { Drawer, Field, Form, Icon, MoneyField, Notes } from '@cog/design-system';
import { recordProjectInflowAction } from '../actions';

export function RecordInflowDrawer({
  projectId,
  projectCode,
}: {
  projectId: string;
  projectCode: string;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const today = new Date().toISOString().slice(0, 10);

  return (
    <>
      <button type="button" className="btn primary sm" onClick={() => setOpen(true)}>
        <Icon name="plus" />
        Record Client Inflow
      </button>
      <Drawer title={`Record Client Inflow · ${projectCode}`} open={open} onClose={() => setOpen(false)}>
        <Form
          action={recordProjectInflowAction.bind(null, projectId)}
          submitLabel="Save Client Inflow"
          pendingLabel="Saving…"
        >
          <div className="row">
            <Field name="receivedOn" label="Received Date" type="date" required defaultValue={today} />
            <MoneyField name="amount" label="Amount Received" required />
            <MoneyField name="tdsDeducted" label="Client TDS Deducted (optional)" />
          </div>
          <div className="row">
            <div className="field">
              <label htmlFor="inflow-mode">Payment Mode</label>
              <select id="inflow-mode" name="mode" defaultValue="NEFT">
                <option value="NEFT">NEFT</option>
                <option value="RTGS">RTGS</option>
                <option value="IMPS">IMPS</option>
                <option value="UPI">UPI</option>
                <option value="Cheque">Cheque</option>
              </select>
            </div>
            <Field name="reference" label="UTR / Reference" placeholder="e.g. UTR123456" />
          </div>
          <Notes name="notes" label="Notes / Milestone" rows={2} />
        </Form>
      </Drawer>
    </>
  );
}
