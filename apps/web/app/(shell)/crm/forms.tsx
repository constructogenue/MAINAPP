'use client';

import { useActionState, useId, type ReactNode } from 'react';
import { ActionButton, Choice, Field, Form, IDLE, MoneyField, Notes } from '@cog/design-system';
import { convertLead, createLead, deleteLead, moveLeadStage, updateLead } from './actions';
import { editStageOptions } from './stage';

const PROBABILITY_HINT =
  'A whole percent, entered by you based on deal stage and client readiness.';

function LeadFields({ lead, clientNames }: { lead?: LeadDefaults; clientNames?: readonly string[] }): ReactNode {
  const clientsListId = useId();
  const hasClients = clientNames !== undefined && clientNames.length > 0;
  return (
    <>
      <div className="row">
        <Field
          name="clientName"
          label="Client"
          required
          {...(hasClients ? { list: clientsListId, hint: 'Pick an existing client or type a new one.' } : {})}
          {...(lead === undefined ? {} : { defaultValue: lead.clientName })}
        />
        {hasClients ? (
          <datalist id={clientsListId}>
            {clientNames.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        ) : null}
        <Field
          name="contactName"
          label="Contact person name"
          required
          placeholder="Full name of client contact"
          {...(lead === undefined ? {} : { defaultValue: lead.contactName })}
        />
        <Field
          name="phone"
          label="Phone"
          {...(lead === undefined ? {} : { defaultValue: lead.phone })}
        />
        <Field
          name="email"
          label="Email"
          {...(lead === undefined ? {} : { defaultValue: lead.email })}
        />
      </div>
      <div className="row">
        <Choice
          name="stage"
          label="Stage"
          required
          options={editStageOptions(lead?.stage ?? 'lead')}
          defaultValue={lead?.stage ?? 'lead'}
        />
        <MoneyField
          name="estimatedValue"
          label="Estimated value"
          required
          {...(lead === undefined ? {} : { defaultValue: lead.estimatedValue })}
        />
        <Field
          name="probabilityPct"
          label="Probability (%)"
          required
          hint={PROBABILITY_HINT}
          defaultValue={lead?.probabilityPct ?? '50'}
        />
        <Field
          name="expectedClose"
          label="Expected close"
          type="date"
          {...(lead === undefined ? {} : { defaultValue: lead.expectedClose })}
        />
      </div>
      <div className="row">
        <Field
          name="projectType"
          label="Project type"
          {...(lead === undefined ? {} : { defaultValue: lead.projectType })}
        />
        <Field
          name="source"
          label="Source"
          {...(lead === undefined ? {} : { defaultValue: lead.source })}
        />
        <Field
          name="city"
          label="City"
          {...(lead === undefined ? {} : { defaultValue: lead.city })}
        />
        <Field
          name="consultant"
          label="Consultant"
          {...(lead === undefined ? {} : { defaultValue: lead.consultant })}
        />
      </div>
      <Notes
        name="notes"
        label="Notes"
        rows={2}
        {...(lead === undefined ? {} : { defaultValue: lead.notes })}
      />
    </>
  );
}

export function NewLeadForm({ clientNames }: { clientNames?: readonly string[] } = {}): ReactNode {
  return (
    <Form action={createLead} submitLabel="Add to pipeline" pendingLabel="Adding…">
      <LeadFields {...(clientNames === undefined ? {} : { clientNames })} />
    </Form>
  );
}

export interface LeadDefaults {
  readonly id: string;
  readonly clientName: string;
  readonly contactName: string;
  readonly phone: string;
  readonly email: string;
  readonly stage: string;
  readonly estimatedValue: string;
  readonly probabilityPct: string;
  readonly expectedClose: string;
  readonly projectType: string;
  readonly source: string;
  readonly city: string;
  readonly consultant: string;
  readonly notes: string;
  /** The owner as read, `''` for none: not a field of the form, sent back as it was (CF-CRM-07). */
  readonly ownerId: string;
  readonly version: string;
}

export function EditLeadForm({ lead, clientNames }: { lead: LeadDefaults; clientNames?: readonly string[] }): ReactNode {
  return (
    <Form action={updateLead.bind(null, lead.id)} submitLabel="Save lead" pendingLabel="Saving…">
      <input type="hidden" name="expectedVersion" defaultValue={lead.version} />
      {/* an edit sends the whole lead (`updateLead`): the owner this form does not show goes back as it was read, or the save
          clears it (CF-CRM-07). The version beside it refuses a save over an owner changed since */}
      <input type="hidden" name="ownerId" defaultValue={lead.ownerId} />
      <LeadFields lead={lead} {...(clientNames === undefined ? {} : { clientNames })} />
    </Form>
  );
}

/** Inline stage switcher for Kanban board cards. */
export function QuickStageForm({
  leadId,
  clientName,
  stage,
  estimatedValue,
  probabilityPct,
  ownerId,
  version,
}: {
  leadId: string;
  clientName: string;
  stage: string;
  estimatedValue: string;
  probabilityPct: number;
  ownerId: string | null;
  version: number;
}): ReactNode {
  const [state, action, pending] = useActionState(moveLeadStage.bind(null, leadId), IDLE);
  const options = editStageOptions(stage);
  return (
    <form action={action} className="u-mt-2">
      <input type="hidden" name="clientName" value={clientName} />
      <input type="hidden" name="estimatedValue" value={estimatedValue} />
      <input type="hidden" name="probabilityPct" value={String(probabilityPct)} />
      <input type="hidden" name="expectedVersion" value={String(version)} />
      {ownerId === null ? null : <input type="hidden" name="ownerId" value={ownerId} />}
      <div className="field">
        <select
          name="stage"
          aria-label={`Move ${clientName} stage`}
          defaultValue={stage}
          disabled={pending}
          onChange={(e) => e.currentTarget.form?.requestSubmit()}
        >
          {options.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {state.error !== null ? <p className="hint">{state.error}</p> : null}
    </form>
  );
}

export function ConvertLeadForm({
  leadId,
  version,
  projects,
}: {
  leadId: string;
  version: number;
  projects: ReadonlyArray<readonly [string, string]>;
}): ReactNode {
  return (
    <Form
      action={convertLead.bind(null, leadId)}
      submitLabel="Attach to project"
      pendingLabel="Attaching…"
    >
      <input type="hidden" name="expectedVersion" defaultValue={String(version)} />
      <Choice
        name="projectId"
        label="Project"
        required
        options={projects}
        hint="The lead keeps its own record; this records which project it became."
      />
    </Form>
  );
}

export function DeleteLeadButton({ leadId, clientName }: { leadId: string; clientName: string }): ReactNode {
  return (
    <ActionButton
      action={deleteLead.bind(null, leadId)}
      label="Delete"
      pendingLabel="Deleting…"
      className="btn danger sm"
      confirm={{ title: `Delete ${clientName}?`, body: 'The lead, its contacts and its activity go with it, and they cannot be brought back.' }}
    />
  );
}
