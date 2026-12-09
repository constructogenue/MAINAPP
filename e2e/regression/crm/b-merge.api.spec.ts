import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { uniqueName } from '../support/ids';
import { bug } from '../support/known-bugs';
import { freshTenant } from '../support/tenants';
import { LEADS, contacts, handedOverLead, leadRow, openLead, userOf, expectNoSpentSignIn } from './_helpers-b';

/**
 * T-CRM-206…208: `POST /leads/:id/merge` (`lead-merge.ts` mergeLeads). A merge
 * breaks every leads screen of its tenant (CF-CRM-02), so each test has a tenant
 * of its own, as the plan says ("T=rg-crm-merge-2/3/4").
 */

async function mergeCount(primaryId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.lead_merges WHERE primary_id = $1`, [primaryId]));
}

test('T-CRM-206 · API: the merge response reports what moved', async ({ testId }, testInfo) => {
  const own = await freshTenant(testInfo, ['admin', 'sales']);
  const sales = api(userOf(own, 'sales'));
  // dupPair: the second has city Pune and a contact; the first has no city
  const name = uniqueName('Sahakosh Insurance Limited', testId);
  const a = await openLead(sales, testId, 'lead', { clientName: name, city: '' });
  const b = await openLead(sales, testId, 'qualified', { clientName: name, city: 'Pune', phone: '+91 98450 54321' });
  expectStatus(await sales.post(`${LEADS}/${b.id}/contacts`, { name: 'Harish Venkatesan', designation: 'Head of administration' }), 201, 'contact on B');
  const res = await sales.post<{ mergeId: string; repointed: number; filled: string[] }>(`${LEADS}/${a.id}/merge`, { secondaryId: b.id });
  expect(res.status).toBe(200);
  expect(res.body.repointed).toBe(1);
  expect(res.body.filled).toEqual(['city']);
  expect(res.body.mergeId).toMatch(/^[0-9a-f-]{36}$/);
  expect((await leadRow(a.id))['city']).toBe('Pune');
  const rowB = await leadRow(b.id);
  expect(rowB['stage']).toBe('merged');
  expect(rowB['merged_into_id']).toBe(a.id);
  expect((await contacts(a.id)).map((c) => c['name'])).toEqual(['Harish Venkatesan']);
});

test('T-CRM-207 · API: merge refusals', async ({ testId }, testInfo) => {
  const own = await freshTenant(testInfo, ['admin', 'sales']);
  const sales = api(userOf(own, 'sales'));
  const { lead: a } = await handedOverLead(sales, testId, 'A');
  const { lead: b } = await handedOverLead(sales, testId, 'B');
  const c = await openLead(sales, testId, 'lead', {}, 'C');
  const beforeA = await leadRow(a.id);
  const beforeB = await leadRow(b.id);

  // 1. A into itself
  const self = await sales.post<{ code: string; message: string }>(`${LEADS}/${a.id}/merge`, { secondaryId: a.id });
  expect(self.status).toBe(400);
  expect(self.body.code).toBe('VALIDATION_FAILED');
  expect(self.body.message).toBe('An opportunity cannot be merged into itself.');
  // 2. the two handed-over leads
  const both = await sales.post<{ code: string; message: string }>(`${LEADS}/${a.id}/merge`, { secondaryId: b.id });
  expect(both.status).toBe(400);
  expect(both.body.message).toBe('Both opportunities have already become projects. Merging them would say two live projects are one job.');
  expect(await leadRow(a.id)).toEqual(beforeA);
  expect(await leadRow(b.id)).toEqual(beforeB);
  expect(await mergeCount(a.id)).toBe(0);
  // 3. C into A, then C again
  expectStatus(await sales.post(`${LEADS}/${a.id}/merge`, { secondaryId: c.id }), 200, 'merge C into A');
  const afterFirst = { a: await leadRow(a.id), c: await leadRow(c.id) };
  expect(afterFirst.c['stage']).toBe('merged');
  const again = await sales.post<{ code: string; message: string }>(`${LEADS}/${a.id}/merge`, { secondaryId: c.id });
  expect(again.status).toBe(400);
  expect(again.body.message).toBe('That opportunity has already been merged away.');
  expect(await leadRow(a.id)).toEqual(afterFirst.a);
  expect(await leadRow(c.id)).toEqual(afterFirst.c);
  expect(await leadRow(b.id)).toEqual(beforeB);
  expect(await mergeCount(a.id)).toBe(1);
});

test('T-CRM-208 · E4 a zero-role login merges leads', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const own = await freshTenant(testInfo, ['admin', 'sales', 'zero']);
  const sales = api(userOf(own, 'sales'));
  const name = uniqueName('Sahakosh Insurance Limited', testId);
  const a = await openLead(sales, testId, 'lead', { clientName: name });
  const b = await openLead(sales, testId, 'qualified', { clientName: name, phone: '+91 98450 54321' });
  const beforeB = await leadRow(b.id);
  const res = await api(userOf(own, 'zero')).post(`${LEADS}/${a.id}/merge`, { secondaryId: b.id });
  await expectNoSpentSignIn();
  await bug(['N-01', 'RPT-B-1'], {
    symptom: async () => {
      expect(res.status).toBe(200);
      expect((await leadRow(b.id))['stage']).toBe('merged');
    },
    fixed: async () => {
      expect(res.status).toBe(403);
      expect(await leadRow(b.id)).toEqual(beforeB);
    },
  });
});
