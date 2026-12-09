import { randomUUID } from 'node:crypto';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { db, sqlFixture } from '../support/db';
import { expectStatus } from '../support/api';
import { ORIGIN } from '../support/env';
import { freshTenant } from '../support/tenants';
import { approvedOrder, chooseFilter, L2, principalId } from '../orders/_helpers';
import { clickNav } from '../auth/_helpers';
import {
  BHITARANG,
  PROVISION,
  WIDE,
  asApi,
  csvOf,
  daysOf,
  downloadVia,
  expectNotThrottled,
  expectPlain,
  getExport,
  makeVendor,
  open,
  ownWorld,
  rowWhere,
  todayIST,
  uniqueName,
  toolbarExport,
  userOf,
  w1,
  world,
} from './_helpers';

/**
 * T-RPT-067 to -073: dates, words, and the refusals of the export route itself (`export/[list]/route.ts`).
 *
 * Plan deviations: -067 signs in as the administrator for both files. The plan's proc does hold documents and
 * purchase_orders; what it lacks is export_data, so the export route would refuse it once that is enforced (CF-MNY-10),
 * and the file is what the row is about. Both rows plant what the API
 * cannot make, an order and a document created at 20:00 UTC yesterday (01:30 IST today), so the UTC and IST days
 * always differ. -068 reads the seeded Bhitarang tenant.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

/** A snake_case code a person would never read as a word: `proposal_shared`, `pending_approval`. */
const CODE = /^[a-z]+(_[a-z]+)+$/;

test('T-RPT-067 · Exported dates are IST dates', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'C', testId);
  const order = await approvedOrder(w.tenant, { vendorId: vendor.id, projectId: w.project.id, lines: [L2] });
  // 20:00 UTC of IST-yesterday is 01:30 IST today, whatever hour the run starts
  const evening = `(((now() AT TIME ZONE 'Asia/Kolkata')::date - 1)::timestamp + interval '20 hours') AT TIME ZONE 'UTC'`;
  await sqlFixture('no route back-dates an order, so a fixed 20:00 UTC instant makes its UTC and IST days differ (O-14)', w.tenant.id, `UPDATE procurement.purchase_orders SET created_at = ${evening} WHERE tenant_id = $1 AND id = $2::uuid`, [order.id]);
  const docName = `Evening ${testId}.pdf`;
  const docId = randomUUID();
  await sqlFixture(
    'the API cannot back-date a document, and the app role may insert but not update; a row made at 20:00 UTC fixes the UTC/IST disagreement of O-14',
    w.tenant.id,
    `INSERT INTO workflow.documents (tenant_id, id, entity_type, entity_id, file_name, content_type, size_bytes, checksum, object_key, uploaded_by, created_at)
     VALUES ($1::text::uuid, $2::uuid, 'project', $3, $4, 'application/pdf', 1000, $5, 'tenants/' || $1::text || '/documents/' || $2::text, $6::uuid, ${evening})`,
    [docId, w.project.id, docName, 'a'.repeat(64), await principalId(w.tenant, userOf(w.tenant, 'site'))],
  );
  const orderDays = await db.one(
    `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS utc, to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS ist FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`,
    [w.tenant.id, order.id],
  );
  const docDays = await daysOf('workflow.documents', 'created_at', w.tenant, docId);
  expect(orderDays['utc']).not.toBe(orderDays['ist']);
  expect(docDays.utc).not.toBe(docDays.ist);

  const page = await asUser(userOf(w.tenant, 'admin'));
  await page.setViewportSize(WIDE);
  await open(page, '/purchase-orders');
  await expectNotThrottled(page);
  const orders = csvOf((await downloadVia(page, toolbarExport(page))).text);
  await open(page, '/documents');
  const docs = csvOf((await downloadVia(page, toolbarExport(page))).text);
  const raised = rowWhere(orders, 'Number', order.number)['Raised on'];
  const registered = rowWhere(docs, 'File', docName)['Registered on'];
  await bug('O-14', {
    symptom: async () => {
      expect(raised).toBe(String(orderDays['utc']));
      expect(registered).toBe(docDays.utc);
    },
    fixed: async () => {
      expect(raised).toBe(String(orderDays['ist']));
      expect(registered).toBe(docDays.ist);
    },
  });

  // CF-MNY-12: a refusal that carries the server's own sentence. The route answers a project filter that is no project with
  // VALIDATION_FAILED and "That is not a project this export can be narrowed to." (`NOT_A_PROJECT`, export/lists.ts), which no
  // list page's own link ever carries (they draw only a real project), so the link is given that filter before it is pressed:
  // the press is a real click on a list page, which sends the Referer the route answers to
  await open(page, '/purchase-orders');
  await expectNotThrottled(page);
  await toolbarExport(page).evaluate((a) => a.setAttribute('href', '/export/documents?project=not-a-project'));
  const notice = page.locator('.notice').filter({ has: page.locator('strong.t', { hasText: 'The export did not leave' }) });
  const [refused] = await Promise.all([page.waitForResponse((r) => new URL(r.url()).pathname === '/export/documents'), toolbarExport(page).click()]);
  expect(refused.status()).toBe(303);
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText('That is not a project this export can be narrowed to.');
  await expect(notice).not.toContainText('The export was refused.');
  await expect(page).not.toHaveURL(/[?&]export=/);
  expect((await page.context().cookies()).map((c) => c.name)).not.toContain('__Host-cog_export_why');
  // the same list with other filters (a new query on the same path, by the page's own control) takes the notice away
  await chooseFilter(page, 'Status', 'draft');
  await expect(page).toHaveURL((u) => u.searchParams.get('state') === 'draft');
  await expect(page.locator('.notice').filter({ hasText: 'The export did not leave' })).toHaveCount(0);
});

test('T-RPT-068 · Exports use the screen\'s words, not internal codes', { tag: ['@bug'] }, async ({ asUser }) => {
  const admin = await asUser(BHITARANG?.admin.email ?? '');
  const leads = csvOf((await getExport(admin, '/export/leads')).text);
  const orders = csvOf((await getExport(admin, '/export/orders')).text);
  const payments = csvOf((await getExport(admin, '/export/payments')).text);
  const retention = csvOf((await getExport(admin, '/export/retention')).text);
  const invoices = csvOf((await getExport(admin, '/export/client-invoices')).text);
  // the seeded tenant holds nine leads, 25 orders (the 24 of its projects and the stores order its stock is received against,
  // J-05), six payments (five under a TDS section), two holdings and four invoices
  expect([leads.rows.length, orders.rows.length, payments.rows.length, retention.rows.length, invoices.rows.length]).toEqual([9, 25, 6, 2, 4]);
  /** The rate cells of a file: the column is found by name, and every row that has a rate has a cell in it. */
  const rate = (csv: typeof payments, rated: number): string[] => {
    const column = csv.header.find((h) => /rate/i.test(h) && h !== 'Rates');
    expect(column, 'a rate column').toBeDefined();
    const cells = csv.records.map((r) => r[column ?? ''] ?? '').filter((c) => c !== '');
    expect(cells.length, `the ${column ?? ''} column holds a cell for each rated row`).toBe(rated);
    return cells;
  };
  const sectioned = payments.records.filter((r) => (r['Section'] ?? '') !== '').length;
  expect(sectioned, 'five payments under a section, one of them (the transporter, nil) with no rate').toBe(5);
  await bug('O-15', {
    symptom: async () => {
      // raw enums, basis points and a bare state code
      expect(leads.records.map((r) => r['Stage']).some((c) => CODE.test(c ?? ''))).toBe(true);
      expect(orders.records.map((r) => r['State']).some((c) => c === 'pending_approval')).toBe(true);
      expect(payments.header).toContain('Rate (basis points)');
      expect(rate(payments, 4).every((c) => /^\d+$/.test(c))).toBe(true);
      expect(rate(retention, retention.records.length).every((c) => /^\d+$/.test(c))).toBe(true);
      expect(invoices.records.map((r) => r['Place of supply']).every((c) => /^\d{2}$/.test(c ?? ''))).toBe(true);
    },
    fixed: async () => {
      for (const csv of [leads, orders]) for (const r of csv.records) for (const c of [r['Stage'], r['State'], r['Next step']]) expect(c ?? '', 'a word, not a code').not.toMatch(CODE);
      expect(rate(payments, 4).every((c) => /^\d+(\.\d+)?%$/.test(c))).toBe(true);
      expect(rate(retention, retention.records.length).every((c) => /^\d+(\.\d+)?%$/.test(c))).toBe(true);
      expect(invoices.records.map((r) => r['Place of supply']).every((c) => /[A-Za-z]{4}/.test(c ?? '') && !/^\d{2}$/.test(c ?? ''))).toBe(true);
    },
  });
});

test('T-RPT-069 · An unknown export name is a plain 404', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'director'));
  expectPlain(await getExport(page, '/export/nope'), 404, 'There is no export by that name.');
  // a name that is on the object prototype is not an export either
  expectPlain(await getExport(page, '/export/constructor'), 404, 'There is no export by that name.');
});

test('T-RPT-070 · Export E5: the API down says so', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'director'), 'web', { dead: true });
  expectPlain(await getExport(page, '/export/bills'), 503, 'The API is not reachable, so nothing was exported.');
});

test('T-RPT-071 · Export signed out gives no file', async ({ request }) => {
  const res = await request.get(`${ORIGIN.web}/export/payments`, { maxRedirects: 0 });
  expect(res.status()).toBe(307);
  expect(res.headers()['location']).toMatch(/\/sign-in/);
  expect(res.headers()['content-type'] ?? '').not.toContain('text/csv');
  expect(res.headers()['content-disposition']).toBeUndefined();
  expect(await res.text()).not.toContain('Voucher');
});

test('T-RPT-072 · An export holds only the caller\'s tenant', async ({ asUser, testId }, testInfo) => {
  const a = await world();
  const b = await ownWorld(testInfo, ['admin', 'proc', 'finance']);
  const mine = await w1(a, testId);
  const theirs = await w1(b, testId, todayIST(), { vendorName: uniqueName('Other tenant vendor', testId) });
  const page = await asUser(userOf(a.tenant, 'director'));
  await open(page, '/money/payments');
  await expectNotThrottled(page);
  const { text } = await downloadVia(page, toolbarExport(page));
  const csv = csvOf(text);
  // voucher numbers restart in every tenant (PV/<year>/0001), so a row is identified by the voucher, the payee and the bill together
  const inDb = await db.many(
    `SELECT p.number, p.payee_name, b.bill_number FROM finance.vendor_payments p LEFT JOIN procurement.vendor_bills b ON b.tenant_id = p.tenant_id AND b.id = p.bill_id WHERE p.tenant_id = $1`,
    [a.tenant.id],
  );
  const own = inDb.map((r) => `${String(r['number'])}|${String(r['payee_name'])}|${String(r['bill_number'] ?? '')}`).sort();
  expect(csv.records.map((r) => `${r['Voucher'] ?? ''}|${r['Paid to'] ?? ''}|${r['Bill'] ?? ''}`).sort()).toEqual(own);
  expect(csv.records.map((r) => r['Bill'])).toContain(mine.bill.billNumber);
  expect(text).not.toContain(theirs.bill.billNumber);
  expect(text).not.toContain(theirs.bill.vendor.name);
  const inB = Number(await db.value(`SELECT count(*)::int FROM finance.vendor_payments WHERE tenant_id = $1`, [b.tenant.id]));
  expect(inB, 'the other tenant does hold a payment').toBe(1);
});

test('T-RPT-073 · Over 20,000 rows, the export asks to narrow', async ({ asUser }, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin']);
  const admin = userOf(tenant, 'admin');
  // the files are filed against a real project of this tenant, not against text made up for the purpose
  const project = expectStatus(await asApi(admin).post<{ id: string }>('/api/v1/projects', { code: 'BULK-01', name: 'Bulk file holder', clientName: 'Nilgiri Tech Pvt Ltd' }), 201, 'create the project');
  // sqlBulkDocuments(20001): one more than the cap, in one statement, as the tenant's own role
  await sqlFixture(
    'no route registers twenty thousand files at once; the export cap is only reachable with a bulk insert',
    tenant.id,
    `WITH n AS (SELECT g, gen_random_uuid() AS id FROM generate_series(1, 20001) g)
     INSERT INTO workflow.documents (tenant_id, id, entity_type, entity_id, file_name, content_type, size_bytes, checksum, object_key, uploaded_by)
     SELECT $1::text::uuid, n.id, 'project', $3, 'Bulk file ' || n.g || '.pdf', 'application/pdf', 1000, repeat('a', 64), 'tenants/' || $1::text || '/documents/' || n.id::text, $2::uuid FROM n`,
    [await principalId(tenant, admin), project.id],
  );
  expect(Number(await db.value(`SELECT count(*)::int FROM workflow.documents WHERE tenant_id = $1`, [tenant.id]))).toBe(20_001);
  const page = await asUser(admin);
  await page.setViewportSize(WIDE);
  const served = await getExport(page, '/export/documents');
  expectPlain(served, 413, 'This list holds more than 20000 rows. Narrow the filters and export again.');
  expect(served.headers.get('content-disposition')).toBeNull();

  // CF-MNY-12: pressed from the list, which sends a Referer, the refusal is said on the list and not as bare text: a 303 back to
  // the page with the code, which the shell draws once and takes out of the address. This one gives no sentence of the server's
  // own (the route clears the cookie, none is set), so the notice holds the sentence the code stands for
  const notice = page.locator('.notice').filter({ has: page.locator('strong.t', { hasText: 'The export did not leave' }) });
  const refusedWords = 'This list is too long to export in one file. Narrow the filters and export again.';
  const pressExport = async (): Promise<void> => {
    await open(page, '/documents');
    await expectNotThrottled(page);
    const [redirect] = await Promise.all([page.waitForResponse((r) => new URL(r.url()).pathname === '/export/documents'), toolbarExport(page).click()]);
    expect(redirect.status()).toBe(303);
    expect(redirect.headers()['location']).toBe('/documents?export=too-many');
    await expect(notice).toHaveCount(1);
    await expect(notice).toContainText(refusedWords);
    await expect(page).toHaveURL(`${ORIGIN.web}/documents`);
    await expect(page).not.toHaveURL(/[?&]export=/);
    expect((await page.context().cookies()).map((c) => c.name)).not.toContain('__Host-cog_export_why');
  };
  await pressExport();
  await page.reload();
  await expect(toolbarExport(page)).toBeVisible();
  await expect(page.locator('.notice').filter({ hasText: 'The export did not leave' })).toHaveCount(0);
  // and a client navigation to another page (a sidebar link) does not carry it along
  await pressExport();
  await clickNav(page, 'Money', 'Payments');
  await expect(page).toHaveURL(`${ORIGIN.web}/money/payments`);
  await expect(page.locator('.notice').filter({ hasText: 'The export did not leave' })).toHaveCount(0);
});
