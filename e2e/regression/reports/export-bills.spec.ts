import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { bugAll } from '../money/_helpers';
import { db } from '../support/db';
import { isoDate } from '../support/ids';
import {
  PROVISION,
  RS,
  WIDE,
  csvOf,
  daysOf,
  downloadVia,
  expectCsvHeaders,
  expectScopedName,
  expectDayCell,
  expectNotThrottled,
  expectOwnBucket,
  fxBill,
  getExport,
  makeOrder,
  makeVendor,
  open,
  pay,
  rowWhere,
  testAddress,
  todayIST,
  toolbarExport,
  userOf,
  world,
} from './_helpers';

/**
 * T-RPT-022, -029, -030 and -031: the Bills export (`/export/bills`, OUT-011, CTL-234, CTL-155).
 *
 * Plan deviations: the filters the plan sets on the page (the view, the vendor, the search) are set through the
 * address the screen's own filters write (`?view=all&vendor=…&q=…`), then the screen's Export control is pressed;
 * the control's own link is read before the click, because the filters it carries are the point of -030 and -031.
 * The Submitted cell is the UTC day of the timestamp (O-14), so it is asserted through that bug in both branches.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const HEADER = ['Bill', 'Vendor', 'Order', 'Claimed', 'Before GST', 'GST', 'State', 'Submitted', 'Due on', 'Paid on'];

test('T-RPT-022 · The CSV mechanics (bills as the example)', async ({ asUser, testId }) => {
  const w = await world();
  const sharmaName = 'Sharma & Sons, "Pune"';
  const dueOn = isoDate(15);
  const sharma = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000), vendorName: sharmaName, dueOn });
  await fxBill(w, testId, { kind: 'I', taxable: RS(20_000), gst: RS(3_600), dueOn });
  await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: '0', dueOn });

  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, '/money/bills?view=all');
  await expectNotThrottled(page);
  const link = toolbarExport(page);
  await expect(link).toHaveAttribute('href', '/export/bills?view=all');
  const before = todayIST();
  const { file, text } = await downloadVia(page, link);
  await expectScopedName(file.suggestedName, 'bills', before, false);

  // the route's own headers, on the same address
  const served = await getExport(page, '/export/bills?view=all');
  expectCsvHeaders(served, 'bills');
  expect(served.text).toBe(text);

  // BOM, CRLF and RFC 4180 quoting (csvOf), and the header under default terminology
  const csv = csvOf(text);
  expect(csv.header).toEqual(HEADER);
  // the name has a comma and quotes in it, so it is quoted and its quotes doubled; the money has a comma, so it is quoted
  const line = text.split('\r\n').find((l) => l.startsWith(`${sharma.billNumber},`));
  expect(line, 'the row of this test\'s bill').toBeDefined();
  expect(line?.startsWith(`${sharma.billNumber},"Sharma & Sons, ""Pune""",${sharma.orderNumber},"59,000.00","50,000.00","9,000.00",`)).toBe(true);
  const row = rowWhere(csv, 'Bill', sharma.billNumber);
  expect(row['Vendor']).toBe(sharmaName);
  expect(row['Claimed']).toBe('59,000.00');
  expect(row['Due on']).toBe(dueOn);
  expect(row['Paid on']).toBe('');
  await expectDayCell(row['Submitted'] ?? '', await daysOf('procurement.vendor_bills', 'submitted_at', w.tenant, sharma.id), 'Submitted');
  await expectOwnBucket(testAddress());
});

test('T-RPT-029 · Bills export: the columns and the View', async ({ asUser, testId }) => {
  const w = await world();
  const paidBill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  await pay(w, paidBill.id, todayIST());
  const waiting = await fxBill(w, testId, { kind: 'I', taxable: RS(20_000), gst: RS(3_600), submittedOnly: true });

  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, '/money/bills?view=paid');
  await expectNotThrottled(page);
  await expect(toolbarExport(page)).toHaveAttribute('href', '/export/bills?view=paid');
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  expect(csv.header).toEqual(HEADER);
  const row = rowWhere(csv, 'Bill', paidBill.billNumber);
  expect(row).toMatchObject({
    Vendor: paidBill.vendor.name,
    Order: paidBill.orderNumber,
    Claimed: '59,000.00',
    'Before GST': '50,000.00',
    GST: '9,000.00',
    'Paid on': todayIST(),
  });
  await bug('O-15', {
    // the state is the stored code
    symptom: async () => {
      expect(row['State']).toBe('paid');
      expect(new Set(csv.records.map((r) => r['State']))).toEqual(new Set(['paid']));
    },
    fixed: async () => {
      expect(row['State']).toBe('Paid');
      expect(new Set(csv.records.map((r) => r['State']))).toEqual(new Set(['Paid']));
    },
  });
  await expectDayCell(row['Submitted'] ?? '', await daysOf('procurement.vendor_bills', 'submitted_at', w.tenant, paidBill.id), 'Submitted');
  // the View is honoured: a bill nobody has acknowledged is not in the Paid file, and every row of it is paid
  expect(csv.records.map((r) => r['Bill'])).not.toContain(waiting.billNumber);
  // and the same bill is in the All file, unpaid, with no amounts split yet
  const all = csvOf((await getExport(page, '/export/bills?view=all')).text);
  const unpaid = rowWhere(all, 'Bill', waiting.billNumber);
  expect(unpaid).toMatchObject({ Claimed: '23,600.00', 'Before GST': '', GST: '', 'Due on': '', 'Paid on': '' });
});

test('T-RPT-030 · Bills export holds the screen\'s Vendor, Project and search', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const vc = await makeVendor(w, 'C', testId);
  const vi = await makeVendor(w, 'I', testId);
  const billC = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000), vendor: vc, order: await makeOrder(w, vc) });
  const billI1 = await fxBill(w, testId, { kind: 'I', taxable: RS(20_000), gst: RS(3_600), vendor: vi, order: await makeOrder(w, vi) });
  const billI2 = await fxBill(w, testId, { kind: 'I', taxable: RS(10_000), gst: RS(1_800), vendor: vi, order: await makeOrder(w, vi) });

  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, `/money/bills?view=all&vendor=${vi.id}&q=KB`);
  await expectNotThrottled(page);
  // the screen shows V-I's two bills and not V-C's
  const shown = page.locator('main table.lv-t tbody tr');
  await expect(shown.filter({ hasText: billI1.billNumber })).toHaveCount(1);
  await expect(shown.filter({ hasText: billI2.billNumber })).toHaveCount(1);
  await expect(shown.filter({ hasText: billC.billNumber })).toHaveCount(0);
  const link = toolbarExport(page);
  const href = (await link.getAttribute('href')) ?? '';
  const { text } = await downloadVia(page, link);
  const csv = csvOf(text);
  const numbers = csv.records.map((r) => r['Bill']);
  await bugAll(['CF-MNY-06', 'RPT-F-11'], {
    symptom: async () => {
      // the link carries the view only; the file holds every bill of the view, V-C's included
      expect(href).toBe('/export/bills?view=all');
      expect(numbers).toEqual(expect.arrayContaining([billC.billNumber, billI1.billNumber, billI2.billNumber]));
    },
    fixed: async () => {
      // exactly V-I's matching bills
      expect(numbers.slice().sort()).toEqual([billI1.billNumber, billI2.billNumber].sort());
      expect(new Set(csv.records.map((r) => r['Vendor']))).toEqual(new Set([vi.name]));
    },
  });
});

test('T-RPT-031 · A project\'s Bills export holds only that project', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const kor1 = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000), projectId: w.project.id });
  const kor2 = await fxBill(w, testId, { kind: 'I', taxable: RS(20_000), gst: RS(3_600), projectId: w.project2.id });

  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, `/projects/${w.project.id}/bills?view=all`);
  await expectNotThrottled(page);
  const shown = page.locator('main table.lv-t tbody tr');
  await expect(shown.filter({ hasText: kor1.billNumber })).toHaveCount(1);
  await expect(shown.filter({ hasText: kor2.billNumber })).toHaveCount(0);
  const link = toolbarExport(page);
  const href = (await link.getAttribute('href')) ?? '';
  const { text } = await downloadVia(page, link);
  const csv = csvOf(text);
  const numbers = csv.records.map((r) => r['Bill']);
  await bugAll(['CF-MNY-05', 'RPT-F-11'], {
    symptom: async () => {
      // the link carries the project, and the spec ignores it: the firm's bills
      expect(href).toBe(`/export/bills?view=all&project=${w.project.id}`);
      expect(numbers).toEqual(expect.arrayContaining([kor1.billNumber, kor2.billNumber]));
    },
    fixed: async () => {
      expect(numbers).toContain(kor1.billNumber);
      expect(numbers).not.toContain(kor2.billNumber);
      // every row of the file is on one of KOR-01's orders
      const mine = new Set(await ordersOf(w.tenant.id, w.project.id));
      for (const r of csv.records) expect(mine.has(r['Order'] ?? ''), `${r['Bill'] ?? ''} is on ${r['Order'] ?? ''}`).toBe(true);
      // a project the export cannot read is refused, never widened to the firm's bills
      const bad = await getExport(page, '/export/bills?view=all&project=not-a-project');
      expect(bad.status).toBe(400);
      expect(bad.text).toContain('That is not a project this export can be narrowed to.');
    },
  });
});


/** The numbers of the orders a project holds in this tenant, as the database has them. */
async function ordersOf(tenantId: string, projectId: string): Promise<string[]> {
  const rows = await db.many(`SELECT number FROM procurement.purchase_orders WHERE tenant_id = $1 AND project_id = $2`, [tenantId, projectId]);
  return rows.map((r) => String(r['number']));
}
