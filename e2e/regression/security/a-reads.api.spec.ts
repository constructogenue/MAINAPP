import { db, vendorVersion } from '../support/db';
import { todayIST } from '../support/ids';
import { bug, isOpen } from '../support/known-bugs';
import { clientLogin, expect, grantsOf, makeVendor, test, uploadDoc, worldMoney, worldVendor, type MoneyWorld, type Sec, type Who } from './_helpers-a';

/**
 * T-SEC-136 … T-SEC-158: the sensitive reads (plan 70, section (a)). Each is called by the role the module or
 * action belongs to, which must get the record, and by roles that do not hold it. While the report row is open
 * those roles get the same 200 with the same data; once it is fixed they get 403 FORBIDDEN and none of it.
 *
 * The tenant is the worker's `reads` tenant, which only the read and export rows use. The data is one vendor, one paid bill, one order with retention, one tax invoice and one stored document,
 * made once per worker (`worldMoney`), and every row looks for a value that only that record produces. Three rows add a record of their own, none of which any other row looks at: 148 a vendor
 * with a transporter declaration (a vendor of its own, so the world vendor's TDS profile that the TDS reads total stays as it was), 152 a pending invite and 154 a client login with its link.
 */

interface Read {
  readonly path: (m: MoneyWorld) => string;
  readonly allowed: Who;
  readonly refused: readonly Who[];
  /** A value in the answer that only this tenant's record can have put there. */
  readonly marker: (m: MoneyWorld) => string;
  readonly bugs: readonly string[];
  /**
   * A list newest first that other tests keep writing to (the audit log: every export adds a row, RPT-E-3), so the record
   * can be past its first page: the allowed caller's answer is followed page by page until it is found.
   */
  readonly pages?: boolean;
}

async function read(sec: Sec, r: Read): Promise<void> {
  const m = await worldMoney(sec);
  const path = r.path(m);
  const marker = r.marker(m);
  const ok = await sec.call(sec.cred(r.allowed), 'GET', path);
  expect(ok.status, `${r.allowed} GET ${path}: ${ok.text.slice(0, 300)}`).toBe(200);
  let seen = ok.text;
  let next = r.pages === true ? ((ok.body as { nextCursor?: string | null }).nextCursor ?? null) : null;
  for (let page = 1; page < 50 && !seen.includes(marker) && next !== null; page += 1) {
    const more = await sec.call(sec.cred(r.allowed), 'GET', `${path}${path.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(next)}`);
    expect(more.status, `${r.allowed} GET ${path}, page ${String(page + 1)}`).toBe(200);
    seen = more.text;
    next = (more.body as { nextCursor?: string | null }).nextCursor ?? null;
  }
  expect(seen, `${r.allowed}'s answer holds the record`).toContain(marker);
  for (const who of r.refused) {
    const res = await sec.call(sec.cred(who), 'GET', path);
    await bug(r.bugs, {
      symptom: async () => {
        expect(res.status, `${who} GET ${path} gets ${String(res.status)} today`).toBe(200);
        expect(res.text, `${who}'s answer carries the data`).toContain(marker);
      },
      fixed: async () => {
        expect(res.status, `${who} GET ${path}: ${res.text.slice(0, 200)}`).toBe(403);
        expect((res.body as { code?: string }).code).toBe('FORBIDDEN');
        expect(res.text, `${who}'s refusal carries none of the data`).not.toContain(marker);
      },
    });
  }
}

// 136 -------------------------------------------------------------------------
test('T-SEC-136 · GET /money/payments: the vendor PAN and every payment are readable only with the payments module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: () => '/api/v1/money/payments', allowed: 'admin', refused: ['site', 'sales', 'zero'], marker: (m) => m.vendorPan, bugs: ['RPT-C-27'] });
  // CF-MNY-08: one voucher by id (the payments pane's read) is the same data under the same grant
  await read(sec, { path: (m) => `/api/v1/money/payments/${m.paymentId}`, allowed: 'admin', refused: ['site', 'sales', 'zero'], marker: (m) => m.vendorPan, bugs: ['RPT-C-27'] });
});

// 137 -------------------------------------------------------------------------
test('T-SEC-137 · GET /money/tds/challan: TDS by section and vendor is readable only with the payments module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: () => '/api/v1/money/tds/challan', allowed: 'admin', refused: ['site', 'sales', 'zero'], marker: (m) => `"section":"194C","natureCode":"94C","payments":1,"amount":"${m.tdsAmount}"`, bugs: ['RPT-C-27'] });
});

// 138 -------------------------------------------------------------------------
test('T-SEC-138 · GET /money/tds/26q: deductee PANs and amounts are readable only with the payments module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: () => '/api/v1/money/tds/26q', allowed: 'admin', refused: ['site', 'sales', 'zero'], marker: (m) => m.vendorPan, bugs: ['RPT-C-27'] });
});

// 139 -------------------------------------------------------------------------
test('T-SEC-139 · GET /money/retention: the money withheld per vendor is readable only with the payments module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: () => '/api/v1/money/retention', allowed: 'admin', refused: ['site', 'sales', 'zero'], marker: (m) => m.poId, bugs: ['RPT-C-27'] });
  // CF-MNY-08: one holding by id (the retention pane's read), the same grant
  await read(sec, { path: (m) => `/api/v1/money/retention/${m.holdingId}`, allowed: 'admin', refused: ['site', 'sales', 'zero'], marker: (m) => m.poId, bugs: ['RPT-C-27'] });
});

// 140 -------------------------------------------------------------------------
test('T-SEC-140 · GET /money/by-month: money totals by month are readable only with the payments module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: () => '/api/v1/money/by-month', allowed: 'admin', refused: ['site', 'sales', 'zero'], marker: (m) => `"paidOut":"${m.netPaid}"`, bugs: ['RPT-C-27'] });
});

// 141 -------------------------------------------------------------------------
test('T-SEC-141 · GET /money/client-invoices: invoices and receipts are readable only with the client-billing module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: () => '/api/v1/money/client-invoices', allowed: 'admin', refused: ['narrow', 'zero'], marker: (m) => m.invoiceDescription, bugs: ['N-01'] });
  // CF-MNY-08: one invoice by id (the invoice pane's read), the same grant
  await read(sec, { path: (m) => `/api/v1/money/client-invoices/${m.invoiceId}`, allowed: 'admin', refused: ['narrow', 'zero'], marker: (m) => m.invoiceDescription, bugs: ['N-01'] });
});

// 142 -------------------------------------------------------------------------
test('T-SEC-142 · GET /money/client-invoices/ageing: receivables ageing is readable only with the client-billing module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: () => '/api/v1/money/client-invoices/ageing', allowed: 'admin', refused: ['narrow', 'zero'], marker: () => '"total":"11800000"', bugs: ['N-01'] });
});

// 143 -------------------------------------------------------------------------
test('T-SEC-143 · GET /purchase-orders/bills: vendor bills and their GST are readable only with the payments module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: () => '/api/v1/purchase-orders/bills', allowed: 'admin', refused: ['site', 'sales', 'zero'], marker: (m) => m.openBillNumber, bugs: ['RPT-C-27'] });
  // getBill (GET /purchase-orders/bills/:billId, grant `payments`): one bill by id is the same data and the same grant. The route audit
  // (T-SEC-134) lists mutating routes only, so its count of 152 does not move for a read
  await read(sec, { path: (m) => `/api/v1/purchase-orders/bills/${m.openBillId}`, allowed: 'admin', refused: ['site', 'sales', 'zero'], marker: (m) => m.openBillNumber, bugs: ['RPT-C-27'] });
});

// 144 -------------------------------------------------------------------------
test('T-SEC-144 · GET /purchase-orders/bills/ageing: payables ageing is readable only with the payments module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: () => '/api/v1/purchase-orders/bills/ageing', allowed: 'admin', refused: ['site', 'sales', 'zero'], marker: () => '"total":"59000000"', bugs: ['RPT-C-27'] });
});

// 145 -------------------------------------------------------------------------
test('T-SEC-145 · GET /purchase-orders/retention: retention holdings are readable only with the payments module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: () => '/api/v1/purchase-orders/retention', allowed: 'admin', refused: ['site', 'sales', 'zero'], marker: (m) => m.poId, bugs: ['RPT-C-27'] });
});

// 146 -------------------------------------------------------------------------
test('T-SEC-146 · GET /purchase-orders/vendors: vendor PAN, GSTIN and phone are readable only with the vendors module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: () => '/api/v1/purchase-orders/vendors', allowed: 'admin', refused: ['site', 'sales', 'designer', 'zero'], marker: (m) => m.vendorPan, bugs: ['RPT-C-27'] });
});

// 147 -------------------------------------------------------------------------
test('T-SEC-147 · GET /purchase-orders/vendors/:vendorId: PAN, bank account and TDS profile are readable only with the vendors module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: (m) => `/api/v1/purchase-orders/vendors/${m.vendorId}`, allowed: 'admin', refused: ['site', 'sales', 'designer', 'zero'], marker: (m) => m.vendorPan, bugs: ['RPT-C-27'] });
});

// 148 -------------------------------------------------------------------------
test('T-SEC-148 · GET /purchase-orders/vendors/:vendorId/transporter-declarations: declarations with PAN are readable only with the vendors module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  // a vendor of its own with a declaration (constitution individual), so there is something to read and the world vendor's TDS profile stays as the TDS reads need it
  const vendor = await makeVendor(sec);
  const vendorId = String(vendor['id']);
  const vendorPan = String((await db.one('SELECT pan FROM procurement.vendors WHERE id = $1', [vendorId]))['pan']);
  await sec.must('accountant', 'PUT', `/api/v1/purchase-orders/vendors/${vendorId}/tds-profile`, { expectedVersion: await vendorVersion(vendorId), tdsSection: '194C', tdsPayeeClass: null, panInoperative: false, constitution: 'individual' }, [200, 201], 'tds profile');
  const evidence = await uploadDoc(sec, { entityType: 'vendor', entityId: vendorId });
  await sec.must('accountant', 'POST', `/api/v1/purchase-orders/vendors/${vendorId}/transporter-declarations`, { financialYear: '2026-27', declaredOn: todayIST(), goodsCarriageConfirmed: true, evidenceDocumentId: evidence.id }, [200, 201], 'declaration');
  await read(sec, { path: () => `/api/v1/purchase-orders/vendors/${vendorId}/transporter-declarations`, allowed: 'admin', refused: ['site', 'sales', 'zero'], marker: () => vendorPan, bugs: ['RPT-C-27'] });
});

// 149 -------------------------------------------------------------------------
test('T-SEC-149 · GET /purchase-orders: order values are readable only with the purchase-orders module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  // CF-RG-101: finance holds no `purchase_orders` while it is open, so it is a refused caller. Once it is closed, finance's
  // grants decide: holding the module (the fix decided for the run) entitles it to the read, which it must then get; the
  // refusal stays asserted for designer, sales and zero, none of whom hold the module.
  const financeEntitled = !isOpen('CF-RG-101') && (await grantsOf(sec, 'finance')).modules.includes('purchase_orders');
  await read(sec, { path: () => '/api/v1/purchase-orders', allowed: 'admin', refused: financeEntitled ? ['designer', 'sales', 'zero'] : ['designer', 'sales', 'finance', 'zero'], marker: (m) => m.poNumber, bugs: ['N-01'] });
  if (financeEntitled) {
    const m = await worldMoney(sec);
    const res = await sec.call(sec.cred('finance'), 'GET', '/api/v1/purchase-orders');
    expect(res.status, `finance GET /purchase-orders: ${res.text.slice(0, 300)}`).toBe(200);
    expect(res.text, "finance's answer holds the record").toContain(m.poNumber);
  }
});

// 150 -------------------------------------------------------------------------
test('T-SEC-150 · GET /purchase-orders/:id: order lines and rates are readable only with the purchase-orders module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: (m) => `/api/v1/purchase-orders/${m.poId}`, allowed: 'admin', refused: ['designer', 'sales', 'zero'], marker: (m) => m.poNumber, bugs: ['N-01'] });
});

// 151 -------------------------------------------------------------------------
test('T-SEC-151 · GET /identity/principals: every principal\'s email, which is the local credential, is readable only with manage_users', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  const zero = sec.cred('zero');
  await read(sec, { path: () => '/api/v1/identity/principals', allowed: 'admin', refused: ['proc', 'sales', 'zero'], marker: () => zero, bugs: ['RPT-C-12'] });
});

// 152 -------------------------------------------------------------------------
test('T-SEC-152 · GET /identity/invites: pending invites with their roles are readable only with manage_users', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  const email = `pending.${sec.code('p', 20).toLowerCase()}@regress.example`;
  await sec.must('admin', 'POST', '/api/v1/identity/invites', { email, kind: 'staff', roles: ['sales'], displayName: 'Pending salesperson' }, 201, 'invite');
  await read(sec, { path: () => '/api/v1/identity/invites', allowed: 'admin', refused: ['proc', 'sales', 'zero'], marker: () => email, bugs: ['RPT-C-12'] });
});

// 153 -------------------------------------------------------------------------
test('T-SEC-153 · GET /settings/people: the staff directory with emails is readable only with manage_users', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  const zero = sec.cred('zero');
  await read(sec, { path: () => '/api/v1/settings/people', allowed: 'admin', refused: ['proc', 'sales', 'zero'], marker: () => zero, bugs: ['RPT-C-12'] });
});

// 154 -------------------------------------------------------------------------
test('T-SEC-154 · GET /settings/client-accounts: client logins and their projects are readable only with manage_users', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  const client = await clientLogin(sec, (await worldMoney(sec)).projectId);
  await read(sec, { path: () => '/api/v1/settings/client-accounts', allowed: 'admin', refused: ['proc', 'sales', 'zero'], marker: () => client, bugs: ['RPT-C-12'] });
});

// 155 -------------------------------------------------------------------------
test('T-SEC-155 · GET /settings/vendor-accounts: vendor logins and their vendors are readable only with manage_users', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  const vendor = await worldVendor(sec);
  await read(sec, { path: () => '/api/v1/settings/vendor-accounts', allowed: 'admin', refused: ['proc', 'sales', 'zero'], marker: () => vendor.login, bugs: ['RPT-C-12'] });
});

// 156 -------------------------------------------------------------------------
test('T-SEC-156 · GET /workflow/audit: who did what is readable only with manage_settings', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: () => '/api/v1/workflow/audit', allowed: 'admin', refused: ['proc', 'sales', 'zero'], marker: (m) => m.poId, bugs: ['N-01'], pages: true });
});

// 157 -------------------------------------------------------------------------
test('T-SEC-157 · GET /workflow/documents/:documentId/download: a stored document\'s presigned URL is readable only with the documents module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  await read(sec, { path: (m) => `/api/v1/workflow/documents/${m.documentId}/download`, allowed: 'admin', refused: ['narrow', 'zero'], marker: (m) => m.documentObjectKey, bugs: ['N-01'] });
});

// 158 -------------------------------------------------------------------------
test('T-SEC-158 · GET /rollups/projects: every project\'s budget and margin are readable only with the projects module', { tag: ['@bug'] }, async ({ secReads: sec }) => {
  // the module check is N-01's (closed with RPT-B-1's grant, `rollups/projects` needs Projects); RPT-C-13 is project
  // membership, a different rule with rows of its own
  await read(sec, { path: () => '/api/v1/rollups/projects', allowed: 'admin', refused: ['sales', 'designer', 'zero'], marker: (m) => m.projectCode, bugs: ['N-01'] });
});
