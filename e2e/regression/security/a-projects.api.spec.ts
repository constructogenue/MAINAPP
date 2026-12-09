import { runRow, test } from './_helpers-a';
import './_rows-a-projects';

/** The tests of the rows in `_rows-a-projects.ts` (plan 70, section (a)): the bodies live there so the route audit (T-SEC-134) can run them too. */

test('T-SEC-030 · POST /projects: the project manager creates a project; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-030', sec));

test('T-SEC-031 · POST /projects/leads: procurement creates a lead; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-031', sec));

test('T-SEC-032 · PATCH /projects/leads/:leadId: procurement edits a lead; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-032', sec));

test('T-SEC-033 · POST /projects/leads/:leadId/convert: procurement converts a lead to a project; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-033', sec));

test('T-SEC-034 · POST /projects/leads/:leadId/merge: procurement merges a duplicate lead; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-034', sec));

test('T-SEC-035 · POST /projects/leads/:leadId/handover: procurement hands an open lead over; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-035', sec));

test('T-SEC-036 · DELETE /projects/leads/:leadId: procurement deletes a lead; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-036', sec));

test('T-SEC-037 · POST /projects/leads/:leadId/contacts: procurement adds a contact; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-037', sec));

test('T-SEC-038 · DELETE /projects/leads/:leadId/contacts/:contactId: procurement removes a contact; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-038', sec));

test('T-SEC-039 · POST /projects/leads/:leadId/activities: procurement logs an activity; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-039', sec));

test('T-SEC-040 · POST /projects/leads/:leadId/lost: procurement marks a lead lost; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-040', sec));

test('T-SEC-041 · POST /projects/:projectId/state: the project manager moves a project; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-041', sec));

test('T-SEC-042 · POST /projects/:projectId/boq: procurement adds BOQ lines; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-042', sec));

test('T-SEC-043 · PATCH /projects/:projectId/boq/:itemId: procurement edits a BOQ line; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-043', sec));

test('T-SEC-044 · DELETE /projects/:projectId/boq/:itemId: procurement deletes a BOQ line; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-044', sec));

test('T-SEC-045 · POST /projects/:projectId/change-orders: procurement raises a change order; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-045', sec));

test('T-SEC-046 · POST /projects/:projectId/change-orders/:changeOrderId/submit: procurement submits a draft change order; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-046', sec));

test('T-SEC-047 · POST /projects/:projectId/change-orders/:changeOrderId/decide: no staff role may sign for the client; admin, manager and zero-role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-047', sec));

test('T-SEC-048 · POST /projects/:projectId/drawings: procurement issues a drawing; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-048', sec));

test('T-SEC-049 · POST /projects/:projectId/drawings/:drawingId/withdraw: procurement withdraws a drawing; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-049', sec));

test('T-SEC-050 · POST /projects/estimation/items: procurement adds an estimation item; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-050', sec));

test('T-SEC-051 · DELETE /projects/estimation/items/:itemId: procurement deletes an estimation item; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-051', sec));

test('T-SEC-052 · POST /projects/:projectId/takeoff: procurement opens a take-off sheet; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-052', sec));

test('T-SEC-053 · PUT /projects/:projectId/takeoff/:sheetId/items: procurement saves take-off items; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-053', sec));

test('T-SEC-054 · POST /projects/:projectId/team: the administrator adds a team member; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-054', sec));

test('T-SEC-055 · DELETE /projects/:projectId/team/:principalId: the administrator removes a team member; zero-role and sales are refused', async ({ sec }) => runRow('T-SEC-055', sec));
