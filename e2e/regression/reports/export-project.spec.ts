import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { db } from '../support/db';
import { expectStatus } from '../support/api';
import { parseCsv } from '../support/files';
import {
  BHITARANG,
  SAMARACHANA,
  WIDE,
  allPages,
  asApi,
  csvMoney,
  csvOf,
  downloadVia,
  exportButton,
  expectNotThrottled,
  expectScopedName,
  tableAt,
  inr,
  open,
  qty,
  todayIST,
} from './_helpers';

/**
 * T-RPT-055 to -057: the BOQ and Variations exports (OUT-021, OUT-022, CTL-106, CTL-118, CTL-098).
 *
 * Plan deviations: all three read the seeded tenants (FX-SEED) and write nothing. -055 asserts the file's figures and
 * rows; the cost-rate column is not part of what it asserts, because that column is what CF-TST-03 calls the defect
 * (-056 asserts it through that bug). The variation's State is asserted through O-15, and its Decided on through
 * O-14, in both branches.
 */

const BOQ_HEADER = ['Section', 'Item', 'Description', 'Unit', 'Quantity', 'Rate', 'Cost rate', 'Amount'];

/** `1,000.00` → paise. Test arithmetic on a file's cell, never a product figure. */
const paiseOf = (cell: string): bigint => BigInt(cell.replace(/[,.]/g, ''));

async function projectOf(admin: string, code: string): Promise<{ id: string; code: string; name: string; clientName: string }> {
  const projects = await allPages<{ id: string; code: string; name: string; clientName: string }>(asApi(admin), '/api/v1/projects');
  const found = projects.find((p) => p.code === code);
  if (found === undefined) throw new Error(`the seeded tenant has no project ${code}`);
  return found;
}

test('T-RPT-055 · BOQ export: every line, quantity × rate = amount, and the total matches the screen', async ({ asUser }) => {
  const admin = SAMARACHANA?.admin.email ?? '';
  const suk = await projectOf(admin, 'SUK-01');
  const page = await asUser(admin);
  await page.setViewportSize(WIDE);
  await open(page, `/projects/${suk.id}/boq`);
  await expectNotThrottled(page);
  const link = exportButton(page);
  await expect(link).toHaveAttribute('href', `/export/boq?projectId=${suk.id}`);
  const { file, text } = await downloadVia(page, link);
  // named `boq-<day>.csv` (O-07's Actual, asserted by expectScopedName): the client document is still a CSV (CF-TST-03)
  await expectScopedName(file.suggestedName, 'boq', todayIST(), true);
  // The bare eight-column file is what CF-TST-03 calls the defect: its exact shape is asserted only while that is open.
  // Once it is closed the document has a letterhead, subtotals and a total, so its lines are found by Section and Item
  // (the format assumed: a text file whose item table keeps its Section and Item columns).
  const csv = isOpen('CF-TST-03') ? csvOf(text) : tableAt(text, 'Section');

  const stored = await db.many(
    `SELECT section, item_no, description, uom, quantity_micros::text AS q, rate::text AS rate FROM projects.boq_items
      WHERE tenant_id = (SELECT tenant_id FROM projects.projects WHERE id = $1) AND project_id = $1 ORDER BY section, item_no`,
    [suk.id],
  );
  expect(stored.length, 'SUK-01 has a BOQ').toBe(24);
  // one line per stored line: a subtotal or total row of the document has no item number
  expect(csv.records.filter((r) => (r['Item'] ?? '') !== '')).toHaveLength(stored.length);
  // one row per stored line, with the stored section, number, description, unit, quantity and rate
  // a subtotal or total row of a fixed document has no item number, so it is not a line
  const byKey = new Map(csv.records.filter((r) => (r['Item'] ?? '') !== '').map((r) => [`${r['Section'] ?? ''}|${r['Item'] ?? ''}`, r]));
  expect(byKey.size).toBe(stored.length);
  let total = 0n;
  for (const s of stored) {
    const row = byKey.get(`${String(s['section'])}|${String(s['item_no'])}`);
    expect(row, `line ${String(s['section'])} ${String(s['item_no'])}`).toBeDefined();
    expect({ description: row?.['Description'], unit: row?.['Unit'], quantity: row?.['Quantity'], rate: row?.['Rate'] }).toEqual({
      description: String(s['description']),
      unit: String(s['uom']),
      quantity: qty(String(s['q'])),
      rate: csvMoney(String(s['rate'])),
    });
    // quantity × rate = amount, to the paise (quantity is in millionths): half a paisa rounds up
    const amount = paiseOf(row?.['Amount'] ?? '');
    expect(amount, `amount of ${String(s['section'])} ${String(s['item_no'])}`).toBe((BigInt(String(s['q'])) * BigInt(String(s['rate'])) + 500_000n) / 1_000_000n);
    total += amount;
  }
  // the sum of Amount is the screen's Client value
  const clientValue = page.locator('main .stat').filter({ has: page.locator('.l', { hasText: 'Client value' }) }).locator('.v');
  await expect(clientValue).toHaveText(inr(String(total)));
  expect(inr(String(total))).toBe('₹4,67,82,494.50');
});

test('T-RPT-056 · BOQ export is a client document and hides the cost rate', { tag: ['@bug'] }, async ({ asUser }) => {
  const admin = BHITARANG?.admin.email ?? '';
  const anu = await projectOf(admin, 'ANU-01');
  const company = expectStatus(await asApi(admin).get<{ gstin: string | null; address: string }>('/api/v1/settings/company'), 200, 'company profile');
  expect(company.gstin, 'the seeded firm has a GSTIN').not.toBeNull();
  expect(company.address, 'and an address').not.toBe('');
  const page = await asUser(admin);
  await page.setViewportSize(WIDE);
  await open(page, `/projects/${anu.id}/boq`);
  await expectNotThrottled(page);
  const { text } = await downloadVia(page, exportButton(page));
  await bug('CF-TST-03', {
    symptom: async () => {
      // eight bare columns, the cost rate among them, and nothing of the firm or the client
      const csv = csvOf(text);
      expect(csv.header).toEqual(BOQ_HEADER);
      expect(csv.records.some((r) => (r['Cost rate'] ?? '') !== '')).toBe(true);
      expect(text).not.toContain('Bhitarang Interiors');
      expect(text).not.toContain(company.gstin ?? '');
      expect(text).not.toContain(anu.clientName);
    },
    // The fixed branch assumes the client document is still delivered as text (CSV, as the export route writes every list)
    // with the letterhead, the client, the date, the subtotals, the GST and the total as lines of it, found by their words.
    // If it becomes a PDF its words cannot be read here (see the PDF deviation in print.spec.ts), and this branch must be
    // re-based on what the document is made from.
    fixed: async () => {
      expect(text).not.toContain('Cost rate');
      expect(text).toContain('Bhitarang Interiors Private Limited');
      expect(text).toContain(company.gstin ?? '');
      expect(text).toContain(company.address);
      expect(text).toContain(anu.clientName);
      expect(text).toContain(anu.code);
      const lines = text.split(/\r?\n/);
      // the day it is dated, the project by name, and its reference
      expect(lines).toContain(`Dated,${todayIST()}`);
      expect(parseCsv(text).some((r) => r[0] === 'Project' && r[1] === anu.name), 'the project by name').toBe(true);
      expect(lines).toContain(`Reference,${anu.code}`);
      expect(text).toMatch(/sub-?total/i);
      // the GST line itself (not the GSTIN, not "Total before GST"), and the grand total: finance's figures on the BOQ's own
      // total, on the document's day, at the works-contract rate the seed loaded (scripts/seed-demo.mjs, Settings › Tax)
      const value = expectStatus(await asApi(admin).get<{ totals: { value: string } }>(`/api/v1/projects/${anu.id}/boq`), 200, 'the BOQ').totals.value;
      const estimate = expectStatus(
        await asApi(admin).get<{ status: string; rateBp: number; gst: string; total: string; provisional: boolean }>(`/api/v1/money/gst/estimate?taxable=${value}&on=${todayIST()}`),
        200,
        'the GST estimate',
      );
      expect(estimate.status, 'the seeded firm has its works-contract rate').toBe('present');
      const cell = (wire: string): string => (csvMoney(wire).includes(',') ? `"${csvMoney(wire)}"` : csvMoney(wire));
      expect(lines).toContain(`,,Total before GST,,,,${cell(value)}`);
      expect(lines).toContain(`,,GST at ${String(estimate.rateBp / 100)}%${estimate.provisional ? ' (provisional rate)' : ''},,,,${cell(estimate.gst)}`);
      expect(lines).toContain(`,,Grand total,,,,${cell(estimate.total)}`);
      expect(lines.some((l) => /total/i.test(l) && /\d[\d,]*\.\d{2}/.test(l)), 'a total line with a figure').toBe(true);
    },
  });
});

test('T-RPT-057 · Variations export', async ({ asUser }) => {
  const admin = BHITARANG?.admin.email ?? '';
  const anu = await projectOf(admin, 'ANU-01');
  const page = await asUser(admin);
  await page.setViewportSize(WIDE);
  await open(page, `/projects/${anu.id}/change-orders`);
  await expectNotThrottled(page);
  const link = exportButton(page);
  await expect(link).toHaveAttribute('href', `/export/variations?projectId=${anu.id}`);
  const { file, text } = await downloadVia(page, link);
  await expectScopedName(file.suggestedName, 'variations', todayIST(), true);
  const csv = csvOf(text);
  expect(csv.header).toEqual(['Number', 'Title', 'Cost impact', 'State', 'Decided on']);
  type Change = { number: string; title: string; costImpact: string; state: string; decidedAt: string | null };
  const listed = expectStatus(await asApi(admin).get<{ items: Change[] }>(`/api/v1/projects/${anu.id}/change-orders`), 200, 'change orders').items;
  // the seeded ANU-01 holds three variations: CO-01 approved by the client, CO-02 a draft, CO-03 sent and unsigned
  expect(listed.map((c) => c.number)).toEqual(['CO-01', 'CO-02', 'CO-03']);
  expect(csv.rows.map((r) => [r[0], r[1], r[2]])).toEqual(listed.map((c) => [c.number, c.title, csvMoney(c.costImpact)]));
  expect(listed.filter((c) => c.decidedAt !== null).map((c) => c.number)).toEqual(['CO-01']);
  await bug('O-15', {
    symptom: async () => {
      expect(csv.rows.map((r) => r[3])).toEqual(listed.map((c) => c.state));
    },
    fixed: async () => {
      for (const r of csv.rows) expect(r[3], 'a state in words').not.toMatch(/_/);
    },
  });
  // Decided on is the day of a UTC timestamp, until O-14 is fixed
  const ist = (stamp: string): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(stamp));
  for (const c of listed) {
    const cell = csv.records.find((r) => r['Number'] === c.number)?.['Decided on'];
    if (c.decidedAt === null) {
      expect(cell, `${c.number} is undecided`).toBe('');
      continue;
    }
    const stamp = c.decidedAt;
    await bug('O-14', {
      symptom: async () => {
        expect(cell).toBe(stamp.slice(0, 10));
      },
      fixed: async () => {
        expect(cell).toBe(ist(stamp));
      },
    });
  }
});
