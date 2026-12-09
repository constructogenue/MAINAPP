'use client';

import type { ReactNode } from 'react';
import type { ClientRecord } from '@cog/contracts';
import { ActionButton, Choice, Field, Form, Notes } from '@cog/design-system';
import { createClientAction, deleteClientAction, updateClientAction } from './actions';

export function NewClientForm(): ReactNode {
  return (
    <Form action={createClientAction} submitLabel="Register client" pendingLabel="Registering…">
      <div className="row">
        <Field name="name" label="Client / Brand name" required placeholder="e.g. Acme Workspaces Pvt Ltd" />
        <Field name="code" label="Client code" placeholder="Auto-generated if blank" />
      </div>
      <div className="row">
        <Field name="companyName" label="Legal company name" />
        <Field name="contactPerson" label="Primary contact person" />
      </div>
      <div className="row">
        <Field name="email" label="Email" type="email" />
        <Field name="phone" label="Phone" />
      </div>
      <div className="row">
        <Field name="gstin" label="GSTIN" placeholder="15-character GSTIN" />
        <Field name="pan" label="PAN" placeholder="10-character PAN" />
      </div>
      <div className="row">
        <Field name="city" label="City" />
        <Field name="state" label="State" />
        <Field name="pincode" label="Pincode" />
      </div>
      <div className="row">
        <Field name="paymentTerms" label="Payment terms" defaultValue="Net 30" />
        <Choice
          name="onboardingStatus"
          label="Onboarding status"
          defaultValue="pending"
          options={[
            ['pending', 'Pending'],
            ['invited', 'Portal Invited'],
            ['completed', 'Completed'],
          ]}
        />
      </div>
      <Notes name="billingAddress" label="Billing address" rows={2} />
      <Notes name="notes" label="Notes" rows={2} />
    </Form>
  );
}

export function EditClientForm({ client }: { client: ClientRecord }): ReactNode {
  return (
    <Form action={updateClientAction.bind(null, client.id)} submitLabel="Save client" pendingLabel="Saving…">
      <div className="row">
        <Field name="code" label="Client code" defaultValue={client.code} />
        <Field name="name" label="Client / Brand name" required defaultValue={client.name} />
        <Choice
          name="status"
          label="Status"
          defaultValue={client.status}
          options={[
            ['active', 'Active'],
            ['onboarding', 'Onboarding'],
            ['inactive', 'Inactive'],
          ]}
        />
      </div>
      <div className="row">
        <Field name="companyName" label="Legal company name" defaultValue={client.companyName} />
        <Field name="contactPerson" label="Primary contact" defaultValue={client.contactPerson} />
        <Choice
          name="onboardingStatus"
          label="Onboarding"
          defaultValue={client.onboardingStatus}
          options={[
            ['pending', 'Pending'],
            ['invited', 'Portal Invited'],
            ['completed', 'Completed'],
          ]}
        />
      </div>
      <div className="row">
        <Field name="email" label="Email" type="email" defaultValue={client.email} />
        <Field name="phone" label="Phone" defaultValue={client.phone} />
        <Field name="paymentTerms" label="Payment terms" defaultValue={client.paymentTerms} />
      </div>
      <div className="row">
        <Field name="gstin" label="GSTIN" defaultValue={client.gstin} />
        <Field name="pan" label="PAN" defaultValue={client.pan} />
      </div>
      <div className="row">
        <Field name="city" label="City" defaultValue={client.city} />
        <Field name="state" label="State" defaultValue={client.state} />
        <Field name="pincode" label="Pincode" defaultValue={client.pincode} />
      </div>
      <Notes name="billingAddress" label="Billing address" rows={2} defaultValue={client.billingAddress} />
      <Notes name="notes" label="Notes" rows={2} defaultValue={client.notes} />
    </Form>
  );
}

export function DeleteClientButton({ clientId, name }: { clientId: string; name: string }): ReactNode {
  return (
    <ActionButton
      action={deleteClientAction.bind(null, clientId)}
      label="Delete client"
      pendingLabel="Deleting…"
      className="btn danger sm"
      confirm={{
        title: `Delete ${name}?`,
        body: 'Clients with linked projects cannot be deleted.',
      }}
    />
  );
}
