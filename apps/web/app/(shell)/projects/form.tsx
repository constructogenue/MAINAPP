'use client';

import { useId, useState, type ReactNode } from 'react';
import { formatRupeesOrEmpty } from '@cog/money';
import { ActionButton, Drawer, Field, Form, MoneyField } from '@cog/design-system';
import { createProject, deleteProjectAction, updateProjectAction } from './actions';

export function NewProjectForm({ clientNames = [] }: { clientNames?: readonly string[] }): ReactNode {
  const selectId = useId();
  const [custom, setCustom] = useState(clientNames.length === 0);
  const [selected, setSelected] = useState('');

  return (
    <Form action={createProject} submitLabel="Create project" pendingLabel="Creating…">
      <div className="row">
        <Field name="code" label="Code" placeholder="Auto-generated if blank" hint="Leave blank to auto-number from Settings." />
        <Field name="name" label="Project name" required />
        {custom ? (
          <div className="field">
            <Field name="clientName" label="Client" required />
            {clientNames.length > 0 ? (
              <button type="button" className="btn sm u-mt-2" onClick={() => setCustom(false)}>
                Pick existing client
              </button>
            ) : null}
          </div>
        ) : (
          <div className="field">
            <label htmlFor={selectId}>Client</label>
            <input type="hidden" name="clientName" value={selected} />
            <select
              id={selectId}
              required
              value={selected}
              onChange={(e) => {
                if (e.target.value === '__new__') {
                  setSelected('');
                  setCustom(true);
                } else {
                  setSelected(e.target.value);
                }
              }}
            >
              <option value="">Select an existing client…</option>
              {clientNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
              <option value="__new__">+ Enter new client name…</option>
            </select>
          </div>
        )}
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

export function EditProjectDrawer({
  project,
  clientNames = [],
}: {
  project: {
    readonly id: string;
    readonly code: string;
    readonly name: string;
    readonly clientName: string;
    readonly originalValue: string | null;
  };
  clientNames?: readonly string[];
}): ReactNode {
  const [open, setOpen] = useState(false);
  const selectId = useId();
  const inList = clientNames.includes(project.clientName);
  const [custom, setCustom] = useState(clientNames.length === 0 || !inList);
  const [selected, setSelected] = useState(inList ? project.clientName : '');

  return (
    <>
      <button type="button" className="btn sm" onClick={() => setOpen(true)}>
        Edit project
      </button>
      <Drawer title={`Edit ${project.code}`} open={open} onClose={() => setOpen(false)}>
        <Form
          action={updateProjectAction.bind(null, project.id)}
          submitLabel="Save details"
          pendingLabel="Saving…"
        >
          <div className="row">
            <Field name="code" label="Code" required defaultValue={project.code} />
            <Field name="name" label="Project name" required defaultValue={project.name} />
          </div>
          {custom ? (
            <div className="field">
              <Field name="clientName" label="Client" required defaultValue={project.clientName} />
              {clientNames.length > 0 ? (
                <button type="button" className="btn sm u-mt-2" onClick={() => setCustom(false)}>
                  Pick existing client
                </button>
              ) : null}
            </div>
          ) : (
            <div className="field">
              <label htmlFor={selectId}>Client</label>
              <input type="hidden" name="clientName" value={selected} />
              <select
                id={selectId}
                required
                value={selected}
                onChange={(e) => {
                  if (e.target.value === '__new__') {
                    setSelected('');
                    setCustom(true);
                  } else {
                    setSelected(e.target.value);
                  }
                }}
              >
                <option value="">Select an existing client…</option>
                {clientNames.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
                <option value="__new__">+ Enter new client name…</option>
              </select>
            </div>
          )}
          <MoneyField
            name="originalValue"
            label="Contract value (optional)"
            defaultValue={formatRupeesOrEmpty(project.originalValue)}
          />
        </Form>
      </Drawer>
    </>
  );
}
