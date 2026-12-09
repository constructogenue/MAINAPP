import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus, type Api } from '../support/api';
import { db } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import { captureDownload, csvRecords, parseCsv, UTF8_BOM } from '../support/files';
import { exportNameToken } from '../support/ids';
import { freshTenant } from '../support/tenants';
import {
  L1,
  L2,
  L3,
  PO,
  PROVISION,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  cellOf,
  chooseFilter,
  createdDays,
  goesTo,
  columnHeads,
  emptyState,
  expectNotThrottled,
  kebabItem,
  listedNumbers,
  makeProject,
  makeVendor,
  open,
  orderIn,
  ownTenantOnce,
  raise,
  sub,
  tenantTotal,
  userOf,
  asApi,
} from './_helpers';

/**
 * T-PO-028…034: the empty state, a new order's place, the API down, the column
 * chooser, saved views, and the export (`list.tsx`, `export/lists.ts` `orders`).
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenantOnce('list-misc', ['admin', 'proc', 'finance', 'accountant']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

test('T-PO-028 · L1: empty state, with the button only for a raiser', async ({ asUser }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc', 'finance']);
  expect(await tenantTotal(asApi(userOf(t, 'proc')))).toBe(0);
  for (const role of ['proc', 'finance'] as const) {
    const page = await asUser(userOf(t, role));
    await open(page, '/purchase-orders');
    await expect(emptyState(page).locator('b.es-h'), role).toHaveText('No orders yet');
    // finance reaches Orders without the power, and is told which one it needs (N-05)
    await expect(emptyState(page).locator('p').first(), role).toHaveText(
      role === 'proc'
        ? 'Raise the first one here, or from any project’s BOQ.'
        : 'Raising an order needs the “Create purchase orders” permission, which your role does not have. An administrator gives it to a role in Settings › Roles.',
    );
    await expect(emptyState(page).getByRole('link', { name: 'Raise an order' }), role).toHaveCount(role === 'proc' ? 1 : 0);
    await expect(page.locator('main .lv-q'), role).toHaveCount(0);
    await expect(page.locator('main .pager'), role).toHaveCount(0);
  }
});

test('T-PO-029 · L6: a new order appears at the top, drafted, with its gross', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  const prj = await makeProject(t, testId);
  const vendor = await makeVendor(t, testId, 'Himanil Air Systems Private Limited');
  await raise(proc, { vendorId: vendor.id, lines: [L2] });
  await raise(proc, { vendorId: vendor.id, lines: [L3] });
  const before = await tenantTotal(proc);
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/purchase-orders');
  await expect(sub(page)).toHaveText(new RegExp(`^${String(before)} orders · `));
  const peek = async (): Promise<{ number: string; sequence: number }> => expectStatus(await proc.get<{ number: string; sequence: number }>(`${PO}/next-number`), 200, 'next number');
  const nextBefore = await peek();
  const po = await raise(proc, { vendorId: vendor.id, projectId: prj.id, lines: [L1] });
  const nextAfter = await peek();
  expect(po.number).toBe(nextBefore.number);
  expect(nextAfter.sequence).toBe(nextBefore.sequence + 1);
  await page.reload();
  await expect(sub(page)).toHaveText(new RegExp(`^${String(before + 1)} orders · .*next number ${nextAfter.number.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
  expect((await listedNumbers(page))[0]).toBe(po.number);
  await expect(await cellOf(page, po.number, 'Status')).toHaveText('Draft');
  await expect(await cellOf(page, po.number, 'Total')).toHaveText('₹15,48,159.88');
  await expect(await cellOf(page, po.number, 'Project')).toHaveText(prj.code);
});

test('T-PO-030 · L7: the API down is not shown as "No orders yet"', async ({ asUser }) => {
  const t = await tenantOf();
  const page = await asUser(userOf(t, 'proc'), 'web', { dead: true });
  await page.goto('/purchase-orders');
  await expect(page.locator('main .empty b.es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(page.locator('main .empty p').first()).toContainText(UNREACHABLE_BODY);
  await expect(page.getByText('No orders yet')).toHaveCount(0);
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
});

async function resetPrefs(as: Api): Promise<void> {
  expectStatus(await as.patch('/api/v1/shell/preferences', { columns: {}, starredViews: [] }), 200, 'reset preferences');
}

async function columnsOf(as: Api, list: string): Promise<string[] | undefined> {
  return expectStatus(await as.get<{ columns: Record<string, string[]> }>('/api/v1/shell/preferences'), 200, 'read preferences').columns[list];
}

test('T-PO-031 · Column chooser hides columns, persists, and is per list', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  await resetPrefs(proc);
  const prj = await makeProject(t, testId);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  await raise(proc, { vendorId: vendor.id, projectId: prj.id, lines: [L2] });
  await raise(proc, { vendorId: vendor.id, projectId: prj.id, lines: [L3] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/purchase-orders');
  const wrap = page.locator('main details.colwrap');
  await wrap.locator('> summary').click();
  const pop = wrap.getByRole('dialog', { name: 'Columns' });
  await expect(pop.locator('input[name="column"][value="number"]')).toBeDisabled();
  await pop.getByLabel('Rates').uncheck();
  await pop.getByLabel('Project').uncheck();
  await pop.getByRole('button', { name: 'Apply' }).click();
  await expectNotThrottled(page);
  const hidden = ['Raised', 'Order', 'Vendor', 'Status', 'Total', 'Attachment'];
  // CF-NEW-02's reach: the list page imports `purchase-orders/actions.ts`, so every server action posted from it
  // (Columns, Save the view) fails, not only the order form's. Choosing columns on Orders answers "This page couldn't load" and stores nothing; every other list stores it
  await bug('CF-NEW-02', {
    symptom: async () => {
      await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toBeVisible();
      expect(await columnsOf(proc, 'orders')).toBeUndefined();
    },
    fixed: async () => {
      await expect.poll(() => columnHeads(page)).toEqual(hidden);
      // the ticked, unlocked boxes in page order: Order is locked (disabled boxes are not submitted)
      expect(await columnsOf(proc, 'orders')).toEqual(['raised', 'vendor', 'status', 'total', 'clip']);
      await page.reload();
      expect(await columnHeads(page)).toEqual(hidden);
      // the project's list is its own: the choice on `orders` does not reach `project-orders`
      await open(page, `/projects/${prj.id}/orders`);
      expect(await columnHeads(page)).toEqual(['Raised', 'Order', 'Vendor', 'Status', 'Total', 'Rates', 'Attachment']);
      expect(await columnsOf(proc, 'project-orders')).toBeUndefined();
    },
  });
  await resetPrefs(proc);
});

interface ViewWire {
  readonly id: string;
  readonly name: string;
  readonly criteria: Record<string, string>;
}

test('T-PO-032 · Kebab Refresh and a saved view keep the list\'s criteria', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  await resetPrefs(proc);
  const existing = expectStatus(await proc.get<{ items: ViewWire[] }>('/api/v1/shell/views?list=orders'), 200, 'list views');
  for (const v of existing.items) await proc.del(`/api/v1/shell/views/${v.id}`);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const waiting = await orderIn(t, 'pending_approval', { vendorId: vendor.id, lines: [L2] });
  for (const s of ['draft', 'approved', 'cancelled'] as const) await orderIn(t, s, { vendorId: vendor.id, lines: [L3] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders?q=${encodeURIComponent(vendor.name)}`);
  await chooseFilter(page, 'Status', 'pending_approval');
  expect(await listedNumbers(page)).toEqual([waiting.number]);
  const wrap = page.locator('main header.pgh details.views-wrap');
  const menu = page.locator('main header.pgh [role="listbox"][aria-label="Views"]');
  const openMenu = async (): Promise<void> => {
    if ((await wrap.getAttribute('open')) === null) await page.locator('main header.pgh details.views-wrap > summary.view-switch').click();
    await expect(menu).toBeVisible();
  };
  await openMenu();
  const details = menu.locator('details.views-new');
  if ((await details.getAttribute('open')) === null) await details.locator('> summary').click();
  await menu.locator('form.views-form input[name="name"]').fill('Awaiting finance');
  await menu.getByRole('button', { name: 'Save the view' }).click();
  await expectNotThrottled(page);
  // CF-NEW-02's reach: Save the view is a server action posted from this page, and it fails like the order form's
  await bug('CF-NEW-02', {
    symptom: async () => {
      await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toBeVisible();
    },
    fixed: async () => {
      await expect(page).toHaveURL(/\/purchase-orders\?view=[0-9a-f-]{36}$/);
    },
  });
  // the view is saved through the API when the screen could not, so Refresh and the view's criteria are still read
  let saved = expectStatus(await proc.get<{ items: ViewWire[] }>('/api/v1/shell/views?list=orders'), 200, 'list views').items.filter((v) => v.name === 'Awaiting finance');
  if (isOpen('CF-NEW-02')) {
    expect(saved).toEqual([]);
    const made = expectStatus(
      await proc.post<ViewWire>('/api/v1/shell/views', { listKey: 'orders', name: 'Awaiting finance', shared: false, criteria: { q: vendor.name, state: 'pending_approval', sort: 'raised:desc' }, columns: null }),
      201,
      'save the view',
    );
    saved = [made];
  }
  expect(saved).toHaveLength(1);
  expect(saved[0]?.criteria).toMatchObject({ state: 'pending_approval', q: vendor.name });
  const viewId = saved[0]?.id ?? '';
  // clear: the plain list again, all four of the vendor's orders
  await open(page, `/purchase-orders?q=${encodeURIComponent(vendor.name)}`);
  expect(await listedNumbers(page)).toHaveLength(4);
  await openMenu();
  await menu.getByRole('option', { name: /^Awaiting finance/ }).click();
  await expect(page).toHaveURL(new RegExp(`view=${viewId}`));
  expect(await listedNumbers(page)).toEqual([waiting.number]);
  // opened with a stray parameter, so landing on the plain address of the view proves Refresh navigated
  await open(page, `/purchase-orders?view=${viewId}&probe=1`);
  await goesTo(page, async () => (await kebabItem(page, 'Refresh')).click());
  await expect(page).toHaveURL((u) => u.searchParams.get('view') === viewId && !u.searchParams.has('probe'));
  expect(await listedNumbers(page)).toEqual([waiting.number]);
  await proc.del(`/api/v1/shell/views/${viewId}`);
});

async function exportOf(page: Page, trigger: () => Promise<void>, projectCode?: string) {
  const file = await captureDownload(page, trigger);
  // from inside a project the name carries its code (O-07, `fileNameFor`)
  const scope = projectCode === undefined ? '' : `-${exportNameToken(projectCode)}`;
  expect(file.suggestedName).toMatch(new RegExp(`^purchase-orders${scope}-\\d{4}-\\d{2}-\\d{2}\\.csv$`));
  return file;
}

test('T-PO-033 · Export carries the list\'s filters and exact rupees', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  await orderIn(t, 'draft', { vendorId: vendor.id, lines: [L2] });
  await orderIn(t, 'pending_approval', { vendorId: vendor.id, lines: [L2] });
  const approved = await orderIn(t, 'approved', { vendorId: vendor.id, lines: [L2, L3] });
  const page = await asUser(userOf(t, 'accountant'));
  await open(page, `/purchase-orders?q=${encodeURIComponent(vendor.name)}`);
  await chooseFilter(page, 'Status', 'approved');
  const file = await exportOf(page, async () => {
    await (await kebabItem(page, 'Export')).click();
  });
  const text = file.bytes.toString('utf8');
  expect(text.startsWith(UTF8_BOM)).toBe(true);
  // Plan deviation: the plan names the heads Taxable and Gross; the export prints the firm's words, Before GST and Total
  expect(parseCsv(text)[0]).toEqual(['Number', 'Vendor', 'Project', 'State', 'Before GST', 'GST', 'Total', 'Raised on']);
  const { records } = csvRecords(text);
  expect(records).toHaveLength(1);
  const days = await createdDays(t, approved.id);
  const { 'Raised on': raisedOn, ...rest } = records[0] ?? {};
  expect(rest).toEqual({
    Number: approved.number,
    Vendor: vendor.name,
    Project: '',
    State: 'Approved', // the order's state in the screen's word (O-15)
    'Before GST': '1,16,000.00',
    GST: '20,880.00',
    Total: '1,36,880.00',
  });
  // the export prints the UTC day (O-14); the expected day is India's, and the UTC day is the symptom only when they differ
  if (days.utc === days.ist) expect(raisedOn).toBe(days.ist);
  else {
    await bug('O-14', {
      symptom: async () => {
        expect(raisedOn).toBe(days.utc);
      },
      fixed: async () => {
        expect(raisedOn).toBe(days.ist);
      },
    });
  }
  expect(text).not.toContain('13688000');
  await expectNotThrottled(page);
});

test('T-PO-034 · Export from inside a project holds only that project\'s orders', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const prj2 = await makeProject(t, testId, { key: 'b', name: 'Kharadi office floor 7' });
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = asApi(userOf(t, 'proc'));
  const mine = await raise(proc, { vendorId: vendor.id, projectId: prj.id, lines: [L2] });
  await raise(proc, { vendorId: vendor.id, projectId: prj2.id, lines: [L3] });
  const page = await asUser(userOf(t, 'accountant'));
  await open(page, `/projects/${prj.id}/orders`);
  const file = await exportOf(page, async () => {
    await page.locator('main .tb-export').click();
  }, prj.code);
  const { records } = csvRecords(file.bytes.toString('utf8'));
  expect(records).toHaveLength(1);
  expect(records[0]?.['Number']).toBe(mine.number);
  expect(records[0]?.['Project']).toBe(prj.code);
});
