import { test, expect } from '../support/fixtures';
import { api, expectStatus, acceptOrder } from '../support/api';
import { db } from '../support/db';
import { expectNotThrottled } from '../support/throttle';
import { bug, isOpen } from '../support/known-bugs';
import { portalLogin, type Tenant } from '../support/tenants';
import {
  PROVISION,
  approveOrder,
  line,
  makeVendor,
  navSection,
  open,
  ownTenantOnce,
  sectionButton,
  sendForApproval,
  userOf,
} from './_helpers';

/**
 * Two rows that need a vendor's bill: the sidebar's folded "Money" count
 * (T-SHELL-092) and paying a bill with no payment chain consulted
 * (T-SHELL-134, J-12).
 *
 * Plan deviation (fixture): the plan runs these on the pool. The sidebar's
 * overdue count is the tenant's, so they run in a tenant of their own holding
 * exactly one overdue bill and one bill not yet due. A bill is submitted the
 * only way one can be: by the vendor, through the vendor portal, against an
 * approved order; staff then acknowledge it with its due date.
 */

test.describe.configure({ mode: 'default' });

async function serverToday(): Promise<string> {
  return String(await db.value(`SELECT to_char((now() AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD')`));
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

interface Seeded {
  readonly overdueBill: string;
  readonly openBill: string;
}

const bills = ownTenantOnce<Seeded>('bills', ['admin', 'proc', 'finance', 'accountant'], async (tenant: Tenant) => {
  const proc = api(userOf(tenant, 'proc'));
  const finance = api(userOf(tenant, 'finance'));
  const vendor = await makeVendor(proc, 'Malnad Timber & Veneers', 'bills-vendor');
  // 100 × ₹4,500.00 + 18% GST = ₹5,31,000.00
  const order = await sendForApproval(proc, { vendorId: vendor.id, lines: [line('Teak veneer panelling', 100, '450000')] });
  await approveOrder(finance, order.id, 'Rates match the agreed rate');
  const login = await portalLogin(tenant, 'vendor', vendor.id, 'Malnad Timber');
  const vendorApi = api(login.email);
  await acceptOrder(login.email, order.id);
  const today = await serverToday();
  const submit = async (billNumber: string): Promise<string> =>
    expectStatus(
      await vendorApi.post<{ id: string }>('/api/v1/portal/vendor/bills', { purchaseOrderId: order.id, billNumber, amountClaimed: '26550000' }),
      201,
      `submit bill ${billNumber}`,
    ).id;
  const overdueBill = await submit('MTV/26-27/041');
  const openBill = await submit('MTV/26-27/042');
  // half the order each: ₹2,25,000.00 taxable + ₹40,500.00 GST
  expectStatus(
    await finance.post(`/api/v1/purchase-orders/bills/${overdueBill}/acknowledge`, { taxableAmount: '22500000', gstAmount: '4050000', dueOn: addDays(today, -10) }),
    [200, 201],
    'acknowledge the overdue bill',
  );
  expectStatus(
    await finance.post(`/api/v1/purchase-orders/bills/${openBill}/acknowledge`, { taxableAmount: '22500000', gstAmount: '4050000', dueOn: addDays(today, 20) }),
    [200, 201],
    'acknowledge the bill not yet due',
  );
  return { overdueBill, openBill };
});

test('T-SHELL-092 · A folded section shows its attention count', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await bills();
  const counts = await api(userOf(tenant, 'accountant')).get<{ overdue: number }>('/api/v1/shell/counts');
  expect(counts.status).toBe(200);
  expect(counts.body.overdue).toBe(1);
  const page = await asUser(userOf(tenant, 'accountant'));
  await open(page, '/');
  const money = sectionButton(page, 'Money');
  if ((await money.getAttribute('aria-expanded')) === 'true') await money.click();
  await expect(money).toHaveAttribute('aria-expanded', 'false');
  const badge = money.locator('.badge.nav-sum');
  await expect(badge).toHaveAttribute('title', '1 need attention inside');
  await expect(badge).toHaveText('1 need attention inside');
  await page.reload();
  await expect(sectionButton(page, 'Money')).toHaveAttribute('aria-expanded', 'false');
  await expect(sectionButton(page, 'Money').locator('.badge.nav-sum')).toHaveAttribute('title', '1 need attention inside');
  // open, the count moves onto its entry
  await sectionButton(page, 'Money').click();
  await expect(navSection(page, 'Money').locator('a[href="/money/bills"] .badge')).toHaveAttribute('title', '1 past their due date');
});

test('T-SHELL-134 · Approvals: chains shown as Active are never consulted', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await bills();
  const page = await asUser(userOf(tenant, 'finance'));
  await open(page, '/approvals');
  // plainly: the five default chains, each shown Active
  const chains = page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: /^Configured chains/ }) }).locator('tbody tr');
  await expect(chains).toHaveCount(5);
  expect((await chains.locator('td:nth-child(2)').allTextContents()).sort()).toEqual(['boq schedule', 'change order', 'payment request', 'purchase order', 'site imprest']);
  await expect(chains.locator('td:nth-child(3)')).toHaveText(['Active', 'Active', 'Active', 'Active', 'Active']);
  // Money › Bills › the bill › Pay
  await open(page, `/money/bills?bill=${data.openBill}`);
  const today = await serverToday();
  // while J-12 was open the press paid at once; since, Pay is not drawn until the chain is through
  if (isOpen('J-12')) {
    await page.locator('main aside.pane input[name="paidOn"]').fill(today);
    await page.locator('main aside.pane input[name="reference"]').fill('UTR HDFC0026270918');
    await page.locator('main aside.pane').getByRole('button', { name: 'Pay this bill' }).click();
  }
  const history = async () =>
    Number(await db.value(`SELECT count(*)::int FROM workflow.approval_history WHERE tenant_id = $1 AND entity_type = 'payment_request'`, [tenant.id]));
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('J-12', {
    symptom: async () => {
      await expect(page).toHaveURL(/\/money\/payments\?payment=/);
      expect(await db.value(`SELECT paid_on IS NOT NULL FROM procurement.vendor_bills WHERE id = $1`, [data.openBill])).toBe(true);
      expect(await history()).toBe(0);
      // a paid bill is listed under the "Paid" view, not the default "Due"
      await open(page, `/money/bills?view=paid&bill=${data.openBill}`);
      const paid = page.locator('main aside.pane dl dt', { hasText: /^Paid$/ }).locator('xpath=following-sibling::dd[1]');
      await expect(paid).toHaveText(today);
      await page.reload();
      await expect(paid).toHaveText(today);
    },
    fixed: async () => {
      // the payment waits for the Payment chain's first stage
      expect(await db.value(`SELECT paid_on IS NULL FROM procurement.vendor_bills WHERE id = $1`, [data.openBill])).toBe(true);
      await expect(page.locator('main')).toContainText(/Pending Procurement|waiting for approval/i);
      await expect(page.locator('main aside.pane').getByRole('button', { name: 'Pay this bill' })).toHaveCount(0);
    },
  });
});
