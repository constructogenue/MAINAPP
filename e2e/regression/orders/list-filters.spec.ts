import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { bug } from '../support/known-bugs';
import {
  L2,
  L3,
  PO,
  PROVISION,
  chips,
  chooseFilter,
  chip,
  goesTo,
  emptyState,
  expectNotThrottled,
  kebabItem,
  listRow,
  listedNumbers,
  makeProject,
  makeVendor,
  open,
  orderIn,
  ownTenantOnce,
  pagerLine,
  raise,
  search,
  searchBox,
  setVendorStatus,
  tenantTotal,
  userOf,
  vendorOption,
  type PoRef,
  type WireLine,
  asApi,
} from './_helpers';

/**
 * T-PO-018…027: the list's filters, search, sort and paging (`list.tsx`).
 *
 * The file's tenant holds every test's orders, so each test scopes the list to
 * its own vendor with `?q=<vendor name>` (a name unique to the test and run) or
 * with the filter under test, and reads the tenant-wide figure ("filtered from")
 * from the API at the time. The file runs in order on one worker, so nothing
 * writes between that read and the page.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenantOnce('list-filters', ['admin', 'proc', 'finance']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const line = (description: string, rate: string, gstRate = 0): WireLine => ({ description, hsnSac: '4412', quantityWhole: 1, quantityMillionths: 0, unitRate: rate, gstRate });

test('T-PO-018 · L3: the Status filter narrows to each of the four states', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = asApi(userOf(t, 'proc'));
  const made: Record<string, PoRef> = {
    draft: await orderIn(t, 'draft', { vendorId: vendor.id, lines: [L2] }),
    pending_approval: await orderIn(t, 'pending_approval', { vendorId: vendor.id, lines: [L2] }),
    approved: await orderIn(t, 'approved', { vendorId: vendor.id, lines: [L2] }),
    cancelled: await orderIn(t, 'cancelled', { vendorId: vendor.id, lines: [L2] }),
  };
  const total = await tenantTotal(proc);
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders?q=${encodeURIComponent(vendor.name)}`);
  expect((await listedNumbers(page)).sort()).toEqual(Object.values(made).map((p) => p.number).sort());
  for (const [state, label] of [
    ['draft', 'Draft'],
    ['pending_approval', 'Waiting for approval'],
    ['approved', 'Approved'],
    // a cancelled order is a declined one, and reads so (CF-PO-08)
    ['cancelled', 'Declined'],
  ] as const) {
    await chooseFilter(page, 'Status', state);
    expect(await listedNumbers(page), label).toEqual([made[state]?.number]);
    await expect(chip(page, 'Status'), label).toHaveText(`Status${label}`);
    expect(await pagerLine(page), label).toContain(`filtered from ${String(total)}`);
    const api1 = expectStatus(await proc.get<{ count: number }>(`${PO}?state=${state}&vendorId=${vendor.id}`), 200, 'filtered list');
    expect(api1.count, label).toBe(1);
  }
  await open(page, `/purchase-orders?q=${encodeURIComponent(vendor.name)}&state=rejected`);
  expect((await listedNumbers(page)).sort()).toEqual(Object.values(made).map((p) => p.number).sort());
  await expect(chip(page, 'Status')).toHaveCount(0);
  await expect(page.locator('main .notice.bad')).toHaveCount(0);
});

test('T-PO-019 · L3: the Vendor filter narrows to one vendor', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const has = await makeVendor(t, testId, 'Haritha Air Systems Private Limited', { key: 'has' });
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators', { key: 'sfb' });
  const proc = asApi(userOf(t, 'proc'));
  const a = await raise(proc, { vendorId: has.id, lines: [L2] });
  const b = await raise(proc, { vendorId: sfb.id, lines: [L3] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/purchase-orders');
  await chooseFilter(page, 'Vendor', { label: vendorOption(has) });
  expect(await listedNumbers(page)).toEqual([a.number]);
  await expect(listRow(page, b.number)).toHaveCount(0);
  await expect(page).toHaveURL((u) => u.searchParams.get('vendor') === has.id);
  await expect(chip(page, 'Vendor')).toHaveText(`Vendor${has.name}`);
  const listed = expectStatus(await proc.get<{ count: number }>(`${PO}?vendorId=${has.id}`), 200, 'list by vendor');
  expect(listed.count).toBe(1);
});

test('T-PO-020 · L3: an inactive vendor cannot be chosen in the Vendor filter', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = asApi(userOf(t, 'proc'));
  const po = await raise(proc, { vendorId: sfb.id, lines: [L2] });
  await setVendorStatus(asApi(userOf(t, 'admin')), sfb.id, 'inactive');
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/purchase-orders');
  await page.locator('main details.fwrap').filter({ has: page.locator('summary', { hasText: /^Vendor:/ }) }).locator('summary').click();
  const offered = page.locator('main #f-vendor option', { hasText: sfb.code });
  // typed in the address, the server still lists the vendor's order
  expect(expectStatus(await proc.get<{ count: number }>(`${PO}?vendorId=${sfb.id}`), 200, 'list by inactive vendor').count).toBe(1);
  await expectNotThrottled(page);
  await bug('CF-PO-10', {
    symptom: async () => {
      await expect(offered).toHaveCount(0);
    },
    fixed: async () => {
      await expect(offered).toHaveCount(1);
      await chooseFilter(page, 'Vendor', { label: vendorOption(sfb) });
      expect(await listedNumbers(page)).toEqual([po.number]);
    },
  });
});

test('T-PO-021 · L3: the Project filter lists codes and narrows', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const p1 = await makeProject(t, testId);
  const p2 = await makeProject(t, testId, { key: 'b', name: 'Kharadi office floor 7' });
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = asApi(userOf(t, 'proc'));
  const a = await raise(proc, { vendorId: vendor.id, projectId: p1.id, lines: [L2] });
  await raise(proc, { vendorId: vendor.id, projectId: p2.id, lines: [L3] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/purchase-orders');
  await page.locator('main details.fwrap').filter({ has: page.locator('summary', { hasText: /^Project:/ }) }).locator('summary').click();
  const options = await page.locator('main #f-project option').allTextContents();
  expect(options).toContain(p1.code);
  expect(options).toContain(p2.code);
  expect(options.some((o) => o.includes(p1.name)), 'options are codes, not names').toBe(false);
  await chooseFilter(page, 'Project', { label: p1.code });
  expect(await listedNumbers(page)).toEqual([a.number]);
  await expect(chip(page, 'Project')).toHaveText(`Project${p1.code}`);
});

test('T-PO-022 · L3: filters combined, then "Clear the filters"', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const p1 = await makeProject(t, testId);
  const p2 = await makeProject(t, testId, { key: 'b', name: 'Kharadi office floor 7' });
  const vA = await makeVendor(t, testId, 'Sahyadri Fabricators', { key: 'a' });
  const vB = await makeVendor(t, testId, 'Haritha Air Systems Private Limited', { key: 'b' });
  const mk = (state: 'draft' | 'pending_approval' | 'approved', v: { id: string }, p: { id: string }): Promise<PoRef> =>
    orderIn(t, state, { vendorId: v.id, projectId: p.id, lines: [L2] });
  const hit = await mk('approved', vA, p1);
  const all = [hit, await mk('draft', vA, p2), await mk('pending_approval', vB, p1), await mk('draft', vB, p2), await mk('draft', vA, p1), await mk('pending_approval', vB, p2)];
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders?q=${encodeURIComponent(' · ' + testId)}`);
  expect((await listedNumbers(page)).sort()).toEqual(all.map((o) => o.number).sort());
  await chooseFilter(page, 'Status', 'approved');
  await chooseFilter(page, 'Vendor', { label: vendorOption(vA) });
  await chooseFilter(page, 'Project', { label: p1.code });
  expect(await listedNumbers(page)).toEqual([hit.number]);
  await expect(chips(page)).toHaveCount(4);
  // none: Approved + vendor B + project 2
  await open(page, `/purchase-orders?q=${encodeURIComponent(' · ' + testId)}`);
  await chooseFilter(page, 'Status', 'approved');
  await chooseFilter(page, 'Vendor', { label: vendorOption(vB) });
  await chooseFilter(page, 'Project', { label: p2.code });
  await expect(emptyState(page).locator('b.es-h')).toHaveText('No order matches these filters');
  await expect(emptyState(page).locator('p').first()).toContainText(`Status Approved · Vendor ${vB.name} · Project ${p2.code}`);
  await emptyState(page).getByRole('link', { name: 'Clear the filters' }).click();
  await expect(page).toHaveURL((u) => ['state', 'vendor', 'project', 'q'].every((k) => !u.searchParams.has(k)));
  const numbers = await listedNumbers(page);
  for (const o of all) expect(numbers).toContain(o.number);
});

test('T-PO-023 · L2: search by number or vendor: hit, partial, case, miss', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const him = await makeVendor(t, testId, 'Himanil Air Systems Private Limited', { key: 'h' });
  const oth = await makeVendor(t, testId, 'Sahyadri Fabricators', { key: 's' });
  const proc = asApi(userOf(t, 'proc'));
  const a = await raise(proc, { vendorId: him.id, lines: [L2] });
  const numbered = await raise(proc, { vendorId: oth.id, number: 'PO-HNJ-0007', lines: [L3] });
  await raise(proc, { vendorId: oth.id, lines: [L2] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/purchase-orders');
  await search(page, 'PO-HNJ-0007');
  expect(await listedNumbers(page)).toEqual([numbered.number]);
  // Plan deviation: the plan searches "0007"; auto-numbers of the tenant's other orders may contain it, so the partial is "J-0007".
  await search(page, 'J-0007');
  expect(await listedNumbers(page)).toEqual([numbered.number]);
  await search(page, 'HIMANIL');
  expect(await listedNumbers(page)).toEqual([a.number]);
  await search(page, 'himanil air');
  expect(await listedNumbers(page)).toEqual([a.number]);
  await search(page, 'ZZQX');
  await expect(emptyState(page).locator('b.es-h')).toHaveText('No order matches this filter');
  await expect(emptyState(page).getByRole('link', { name: 'Clear the filter' })).toBeVisible();
  await expect(searchBox(page)).toHaveValue('ZZQX');
  expect(expectStatus(await proc.get<{ count: number }>(`${PO}?q=ZZQX`), 200, 'search').count).toBe(0);
});

test('T-PO-024 · L2: `%` and `_` in the search match every order', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = asApi(userOf(t, 'proc'));
  for (let i = 0; i < 3; i += 1) await raise(proc, { vendorId: vendor.id, lines: [L2] });
  const total = await tenantTotal(proc);
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/purchase-orders');
  await expectNotThrottled(page);
  for (const wild of ['%', '_']) {
    await search(page, wild);
    await bug('D-10', {
      symptom: async () => {
        expect(await pagerLine(page)).toContain(`Total ${String(total)} orders`);
      },
      fixed: async () => {
        await expect(emptyState(page).locator('b.es-h')).toHaveText('No order matches this filter');
      },
    });
  }
});

test('T-PO-025 · L4: sort by Raised and Total, from the kebab and the column headers', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = asApi(userOf(t, 'proc'));
  const a = await raise(proc, { vendorId: vendor.id, lines: [line('Fire door, 60 min', '999900')] }); // ₹9,999.00
  const b = await raise(proc, { vendorId: vendor.id, lines: [line('Server rack enclosure', '10000000')] }); // ₹1,00,000.00
  const c = await raise(proc, { vendorId: vendor.id, lines: [L2] }); // ₹2,360.00
  expect([a.gross, b.gross, c.gross]).toEqual(['999900', '10000000', '236000']);
  const page = await asUser(userOf(t, 'proc'));
  // the Raised column is priority 3: hidden below 1100 px (CF-RG-35)
  await page.setViewportSize({ width: 1700, height: 1000 });
  const base = `/purchase-orders?q=${encodeURIComponent(vendor.name)}`;
  await open(page, base);
  const expectOrder = async (nums: string[], label: string): Promise<void> => {
    expect(await listedNumbers(page), label).toEqual(nums);
  };
  const viaKebab = async (name: string, nums: string[]): Promise<void> => {
    await goesTo(page, async () => (await kebabItem(page, name)).click());
    await expectOrder(nums, name);
  };
  await viaKebab('Newest first', [c.number, b.number, a.number]);
  await viaKebab('Oldest first', [a.number, b.number, c.number]);
  await viaKebab('Largest first', [b.number, a.number, c.number]);
  await viaKebab('Smallest first', [c.number, a.number, b.number]);
  const head = (label: string) => page.locator('main table[aria-label="Orders"] thead th', { hasText: new RegExp(`^${label}$`) });
  await open(page, base);
  await goesTo(page, () => head('Total').getByRole('link').click());
  await expectOrder([b.number, a.number, c.number], 'Total desc');
  await expect(head('Total')).toHaveAttribute('aria-sort', 'descending');
  await goesTo(page, () => head('Total').getByRole('link').click());
  await expectOrder([c.number, a.number, b.number], 'Total asc');
  await expect(head('Total')).toHaveAttribute('aria-sort', 'ascending');
  await goesTo(page, () => head('Raised').getByRole('link').click());
  await expectOrder([c.number, b.number, a.number], 'Raised desc');
  await expect(head('Raised')).toHaveAttribute('aria-sort', 'descending');
  await goesTo(page, () => head('Raised').getByRole('link').click());
  await expectOrder([a.number, b.number, c.number], 'Raised asc');
  for (const [sort, nums] of [
    ['amount:asc', [c.id, a.id, b.id]],
    ['amount:desc', [b.id, a.id, c.id]],
    ['raised:asc', [a.id, b.id, c.id]],
    ['raised:desc', [c.id, b.id, a.id]],
  ] as const) {
    const res = expectStatus(await proc.get<{ items: Array<{ id: string }> }>(`${PO}?vendorId=${vendor.id}&sort=${sort}`), 200, `sort ${sort}`);
    expect(res.items.map((i) => i.id), sort).toEqual(nums);
  }
});

async function thirty(testId: string): Promise<{ vendorName: string; numbers: string[] }> {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = asApi(userOf(t, 'proc'));
  const numbers: string[] = [];
  for (let i = 0; i < 30; i += 1) numbers.push((await raise(proc, { vendorId: vendor.id, lines: [L2] })).number);
  return { vendorName: vendor.name, numbers };
}

test('T-PO-026 · L5: next, previous, per-page, deep link and count', async ({ asUser, testId }) => {
  test.setTimeout(180_000);
  const t = await tenantOf();
  const { vendorName, numbers } = await thirty(testId);
  const newestFirst = [...numbers].reverse();
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders?q=${encodeURIComponent(vendorName)}`);
  const total = await tenantTotal(asApi(userOf(t, 'proc')));
  const of = `filtered from ${String(total)}`;
  expect(await pagerLine(page)).toBe(`Total 30 orders ${of} · 50 per page · 1–30`);
  await page.locator('main .pager details.per-wrap summary').click();
  await goesTo(page, () => page.locator('main .per-pop').getByRole('link', { name: '12 per page' }).click());
  expect(await pagerLine(page)).toBe(`Total 30 orders ${of} · 12 per page · 1–12`);
  expect(await listedNumbers(page)).toEqual(newestFirst.slice(0, 12));
  await goesTo(page, () => page.getByRole('link', { name: 'Next page' }).click());
  expect(await pagerLine(page)).toBe(`Total 30 orders ${of} · 12 per page · 13–24`);
  expect(await listedNumbers(page)).toEqual(newestFirst.slice(12, 24));
  const pageTwo = page.url();
  await goesTo(page, () => page.getByRole('link', { name: 'Previous page' }).click());
  expect(await pagerLine(page)).toBe(`Total 30 orders ${of} · 12 per page · 1–12`);
  await page.locator('main .pager details.per-wrap summary').click();
  await goesTo(page, () => page.locator('main .per-pop').getByRole('link', { name: '25 per page' }).click());
  expect(await pagerLine(page)).toBe(`Total 30 orders ${of} · 25 per page · 1–25`);
  const second = await page.context().newPage();
  await second.goto(pageTwo);
  expect(await listedNumbers(second)).toEqual(newestFirst.slice(12, 24));
  expect(await pagerLine(second)).toBe(`Total 30 orders ${of} · 12 per page · 13–24`);
});

test('T-PO-027 · L5: the printed range trusts `from` in the address', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  test.setTimeout(180_000);
  const t = await tenantOf();
  const { vendorName } = await thirty(testId);
  const of = `filtered from ${String(await tenantTotal(asApi(userOf(t, 'proc'))))}`;
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders?q=${encodeURIComponent(vendorName)}&limit=12`);
  await goesTo(page, () => page.getByRole('link', { name: 'Next page' }).click());
  expect(await pagerLine(page)).toBe(`Total 30 orders ${of} · 12 per page · 13–24`);
  const edited = new URL(page.url());
  edited.searchParams.set('from', '40');
  await page.goto(edited.toString());
  await expectNotThrottled(page);
  await bug('D-14', {
    symptom: async () => {
      expect(await pagerLine(page)).toBe(`Total 30 orders ${of} · 12 per page · 40–51`);
    },
    fixed: async () => {
      expect(await pagerLine(page)).toBe(`Total 30 orders ${of} · 12 per page · 13–24`);
    },
  });
});
