'use client';

import type { ReactNode } from 'react';
import { Field, Form, Notes } from '@cog/design-system';
import { submitVendorOnboarding } from './actions';

export function VendorOnboardingForm({ token }: { token: string }): ReactNode {
  return (
    <Form
      action={submitVendorOnboarding.bind(null, token)}
      submitLabel="Complete registration"
      pendingLabel="Submitting…"
    >
      <div className="row">
        <Field name="name" label="Legal name" required hint="As registered for GST and purchase orders." />
        <Field name="code" label="Short vendor code" required placeholder="e.g. VEN-ACME" />
      </div>
      <div className="row">
        <Field name="gstin" label="GSTIN" placeholder="15-character GSTIN" />
        <Field name="pan" label="PAN" placeholder="10-character PAN" />
      </div>
      <div className="row">
        <Field name="email" label="Email" type="email" required />
        <Field name="phone" label="Phone" required />
      </div>
      <Notes name="address" label="Registered address" rows={2} />
    </Form>
  );
}
