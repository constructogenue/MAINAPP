import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { bugAll } from '../money/_helpers';
import { gstin } from '../support/ids';
import {
  PROVISION,
  WIDE,
  cancelInvoice,
  csvOf,
  downloadVia,
  expectNotThrottled,
  open,
  raise,
  rowWhere,
  todayIST,
  toolbarExport,
  userOf,
  world,
} from './_helpers';

/**
 * T-RPT-041 to -043: the Client invoices export (`/export/client-invoices`, OUT-015, CTL-260, CTL-155).
 *
 * Plan deviations: the filters the plan sets (Project, State) are set through the address the screen's filters write,
 * and then the screen's own Export control is pressed. "Place of supply" is asserted through O-15 in both branches
 * (that entry's Actual is "Place of supply 27 with no state name"). The invoice's State column is not asserted: it is a
 * word the screen translates, and the plan's fixed state for it is not written down.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const HEADER = ['Invoice', 'Dated', 'Client', 'Client GSTIN', 'Project', 'Place of supply', 'Before GST', 'CGST', 'SGST', 'IGST', 'Round off', 'Total', 'Received', 'Due', 'Expected', 'Certified', 'State', 'Rates'];

test('T-RPT-041 · Client invoices export: every GST head to the paise (W6, W7)', async ({ asUser, testId }) => {
  const w = await world();
  const clientGstin = gstin(`client:${testId}`, '27');
  const w6 = await raise(w, { taxable: '1000050', state: '27', clientGstin, description: `${testId} W6` });
  const w7 = await raise(w, { taxable: '1000050', state: '29', clientGstin: gstin(`client29:${testId}`, '29'), description: `${testId} W7` });

  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, '/money/client-billing');
  await expectNotThrottled(page);
  await expect(toolbarExport(page)).toHaveAttribute('href', '/export/client-invoices');
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  expect(csv.header).toEqual(HEADER);

  const six = rowWhere(csv, 'Invoice', w6.number);
  expect({
    dated: six['Dated'], client: six['Client'], gstin: six['Client GSTIN'], project: six['Project'], before: six['Before GST'], cgst: six['CGST'], sgst: six['SGST'], igst: six['IGST'],
    roundOff: six['Round off'], total: six['Total'], received: six['Received'], due: six['Due'], certified: six['Certified'], rates: six['Rates'],
  }).toEqual({
    dated: todayIST(), client: 'Nilgiri Tech Pvt Ltd', gstin: clientGstin, project: 'KOR-01', before: '10,000.50', cgst: '900.05', sgst: '900.05', igst: '0.00',
    roundOff: '0.40', total: '11,801.00', received: '0.00', due: '11,801.00', certified: '', rates: 'provisional',
  });
  const seven = rowWhere(csv, 'Invoice', w7.number);
  expect({ before: seven['Before GST'], cgst: seven['CGST'], sgst: seven['SGST'], igst: seven['IGST'], roundOff: seven['Round off'], total: seven['Total'], rates: seven['Rates'] }).toEqual({
    before: '10,000.50', cgst: '0.00', sgst: '0.00', igst: '1,800.09', roundOff: '0.41', total: '11,801.00', rates: 'provisional',
  });
  await bug('O-15', {
    // the place of supply is the bare state code
    symptom: async () => {
      expect(six['Place of supply']).toBe('27');
      expect(seven['Place of supply']).toBe('29');
    },
    fixed: async () => {
      // the state's name beside or instead of its code
      expect(six['Place of supply']).toContain('Maharashtra');
      expect(seven['Place of supply']).toContain('Karnataka');
      expect(six['Place of supply']).not.toMatch(/^\d{2}$/);
      expect(seven['Place of supply']).not.toMatch(/^\d{2}$/);
    },
  });
});

test('T-RPT-042 · Client invoices export holds Project, State and search', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const issued1 = await raise(w, { taxable: '1000000', projectId: w.project.id, description: `${testId} KOR-01 issued` });
  const issued2 = await raise(w, { taxable: '2000000', projectId: w.project2.id, description: `${testId} KOR-02 issued` });
  const cancelled = await raise(w, { taxable: '3000000', projectId: w.project.id, description: `${testId} KOR-01 cancelled` });
  await cancelInvoice(w, cancelled.id, 'Raised against the wrong milestone');

  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, `/money/client-billing?project=${w.project.id}&state=issued`);
  await expectNotThrottled(page);
  const shown = page.locator('main table.lv-t tbody tr');
  await expect(shown.filter({ hasText: issued1.number })).toHaveCount(1);
  await expect(shown.filter({ hasText: issued2.number })).toHaveCount(0);
  await expect(shown.filter({ hasText: cancelled.number })).toHaveCount(0);
  const href = (await toolbarExport(page).getAttribute('href')) ?? '';
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  const numbers = csv.records.map((r) => r['Invoice']);
  await bugAll(['CF-MNY-06', 'RPT-F-11'], {
    symptom: async () => {
      // the link carries nothing: every invoice of every project, the cancelled one too
      expect(href).toBe('/export/client-invoices');
      expect(numbers).toEqual(expect.arrayContaining([issued1.number, issued2.number, cancelled.number]));
    },
    fixed: async () => {
      expect(numbers).toContain(issued1.number);
      expect(numbers).not.toContain(issued2.number);
      expect(numbers).not.toContain(cancelled.number);
      expect(new Set(csv.records.map((r) => r['Project']))).toEqual(new Set(['KOR-01']));
    },
  });
});

test('T-RPT-043 · A project\'s Client billing export holds only that project', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const mine = await raise(w, { taxable: '1000000', projectId: w.project.id, description: `${testId} KOR-01` });
  const other = await raise(w, { taxable: '2000000', projectId: w.project2.id, description: `${testId} KOR-02` });

  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, `/projects/${w.project.id}/client-billing`);
  await expectNotThrottled(page);
  const shown = page.locator('main table.lv-t tbody tr');
  await expect(shown.filter({ hasText: mine.number })).toHaveCount(1);
  await expect(shown.filter({ hasText: other.number })).toHaveCount(0);
  const href = (await toolbarExport(page).getAttribute('href')) ?? '';
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  const numbers = csv.records.map((r) => r['Invoice']);
  await bugAll(['CF-MNY-05', 'RPT-F-11'], {
    symptom: async () => {
      // the link carries nothing, and the file holds every client's invoices
      expect(href).toBe('/export/client-invoices');
      expect(numbers).toEqual(expect.arrayContaining([mine.number, other.number]));
      expect(rowWhere(csv, 'Invoice', other.number)['Client']).toBe('Sahyadri Labs Pvt Ltd');
    },
    fixed: async () => {
      expect(numbers).toContain(mine.number);
      expect(numbers).not.toContain(other.number);
      expect(new Set(csv.records.map((r) => r['Project']))).toEqual(new Set(['KOR-01']));
    },
  });
});
