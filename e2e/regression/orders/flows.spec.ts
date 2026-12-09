import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db, companyVersion } from '../support/db';
import { captureDownload } from '../support/files';
import { elementHydrated, formHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import { boqPath, cells, lineRow, linesTable } from '../boq/_helpers';
import {
  L2,
  L3,
  PO,
  PROVISION,
  actor,
  expectCrashPage,
  expectNotThrottled,
  makeBoq,
  makeProject,
  makeVendor,
  open,
  ownTenantOnce,
  paneDecision,
  poCountVendor,
  poLinesDb,
  poRow,
  statePill,
  submit,
  userOf,
  vendorOption,
  type VendorRef,
  asApi,
} from './_helpers';

/**
 * T-PO-105…108: the whole way from a BOQ line (or the order form) to an
 * approved order and its document, through the screens.
 */

test.describe.configure({ mode: 'default' });

const COMPANY = {
  gstin: '27AAGCK6610R1ZZ',
  pan: 'AAGCK6610R',
  address: 'Survey 112, Baner Road, Pune, Maharashtra 411045',
  documentFooter: 'Subject to Pune jurisdiction',
};
const SFB = { gstin: '27ABCFS7314M1ZU', pan: 'ABCFS7314M' };
const HAS = { gstin: '29AAHCH4821K1ZA', pan: 'AAHCH4821K', email: 'accounts@himanil-air.example', phone: '080 4112 7788', address: 'Plot 14, Peenya Industrial Area, Bengaluru 560058' };

const tenantOf = ownTenantOnce('flows', ['admin', 'proc', 'finance'], async (t) => {
  expectStatus(await asApi(userOf(t, 'admin')).put('/api/v1/settings/company', { ...COMPANY, expectedVersion: await companyVersion(t.id) }), 200, 'save the company profile');
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const bar = (page: Page): Locator => page.locator('.bulkbar[role="region"]');
const drawer = (page: Page): Locator => page.getByRole('dialog', { name: /^Raise an order from/ });
const drawerForm = (page: Page): Locator => drawer(page).locator('form');
const drawerBoxes = (page: Page): Locator => drawerForm(page).locator('input[type="checkbox"][name="boqItemId"]');
const success = (n: string, lines: number): string => `${n} raised as a DRAFT for ${String(lines)} line(s). It has to go through the approval chain like any other order.`;

async function openBoq(page: Page, projectId: string): Promise<void> {
  await open(page, boqPath(projectId));
  await elementHydrated(linesTable(page).locator('tbody tr.row-link').first());
}

async function openDrawer(page: Page, descriptions: readonly string[]): Promise<void> {
  for (const d of descriptions) await cells(lineRow(page, d)).check.check();
  await bar(page).getByRole('button', { name: 'Raise an order' }).click();
  await expect(drawer(page)).toBeVisible();
  await formHydrated(drawerForm(page));
}

async function tickAll(page: Page): Promise<void> {
  const boxes = drawerBoxes(page);
  for (let i = 0; i < (await boxes.count()); i += 1) await boxes.nth(i).check();
}

async function raiseFromDrawer(page: Page, vendor: VendorRef): Promise<void> {
  const form = drawerForm(page);
  await form.locator('select[name="vendorId"]').selectOption({ label: vendorOption(vendor) });
  await form.locator('input[name="gstPct"]').fill('18');
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  await form.getByRole('button', { name: 'Raise a draft order' }).click();
  await answered;
}

test('T-PO-105 · BOQ to approved order: raise from the drawer, submit, approve, render', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  // 240 s: two drawer round trips, two signed-in page sets and the render poll (up to 60 s)
  test.setTimeout(240_000);
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const boq = await makeBoq(t, prj.id);
  const vendor = await makeVendor(t, testId, 'Himanil Air Systems Private Limited', HAS);
  // procurement reaches the Overview through its project sections (N-03) and raises with Orders and `create_po`
  const raiser = await asUser(userOf(t, 'proc'));
  await open(raiser, `/projects/${prj.id}`);
  await raiser.locator('main header.pgh').getByRole('link', { name: 'Raise an order' }).click();
  await expect(raiser).toHaveURL(new RegExp(`/projects/${prj.id}/boq$`));
  await elementHydrated(linesTable(raiser).locator('tbody tr.row-link').first());
  await openDrawer(raiser, ['GI rectangular duct, 24 gauge', 'Diffuser, 4-way, 600×600']);
  await expectNotThrottled(raiser);
  await bug('CF-PRJ-11', {
    symptom: async () => {
      expect(await drawerBoxes(raiser).evaluateAll((els) => els.map((e) => (e as HTMLInputElement).checked))).toEqual([false, false]);
    },
    fixed: async () => {
      expect(await drawerBoxes(raiser).evaluateAll((els) => els.map((e) => (e as HTMLInputElement).checked))).toEqual([true, true]);
    },
  });
  await tickAll(raiser);
  await raiseFromDrawer(raiser, vendor);
  const orders = await db.many(`SELECT id::text AS id, number FROM procurement.purchase_orders WHERE tenant_id = $1 AND project_id = $2`, [t.id, prj.id]);
  expect(orders).toHaveLength(1);
  const id = String(orders[0]?.['id']);
  const number = String(orders[0]?.['number']);
  await expect(drawerForm(raiser).locator('.notice:not(.refused) p')).toHaveText(success(number, 2));
  await open(raiser, `/projects/${prj.id}/orders`);
  await expect(raiser.getByRole('link', { name: number, exact: true })).toBeVisible();
  const lines = await poLinesDb(t, id);
  expect(lines.map((l) => l['boq_item_id'])).toEqual([boq.a1.id, boq.a2.id]);
  const draft = await poRow(t, id);
  expect(draft).toMatchObject({ projectId: prj.id, state: 'draft', gross: '155051988' });
  await submit(asApi(userOf(t, 'proc')), draft);
  const finance = await asUser(userOf(t, 'finance'));
  await open(finance, `/approvals?order=${id}`);
  await elementHydrated(paneDecision(finance).getByRole('button', { name: 'Approve', exact: true }));
  const answered = finance.waitForResponse((r) => r.request().method() === 'POST');
  await paneDecision(finance).getByRole('button', { name: 'Approve', exact: true }).click();
  await answered;
  expect(await poRow(t, id)).toMatchObject({ state: 'approved' });
  await open(finance, `/purchase-orders/${id}`);
  await expect(statePill(finance)).toHaveText('Approved');
  const doc = await actor(t, 'proc', testId).post<{ render: { state: string } | null }>(`${PO}/${id}/document`);
  expect([200, 202]).toContain(doc.status);
  for (let i = 0; i < 60; i += 1) {
    if (String(await db.maybe(`SELECT state FROM jobs.document_renders WHERE tenant_id = $1 AND entity_id = $2`, [t.id, id]).then((r) => r?.['state'])) === 'rendered') break;
    await new Promise((r) => setTimeout(r, 1_000));
  }
  expect(await db.value(`SELECT state FROM jobs.document_renders WHERE tenant_id = $1 AND entity_id = $2`, [t.id, id])).toBe('rendered');
});

test('T-PO-106 · Ordering a BOQ line is hidden behind row selection', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  await makeBoq(t, prj.id);
  await makeVendor(t, testId, 'Himanil Air Systems Private Limited');
  // procurement: the bar's "Raise an order" needs Orders and `create_po` (RPT-B-1), procurement's own power
  const page = await asUser(userOf(t, 'proc'));
  await openBoq(page, prj.id);
  const row = lineRow(page, 'GI rectangular duct, 24 gauge');
  const perLine = row.getByRole('button', { name: /raise an order/i }).or(row.getByRole('link', { name: /raise an order/i }));
  await expect(bar(page)).toHaveCount(0);
  await cells(row).check.check();
  await expectNotThrottled(page);
  await bug('CF-TST-04', {
    symptom: async () => {
      await expect(perLine).toHaveCount(0);
      await expect(bar(page).getByRole('button', { name: 'Raise an order' })).toBeVisible();
    },
    fixed: async () => {
      await cells(row).check.uncheck();
      // nothing is on order against the line yet (J-04), and it is costed and approved with something left, so it can be ordered from its row
      await expect(cells(row).ordered).toHaveText('None');
      await expect(perLine.first()).toBeVisible();
      await perLine.first().click();
      await expect(drawer(page)).toBeVisible();
      await expect(drawer(page).locator('h5.ct')).toHaveText('Raise an order from 1 line');
      await expect(drawerBoxes(page)).toHaveCount(1);
      await expect(drawerBoxes(page).first()).toBeChecked();
    },
  });
});

test('T-PO-107 · One BOQ line can be ordered twice at its full quantity', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  // 240 s: two drawer round trips, each a BOQ page load and a server action
  test.setTimeout(240_000);
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const boq = await makeBoq(t, prj.id);
  const has = await makeVendor(t, testId, 'Himanil Air Systems Private Limited', { key: 'has' });
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators', { key: 'sfb' });
  const page = await asUser(userOf(t, 'proc'));
  const a1 = 'GI rectangular duct, 24 gauge';
  await openBoq(page, prj.id);
  await openDrawer(page, [a1]);
  await tickAll(page);
  await raiseFromDrawer(page, has);
  await expect(drawerForm(page).locator('.notice:not(.refused) p')).toContainText('raised as a DRAFT for 1 line(s).');
  await openBoq(page, prj.id);
  await openDrawer(page, [a1]);
  const warned = await drawer(page).getByText('15 of 15 m already on order').count();
  const heads = await linesTable(page).locator('thead th').allTextContents();
  await expectNotThrottled(page);
  await bug('J-04', {
    symptom: async () => {
      // the second raise is only possible while a line can be ordered twice, so it is made here and not before the branch
      await tickAll(page);
      await raiseFromDrawer(page, sfb);
      const second = await drawerForm(page).locator('.notice').first().textContent();
      expect(warned).toBe(0);
      expect(second ?? '').toContain('raised as a DRAFT for 1 line(s).');
      expect(heads.map((h) => h.trim())).not.toContain('Ordered');
      const rows = await db.many(
        `SELECT pol.quantity_micros::text AS q FROM procurement.purchase_order_lines pol WHERE pol.tenant_id = $1 AND pol.boq_item_id = $2 ORDER BY pol.purchase_order_id`,
        [t.id, boq.a1.id],
      );
      expect(rows.map((r) => r['q'])).toEqual(['15000000', '15000000']);
    },
    fixed: async () => {
      // the line is fully on order, so the drawer offers nothing to raise (RPT-D-15): the sentence, a disabled submit, one order
      expect(warned).toBe(1);
      await expect(drawer(page)).toContainText('A · 1: 15 of 15 m already on order, so nothing is left to order on it.');
      await expect(drawerBoxes(page)).toHaveCount(0);
      await expect(drawerForm(page).getByRole('button', { name: 'Raise a draft order' })).toBeDisabled();
      expect(await poCountVendor(t, sfb.id)).toBe(0);
      expect(await db.value(`SELECT count(*)::int FROM procurement.purchase_order_lines WHERE tenant_id = $1 AND boq_item_id = $2`, [t.id, boq.a1.id])).toBe(1);
      await openBoq(page, prj.id);
      await expect(cells(lineRow(page, a1)).ordered).toHaveText('15 m');
    },
  });
});

test('T-PO-108 · The ideal UI path: raise, send, approve, PDF, all from the order screens', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  // 240 s: a form submit, two signed-in page sets, and the render poll (up to 60 s) when the whole path works
  test.setTimeout(240_000);
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators', SFB);
  const proc = await asUser(userOf(t, 'proc'));
  await open(proc, `/projects/${prj.id}/orders?new=1`);
  const form = proc.locator('#raise-order form');
  await formHydrated(form.getByRole('button', { name: 'Create a draft order' }));
  await form.locator('select[name="vendorId"]').selectOption({ label: vendorOption(vendor) });
  const typed = async (n: number, line: { description: string; qty: string; rate: string }): Promise<void> => {
    await form.getByLabel(`Line ${String(n)} description`, { exact: true }).fill(line.description);
    await form.getByLabel(`Line ${String(n)} quantity`, { exact: true }).fill(line.qty);
    await form.getByLabel(`Line ${String(n)} unit rate`, { exact: true }).fill(line.rate);
  };
  await typed(1, { description: L2.description, qty: '2', rate: '1000.00' });
  await form.getByRole('button', { name: 'Add a line' }).click();
  await typed(2, { description: L3.description, qty: '40', rate: '2850.00' });
  const answered = proc.waitForResponse((r) => r.request().method() === 'POST');
  await form.getByRole('button', { name: 'Create a draft order' }).click();
  await answered;
  await expectNotThrottled(proc);
  const ids = async (): Promise<string[]> =>
    (await db.many(`SELECT id::text AS id FROM procurement.purchase_orders WHERE tenant_id = $1 AND vendor_id = $2`, [t.id, vendor.id])).map((r) => String(r['id']));
  await bug(['CF-NEW-02', 'CF-PO-01', 'CF-PO-04'], {
    symptom: async () => {
      if (isOpen('CF-NEW-02')) {
        await expectCrashPage(proc);
        expect(await ids()).toEqual([]);
        return;
      }
      // after CF-NEW-02 the draft exists, and the order page offers neither the send nor the PDF
      const [id] = await ids();
      expect(await ids()).toHaveLength(1);
      await open(proc, `/purchase-orders/${id ?? ''}`);
      await expect(proc.locator('main header.pgh h1.pt')).toHaveText((await poRow(t, id ?? '')).number);
      await expect(proc.getByRole('button', { name: 'Send for approval' })).toHaveCount(0);
      await expect(proc.locator('main').getByRole('button', { name: /^(pdf|print|download)/i })).toHaveCount(0);
    },
    fixed: async () => {
      const [id = ''] = await ids();
      expect(await ids()).toHaveLength(1);
      expect(await poRow(t, id)).toMatchObject({ state: 'draft', gross: '13688000' });
      await open(proc, `/purchase-orders/${id}`);
      await proc.getByRole('button', { name: 'Send for approval' }).click();
      await expect(statePill(proc)).toHaveText('Waiting for approval');
      const fin = await asUser(userOf(t, 'finance'));
      await open(fin, `/purchase-orders/${id}`);
      await fin.getByRole('button', { name: 'Approve', exact: true }).click();
      await expect(statePill(fin)).toHaveText('Approved');
      expect(await poRow(t, id)).toMatchObject({ state: 'approved' });
      expect(await db.value(`SELECT count(*)::int FROM workflow.approval_history WHERE tenant_id = $1 AND entity_id = $2 AND decision = 'approved'`, [t.id, id])).toBe(1);
      const file = await captureDownload(fin, () => fin.getByRole('button', { name: 'PDF' }).click());
      expect(file.bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      // the PDF's text is glyph ids; the archived inputs are what it prints (see T-PO-100)
      const got = await actor(t, 'proc', testId).get<{ render: { state: string } | null; snapshot: { url: string } | null }>(`${PO}/${id}/document`);
      expect(got.body.render?.state).toBe('rendered');
      const archived = await (await fetch(got.body.snapshot?.url ?? '')).text();
      // what the document prints: both parties' registrations (O-01's built half)
      expect(archived).toContain(COMPANY.gstin);
      expect(archived).toContain(vendor.gstin);
      expect(await db.value(`SELECT state FROM jobs.document_renders WHERE tenant_id = $1 AND entity_id = $2`, [t.id, id])).toBe('rendered');
    },
  });
});
