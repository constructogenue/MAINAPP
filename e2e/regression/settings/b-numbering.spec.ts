import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db, seriesFormatVersion } from '../support/db';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  ERROR_PAGE,
  PATH,
  UNREACHABLE,
  alertIn,
  forceText,
  countActions,
  crashInstance,
  crashThenReset,
  doubleSubmit,
  expectAnswered,
  field,
  force,
  formBy,
  mineTenant,
  n01,
  okIn,
  pressRefused,
  countOf,
  outsiderIds,
  section,
  submitOf,
  userOf,
  waitAnswered,
} from './_helpers-b';

/**
 * T-SET: Settings › Numbering (`settings/number-series/page.tsx`, `NumberSeriesForm`, `saveNumberSeries`),
 * on the purchase-order series. Plan deviation for every row that reads the
 * stored format (186–188, 191–193): `pool` → the worker's own tenant, because
 * T-SET-091–094 save the pool's purchase-order format at the same time, and
 * "unchanged" is asserted exactly, against the row as it was before.
 */

const SAVED = 'Saved, and confirmed. Documents already issued keep the names they were given.';

async function poForm(page: Page): Promise<Locator> {
  return formBy(section(page, 'Purchase orders'), 'Save this format');
}

/** The stored purchase-order format, or `undefined` while the tenant still runs on the unsaved default. */
async function series(tenantId: string) {
  return db.maybe(
    `SELECT prefix, separator, padding, include_fy, fy_format, reset_each_fy, starting_number::text AS starting, last_number::text AS last, status, set_by, updated_at::text AS updated
       FROM procurement.number_series WHERE tenant_id = $1 AND module_type = 'purchase_order'`,
    [tenantId],
  );
}

async function setSeries(tenant: Tenant, patch: Partial<{ prefix: string; separator: string; padding: number }>): Promise<void> {
  expectStatus(
    await api(userOf(tenant, 'admin')).put('/api/v1/settings/number-series/purchase_order', {
      expectedFormatVersion: await seriesFormatVersion(tenant.id, 'purchase_order'),
      prefix: 'PO',
      separator: '-',
      padding: 4,
      includeFy: false,
      fyFormat: 'YYYY-YY',
      resetEachFy: false,
      startingNumber: 0,
      ...patch,
    }),
    [200, 204],
    'set the purchase-order series',
  );
}

test('T-SET-186 · E1 numbering: the prefix left empty', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  const before = await series(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.numbering);
  const form = await poForm(page);
  await field(form, 'prefix').fill('');
  const sent = countActions(page);
  await submitOf(form).click();
  expect(await field(form, 'prefix').evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  // proves a NEGATIVE: the blocked submit sends no request
  await page.waitForTimeout(500);
  expect(sent()).toBe(0);
  await force(form);
  await submitOf(form).click();
  // `saveNumberSeriesInput.prefix` is min(1), which the contract checks before sending
  await crashInstance(page, form, {
    refusal: 'prefix',
    unchanged: async () => {
      expect(await series(mine.id)).toEqual(before);
    },
  });
});

test('T-SET-187 · E2 numbering: digits typed as a word', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  const before = await series(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.numbering);
  const form = await poForm(page);
  await forceText(field(form, 'padding'), 'four'); // forced past `type=number`
  await submitOf(form).click();
  await waitAnswered(page, form);
  const crashed = (await page.getByText(ERROR_PAGE).count()) > 0;
  // `parseWholeNumber("four")` throws, and the action's `=== null` check never fires: CF-MNY-11's mechanism
  await bug('CF-MNY-11', {
    symptom: async () => {
      expect(crashed, "Next's error page").toBe(true);
    },
    fixed: async () => {
      expect(crashed).toBe(false);
      await expect(alertIn(form)).toContainText('The number of digits has to be a whole number.');
    },
  });
  expect(await series(mine.id)).toEqual(before);
});

test('T-SET-188 · E3 numbering: digits 0 and 13, a 17-character prefix', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  const before = await series(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  for (const [name, value] of [
    ['padding', '0'],
    ['padding', '13'],
    ['prefix', 'BHI-PO-2026-EXTRA'],
  ] as const) {
    await page.goto(PATH.numbering);
    const form = await poForm(page);
    await field(form, name).fill(value);
    await submitOf(form).click();
    // `saveNumberSeriesInput`: padding 1–12, prefix at most 16 — checked by the contract before sending
    await crashInstance(page, form, {
      refusal: name === 'prefix' ? 'prefix' : 'digits',
      unchanged: async () => {
        expect(await series(mine.id)).toEqual(before);
      },
    });
  }
});

test('T-SET-189 · E4 numbering: without `manage_settings`', { tag: ['@bug'] }, async ({ tenant, as, apiAs }) => {
  const now = expectStatus(
    await apiAs('admin').get<{ items: Array<{ moduleType: string; format: Record<string, unknown> }> }>('/api/v1/settings/number-series'),
    200,
    'read series',
  ).items.find((s) => s.moduleType === 'purchase_order');
  if (now === undefined) throw new Error('no purchase-order series');
  const { status: _status, ...format } = now.format;
  for (const role of ['finance', 'zero'] as const) {
    const res = await apiAs(role).put('/api/v1/settings/number-series/purchase_order', format);
    expect(res.status, `${role}: PUT /api/v1/settings/number-series/purchase_order`).toBe(403);
  }
  for (const role of ['finance', 'zero'] as const) {
    const page = await as(role);
    // one form per series: purchase orders, payment vouchers, tax invoices
    await n01(
      page,
      PATH.numbering,
      'Save this format',
      'Refused',
      async (form) => {
        await pressRefused(page, form);
      },
      3,
    );
  }
  const names = [userOf(tenant, 'finance'), userOf(tenant, 'zero'), ...(await outsiderIds(tenant))];
  expect(await countOf(`SELECT count(*)::int FROM procurement.number_series WHERE tenant_id = $1 AND set_by = ANY($2::text[])`, [tenant.id, names])).toBe(0);
});

test('T-SET-190 · E5 numbering: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.numbering);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save this format' })).toHaveCount(0);
});

test('T-SET-191 · E6 numbering: two editors', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  await setSeries(mine, {});
  const a = await asUser(userOf(mine, 'admin'));
  const b = await asUser(userOf(mine, 'director'));
  await a.goto(PATH.numbering);
  await b.goto(PATH.numbering);
  const formA = await poForm(a);
  const formB = await poForm(b);
  await field(formA, 'prefix').fill('BHI-PO');
  await submitOf(formA).click();
  await expect(okIn(formA)).toHaveText(SAVED);
  await field(formB, 'padding').fill('6');
  await submitOf(formB).click();
  await expectAnswered(b, formB);
  const stored = await series(mine.id);
  await bug('CF-RG-07', {
    // B's stale page still said "PO"; its whole-format save writes it back
    symptom: async () => {
      await expect(okIn(formB)).toHaveText(SAVED);
      expect({ prefix: stored?.['prefix'], padding: stored?.['padding'] }).toEqual({ prefix: 'PO', padding: 6 });
      await a.reload();
      const reloaded = await poForm(a);
      expect({ prefix: await field(reloaded, 'prefix').inputValue(), padding: await field(reloaded, 'padding').inputValue() }).toEqual({ prefix: 'PO', padding: '6' });
    },
    fixed: async () => {
      await expect(alertIn(formB)).toContainText('Nothing was saved.');
      expect({ prefix: stored?.['prefix'], padding: stored?.['padding'] }).toEqual({ prefix: 'BHI-PO', padding: 4 });
      await a.reload();
      const reloaded = await poForm(a);
      expect({ prefix: await field(reloaded, 'prefix').inputValue(), padding: await field(reloaded, 'padding').inputValue() }).toEqual({ prefix: 'BHI-PO', padding: '4' });
    },
  });
});

test('T-SET-192 · E7 numbering: a double click', async ({ asUser }) => {
  const mine = await mineTenant();
  const before = await series(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.numbering);
  const form = await poForm(page);
  const sent = await doubleSubmit(page, form, PATH.numbering, 'Saving…');
  await expect(okIn(form)).toHaveCount(1);
  await expect(okIn(form)).toHaveText(SAVED);
  expect(sent()).toBe(1);
  const after = await series(mine.id);
  expect(after?.['last']).toBe(before?.['last'] ?? '0');
  expect(after?.['status']).toBe('confirmed');
  await page.reload();
  await expect(section(page, 'Purchase orders').locator('dl.kv dd').first()).toContainText('Confirmed');
});

test('T-SET-193 · E8 numbering: a refusal wipes the format', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  const before = await series(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.numbering);
  const form = await poForm(page);
  const stored = {
    prefix: await field(form, 'prefix').inputValue(),
    separator: await field(form, 'separator').inputValue(),
    padding: await field(form, 'padding').inputValue(),
  };
  await field(form, 'prefix').fill('BHI-PO-2026-EXTRA');
  await field(form, 'separator').fill('/');
  await field(form, 'padding').fill('5');
  await submitOf(form).click();
  // the plan's trigger, a 17-character prefix, is past `saveNumberSeriesInput.prefix` max 16: root cause 3
  await crashThenReset(page, form, {
    refusal: 'prefix',
    unchanged: async () => {
      expect(await series(mine.id)).toEqual(before);
    },
    read: async () => ({
      prefix: await field(form, 'prefix').inputValue(),
      separator: await field(form, 'separator').inputValue(),
      padding: await field(form, 'padding').inputValue(),
    }),
    reset: stored,
    typed: { prefix: 'BHI-PO-2026-EXTRA', separator: '/', padding: '5' },
  });
});
