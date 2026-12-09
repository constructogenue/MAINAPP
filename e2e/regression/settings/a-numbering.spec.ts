import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { api, expectStatus } from '../support/api';
import { db, seriesFormatVersion } from '../support/db';
import { bug } from '../support/known-bugs';
import { financialYear, idemKey, todayIST } from '../support/ids';
import type { Tenant } from '../support/tenants';
import { ERROR_PAGE, PROVISION_TIMEOUT, card, formWith, makeVendor, refused, saved, userOf, workerTenant } from './_helpers-a';
import { formHydrated } from '../support/hydration';

/**
 * T-SET-091–095: Numbering (CTL-290, CTL-291).
 *
 * Plan deviation: fixture `pool` → the worker tenant (`workerTenant`), because
 * the `b-*` numbering rows (186–193) save the same purchase-order series in the
 * pooled tenant at the same moment, and T-SET-092 compares a preview with the
 * number the next order takes. Each row writes its starting format through the
 * API; the file puts the series back afterwards.
 */

test.describe.configure({ mode: 'default' });

let tenant: Tenant;

interface Format {
  prefix: string;
  separator: string;
  padding: number;
  includeFy: boolean;
  fyFormat: 'YYYY-YY' | 'YY-YY' | 'YYYY' | 'YY';
  resetEachFy: boolean;
  startingNumber: number;
}

const PO_DEFAULT: Format = { prefix: 'PO', separator: '-', padding: 4, includeFy: false, fyFormat: 'YYYY-YY', resetEachFy: false, startingNumber: 0 };
const BHI: Format = { prefix: 'BHI-PO', separator: '/', padding: 5, includeFy: true, fyFormat: 'YY-YY', resetEachFy: true, startingNumber: 0 };

async function putFormat(format: Format, type = 'purchase_order'): Promise<void> {
  expectStatus(await api(userOf(tenant, 'admin')).put(`/api/v1/settings/number-series/${type}`, { ...format, expectedFormatVersion: await seriesFormatVersion(tenant.id, type) }), [200, 204], `format ${type}`);
}

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await workerTenant();
});

test.afterAll(async () => {
  await putFormat(PO_DEFAULT);
});

function seriesForm(page: Page, title: string): Locator {
  return formWith(card(page, new RegExp(`^${title}$`)), 'Save this format');
}

function nextNumber(page: Page, title: string): Locator {
  return card(page, new RegExp(`^${title}$`)).locator('dl.kv dd code');
}

async function series(type = 'purchase_order'): Promise<Record<string, unknown>> {
  return db.one(
    `SELECT prefix, separator, padding, include_fy, fy_format, reset_each_fy, starting_number::text AS starting_number, last_number::text AS last_number, series_fy, status
       FROM procurement.number_series WHERE tenant_id = $1 AND module_type = $2`,
    [tenant.id, type],
  );
}

/** What this series last issued this year: the year's own counter when it restarts, else its one counter. */
async function counterOfThisYear(type = 'purchase_order'): Promise<number> {
  const row = await series(type);
  if (row['reset_each_fy'] !== true) return Number(row['last_number']);
  const counter = await db.maybe(
    `SELECT last_number::text AS last_number FROM procurement.number_series_counters WHERE tenant_id = $1 AND module_type = $2 AND fy_start = $3`,
    [tenant.id, type, Number(financialYear(todayIST()).slice(0, 4))],
  );
  return Number(counter?.['last_number'] ?? row['starting_number']);
}

async function preview(type = 'purchase_order'): Promise<string> {
  const list = expectStatus(await api(userOf(tenant, 'admin')).get<{ items: Array<{ moduleType: string; number: string }> }>('/api/v1/settings/number-series'), 200, 'series');
  return list.items.find((s) => s.moduleType === type)?.number ?? '(missing)';
}

test('T-SET-091 · Numbering: save a format', async ({ asUser }) => {
  await putFormat(PO_DEFAULT);
  const before = await series();
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/number-series');
  const form = seriesForm(page, 'Purchase orders');
  await formHydrated(form);
  await form.locator('[name="prefix"]').fill('BHI-PO');
  await form.locator('[name="separator"]').fill('/');
  await form.locator('[name="padding"]').fill('5');
  await form.locator('[name="includeFy"]').check();
  await form.locator('[name="resetEachFy"]').check();
  await form.locator('[name="fyFormat"]').selectOption({ label: '26-27' });
  await form.locator('[name="startingNumber"]').fill('0');
  await form.getByRole('button', { name: 'Save this format' }).click();
  await expect(saved(form)).toHaveText('Saved, and confirmed. Documents already issued keep the names they were given.');

  const fy = financialYear(todayIST()).slice(2); // "26-27"
  // The next number, by the server's rule: this year's own counter, or "Restart from" (0) in a year it has not issued in.
  // Changing only how the year is written is the same year and the same counter (CF-RG-53).
  const next = (await counterOfThisYear()) + 1;
  const after = await series();
  const expected = `BHI-PO/${fy}/${String(next).padStart(5, '0')}`;
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(nextNumber(page, 'Purchase orders'), pass).toHaveText(expected);
    await expect(card(page, /^Purchase orders$/).locator('dl.kv dd .pill'), pass).toHaveText('Confirmed');
  }
  expect(await preview()).toBe(expected);
  expect(after).toMatchObject({
    prefix: 'BHI-PO',
    separator: '/',
    padding: 5,
    include_fy: true,
    fy_format: 'YY-YY',
    reset_each_fy: true,
    starting_number: '0',
    status: 'confirmed',
    last_number: before['last_number'],
  });
});

test('T-SET-092 · Numbering: the next order takes the previewed number', async ({ asUser, testId }) => {
  await putFormat(BHI);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/number-series');
  const shown = (await nextNumber(page, 'Purchase orders').innerText()).trim();
  const counterBefore = await counterOfThisYear();
  const vendor = await makeVendor(tenant, testId);
  const proc = api(userOf(tenant, 'proc'));
  const lines = [{ description: 'Gypsum false ceiling board, 12.5 mm', hsnSac: '6809', quantityWhole: 10, quantityMillionths: 0, unitRate: '150000', gstRate: 1800 }];
  const priced = expectStatus(await proc.post<{ gross: string }>('/api/v1/purchase-orders/price', { vendorId: vendor.id, lines }), 200, 'price the order');
  expect(priced.gross).toBe('1770000');
  expect(await preview()).toBe(shown);
  const created = expectStatus(
    await proc.post<{ id: string; number: string }>('/api/v1/purchase-orders', { vendorId: vendor.id, lines }, { idempotencyKey: idemKey(testId) }),
    201,
    'create the order',
  );
  expect(created.number).toBe(shown);
  expect(await db.value(`SELECT number FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`, [tenant.id, created.id])).toBe(shown);
  // this year's counter moved by one (see T-SET-091)
  expect(await counterOfThisYear()).toBe(counterBefore + 1);
});

test('T-SET-093 · Numbering: "How the year is written" snaps back', { tag: ['@bug'] }, async ({ asUser }) => {
  await putFormat(BHI);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/number-series');
  const form = seriesForm(page, 'Purchase orders');
  await formHydrated(form);
  await expect(form.locator('[name="fyFormat"]')).toHaveValue('YY-YY');
  await form.locator('[name="fyFormat"]').selectOption({ label: '2026' });
  await form.getByRole('button', { name: 'Save this format' }).click();
  await expect(saved(form)).toHaveText('Saved, and confirmed. Documents already issued keep the names they were given.');
  // plainly: the first save wrote the new format
  expect((await series())['fy_format']).toBe('YYYY');
  const shownAfterSave = await form.locator('[name="fyFormat"]').inputValue();
  await form.locator('[name="prefix"]').fill('BHI-ORD');
  const second = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/settings/number-series');
  await form.getByRole('button', { name: 'Save this format' }).click();
  await second;
  await expect(saved(form)).toHaveText('Saved, and confirmed. Documents already issued keep the names they were given.');
  const after = await series();
  expect(after['prefix']).toBe('BHI-ORD');
  await expectNotThrottled(page);
  await bug('CF-MNY-03', {
    symptom: async () => {
      expect(shownAfterSave).toBe('YY-YY');
      expect(after['fy_format']).toBe('YY-YY');
    },
    fixed: async () => {
      expect(shownAfterSave).toBe('YYYY');
      expect(after['fy_format']).toBe('YYYY');
      await page.reload();
      await expect(seriesForm(page, 'Purchase orders').locator('[name="fyFormat"]')).toHaveValue('YYYY');
    },
  });
});

test('T-SET-094 · Numbering: `1e3` in Digits crashes the page', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(30_000); // plan: a crash row
  await putFormat(BHI);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/number-series');
  const form = seriesForm(page, 'Purchase orders');
  await formHydrated(form);
  await form.locator('[name="padding"]').fill('1e3');
  await form.getByRole('button', { name: 'Save this format' }).click();
  await expect(page.getByText(ERROR_PAGE).or(refused(form)).first()).toBeVisible();
  const padding = (await series())['padding'];
  await expectNotThrottled(page);
  await bug('CF-MNY-11', {
    symptom: async () => {
      await expect(page.getByText(ERROR_PAGE)).toBeVisible();
      expect(padding).toBe(5);
    },
    fixed: async () => {
      await expect(refused(form).locator('strong.t')).toHaveText('The number of digits has to be a whole number.');
      expect(padding).toBe(5);
    },
  });
});

test('T-SET-095 · Numbering: the preview of the other two series', async ({ asUser }) => {
  const fy = financialYear(todayIST());
  const list = expectStatus(
    await api(userOf(tenant, 'admin')).get<{
      items: Array<{ moduleType: string; number: string; sequence: number; financialYear: string; format: { prefix: string; separator: string; padding: number } }>;
    }>('/api/v1/settings/number-series'),
    200,
    'series',
  );
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/number-series');
  for (const [title, type, prefix] of [
    ['Payment vouchers', 'payment_voucher', 'PV'],
    ['Tax invoices', 'tax_invoice', 'INV'],
  ] as const) {
    const row = list.items.find((i) => i.moduleType === type);
    expect(row, type).toBeDefined();
    const f = row?.format ?? { prefix: '', separator: '', padding: 0 };
    expect(f.prefix).toBe(prefix);
    expect(row?.financialYear).toBe(fy);
    const expected = `${prefix}${f.separator}${fy}${f.separator}${String(row?.sequence ?? 0).padStart(f.padding, '0')}`;
    expect(row?.number).toBe(expected);
    await expect(nextNumber(page, title), title).toHaveText(expected);
    await expect(card(page, new RegExp(`^${title}$`)).locator('dl.kv dd').nth(1), title).toHaveText(fy);
  }
});
