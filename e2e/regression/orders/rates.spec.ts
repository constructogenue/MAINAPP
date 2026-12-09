import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { elementHydrated } from '../support/hydration';
import { bug } from '../support/known-bugs';
import { isoDate } from '../support/ids';
import type { Tenant } from '../support/tenants';
import {
  F_L1,
  L1,
  PO,
  PROVISION,
  cellOf,
  expectNotThrottled,
  historyOf,
  kv,
  listRow,
  makeProject,
  makeVendor,
  open,
  ownTenantOnce,
  pane,
  paneDecision,
  pendingOrder,
  poRow,
  raise,
  section,
  userOf,
  type PoRef,
  type VendorRef,
  type WireLine,
  asApi,
} from './_helpers';

/**
 * T-PO-057, 112, 113, 121: one figure everywhere, the agreed-rate check on the
 * four screens that draw it, and the Today button.
 *
 * Plan deviation: the plan's rate contract `RC-HVAC-01` runs 2026-04-01 to
 * 2027-03-31. A contract that has ended would silently stop matching, so the
 * dates here are relative to today (IST), which keep it in force on any run.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenantOnce('rates', ['admin', 'proc', 'finance']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

async function ensureTrade(t: Tenant, code: string): Promise<void> {
  const admin = asApi(userOf(t, 'admin'));
  const have = await admin.get<{ items: Array<{ code: string }> }>('/api/v1/settings/trade-packages');
  if (have.body.items.some((i) => i.code === code)) return;
  // the tenant is this worker's own, so nothing else adds the trade between the read and the write
  expectStatus(await admin.post('/api/v1/settings/trade-packages', { code, name: code }), 201, `add trade ${code}`);
}

async function agreedRate(t: Tenant, vendor: VendorRef, testId: string): Promise<void> {
  expectStatus(
    await asApi(userOf(t, 'proc')).post(`${PO}/rate-contracts`, {
      vendorId: vendor.id,
      number: `RC-${testId}`,
      title: 'HVAC duct',
      status: 'active',
      items: [
        {
          tradeCode: 'HVAC',
          description: 'GI rectangular duct, 24 gauge',
          uom: 'm',
          contractRate: '85000',
          validFrom: isoDate(-30),
          validTo: isoDate(300),
        },
      ],
    }),
    201,
    'record the rate contract',
  );
}

const duct = (rate: string, trade?: string): WireLine => ({ description: 'GI rectangular duct, 24 gauge', hsnSac: '7306', quantityWhole: 15, quantityMillionths: 0, unitRate: rate, gstRate: 1800, ...(trade === undefined ? {} : { tradeCode: trade }) });

test('T-PO-057 · One figure everywhere: create response = DB = list = pane = order page', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const vendor = await makeVendor(t, testId, 'Himanil Air Systems Private Limited');
  const proc = asApi(userOf(t, 'proc'));
  const po = await raise(proc, { vendorId: vendor.id, projectId: prj.id, lines: [L1] });
  expect(po.gross).toBe(F_L1.gross);
  expect((await poRow(t, po.id)).gross).toBe(F_L1.gross);
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders?q=${po.number}`);
  await expect(await cellOf(page, po.number, 'Total')).toHaveText('₹15,48,159.88');
  await (await cellOf(page, po.number, 'Total')).click();
  await expect(pane(page).locator('.figbox .fig')).toHaveText('₹15,48,159.88');
  await open(page, `/purchase-orders/${po.id}`);
  await expect(page.locator('main section.hero .v')).toHaveText('₹15,48,159.88');
});

test('T-PO-112 · A line above its agreed rate is flagged everywhere, at 5.88%', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  await ensureTrade(t, 'HVAC');
  const vendor = await makeVendor(t, testId, 'Himanil Air Systems Private Limited');
  await agreedRate(t, vendor, testId);
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [duct('90000', 'HVAC')] });
  const proc = await asUser(userOf(t, 'proc'));
  await open(proc, `/purchase-orders?q=${po.number}`);
  await expect(await cellOf(proc, po.number, 'Rates')).toHaveText('Above agreed rate');
  await (await cellOf(proc, po.number, 'Total')).click();
  await expect(kv(pane(proc), 'Rates')).toHaveText('1 line above the agreed rate');
  const finance = await asUser(userOf(t, 'finance'));
  await open(finance, `/approvals?order=${po.id}`);
  await expect(kv(finance.locator('main aside.pane'), 'Rates')).toContainText('Above agreed rate line 1, by 5.88%');
  await expect(paneDecision(finance)).toBeVisible();
  await open(finance, `/purchase-orders/${po.id}`);
  const row = section(finance, 'Lines').locator('tbody tr').first().locator('td');
  await expect(row.nth(4)).toHaveText('₹850.00');
  await expect(row.nth(6)).toHaveText('5.88% above');
  await expect(finance.locator('main section.hero p.p')).toContainText(`1 line above the agreed rate with ${vendor.name}`);
  const devs = expectStatus(
    await asApi(userOf(t, 'proc')).get<{ items: Array<{ excessBp: number; contractedUnitRatePaise: string; actualUnitRatePaise: string }> }>(`${PO}/rate-deviations?purchaseOrderId=${po.id}`),
    200,
    'rate deviations',
  );
  expect(devs.items.map((d) => [d.excessBp, d.contractedUnitRatePaise, d.actualUnitRatePaise])).toEqual([[588, '85000', '90000']]);
  // J-15-RATE: the list's Rates column for an order whose lines have no rate contract on file (a vendor with none). It prints
  // "Within agreed rates" for every order not above, so "no rate on file" reads as "within"; the order page says the opposite
  const bare = await makeVendor(t, testId, 'Kolar Ductworks Private Limited', { key: '-bare' });
  const noContract = await pendingOrder(t, { vendorId: bare.id, lines: [duct('90000', 'HVAC')] });
  await open(proc, `/purchase-orders?q=${noContract.number}`);
  const bareCell = await cellOf(proc, noContract.number, 'Rates');
  await bug('J-15-RATE', {
    symptom: async () => {
      await expect(bareCell).toHaveText('Within agreed rates');
    },
    fixed: async () => {
      await expect(bareCell).toHaveText('No agreed rate');
    },
  });
  // the same order in the drawer, and in the approver's pane: nothing was priced against an agreed rate, so neither says "no line
  // above" (which reads as a clean check)
  await (await cellOf(proc, noContract.number, 'Total')).click();
  const drawerRates = kv(pane(proc), 'Rates');
  await open(finance, `/approvals?order=${noContract.id}`);
  const approverRates = kv(finance.locator('main aside.pane'), 'Rates');
  await bug('J-15-RATE', {
    symptom: async () => {
      await expect(drawerRates).toHaveText('No line above an agreed rate');
      await expect(approverRates).toHaveText('No line above an agreed rate');
    },
    fixed: async () => {
      await expect(drawerRates).toHaveText('No line priced against an agreed rate');
      await expect(approverRates).toHaveText('No line priced against an agreed rate');
    },
  });
  // an order with a line AT its agreed rate (₹850.00 against ₹850.00) is within it: the list and the drawer say so, and it is
  // the one case where "No line above an agreed rate" is true
  const within = await pendingOrder(t, { vendorId: vendor.id, lines: [duct('85000', 'HVAC')] });
  await open(proc, `/purchase-orders?q=${within.number}`);
  await expect(await cellOf(proc, within.number, 'Rates')).toHaveText('Within agreed rates');
  await (await cellOf(proc, within.number, 'Total')).click();
  await expect(kv(pane(proc), 'Rates')).toHaveText('No line above an agreed rate');
  await expectNotThrottled(finance);
});

test('T-PO-113 · An order line without a trade code escapes the rate check, and a deviation never gates approval', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  await ensureTrade(t, 'HVAC');
  const vendor = await makeVendor(t, testId, 'Himanil Air Systems Private Limited');
  await agreedRate(t, vendor, testId);
  const proc = asApi(userOf(t, 'proc'));
  const flagged: PoRef = await pendingOrder(t, { vendorId: vendor.id, lines: [duct('90000', 'HVAC')] });
  const untyped: PoRef = await pendingOrder(t, { vendorId: vendor.id, lines: [duct('120000')] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders?q=${encodeURIComponent(vendor.name)}`);
  const untypedCell = await (await cellOf(page, untyped.number, 'Rates')).textContent();
  await open(page, '/purchase-orders?new=1');
  const tradeFields = await page.locator('#raise-order form').locator('input[name*="rade"], select[name*="rade"]').count();
  const forUntyped = expectStatus(await proc.get<{ items: unknown[] }>(`${PO}/rate-deviations?purchaseOrderId=${untyped.id}`), 200, 'deviations').items;
  const finance = await asUser(userOf(t, 'finance'));
  // finance approves both on /approvals, as planned, and reads whether the pane warned before each click
  const warnings: number[] = [];
  for (const po of [flagged, untyped]) {
    await open(finance, `/approvals?order=${po.id}`);
    await expect(paneDecision(finance)).toBeVisible();
    await elementHydrated(paneDecision(finance).getByRole('button', { name: 'Approve', exact: true }));
    warnings.push(await finance.locator('main aside.pane .notice').count());
    const answered = finance.waitForResponse((r) => r.request().method() === 'POST');
    await paneDecision(finance).getByRole('button', { name: 'Approve', exact: true }).click();
    await answered;
  }
  await expectNotThrottled(page);
  await bug('RPT-D-24', {
    symptom: async () => {
      // J-15-RATE: the untyped line is priced against no agreed rate (that is RPT-D-24), so the list says "No agreed rate", not "Within"
      expect(untypedCell?.trim()).toBe('No agreed rate');
      expect(tradeFields).toBe(0);
      expect(forUntyped).toEqual([]);
      expect(warnings).toEqual([0, 0]);
      expect((await poRow(t, flagged.id)).state).toBe('approved');
      expect((await poRow(t, untyped.id)).state).toBe('approved');
    },
    fixed: async () => {
      // the untyped line is resolved against the agreed rate and flagged
      expect(forUntyped).toHaveLength(1);
      expect(untypedCell?.trim()).toBe('Above agreed rate');
      // approving an order priced above the agreed rate without a note is refused (RPT-D-24, services/host/src/api/approvals.ts), and both stay pending
      const asked = "This order is priced above the vendor's agreed rate on 1 line. Say why in the note to approve it.";
      await expect(finance.locator('main aside.pane')).toContainText(asked);
      expect((await poRow(t, untyped.id)).state).toBe('pending_approval');
      await open(finance, `/approvals?order=${flagged.id}`);
      await elementHydrated(paneDecision(finance).getByRole('button', { name: 'Approve', exact: true }));
      await paneDecision(finance).getByRole('button', { name: 'Approve', exact: true }).click();
      await expect(finance.locator('main aside.pane')).toContainText(asked);
      expect((await poRow(t, flagged.id)).state).toBe('pending_approval');
      expect(await historyOf(t, flagged.id)).toEqual([]);
      expect(await historyOf(t, untyped.id)).toEqual([]);
      // with a note it is approved, and the note is the decision's record
      const why = 'Vendor holds the lead time; the extra rate is agreed with the director';
      await paneDecision(finance).getByLabel('A note (needed to decline)').fill(why);
      await paneDecision(finance).getByRole('button', { name: 'Approve', exact: true }).click();
      await expect.poll(async () => (await poRow(t, flagged.id)).state).toBe('approved');
      expect(await historyOf(t, flagged.id)).toMatchObject([{ decision: 'approved', remarks: why }]);
      expect((await poRow(t, untyped.id)).state).toBe('pending_approval');
    },
  });
});

test('T-PO-121 · Today\'s "Raise an order" is shown to logins that cannot raise one', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  // the raise form is drawn only for a tenant with a vendor: this test makes its own rather than lean on another test's
  await makeVendor(t, testId, 'Himanil Air Systems Private Limited');
  const button = (page: Awaited<ReturnType<typeof asUser>>) => page.locator('main header.pgh').getByRole('link', { name: 'Raise an order' });
  const procPage = await asUser(userOf(t, 'proc'));
  await open(procPage, '/');
  await button(procPage).click();
  await expect(procPage).toHaveURL(/\/purchase-orders\?new=1/);
  await expect(procPage.locator('#raise-order form')).toBeVisible();
  const financePage = await asUser(userOf(t, 'finance'));
  await open(financePage, '/');
  await expectNotThrottled(financePage);
  await bug('N-05', {
    symptom: async () => {
      await button(financePage).click();
      await expect(financePage).toHaveURL(/\/purchase-orders\?new=1/);
      await expect(financePage.locator('#raise-order')).toHaveCount(0);
      await expect(financePage.locator('main table[aria-label="Orders"], main .empty').first()).toBeVisible();
    },
    fixed: async () => {
      await expect(button(financePage)).toHaveCount(0);
      // nor a project's Overview: its "Raise an order" needs `create_po` too (N-05)
      const prj = await makeProject(t, `${testId}-overview`, { state: 'in_progress' });
      await open(financePage, `/projects/${prj.id}`);
      await expect(financePage.locator('main header.pgh h1.pt')).toHaveText('Overview');
      await expect(financePage.locator('main header.pgh').getByRole('link', { name: 'Raise an order' })).toHaveCount(0);
    },
  });
});
