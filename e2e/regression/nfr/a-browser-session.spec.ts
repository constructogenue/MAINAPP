import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { db } from '../support/db';
import { expectToldSessionEnded } from '../support/auth';
import { elementHydrated, formHydrated } from '../support/hydration';
import { isoDate } from '../support/ids';
import { expectNotThrottled } from '../support/throttle';
import { field, forms, leadRow, openLead, openLeadPage } from '../crm/_helpers-b';
import { fillReport, formHaving, reportsOf, siteOf } from '../site/_helpers';
import { fillPay, openPayPane, paymentsOfOrder, RS } from '../money/_helpers';
import { waitingCO } from '../variations/_helpers';
import { makeProject } from '../orders/_helpers';
import { OPERATOR, adminAddress, eventsFor, fillOrganisation, provisionForm, slugFor, tenantRowCount } from '../admin/_helpers';
import {
  ERROR_PAGE,
  PROVISION,
  asApi,
  billFormReady,
  billsOfOrder,
  clientDesk,
  fillBill,
  leadTenant,
  open,
  openPortal,
  userOf,
  vendorSide,
  worldOf,
  billOf,
} from './_helpers-a';

/**
 * T-NFR-061 to -066: the session ends while a form is open (N-12). `context.clearCookies()` stands in for the cookie's expiry
 * or a sign-out in another tab: each context holds the one cookie of the app under test, so it is that app's cookie that goes.
 * The form is then submitted. The staff app's page was replaced by Next's "This page couldn't load" and what was typed was lost
 * (N-12, the symptom); the portals' and the console's said another refusal and wiped the form. Fixed, each says the session
 * ended and keeps the text. Either way nothing is written.
 *
 * The fix (N-12): every app's proxy sends a form's POST on to its action, which a redirect to sign-in used to answer for the
 * staff app. With no cookie the action's call reaches the API with no credential, the API answers AUTH_REQUIRED (401,
 * CF-RG-47), and the form says "Your session has ended. Sign in again." (CF-RG-74's words, `messageFor`) beside what was
 * typed, which it keeps (CF-PTL-12). The log asked for "Your session has ended — sign in again" and the text kept: both are
 * asserted. What a submit ends in is waited for broadly (the session sentence, the sign-in form, or a refusal) so the wait
 * does not itself decide the outcome.
 */

const SESSION_ENDED = /Your session (has )?ended/i;

// the hook may provision a tenant, which waits out the platform's ten a minute (`PROVISION`: the worst case, plus the invites)
test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await leadTenant();
});

/** Today's answer to a submit with no session: Next's error page, and the form it replaced is gone. */
async function expectCrashed(page: Page, typed: Locator): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).toBeVisible();
  await expect(typed).toHaveCount(0);
}

/** Whatever a submit with no session ends in: the error page, the session sentence, the sign-in form, or a refusal. */
function outcomeOf(page: Page): Locator {
  return page
    .getByText(ERROR_PAGE)
    .or(page.getByText(SESSION_ENDED))
    .or(page.getByLabel('Credential'))
    .or(page.getByRole('alert').filter({ hasText: /\(.*, request / }))
    .first();
}

/**
 * N-12's symptom in the portals and the console, as it was logged: no crash, but with no cookie the API answered 403 (CF-RG-47:
 * TENANT_NOT_RESOLVED from the tenant API, FORBIDDEN from `/platform/v1`) and the form drew that refusal and reset, wiping what
 * was typed (CF-PTL-12), so nobody was told the session ended. Both are fixed (ecff95d, 4fb76a6), and the portals have said the
 * session ended since; the symptom stays here as the record of what N-12 was.
 */
async function expectRefusedNotCrashed(page: Page, sentence: string, code: string, typed: Locator, text: string): Promise<void> {
  expect(await page.getByText(ERROR_PAGE).count(), 'the page is not replaced by the error page').toBe(0);
  const alert = page.getByRole('alert').filter({ hasText: /\(.*, request / });
  await expect(alert).toBeVisible();
  // the request id is the server's, so the words and the code are pinned and the id is not
  if (isOpen('CF-RG-47')) await expect(alert.getByText(`${sentence} (${code}, request `)).toHaveCount(1);
  await expect(page.getByText(SESSION_ENDED)).toHaveCount(0);
  await expect(typed).toHaveValue(isOpen('CF-PTL-12') ? '' : text);
}

/**
 * The fix: nothing crashed, the form says the session ended and that the person signs in again, in a refusal that quotes its
 * request, and what was typed is still in the form.
 */
async function expectSessionEnded(page: Page, typed: Locator, text: string): Promise<void> {
  await expect(page.getByText(ERROR_PAGE)).toHaveCount(0);
  await expectToldSessionEnded(page);
  await expect(typed).toHaveValue(text);
}

test('T-NFR-061 · Session ends mid-form: web lead edit', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await leadTenant();
  const lead = await openLead(asApi(userOf(t, 'admin')), testId, 'negotiation');
  const before = await leadRow(lead.id);
  const page = await asUser(userOf(t, 'admin'));
  await openLeadPage(page, lead.id);
  const notes = field(forms.edit(page), 'notes');
  const typed = 'Client asked for a revised layout of the 4th floor';
  await notes.fill(typed);
  await page.context().clearCookies();
  await forms.edit(page).getByRole('button', { name: 'Save lead' }).click();
  await expect(outcomeOf(page)).toBeVisible();
  await expectNotThrottled(page);
  await bug('N-12', {
    symptom: () => expectCrashed(page, page.locator('textarea[name="notes"]')),
    fixed: () => expectSessionEnded(page, page.locator('textarea[name="notes"]'), typed),
  });
  expect(await leadRow(lead.id)).toEqual(before);
});

test('T-NFR-062 · Session ends mid-form: web daily report', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, siteOf(p.id));
  const form = formHaving(page, '#reportDate');
  await formHydrated(form.getByRole('button', { name: 'Record report', exact: true }));
  const typed = 'Grid ceiling 60% done on GF';
  await fillReport(form, { date: isoDate(-1), rows: [['Ground', 'Carpenter', '9']], notes: typed });
  await page.context().clearCookies();
  await form.getByRole('button', { name: 'Record report', exact: true }).click();
  await expect(outcomeOf(page)).toBeVisible();
  await expectNotThrottled(page);
  await bug('N-12', {
    symptom: () => expectCrashed(page, page.locator('#notes')),
    fixed: () => expectSessionEnded(page, page.locator('#notes'), typed),
  });
  expect(await reportsOf(tenant, p.id)).toEqual([]);
});

test('T-NFR-063 · Session ends mid-form: web pay bill', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const w = await worldOf(tenant);
  const bill = await billOf(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const page = await asUser(userOf(tenant, 'director'));
  const pane = await openPayPane(page, bill);
  const reference = 'UTR 4823F650 mid-form';
  await fillPay(pane, isoDate(-3), reference);
  await page.context().clearCookies();
  await pane.getByRole('button', { name: 'Pay this bill', exact: true }).click();
  await expect(outcomeOf(page)).toBeVisible();
  await expectNotThrottled(page);
  await bug('N-12', {
    symptom: () => expectCrashed(page, page.locator('input[name="reference"]')),
    fixed: () => expectSessionEnded(page, page.locator('input[name="reference"]'), reference),
  });
  expect(await paymentsOfOrder(w, bill.orderId)).toEqual([]);
});

test('T-NFR-064 · Session ends mid-form: vendor portal Send a bill', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const side = await vendorSide(tenant, testId, { accepted: true });
  const page = await asUser(side.email, 'vendor-portal');
  await openPortal(page, '/bills');
  const form = await billFormReady(page);
  const number = `NFR/${testId}`;
  await fillBill(form, { order: side.order.number, number, amount: '1,18,000', narrative: 'Running bill 1' });
  await page.context().clearCookies();
  await form.getByRole('button', { name: 'Send bill', exact: true }).click();
  await expect(outcomeOf(page)).toBeVisible();
  await expectNotThrottled(page);
  await bug('N-12', {
    symptom: () => expectRefusedNotCrashed(page, 'No organisation could be determined for this request.', 'TENANT_NOT_RESOLVED', page.getByLabel('Your bill number', { exact: true }), number),
    fixed: () => expectSessionEnded(page, page.getByLabel('Your bill number', { exact: true }), number),
  });
  expect(await billsOfOrder(tenant, side.order.id)).toEqual([]);
});

test('T-NFR-065 · Session ends mid-form: client portal decide variation', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const co = await waitingCO(asApi(userOf(tenant, 'admin')), p.id, { number: 'CO-03', title: 'Additional scope, MEP', costImpact: '4720000' });
  const page = await asUser((await clientDesk(tenant, p.id)).email, 'client-portal');
  await page.goto(`/projects/${p.id}/variations`);
  const card = page.locator('div.variation').filter({ has: page.locator('.vh b', { hasText: /^CO-03 — / }) });
  const approve = card.getByRole('button', { name: 'Approve CO-03', exact: true });
  await elementHydrated(approve);
  const signatory = card.getByLabel('Your name, as on the agreement');
  await signatory.fill('Rukmini Menon');
  await page.context().clearCookies();
  await approve.click();
  await expect(outcomeOf(page)).toBeVisible();
  await expectNotThrottled(page);
  await bug('N-12', {
    symptom: () => expectRefusedNotCrashed(page, 'No organisation could be determined for this request.', 'TENANT_NOT_RESOLVED', page.getByLabel('Your name, as on the agreement'), 'Rukmini Menon'),
    fixed: () => expectSessionEnded(page, page.getByLabel('Your name, as on the agreement'), 'Rukmini Menon'),
  });
  const row = await db.one(`SELECT state, version, decided_by FROM projects.change_orders WHERE tenant_id = $1 AND id = $2`, [tenant.id, co.id]);
  expect([row['state'], row['version'], row['decided_by']]).toEqual(['pending_client', 2, null]);
});

test('T-NFR-066 · Session ends mid-form: admin provisioning', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const slug = slugFor(`nfr66-${testId.slice(-3)}`);
  const email = adminAddress(`session.${testId.toLowerCase()}`, 'navapath-interiors.example');
  const page = await asUser(OPERATOR, 'admin');
  await page.goto('/');
  const form = provisionForm(page);
  await formHydrated(form.getByRole('button', { name: 'Create organisation' }));
  await fillOrganisation(form, { slug, legalName: 'Navapath Interiors Private Limited', appOrigin: 'https://navapath-interiors.example', adminEmail: email, adminExternalId: email });
  await page.context().clearCookies();
  await form.getByRole('button', { name: 'Create organisation' }).click();
  await expect(outcomeOf(page)).toBeVisible();
  await expectNotThrottled(page);
  await bug('N-12', {
    symptom: () => expectRefusedNotCrashed(page, 'This is the platform console.', 'FORBIDDEN', page.locator('#new-organisation input[name="slug"]'), slug),
    fixed: () => expectSessionEnded(page, page.locator('#new-organisation input[name="slug"]'), slug),
  });
  expect(await tenantRowCount(slug)).toBe(0);
  expect(await eventsFor(slug)).toEqual([]);
});
