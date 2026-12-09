import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { db } from '../support/db';
import { approvedOrder, createdDays, L2, L3, F_L23, poRow, setVendorStatus } from '../orders/_helpers';
import {
  BHITARANG,
  PROVISION,
  WIDE,
  allPages,
  asApi,
  csvMoney,
  csvOf,
  downloadVia,
  expectCsvHeaders,
  expectScopedName,
  expectDayCell,
  expectNotThrottled,
  getExport,
  kebabExport,
  makeVendor,
  open,
  qty,
  rowWhere,
  todayIST,
  toolbarExport,
  uniqueName,
  userOf,
  world,
} from './_helpers';

/**
 * T-RPT-024 to -028 and -045: the Leads, Projects, Orders, Vendors and Stock exports (OUT-007 to OUT-010, OUT-017).
 *
 * Plan deviations: -024, -025, -026 and -045 read the seeded Bhitarang tenant (plan: FX-SEED) and compare the file
 * with the read behind the screen, so nothing is written. The enum cells these files print raw (a lead's stage and
 * next step, a project's state, health and margin status, a vendor's status) are what O-15 calls its Actual, so they
 * are asserted through it (or, inside another entry's branch, on `isOpen('O-15')`), never ungated. The filters the plan
 * sets are set through the address the screen's own filters write, and the screen's Export control is pressed.
 *
 * Plan deviations (roles): a test that is not about a role refusal signs in as a login that holds every module and
 * action its routes need. -027 signs in as a director, not the plan's proc or finance: the Orders file fills its Project
 * column from the project list (the `projects` module, which proc lacks) and needs `export_data` (which proc lacks).
 * -045 signs in as the seeded administrator, not proc, for the same reason (export_data); the seeded tenants have no
 * director login.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const LEAD_HEADER = ['Client', 'Stage', 'Estimated value', 'Probability %', 'Next step on', 'Next step', 'Closed on'];
const PROJECT_HEADER = ['Code', 'Project', 'Client', 'State', 'Health', 'Contract', 'Ordered so far', 'Margin at risk', 'Margin status'];

interface Lead {
  clientName: string;
  stage: string;
  estimatedValue: string;
  probabilityPct: number;
  nextFollowupOn: string | null;
  nextFollowupKind: string | null;
  closedOn: string | null;
}

const admin = BHITARANG?.admin.email ?? '';

test('T-RPT-024 · Leads export: columns, rows and filters', async ({ asUser }) => {
  const page = await asUser(admin);
  await page.setViewportSize(WIDE);
  await open(page, '/crm?stage=qualified');
  await expectNotThrottled(page);
  await expect(toolbarExport(page)).toHaveAttribute('href', '/export/leads?stage=qualified');
  const toolbar = await downloadVia(page, toolbarExport(page));
  // the kebab's Export is the same link
  const kebab = await kebabExport(page);
  await expect(kebab).toHaveAttribute('href', '/export/leads?stage=qualified');
  const viaKebab = await downloadVia(page, kebab);
  expect(viaKebab.text).toBe(toolbar.text);
  await expectScopedName(toolbar.file.suggestedName, 'leads', todayIST(), false);
  const csv = csvOf(toolbar.text);
  expect(csv.header).toEqual(LEAD_HEADER);

  const leads = await allPages<Lead>(asApi(admin), '/api/v1/projects/leads?stage=qualified');
  const all = await allPages<Lead>(asApi(admin), '/api/v1/projects/leads');
  // the seeded tenant holds nine leads, two of them qualified: the filter leaves seven out
  expect([all.length, leads.length]).toEqual([9, 2]);
  expect(csv.rows.length).toBe(2);
  // every column but the two the screen words differently, one row for one
  expect(csv.rows.map((r) => [r[0], r[2], r[3], r[4], r[6]])).toEqual(
    leads.map((l) => [l.clientName, csvMoney(l.estimatedValue), String(l.probabilityPct), l.nextFollowupOn ?? '', l.closedOn ?? '']),
  );
  await bug('O-15', {
    symptom: async () => {
      expect(csv.rows.map((r) => r[1])).toEqual(leads.map((l) => l.stage));
      expect(csv.rows.map((r) => r[5])).toEqual(leads.map((l) => l.nextFollowupKind ?? ''));
    },
    fixed: async () => {
      expect(new Set(csv.rows.map((r) => r[1]))).toEqual(new Set(['Qualified']));
      for (const r of csv.rows) expect(r[5], 'a next step in words').not.toMatch(/_/);
    },
  });
});

test('T-RPT-025 · Leads export from the pipeline board', async ({ asUser }) => {
  const page = await asUser(admin);
  await page.setViewportSize(WIDE);
  await open(page, '/crm/board');
  await expectNotThrottled(page);
  const item = await kebabExport(page);
  await expect(item).toHaveAttribute('href', '/export/leads');
  const { text } = await downloadVia(page, item);
  const csv = csvOf(text);
  expect(csv.header).toEqual(LEAD_HEADER);
  const leads = await allPages<Lead>(asApi(admin), '/api/v1/projects/leads');
  expect(csv.rows.length).toBe(leads.length);
  expect(csv.records.map((r) => r['Client'])).toEqual(leads.map((l) => l.clientName));
  expect(csv.records.map((r) => r['Estimated value'])).toEqual(leads.map((l) => csvMoney(l.estimatedValue)));
});

test('T-RPT-026 · Projects export: columns and the State filter', async ({ asUser }) => {
  const page = await asUser(admin);
  await page.setViewportSize(WIDE);
  await open(page, '/projects?state=in_progress');
  await expectNotThrottled(page);
  await expect(toolbarExport(page)).toHaveAttribute('href', '/export/projects?state=in_progress');
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  expect(csv.header).toEqual(PROJECT_HEADER);

  type P = { id: string; code: string; name: string; clientName: string; state: string; originalValue: string | null; contractValue: string | null };
  const who = asApi(admin);
  const listed = await allPages<P>(who, '/api/v1/projects?state=in_progress');
  const every = await allPages<P>(who, '/api/v1/projects');
  // the seeded tenant holds six projects, four of them in progress
  expect([every.length, listed.length]).toEqual([6, 4]);
  const roll = await who.get<{ items: Array<{ id: string; health: string; committed: string; margin: { atRisk: string | null; status: string } }> }>(`/api/v1/rollups/projects?ids=${listed.map((p) => p.id).join(',')}`);
  const figures = new Map((roll.body.items ?? []).map((r) => [r.id, r]));
  expect(csv.rows.map((r) => [r[0], r[1], r[2], r[5], r[6], r[7]])).toEqual(
    listed.map((p) => [p.code, p.name, p.clientName, p.contractValue === null ? '' : csvMoney(p.contractValue), csvMoney(figures.get(p.id)?.committed ?? ''), figures.get(p.id)?.margin.atRisk == null ? '' : csvMoney(figures.get(p.id)?.margin.atRisk ?? '')]),
  );
  // Contract is the column the list shows, what the contract is worth now: at least one of these has a variation in it
  // (ANU-01's CO-01), so this could not pass on the project's original figure.
  expect(listed.some((p) => p.contractValue !== p.originalValue), 'a listed project whose contract has moved').toBe(true);
  const first = listed[0];
  expect(csv.records[0]?.['Contract']).toBe(first?.contractValue == null ? '' : csvMoney(first.contractValue));
  // and a figure that did not come through the same reader: ANU-01 as seeded, ₹6,40,00,000.00 less CO-01's ₹18,500.00
  expect(csv.records.find((r) => r['Code'] === 'ANU-01')?.['Contract']).toBe(csvMoney('6398150000'));
  await bug('O-15', {
    symptom: async () => {
      expect(csv.rows.map((r) => [r[3], r[4], r[8]])).toEqual(listed.map((p) => [p.state, figures.get(p.id)?.health ?? '', figures.get(p.id)?.margin.status ?? '']));
    },
    fixed: async () => {
      expect(new Set(csv.rows.map((r) => r[3]))).toEqual(new Set(['In progress']));
      for (const r of csv.rows) expect(r[8], 'a margin status in words').not.toMatch(/[_-]/);
    },
  });
});

test('T-RPT-027 · Orders export: relabelled columns and the project scope', async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'C', testId);
  const mine = await approvedOrder(w.tenant, { vendorId: vendor.id, projectId: w.project.id, lines: [L2, L3] });
  const other = await approvedOrder(w.tenant, { vendorId: vendor.id, projectId: w.project2.id, lines: [L2] });

  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, `/projects/${w.project.id}/orders`);
  await expectNotThrottled(page);
  const href = (await toolbarExport(page).getAttribute('href')) ?? '';
  expect(href).toBe(`/export/orders?project=${w.project.id}`);
  const before = todayIST();
  const { file, text } = await downloadVia(page, toolbarExport(page));
  await expectScopedName(file.suggestedName, 'purchase-orders', before, true);
  expectCsvHeaders(await getExport(page, href), 'purchase-orders', w.project.code);
  const csv = csvOf(text);
  // Taxable and Gross are relabelled on the way out
  expect(csv.header).toEqual(['Number', 'Vendor', 'Project', 'State', 'Before GST', 'GST', 'Total', 'Raised on']);
  const numbers = csv.records.map((r) => r['Number']);
  expect(numbers).toContain(mine.number);
  expect(numbers).not.toContain(other.number);
  expect(new Set(csv.records.map((r) => r['Project']))).toEqual(new Set(['KOR-01']));
  const row = rowWhere(csv, 'Number', mine.number);
  const po = await poRow(w.tenant, mine.id);
  expect({ vendor: row['Vendor'], before: row['Before GST'], gst: row['GST'], total: row['Total'] }).toEqual({
    vendor: vendor.name,
    before: csvMoney(po.taxable),
    gst: csvMoney(po.gst),
    total: csvMoney(po.gross),
  });
  // the database's paise are the plan's figures for lines L2 and L3
  expect([po.taxable, po.gst, po.gross]).toEqual([F_L23.taxable, F_L23.gst, F_L23.gross]);
  expect([row['Before GST'], row['GST'], row['Total']]).toEqual(['1,16,000.00', '20,880.00', '1,36,880.00']);
  await expectDayCell(row['Raised on'] ?? '', await createdDays(w.tenant, mine.id), 'Raised on');
});

test('T-RPT-028 · Vendors export honours search, sort and status', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const active = await makeVendor(w, 'C', testId, { name: uniqueName('Kaveri Buildcon Pvt Ltd', testId) });
  const inactive = await makeVendor(w, 'I', testId, { name: uniqueName('Kaveri Interiors Works', testId) });
  const unrelated = await makeVendor(w, 'N', testId);
  await setVendorStatus(asApi(userOf(w.tenant, 'admin')), inactive.id, 'inactive');

  const page = await asUser(userOf(w.tenant, 'admin'));
  await page.setViewportSize(WIDE);
  await open(page, `/vendors?status=active&q=Kaveri&sort=name:asc`);
  await expectNotThrottled(page);
  const shown = page.locator('main table.lv-t tbody tr');
  await expect(shown.filter({ hasText: active.name })).toHaveCount(1);
  await expect(shown.filter({ hasText: inactive.name })).toHaveCount(0);
  const href = (await toolbarExport(page).getAttribute('href')) ?? '';
  expect(href).toBe('/export/vendors?q=Kaveri&sort=name%3Aasc&status=active');
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  expect(csv.header).toEqual(['Code', 'Vendor', 'GSTIN', 'PAN', 'Status', 'Open orders', 'Open orders total', 'Agreed rates', 'Last ordered']);
  const names = csv.records.map((r) => r['Vendor']);
  // search and sort are honoured today
  expect(names).toContain(active.name);
  expect(names).not.toContain(unrelated.name);
  expect(names.every((n) => /Kaveri/i.test(n ?? ''))).toBe(true);
  // the list route sorts by name in the database's collation (then id), so the expected order is the database's own over
  // these rows, never a JS sort: '2' sorts before '·' here, and which vendors share the tenant would decide the rest
  const inDbOrder = await db.many(`SELECT name FROM procurement.vendors WHERE tenant_id = $1 AND name = ANY($2::text[]) ORDER BY name, id`, [w.tenant.id, names]);
  expect(names).toEqual(inDbOrder.map((r) => String(r['name'])));
  expect(rowWhere(csv, 'Vendor', active.name)).toMatchObject({ Code: active.code, GSTIN: active.gstin, PAN: active.pan ?? '', 'Open orders': '0', 'Open orders total': '0.00', 'Agreed rates': '0', 'Last ordered': '' });
  await bug('CF-RG-62', {
    symptom: async () => {
      // the link carries status=active and the file ignores it: the inactive vendor is in it
      expect(names).toContain(inactive.name);
      expect(rowWhere(csv, 'Vendor', inactive.name)['Status']).toBe(isOpen('O-15') ? 'inactive' : 'Inactive');
    },
    fixed: async () => {
      expect(names).not.toContain(inactive.name);
      expect(new Set(csv.records.map((r) => r['Status']))).toEqual(new Set([isOpen('O-15') ? 'active' : 'Active']));
    },
  });
  await bug('O-15', {
    // the status is the stored code
    symptom: async () => {
      expect(rowWhere(csv, 'Vendor', active.name)['Status']).toBe('active');
    },
    fixed: async () => {
      expect(rowWhere(csv, 'Vendor', active.name)['Status']).toBe('Active');
    },
  });
});

test('T-RPT-045 · Stock export honours site and search', async ({ asUser }) => {
  const admin = BHITARANG?.admin.email ?? '';
  const page = await asUser(admin);
  await page.setViewportSize(WIDE);
  await open(page, '/inventory?site=Site%20store&q=tile');
  await expectNotThrottled(page);
  const href = (await toolbarExport(page).getAttribute('href')) ?? '';
  expect(href).toBe('/export/stock?site=Site+store&q=tile');
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  expect(csv.header).toEqual(['Item', 'Warehouse', 'On hand', 'Unit', 'Reorder at', 'Level %', 'At the gate', 'Value']);
  type S = { name: string; warehouse: string; quantityMicros: string; uom: string; reorderLevel: string; levelPct: number | null; awaitingCheckInMicros: string; valuePaise: string };
  const rows = await allPages<S>(asApi(admin), '/api/v1/purchase-orders/stock?warehouse=Site%20store&q=tile');
  const unfiltered = await allPages<S>(asApi(admin), '/api/v1/purchase-orders/stock');
  // the seeded tenant holds nine balances; the site store's two tile items are what the filters leave
  expect(unfiltered.length).toBe(9);
  expect(rows.length, 'the seeded site store holds two items named tile').toBe(2);
  expect(csv.rows.length).toBe(2);
  expect(csv.rows).toEqual(
    rows.map((s) => [s.name, s.warehouse, qty(s.quantityMicros), s.uom, qty(s.reorderLevel), s.levelPct === null ? '' : String(s.levelPct), qty(s.awaitingCheckInMicros), csvMoney(s.valuePaise)]),
  );
  expect(new Set(csv.records.map((r) => r['Warehouse']))).toEqual(new Set(['Site store']));
  expect(csv.records.every((r) => /tile/i.test(r['Item'] ?? ''))).toBe(true);
});
