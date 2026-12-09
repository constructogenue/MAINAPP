import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import { expectOutsideRole } from '../support/reach';
import {
  L2,
  L3,
  PO,
  PROVISION,
  actor,
  expectApiNotThrottled,
  expectCrashPage,
  expectNotThrottled,
  h1,
  historyOf,
  makeVendor,
  open,
  orderIn,
  ownTenantOnce,
  poRow,
  raise,
  section,
  statePill,
  userOf,
  asApi,
} from './_helpers';

/**
 * T-PO-059…065: renaming an order (`RenameOrderForm`, `renameOrder`,
 * `PATCH /purchase-orders/:id/number`).
 *
 * The page's Rename form lives in `purchase-orders/actions.ts`, which crashed
 * until CF-NEW-02 was fixed (2026-10-26); rows that click it asserted the crash
 * while that was open, and run their fixed branches now.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenantOnce('order-rename', ['admin', 'proc', 'finance', 'sales', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const renameForm = (page: Page) => section(page, 'Number').locator('form');
const rename = (page: Page) => renameForm(page).getByRole('button', { name: 'Rename' });
const numberField = (page: Page) => renameForm(page).getByLabel('Order number');

async function openOrder(page: Page, id: string): Promise<void> {
  await open(page, `/purchase-orders/${id}`);
  await formHydrated(rename(page));
}

async function pressRename(page: Page, how: 'click' | 'dblclick' = 'click'): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  if (how === 'click') await rename(page).click();
  else await rename(page).dblclick();
  await answered;
}

async function versionOf(id: string): Promise<number> {
  return (await poRow(await tenantOf(), id)).version;
}

test('T-PO-059 · Rename writes one row and keeps the id', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await orderIn(t, 'approved', { vendorId: vendor.id, lines: [L2, L3] });
  const before = await poRow(t, po.id);
  const page = await asUser(userOf(t, 'proc'));
  await openOrder(page, po.id);
  await numberField(page).fill('PO-HNJ-001A');
  await pressRename(page);
  await expectNotThrottled(page);
  await bug('CF-NEW-02', {
    symptom: async () => {
      await expectCrashPage(page);
      expect((await poRow(t, po.id)).number).toBe(po.number);
    },
    fixed: async () => {
      await expect(renameForm(page).locator('.notice')).toHaveText('Renamed to PO-HNJ-001A.');
      await expect(h1(page)).toHaveText('PO-HNJ-001A');
      await expect(statePill(page)).toHaveText('Approved');
      const after = await poRow(t, po.id);
      expect(after).toMatchObject({ id: po.id, number: 'PO-HNJ-001A', version: before.version + 1, state: 'approved' });
      expect(await historyOf(t, po.id)).toHaveLength(1);
      await page.reload();
      await expect(h1(page)).toHaveText('PO-HNJ-001A');
      await expect(statePill(page)).toHaveText('Approved');
    },
  });
});

test('T-PO-060 · E1: rename with a blank number', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, lines: [L2, L3] });
  const page = await asUser(userOf(t, 'proc'));
  await openOrder(page, po.id);
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST') posts.push(r.url());
  });
  await numberField(page).fill('');
  await rename(page).click();
  expect(await numberField(page).evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  expect(posts).toEqual([]);
  await expectNotThrottled(page);
  await expectApiNotThrottled();
  const res = await actor(t, 'proc', testId).patch(`${PO}/${po.id}/number`, { number: '', expectedVersion: po.version });
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' });
  expect((await poRow(t, po.id)).number).toBe(po.number);
});

test('T-PO-061 · E3: 64 characters accepted, 65 refused; a cancelled order cannot be renamed', async ({ testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  const po = await raise(proc, { vendorId: vendor.id, lines: [L2, L3] });
  const long = `${testId}-`.padEnd(64, 'x');
  expect(long).toHaveLength(64);
  const ok = await proc.patch<{ version: number; number: string }>(`${PO}/${po.id}/number`, { number: long, expectedVersion: po.version });
  expect(ok.status).toBe(200);
  expect(ok.body.number).toBe(long);
  const tooLong = await proc.patch(`${PO}/${po.id}/number`, { number: `${long}x`, expectedVersion: ok.body.version });
  expect(tooLong.status).toBe(400);
  expect(tooLong.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' });
  expect((await poRow(t, po.id)).number).toBe(long);
  const cancelled = await orderIn(t, 'cancelled', { vendorId: vendor.id, lines: [L2] });
  const refused = await proc.patch(`${PO}/${cancelled.id}/number`, { number: 'PO-GONE', expectedVersion: (await poRow(t, cancelled.id)).version });
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ code: 'CONFLICT', message: 'a cancelled purchase order cannot be renamed' });
  expect((await poRow(t, cancelled.id)).state).toBe('cancelled');
  expect((await poRow(t, cancelled.id)).number).toBe(cancelled.number);
});

test('T-PO-062 · E4: any staff login can rename an order', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  for (const role of ['sales', 'zero'] as const) {
    const po = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, lines: [L2] });
    const page = await asUser(userOf(t, role));
    await open(page, `/purchase-orders/${po.id}`);
    // the order was open to them, Rename included, until N-01's fix; now the screen says it is outside their role
    await bug('N-01', {
      symptom: async () => {
        await expect(rename(page), `${role}: Rename is drawn`).toBeVisible();
      },
      fixed: async () => {
        await expectOutsideRole(page, 'Not here', role);
        await expect(rename(page), `${role}: no Rename`).toHaveCount(0);
      },
    });
    await expectNotThrottled(page);
    const res = await actor(t, role, `${testId}${role}`).patch(`${PO}/${po.id}/number`, { number: `RN-${role}-${testId}`, expectedVersion: po.version });
    await bug('RPT-B-1', {
      symptom: async () => {
        expect(res.status, role).toBe(200);
        expect((await poRow(t, po.id)).number, role).toBe(`RN-${role}-${testId}`);
      },
      fixed: async () => {
        expect(res.status, role).toBe(403);
        expect(res.body, role).toMatchObject({ code: 'FORBIDDEN' });
        // RPT-B-1's fix names its words, the server's refusal sentence (`authorize.ts`), for the module and `create_po` alike
        expect((res.body as { message: string }).message, role).toBe('You cannot renumber purchase orders.');
        expect((await poRow(t, po.id)).number, role).toBe(po.number);
      },
    });
  }
});

test('T-PO-063 · E6: a stale rename is refused and names the version', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, lines: [L2, L3] });
  const a = await asUser(userOf(t, 'proc'));
  const b = await asUser(userOf(t, 'proc'));
  await openOrder(a, po.id);
  await openOrder(b, po.id);
  await numberField(a).fill(`PO-A-${testId}`);
  await pressRename(a);
  await numberField(b).fill(`PO-B-${testId}`);
  await pressRename(b);
  await expectNotThrottled(b);
  await bug('CF-NEW-02', {
    symptom: async () => {
      await expectCrashPage(b);
    },
    fixed: async () => {
      await expect(renameForm(a).locator('.notice')).toHaveText(`Renamed to PO-A-${testId}.`);
      await expect(renameForm(b).locator('.notice')).toContainText('modified by someone else (expected version 1, found 2)');
    },
  });
  // the same collision through the API: the stale call is refused and the first rename stands
  const proc = actor(t, 'proc', testId);
  const po2 = await raise(proc, { vendorId: vendor.id, lines: [L2] });
  const first = await proc.patch(`${PO}/${po2.id}/number`, { number: `PO-A2-${testId}`, expectedVersion: 1 });
  expect(first.status).toBe(200);
  const stale = await proc.patch(`${PO}/${po2.id}/number`, { number: `PO-B2-${testId}`, expectedVersion: 1 });
  expect(stale.status).toBe(409);
  expect(stale.body).toMatchObject({ code: 'CONFLICT', message: 'this purchase order was modified by someone else (expected version 1, found 2)' });
  expect((await poRow(t, po2.id)).number).toBe(`PO-A2-${testId}`);
  if (!isOpen('CF-NEW-02')) expect((await poRow(t, po.id)).number).toBe(`PO-A-${testId}`);
});

test('T-PO-064 · E7: a double click on Rename bumps the version once', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, lines: [L2, L3] });
  const page = await asUser(userOf(t, 'proc'));
  await openOrder(page, po.id);
  await numberField(page).fill(`PO-D-${testId}`);
  await pressRename(page, 'dblclick');
  await expectNotThrottled(page);
  await bug('CF-NEW-02', {
    symptom: async () => {
      await expectCrashPage(page);
      expect(await versionOf(po.id)).toBe(po.version);
    },
    fixed: async () => {
      await expect(renameForm(page).locator('.notice')).toHaveCount(1);
      await expect(renameForm(page).locator('.notice')).toHaveText(`Renamed to PO-D-${testId}.`);
      expect(await versionOf(po.id)).toBe(po.version + 1);
    },
  });
});

test('T-PO-065 · E8: a refused rename keeps the typed number', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = asApi(userOf(t, 'proc'));
  await raise(proc, { vendorId: vendor.id, number: `PO-X-${testId}`, lines: [L2] });
  const y = await raise(proc, { vendorId: vendor.id, number: `PO-Y-${testId}`, lines: [L3] });
  const page = await asUser(userOf(t, 'proc'));
  await openOrder(page, y.id);
  await numberField(page).fill(`PO-X-${testId}`);
  await pressRename(page);
  await expectNotThrottled(page);
  await bug(['CF-NEW-02', 'CF-PO-12'], {
    symptom: async () => {
      if (isOpen('CF-NEW-02')) {
        await expectCrashPage(page);
        return;
      }
      await expect(renameForm(page).locator('.notice.bad')).toContainText(`PO-X-${testId}`);
      await expect(numberField(page)).toHaveValue(`PO-Y-${testId}`);
    },
    fixed: async () => {
      await expect(renameForm(page).locator('.notice.bad')).toContainText(`PO-X-${testId}`);
      await expect(numberField(page)).toHaveValue(`PO-X-${testId}`);
    },
  });
  expect((await poRow(t, y.id)).number).toBe(`PO-Y-${testId}`);
});
