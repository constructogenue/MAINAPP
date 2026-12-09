import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { uniqueName } from '../support/ids';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { db } from '../support/db';
import type { Tenant } from '../support/tenants';
import {
  ERROR_PAGE,
  LEADS,
  PROVISION,
  activities,
  apiOf,
  contacts,
  field,
  forms,
  leadHeader,
  leadRow,
  okNotice,
  openLead,
  openLeadPage,
  section,
  submitForm,
  tenantOnce,
  userOf,
  type LeadWire,
} from './_helpers-b';

/**
 * T-CRM-200…205: a merge, and what it does to every leads screen of the tenant
 * (CF-CRM-02). One merge breaks the whole tenant, so these run in a tenant of
 * their own ("T=rg-crm-merge-1", provisioned once for this block), in order:
 * T-CRM-200 merges, and 201…205 read the tenant it left.
 */

test.describe.serial('after a merge (own tenant)', () => {
  const mergeTenant = tenantOnce('merge-1', ['admin', 'sales']);
  let own: Tenant;
  let a: LeadWire;
  let b: LeadWire;
  const PHONE = '+91 90040 11223';

  test.beforeAll(async () => {
    test.setTimeout(PROVISION);
    own = await mergeTenant();
  });

  async function salesPage(asUser: (c: string) => Promise<Page>): Promise<Page> {
    return asUser(userOf(own, 'sales'));
  }

  /** The page crashed, as CF-CRM-02 logs it: Next's error page. */
  async function expectCrash(page: Page): Promise<void> {
    await expect(page.getByText(ERROR_PAGE).first()).toBeVisible();
  }

  test('T-CRM-200 · Merge: the page errors on submit, and the write is made', { tag: ['@bug'] }, async ({ asUser, testId }) => {
    const sales = apiOf(own, 'sales');
    // dupPair('Sahakosh Insurance Limited'): the same client name, made unique to this run;
    // the first has no phone, the second has +91 90040 11223 and one contact
    const name = uniqueName('Sahakosh Insurance Limited', testId);
    a = await openLead(sales, testId, 'lead', { clientName: name, phone: '' });
    b = await openLead(sales, testId, 'qualified', { clientName: name, phone: PHONE });
    expectStatus(await sales.post(`${LEADS}/${b.id}/contacts`, { name: 'Harish Venkatesan', designation: 'Head of administration' }), 201, 'contact on B');

    const page = await salesPage(asUser);
    await openLeadPage(page, a.id);
    const merge = forms.merge(page);
    await field(merge, 'secondaryId').selectOption(b.id);
    await submitForm(merge);
    // the last twin merged leaves no select, so the notice is read in the page rather than through the select's form
    const answer = okNotice(page.locator('main')).filter({ hasText: /^Merged\./ });
    await expect(answer.or(page.getByText(ERROR_PAGE)).first()).toBeVisible();
    await expectNotThrottled(page);
    await bug('CF-CRM-02', {
      symptom: async () => {
        await expectCrash(page);
      },
      fixed: async () => {
        await expect(answer).toHaveText('Merged. 1 contact moved across, and these empty fields were filled from it: phone.');
      },
    });
    // the write is made, whichever way the page went
    const rowB = await leadRow(b.id);
    expect(rowB['stage']).toBe('merged');
    expect(rowB['merged_into_id']).toBe(a.id);
    expect(Number(await db.value(`SELECT count(*)::int FROM projects.lead_merges WHERE primary_id = $1 AND secondary_id = $2`, [a.id, b.id]))).toBe(1);
    const moved = (await activities(a.id)).filter((x) => x['kind'] === 'stage_change');
    expect(moved.map((x) => x['summary'])).toEqual([`Merged in ${name}`]);
    expect((await contacts(a.id)).map((c) => c['name'])).toEqual(['Harish Venkatesan']);
    expect(await contacts(b.id)).toEqual([]);
    expect((await leadRow(a.id))['phone']).toBe(PHONE);
  });

  test('T-CRM-201 · After a merge, the Leads list crashes for the whole tenant', { tag: ['@bug'] }, async ({ asUser }) => {
    expect(b, 'T-CRM-200 must run first: it makes the merge').toBeDefined();
    const page = await salesPage(asUser);
    await page.goto('/crm');
    await expect(page.getByRole('table', { name: 'Leads' }).or(page.getByText(ERROR_PAGE)).first()).toBeVisible();
    await expectNotThrottled(page);
    await bug('CF-CRM-02', {
      symptom: async () => {
        await expectCrash(page);
      },
      fixed: async () => {
        // the list renders, and B is either hidden or shown as Merged
        const rowB = page.getByRole('table', { name: 'Leads' }).locator('tbody tr').filter({ has: page.locator(`a[href="/crm/${b.id}"]`) });
        if ((await rowB.count()) === 1) await expect(rowB).toContainText('Merged');
        await expect(page.getByRole('table', { name: 'Leads' }).locator(`a[href="/crm/${a.id}"]`).first()).toBeVisible();
      },
    });
  });

  test('T-CRM-202 · After a merge, the Pipeline board crashes', { tag: ['@bug'] }, async ({ asUser }) => {
    expect(b, 'T-CRM-200 must run first: it makes the merge').toBeDefined();
    const page = await salesPage(asUser);
    await page.goto('/crm/board');
    await expect(page.locator('.kanban').or(page.getByText(ERROR_PAGE)).first()).toBeVisible();
    await expectNotThrottled(page);
    await bug('CF-CRM-02', {
      symptom: async () => {
        await expectCrash(page);
      },
      fixed: async () => {
        await expect(page.locator(`.kanban a.kcard[href="/crm/${a.id}"]`)).toHaveCount(1);
        await expect(page.locator(`.kanban a.kcard[href="/crm/${b.id}"]`)).toHaveCount(0);
      },
    });
  });

  test('T-CRM-203 · After a merge, an unrelated lead\'s page crashes', { tag: ['@bug'] }, async ({ asUser, testId }) => {
    expect(b, 'T-CRM-200 must run first: it makes the merge').toBeDefined();
    const other = await openLead(apiOf(own, 'sales'), testId, 'proposal_shared', { clientName: uniqueName('Kalpavriksha Realty', testId) });
    const page = await salesPage(asUser);
    await page.goto(`/crm/${other.id}`);
    await expect(leadHeader(page).or(page.getByText(ERROR_PAGE)).first()).toBeVisible();
    await expectNotThrottled(page);
    await bug('CF-CRM-02', {
      symptom: async () => {
        await expectCrash(page);
      },
      fixed: async () => {
        await expect(leadHeader(page).locator('h1.pt')).toHaveText(other.clientName);
      },
    });
  });

  test('T-CRM-204 · After a merge, Export fails', { tag: ['@bug'] }, async ({ asUser }) => {
    expect(b, 'T-CRM-200 must run first: it makes the merge').toBeDefined();
    // the export answers to `export_data` (RPT-C-27), which sales does not hold: as the crash is the list's, the
    // administrator is who reaches it
    const page = await asUser(userOf(own, 'admin'));
    const res = await page.request.get('/export/leads');
    const body = await res.text();
    // a spent sign-in bucket answers 401 here, which must not read as "no longer reproduces"
    await expectNotThrottled(page);
    await bug('CF-CRM-02', {
      symptom: async () => {
        expect(res.status()).toBe(500);
        expect(body).toBe('');
      },
      fixed: async () => {
        expect(res.status()).toBe(200);
        expect(res.headers()['content-type']).toBe('text/csv; charset=utf-8');
        expect(body).toContain(a.clientName);
      },
    });
  });

  test('T-CRM-205 · After a merge, the surviving lead shows "Merged in"', { tag: ['@bug'] }, async ({ asUser }) => {
    expect(b, 'T-CRM-200 must run first: it makes the merge').toBeDefined();
    const page = await salesPage(asUser);
    await page.goto(`/crm/${a.id}`);
    await expect(leadHeader(page).or(page.getByText(ERROR_PAGE)).first()).toBeVisible();
    await expectNotThrottled(page);
    await bug('CF-CRM-02', {
      symptom: async () => {
        await expectCrash(page);
      },
      fixed: async () => {
        const merged = section(page, 'Merged in');
        await expect(merged.locator('h2.ct .sub')).toHaveText('1 record');
        const row = merged.locator('table.tbl tbody tr');
        await expect(row).toHaveCount(1);
        await expect(row.locator('td').nth(1)).toHaveText(`${a.clientName} — ${PHONE}`);
        await expect(row.locator('td').nth(2)).toHaveText('1 contact');
      },
    });
  });
});
