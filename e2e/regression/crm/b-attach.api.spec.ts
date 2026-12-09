import { test, expect } from '../support/fixtures';
import type { Tenant } from '../support/tenants';
import { LEADS, PROVISION, apiOf, leadRow, makeProject, openLead, ownTenant, serverTodayIST, type LeadWire } from './_helpers-b';

/**
 * T-CRM-198: `POST /leads/:id/convert` on an open lead (`leads.ts` convertLead).
 *
 * Runs in this worker's own tenant (`ownTenant`).
 */

let own: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  own = await ownTenant();
});

test('T-CRM-198 · API: converting an open lead attaches it and marks it Won', async ({ testId }) => {
  const sales = apiOf(own, 'sales');
  const lead = await openLead(sales, testId, 'negotiation');
  expect(lead.version).toBe(1);
  const project = await makeProject(apiOf(own, 'admin'), testId, 'KRA');
  const res = await sales.post<LeadWire>(`${LEADS}/${lead.id}/convert`, { projectId: project.id, expectedVersion: 1 });
  expect(res.status).toBe(200);
  expect(res.body.stage).toBe('won');
  expect(res.body.convertedProjectId).toBe(project.id);
  const row = await leadRow(lead.id);
  expect(row['stage']).toBe('won');
  expect(row['converted_project_id']).toBe(project.id);
  expect(row['closed_on']).toBe(await serverTodayIST());
  expect(row['version']).toBe(2);
});
