'use client';

import type { ReactNode } from 'react';
import { ActionButton, Choice, Field, Form, Notes } from '@cog/design-system';
import { createDailyReport, fileDailyReport, raiseSiteIssue, resolveSiteIssue } from '../../../site-reports/actions';
import { ManpowerRows } from '../../../site-reports/manpower-rows';

/** Raise an issue on this project. The server stamps who and the day. */
export function RaiseSiteIssueForm({ projectId }: { projectId: string }): ReactNode {
  return (
    <Form action={raiseSiteIssue} submitLabel="Raise issue" pendingLabel="Raising…">
      <input type="hidden" name="projectId" value={projectId} />
      <div className="row">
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

/** File one day's report (CF-PO-18): a draft is not a day reported until it is filed. */
export function FileReportButton({ reportId }: { reportId: string }): ReactNode {
  return <ActionButton action={fileDailyReport.bind(null, reportId)} label="File this report" pendingLabel="Filing…" className="btn sm" />;
}

/** Resolve one open issue, with a line on what fixed it. */
export function ResolveSiteIssueForm({ issueId }: { issueId: string }): ReactNode {
  return (
    <Form idScope={`issue-${issueId}`} action={resolveSiteIssue.bind(null, issueId)} submitLabel="Resolve" pendingLabel="Resolving…">
      <Field name="resolution" label="What fixed it" />
    </Form>
  );
}

/**
 * The daily-report form, fixed to this project.
 *
 * Same action as the tenant-wide form on `/site-reports`
 * (`createDailyReport` takes its project from the submitted field, not from
 * an argument bound at import time) — this one just replaces the project
 * `Choice` with a hidden input, since the project is already the page.
 */
export function NewProjectDailyReportForm({ projectId }: { projectId: string }): ReactNode {
  return (
    <Form action={createDailyReport} submitLabel="Record report" pendingLabel="Recording…">
      <input type="hidden" name="projectId" value={projectId} />
      <div className="row">
        <Field name="reportDate" label="Date" type="date" required />
      </div>

      <ManpowerRows />

      <Notes name="notes" label="Notes" rows={2} />
    </Form>
  );
}
