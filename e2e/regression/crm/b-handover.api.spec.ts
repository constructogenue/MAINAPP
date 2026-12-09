import { test, expect } from '../support/fixtures';
import { uniqueCode } from '../support/ids';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { LEADS, PROVISION, apiOf, leadRow, openLead, ownTenant, projectCount, projectsCoded, wonLead, expectNoSpentSignIn } from './_helpers-b';

/**
 * T-CRM-180, 194: the handover route (`POST /leads/:id/handover`, `lead-handover.ts`).
 *
 * Both tests run in this worker's own tenant (`ownTenant`); a worker runs one test
 * at a time, so the tenant's project count is stable inside a test.
 *
 * Plan deviation: project codes are unique per run (`uniqueCode`), because the
 * database is reused across runs.
 */

let own: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  own = await ownTenant();
});

test('T-CRM-180 · API: an LOI date without an LOI is refused', async ({ testId }) => {
  const sales = apiOf(own, 'sales');
  const lead = await openLead(sales, testId, 'negotiation');
  const before = await leadRow(lead.id);
  const projectsBefore = await projectCount(own);
  const code = uniqueCode('HO', testId, 32);
  const res = await sales.post<{ code: string; message: string }>(`${LEADS}/${lead.id}/handover`, {
    code,
    name: lead.clientName,
    scopeConfirmed: true,
    commercialsConfirmed: true,
    loiReceived: false,
    loiDate: '2026-09-25',
    expectedVersion: lead.version,
  });
  // `HandoverRefused` → VALIDATION_FAILED, 400 (`routes.ts` onError; contracts errors.ts:122)
  expect(res.status).toBe(400);
  expect(res.body.code).toBe('VALIDATION_FAILED');
  expect(res.body.message).toBe('There is a date for a letter of intent that is marked as not received.');
  expect(await projectCount(own)).toBe(projectsBefore);
  expect(await projectsCoded(own, code)).toEqual([]);
  expect(await leadRow(lead.id)).toEqual(before);
});

test('T-CRM-194 · API: a refused handover (4xx) commits its partial write', { tag: ['@bug'] }, async ({ testId }) => {
  const sales = apiOf(own, 'sales');
  const lead = await wonLead(sales, testId);
  const code = uniqueCode('API-ORPH', testId, 32);
  const res = await sales.post<{ code: string; message: string }>(`${LEADS}/${lead.id}/handover`, {
    code,
    name: lead.clientName,
    scopeConfirmed: true,
    commercialsConfirmed: true,
    loiReceived: false,
    expectedVersion: lead.version,
  });
  expect(res.status).toBe(409);
  expect(res.body.message).toBe('a lead at stage won cannot be converted');
  const orphans = await projectsCoded(own, code);
  await expectNoSpentSignIn();
  await bug(['RPT-D-2', 'CF-CRM-03'], {
    symptom: async () => {
      expect(orphans).toHaveLength(1);
    },
    fixed: async () => {
      expect(orphans).toEqual([]);
    },
  });
  expect((await leadRow(lead.id))['converted_project_id']).toBeNull();
});
