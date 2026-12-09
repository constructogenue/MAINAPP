import { bugAll } from '../money/_helpers';
import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { isoDate } from '../support/ids';
import {
  PROVISION,
  WIDE,
  csvOf,
  downloadVia,
  ensureBoq,
  expectNotThrottled,
  fxBill,
  inFy,
  getExport,
  makeOrder,
  makeVendor,
  open,
  pay,
  release,
  rowWhere,
  todayIST,
  toolbarExport,
  userOf,
  w1,
  world,
} from './_helpers';

/**
 * T-RPT-023, -032 to -036: the Payments and Retention exports (OUT-012, OUT-013, CTL-243, CTL-251, CTL-272) and who
 * may fetch an export at all.
 *
 * Plan deviations: the filters the plan sets (Vendor, Stage) are set through the address the screen's filters write,
 * then the screen's own Export control is pressed. The rate column is asserted through O-15 in both branches (it is
 * what that entry calls its Actual: "Rate (basis points)" 200 for 2%, 500 for 5%).
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const PAYMENT_HEADER = ['Voucher', 'Paid on', 'Paid to', 'PAN', 'Bill', 'Total', 'Before GST', 'GST', 'Section', 'Rate (basis points)', 'Tax deducted', 'Retention withheld', 'Net paid', 'Reference', 'Rates'];
const RETENTION_HEADER = ['Order', 'Vendor', 'Rate (basis points)', 'Withheld', 'Released', 'Held now', 'Stage'];

test('T-RPT-023 · A leading = in typed text is neutralised', async ({ asUser, testId }) => {
  const w = await world();
  const formula = '=HYPERLINK("http://x.example","y")';
  const bill = await fxBill(w, testId, { kind: 'C', taxable: '5000000', gst: '900000', vendorName: formula });
  const voucher = await pay(w, bill.id, todayIST());
  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, '/money/payments');
  await expectNotThrottled(page);
  const { text } = await downloadVia(page, toolbarExport(page));
  const row = rowWhere(csvOf(text), 'Voucher', voucher.number);
  // a spreadsheet would run it; the file holds it as text
  expect(row['Paid to']).toBe(`'${formula}`);
  expect(text).toContain(`"'=HYPERLINK(""http://x.example"",""y"")"`);
  expect(text).not.toContain(`,${formula},`);
});

test('T-RPT-032 · Payments export: every statutory column, to the paise (W1)', async ({ asUser, testId }) => {
  const w = await world();
  const { bill, voucher } = await w1(w, testId);
  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, '/money/payments');
  await expectNotThrottled(page);
  await expect(toolbarExport(page)).toHaveAttribute('href', '/export/payments');
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  await bug('O-15', {
    // "Rate (basis points)" 200 for 2%
    symptom: async () => {
      expect(csv.header).toEqual(PAYMENT_HEADER);
      expect(rowWhere(csv, 'Voucher', voucher.number)['Rate (basis points)']).toBe('200');
    },
    fixed: async () => {
      // O-15: the file's own header, exactly: the route renames Gross and Taxable value to Total and Before GST
      // (`export/[list]/route.ts` MONEY_WORDS), and the rate column is "Rate", written as a percentage
      expect(csv.header).toEqual(['Voucher', 'Paid on', 'Paid to', 'PAN', 'Bill', 'Total', 'Before GST', 'GST', 'Section', 'Rate', 'Tax deducted', 'Retention withheld', 'Net paid', 'Reference', 'Rates']);
      expect(rowWhere(csv, 'Voucher', voucher.number)['Rate']).toBe('2%');
    },
  });
  const row = rowWhere(csv, 'Voucher', voucher.number);
  const { Voucher, 'Paid on': paidOn, 'Paid to': paidTo, PAN, Bill, Total, 'Before GST': before, GST, Section, 'Tax deducted': tds, 'Retention withheld': retention, 'Net paid': net, Reference, Rates } = row;
  expect({ Voucher, paidOn, paidTo, PAN, Bill, Total, before, GST, Section, tds, retention, net, Reference, Rates }).toEqual({
    Voucher: voucher.number,
    paidOn: todayIST(),
    paidTo: bill.vendor.name,
    PAN: bill.vendor.pan,
    Bill: bill.billNumber,
    Total: '59,000.00',
    before: '50,000.00',
    GST: '9,000.00',
    Section: '194C',
    tds: '1,000.00',
    retention: '2,950.00',
    net: '55,050.00',
    Reference: 'UTR SBIN0001234567',
    Rates: 'provisional',
  });
  // net paid is a figure and not a deduction: no minus sign, as the screen's tile prints it (D-18)
  expect(net).not.toContain('-');
  expect(net).not.toContain('−');
});

test('T-RPT-033 · Payments export holds the Vendor filter', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const c = await w1(w, `${testId}`);
  const vi = await makeVendor(w, 'I', testId);
  const billI = await fxBill(w, testId, { kind: 'I', taxable: '2000000', gst: '360000', vendor: vi, order: await makeOrder(w, vi) });
  const voucherI = await pay(w, billI.id, todayIST());

  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, `/money/payments?vendor=${vi.id}`);
  await expectNotThrottled(page);
  const shown = page.locator('main table.lv-t tbody tr');
  await expect(shown.filter({ hasText: voucherI.number })).toHaveCount(1);
  await expect(shown.filter({ hasText: c.voucher.number })).toHaveCount(0);
  const href = (await toolbarExport(page).getAttribute('href')) ?? '';
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  const numbers = csv.records.map((r) => r['Voucher']);
  await bug('CF-MNY-06', {
    symptom: async () => {
      // the link carries no filter at all: the firm's vouchers
      expect(href).toBe('/export/payments');
      expect(numbers).toEqual(expect.arrayContaining([c.voucher.number, voucherI.number]));
    },
    fixed: async () => {
      expect(numbers).toEqual([voucherI.number]);
      expect(csv.records.map((r) => r['Paid to'])).toEqual([vi.name]);
    },
  });
});

/**
 * What each role holds of the modules these four exports read, from `DEFAULT_ROLES` (`packages/contracts/src/authz.ts:131-185`)
 * and the route table (`apps/web/lib/routes.ts`): the money exports need `payments`, the project list needs `projects`, and
 * the BOQ needs only the baseline `boq`. Sales holds none of payments or projects; proc holds payments but not projects;
 * site holds projects but not payments. None of the three holds `export_data`.
 */
const LACKS: Record<'sales' | 'proc' | 'site', readonly string[]> = { sales: ['payments', 'projects'], proc: ['projects'], site: ['payments'] };

test('T-RPT-034 · No export without export_data; PAN files especially', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const { voucher, bill } = await w1(w, testId);
  await ensureBoq(w, w.project);
  // the control runs as a director: it holds every module these exports read (the project list among them) and export_data
  const director = await asUser(userOf(w.tenant, 'director'));
  // `kept` is what a correct fix leaves in the file for a login that holds export_data; `leaks` is what it must not hand to
  // one that does not. The BOQ's cost rate is what CF-TST-03 removed, so its marker is CF-TST-03's only while that is open;
  // since, the file's Amount column stands in. The client document is still a CSV, so its type is asserted either way.
  const boqLeak = isOpen('CF-TST-03') ? 'Cost rate' : 'Amount';
  const routes = [
    { path: '/export/payments', name: 'payments', module: 'payments', kept: voucher.number, leaks: bill.vendor.pan ?? '' },
    { path: '/export/form-26q', name: 'form-26q', module: 'payments', kept: bill.vendor.pan ?? '', leaks: bill.vendor.pan ?? '' },
    { path: `/export/boq?projectId=${w.project.id}`, name: 'boq', module: 'boq', kept: 'Amount', leaks: boqLeak },
    { path: '/export/projects', name: 'projects', module: 'projects', kept: w.project.code, leaks: w.project.code },
  ] as const;
  for (const r of routes) {
    const served = await getExport(director, r.path);
    expect(served.status, `director, ${r.name}`).toBe(200);
    expect(served.headers.get('content-type'), `director, ${r.name}`).toBe('text/csv; charset=utf-8');
    expect(served.text, `director, ${r.name}`).toContain(r.kept);
  }

  for (const role of ['sales', 'proc', 'site'] as const) {
    const page = await asUser(userOf(w.tenant, role));
    for (const r of routes) {
      const served = await getExport(page, r.path);
      const who = `${role}, ${r.name}`;
      const refused = (): void => {
        expect(served.status, who).not.toBe(200);
        expect(served.headers.get('content-type') ?? '', who).not.toContain('text/csv');
        expect(served.text, who).not.toContain(r.leaks);
      };
      // Rule 24, per cell. CF-MNY-10 (export_data is checked nowhere), RPT-C-27 (the PAN files, whose fix names export_data on
      // every export) and RPT-B-1 (no route checks a role: `reaches()` is never called, and its fix refuses these reads too)
      // bear on the action; N-01 (module grants enforced by the sidebar alone) bears on the module. Today's 200 and the leaked
      // content hold only while all four are open. Once RPT-C-27 or RPT-B-1 closes, every cell is refused, exactly 403 (the
      // action's refusal). CF-MNY-10 alone changes nothing observable here (its fix may only remove "Export data" from the
      // roles editor), so with only it closed today's answer stands. With N-01 closed, a cell whose module the role lacks is
      // refused with exactly 403 or 404 (an export refuses with a plain status, and N-01's Expected and the module gate answer NOT
      // FOUND). The wording of any refusal waits for the fix.
      await bugAll(['CF-MNY-10', 'RPT-C-27', 'N-01', 'RPT-B-1'], {
        symptom: async () => {
          expect(served.status, who).toBe(200);
          expect(served.text, who).toContain(r.leaks);
        },
        fixed: async () => {
          if (!isOpen('RPT-C-27') || !isOpen('RPT-B-1')) {
            refused();
            // 403 (export_data is not held), or 404 for a module the role lacks: the module gate answers NOT FOUND
            // (`services/host/src/api/modules.ts:47-53,60`), N-01's Expected, and the export route passes the status on
            expect(LACKS[role].includes(r.module) ? [403, 404] : [403], who).toContain(served.status);
          } else if (!isOpen('N-01') && LACKS[role].includes(r.module)) {
            refused();
            // a module the role lacks is not found, as N-01's Expected and the module gate answer; or refused for the action
            expect([403, 404], who).toContain(served.status);
          } else {
            // nothing that changes this answer is closed: export_data is still checked nowhere and the role holds the module
            expect(served.status, who).toBe(200);
            expect(served.text, who).toContain(r.leaks);
          }
        },
      });
    }
  }
});

test('T-RPT-035 · Retention export: columns and figures', async ({ asUser, testId }) => {
  const w = await world();
  const { bill } = await w1(w, testId);
  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, '/retention');
  await expectNotThrottled(page);
  await expect(toolbarExport(page)).toHaveAttribute('href', '/export/retention');
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  await bug('O-15', {
    // "Rate (basis points)" 500 for 5%
    symptom: async () => {
      expect(csv.header).toEqual(RETENTION_HEADER);
      expect(rowWhere(csv, 'Order', bill.orderNumber)['Rate (basis points)']).toBe('500');
    },
    fixed: async () => {
      // O-15: the file's own header, exactly, with the rate as a percentage
      expect(csv.header).toEqual(['Order', 'Vendor', 'Rate', 'Withheld', 'Released', 'Held now', 'Stage']);
      expect(rowWhere(csv, 'Order', bill.orderNumber)['Rate']).toBe('5%');
    },
  });
  const row = rowWhere(csv, 'Order', bill.orderNumber);
  expect({ vendor: row['Vendor'], withheld: row['Withheld'], released: row['Released'], held: row['Held now'] }).toEqual({
    vendor: bill.vendor.name,
    withheld: '2,950.00',
    released: '0.00',
    held: '2,950.00',
  });
  await bug('O-15', {
    // the stage is the stored code
    symptom: async () => {
      expect(row['Stage']).toBe('held');
    },
    fixed: async () => {
      expect(row['Stage']).toBe('Held');
    },
  });
});

test('T-RPT-036 · Retention export holds the Stage filter', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const released = await w1(w, `${testId}`, inFy(isoDate(-3)));
  await release(w, released.holdingId, inFy(isoDate(-1)));
  const held = await w1(w, `${testId}`, inFy(isoDate(-3)));

  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, '/retention?stage=held');
  await expectNotThrottled(page);
  const shown = page.locator('main table.lv-t tbody tr');
  await expect(shown.filter({ hasText: held.bill.orderNumber })).toHaveCount(1);
  await expect(shown.filter({ hasText: released.bill.orderNumber })).toHaveCount(0);
  const href = (await toolbarExport(page).getAttribute('href')) ?? '';
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  const orders = csv.records.map((r) => r['Order']);
  await bug('CF-MNY-06', {
    symptom: async () => {
      expect(href).toBe('/export/retention');
      expect(orders).toEqual(expect.arrayContaining([held.bill.orderNumber, released.bill.orderNumber]));
      expect(rowWhere(csv, 'Order', released.bill.orderNumber)['Stage']?.toLowerCase()).toBe('released');
    },
    fixed: async () => {
      expect(orders).toContain(held.bill.orderNumber);
      expect(orders).not.toContain(released.bill.orderNumber);
      expect(new Set(csv.records.map((r) => (r['Stage'] ?? '').toLowerCase()))).toEqual(new Set(['held']));
    },
  });
});
