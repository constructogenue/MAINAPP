'use client';

import type { ReactNode } from 'react';
import { ActionButton, Choice, Field, Form, MoneyField, Notes } from '@cog/design-system';
import {
  createChangeOrder,
  decideChangeOrder,
  editChangeOrder,
  reviseChangeOrder,
  submitChangeOrder,
  withdrawChangeOrder,
} from './actions';
import { formatRupeesOrEmpty } from '@cog/money';

export function NewChangeOrderForm({ projectId }: { projectId: string }): ReactNode {
  return (
    <Form
      action={createChangeOrder.bind(null, projectId)}
      submitLabel="Raise variation"
      pendingLabel="Raising…"
    >
      <div className="row">
        <Field name="number" label="Variation / Order number" placeholder="Auto-generated if blank" />
        <Field name="title" label="Title" required />
        <MoneyField
          name="costImpact"
          label="Cost impact"
          required
          hint="Signed. A credit to the client is entered as a negative amount — not as a positive one labelled differently."
        />
      </div>
      <Notes name="description" label="Rationale" rows={2} />
    </Form>
  );
}

export function SubmitChangeOrderForm({
  projectId,
  changeOrderId,
  version,
}: {
  projectId: string;
  changeOrderId: string;
  version: number;
}): ReactNode {
  return (
    <Form idScope={`send-${changeOrderId}`}
      action={submitChangeOrder.bind(null, projectId, changeOrderId)}
      submitLabel="Send for review"
      pendingLabel="Sending…"
    >
      <input type="hidden" name="expectedVersion" defaultValue={String(version)} />
      <p className="hint u-m0">
        It goes to the client once it has been through the firm&rsquo;s own review. A zero-value
        variation is refused: a variation that changes nothing is a note, and it would still enter
        the contract-value arithmetic as a decided item.
      </p>
    </Form>
  );
}

/**
 * `evidence`: the documents attached to this variation. An approval names the client's signed approval among them
 * (RPT-C-28); a rejection needs none. With none attached, only a rejection can be recorded, and the form says so.
 */
export function DecideChangeOrderForm({
  projectId,
  changeOrderId,
  version,
  evidence,
}: {
  projectId: string;
  changeOrderId: string;
  version: number;
  evidence: readonly { readonly id: string; readonly fileName: string }[];
}): ReactNode {
  return (
    <Form idScope={`decide-${changeOrderId}`}
      action={decideChangeOrder.bind(null, projectId, changeOrderId)}
      submitLabel="Record the decision"
      pendingLabel="Recording…"
    >
      <input type="hidden" name="expectedVersion" defaultValue={String(version)} />
      <div className="row">
        <Choice
          name="decision"
          label="Decision"
          required
          // an approval is recorded with the client's signed approval (RPT-C-28): with nothing attached it is not offered
          options={
            evidence.length === 0
              ? [['reject', 'Client rejected']]
              : [
                  ['approve', 'Client approved'],
                  ['reject', 'Client rejected'],
                ]
          }
        />
        <Field
          name="signedBy"
          label="Signed by"
          required
          hint="Who at the client signed. Required — a decided variation with no signatory is not evidence of one."
        />
      </div>
      {evidence.length === 0 ? (
        <p className="hint u-m0">
          No signed approval is attached yet, so only the client&apos;s rejection can be recorded here. Once the
          client&apos;s signed approval is attached to this variation, their approval can be recorded against it.
        </p>
      ) : (
        <div className="row">
          <Choice
            name="evidenceDocumentId"
            label="The client's signed approval"
            options={evidence.map((d) => [d.id, d.fileName] as const)}
            {...(evidence[0] === undefined ? {} : { defaultValue: evidence[0].id })}
            hint="The newest attached is chosen; choose another if that is not the one the client signed."
          />
        </div>
      )}
      <p className="hint u-m0">
        Recorded once. A second decision is refused rather than applied — CO-04: approving twice
        in the legacy adds the cost twice.
      </p>
    </Form>
  );
}

/** The draft, as it stands, to correct and send again. */
export function EditChangeOrderForm({
  projectId,
  changeOrder,
}: {
  projectId: string;
  changeOrder: { readonly id: string; readonly number: string; readonly title: string; readonly description: string; readonly costImpact: string; readonly version: number };
}): ReactNode {
  return (
    <Form action={editChangeOrder.bind(null, projectId, changeOrder.id, changeOrder.version)} submitLabel="Save the draft" pendingLabel="Saving…">
      <div className="row">
        <Field name="number" label="Variation number" required defaultValue={changeOrder.number} />
        <Field name="title" label="Title" required defaultValue={changeOrder.title} />
        <MoneyField
          name="costImpact"
          label="Cost impact"
          required
          defaultValue={formatRupeesOrEmpty(changeOrder.costImpact)}
          hint="Signed. A credit to the client is entered as a negative amount — not as a positive one."
        />
      </div>
      <Notes name="description" label="Rationale" rows={2} defaultValue={changeOrder.description} />
    </Form>
  );
}

export function WithdrawChangeOrderButton({ projectId, changeOrderId, version, number }: { projectId: string; changeOrderId: string; version: number; number: string }): ReactNode {
  return (
    <ActionButton
      action={withdrawChangeOrder.bind(null, projectId, changeOrderId, version)}
      label="Withdraw"
      pendingLabel="Withdrawing…"
      className="btn danger sm"
      confirm={{ title: `Withdraw ${number}?`, body: 'It stays on the record, and cannot be sent or signed again.' }}
    />
  );
}

export function ReviseChangeOrderButton({ projectId, changeOrderId, version }: { projectId: string; changeOrderId: string; version: number }): ReactNode {
  return <ActionButton action={reviseChangeOrder.bind(null, projectId, changeOrderId, version)} label="Revise" pendingLabel="Revising…" className="btn sm" />;
}
