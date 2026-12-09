import { createHash } from 'node:crypto';
import { test, expect } from '../support/fixtures';
import { expectStatus, request } from '../support/api';
import { db, vendorVersion } from '../support/db';
import { COOKIE, ORIGIN, sessionFor } from '../support/env';
import { portalLogin, type Tenant } from '../support/tenants';
import { expectOwnBucket } from '../security/_helpers-b';
import {
  BANK,
  L2,
  acknowledgedBill,
  financialYear,
  keysOf,
  payBill,
  payTenantOf,
  paymentOfBill,
  setTds,
  todayIST,
  vaultDoc,
  CONTRACTS,
  DECLARATIONS,
  LIBRARY,
  PROVISION,
  VENDORS,
  addTrade,
  approvedL23,
  asApi,
  contractsNumbered,
  ductItem,
  editBody,
  expectApiNotThrottled,
  itemsOf,
  ownTenantOnce,
  ownVendor,
  plantBankAccount,
  recordContract,
  testAddress,
  userOf,
  vendorRow,
  type ContractRef,
  type VendorRef,
} from './_helpers';

/**
 * T-VEN-103 and T-VEN-104: what the vendor routes do across tenants, and what they never return.
 *
 * Tenant T makes every call; tenant U owns the vendor and the contract being reached for. U's rows are hashed before
 * and after, so a 404 cannot hide a write.
 */

const tenantOf = ownTenantOnce('vendors-api', ['admin', 'proc', 'finance', 'accountant'], async (t) => {
  await addTrade(t, 'HVAC');
});

const victim = (() => {
  let seeded: { vendor: VendorRef; contract: ContractRef } | null = null;
  const tenant = ownTenantOnce('vendors-api-victim', ['admin', 'proc'], async (u) => {
    await addTrade(u, 'HVAC');
    const vendor = await ownVendor(u, 'T-VEN-103', 'Victim Fabricators', { key: 'u' });
    const contract = await recordContract(u, vendor.id, 'RC-VICTIM-01', [ductItem()]);
    seeded = { vendor, contract };
  });
  return async (): Promise<{ u: Tenant; vendor: VendorRef; contract: ContractRef }> => {
    const u = await tenant();
    return { u, ...(seeded as { vendor: VendorRef; contract: ContractRef }) };
  };
})();

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
  await victim();
  await payTenantOf();
});

/** A hash of everything U holds about the vendor and its contract. */
async function fingerprint(u: Tenant, vendorId: string, contractId: string): Promise<string> {
  const rows = [
    await vendorRow(u, vendorId),
    await contractsNumbered(u, 'RC-VICTIM-01'),
    await itemsOf(u, contractId),
    (await db.many(`SELECT id::text AS id FROM procurement.transporter_declarations WHERE tenant_id = $1 AND vendor_id = $2`, [u.id, vendorId])).length,
  ];
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

test('T-VEN-103 · Another tenant\'s vendor and contracts are not found and not changed', async ({ testId }) => {
  const t = await tenantOf();
  const { u, vendor, contract } = await victim();
  const proc = asApi(userOf(t, 'proc'));
  // the role the plan allows for the tax and declaration writes, so a fix of RPT-B-1 cannot turn them into 403s
  const finance = asApi(userOf(t, 'finance'));
  await expectApiNotThrottled();
  // the per-test address is believed by the API (the server key is right): a refused call is charged to its own bucket
  await expectOwnBucket(testAddress());
  const before = await fingerprint(u, vendor.id, contract.id);
  const row = await vendorRow(u, vendor.id);
  const NOT_VENDOR = { status: 404, code: 'NOT_FOUND', message: 'No such vendor.' };
  const NOT_CONTRACT = { status: 404, code: 'NOT_FOUND', message: 'No such rate contract.' };
  const answer = async (call: Promise<{ status: number; body: unknown; text: string }>): Promise<{ status: number; code: string; message: string }> => {
    const r = await call;
    const body = r.body as { code?: string; message?: string };
    expect(r.text, 'a refusal leaks nothing of the other tenant').not.toContain(vendor.name);
    return { status: r.status, code: body.code ?? '', message: body.message ?? '' };
  };
  // every write carries a body that passes validation, so the refusal is the isolation and not a 400 for the body:
  // the vendor's own current version, a profile the contract accepts, and a trade code T's catalogue knows
  const own = await ownVendor(t, testId, 'Own Fabricators');
  const ownNumber = `RC-OWN-${testId}`;
  await recordContract(t, own.id, ownNumber, [ductItem()]);
  const otherId = '00000000-0000-4000-8000-000000000103';
  const contractBody = { number: 'RC-VICTIM-01', title: 'Taken over', status: 'active', items: [ductItem({ contractRate: '1' })] };
  const rows: Array<[string, Promise<{ status: number; code: string; message: string }>, typeof NOT_VENDOR]> = [
    ['get vendor', answer(proc.get(`${VENDORS}/${vendor.id}`)), NOT_VENDOR],
    ['update vendor', answer(proc.patch(`${VENDORS}/${vendor.id}`, editBody({ ...row, name: 'Taken over' }, { expectedVersion: row.version }))), NOT_VENDOR],
    ['delete vendor', answer(proc.del(`${VENDORS}/${vendor.id}`)), NOT_VENDOR],
    ['TDS profile', answer(finance.put(`${VENDORS}/${vendor.id}/tds-profile`, { expectedVersion: await vendorVersion(vendor.id), tdsSection: '194C', tdsPayeeClass: null, panInoperative: false, constitution: 'company' })), NOT_VENDOR],
    ['list declarations', answer(proc.get(DECLARATIONS(vendor.id))), NOT_VENDOR],
    ['record declaration', answer(finance.post(DECLARATIONS(vendor.id), { financialYear: '2026-27', declaredOn: '2026-04-15', goodsCarriageConfirmed: true, evidenceDocumentId: otherId })), NOT_VENDOR],
    ['get contract', answer(proc.get(`${CONTRACTS}/${contract.id}`)), NOT_CONTRACT],
    ['update contract', answer(proc.put(`${CONTRACTS}/${contract.id}`, contractBody)), NOT_CONTRACT],
    ['delete contract', answer(proc.del(`${CONTRACTS}/${contract.id}`)), NOT_CONTRACT],
  ];
  for (const [what, call, expected] of rows) expect(await call, what).toEqual(expected);
  // a vendor id that exists nowhere gets the same answers, word for word
  const nowhere = await Promise.all([
    answer(proc.get(`${VENDORS}/${otherId}`)),
    answer(proc.del(`${VENDORS}/${otherId}`)),
    answer(proc.get(`${CONTRACTS}/${otherId}`)),
  ]);
  expect(nowhere).toEqual([NOT_VENDOR, NOT_VENDOR, NOT_CONTRACT]);
  // the library of T does not carry U's contract either
  const lib = expectStatus(await proc.get<{ items: Array<{ contractNumber: string }>; count: number }>(`${LIBRARY}?limit=50`), 200, 'rate library');
  // T's own contract is listed (so the library is read and able to show a contract), and U's is not
  expect(lib.items.map((i) => i.contractNumber)).toContain(ownNumber);
  expect(lib.items.map((i) => i.contractNumber)).not.toContain('RC-VICTIM-01');
  // U's rows are what they were
  expect(await fingerprint(u, vendor.id, contract.id)).toBe(before);
});

test('T-VEN-104 · No vendor read carries a bank account', async ({ testId }) => {
  // a tenant a bill can be paid in, so the vendor has an order, a bill, a payment and a declaration for the reads to carry
  const t = await payTenantOf();
  const vendor = await ownVendor(t, testId, 'M/s. Himanil Air Systems Private Limited', { state: '29', holder: 'P' });
  const finance = asApi(userOf(t, 'finance'));
  await setTds(finance, vendor.id, { tdsSection: '194C', constitution: 'individual' });
  // the watch has to be able to move: a bank account is on file for the vendor, planted (no route writes one)
  await plantBankAccount(t, vendor.id);
  const stored = await db.value(`SELECT count(*)::int FROM procurement.vendor_bank_accounts WHERE tenant_id = $1 AND vendor_id = $2 AND account_number = $3 AND ifsc = $4`, [t.id, vendor.id, BANK.accountNumber, BANK.ifsc]);
  expect(stored).toBe(1);
  const evidence = await vaultDoc(t, vendor.id, `bank-watch-${vendor.code}.pdf`);
  const fy = financialYear(todayIST());
  const declared = expectStatus(
    await finance.post<{ id: string }>(DECLARATIONS(vendor.id), { financialYear: fy, declaredOn: `${fy.slice(0, 4)}-04-01`, goodsCarriageConfirmed: true, evidenceDocumentId: evidence.id }),
    201,
    'record the declaration',
  );
  const po = await approvedL23(t, vendor.id);
  const bill = await acknowledgedBill(t, vendor, { description: 'Gypsum partition', taxable: '5000000', gst: '900000', billNumber: `BW/${testId}/1` });
  const paid = await payBill(t, bill.id, `UTR ${testId}`);
  expect(paid.status, paid.text).toBe(201);
  const payment = await paymentOfBill(t, bill.id);
  const login = await portalLogin(t, 'vendor', vendor.id, `Bank watch ${vendor.code}`);
  const proc = asApi(userOf(t, 'proc'));
  const portal = asApi(login.email);
  await expectApiNotThrottled();
  // each read, and a string that read must carry because the planted record is behind it: a read that came back empty
  // would prove nothing about what it leaves out
  const reads: Array<[string, Promise<{ status: number; body: unknown; text: string }>, string]> = [
    ['getVendor', proc.get(`${VENDORS}/${vendor.id}`), vendor.code],
    ['listVendors', proc.get(`${VENDORS}?limit=200`), vendor.code],
    ['getVendor as finance', finance.get(`${VENDORS}/${vendor.id}`), vendor.code],
    ['portal orders', portal.get('/api/v1/portal/vendor/orders'), po.id],
    ['portal order lines', portal.get(`/api/v1/portal/vendor/orders/${po.id}/lines`), L2.description],
    ['portal payments', portal.get('/api/v1/portal/vendor/payments'), payment?.id ?? 'no payment'],
    ['portal bills', portal.get('/api/v1/portal/vendor/bills'), bill.id],
    ['declarations', finance.get(DECLARATIONS(vendor.id)), declared.id],
    ['order', proc.get(`/api/v1/purchase-orders/${po.id}`), po.number],
    // the export is the web app's, read as the signed-in accountant
    ['export', request(null, 'GET', `${ORIGIN.web}/export/vendors`, undefined, { headers: { cookie: `${COOKIE.web}=${await sessionFor(userOf(t, 'accountant'))}` } }), vendor.code],
    ['vendors page', request(null, 'GET', `${ORIGIN.web}/vendors?q=${encodeURIComponent(vendor.code)}`, undefined, { headers: { cookie: `${COOKIE.web}=${await sessionFor(userOf(t, 'proc'))}` } }), vendor.code],
  ];
  expect(payment).not.toBeNull();
  for (const [what, call, carries] of reads) {
    const res = await call;
    expect(res.status, `${what}: ${res.text.slice(0, 200)}`).toBe(200);
    expect(res.text, `${what} carries the planted record`).toContain(carries);
    expect(keysOf(res.body).filter((k) => /account|ifsc|bank/i.test(k)), `${what}: a field named like a bank detail`).toEqual([]);
    for (const secret of [BANK.accountNumber, BANK.ifsc, BANK.accountName, BANK.bankName]) expect(res.text, `${what}: ${secret}`).not.toContain(secret);
  }
});
