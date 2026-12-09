import { test, expect } from '../support/fixtures';
import { expectOwnBucket } from '../security/_helpers-b';
import {
  PROVISION,
  STOCK,
  orderLineFor,
  asApi,
  balanceOf,
  defineItem,
  expectApiNotThrottled,
  itemCount,
  listStock,
  locationsNamed,
  movementCount,
  movementsOf,
  nm,
  receive,
  registerLocation,
  stockTenant,
  testAddress,
  transfer,
  issue,
  userOf,
  registerStore,
} from './_helpers';

/**
 * T-INV-050, 053, 054, 079: stock valuation and tenant isolation at the API and the DB.
 *
 * Costing is the moving weighted average, provisional (INV-03, `costingPolicy` says so): the figures below are what
 * the plan states for it today.
 *
 * Plan deviation (T-INV-053): the plan has one receipt of 3 packs "valued at 10000". Value is `rate × quantity`
 * rounded once, and 3 packs at a whole number of paise cannot make exactly 10000 (3 × 3333 = 9999, 3 × 3334 = 10002),
 * so the balance is built from two receipts that do: 1 pack at 3334 and 2 packs at 3333. Three packs, 10000 paise.
 *
 * Plan deviation (T-INV-079): the plan has `proc` retire the other tenant's location. Retiring answers to
 * `manage_settings` (CF-RG-04, fixed) and `proc` is refused 403 before the tenant is ever looked at, so that step is
 * tried as the tenant's admin; the receipt and the check-in stay `proc`.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = stockTenant('valuation', ['admin', 'proc', 'zero']);
const otherOf = stockTenant('valuation-other', ['admin', 'proc']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
  await otherOf();
});

test('T-INV-050 · Moving weighted average through receipt, issue and transfer', async ({ testId }) => {
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  await expectApiNotThrottled();
  // the per-test address is believed by the API: a refused call is charged to its own bucket
  await expectOwnBucket(testAddress());
  const name = nm('Cement OPC 53 grade', testId);
  const central = nm('Central store', testId);
  const site = nm('Hinjewadi site store', testId);
  const id = await defineItem(proc, name, 'bag', 20);

  await receive(proc, id, central, 100, { rate: '38500' });
  await receive(proc, id, central, 50, { rate: '39250' });
  expect(await balanceOf(proc, name, central)).toMatchObject({ quantityMicros: '150000000', valuePaise: '5812500' });

  await issue(proc, id, central, 40);
  let moves = await movementsOf(t, id);
  expect(moves.filter((m) => m.kind === 'issue').map((m) => [m.micros, m.value])).toEqual([['-40000000', '-1550000']]);
  expect(await balanceOf(proc, name, central)).toMatchObject({ quantityMicros: '110000000', valuePaise: '4262500' });

  const { transferId } = await transfer(proc, id, central, site, 10);
  expect(await balanceOf(proc, name, central)).toMatchObject({ quantityMicros: '100000000', valuePaise: '3875000' });
  expect(await balanceOf(proc, name, site)).toMatchObject({ quantityMicros: '10000000', valuePaise: '387500' });
  moves = await movementsOf(t, id);
  expect(moves.filter((m) => m.transferId === transferId).map((m) => [m.warehouse, m.micros, m.value]).sort()).toEqual(
    [[central, '-10000000', '-387500'], [site, '10000000', '387500']].sort(),
  );
  // the value of every movement, summed, is the value of the stock that is left (the ledger adds up exactly)
  expect(moves.reduce((sum, m) => sum + BigInt(m.value ?? '0'), 0n)).toBe(4262500n);
});

test('T-INV-053 · Issue values round once, and a whole issue takes exactly what is left', async ({ testId }) => {
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  const name = nm('Anchor fastener pack', testId);
  const store = nm('Central store', testId);
  const id = await defineItem(proc, name, 'pack', 0);
  await receive(proc, id, store, 1, { rate: '3334' });
  await receive(proc, id, store, 2, { rate: '3333' });
  expect(await balanceOf(proc, name, store)).toMatchObject({ quantityMicros: '3000000', valuePaise: '10000' });

  await issue(proc, id, store, 1);
  expect((await movementsOf(t, id)).filter((m) => m.kind === 'issue').map((m) => m.value)).toEqual(['-3333']);
  expect(await balanceOf(proc, name, store)).toMatchObject({ quantityMicros: '2000000', valuePaise: '6667' });

  await issue(proc, id, store, 2);
  expect((await movementsOf(t, id)).filter((m) => m.kind === 'issue').map((m) => m.value)).toEqual(['-3333', '-6667']);
  expect(await balanceOf(proc, name, store)).toMatchObject({ quantityMicros: '0', valuePaise: '0' });
});

test('T-INV-054 · A negative unit price sent with a receipt is never read', async ({ testId }) => {
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  const name = nm('Cement OPC 53 grade', testId);
  const id = await defineItem(proc, name, 'bag', 20);
  // a receipt takes no typed price any more (J-05, RPT-D-17): it is priced from the order line it delivers, so a negative
  // figure sent with it is never read, and what lands is the line's rate: 10 bags at 2,500 paise
  const line = await orderLineFor(proc, 10, { rate: '2500' });
  // stock lands only in a store somebody registered (CF-PO-16)
  await registerStore(proc, nm('Central store', testId));
  await expectApiNotThrottled();
  const res = await proc.post<{ code?: string; message?: string }>(`${STOCK}/receipts`, {
    stockItemId: id,
    warehouse: nm('Central store', testId),
    quantityWhole: 10,
    quantityMillionths: 0,
    unitRatePaise: '-100',
    purchaseOrderLineId: line,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(204);
  expect((await movementsOf(t, id)).map((m) => m.value)).toEqual(['25000']);
});

test('T-INV-079 · Another tenant\'s items, receipts and locations are unreachable', async ({ testId }) => {
  const t = await tenantOf();
  const u = await otherOf();
  const mine = asApi(userOf(t, 'proc'));
  const theirs = asApi(userOf(u, 'proc'));
  await expectApiNotThrottled();
  await expectOwnBucket(testAddress());

  const theirItemName = nm('Their cement', testId);
  const theirStore = nm('Their central store', testId);
  const theirItem = await defineItem(theirs, theirItemName, 'bag', 20);
  await receive(theirs, theirItem, theirStore, 100);
  await receive(theirs, theirItem, theirStore, 60, { gate: true, reference: 'their gate' });
  const theirLocation = await registerLocation(asApi(userOf(u, 'admin')), nm('Their yard', testId), 'store');
  const [, gateReceipt] = await movementsOf(u, theirItem);
  expect(gateReceipt?.checkedIn).toBe(false);
  const theirBefore = await movementsOf(u, theirItem);
  const myMovements = await movementCount(t);
  const myItems = await itemCount(t);

  const receipt = await mine.post<{ code?: string; message?: string }>(`${STOCK}/receipts`, { stockItemId: theirItem, warehouse: nm('My store', testId), quantityWhole: 5, quantityMillionths: 0 });
  expect(receipt.status).toBe(404);
  expect(receipt.body).toMatchObject({ code: 'NOT_FOUND', message: 'No such stock item.' });
  const checkIn = await mine.post<{ code?: string; message?: string }>(`${STOCK}/receipts/${gateReceipt?.id ?? ''}/check-in`);
  expect(checkIn.status).toBe(404);
  expect(checkIn.body).toMatchObject({ code: 'NOT_FOUND', message: 'No receipt with that id is waiting to be checked in.' });
  // retiring a location answers to manage_settings (CF-RG-04, fixed), so it is tried as the admin: a refusal of the
  // role would otherwise stand in for the refusal of the tenant
  const retire = await asApi(userOf(t, 'admin')).post<{ code?: string; message?: string }>(`${STOCK}/locations/${theirLocation}/retire`);
  expect(retire.status).toBe(404);
  expect(retire.body).toMatchObject({ code: 'NOT_FOUND', message: 'No such active location.' });

  // reads: none of their rows
  const listed = await listStock(mine, 'limit=200');
  expect(listed.items.filter((b) => b.name === theirItemName || b.warehouse === theirStore)).toEqual([]);
  expect(listed.summary.warehouses).not.toContain(theirStore);
  const items = await mine.get<{ items: Array<{ name: string }> }>(`${STOCK}/items?q=${encodeURIComponent(theirItemName)}`);
  expect(items.status).toBe(200);
  expect(items.body.items).toEqual([]);
  const awaiting = await mine.get<{ items: Array<{ id: string }> }>(`${STOCK}/receipts/awaiting`);
  expect(awaiting.status).toBe(200);
  expect(awaiting.body.items.map((r) => r.id)).not.toContain(gateReceipt?.id);
  const locations = await mine.get<{ items: Array<{ id: string }> }>(`${STOCK}/locations?includeRetired=true&limit=200`);
  expect(locations.status).toBe(200);
  expect(locations.body.items.map((l) => l.id)).not.toContain(theirLocation);

  // and theirs is unchanged
  expect(await movementsOf(u, theirItem)).toEqual(theirBefore);
  expect((await locationsNamed(u, nm('Their yard', testId))).map((l) => l.retired)).toEqual([false]);
  expect(await movementCount(t)).toBe(myMovements);
  expect(await itemCount(t)).toBe(myItems);
  const theirGate = await theirs.get<{ items: Array<{ id: string }> }>(`${STOCK}/receipts/awaiting`);
  expect(theirGate.status).toBe(200);
  expect(theirGate.body.items.map((r) => r.id)).toContain(gateReceipt?.id);
});
