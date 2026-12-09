import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus, type Api } from '../support/api';
import { captureDownload, csvRecords, parseCsv, UTF8_BOM } from '../support/files';
import { freshTenant } from '../support/tenants';
import { addStaff } from '../orders/_helpers';
import { openColumns, openViewsMenu, saveCurrentAsView } from '../money/_helpers';
import {
  GHM,
  NO_PERMISSION_MESSAGE,
  HAS,
  KRL,
  L2,
  PROVISION,
  SFB,
  VENDORS,
  WIDE,
  addTrade,
  approvedL23,
  asApi,
  bug,
  chip,
  chips,
  chooseFilter,
  columnHeads,
  contractCounts,
  ductItem,
  elementHydrated,
  emptyState,
  expectNotThrottled,
  expectPageRefused,
  goesTo,
  isoDate,
  kebabItem,
  listedVendors,
  open,
  orderIn,
  ownTenantOnce,
  pagerLine,
  plantEvening,
  recordContract,
  registerButton,
  registerForm,
  registerVendor,
  searchVendors,
  setStatus,
  statOf,
  sub,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  userOf,
  vendorsWithCode,
  vendorSearch,
  vendorSubLine,
  vendorTable,
  fillRegister,
  openRegister,
  press,
  confirmationOf,
  type VendorRef,
} from './_helpers';

/**
 * T-VEN-001…016: Buying › Vendors, the list.
 *
 * Rows that read a whole-tenant figure or an exact search population run in a tenant built for them (helpers' header).
 * `population` is read-only: the plan's `T` with `vHAS`, `vSFB`, a third vendor `GHM-04` with no GSTIN or PAN, `po:L23`
 * approved (to `vSFB`) and `rcHVAC`; plus `vKRL`, inactive, which the search, filter and export rows need. So the figures
 * the plan prints for three vendors read "3 active" here, with 4 registered, and the plan's "3 rows" are 4.
 */

test.describe.configure({ mode: 'default' });

interface Population {
  readonly has: VendorRef;
  readonly sfb: VendorRef;
  readonly ghm: VendorRef;
  readonly krl: VendorRef;
  readonly orderId: string;
  /** The day the order was dated to: its UTC day and its IST day (`plantEvening`). */
  readonly days: { utc: string; ist: string };
}

const ROLES = ['admin', 'proc', 'finance', 'accountant', 'sales', 'designer', 'site', 'zero'] as const;

const populationOf = (() => {
  let seeded: Population | null = null;
  const tenant = ownTenantOnce('vendors-list', ROLES, async (t) => {
    await addTrade(t, 'HVAC');
    const has = await registerVendor(t, HAS);
    const sfb = await registerVendor(t, SFB);
    const ghm = await registerVendor(t, GHM);
    const krl = await registerVendor(t, KRL);
    await setStatus(t, krl.id, 'inactive');
    const po = await approvedL23(t, sfb.id);
    const days = await plantEvening(t, po.id);
    await recordContract(t, has.id, 'RC-HVAC-01', [ductItem()]);
    seeded = { has, sfb, ghm, krl, orderId: po.id, days };
  });
  return async () => {
    const t = await tenant();
    return { t, p: seeded as Population };
  };
})();

const emptyTenantOf = ownTenantOnce('vendors-empty', ['admin', 'proc']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await populationOf();
});

/** The nav entry in the Main navigation. */
const navEntry = (page: Page, title: string) => page.locator(`nav.side-nav[aria-label="Main"] a[title="${title}"]`);

test('T-VEN-001 · Vendors list renders with stats, warn chip, columns and "Add a vendor"', async ({ asUser }) => {
  const { t } = await populationOf();
  const page = await asUser(userOf(t, 'proc'));
  await page.setViewportSize(WIDE);
  await open(page, '/vendors');
  await expectNotThrottled(page);
  await expect(page.locator('main header.pgh h1.pt')).toHaveText('All vendors');
  await expect(sub(page)).toHaveText('3 active · 1 agreed rate · 1 open order');
  await expect(page.locator('main header.pgh .warn-chip')).toHaveText('No PAN or GSTIN for 1 vendor');
  await expect(statOf(page, 'Open orders, all vendors').locator('.v')).toHaveText('₹1,36,880.00');
  await expect(statOf(page, 'Open orders, all vendors').locator('.n')).toHaveText('1 order · 1 vendor');
  await expect(statOf(page, 'Bills waiting for a check').locator('.v')).toHaveText('0');
  await expect(statOf(page, 'Rate contracts expiring in 30 days').locator('.v')).toHaveText('0');
  await expect(statOf(page, 'Rate contracts expiring in 30 days').locator('.n')).toHaveText('none ends in the next 30 days');
  expect(await columnHeads(page)).toEqual(['Vendor', 'Agreed rates', 'Open orders', 'Bills waiting', 'Last order']);
  await expect(vendorSubLine(page, HAS.name)).toHaveText('HAS-01');
  await expect(vendorSubLine(page, GHM.name)).toHaveText('GHM-04 · no PAN or GSTIN');
  await expect(page.locator('main header.pgh').getByRole('link', { name: 'Add a vendor' })).toHaveAttribute('href', '/vendors?new=1#register-vendor');
  const list = expectStatus(await asApi(userOf(t, 'proc')).get<{ summary: Record<string, unknown> }>(`${VENDORS}?limit=50`), 200, 'list vendors');
  // the plan's population has three vendors; this one adds the inactive KRL-03, so 4 are registered and 3 are active
  expect(list.summary).toMatchObject({ registered: 4, active: 3, agreedRates: 1, openOrders: { count: 1, vendors: 1, total: '13688000' }, withoutTaxIds: { count: 1 } });
});

test('T-VEN-002 · Roles without the vendors module still read and act on vendors', { tag: ['@bug'] }, async ({ asUser }) => {
  const { t, p } = await populationOf();
  // the nav locator is able to match: a role with the vendors module (proc) sees the entry, so its absence below is a finding
  const holder = await asUser(userOf(t, 'proc'));
  await open(holder, '/vendors');
  await expect(navEntry(holder, 'Vendors')).toBeVisible();
  for (const role of ['sales', 'designer', 'site', 'zero'] as const) {
    const page = await asUser(userOf(t, role));
    await open(page, '/vendors');
    await expectNotThrottled(page);
    const listed = await asApi(userOf(t, role)).get<{ code?: string; message?: string }>(`${VENDORS}?limit=5`);
    const addLink = page.locator('main header.pgh').getByRole('link', { name: 'Add a vendor' });
    const entry = navEntry(page, 'Vendors');
    await bug('N-01', {
      symptom: async () => {
        expect(listed.status, role).toBe(200);
        await expect(page.locator('main header.pgh h1.pt'), role).toHaveText('All vendors');
        await expect(addLink, role).toBeVisible();
        await open(page, `/vendors/${p.has.id}`);
        await expect(page.locator('main header.pgh h1.pt'), role).toHaveText(HAS.name);
        for (const button of ['Save vendor', 'Save tax details', 'Delete this vendor']) {
          await expect(page.getByRole('button', { name: button, exact: true }), `${role}: ${button}`).toBeVisible();
        }
      },
      fixed: async () => {
        expect(listed.status, role).toBe(403);
        expect(listed.body.code, role).toBe('FORBIDDEN');
        expect(listed.body.message, role).toMatch(NO_PERMISSION_MESSAGE);
        // N-01's Expected: not found for a module that is off, refused for an action not held, so the page is exactly one of
        // the two, with no vendor on it
        await expectPageRefused(page, role, [HAS.name]);
        await expect(vendorTable(page), role).toHaveCount(0);
        await expect(entry, role).toHaveCount(0);
        await open(page, `/vendors/${p.has.id}`);
        await expectPageRefused(page, role, [HAS.name]);
        await expect(page.getByRole('button', { name: 'Save vendor', exact: true }), role).toHaveCount(0);
      },
    });
  }
});

test('T-VEN-003 · L1: empty state', async ({ asUser }) => {
  const t = await emptyTenantOf();
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/vendors');
  await expectNotThrottled(page);
  await expect(page.locator('main header.pgh h1.pt')).toHaveText('All vendors');
  await expect(emptyState(page).locator('b.es-h')).toHaveText('No vendors yet');
  await expect(emptyState(page).locator('p').first()).toHaveText('Register one before raising a purchase order.');
  await expect(emptyState(page).getByRole('link', { name: 'Add a vendor' })).toHaveAttribute('href', '/vendors?new=1#register-vendor');
  await expect(page.locator('main .lv-q')).toHaveCount(0);
  await expect(vendorSearch(page)).toHaveCount(0);
  await expect(page.locator('main .pager')).toHaveCount(0);
  const empty = expectStatus(await asApi(userOf(t, 'proc')).get<{ count: number; summary: { registered: number } }>(`${VENDORS}?limit=5`), 200, 'list vendors');
  expect(empty.summary.registered).toBe(0);
  expect(empty.count).toBe(0);
});

test('T-VEN-004 · L2: search by name, code, GSTIN and PAN, any case; a miss', async ({ asUser }) => {
  const { t, p } = await populationOf();
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/vendors');
  await expectNotThrottled(page);
  const proc = asApi(userOf(t, 'proc'));
  const cases: Array<[string, string]> = [
    ['himanil', HAS.name],
    ['HAS-01', HAS.name],
    ['29aahch4821k1za', HAS.name],
    ['ABCFS7314M', SFB.name],
    ['Sahyadri Fab', SFB.name],
  ];
  for (const [term, name] of cases) {
    await searchVendors(page, term);
    expect(await listedVendors(page), term).toEqual([name]);
    await expect(page).toHaveURL((u) => u.searchParams.get('q') === term);
    await expect(chip(page, 'Search'), term).toHaveText(`Search${term}`);
    const found = expectStatus(await proc.get<{ items: Array<{ id: string }>; count: number }>(`${VENDORS}?q=${encodeURIComponent(term)}`), 200, `search ${term}`);
    expect(found.count, term).toBe(1);
    expect(found.items.map((i) => i.id), term).toEqual([name === HAS.name ? p.has.id : p.sfb.id]);
  }
  await searchVendors(page, 'ZZQX');
  await expect(emptyState(page).locator('b.es-h')).toHaveText('No vendor matches this filter');
  await expect(emptyState(page).getByRole('link', { name: 'Clear the filter', exact: true })).toBeVisible();
  const miss = expectStatus(await proc.get<{ count: number }>(`${VENDORS}?q=ZZQX`), 200, 'search ZZQX');
  expect(miss.count).toBe(0);
});

test('T-VEN-005 · L2: a vendor cannot be found by phone', { tag: ['@bug'] }, async ({ asUser }) => {
  const { t } = await populationOf();
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/vendors');
  await searchVendors(page, '4112 7788');
  await expectNotThrottled(page);
  await bug('D-08', {
    symptom: async () => {
      await expect(emptyState(page).locator('b.es-h')).toHaveText('No vendor matches this filter');
    },
    fixed: async () => {
      expect(await listedVendors(page)).toEqual([HAS.name]);
    },
  });
});

test('T-VEN-006 · L2: `%` or `_` matches every vendor', { tag: ['@bug'] }, async ({ asUser }) => {
  const { t } = await populationOf();
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/vendors');
  const everyone = [HAS.name, SFB.name, GHM.name, KRL.name];
  for (const wildcard of ['%', '_']) {
    await searchVendors(page, wildcard);
    await expectNotThrottled(page);
    await bug('D-10', {
      symptom: async () => {
        expect((await listedVendors(page)).sort(), wildcard).toEqual([...everyone].sort());
      },
      fixed: async () => {
        await expect(emptyState(page).locator('b.es-h'), wildcard).toHaveText('No vendor matches this filter');
      },
    });
  }
});

test('T-VEN-007 · L3: the Status filter narrows to Active or Inactive', { tag: ['@bug'] }, async ({ asUser }) => {
  const { t } = await populationOf();
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/vendors');
  await chooseFilter(page, 'Status', { label: 'Inactive' });
  await expectNotThrottled(page);
  expect(await listedVendors(page)).toEqual([KRL.name]);
  await expect(vendorSubLine(page, KRL.name)).toHaveText('KRL-03 · inactive');
  await expect(chip(page, 'Status')).toHaveText('StatusInactive');
  const oneVendor = await pagerLine(page);
  await bug('CF-RG-31', {
    symptom: async () => {
      expect(oneVendor).toBe('Total 1 vendors filtered from 4 · 50 per page · 1–1');
    },
    fixed: async () => {
      expect(oneVendor).toBe('Total 1 vendor filtered from 4 · 50 per page · 1–1');
    },
  });
  await chooseFilter(page, 'Status', { label: 'Active' });
  expect((await listedVendors(page)).sort()).toEqual([GHM.name, HAS.name, SFB.name].sort());
  await expect(chip(page, 'Status')).toHaveText('StatusActive');
  expect(await pagerLine(page)).toBe('Total 3 vendors filtered from 4 · 50 per page · 1–3');
  const proc = asApi(userOf(t, 'proc'));
  expect(expectStatus(await proc.get<{ count: number }>(`${VENDORS}?status=inactive`), 200, 'inactive').count).toBe(1);
  expect(expectStatus(await proc.get<{ count: number }>(`${VENDORS}?status=active`), 200, 'active').count).toBe(3);
});

test('T-VEN-008 · L3: Status and search combined, then cleared', async ({ asUser }) => {
  const { t } = await populationOf();
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/vendors?status=inactive');
  await searchVendors(page, 'Sahyadri');
  await expectNotThrottled(page);
  await expect(emptyState(page).locator('b.es-h')).toHaveText('No vendor matches these filters');
  await expect(emptyState(page).locator('p').first()).toHaveText('Status Inactive · Search Sahyadri. Widen it, or drop one.');
  await expect(chips(page)).toHaveCount(2);
  await expect(chip(page, 'Status')).toHaveText('StatusInactive');
  await expect(chip(page, 'Search')).toHaveText('SearchSahyadri');
  await goesTo(page, () => emptyState(page).getByRole('link', { name: 'Clear the filters', exact: true }).click());
  expect((await listedVendors(page)).sort()).toEqual([GHM.name, HAS.name, KRL.name, SFB.name].sort());
  await expect(chips(page)).toHaveCount(0);
});

test('T-VEN-009 · L4: each sort, in numeric order', async ({ asUser }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc']);
  const proc = asApi(userOf(t, 'proc'));
  // A: 9 open orders and 11 agreed rates · B: none · C: 10 open orders and 2 agreed rates (C ordered before A)
  const a = await registerVendor(t, { code: 'AAR-01', name: 'Aarav Fabricators' }, proc);
  const b = await registerVendor(t, { code: 'BHO-02', name: 'Bhoomi Interiors' }, proc);
  const c = await registerVendor(t, { code: 'CHE-03', name: 'Chetan Hardware' }, proc);
  for (let n = 0; n < 10; n += 1) await orderIn(t, 'draft', { vendorId: c.id, lines: [L2] });
  for (let n = 0; n < 9; n += 1) await orderIn(t, 'draft', { vendorId: a.id, lines: [L2] });
  for (const [vendor, count] of [
    [a, 11],
    [c, 2],
  ] as const) {
    for (let n = 1; n <= count; n += 1) expectStatus(await proc.post('/api/v1/purchase-orders/rate-contracts', { vendorId: vendor.id, number: `RC-${vendor.code}-${String(n)}`, title: 'Agreed rate', status: 'active', items: [] }), 201, 'record an empty contract');
  }
  expect((await contractCounts(t, a.id)).contracts).toBe(11);
  expect((await contractCounts(t, c.id)).contracts).toBe(2);
  const page = await asUser(userOf(t, 'proc'));
  await page.setViewportSize(WIDE);
  const cellText = async (column: 'Agreed rates' | 'Open orders'): Promise<string[]> => {
    const heads = await columnHeads(page);
    const i = heads.indexOf(column);
    const cells = await vendorTable(page).locator('tbody tr').evaluateAll((trs, at) => trs.map((tr) => (tr.querySelectorAll('td:not(.check)')[at] as HTMLElement).innerText), i);
    return cells.map((c) => /^\d+/.exec(c.trim())?.[0] ?? c.trim());
  };
  const choose = async (name: string): Promise<void> => {
    await goesTo(page, async () => (await kebabItem(page, name)).click());
  };
  await open(page, '/vendors');
  await expectNotThrottled(page);
  // the default is the last order, newest first: A ordered last; B has never been ordered
  expect(await listedVendors(page)).toEqual([a.name, c.name, b.name]);
  await choose('Most open orders first');
  expect(await listedVendors(page)).toEqual([c.name, a.name, b.name]);
  expect(await cellText('Open orders')).toEqual(['10', '9', '0']);
  await choose('Most agreed rates first');
  expect(await listedVendors(page)).toEqual([a.name, c.name, b.name]);
  expect(await cellText('Agreed rates')).toEqual(['11', '2', '0']);
  await choose('Name, A to Z');
  expect(await listedVendors(page)).toEqual([a.name, b.name, c.name]);
  await choose('Last ordered first');
  expect(await listedVendors(page)).toEqual([a.name, c.name, b.name]);
  // a header toggles descending, then ascending
  const header = (name: string) => page.locator('main table.lv-t thead th').filter({ hasText: name });
  for (const [name, desc, asc, key] of [
    ['Open orders', [c.name, a.name, b.name], [b.name, a.name, c.name], 'openOrders'],
    ['Agreed rates', [a.name, c.name, b.name], [b.name, c.name, a.name], 'agreedRates'],
  ] as const) {
    await goesTo(page, () => header(name).locator('a.sort').click());
    await expect(header(name)).toHaveAttribute('aria-sort', 'descending');
    expect(await listedVendors(page), `${name} desc`).toEqual(desc);
    await expect(page).toHaveURL((u) => u.searchParams.get('sort') === `${key}:desc`);
    await goesTo(page, () => header(name).locator('a.sort').click());
    await expect(header(name)).toHaveAttribute('aria-sort', 'ascending');
    expect(await listedVendors(page), `${name} asc`).toEqual(asc);
    await expect(page).toHaveURL((u) => u.searchParams.get('sort') === `${key}:asc`);
  }
  // Last order: it is the default sort (descending), so one click makes it ascending, the vendor never ordered first
  await open(page, '/vendors');
  await expect(header('Last order')).toHaveAttribute('aria-sort', 'descending');
  await goesTo(page, () => header('Last order').locator('a.sort').click());
  await expect(header('Last order')).toHaveAttribute('aria-sort', 'ascending');
  await expect(page).toHaveURL((u) => u.searchParams.get('sort') === 'lastOrder:asc');
  // ascending puts the vendor never ordered first, then the older last order (C's orders were raised before A's)
  expect(await listedVendors(page)).toEqual([b.name, c.name, a.name]);
});

test('T-VEN-010 · L5: pager next, previous, per-page and count', async ({ asUser }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc']);
  const proc = asApi(userOf(t, 'proc'));
  const names: string[] = [];
  for (let n = 1; n <= 30; n += 1) {
    const label = String(n).padStart(2, '0');
    const v = await registerVendor(t, { code: `PG-${label}`, name: `Pager Vendor ${label}` }, proc);
    names.push(v.name);
  }
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/vendors?sort=name:asc&limit=12');
  await expectNotThrottled(page);
  expect(await pagerLine(page)).toBe('Total 30 vendors · 12 per page · 1–12');
  expect(await listedVendors(page)).toEqual(names.slice(0, 12));
  await goesTo(page, () => page.getByRole('link', { name: 'Next page' }).click());
  expect(await pagerLine(page)).toBe('Total 30 vendors · 12 per page · 13–24');
  expect(await listedVendors(page)).toEqual(names.slice(12, 24));
  await goesTo(page, () => page.getByRole('link', { name: 'Previous page' }).click());
  expect(await pagerLine(page)).toBe('Total 30 vendors · 12 per page · 1–12');
  expect(await listedVendors(page)).toEqual(names.slice(0, 12));
  await page.locator('main .pager details.per-wrap summary').click();
  await goesTo(page, () => page.locator('main .per-pop').getByRole('link', { name: '25 per page' }).click());
  expect(await pagerLine(page)).toBe('Total 30 vendors · 25 per page · 1–25');
  expect(await listedVendors(page)).toEqual(names.slice(0, 25));
  const api = expectStatus(await proc.get<{ count: number; items: unknown[]; nextCursor: string | null }>(`${VENDORS}?sort=name:asc&limit=12`), 200, 'first page');
  expect([api.count, api.items.length, api.nextCursor === null]).toEqual([30, 12, false]);
});

test('T-VEN-011 · L6: a registered vendor appears, and the stats move', async ({ asUser }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc']);
  await registerVendor(t, HAS);
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/vendors');
  await expectNotThrottled(page);
  await expect(sub(page)).toHaveText('1 active · 0 agreed rates · 0 open orders');
  await expect(page.locator('main header.pgh .warn-chip')).toHaveCount(0);
  await openRegister(page);
  await fillRegister(page, { code: SFB.code, name: SFB.name, gstin: SFB.gstin, pan: SFB.pan });
  await press(page, registerButton(page));
  await expect(confirmationOf(registerForm(page))).toHaveText('SFB-02 registered.');
  await expectNotThrottled(page);
  const [made] = await vendorsWithCode(t, SFB.code);
  expect(made).toMatchObject({ code: 'SFB-02', name: SFB.name, gstin: SFB.gstin, pan: SFB.pan, status: 'active', version: 1 });
  await open(page, '/vendors');
  await expect(sub(page)).toHaveText('2 active · 0 agreed rates · 0 open orders');
  await expect(vendorSubLine(page, SFB.name)).toHaveText('SFB-02');
  await expect(page.locator('main header.pgh .warn-chip')).toHaveCount(0);
  await page.reload();
  await expect(vendorSubLine(page, SFB.name)).toHaveText('SFB-02');
});

test('T-VEN-012 · L7: the API down is not shown as "No vendors yet"', async ({ asUser }) => {
  const { t, p } = await populationOf();
  const page = await asUser(userOf(t, 'proc'), 'web', { dead: true });
  for (const path of ['/vendors', `/vendors/${p.has.id}`, '/vendors/rate-contracts']) {
    await page.goto(path);
    await expect(page.locator('main .empty b.es-h'), path).toHaveText(UNREACHABLE_TITLE);
    await expect(page.locator('main .empty p').first(), path).toContainText(UNREACHABLE_BODY);
    await expect(page.getByText('No vendors yet'), path).toHaveCount(0);
    await expect(page.getByText('No agreed rate on file'), path).toHaveCount(0);
    await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i), path).toHaveCount(0);
  }
});

async function columnsOf(as: Api, list: string): Promise<string[] | undefined> {
  return expectStatus(await as.get<{ columns: Record<string, string[]> }>('/api/v1/shell/preferences'), 200, 'read preferences').columns[list];
}

interface ViewWire {
  readonly id: string;
  readonly name: string;
  readonly criteria: Record<string, string>;
}

test('T-VEN-013 · Column chooser and saved view on Vendors', async ({ asUser, testId }) => {
  const { t } = await populationOf();
  // a login of this test's own: columns and views are per person, and the pooled proc is every other test's
  const mine = await addStaff(t, `cols.${testId.toLowerCase()}`, ['proc']);
  const as = asApi(mine);
  expectStatus(await as.patch('/api/v1/shell/preferences', { columns: {}, starredViews: [] }), 200, 'reset preferences');
  const page = await asUser(mine);
  await page.setViewportSize(WIDE);
  await open(page, '/vendors');
  await expectNotThrottled(page);
  const pop = await openColumns(page);
  await expect(pop.locator('input[name="column"][value="vendor"]')).toBeDisabled();
  await pop.getByLabel('Bills waiting').uncheck();
  await pop.getByLabel('Last order').uncheck();
  const apply = pop.getByRole('button', { name: 'Apply' });
  await elementHydrated(apply);
  await apply.click();
  await expect.poll(() => columnHeads(page)).toEqual(['Vendor', 'Agreed rates', 'Open orders']);
  expect(await columnsOf(as, 'vendors')).toEqual(['rates', 'open']);
  await page.reload();
  expect(await columnHeads(page)).toEqual(['Vendor', 'Agreed rates', 'Open orders']);
  // a saved view: Status Inactive
  await open(page, '/vendors?status=inactive');
  await saveCurrentAsView(page, 'Inactive');
  await expect(page).toHaveURL(/\/vendors\?view=[0-9a-f-]{36}$/);
  const views = expectStatus(await as.get<{ items: ViewWire[] }>('/api/v1/shell/views?list=vendors'), 200, 'list views').items.filter((v) => v.name === 'Inactive');
  expect(views).toHaveLength(1);
  const viewId = views[0]?.id ?? '';
  expect(views[0]?.criteria).toMatchObject({ status: 'inactive' });
  await open(page, '/vendors');
  expect((await listedVendors(page)).sort()).toEqual([GHM.name, HAS.name, KRL.name, SFB.name].sort());
  await openViewsMenu(page);
  await goesTo(page, () => page.locator('main header.pgh [role="listbox"][aria-label="Views"]').getByRole('option', { name: /^Inactive/ }).click());
  await expect(page).toHaveURL(new RegExp(`view=${viewId}`));
  expect(await listedVendors(page)).toEqual([KRL.name]);
  expect(await columnHeads(page)).toEqual(['Vendor', 'Agreed rates', 'Open orders']);
  expectStatus(await as.del(`/api/v1/shell/views/${viewId}`), 200, 'delete the view');
  expectStatus(await as.patch('/api/v1/shell/preferences', { columns: {}, starredViews: [] }), 200, 'reset preferences');
});

test('T-VEN-014 · "Rate contracts expiring in 30 days" names the contract; the menu counts it', async ({ asUser }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc']);
  await addTrade(t, 'HVAC');
  const has = await registerVendor(t, HAS);
  const validTo = isoDate(10);
  await recordContract(t, has.id, 'RC-HVAC-02', [ductItem({ validFrom: isoDate(-20), validTo })]);
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/vendors');
  await expectNotThrottled(page);
  await expect(statOf(page, 'Rate contracts expiring in 30 days').locator('.v')).toHaveText('1');
  await expect(statOf(page, 'Rate contracts expiring in 30 days').locator('.n')).toHaveText(`RC-HVAC-02 · ${HAS.name} · to ${validTo}`);
  const entry = navEntry(page, 'Agreed rates');
  await expect(entry.locator('.badge')).toHaveText('1 ending within 30 days');
  await expect(entry.locator('.badge')).toHaveAttribute('title', '1 ending within 30 days');
  const list = expectStatus(await asApi(userOf(t, 'proc')).get<{ summary: { contractsExpiringIn30Days: { count: number; contracts: Array<{ number: string; validTo: string }> } } }>(`${VENDORS}?limit=5`), 200, 'list vendors');
  expect(list.summary.contractsExpiringIn30Days.count).toBe(1);
  expect(list.summary.contractsExpiringIn30Days.contracts.map((c) => [c.number, c.validTo])).toEqual([['RC-HVAC-02', validTo]]);
  const counts = expectStatus(await asApi(userOf(t, 'proc')).get<{ expiring: number }>('/api/v1/shell/counts'), 200, 'sidebar counts');
  expect(counts.expiring).toBe(1);
});

const exportFile = async (page: Page, trigger: () => Promise<void>) => {
  const file = await captureDownload(page, trigger);
  expect(file.suggestedName).toMatch(/^vendors-\d{4}-\d{2}-\d{2}\.csv$/);
  return file;
};

test('T-VEN-015 · Export writes every vendor with exact rupees', { tag: ['@bug'] }, async ({ asUser }) => {
  const { t, p } = await populationOf();
  const page = await asUser(userOf(t, 'accountant'));
  await open(page, '/vendors');
  await expectNotThrottled(page);
  const file = await exportFile(page, async () => {
    await (await kebabItem(page, 'Export')).click();
  });
  const text = file.bytes.toString('utf8');
  expect(text.startsWith(UTF8_BOM)).toBe(true);
  expect(parseCsv(text)[0]).toEqual(['Code', 'Vendor', 'GSTIN', 'PAN', 'Status', 'Open orders', 'Open orders total', 'Agreed rates', 'Last ordered']);
  const { records } = csvRecords(text);
  // the export prints the words the screen does (O-15): Active, Inactive
  // the plan's population has three vendors; this one also holds the inactive KRL-03
  expect(records).toHaveLength(4);
  const byCode = new Map(records.map((r) => [r['Code'], r]));
  const { days } = p;
  const sfb = byCode.get('SFB-02');
  const lastOrdered = sfb?.['Last ordered'];
  expect({ ...sfb, 'Last ordered': undefined }).toEqual({
    Code: 'SFB-02',
    Vendor: SFB.name,
    GSTIN: SFB.gstin,
    PAN: SFB.pan,
    Status: 'Active',
    'Open orders': '1',
    'Open orders total': '1,36,880.00',
    'Agreed rates': '0',
    'Last ordered': undefined,
  });
  expect(byCode.get('HAS-01')).toEqual({
    Code: 'HAS-01',
    Vendor: HAS.name,
    GSTIN: '29AAHCH4821K1ZA',
    PAN: HAS.pan,
    Status: 'Active',
    'Open orders': '0',
    'Open orders total': '0.00',
    'Agreed rates': '1',
    'Last ordered': '',
  });
  expect(byCode.get('GHM-04')).toEqual({ Code: 'GHM-04', Vendor: GHM.name, GSTIN: '', PAN: '', Status: 'Active', 'Open orders': '0', 'Open orders total': '0.00', 'Agreed rates': '0', 'Last ordered': '' });
  expect(byCode.get('KRL-03')).toEqual({ Code: 'KRL-03', Vendor: KRL.name, GSTIN: KRL.gstin, PAN: KRL.pan, Status: 'Inactive', 'Open orders': '0', 'Open orders total': '0.00', 'Agreed rates': '0', 'Last ordered': '' });
  // the order is dated 20:00 UTC the evening before, which is 01:30 IST today: the export prints the UTC day (O-14)
  await bug('O-14', {
    symptom: async () => {
      expect(lastOrdered).toBe(days.utc);
    },
    fixed: async () => {
      expect(lastOrdered).toBe(days.ist);
    },
  });
  expect(text).not.toContain('13688000');
});

test('T-VEN-016 · Export under Status = Inactive holds only the inactive vendors', { tag: ['@bug'] }, async ({ asUser }) => {
  const { t } = await populationOf();
  const page = await asUser(userOf(t, 'accountant'));
  await open(page, '/vendors?status=inactive');
  await expectNotThrottled(page);
  const exportItem = await kebabItem(page, 'Export');
  await expect(exportItem).toHaveAttribute('href', /status=inactive/);
  const file = await exportFile(page, async () => {
    await exportItem.click();
  });
  const { records } = csvRecords(file.bytes.toString('utf8'));
  const codes = records.map((r) => r['Code']).sort();
  // S-15, confirmed by this run: the link carries the filter and the file ignores it
  await bug('CF-RG-62', {
    symptom: async () => {
      expect(codes).toEqual(['GHM-04', 'HAS-01', 'KRL-03', 'SFB-02']);
    },
    fixed: async () => {
      expect(codes).toEqual(['KRL-03']);
    },
  });
});
