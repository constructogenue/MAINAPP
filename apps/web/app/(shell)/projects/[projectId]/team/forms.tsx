'use client';

import { ActionButton, Field, Form, Picker } from '@cog/design-system';
import type { ReactNode } from 'react';
import { addMember, removeMember } from './actions';

/** Who can be added: staff not on the team. Only drawn for who holds `manage_users`; the server holds that too (`team.ts`). */
export function AddMemberForm({
  projectId,
  people,
}: {
  projectId: string;
  people: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}): ReactNode {
  return (
    <Form action={addMember.bind(null, projectId)} submitLabel="Add a member" pendingLabel="Adding…">
      <div className="row">
        <Picker name="principalId" label="Who" options={people} required />
        <Field name="designation" label="On this project (optional)" hint="A job title, not a permission." />
      </div>
    </Form>
  );
}

export function RemoveMemberButton({ projectId, principalId, who }: { projectId: string; principalId: string; who: string }): ReactNode {
  return (
    <ActionButton
      action={removeMember.bind(null, projectId, principalId)}
      label="Remove"
      pendingLabel="Removing…"
      confirm={{ title: `Take ${who} off this project?`, body: 'They stop seeing what only its team sees.' }}
    />
  );
}
