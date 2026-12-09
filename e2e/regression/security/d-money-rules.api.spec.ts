import { api, acceptOrder } from '../support/api';
import { db, orderVersion, stagesVersion } from '../support/db';
import { attachSignedApproval } from '../support/evidence';
import { bug, isOpen } from '../support/known-bugs';
import { financialYear, gstinCheckChar, isoDate, pan, todayIST } from '../support/ids';
import {
  RS,
  ackedBillFor,
  boqLine,
  countWhere,
  expect,
  idOf,
  makeProject,
  makePo,
  makeStockItem,
  makeVendor,
  paymentOf,
  poLines,
  poVersion,
  setTds194c,
  test,
  uploadDoc,
  type Dsec,
  type Obj,
} from './_helpers-d';
import { pastBoqApproval, pastReview } from '../support/decisions';

/**
 * T-SEC-484 … 502: money and statutory rules at the API. Statutory figures are provisional until the CA signs them
 * off (ADR-0014); every figure asserted here is what the plan says today, and any disagreement is reported rather than
 * corrected. The 194C rows use the provisional rows loaded by `POST /settings/tax/statutory-values`: an individual or
 * HUF 1%, others 2%, a single payment over Rs 30,000 or a year over Rs 1,00,000 deducts.
 */

const approve = async (d: Dsec, poId: string) => d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/purchase-orders/${poId}/approve`, { expectedVersion: await orderVersion(poId) });
const stateOf = async (poId: string): Promise<string> => String(await db.value('SELECT state FROM procurement.purchase_orders WHERE id = $1', [poId]));
const pay = (d: Dsec, billId: string) => d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/money/bills/${billId}/pay`, { paidOn: todayIST(), reference: d.code('NEFT', 40) });

/** A vendor under 194C whose constitution is `constitution`, with a PAN of that holder type. */
async function tdsVendor(d: Dsec, constitution: 'individual' | 'company' | 'firm', holder: 'P' | 'C' | 'F' = 'P') {
  const vendor = await makeVendor(d, 'proc', { holder });
  await setTds194c(d, idOf(vendor), constitution);
  return vendor;
}

test('T-SEC-484 · Concurrent payments to one vendor both skip TDS (race)', { tag: ['@bug'] }, async ({ d }, testInfo) => {
  testInfo.setTimeout(testInfo.timeout + 300_000);
  // Each round: a fresh individual-class 194C vendor (1%), the annual aggregate Rs 1,00,000 (provisional, CA-06
  // unsettled), a Rs 60,000 prior (two bills of Rs 30,000, each under the Rs 30,000-exclusive single-payment threshold,
  // so nothing deducted), then two acknowledged bills of Rs 30,000 paid in parallel.
  // Mechanism (services/finance/src/domain/payment-tds.ts, `thresholdTest` 194C): paid one after the other, the first
  // sees 60,000 + 30,000 = 90,000, under the aggregate, and deducts 0; the second sees 120,000, over it, and deducts 1%
  // of 30,000 + the undeducted 90,000 = Rs 1,200 ('120000' paise). Raced, each reads only the 60,000 prior, each sees
  // 90,000 and deducts 0: the year's tax is never deducted. The sequential control must give '120000' exactly.
  const total = async (vendorId: string): Promise<string> =>
    String(await db.value('SELECT coalesce(sum(tds_amount), 0)::text FROM finance.vendor_payments WHERE vendor_id = $1', [vendorId]));
  const prepare = async () => {
    const vendor = await tdsVendor(d, 'individual');
    for (let i = 0; i < 2; i += 1) expect((await pay(d, (await ackedBillFor(d, idOf(vendor), 30_000)).id)).status).toBe(201);
    return vendor;
  };
  const control = await prepare();
  for (let i = 0; i < 2; i += 1) expect((await pay(d, (await ackedBillFor(d, idOf(control), 30_000)).id)).status).toBe(201);
  expect(await total(idOf(control)), 'one after the other the year deducts Rs 1,200').toBe('120000');
  // These two are not fenced, so a round whose calls happen not to overlap passes with or without the lock. This row
  // says what the amount comes to; T-MNY-083 holds them together, and is what proves the lock.
  const rounds: string[] = [];
  for (let round = 0; round < 5; round += 1) {
    const vendor = await prepare();
    const a = await ackedBillFor(d, idOf(vendor), 30_000);
    const b = await ackedBillFor(d, idOf(vendor), 30_000);
    const [x, y] = await Promise.all([pay(d, a.id), pay(d, b.id)]);
    expect([x.status, y.status].sort(), 'both payments are made').toEqual([201, 201]);
    rounds.push(await total(idOf(vendor)));
  }
  await bug('RPT-D-8', {
    symptom: async () => {
      expect(rounds, `in at least one round both payments deducted Rs 0: ${rounds.join(', ')}`).toContain('0');
    },
    fixed: async () => {
      expect(rounds, 'every round deducts what the sequential payments do').toEqual(rounds.map(() => '120000'));
    },
  });
});

test('T-SEC-485 · TDS aggregate is per vendor record, not per PAN', { tag: ['@bug'] }, async ({ d }) => {
  // Two vendor records under one PAN. Record 1 is paid Rs 90,000 and record 2 Rs 30,000 in bills that deduct nothing
  // (Rs 1,20,000 under one PAN, Rs 1,00,000 is the annual aggregate). Record 2's next Rs 30,000 payment takes its own
  // total to Rs 60,000 and the PAN's to Rs 1,50,000. (Plan deviation: the plan's Rs 60,000 bills are over the single
  // payment threshold and always deduct.) The aggregate is per PAN or per vendor record: CA-06 is unsettled, so the
  // fixed assertion (tds > 0) is today's reading, provisional until the CA answers.
  const sharedPan = pan(d.name('shared pan'), 'P');
  const record = async (n: number) => {
    const body = `29${sharedPan}1Z`;
    const made = await d.must<Obj & { id: string }>('proc', 'POST', '/api/v1/purchase-orders/vendors', { name: d.name(`PAN record ${String(n)}`), code: d.code('VEN', 32), gstin: `${body}${gstinCheckChar(body)}`, pan: sharedPan }, 201, 'vendor');
    await setTds194c(d, made.id, 'individual');
    return made.id;
  };
  const one = await record(1);
  if (!isOpen('D-02')) {
    // D-02 fixed: a second record under one PAN is refused, so there is no second record to aggregate (as T-MNY-082)
    const body = `29${sharedPan}1Z`;
    const again = await d.call<Obj>(d.cred('proc'), 'POST', '/api/v1/purchase-orders/vendors', { name: d.name('PAN record again'), code: d.code('VEN', 32), gstin: `${body}${gstinCheckChar(body)}`, pan: sharedPan });
    expect(again.status, again.text).toBe(409);
    return;
  }
  const two = await record(2);
  for (let i = 0; i < 3; i += 1) expect((await pay(d, (await ackedBillFor(d, one, 30_000)).id)).status).toBe(201);
  expect((await pay(d, (await ackedBillFor(d, two, 30_000)).id)).status).toBe(201);
  const last = await ackedBillFor(d, two, 30_000);
  expect((await pay(d, last.id)).status).toBe(201);
  const payment = await paymentOf(last.id);
  await bug('RPT-A-6', {
    symptom: async () => {
      expect(payment?.tds, 'nothing deducted: record 2 alone is under the aggregate').toBe('0');
      expect(payment?.reason).toBe('below_threshold');
    },
    fixed: async () => {
      expect(BigInt(payment?.tds ?? '0') > 0n, 'deducted on the PAN aggregate').toBe(true);
      expect(payment?.reason).toBe('deducted');
    },
  });
});

test('T-SEC-486 · A draft PO can be approved without being submitted', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d);
  const res = await approve(d, po.id);
  // the state half of RPT-D-3, fixed by CF-PO-02 (d054259); RPT-D-3 stays open for its version half
  await bug('CF-PO-02', {
    symptom: async () => {
      expect(res.status, `${res.text}; the order is ${await stateOf(po.id)} afterwards`).toBe(200);
      expect(await stateOf(po.id)).toBe('approved');
    },
    fixed: async () => {
      expect(res.status, res.text).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT', message: 'This order is not waiting for a decision.' });
      expect(await stateOf(po.id)).toBe('draft');
    },
  });
});

test('T-SEC-487 · A declined (cancelled) PO is revived by approve', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d, { state: 'pending' });
  await d.must('finance', 'POST', `/api/v1/purchase-orders/${po.id}/decline`, { remarks: 'Rate above the contract', expectedVersion: await orderVersion(po.id) }, 200, 'decline');
  expect(await stateOf(po.id), 'declined means cancelled').toBe('cancelled');
  const res = await approve(d, po.id);
  // the state half of RPT-D-3, fixed by CF-PO-02 (d054259); RPT-D-3 stays open for its version half
  await bug('CF-PO-02', {
    symptom: async () => {
      expect(res.status, `${res.text}; the order is ${await stateOf(po.id)} afterwards`).toBe(200);
      expect(await stateOf(po.id)).toBe('approved');
    },
    fixed: async () => {
      expect(res.status, res.text).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT', message: 'This order is not waiting for a decision.' });
      expect(await stateOf(po.id)).toBe('cancelled');
    },
  });
});

test('T-SEC-488 · A pending PO repriced mid-chain keeps its approvals', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d, { state: 'pending' });
  const version = await poVersion(po.id);
  const edit = await d.call<Obj>(d.cred('proc'), 'PATCH', `/api/v1/purchase-orders/${po.id}`, { number: po.number, vendorId: po.vendorId, lines: [{ ...poLines()[0], unitRate: RS(1000) }], expectedVersion: version });
  const res = await approve(d, po.id);
  const gross = String(await db.value('SELECT gross::text FROM procurement.purchase_orders WHERE id = $1', [po.id]));
  await bug('RPT-D-4', {
    symptom: async () => {
      expect(edit.status, edit.text).toBe(200);
      expect(res.status, res.text).toBe(200);
      expect(await stateOf(po.id)).toBe('approved');
      expect(gross, 'approved at the new price, 100 x Rs 1,000 + 18%').toBe(RS(118_000));
    },
    fixed: async () => {
      expect(edit.status, edit.text).toBe(200);
      expect(res.status, res.text).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT', message: 'This order is not waiting for a decision.' });
      expect(await stateOf(po.id)).toBe('draft');
      expect(await db.value('SELECT approval_stage FROM procurement.purchase_orders WHERE id = $1', [po.id])).toBeNull();
    },
  });
});

test('T-SEC-489 · An approved PO edited with the same vendor and gross is not re-approved', { tag: ['@bug'] }, async ({ d }) => {
  const lines = (a: [number, string], b: [number, string]): Obj[] => [
    { description: 'Gypsum board', hsnSac: '6809', quantityWhole: a[0], quantityMillionths: 0, unitRate: a[1], gstRate: 1800 },
    { description: 'Cove light', hsnSac: '9405', quantityWhole: b[0], quantityMillionths: 0, unitRate: b[1], gstRate: 1800 },
  ];
  const po = await makePo(d, { state: 'approved', lines: lines([10, RS(200)], [20, RS(100)]) });
  const grossBefore = String(await db.value('SELECT gross::text FROM procurement.purchase_orders WHERE id = $1', [po.id]));
  const res = await d.call<Obj>(d.cred('proc'), 'PATCH', `/api/v1/purchase-orders/${po.id}`, { number: po.number, vendorId: po.vendorId, lines: lines([20, RS(100)], [10, RS(200)]), expectedVersion: await poVersion(po.id) });
  expect(String(await db.value('SELECT gross::text FROM procurement.purchase_orders WHERE id = $1', [po.id])), 'the gross is unchanged').toBe(grossBefore);
  await bug('RPT-D-4', {
    symptom: async () => {
      expect(res.status, res.text).toBe(200);
      expect(await stateOf(po.id), 'stays approved').toBe('approved');
    },
    fixed: async () => {
      expect(res.status, res.text).toBe(200);
      expect(await stateOf(po.id)).toBe('draft');
    },
  });
});

test('T-SEC-490 · A vendor bills a cancelled PO', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d, { state: 'pending', vendorId: d.world.vendorId });
  await d.must('finance', 'POST', `/api/v1/purchase-orders/${po.id}/decline`, { remarks: 'Rate above the contract', expectedVersion: await orderVersion(po.id) }, 200, 'decline');
  const res = await d.call<Obj>(d.world.vendorLogin, 'POST', '/api/v1/portal/vendor/bills', { purchaseOrderId: po.id, billNumber: d.code('BILL', 30), amountClaimed: RS(100_300), narrative: 'Running bill 1' });
  await bug(['RPT-F-6', 'CF-PTL-03'], {
    symptom: async () => {
      expect(res.status, res.text).toBe(201);
      expect(await countWhere('procurement.vendor_bills', 'purchase_order_id', po.id), 'the bill is in the staff list').toBe('1');
    },
    fixed: async () => {
      // the refusal's message is not defined yet (the product does not refuse): status and code are the contract's
      expect(res.status, res.text).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT' });
      expect(await countWhere('procurement.vendor_bills', 'purchase_order_id', po.id)).toBe('0');
    },
  });
});

test('T-SEC-491 · A vendor bills above the PO value, cumulatively', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d, { state: 'approved', vendorId: d.world.vendorId, lines: [{ description: 'Gypsum board', hsnSac: '6809', quantityWhole: 100, quantityMillionths: 0, unitRate: RS(1000), gstRate: 1800 }] });
  expect(String(await db.value('SELECT gross::text FROM procurement.purchase_orders WHERE id = $1', [po.id])), 'the order is Rs 1,18,000').toBe(RS(118_000));
  await acceptOrder(d.world.vendorLogin, po.id);
  const submit = () => d.call<Obj>(d.world.vendorLogin, 'POST', '/api/v1/portal/vendor/bills', { purchaseOrderId: po.id, billNumber: d.code('BILL', 30), amountClaimed: RS(100_000), narrative: 'Running bill' });
  const first = await submit();
  const second = await submit();
  const paid: number[] = [];
  if (second.status === 201) {
    for (const b of [first, second]) {
      const id = String(b.body['id']);
      await d.must('finance', 'POST', `/api/v1/purchase-orders/bills/${id}/acknowledge`, { taxableAmount: '8474576', gstAmount: '1525424', dueOn: isoDate(15) }, [200, 201], 'acknowledge');
      paid.push((await pay(d, id)).status);
    }
  }
  await bug(['RPT-F-6', 'J-06'], {
    symptom: async () => {
      expect([first.status, second.status]).toEqual([201, 201]);
      expect(paid, 'both are paid').toEqual([201, 201]);
      expect(await countWhere('finance.vendor_payments', 'purchase_order_id', po.id)).toBe('2');
    },
    fixed: async () => {
      expect(first.status).toBe(201);
      expect(second.status, 'the second is above the remaining Rs 18,000').toBe(409);
    },
  });
});

test('T-SEC-492 · A vendor accepts a draft PO', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d, { vendorId: d.world.vendorId });
  const res = await d.call<Obj>(d.world.vendorLogin, 'POST', `/api/v1/portal/vendor/orders/${po.id}/acceptance`, { decision: 'accepted', remarks: 'Accepted' });
  await bug(['RPT-F-6', 'CF-PTL-02'], {
    symptom: async () => {
      expect(res.status, res.text).toBe(201);
    },
    fixed: async () => {
      expect(res.status, res.text).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT' });
      expect(await countWhere('procurement.purchase_order_acceptances', 'purchase_order_id', po.id)).toBe('0');
    },
  });
});

test('T-SEC-493 · Bill acknowledgement with taxable 0 zeroes TDS', { tag: ['@bug'] }, async ({ d }) => {
  const vendor = await tdsVendor(d, 'company', 'C');
  // the control: the same bill split properly deducts 2% of Rs 1,00,000
  const proper = await ackedBillFor(d, idOf(vendor), 100_000, 18_000);
  expect((await pay(d, proper.id)).status).toBe(201);
  expect((await paymentOf(proper.id))?.tds, 'the proper split deducts Rs 2,000').toBe(RS(2_000));
  // worth the bill: a vendor cannot bill more than its order comes to (RPT-F-6)
  const po = await makePo(d, { state: 'approved', vendorId: idOf(vendor), lines: [{ ...poLines()[0], quantityWhole: 1, quantityMillionths: 0, unitRate: RS(118_000), gstRate: 0 }] });
  await acceptOrder(d.world.vendorLogin, po.id);
  const bill = await d.must<Obj & { id: string }>(d.world.vendorLogin, 'POST', '/api/v1/portal/vendor/bills', { purchaseOrderId: po.id, billNumber: d.code('BILL', 30), amountClaimed: RS(118_000), narrative: 'Running bill' }, 201, 'vendor bill');
  // acknowledged by finance, who holds `approve_payment` (RPT-B-1's grant): the split, not the permission, is under test
  const ack = await d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/purchase-orders/bills/${bill.id}/acknowledge`, { taxableAmount: RS(0), gstAmount: RS(118_000), dueOn: isoDate(15) });
  const paid = ack.status === 200 ? await pay(d, bill.id) : null;
  await bug('RPT-F-7', {
    symptom: async () => {
      expect(ack.status, ack.text).toBe(200);
      expect(paid?.status, paid?.text).toBe(201);
      expect((await paymentOf(bill.id))?.tds, 'TDS is zero').toBe('0');
    },
    fixed: async () => {
      // refused, in words that say why, at the order's own rate; the bill waits and nothing was paid
      expect(ack.status, ack.text).toBe(409);
      expect((ack.body as { message?: string }).message).toContain('more than this order’s rates allow');
      expect(String(await db.value('SELECT state FROM procurement.vendor_bills WHERE id = $1', [bill.id]))).toBe('submitted');
      expect(await paymentOf(bill.id)).toBeNull();
    },
  });
});

test('T-SEC-494 · Client portal approve/reject variation fails on every call', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const co = await d.must<Obj & { id: string; version: number }>('proc', 'POST', `/api/v1/projects/${project.id}/change-orders`, { projectId: project.id, number: d.code('CO', 30), title: 'Additional scope, partitions', costImpact: RS(120_000) }, 201, 'raise');
  await d.must('proc', 'POST', `/api/v1/projects/${project.id}/change-orders/${co.id}/submit`, { expectedVersion: co.version }, [200, 201], 'submit');
  await pastReview(co.id);
  await d.must('admin', 'POST', `/api/v1/settings/client-accounts/${d.world.clientLoginId}/projects`, { projectId: project.id }, [200, 201, 204], 'link');
  const version = Number(await db.value('SELECT version FROM projects.change_orders WHERE id = $1', [co.id]));
  const res = await d.call<Obj>(d.world.clientLogin, 'POST', `/api/v1/portal/client/projects/${project.id}/variations/${co.id}/decide`, { decision: 'approve', signedBy: 'Client project manager', expectedVersion: version });
  const state = String(await db.value('SELECT state FROM projects.change_orders WHERE id = $1', [co.id]));
  await bug('RPT-F-8', {
    symptom: async () => {
      expect(res.status, res.text).toBe(500);
      expect(res.body).toMatchObject({ code: 'INTERNAL', message: 'Something went wrong on our side.' });
      expect(state, 'nothing committed').toBe('pending_client');
    },
    fixed: async () => {
      expect(res.status, res.text).toBe(200);
      expect(state).toBe('client_approved');
    },
  });
});

test("T-SEC-495 · Staff record a client's approval under a typed name", { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d, 'in_progress');
  const co = await d.must<Obj & { id: string; version: number }>('proc', 'POST', `/api/v1/projects/${project.id}/change-orders`, { projectId: project.id, number: d.code('CO', 30), title: 'Additional scope', costImpact: RS(50_000) }, 201, 'raise');
  await d.must('proc', 'POST', `/api/v1/projects/${project.id}/change-orders/${co.id}/submit`, { expectedVersion: co.version }, [200, 201], 'submit');
  await pastReview(co.id);
  const version = Number(await db.value('SELECT version FROM projects.change_orders WHERE id = $1', [co.id]));
  // the contract value as the change-order list derives it: the original plus the client-approved variations
  const contract = async (): Promise<string> => {
    const r = await d.call<{ contract: { current: string } }>(d.cred('admin'), 'GET', `/api/v1/projects/${project.id}/change-orders`);
    expect(r.status, r.text).toBe(200);
    return r.body.contract.current;
  };
  const before = await contract();
  // site reaches Variations without `record_client_decision` (sales no longer reaches them since N-06): refused by the power
  const res = await d.call<Obj>(d.cred('site'), 'POST', `/api/v1/projects/${project.id}/change-orders/${co.id}/decide`, { decision: 'approve', signedBy: 'Client MD', expectedVersion: version });
  const row = await db.one('SELECT state, decided_by::text AS decided_by FROM projects.change_orders WHERE id = $1', [co.id]);
  const after = await contract();
  await bug('RPT-C-28', {
    symptom: async () => {
      expect(res.status, res.text).toBe(200);
      expect(row['state'], 'the staff decision moves it to client_approved').toBe('client_approved');
      expect(row['decided_by'], 'the typed text is the signatory').toBe('Client MD');
      expect(BigInt(after) - BigInt(before), 'the contract value rose by Rs 50,000').toBe(BigInt(RS(50_000)));
    },
    fixed: async () => {
      // site holds no `record_client_decision` (RPT-C-28): refused, nothing recorded, the contract where it was
      expect(res.status, res.text).toBe(403);
      expect((res.body as { code?: string }).code).toBe('FORBIDDEN');
      expect(row['state']).toBe('pending_client');
      expect(row['decided_by']).toBeNull();
      expect(after).toBe(before);
    },
  });
});

test('T-SEC-496 · Imprest: the requester sanctions ten times the request', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const request = async () => {
    const made = await d.must<Obj & { id: string }>('site', 'POST', '/api/v1/siteops/imprest', { projectId: project.id, purpose: d.name('Cash for site expenses'), amountRequested: RS(5_000) }, 201, 'request');
    return { id: made.id, version: Number(await db.value('SELECT version FROM siteops.imprest_requests WHERE id = $1', [made.id])) };
  };
  const rowOf = (id: string) => db.one('SELECT amount_sanctioned::text AS amount, sanctioned_by::text AS by, requested_by::text AS requester FROM siteops.imprest_requests WHERE id = $1', [id]);
  // (1) the requester sanctions their own request, ten times over (the plan's steps)
  const own = await request();
  const self = await d.call<Obj>(d.cred('site'), 'POST', `/api/v1/siteops/imprest/${own.id}/sanction`, { amountSanctioned: RS(50_000), expectedVersion: own.version });
  const ownRow = await rowOf(own.id);
  // (2) a person who may sanction (finance) goes above the request: refused on its own, whoever asks
  const other = await request();
  const above = await d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/siteops/imprest/${other.id}/sanction`, { amountSanctioned: RS(50_000), expectedVersion: other.version });
  const otherRow = await rowOf(other.id);
  await bug('RPT-C-6', {
    symptom: async () => {
      expect(self.status, self.text).toBe(200);
      expect(ownRow['amount']).toBe('5000000');
      expect(ownRow['by'], 'sanctioned by the requester').toBe(ownRow['requester']);
      expect(above.status, above.text).toBe(200);
      expect(otherRow['amount'], 'sanctioned at ten times the request').toBe('5000000');
    },
    fixed: async () => {
      expect(self.status, `the requester may not sanction their own request: ${self.text}`).toBe(403);
      expect(self.body).toMatchObject({ code: 'FORBIDDEN' });
      expect(ownRow['amount']).toBeNull();
      expect(above.status, `a sanction above the request is refused: ${above.text}`).toBe(400);
      expect(above.body).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(otherRow['amount']).toBeNull();
    },
  });
});

test('T-SEC-497 · Client portal contract value ignores the signed agreement and approved variations', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d, 'in_progress', { originalValue: RS(1_000_000) });
  await d.must('proc', 'PUT', `/api/v1/design-build/agreement/projects/${project.id}`, { engagementType: 'Design and build', contractValuePaise: RS(1_200_000), notes: d.name('Signed value') }, [200, 201], 'agreement');
  await d.must('proc', 'PUT', `/api/v1/design-build/agreement/projects/${project.id}/stages`, { expectedStagesVersion: await stagesVersion(project.id), stages: [{ name: 'On signing', trigger: 'Signed', shareBp: 3000 }, { name: 'GFC', trigger: 'Drawings', shareBp: 4000 }, { name: 'Snag closure', trigger: 'Signed off', shareBp: 3000 }] }, [200, 201], 'stages');
  await d.must('proc', 'POST', `/api/v1/design-build/agreement/projects/${project.id}/status`, { status: 'issued' }, [200, 201], 'issue');
  await d.must('proc', 'POST', `/api/v1/design-build/agreement/projects/${project.id}/status`, { status: 'signed', signedOn: todayIST() }, [200, 201], 'sign the agreement');
  const co = await d.must<Obj & { id: string; version: number }>('proc', 'POST', `/api/v1/projects/${project.id}/change-orders`, { projectId: project.id, number: d.code('CO', 30), title: 'Additional scope', costImpact: RS(100_000) }, 201, 'raise');
  await d.must('proc', 'POST', `/api/v1/projects/${project.id}/change-orders/${co.id}/submit`, { expectedVersion: co.version }, [200, 201], 'submit');
  await pastReview(co.id);
  const version = Number(await db.value('SELECT version FROM projects.change_orders WHERE id = $1', [co.id]));
  // a director records it: the power is `record_client_decision`, and an approval names the client's signed approval,
  // attached by site (RPT-C-28)
  const evidenceDocumentId = await attachSignedApproval(api(d.cred('site')), { id: co.id, projectId: project.id });
  await d.must('director', 'POST', `/api/v1/projects/${project.id}/change-orders/${co.id}/decide`, { decision: 'approve', signedBy: 'Client MD', expectedVersion: version, evidenceDocumentId }, [200, 201], 'staff decide');
  await d.must('admin', 'POST', `/api/v1/settings/client-accounts/${d.world.clientLoginId}/projects`, { projectId: project.id }, [200, 201, 204], 'link');
  const portal = await d.call<{ items: Array<{ id: string; contractValue: string | null }> }>(d.world.clientLogin, 'GET', '/api/v1/portal/client/projects');
  const rollup = await d.call<{ items: Array<{ id: string; contractValue: string | null }> }>(d.cred('admin'), 'GET', `/api/v1/rollups/projects?ids=${project.id}`);
  const shown = portal.body.items.find((i) => i.id === project.id)?.contractValue;
  const rolled = rollup.body.items.find((i) => i.id === project.id)?.contractValue;
  await bug(['RPT-F-9'], {
    symptom: async () => {
      expect(shown, 'the client portal shows the original value').toBe(RS(1_000_000));
      expect(rolled, 'and so does the rollup').toBe(RS(1_000_000));
    },
    fixed: async () => {
      expect(shown).toBe(RS(1_300_000));
      expect(rolled).toBe(RS(1_300_000));
    },
  });
});

test('T-SEC-498 · BOQ ordered twice over from-boq', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const vendor = await makeVendor(d);
  const description = d.name('False ceiling');
  await d.must('proc', 'POST', `/api/v1/projects/${project.id}/boq`, { lines: [{ ...boqLine(1, description), quantityWhole: 100, uom: 'nos' }] }, [200, 201], 'BOQ');
  await pastBoqApproval(project.id);
  const ids = (await db.many('SELECT id::text AS id FROM projects.boq_items WHERE project_id = $1', [project.id])).map((r) => String(r['id']));
  const order = () => d.call<Obj>(d.cred('proc'), 'POST', '/api/v1/purchase-orders/from-boq', { projectId: project.id, vendorId: idOf(vendor), boqItemIds: ids, gstRate: 1800, number: d.code('PO', 40) });
  const first = await order();
  const second = await order();
  const orders = await countWhere('procurement.purchase_orders', 'project_id', project.id);
  await bug(['RPT-D-15', 'J-04'], {
    symptom: async () => {
      expect([first.status, second.status]).toEqual([201, 201]);
      expect(orders, '200 nos are on order against a BOQ of 100: two orders').toBe('2');
    },
    fixed: async () => {
      expect(first.status).toBe(201);
      // the line is fully on order, so the second raise is refused by name and raises nothing (RPT-D-15, services/host/src/api/approvals.ts)
      expect(second.status, second.text).toBe(409);
      expect(second.body).toMatchObject({ code: 'CONFLICT', message: `${description}: 100 of 100 nos already on order. Nothing is left to order on it.` });
      expect(orders, 'one order').toBe('1');
    },
  });
});

test('T-SEC-499 · Retention on a cancelled PO, and vendor changed after retention', { tag: ['@bug'] }, async ({ d }) => {
  const cancelled = await makePo(d, { state: 'pending' });
  await d.must('finance', 'POST', `/api/v1/purchase-orders/${cancelled.id}/decline`, { remarks: 'Rate above the contract', expectedVersion: await orderVersion(cancelled.id) }, 200, 'decline');
  // recorded by finance, who holds `approve_payment` (RPT-B-1's grant): the order's state, not the permission, is under test
  const onCancelled = await d.call<Obj>(d.cred('finance'), 'POST', '/api/v1/purchase-orders/retention', { purchaseOrderId: cancelled.id, retentionRateBp: 1000 });
  const po = await makePo(d, { state: 'approved' });
  await d.must('finance', 'POST', '/api/v1/purchase-orders/retention', { purchaseOrderId: po.id, retentionRateBp: 1000 }, [200, 201], 'retention');
  const holdingVendor = String(await db.value('SELECT vendor_id::text FROM procurement.retention_holdings WHERE purchase_order_id = $1', [po.id]));
  const other = await makeVendor(d);
  const edit = await d.call<Obj>(d.cred('proc'), 'PATCH', `/api/v1/purchase-orders/${po.id}`, { number: po.number, vendorId: idOf(other), lines: poLines(), expectedVersion: await poVersion(po.id) });
  const poVendor = String(await db.value('SELECT vendor_id::text FROM procurement.purchase_orders WHERE id = $1', [po.id]));
  await bug('RPT-D-16', {
    symptom: async () => {
      expect(onCancelled.status, onCancelled.text).toBe(201);
      expect(edit.status, edit.text).toBe(200);
      expect(poVendor, 'the order moved to the other vendor').toBe(idOf(other));
      expect(holdingVendor, 'the holding still names the old one: the release pays them').toBe(po.vendorId);
    },
    fixed: async () => {
      expect(onCancelled.status, onCancelled.text).toBe(409);
      expect(onCancelled.body).toMatchObject({ code: 'CONFLICT' });
      expect(edit.status === 409 || poVendor === po.vendorId, 'the vendor is frozen').toBe(true);
    },
  });
});

test('T-SEC-500 · Goods receipt has no PO link and a free-typed price', { tag: ['@bug'] }, async ({ d }) => {
  await makePo(d, { state: 'approved', lines: [{ description: 'Gypsum board', hsnSac: '6809', quantityWhole: 10, quantityMillionths: 0, unitRate: RS(100), gstRate: 1800 }] });
  const item = await makeStockItem(d);
  const reference = d.code('GRN', 30);
  // the store is registered (CF-PO-16), so that the refusal is the missing order line's and not the store's
  const store = d.name('Central store');
  await d.must('admin', 'POST', '/api/v1/purchase-orders/stock/locations', { name: store, kind: 'store' }, [201, 409], 'register the store');
  const res = await d.call<Obj>(d.cred('proc'), 'POST', '/api/v1/purchase-orders/stock/receipts', { stockItemId: item.id, warehouse: store, quantityWhole: 500, quantityMillionths: 0, reference, unitRatePaise: RS(1000) });
  await bug(['RPT-D-17', 'J-05'], {
    symptom: async () => {
      expect(res.status, res.text).toBe(204);
      expect(String(await db.value('SELECT value_paise::text FROM procurement.stock_movements WHERE reference = $1', [reference])), '500 units at Rs 1,000 with no order').toBe(RS(500_000));
    },
    fixed: async () => {
      expect(res.status, `a receipt must name a PO line: ${res.text}`).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT', message: 'A receipt is recorded against the order line it delivers: choose the order and its line.' });
      expect(await db.value('SELECT count(*)::int FROM procurement.stock_movements WHERE reference = $1', [reference]), 'no movement was written').toBe(0);
    },
  });
});

test('T-SEC-501 · A company PAN recorded as individual is deducted at 1%', { tag: ['@bug'] }, async ({ d }) => {
  const vendor = await tdsVendor(d, 'individual', 'C');
  const bill = await ackedBillFor(d, idOf(vendor), 50_000);
  const res = await pay(d, bill.id);
  const payment = await paymentOf(bill.id);
  await bug('RPT-D-18', {
    symptom: async () => {
      expect(res.status, res.text).toBe(201);
      expect(payment?.rateBp, 'deducted at the individual rate').toBe(100);
      expect(payment?.tds).toBe(RS(500));
    },
    fixed: async () => {
      expect(res.status, `payment blocked until resolved: ${res.text}`).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT' });
    },
  });
});

test('T-SEC-502 · A 194C(6) declaration exempts non-transport work too (CA to confirm)', { tag: ['@bug'] }, async ({ d }) => {
  const vendor = await tdsVendor(d, 'individual', 'P');
  const evidence = await uploadDoc(d, { entityType: 'vendor', entityId: idOf(vendor) });
  await d.must('accountant', 'POST', `/api/v1/purchase-orders/vendors/${idOf(vendor)}/transporter-declarations`, { financialYear: financialYear(todayIST()), declaredOn: todayIST(), goodsCarriageConfirmed: true, evidenceDocumentId: evidence.id }, 201, 'declaration');
  const bill = await ackedBillFor(d, idOf(vendor), 50_000);
  const res = await pay(d, bill.id);
  const payment = await paymentOf(bill.id);
  await bug('RPT-D-19', {
    symptom: async () => {
      expect(res.status, res.text).toBe(201);
      expect(payment?.tds, 'nothing deducted on a works-contract bill').toBe('0');
      expect(payment?.reason).toBe('transporter_declaration');
    },
    // the fixed assertion waits for the CA's answer (M2.5): per the plan, TDS is deducted on non-transport work
    fixed: async () => {
      expect(BigInt(payment?.tds ?? '0') > 0n).toBe(true);
    },
  });
});
