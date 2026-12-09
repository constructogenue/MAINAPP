import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import { isoDate, todayIST } from '../support/ids';
import { expectNotThrottled } from '../support/throttle';
import {
  BIDISHA,
  DORJEE,
  RAJBIR,
  VENKATESH,
  asApi,
  card,
  cards,
  demoTenantId,
  demoVendorId,
  h1,
  accepted,
  issued,
  sentBill,
  sqlCreatedAt,
  sqlSubmittedAt,
  linkVendor,
  makeVendor,
  openPortal,
  percent,
  pill,
  rupees,
  sub,
  PROVISION,
  vendorSide,
  workerTenant,
} from './_helpers';

/**
 * T-VP-001 to 008: the vendor portal's screens as a vendor sees them (Orders, Bills, Payments, Documents),
 * the bar, and the bottom nav.
 *
 * Rows 001 to 006 read the seeded demo tenants and write nothing there (plan §3); 001 and 002 also plant an order
 * and a bill in the worker's own tenant, for the day the portal prints. The names are the seed's own:
 * Prakashvahini is "Prakashvahini Electrical Contracts Private Limited" in the database, which is the string the
 * portal prints, so assertions read the name back from the row instead of typing the plan's short form.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await workerTenant();
});

const BHITARANG = 'bhitarang-interiors';
const SAMARACHANA = 'samarachana-fitouts';

test('T-VP-001 · Orders renders for a vendor login', { tag: ['@bug'] }, async ({ asUser }) => {
  const tenantId = await demoTenantId(BHITARANG);
  const vendorId = await demoVendorId(tenantId, 'Prakashvahini');
  const page = await asUser(BIDISHA.email, 'vendor-portal');
  await openPortal(page, '/');
  await expect(h1(page)).toHaveText('Your orders');
  // the loading skeleton carries the same heading: the count under it says the list has been read
  await expect(sub(page)).toBeVisible();
  const rows = await db.many(
    `SELECT number, state, vendor_id::text AS vendor_id, taxable::text AS taxable, gst::text AS gst, gross::text AS gross
       FROM procurement.purchase_orders WHERE tenant_id = $1 AND vendor_id = $2`,
    [tenantId, vendorId],
  );
  const shown = cards(page);
  const count = await shown.count();
  // which orders belong on the list is CF-PTL-02's question (T-VP-027 to 030): here, some are listed, all are this vendor's
  // the seeded vendor has five orders: four on projects, and the stores order the seed's stock is received against (J-05)
  expect(rows).toHaveLength(5);
  // CF-PTL-02's fix would drop the unissued ones, so the count is all five while it is open
  const issuedRows = rows.filter((r) => r['state'] === 'approved');
  expect(count).toBe(isOpen('CF-PTL-02') ? 5 : issuedRows.length);
  const listed: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const one = shown.nth(i);
    const number = (await one.locator('.top b').innerText()).trim();
    listed.push(number);
    // each card's number is an order of this vendor, and its figures are that row's, formatted
    const row = await db.one(
      `SELECT vendor_id::text AS vendor_id, taxable::text AS taxable, gst::text AS gst, gross::text AS gross
         FROM procurement.purchase_orders WHERE tenant_id = $1 AND number = $2`,
      [tenantId, number],
    );
    expect(row['vendor_id'], number).toBe(vendorId);
    await expect(one.locator('.amt > .num'), number).toHaveText(rupees(String(row['taxable'])));
    await expect(one.locator('.amt small'), number).toHaveText(`before GST · GST ${rupees(String(row['gst']))} · total ${rupees(String(row['gross']))}`);
  }
  expect(new Set(listed).size).toBe(count);
  expect(rows.map((r) => String(r['number'])).sort()).toEqual(expect.arrayContaining(listed));
  // lakh grouping everywhere: no run of six digits or more is printed bare
  const text = await page.locator('.p-body').innerText();
  expect(text.match(/\d{6,}/g)).toBeNull();
  await expect(page.locator('.p-body .notice.warn .t')).toHaveText('Gross is taxable plus GST — nothing is deducted from it here');
  await expectNotThrottled(page);

  // the "raised" day, on an order dated 20:00 UTC (01:30 IST the next day), so the two days differ on every run
  const va = await vendorSide('T-VP-001');
  const planted = await issued(va);
  const utcDay = isoDate(-2, todayIST());
  await sqlCreatedAt(va.tenant, planted.id, `${utcDay}T20:00:00Z`);
  const own = await asUser(va.email, 'vendor-portal');
  await openPortal(own, '/');
  const raised = (await card(own, planted.number).locator('.top small').innerText()).trim();
  await expectNotThrottled(own);
  await bug('CF-RG-73', {
    symptom: async () => expect(raised).toBe(`raised ${utcDay}`),
    fixed: async () => expect(raised).toBe(`raised ${isoDate(-1, todayIST())}`),
  });
});

test('T-VP-002 · Bills renders for a vendor login', { tag: ['@bug'] }, async ({ asUser }) => {
  const tenantId = await demoTenantId(SAMARACHANA);
  const vendorId = await demoVendorId(tenantId, 'Sahyadrikuta');
  const bills = await db.many(
    `SELECT bill_number, amount_claimed::text AS amount_claimed, state, paid_on::text AS paid_on
       FROM procurement.vendor_bills WHERE tenant_id = $1 AND vendor_id = $2`,
    [tenantId, vendorId],
  );
  const page = await asUser(DORJEE.email, 'vendor-portal');
  await openPortal(page, '/bills');
  await expect(h1(page)).toHaveText('Your bills');
  await expect(sub(page)).toHaveText(`${String(bills.length)} submitted`);
  await expect(cards(page)).toHaveCount(bills.length);
  const words: Record<string, string> = { submitted: 'Sent', acknowledged: 'Received', returned: 'Sent back' };
  for (const bill of bills) {
    const number = String(bill['bill_number']);
    const one = card(page, number);
    await expect(one, number).toHaveCount(1);
    const expectedPill = bill['paid_on'] === null ? words[String(bill['state'])] : 'Paid';
    await expect(pill(one), number).toHaveText(expectedPill ?? '');
    await expect(pill(one), number).not.toHaveText(/^(submitted|acknowledged|returned)$/);
    await expect(one.locator('.amt .num'), number).toHaveText(rupees(String(bill['amount_claimed'])));
    await expect(one.locator('.amt small'), number).toHaveText('what you billed');
  }
  await expect(page.locator('.p-body .notice.warn .t')).toHaveText('What you were paid is on Payments, not here');
  const section = page.locator('.p-body section').filter({ has: page.getByRole('heading', { name: 'Send a bill' }) });
  await expect(section).toContainText('against an accepted order');
  await expect(section.locator('#send-a-bill form')).toBeVisible();
  await expectNotThrottled(page);

  // a bill with no period shows the day it was submitted: planted at 20:00 UTC (01:30 IST the next day)
  const va = await vendorSide('T-VP-002');
  const order = await accepted(va);
  const bill = await sentBill(va, order.id, 'PDE/RA/02', '5900000');
  const utcDay = isoDate(-2, todayIST());
  await sqlSubmittedAt(va.tenant, bill.id, `${utcDay}T20:00:00Z`);
  const own = await asUser(va.email, 'vendor-portal');
  await openPortal(own, '/bills');
  const submitted = (await card(own, 'PDE/RA/02').locator('.top small').innerText()).trim();
  await expectNotThrottled(own);
  await bug('CF-RG-73', {
    symptom: async () => expect(submitted).toBe(utcDay),
    fixed: async () => expect(submitted).toBe(isoDate(-1, todayIST())),
  });
});

interface PaymentRowDb {
  readonly reference: string;
  readonly paidOn: string;
  readonly billNumber: string | null;
  readonly grossAmount: string;
  readonly tdsSection: string | null;
  readonly tdsRateBp: number | null;
  readonly tdsAmount: string;
  readonly retentionWithheld: string;
  readonly netPaid: string;
  readonly provisional: boolean;
  readonly billId: string | null;
}

async function paymentsOf(tenantId: string, vendorId: string): Promise<PaymentRowDb[]> {
  const rows = await db.many(
    `SELECT p.reference, to_char(p.paid_on, 'YYYY-MM-DD') AS paid_on, b.bill_number, p.gross_amount::text AS gross_amount, p.tds_section, p.tds_rate_bp,
            p.tds_amount::text AS tds_amount, p.retention_withheld::text AS retention_withheld, p.net_paid::text AS net_paid, p.provisional, p.bill_id::text AS bill_id
       FROM finance.vendor_payments p LEFT JOIN procurement.vendor_bills b ON b.tenant_id = p.tenant_id AND b.id = p.bill_id
      WHERE p.tenant_id = $1 AND p.vendor_id = $2 ORDER BY p.paid_on DESC, p.id`,
    [tenantId, vendorId],
  );
  return rows.map((r) => ({
    reference: String(r['reference']),
    paidOn: String(r['paid_on']),
    billNumber: r['bill_number'] === null ? null : String(r['bill_number']),
    grossAmount: String(r['gross_amount']),
    tdsSection: r['tds_section'] === null ? null : String(r['tds_section']),
    tdsRateBp: r['tds_rate_bp'] === null ? null : Number(r['tds_rate_bp']),
    tdsAmount: String(r['tds_amount']),
    retentionWithheld: String(r['retention_withheld']),
    netPaid: String(r['net_paid']),
    provisional: r['provisional'] === true,
    billId: r['bill_id'] === null ? null : String(r['bill_id']),
  }));
}

test('T-VP-003 · Payments renders with tax deducted at the no-PAN rate', async ({ asUser }) => {
  const tenantId = await demoTenantId(BHITARANG);
  const vendorId = await demoVendorId(tenantId, 'Lepankar');
  const payments = await paymentsOf(tenantId, vendorId);
  const page = await asUser(VENKATESH.email, 'vendor-portal');
  await openPortal(page, '/payments');
  await expect(h1(page)).toHaveText('Payments');
  await expect(sub(page)).toHaveText('what was paid, and what was deducted');
  await expect(cards(page)).toHaveCount(payments.length);
  let seenRate = false;
  for (const pay of payments) {
    const one = cards(page).filter({ hasText: pay.reference });
    await expect(one, pay.reference).toHaveCount(1);
    await expect(one.locator('.top b'), pay.reference).toHaveText(pay.billNumber ?? 'Retention released');
    await expect(one.locator('.top small'), pay.reference).toHaveText(`${pay.paidOn} · ${pay.reference}`);
    await expect(pill(one), pay.reference).toHaveText('Paid');
    await expect(one.locator('.amt .num'), pay.reference).toHaveText(rupees(pay.netPaid));
    await expect(one.locator('.amt small'), pay.reference).toHaveText('reached you');
    const facts = one.locator('dl.kv');
    await expect(facts.locator('dt')).toHaveText(['Billed', 'Tax deducted', 'Retention withheld']);
    await expect(facts.locator('dd').nth(0), pay.reference).toHaveText(rupees(pay.grossAmount));
    const tax = pay.tdsSection === null
      ? rupees(pay.tdsAmount)
      : `${rupees(pay.tdsAmount)} · ${pay.tdsSection}${pay.tdsRateBp === null ? '' : ` at ${percent(pay.tdsRateBp)}`} ${pay.provisional ? 'Provisional' : 'Verified'}`;
    await expect(facts.locator('dd').nth(1), pay.reference).toHaveText(tax);
    await expect(facts.locator('dd').nth(2), pay.reference).toHaveText(rupees(pay.retentionWithheld));
    if (pay.tdsRateBp !== null) seenRate = true;
  }
  // the no-PAN rate is on the screen: at least one of Lepankar's payments carries a rate
  expect(seenRate).toBe(true);
  await expect(page.locator('.p-body .notice.info .t')).toHaveText('The certificate');
  await expectNotThrottled(page);
});

test('T-VP-004 · A retention release shows as "Retention released"', async ({ asUser }) => {
  const tenantId = await demoTenantId(BHITARANG);
  const vendorId = await demoVendorId(tenantId, 'Lepankar');
  const release = await db.one(
    `SELECT net_paid::text AS net_paid, reference FROM finance.vendor_payments WHERE tenant_id = $1 AND vendor_id = $2 AND bill_id IS NULL`,
    [tenantId, vendorId],
  );
  const page = await asUser(VENKATESH.email, 'vendor-portal');
  await openPortal(page, '/payments');
  const one = cards(page).filter({ has: page.locator('.top b').getByText('Retention released', { exact: true }) });
  await expect(one).toHaveCount(1);
  await expect(one.locator('.amt .num')).toHaveText(rupees(String(release['net_paid'])));
  await expect(one.locator('.top small')).toContainText(String(release['reference']));
  await expectNotThrottled(page);
});

test('T-VP-005 · Payments for a 194C(6) declared transporter', async ({ asUser }) => {
  const tenantId = await demoTenantId(BHITARANG);
  const vendorId = await demoVendorId(tenantId, 'Pathvahak');
  const payments = await paymentsOf(tenantId, vendorId);
  expect(payments).toHaveLength(1);
  // nothing was deducted from a declared transporter
  for (const pay of payments) expect(pay.tdsAmount).toBe('0');
  const page = await asUser(RAJBIR.email, 'vendor-portal');
  await openPortal(page, '/payments');
  await expect(cards(page)).toHaveCount(payments.length);
  for (const pay of payments) {
    const one = cards(page).filter({ hasText: pay.reference });
    await expect(one).toHaveCount(1);
    const tax = one.locator('dl.kv dd').nth(1);
    await expect(tax.locator('.num')).toHaveText('₹0.00');
    const expected =
      pay.tdsSection === null
        ? '₹0.00'
        : `₹0.00 · ${pay.tdsSection}${pay.tdsRateBp === null ? '' : ` at ${percent(pay.tdsRateBp)}`} ${pay.provisional ? 'Provisional' : 'Verified'}`;
    await expect(tax).toHaveText(expected);
  }
  await expectNotThrottled(page);
});

test('T-VP-006 · Documents is an honest empty state', async ({ asUser }) => {
  const page = await asUser(BIDISHA.email, 'vendor-portal');
  await openPortal(page, '/documents');
  await expect(h1(page)).toHaveText('Documents');
  await expect(sub(page)).toHaveText('what your contact has shared with you');
  await expect(page.locator('.p-body .empty .es-h')).toHaveText('Documents are not shared here yet');
  // nothing to open: the body holds no link at all, so no download and no copy of an order
  await expect(page.locator('.p-body a')).toHaveCount(0);
  await expect(page.locator('.p-body [download]')).toHaveCount(0);
  // the bar's brand and the four tabs are the only links on the page
  await expect(page.locator('a[href]')).toHaveCount(5);
  // Not testable as planned: "no API is called" — the page is a static server component and the browser sees no
  // request either way; what can be shown is that nothing on it leads anywhere.
  await expectNotThrottled(page);
});

test('T-VP-007 · The bar: brand, disabled search, static bell, who and whose portal', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenantId = await demoTenantId(BHITARANG);
  const vendorId = await demoVendorId(tenantId, 'Prakashvahini');
  const vendorName = String(await db.value(`SELECT name FROM procurement.vendors WHERE tenant_id = $1 AND id = $2`, [tenantId, vendorId]));
  const firm = String(await db.value(`SELECT legal_name FROM tenancy.tenants WHERE id = $1`, [tenantId]));
  const page = await asUser(BIDISHA.email, 'vendor-portal');
  await openPortal(page, '/');
  const bar = page.locator('header.topbar');
  await expect(bar.getByRole('link', { name: 'Construct-O-Genie, home' })).toHaveAttribute('href', '/');
  await expect(bar.getByRole('searchbox', { name: 'Search in Orders' })).toBeDisabled();
  // the phone-width Search button is drawn but hidden at this width, so it is found by its label, not its role
  await expect(bar.locator('button[aria-label="Search"]')).toBeDisabled();
  const bell = bar.getByRole('img', { name: 'Notifications, 0 unread' });
  await expect(bell).toHaveCount(1);
  expect(await bell.evaluate((el) => (el as HTMLElement).tabIndex)).toBe(-1);
  await expect(bar.locator('.tenant')).toHaveText(firm);
  await expect(bar.getByLabel(`Account menu for ${BIDISHA.name}`)).toHaveCount(1);
  await expect(page.locator('header.p-head b')).toHaveText(vendorName);
  await expect(page.locator('header.p-head small')).toHaveText(`Orders from ${firm}`);
  // whoami says the same, and the bar prints exactly it
  const me = expectStatus(await asApi(BIDISHA.email).get<{ kind: string; organisation: string; firm: string }>('/api/v1/portal/whoami'), 200, 'whoami');
  expect(me).toMatchObject({ kind: 'vendor', organisation: vendorName, firm });

  // a login linked to two vendors: the head names one firm
  const va = await vendorSide(testId, 'a');
  const vb = await makeVendor(va.tenant, testId, 'Sthambhan Steel Fabricators', { state: '29', key: 'b' });
  await linkVendor(va, vb);
  await issued(va);
  const two = await asUser(va.email, 'vendor-portal');
  await openPortal(two, '/');
  const head = two.locator('header.p-head b');
  await expect(head).not.toHaveText('');
  const headText = (await head.innerText()).trim();
  const cardsText = await cards(two).first().innerText();
  const mine = asApi(va.email);
  const whoami = expectStatus(await mine.get<{ organisation: string }>('/api/v1/portal/whoami'), 200, 'whoami of the two-vendor login');
  const lowest = [va.vendor, vb].sort((x, y) => (x.id < y.id ? -1 : 1))[0];
  const other = lowest?.id === va.vendor.id ? vb : va.vendor;
  await expectNotThrottled(two);
  await bug('CF-RG-45', {
    symptom: async () => {
      // one firm: the linked vendor with the lowest id
      expect(whoami.organisation).toBe(lowest?.name);
      expect(headText).toBe(lowest?.name);
      expect(headText).not.toContain(other.name);
    },
    fixed: async () => {
      // the bar names both firms, or each order and bill names its own vendor (the entry's two remedies)
      const both = headText.includes(va.vendor.name) && headText.includes(vb.name);
      expect(both || cardsText.includes(va.vendor.name)).toBe(true);
    },
  });
});

test('T-VP-008 · Bottom nav: four links and aria-current', async ({ asUser }) => {
  const page = await asUser(BIDISHA.email, 'vendor-portal');
  await openPortal(page, '/');
  const nav = page.locator('nav[aria-label="Portal"]');
  await expect(nav.getByRole('link')).toHaveText(['Orders', 'Bills', 'Payments', 'Documents']);
  const current = nav.locator('a[aria-current="page"]');
  for (const [name, path] of [
    ['Bills', '/bills'],
    ['Payments', '/payments'],
    ['Documents', '/documents'],
    ['Orders', '/'],
  ] as const) {
    await nav.getByRole('link', { name, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`^http://localhost:3002${path === '/' ? '/?$' : path + '$'}`));
    await expect(current).toHaveCount(1);
    await expect(current).toHaveText(name);
  }
  // on a paged URL the Bills tab still marks itself: the match is on the path
  await page.goto('/bills?cursor=garbage');
  await expect(current).toHaveCount(1);
  await expect(current).toHaveText('Bills');
  await expectNotThrottled(page);
});
