import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { elementHydrated } from '../support/hydration';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import {
  LEADS,
  PROVISION,
  apiOf,
  forms,
  gotoLead,
  handedOverLead,
  leadExists,
  leadHeader,
  openLead,
  openLeadPage,
  ownTenant,
  stagePill,
  userOf,
} from './_helpers-b';

/**
 * T-CRM-209…211: Delete on the lead page (`crm/forms.tsx` DeleteLeadButton,
 * `crm/actions.ts` deleteLead → `DELETE /leads/:id`).
 *
 * Every test runs in this worker's own tenant (`ownTenant`).
 */

let own: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  own = await ownTenant();
});

function deleteButton(page: Page) {
  return forms.remove(page).getByRole('button', { name: 'Delete' });
}

/**
 * After a click on Delete: wait until `settled()` holds, or until an in-page
 * confirmation (a dialog or alertdialog holding a confirming button) is up, and
 * confirm it. CF-CRM-08 asks for a confirmation without saying whether it is a
 * native `window.confirm` (accepted by the page's `dialog` handler) or one drawn in
 * the page, so the test must neither hang on the one nor miss the other.
 */
async function confirmIfAsked(page: Page, settled: () => Promise<boolean>): Promise<number> {
  const confirm = page.getByRole('dialog').or(page.getByRole('alertdialog')).getByRole('button', { name: /^(delete|remove|confirm|yes)/i });
  await expect.poll(async () => (await settled()) || (await confirm.count()) > 0).toBe(true);
  if ((await confirm.count()) === 0) return 0;
  await confirm.first().click();
  return 1;
}

/** Click Delete and wait for the server action's answer. */
async function clickDelete(page: Page): Promise<void> {
  await elementHydrated(deleteButton(page));
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.startsWith('/crm/'));
  await deleteButton(page).click();
  await answered;
}

test('T-CRM-209 · Delete an open lead: no confirmation, and no redirect', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId);
  const page = await asUser(userOf(own, 'sales'));
  // accept, not dismiss: once CF-CRM-08 brings a confirmation, dismissing it would stop the delete
  let dialogs = 0;
  page.on('dialog', (d) => {
    dialogs += 1;
    void d.accept();
  });
  await openLeadPage(page, lead.id);
  await elementHydrated(deleteButton(page));
  await deleteButton(page).click();
  const inPage = await confirmIfAsked(page, async () => !(await leadExists(lead.id)));
  await expect.poll(async () => leadExists(lead.id)).toBe(false);
  await expectNotThrottled(page);
  await bug('CF-CRM-08', {
    symptom: async () => {
      expect(dialogs + inPage).toBe(0);
      await expect(page).toHaveURL(new RegExp(`/crm/${lead.id}$`));
      // the page re-renders as the record's not-found state (the timeline's and contacts' empty states go with it)
      await expect(page.locator('main .empty .es-h').filter({ hasText: /^This lead could not be found$/ })).toBeVisible();
      await expect(leadHeader(page)).toHaveCount(0);
    },
    fixed: async () => {
      expect(dialogs + inPage).toBe(1);
      await expect(page).toHaveURL(/\/crm$/);
      await expect(page.getByRole('link', { name: lead.clientName, exact: true })).toHaveCount(0);
    },
  });
  // and after a reload
  await page.reload();
  await expect(page.getByRole('link', { name: lead.clientName, exact: true })).toHaveCount(0);
  expect(await leadExists(lead.id)).toBe(false);
});

test('T-CRM-210 · Deleting a handed-over lead fails silently', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const { lead, code } = await handedOverLead(sales, testId);
  const page = await asUser(userOf(own, 'sales'));
  let dialogs = 0;
  page.on('dialog', (d) => {
    dialogs += 1;
    void d.accept();
  });
  await openLeadPage(page, lead.id);
  // the fixed page draws no Delete on a lead that has become a project, so the click below belongs to the symptom alone
  const offered = (await deleteButton(page).count()) > 0;
  await expectNotThrottled(page);
  await bug('CF-CRM-08', {
    symptom: async () => {
      expect(offered).toBe(true);
      await elementHydrated(deleteButton(page));
      const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.startsWith('/crm/'));
      await deleteButton(page).click();
      await confirmIfAsked(page, async () => dialogs > 0);
      await answered;
      // the lead is still there: `lead_handovers` holds it (FK ON DELETE RESTRICT)
      expect(await leadExists(lead.id)).toBe(true);
      await expect(stagePill(page)).toHaveText('Won');
      // the page re-renders unchanged, with no message
      expect(dialogs).toBe(0);
      await expect(page).toHaveURL(new RegExp(`/crm/${lead.id}$`));
      await expect(leadHeader(page).locator('h1.pt')).toHaveText(lead.clientName);
      await expect(page.locator('main [role="alert"]')).toHaveCount(0);
    },
    fixed: async () => {
      // a lead that has become a project is not offered Delete at all, and the server refuses it by name
      expect(offered).toBe(false);
      await expect(stagePill(page)).toHaveText('Won');
      await expect(page.locator('main [role="alert"]')).toHaveCount(0);
      const res = await sales.del<{ code?: string; message?: string }>(`${LEADS}/${lead.id}`);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT', message: `This lead cannot be deleted: it has become a project, ${code}.` });
      expect(await leadExists(lead.id)).toBe(true);
    },
  });
  await page.reload();
  await expect(leadHeader(page).locator('h1.pt')).toHaveText(lead.clientName);
});

test('T-CRM-211 · E4 a zero-role login deletes a lead', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const viaUi = await openLead(sales, testId, 'lead', {}, 'UI');
  const viaApi = await openLead(sales, testId, 'lead', {}, 'API');
  const page = await asUser(userOf(own, 'zero'));
  page.on('dialog', (d) => void d.accept());
  await gotoLead(page, viaUi.id);
  const offered = await deleteButton(page).count();
  if (offered === 1) await clickDelete(page);
  const res = await apiOf(own, 'zero').del(`${LEADS}/${viaApi.id}`);
  await expectNotThrottled(page);
  await bug(['N-01', 'RPT-B-1'], {
    symptom: async () => {
      expect(offered).toBe(1);
      expect(await leadExists(viaUi.id)).toBe(false);
      expect(res.status).toBe(204);
      expect(await leadExists(viaApi.id)).toBe(false);
      // and the page no longer finds it after a reload
      await page.reload();
      await expect(page.locator('main .empty .es-h').filter({ hasText: /^This lead could not be found$/ })).toBeVisible();
    },
    fixed: async () => {
      expect(offered).toBe(0);
      expect(await leadExists(viaUi.id)).toBe(true);
      expect(res.status).toBe(403);
      expect(await leadExists(viaApi.id)).toBe(true);
      // the lead is kept (above, from the database); zero reaches no CRM, so its page is "Not here", as T-CRM-086's
      // fixed branch has it (N-01's rule), not the lead's header
      await gotoLead(page, viaUi.id);
      await expect(page.locator('main [role="alert"] strong.t')).toHaveText('Not here');
      await expect(leadHeader(page)).toHaveCount(0);
    },
  });
});
