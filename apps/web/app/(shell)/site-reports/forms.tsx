'use client';

import type { ReactNode } from 'react';
import { Choice, Field, Form, Notes } from '@cog/design-system';
import { createDailyReport, raiseSiteIssue } from './actions';
import { ManpowerRows } from './manpower-rows';

/** The project the address named (`?projectId=`), when it is one of the options. */
const chosen = (projects: ReadonlyArray<readonly [string, string]>, projectId: string | undefined): { defaultValue?: string } =>
  projectId !== undefined && projects.some(([id]) => id === projectId) ? { defaultValue: projectId } : {};

/**
 * Raise an issue from the firm's Site reports page, where the project is chosen (CF-RG-18). The same action as the
 * project's own Site page: it checks the project is this tenant's and stamps who and the day.
 */
export function NewSiteIssueForm({ projects, defaultProjectId }: { projects: ReadonlyArray<readonly [string, string]>; defaultProjectId?: string | undefined }): ReactNode {
  return (
    <Form action={raiseSiteIssue} submitLabel="Raise issue" pendingLabel="Raising…" idScope="raise-issue">
      <div className="row">
        <Choice name="projectId" label="Project" required options={projects} {...chosen(projects, defaultProjectId)} />
        <Field name="title" label="What is wrong" required />
        <Choice
          name="severity"
          label="Severity"
          defaultValue="minor"
          options={[
            ['minor', 'Minor'],
            ['major', 'Major'],
            ['blocking', 'Stops work'],
          ]}
        />
      </div>
    </Form>
  );
}

export function NewDailyReportForm({
  projects,
  defaultProjectId,
}: {
  projects: ReadonlyArray<readonly [string, string]>;
  defaultProjectId?: string | undefined;
}): ReactNode {
  return (
    <Form action={createDailyReport} submitLabel="Record report" pendingLabel="Recording…">
      <div className="row">
        <Choice name="projectId" label="Project" required options={projects} {...chosen(projects, defaultProjectId)} />
        <Field name="reportDate" label="Date" type="date" required />
      </div>

      <ManpowerRows />

      <Notes name="notes" label="Notes" rows={2} />
    </Form>
  );
}
