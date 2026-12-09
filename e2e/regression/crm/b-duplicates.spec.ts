import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { uniqueName } from '../support/ids';
import type { Tenant } from '../support/tenants';
import { LEADS, PROVISION, apiOf, forms, leadHeader, openLead, openLeadPage, ownTenant, stagePill, userOf } from './_helpers-b';

/**
 * T-CRM-199: the duplicate notice and its link (`[leadId]/page.tsx`, `lead-depth.ts`
 * possibleDuplicates: exact, case-insensitive client name).
 *
 * Runs in this worker's own tenant (`ownTenant`). The three client names carry the
 * test's unique suffix, so only these three can match.
 */

let own: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  own = await ownTenant();
});

test('T-CRM-199 · Duplicate notice and its link', async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const name = uniqueName('Tarangini Biotech Private Limited', testId);
  // a suspected duplicate shares the client's name and differs by phone: the same client on the same phone is a twin, refused (D-12)
  const first = await openLead(sales, testId, 'lead', { clientName: name });
  const second = await openLead(sales, testId, 'qualified', { clientName: name.toUpperCase(), phone: '+91 98450 54321' });
  // not the same name: "Tarangini Biotech", with the same suffix
  await openLead(sales, testId, 'lead', { clientName: uniqueName('Tarangini Biotech', testId) });

  const dup = expectStatus(await sales.get<{ items: Array<{ id: string; clientName: string; stage: string }> }>(`${LEADS}/${first.id}/duplicates`), 200, 'duplicates');
  expect(dup.items).toEqual([{ id: second.id, clientName: name.toUpperCase(), stage: 'qualified' }]);

  const page = await asUser(userOf(own, 'sales'));
  await openLeadPage(page, first.id);
  const notice = page.locator('main .notice.info');
  await expect(notice).toHaveCount(1);
  await expect(notice.locator('strong.t')).toHaveText('1 other lead shares this client name');
  await expect(notice).toContainText('Nothing has been linked or merged — this is a note for a person to look at.');
  const select = forms.merge(page).locator('select[name="secondaryId"]');
  await expect(select.locator('option')).toHaveText(['Choose…', `${name.toUpperCase()} — Qualified`]);
  const link = notice.getByRole('link');
  await expect(link).toHaveText('Qualified');
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/crm/${second.id}$`));
  await expect(leadHeader(page).locator('h1.pt')).toHaveText(name.toUpperCase());
  await expect(stagePill(page)).toHaveText('Qualified');
});
