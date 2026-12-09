'use client';

import type { ReactNode } from 'react';
import { ActionButton, Field, Form, MoneyField } from '@cog/design-system';
import { createProject, deleteProjectAction } from './actions';

export function NewProjectForm(): ReactNode {
  return (
    <Form action={createProject} submitLabel="Create project" pendingLabel="Creating…">
      <div className="row">
        <Field name="code" label="Code" required hint="Short, unique in this organisation." />
        <Field name="name" label="Project name" required />
        <Field name="clientName" label="Client" required />
      </div>
      <MoneyField
        name="originalValue"
        label="Contract value (optional)"
        hint="What was signed. Never overwritten later — an approved variation adds to it rather than replacing it."
      />
    </Form>
  );
}

export function DeleteProjectButton({ projectId, code }: { projectId: string; code: string }): ReactNode {
  return (
    <ActionButton
      action={deleteProjectAction.bind(null, projectId)}
      label="Delete project"
      pendingLabel="Deleting…"
      className="btn danger sm"
      confirm={{
        title: `Delete project ${code}?`,
        body: 'Only unused projects with no BOQ lines, orders, or bills can be deleted.',
      }}
    />
  );
}
