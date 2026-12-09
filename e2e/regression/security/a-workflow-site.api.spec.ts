import { runRow, test } from './_helpers-a';
import './_rows-a-workflow-site';

/** The tests of the rows in `_rows-a-workflow-site.ts` (plan 70, section (a)): the bodies live there so the route audit (T-SEC-134) can run them too. */

test('T-SEC-056 · POST /workflow/tasks: procurement creates a task; zero-role is refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-056', sec));

test('T-SEC-057 · PATCH /workflow/tasks/:taskId: procurement edits a task; zero-role is refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-057', sec));

test('T-SEC-058 · DELETE /workflow/tasks/:taskId: procurement deletes a task; zero-role is refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-058', sec));

test('T-SEC-059 · POST /workflow/documents/uploads: the accountant starts an upload; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-059', sec));

test('T-SEC-060 · POST /workflow/documents: the accountant registers an uploaded object; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-060', sec));

test('T-SEC-061 · DELETE /workflow/documents/:documentId: the doc-deleter role deletes a document; zero-role, admin and director are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-061', sec));

test('T-SEC-062 · PUT /workflow/chains/:entityType: the administrator configures a chain; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-062', sec));

test('T-SEC-063 · POST /siteops/daily-reports: the project manager files a daily report; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-063', sec));

test('T-SEC-064 · POST /siteops/imprest: procurement requests imprest; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-064', sec));

test('T-SEC-065 · POST /siteops/imprest/:imprestId/sanction: the site_imprest stage role (finance) sanctions what site requested; zero-role and the requester are refused; never above the request', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-065', sec));

test('T-SEC-066 · POST /siteops/imprest/:imprestId/reconcile: procurement reconciles a sanctioned imprest; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-066', sec));

test('T-SEC-067 · POST /siteops/measurements: procurement records a measurement; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-067', sec));

test('T-SEC-068 · POST /siteops/recces: procurement records a recce; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-068', sec));

test('T-SEC-069 · POST /siteops/issues: the project manager raises a site issue; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-069', sec));

test('T-SEC-070 · POST /siteops/issues/:issueId/resolve: the project manager resolves a site issue; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-070', sec));
