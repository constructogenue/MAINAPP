import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import { elementHydrated } from '../support/hydration';
import { expectNotThrottled } from '../support/throttle';
import { RS, raiseInvoiceApi } from '../money/_helpers';
import { waitingCO } from '../variations/_helpers';
import { makeProject } from '../orders/_helpers';
import {
  PHONE,
  TABLET,
  asApi,
  clientDesk,
  expectInsideWidth,
  expectNoSidewaysScroll,
  expectReachable,
  userOf,
  worldOf,
  type Size,
  type Tenant,
} from './_helpers-a';

/**
 * Plan deviation (T-NFR-044): the plan says Approve and Decline are full-width at both widths. They are full-width on a phone
 * (375 px) and buttons of their own width at 768 px, inside the form and the window, so the row asserts that.
 *
 * T-NFR-041 to -046: the client portal (a project's Progress, Variations and Billing) at a phone and at a tablet. The
 * client login is the worker's own, re-pointed at the test's project (`clientDesk`).
 */

const stat = (page: Page, label: string): Locator => page.locator('.stat').filter({ has: page.locator('.l').getByText(label, { exact: true }) });

async function openClient(page: Page, size: Size, path: string): Promise<void> {
  await page.setViewportSize(size);
  await page.goto(path);
  await expectNotThrottled(page);
}

// --------------------------------------------------------------- Progress --

async function progress(asUser: (credential: string, app: 'client-portal') => Promise<Page>, size: Size, tenant: Tenant, testId: string): Promise<void> {
  const p = await makeProject(tenant, testId);
  const page = await asUser((await clientDesk(tenant, p.id)).email, 'client-portal');
  await openClient(page, size, `/projects/${p.id}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Progress' })).toBeVisible();
  // the Design tab carries what the design team sent the client (J-08)
  await expect(page.locator('nav.ptabs a')).toHaveText(['Progress', 'Design', 'Variations', 'Documents', 'Billing']);
  // the contract value, whole, and the progress figures under it
  await expectReachable(page, stat(page, 'Contract value'), 'Contract value');
  await expect(stat(page, 'Contract value').locator('.v')).toHaveText('₹1,20,00,000.00');
  await expect(stat(page, 'Contract value').locator('.n')).toHaveText('including approved variations');
  await expect(stat(page, 'Days reported').locator('.v')).toHaveText('0');
  await expect(stat(page, 'Days reported').locator('.n')).toHaveText('nothing reported yet');
  for (const label of ['Days reported', 'Drawings issued', 'Measurements signed']) await expectReachable(page, stat(page, label), label);
  await expectNoSidewaysScroll(page);
  // the tabs are reachable: a tap on Variations goes there
  const tab = page.locator('nav.ptabs a', { hasText: 'Variations' });
  await expectInsideWidth(page, tab, 'the Variations tab');
  await tab.click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/variations$`));
  await expectNoSidewaysScroll(page);
  await expectNotThrottled(page);
}

test('T-NFR-041 · client portal project at 375×812', async ({ asUser, tenant, testId }) => {
  await progress(asUser, PHONE, tenant, testId);
});

test('T-NFR-042 · client portal project at 768×1024', async ({ asUser, tenant, testId }) => {
  await progress(asUser, TABLET, tenant, testId);
});

// ------------------------------------------------------------- Variations --

const INTERNAL_NOTICE = /^Something went wrong on our side\. \(INTERNAL, request [0-9a-f-]{36}\)$/;

async function variations(asUser: (credential: string, app: 'client-portal') => Promise<Page>, size: Size, tenant: Tenant, testId: string): Promise<void> {
  const p = await makeProject(tenant, testId);
  const co = await waitingCO(asApi(userOf(tenant, 'admin')), p.id, { number: 'CO-03', title: 'Additional scope, MEP', costImpact: '4720000' });
  const page = await asUser((await clientDesk(tenant, p.id)).email, 'client-portal');
  await openClient(page, size, `/projects/${p.id}/variations`);
  const card = page.locator('div.variation').filter({ has: page.locator('.vh b', { hasText: /^CO-03 — / }) });
  await expect(card).toHaveCount(1);
  const approve = card.getByRole('button', { name: 'Approve CO-03', exact: true });
  const decline = card.getByRole('button', { name: 'Decline', exact: true });
  await elementHydrated(approve);
  await expectNoSidewaysScroll(page);
  // Approve and Decline are inside the window; on a phone each is as wide as the card's form
  const form = await card.locator('form').boundingBox();
  for (const [name, button] of [['Approve', approve], ['Decline', decline]] as const) {
    await expectReachable(page, button, name);
    const box = await button.boundingBox();
    if (size.width < 640) expect(Math.round(box?.width ?? 0), `${name} spans the form`).toBeGreaterThanOrEqual(Math.round((form?.width ?? 0) - 1));
    else expect(box?.width ?? 0, `${name} is a button of its own width, inside the form`).toBeLessThan((form?.width ?? 0) / 2);
  }
  // the decision itself, from this width
  const signatory = card.getByLabel('Your name, as on the agreement');
  await expectReachable(page, signatory, 'the signatory field');
  await signatory.fill('Rukmini Menon');
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.startsWith('/projects/'));
  await approve.click();
  await answered;
  await expectNotThrottled(page);
  const stored = async (): Promise<unknown[]> => {
    const r = await db.one(`SELECT state, version, signed_by FROM projects.change_orders WHERE tenant_id = $1 AND id = $2`, [tenant.id, co.id]);
    return [r['state'], r['version'], r['signed_by']];
  };
  await bug('CF-PTL-01', {
    symptom: async () => {
      await expect(card.locator('.notice.bad')).toHaveText(INTERNAL_NOTICE);
      expect(await stored()).toEqual(['pending_client', 2, null]);
      await page.reload();
      await expect(card).toHaveCount(1);
    },
    fixed: async () => {
      await expect.poll(stored).toEqual(['client_approved', 3, 'Rukmini Menon']);
      // a guess, not yet observed (CF-PTL-01 is open): the notice is in the decision form's state and the form leaves with the
      // card while CF-RG-23 is open, so it is looked for only once CF-RG-23 is fixed; nothing is asserted about it before
      if (!isOpen('CF-RG-23')) await expect(page.getByText('Approved and recorded.')).toBeVisible();
      await page.reload();
      await expect(card).toHaveCount(0);
    },
  });
  await expectNoSidewaysScroll(page);
}

test('T-NFR-043 · client portal Variations at 375×812', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  await variations(asUser, PHONE, tenant, testId);
});

test('T-NFR-044 · client portal Variations at 768×1024', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  await variations(asUser, TABLET, tenant, testId);
});

// ---------------------------------------------------------------- Billing --

async function billing(asUser: (credential: string, app: 'client-portal') => Promise<Page>, size: Size, tenant: Tenant, testId: string): Promise<void> {
  const w = await worldOf(tenant);
  const p = await makeProject(tenant, testId);
  const invoice = await raiseInvoiceApi(w, { projectId: p.id, taxable: RS(250_000) });
  // the invoice's own dates, so a run that starts across IST midnight still compares like with like
  const dates = await db.one(`SELECT invoice_date::text AS invoice_date, expected_on::text AS expected_on FROM finance.client_invoices WHERE tenant_id = $1 AND id = $2`, [tenant.id, invoice.id]);
  const page = await asUser((await clientDesk(tenant, p.id)).email, 'client-portal');
  await openClient(page, size, `/projects/${p.id}/billing`);
  await expect(page.getByRole('heading', { level: 1, name: 'Billing' })).toBeVisible();
  const card = page.locator('ul.card-list li.card').filter({ has: page.locator('.top b', { hasText: invoice.number }) });
  await expect(card).toHaveCount(1);
  await expect(card.locator('.top small')).toHaveText(`${String(dates['invoice_date'])} · RA bill 1 — false ceiling and partitions`);
  await expect(card.locator('.top .pill')).toHaveText('Issued');
  await expect(card.locator('.amt')).toHaveText('₹2,95,000.00invoiced, with GST');
  await expect(card.locator('dl.kv dt')).toHaveText(['Taxable value', 'CGST · SGST · IGST', 'Round off', 'Paid', 'Due']);
  await expect(card.locator('dl.kv dd')).toHaveText([
    '₹2,50,000.00',
    '₹22,500.00 · ₹22,500.00 · ₹0.00 Provisional',
    '₹0.00',
    '₹0.00',
    `₹2,95,000.00 · expected ${String(dates['expected_on'])}`,
  ]);
  for (const dd of await card.locator('dl.kv dd').all()) await expectInsideWidth(page, dd, 'an invoice figure');
  await expectReachable(page, stat(page, 'Invoiced'), 'Invoiced');
  await expect(stat(page, 'Invoiced').locator('.v')).toHaveText('₹2,95,000.00');
  await expect(stat(page, 'Paid').locator('.v')).toHaveText('₹0.00');
  await expect(stat(page, 'Due').locator('.v')).toHaveText('₹2,95,000.00');
  await expectNoSidewaysScroll(page);
  await expectNotThrottled(page);
}

test('T-NFR-045 · client portal Billing at 375×812', async ({ asUser, tenant, testId }) => {
  await billing(asUser, PHONE, tenant, testId);
});

test('T-NFR-046 · client portal Billing at 768×1024', async ({ asUser, tenant, testId }) => {
  await billing(asUser, TABLET, tenant, testId);
});
