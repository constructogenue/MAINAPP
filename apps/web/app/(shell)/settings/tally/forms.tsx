'use client';

import type { ReactNode } from 'react';
import { ActionButton, Field, Form } from '@cog/design-system';
import { issueConnectorKey, revokeConnectorKey } from './actions';

/** Issue a key: a label to know it by, and the key itself in the answer, once (RPT-A-3). */
export function IssueConnectorKeyForm(): ReactNode {
  return (
    <Form action={issueConnectorKey} submitLabel="Issue a key" pendingLabel="Issuing…">
      <Field name="label" label="Label" hint="Which machine runs the connector, so the key can be told apart later." />
    </Form>
  );
}

/** Revoke one key, after saying what that does. */
export function RevokeConnectorKeyButton({ keyId, prefix }: { keyId: string; prefix: string }): ReactNode {
  return (
    <ActionButton
      action={revokeConnectorKey.bind(null, keyId)}
      label="Revoke"
      pendingLabel="Revoking…"
      className="btn danger sm"
      confirm={{ title: `Revoke key ${prefix}?`, body: 'The connector holding it is refused from its next call, and the key cannot be used again.' }}
    />
  );
}
