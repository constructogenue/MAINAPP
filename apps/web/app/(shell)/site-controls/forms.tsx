'use client';

import { startTransition, useActionState, useRef, type ReactNode } from 'react';
import { Choice, Field, Form, MoneyField, Notes, Notice, RefusalLink, type ActionState } from '@cog/design-system';
import {
  declineImprest,
  recordMeasurement,
  reconcileImprest,
  requestImprest,
  sanctionImprest,
} from './actions';

export function RequestImprestForm({ projectId }: { projectId: string }): ReactNode {
  return (
    <Form
      action={requestImprest.bind(null, projectId)}
      submitLabel="Request"
      pendingLabel="Requesting…"
    >
      <div className="row">
        <MoneyField name="amountRequested" label="Amount requested" required />
      </div>
      <Notes name="purpose" label="Purpose" rows={2} />
    </Form>
  );
}

/**
 * Declining shares the row's one form, for its Reason, and is not its submit: Sanction is what Enter does, and a decline asks for a
 * press of its own. Its answer is drawn here, as the form's own would be for a sanction.
 */
function DeclineImprestButton({ projectId, imprestId, version }: { projectId: string; imprestId: string; version: number }): ReactNode {
  const [state, dispatch, pending] = useActionState(declineImprest.bind(null, projectId, imprestId, version), { error: null, ok: null } as ActionState);
  const press = useRef<HTMLButtonElement>(null);
  return (
    <>
      {state.error === null ? null : (
        <Notice tone="bad" title={state.error}>
          Nothing was recorded.
          <RefusalLink link={state.link} />
        </Notice>
      )}
      <button
        ref={press}
        type="button"
        className="btn danger sm"
        disabled={pending}
        onClick={() => {
          const form = press.current?.form;
          if (form !== null && form !== undefined) startTransition(() => dispatch(new FormData(form)));
        }}
      >
        {pending ? 'Declining…' : 'Decline'}
      </button>
    </>
  );
}

export function SanctionImprestForm({
  projectId,
  imprestId,
  version,
  requested,
}: {
  projectId: string;
  imprestId: string;
  version: number;
  requested: string;
}): ReactNode {
  return (
    <Form idScope={`sanction-${imprestId}`}
      action={sanctionImprest.bind(null, projectId, imprestId)}
      submitLabel="Sanction"
      pendingLabel="Sanctioning…"
    >
      <input type="hidden" name="expectedVersion" defaultValue={String(version)} />
      <MoneyField
        name="amountSanctioned"
        label="Amount sanctioned"
        required
        defaultValue={requested}
        hint="May be less than was asked for. Prefilled with the request, not fixed to it — the legacy sends the requested amount with no field to change it."
      />
      {/* Enter here would press Sanction, the form's submit, and move cash: a reason is not a sanction */}
      <div
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.preventDefault();
        }}
      >
        <Field name="reason" label="Reason" hint="Only to decline: the person who asked reads it." />
      </div>
      <DeclineImprestButton projectId={projectId} imprestId={imprestId} version={version} />
    </Form>
  );
}

export function ReconcileImprestForm({
  projectId,
  imprestId,
  version,
}: {
  projectId: string;
  imprestId: string;
  version: number;
}): ReactNode {
  return (
    <Form idScope={`reconcile-${imprestId}`}
      action={reconcileImprest.bind(null, projectId, imprestId)}
      submitLabel="Reconcile"
      pendingLabel="Reconciling…"
    >
      <input type="hidden" name="expectedVersion" defaultValue={String(version)} />
      <MoneyField
        name="amountReconciled"
        label="Amount actually spent"
        required
        hint="Cannot exceed the sanction — a CHECK constraint, not only a branch."
      />
    </Form>
  );
}

export function RecordMeasurementForm({
  projectId,
  boqLines,
  units,
}: {
  projectId: string;
  boqLines: ReadonlyArray<readonly [string, string]>;
  /** The list every unit is read against, and the units of the project's BOQ lines it does not have (`unitChoices`). */
  units: ReadonlyArray<readonly [string, string]>;
}): ReactNode {
  return (
    <Form
      action={recordMeasurement.bind(null, projectId)}
      submitLabel="Record measurement"
      pendingLabel="Recording…"
    >
      <div className="row">
        <Field name="description" label="Item measured" required />
        <Field name="quantity" label="Quantity" required placeholder="12.375" />
        {/* one spelling per unit, from the list every unit is read against (D-17), and a BOQ line's own unit where the list
            has none: a measurement against a line in bags is recorded in bags */}
        <Choice name="uom" label="Unit" required options={units} />
        <Field name="measuredOn" label="Measured on" type="date" required />
      </div>
      <div className="row">
        <Field name="location" label="Location or zone" />
        <Field
          name="signedByClient"
          label="Signed by, for the client"
          required
          hint="Required. A joint measurement with no client signatory is not a joint measurement."
        />
        <Choice name="boqItemId" label="Against BOQ line (optional)" options={boqLines} />
      </div>
      <p className="hint u-m0">
        Append-only. There is no edit and no delete: a measurement the client signed is evidence.
      </p>
    </Form>
  );
}
