import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { imp, measure, survey } from '../site/_helpers';
import { bugAll } from '../money/_helpers';
import {
  BHITARANG,
  PROVISION,
  SAMARACHANA,
  WIDE,
  allPages,
  as,
  asApi,
  csvMoney,
  csvOf,
  downloadVia,
  expectCsvHeaders,
  expectScopedName,
  expectNotThrottled,
  expectPlain,
  getExport,
  isoDate,
  open,
  qty,
  todayIST,
  toolbarExport,
  userOf,
  world,
} from './_helpers';

/**
 * T-RPT-044 and -051 to -054: the rate-analysis, daily-reports, imprest, measurements and site-survey exports
 * (OUT-016, OUT-019, OUT-020, CTL-212, CTL-153).
 *
 * Plan deviations: -044 and -051 read the seeded tenants and compare the file with the read behind the screen.
 * -044 and -051 sign in as the seeded administrator (the seeded tenants have no director login): -044 reads the
 * purchase orders, a module finance lacks (finance does hold `export_data`), and -051 would need a site login that is not seeded.
 * -052 to -054 sign in as a director, not the plan's site login: a director holds `export_data` and the site modules, and
 * site lacks `export_data`; the records they export are filed by the site login. The Site controls export buttons are named "Measurements" and "Imprest" on the screen.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

test('T-RPT-044 · Rate analysis export: reachable, and its file', { tag: ['@bug'] }, async ({ asUser }) => {
  const admin = BHITARANG?.admin.email ?? '';
  const page = await asUser(admin);
  await page.setViewportSize(WIDE);
  let offered = 0;
  for (const path of ['/vendors/rate-contracts', '/estimation']) {
    await open(page, path);
    await expectNotThrottled(page);
    offered += await page.locator('a[href^="/export/rates"]').count();
  }
  await bug('CF-RG-37', {
    symptom: async () => {
      expect(offered, 'no control on Agreed rates or Rate analysis links the export').toBe(0);
    },
    fixed: async () => {
      expect(offered, 'exactly one of the two screens offers the export').toBe(1);
    },
  });

  // the route itself works today, and its file is the deviations the screen reads
  type Deviation = { purchaseOrderNumber: string; vendorName: string; lineNo: number; description: string; tradeCode: string; contractedUnitRatePaise: string; actualUnitRatePaise: string; excessBp: number };
  const mep = await allPages<Deviation>(asApi(admin), '/api/v1/purchase-orders/rate-deviations?tradeCode=MEP');
  const every = await allPages<Deviation>(asApi(admin), '/api/v1/purchase-orders/rate-deviations');
  expect(mep.length, 'the seeded tenant has two lines above their rate, both MEP').toBe(2);
  expect(every.length).toBe(2);
  const served = await getExport(page, '/export/rates?trade=MEP');
  expectCsvHeaders(served, 'agreed-rates');
  const csv = csvOf(served.text);
  expect(csv.header).toEqual(['Order', 'Vendor', 'Line', 'Description', 'Trade', 'Agreed rate', 'Paid rate', 'Above agreed']);
  // T12: the percentage is not read through `formatBasisPoints`, which the product prints it with: the seeded order PO-RC-OVER-01
  // (₹10,987.00 against an agreed ₹9,876.00: 1,124 bp, the excess truncated) is a literal, and any other row is worked out here in
  // whole numbers, truncated to two places with a trailing ".00" dropped
  const aboveAgreed = (d: Deviation): string => {
    if (d.purchaseOrderNumber === 'PO-RC-OVER-01') return '11.24%';
    const bp = ((BigInt(d.actualUnitRatePaise) - BigInt(d.contractedUnitRatePaise)) * 10000n) / BigInt(d.contractedUnitRatePaise);
    const places = String(bp % 100n).padStart(2, '0').replace(/0+$/, '');
    return `${String(bp / 100n)}${places === '' ? '' : `.${places}`}%`;
  };
  expect(mep.map((d) => d.purchaseOrderNumber), 'the seeded over-rate order is one of the two').toContain('PO-RC-OVER-01');
  // the last column is a percentage, not basis points (no person's unit): the same words the Approvals screen prints
  expect(csv.rows).toEqual(
    mep.map((d) => [d.purchaseOrderNumber, d.vendorName, String(d.lineNo), d.description, d.tradeCode, csvMoney(d.contractedUnitRatePaise), csvMoney(d.actualUnitRatePaise), aboveAgreed(d)]),
  );
  // the trade filter is honoured: another trade has no deviations, so the file is its header alone
  const none = csvOf((await getExport(page, '/export/rates?trade=JOINERY')).text);
  expect(none.rows).toEqual([]);
});

test('T-RPT-051 · Daily reports export holds the Project filter', { tag: ['@bug'] }, async ({ asUser }) => {
  const admin = SAMARACHANA?.admin.email ?? '';
  const who = asApi(admin);
  const projects = await allPages<{ id: string; code: string }>(who, '/api/v1/projects');
  const suk = projects.find((p) => p.code === 'SUK-01');
  const mine = await allPages<{ projectId: string }>(who, `/api/v1/siteops/daily-reports?projectId=${suk?.id ?? ''}`);
  const firm = await allPages<{ projectId: string }>(who, '/api/v1/siteops/daily-reports');
  // the seeded tenant holds five reports on each of its four sites
  expect([mine.length, firm.length]).toEqual([5, 20]);

  const page = await asUser(admin);
  await page.setViewportSize(WIDE);
  await open(page, `/site-reports?project=${suk?.id ?? ''}`);
  await expectNotThrottled(page);
  const href = (await toolbarExport(page).getAttribute('href')) ?? '';
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  expect(csv.header).toEqual(['Day', 'Project', 'Filed', 'On site', 'Notes']);
  const codes = new Set(csv.records.map((r) => r['Project']));
  await bugAll(['CF-RG-66', 'RPT-F-11'], {
    symptom: async () => {
      // the link carries the screen's `project`, and the export reads `site`: every site's reports
      expect(href).toBe(`/export/site-reports?project=${suk?.id ?? ''}`);
      expect(csv.rows.length).toBe(firm.length);
      expect(codes.has('SUK-01') && codes.size > 1).toBe(true);
    },
    fixed: async () => {
      expect(csv.rows.length).toBe(mine.length);
      expect(codes).toEqual(new Set(['SUK-01']));
    },
  });
});

test('T-RPT-052 · Imprest export, and its refusal without a project', async ({ asUser, testId }) => {
  const w = await world();
  const reconciled = await imp(w.tenant, w.project.id, 'reconciled', { purpose: `Labour advance ${testId}` });
  const asked = await imp(w.tenant, w.project.id, 'requested', { purpose: `Cement and sand ${testId}`, requested: '1250000' });
  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, `/site-controls?projectId=${w.project.id}`);
  await expectNotThrottled(page);
  const link = page.getByRole('link', { name: 'Imprest', exact: true });
  await expect(link).toHaveAttribute('href', `/export/imprest?projectId=${w.project.id}`);
  const { file, text } = await downloadVia(page, link);
  await expectScopedName(file.suggestedName, 'imprest', todayIST(), true);
  const csv = csvOf(text);
  expect(csv.header).toEqual(['Purpose', 'Requested', 'Sanctioned', 'Reconciled', 'Status']);
  type Imprest = { purpose: string; amountRequested: string; amountSanctioned: string | null; amountReconciled: string | null; status: string };
  const listed = await allPages<Imprest>(asApi(userOf(w.tenant, 'director')), `/api/v1/siteops/imprest/${w.project.id}`);
  const cell = (v: string | null): string => (v === null ? '' : csvMoney(v));
  expect(csv.rows.map((r) => r.slice(0, 4))).toEqual(listed.map((i) => [i.purpose, cell(i.amountRequested), cell(i.amountSanctioned), cell(i.amountReconciled)]));
  const a = csv.records.find((r) => r['Purpose'] === reconciled.purpose);
  const b = csv.records.find((r) => r['Purpose'] === asked.purpose);
  expect({ ...a, Status: '' }).toEqual({ Purpose: reconciled.purpose, Requested: '40,000.00', Sanctioned: '35,000.00', Reconciled: '34,450.50', Status: '' });
  expect({ ...b, Status: '' }).toEqual({ Purpose: asked.purpose, Requested: '12,500.00', Sanctioned: '', Reconciled: '', Status: '' });
  await bug('O-15', {
    // the status is the stored code
    symptom: async () => {
      expect([a?.['Status'], b?.['Status']]).toEqual(['reconciled', 'requested']);
      expect(csv.rows.map((r) => r[4])).toEqual(listed.map((i) => i.status));
    },
    fixed: async () => {
      expect([a?.['Status'], b?.['Status']]).toEqual(['Reconciled', 'Requested']);
    },
  });

  // without a project there is nothing to export
  expectPlain(await getExport(page, '/export/imprest'), 400, 'This export needs the project it is for.');
  expectPlain(await getExport(page, '/export/imprest?projectId=not-a-project'), 400, 'This export needs the project it is for.');
});

test('T-RPT-053 · Measurements export', async ({ asUser, testId }) => {
  const w = await world();
  const site = as(w, 'site');
  await measure(site, w.project.id, { description: `Gypsum false ceiling ${testId}`, whole: 245, millionths: 375000, uom: 'sqm', location: 'Level 2, east wing', measuredOn: isoDate(-3) });
  await measure(site, w.project.id, { description: `Vitrified flooring ${testId}`, whole: 1200, millionths: 0, uom: 'sqft', measuredOn: isoDate(-2) });
  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, `/site-controls?projectId=${w.project.id}`);
  await expectNotThrottled(page);
  const link = page.getByRole('link', { name: 'Measurements', exact: true });
  await expect(link).toHaveAttribute('href', `/export/measurements?projectId=${w.project.id}`);
  const { file, text } = await downloadVia(page, link);
  await expectScopedName(file.suggestedName, 'measurements', todayIST(), true);
  const csv = csvOf(text);
  expect(csv.header).toEqual(['Measured on', 'Description', 'Location', 'Quantity', 'Unit', 'Signed by client', 'Signed by site']);
  type M = { measuredOn: string; description: string; location: string; measuredMicros: string; uom: string; signedByClient: string; signedBySite: string };
  const listed = await allPages<M>(asApi(userOf(w.tenant, 'director')), `/api/v1/siteops/measurements/${w.project.id}`);
  expect(csv.rows).toEqual(listed.map((m) => [m.measuredOn, m.description, m.location, qty(m.measuredMicros), m.uom, m.signedByClient, m.signedBySite]));
  const gypsum = csv.records.find((r) => r['Description'] === `Gypsum false ceiling ${testId}`);
  expect(gypsum).toMatchObject({ 'Measured on': isoDate(-3), Location: 'Level 2, east wing', Quantity: '245.375', Unit: 'sqm', 'Signed by client': 'Mr. R. Deshpande (client PMC)' });
  expect(csv.records.find((r) => r['Description'] === `Vitrified flooring ${testId}`)?.['Quantity']).toBe('1,200');
});

test('T-RPT-054 · Site surveys export', async ({ asUser, testId }) => {
  const w = await world();
  const when = isoDate(-5);
  await survey(as(w, 'site'), w.project.id, when, { floorNumber: `Level 2 ${testId}`, numFloors: 4, siteCondition: 'bare_shell', handoverOn: isoDate(40) });
  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  await open(page, `/projects/${w.project.id}/recce`);
  await expectNotThrottled(page);
  const link = page.locator('main').getByRole('link', { name: 'Export', exact: true });
  await expect(link).toHaveAttribute('href', `/export/recces?projectId=${w.project.id}`);
  const { file, text } = await downloadVia(page, link);
  await expectScopedName(file.suggestedName, 'site-surveys', todayIST(), true);
  const csv = csvOf(text);
  expect(csv.header).toEqual(['Surveyed on', 'Floor', 'Floors', 'Condition', 'Handover on', 'Status']);
  const row = csv.records.find((r) => r['Floor'] === `Level 2 ${testId}`);
  expect({ ...row, Condition: '', Status: (row?.['Status'] ?? '').toLowerCase() }).toEqual({ 'Surveyed on': when, Floor: `Level 2 ${testId}`, Floors: '4', Condition: '', 'Handover on': isoDate(40), Status: 'draft' });
  await bug('O-15', {
    // the survey's condition is its stored code
    symptom: async () => {
      expect(row?.['Condition']).toBe('bare_shell');
    },
    fixed: async () => {
      expect(row?.['Condition']).not.toMatch(/_/);
    },
  });
});
