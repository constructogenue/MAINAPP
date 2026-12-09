'use client';

import { useState, type ReactNode } from 'react';
import { Choice, Field, Form, type ActionState } from '@cog/design-system';
import { disableTenantLogin, provisionTenant, setTenantPlan } from './actions';

/**
 * An operator's label for an organisation's plan. Blank clears it. Nothing gates on it. The input starts on the chosen
 * organisation's current plan, so keeping it is leaving it alone (CF-PTL-14).
 */
export function SetPlanForm({ tenants, plans }: { tenants: ReadonlyArray<readonly [string, string]>; plans: Readonly<Record<string, string>> }): ReactNode {
  const [tenantId, setTenantId] = useState('');
  const current = plans[tenantId] ?? '';
  // a saved form goes back to its first option (`useResetAfterSaving`); what the input starts on goes back with it
  const save = async (state: ActionState, form: FormData): Promise<ActionState> => {
    const saved = await setTenantPlan(state, form);
    if (saved.error === null) setTenantId('');
    return saved;
  };
  return (
    <Form action={save} submitLabel="Save plan" pendingLabel="Saving…">
      <div className="row">
        <Choice name="tenantId" label="Organisation" required options={tenants} onChange={setTenantId} />
        {/* keyed by what it starts on: an uncontrolled input reads its default once, so a new choice needs a new input */}
        <Field key={`${tenantId}:${current}`} name="plan" label="Plan" placeholder="Pilot" defaultValue={current} hint="Up to 40 characters. Leave blank to clear." />
      </div>
    </Form>
  );
}

export function DisableLoginForm({ tenants }: { tenants: ReadonlyArray<readonly [string, string]> }): ReactNode {
  return (
    <Form action={disableTenantLogin} submitLabel="Disable login" pendingLabel="Disabling…">
      <div className="row">
        {/* a field's id is its name, and the plan form above has a `tenantId` too */}
        <Choice name="loginTenantId" label="Organisation" required options={tenants} />
        <Field name="email" label="Address of the login" required placeholder="leaver@firm.example" />
      </div>
    </Form>
  );
}

export function ProvisionTenantForm(): ReactNode {
  return (
    <Form action={provisionTenant} submitLabel="Create organisation" pendingLabel="Creating…">
      <div className="row">
        <Field
          name="slug"
          label="Slug"
          required
          placeholder="bhitarang-interiors"
          hint="Lower case letters, digits and hyphens. Permanent."
        />
        <Field name="legalName" label="Legal name" required placeholder="Bhitarang Interiors Private Limited" />
      </div>
      <div className="row">
        <Field
          name="appOrigin"
          label="App origin"
          required
          placeholder="https://bhitarang-interiors.example"
          hint="Where this organisation's invitation links point. Per-tenant, so no invite URL is ever a constant."
        />
      </div>
      <div className="row">
        <Field name="adminEmail" label="First administrator's email" type="email" required />
        <Field
          name="adminExternalId"
          label="Their identity-provider id"
          required
          hint="What the configured provider will present. With the local provider this is the same address."
        />
      </div>
      <p className="hint u-m0">
        The organisation and its first administrator are created in one transaction. A tenant with
        no administrator is one nobody can sign in to, and it holds the slug so the retry fails too.
      </p>
    </Form>
  );
}
