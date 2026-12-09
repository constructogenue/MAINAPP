import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { LEADS, PROVISION, activities, apiOf, leadRow, openLead, ownTenant, type LeadWire, expectNoSpentSignIn } from './_helpers-b';

/**
 * T-CRM-134, 135: the lead stage is free-form at the API (report D-23).
 *
 * T-CRM-135's second PATCH is a real move in both branches: back to New when the
 * skip was accepted, on to Qualified when it was refused (a PATCH back to New from
 * New would move nothing). The plan names only "back to New".
 */

let own: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  own = await ownTenant();
});

/** The PATCH body for a lead, every field carried forward. */
function bodyOf(lead: LeadWire, stage: string): Record<string, unknown> {
  return {
    clientName: lead.clientName,
    contactName: lead.contactName,
    phone: lead.phone,
    email: lead.email,
    stage,
    estimatedValue: lead.estimatedValue,
    probabilityPct: lead.probabilityPct,
    projectType: lead.projectType,
    source: lead.source,
    city: lead.city,
    consultant: lead.consultant,
    ...(lead.expectedClose === null ? {} : { expectedClose: lead.expectedClose }),
    expectedVersion: lead.version,
  };
}

test('T-CRM-134 · API: Won is set with no project', { tag: ['@bug'] }, async ({ testId }) => {
  const sales = apiOf(own, 'sales');
  const lead = await openLead(sales, testId, 'lead');
  const res = await sales.patch<LeadWire>(`${LEADS}/${lead.id}`, bodyOf(lead, 'won'));
  const row = await leadRow(lead.id);
  await expectNoSpentSignIn();
  await bug('RPT-D-23', {
    symptom: async () => {
      expect(res.status).toBe(200);
      expect(row['stage']).toBe('won');
      expect(row['converted_project_id']).toBeNull();
    },
    fixed: async () => {
      // Won only through the handover
      expect(res.status).toBe(409);
      expect(row['stage']).toBe('lead');
      expect(row['converted_project_id']).toBeNull();
    },
  });
});

test('T-CRM-135 · API: stages are skipped with no record', { tag: ['@bug'] }, async ({ testId }) => {
  const sales = apiOf(own, 'sales');
  const lead = await openLead(sales, testId, 'lead');
  // straight from New to Negotiating, then a second, real move: back to New when
  // the skip was accepted, on to Qualified (a legal single step) when it was refused
  const first = await sales.patch<LeadWire>(`${LEADS}/${lead.id}`, bodyOf(lead, 'negotiation'));
  const afterFirst = first.status === 200 ? first.body : lead;
  const secondTo = first.status === 200 ? 'lead' : 'qualified';
  const second = await sales.patch<LeadWire>(`${LEADS}/${lead.id}`, bodyOf(afterFirst, secondTo));
  const moves = (await activities(lead.id)).filter((a) => a['kind'] === 'stage_change');
  const after = await leadRow(lead.id);
  await expectNoSpentSignIn();
  // RPT-D-23: the stage is free-form, so the skip is accepted
  await bug('RPT-D-23', {
    symptom: async () => {
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(after['stage']).toBe('lead');
    },
    fixed: async () => {
      // the machine's rule is Won only through the handover (T-CRM-134). A skip forward is a move a salesperson makes, a
      // lead met already negotiating, and the form offers it (T-CRM-101, T-CRM-102 save New to Proposal sent and to
      // Negotiating): so the plan's "refuses or records each move" is met by recording it, and CF-CRM-05 below counts it
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(after['stage']).toBe('lead');
    },
  });
  // CF-CRM-05: an accepted move leaves no record
  await bug('CF-CRM-05', {
    symptom: async () => {
      expect(moves).toEqual([]);
    },
    fixed: async () => {
      // every accepted move is recorded, a refused one is not
      const accepted = [first, second].filter((r) => r.status === 200).length;
      expect(moves).toHaveLength(accepted);
    },
  });
});
