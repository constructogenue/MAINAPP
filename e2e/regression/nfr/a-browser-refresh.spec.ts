import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { RUN } from '../support/env';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import { isoDate } from '../support/ids';
import { expectNotThrottled } from '../support/throttle';
import { field, forms, leadRow, openLead, openLeadPage } from '../crm/_helpers-b';
import { LA_TYPED, addForm, addSection, boqPath, fillLine, lineCount, success } from '../boq/_helpers';
import { payViaUi, paymentsOfOrder, raiseViaUi, RS } from '../money/_helpers';
import {
  asApi,
  billFormReady,
  billsOfOrder,
  PROVISION,
  fillBill,
  leadTenant,
  open,
  openPortal,
  userOf,
  vendorSide,
  watchNavigation,
  worldOf,
  billOf,
} from './_helpers-a';
import { makeProject } from '../orders/_helpers';

/**
 * T-NFR-047 to -054: a refresh, and the Back button, after a write. A reload is a GET and Back restores an earlier page,
 * so neither may send a POST, raise a "confirm form resubmission" prompt, or write a second row. Each test writes once,
 * runs the navigation while counting the POSTs and dialogs, and reads the rows back.
 *
 * Plan deviation (T-NFR-053): the plan says Back after adding a BOQ line "shows an empty form". The add form is drawn only at
 * `?new=1`, so Back from it lands on the BOQ without a form. The empty form is what Forward shows: the same address,
 * loaded afresh, with nothing typed in it. The row asserts both.
 */

async function saveLead(page: Page, notes: string): Promise<void> {
  const form = forms.edit(page);
  await field(form, 'notes').fill(notes);
  await form.getByRole('button', { name: 'Save lead' }).click();
  await expect(form.locator('.notice[role="note"]')).toHaveText('Saved.');
}

// the hook may provision a tenant, which waits out the platform's ten a minute (`PROVISION`: the worst case, plus the invites)
test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await leadTenant();
});

test('T-NFR-047 · Refresh after "Save lead" does not resubmit', async ({ asUser, testId }) => {
  const tenant = await leadTenant();
  const lead = await openLead(asApi(userOf(tenant, 'admin')), testId, 'lead');
  const page = await asUser(userOf(tenant, 'admin'));
  await openLeadPage(page, lead.id);
  await saveLead(page, 'Site visit booked for Saturday');
  expect(await leadRow(lead.id)).toMatchObject({ notes: 'Site visit booked for Saturday', version: 2 });
  const seen = await watchNavigation(page, () => page.reload());
  expect(seen).toEqual({ posts: [], dialogs: [] });
  await formHydrated(field(forms.edit(page), 'clientName'));
  await expect(field(forms.edit(page), 'notes')).toHaveValue('Site visit booked for Saturday');
  expect(await leadRow(lead.id)).toMatchObject({ notes: 'Site visit booked for Saturday', version: 2 });
  await expectNotThrottled(page);
});

test('T-NFR-052 · Back after "Save lead" leaves the lead saved once', async ({ asUser, testId }) => {
  const tenant = await leadTenant();
  const lead = await openLead(asApi(userOf(tenant, 'admin')), testId, 'lead');
  const page = await asUser(userOf(tenant, 'admin'));
  // the way a person gets there: the list, then the lead
  await open(page, `/crm?q=${encodeURIComponent(`${testId} · ${RUN}`)}`);
  await page.locator(`a[href="/crm/${lead.id}"]`).first().click();
  await expect(page).toHaveURL(new RegExp(`/crm/${lead.id}$`));
  await formHydrated(field(forms.edit(page), 'clientName'));
  await saveLead(page, 'Asked for a revised 4th floor layout');
  const seen = await watchNavigation(page, () => page.goBack());
  expect(seen).toEqual({ posts: [], dialogs: [] });
  // the previous page, the list, and not a lead form submitted again
  await expect(page).toHaveURL(/\/crm\?q=/);
  await expect(page.locator(`a[href="/crm/${lead.id}"]`).first()).toBeVisible();
  expect(await leadRow(lead.id)).toMatchObject({ notes: 'Asked for a revised 4th floor layout', version: 2 });
  await expectNotThrottled(page);
});

test('T-NFR-048 · Refresh after adding a BOQ line does not add another', async ({ as, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, `${boqPath(p.id)}?new=1`);
  const form = addForm(page);
  await formHydrated(form.getByRole('button', { name: 'Add line' }));
  await fillLine(form, LA_TYPED);
  await form.getByRole('button', { name: 'Add line' }).click();
  await expect(success(form)).toHaveText('Line 1 added.');
  expect(await lineCount(p.id)).toBe(1);
  const seen = await watchNavigation(page, () => page.reload());
  expect(seen).toEqual({ posts: [], dialogs: [] });
  expect(await lineCount(p.id)).toBe(1);
  await expect(page.getByRole('table', { name: 'BOQ lines' }).locator('tbody tr.row-link')).toHaveCount(1);
  await expectNotThrottled(page);
});

test('T-NFR-053 · Back after adding a BOQ line shows an empty form, no double add', async ({ as, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, boqPath(p.id));
  await expect(addSection(page)).toHaveCount(0);
  await page.goto(`${boqPath(p.id)}?new=1#add-line`);
  const form = addForm(page);
  await formHydrated(form.getByRole('button', { name: 'Add line' }));
  await fillLine(form, LA_TYPED);
  await form.getByRole('button', { name: 'Add line' }).click();
  await expect(success(form)).toHaveText('Line 1 added.');
  expect(await lineCount(p.id)).toBe(1);
  const back = await watchNavigation(page, () => page.goBack());
  expect(back).toEqual({ posts: [], dialogs: [] });
  await expect(page).toHaveURL(new RegExp(`${boqPath(p.id)}$`));
  const forward = await watchNavigation(page, () => page.goForward());
  expect(forward).toEqual({ posts: [], dialogs: [] });
  await expect(page).toHaveURL(new RegExp(`${boqPath(p.id)}\\?new=1#add-line$`));
  await formHydrated(addForm(page).getByRole('button', { name: 'Add line' }));
  for (const name of ['section', 'description', 'rate', 'costRate']) {
    await expect(page.locator(`#add-line form [name="${name}"]`), `the ${name} field holds nothing typed`).toHaveValue('');
  }
  expect(await lineCount(p.id)).toBe(1);
  await expectNotThrottled(page);
});

test('T-NFR-049 · Refresh after "Pay this bill" does not pay twice', async ({ as, tenant, testId }) => {
  const w = await worldOf(tenant);
  const bill = await billOf(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const page = await as('director');
  const voucherId = await payViaUi(page, bill, isoDate(-3));
  expect((await paymentsOfOrder(w, bill.orderId)).map((r) => r.id)).toEqual([voucherId]);
  const seen = await watchNavigation(page, () => page.reload());
  expect(seen).toEqual({ posts: [], dialogs: [] });
  await expect(page).toHaveURL(new RegExp(`[?&]payment=${voucherId}$`));
  await expect(page.locator('main aside.pane')).toBeVisible();
  expect((await paymentsOfOrder(w, bill.orderId)).map((r) => r.id)).toEqual([voucherId]);
  await expectNotThrottled(page);
});

test('T-NFR-054 · Back after paying a bill offers no second payment', async ({ as, tenant, testId }) => {
  const w = await worldOf(tenant);
  const bill = await billOf(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const page = await as('director');
  const voucherId = await payViaUi(page, bill, isoDate(-3));
  const seen = await watchNavigation(page, () => page.goBack());
  expect(seen).toEqual({ posts: [], dialogs: [] });
  await expect(page).toHaveURL(new RegExp(`[?&]bill=${bill.id}`));
  // the page Back shows offers no way to pay the bill again, and names the bill; a reload draws the bill as paid
  const payments = await paymentsOfOrder(w, bill.orderId);
  expect(payments.map((r) => r.id)).toEqual([voucherId]);
  const pane = page.locator('main aside.pane');
  await expect(pane).toContainText(bill.billNumber);
  await expect(pane.getByRole('button', { name: 'Pay this bill', exact: true })).toHaveCount(0);
  await page.reload();
  await expect(pane.locator('h2.pane-t')).toHaveText(`${bill.billNumber}Paid ${isoDate(-3)}`);
  await expect(pane.getByRole('button', { name: 'Pay this bill', exact: true })).toHaveCount(0);
  expect((await paymentsOfOrder(w, bill.orderId)).map((r) => r.id)).toEqual([voucherId]);
  await expectNotThrottled(page);
});

test('T-NFR-050 · Refresh after raising a tax invoice does not raise another', async ({ as, tenant, testId }) => {
  const w = await worldOf(tenant);
  const description = `Refresh ${testId} ${RUN}`;
  const page = await as('director');
  const id = await raiseViaUi(page, w, { project: `${w.project.code} — ${w.project.clientName}`, description });
  const count = async (): Promise<number> => Number(await db.value(`SELECT count(*)::int FROM finance.client_invoices WHERE tenant_id = $1 AND description = $2`, [tenant.id, description]));
  expect(await count()).toBe(1);
  const seen = await watchNavigation(page, () => page.reload());
  expect(seen).toEqual({ posts: [], dialogs: [] });
  await expect(page).toHaveURL(new RegExp(`[?&]invoice=${id}$`));
  // the invoice's pane is drawn again after the reload, naming the invoice that was raised
  const number = String(await db.value(`SELECT number FROM finance.client_invoices WHERE tenant_id = $1 AND id = $2`, [tenant.id, id]));
  await expect(page.locator('main aside.pane')).toBeVisible();
  await expect(page.locator('main aside.pane h2.pane-t')).toContainText(number);
  expect(await count()).toBe(1);
  await expectNotThrottled(page);
});

test('T-NFR-051 · Refresh after "Send a bill" does not send twice', async ({ asUser, tenant, testId }) => {
  const side = await vendorSide(tenant, testId, { accepted: true });
  const page = await asUser(side.email, 'vendor-portal');
  await openPortal(page, '/bills');
  const form = await billFormReady(page);
  const number = `NFR/${testId}`;
  await fillBill(form, { order: side.order.number, number, amount: '1,18,000', narrative: 'Running bill 1' });
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/bills');
  await form.getByRole('button', { name: 'Send bill', exact: true }).click();
  await answered;
  await expect(form.locator('.notice[role="note"]')).toHaveText(`${number} submitted.`);
  expect((await billsOfOrder(tenant, side.order.id)).map((b) => b.billNumber)).toEqual([number]);
  const seen = await watchNavigation(page, () => page.reload(), { staff: false });
  expect(seen).toEqual({ posts: [], dialogs: [] });
  expect((await billsOfOrder(tenant, side.order.id)).map((b) => b.billNumber)).toEqual([number]);
  await expectNotThrottled(page);
});
