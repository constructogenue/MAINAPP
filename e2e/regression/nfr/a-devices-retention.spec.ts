import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { isoDate } from '../support/ids';
import { PROVISION, RS, ownWorld, payOk, recordHolding, userOf } from '../money/_helpers';
import { PHONE, TABLET, billOf, expectBelowTheFold, expectInView, expectNoEscape, expectNoSidewaysScroll, openAt, tapRow, type PaneTap, type Size } from './_helpers-a';

/**
 * T-NFR-033 and -034: a holding's pane on Retention, at a phone and at a tablet (N-20, as in a-devices-money.spec.ts).
 *
 * Plan deviation: Retention lists every holding of the tenant, 25 to a page, with no search, so a holding could fall off the
 * first page of the pooled tenant. These two rows run in a world of their own, built once on this worker (`ownWorld`).
 */

test.describe.configure({ mode: 'default' });

const world = ownWorld('nfr-retention', ['admin', 'proc', 'finance', 'director']);

// the hook provisions the world's tenant, which waits out the platform's ten a minute (`PROVISION`: the worst case, plus the setup)
test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

async function tapHolding(page: Page, size: Size, testId: string): Promise<{ tap: PaneTap }> {
  const w = await world();
  const bill = await billOf(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const holding = await recordHolding(w, bill.orderId, 500);
  await payOk(w, bill.id, isoDate(-3));
  await openAt(page, size, '/retention');
  const row = page.locator('main table.lv-t tbody tr').filter({ hasText: bill.orderNumber });
  await expect(row).toHaveCount(1);
  await expectNoSidewaysScroll(page);
  await expectNotThrottled(page);
  return { tap: await tapRow(page, row, 'holding', holding.id) };
}

test('T-NFR-033 · web Retention at 375×812', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'director'));
  const { tap } = await tapHolding(page, PHONE, testId);
  await bug('N-20', { symptom: () => expectBelowTheFold(page, tap), fixed: () => expectInView(page, 'holding') });
  await expectNoSidewaysScroll(page);
});

test('T-NFR-034 · web Retention at 768×1024', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'director'));
  const { tap } = await tapHolding(page, TABLET, testId);
  // only what every list shares is pinned at a tablet: Escape does not close the record (see a-devices-money.spec.ts)
  await bug('N-20', { symptom: () => expectNoEscape(page), fixed: () => expectInView(page, 'holding') });
  await expectNoSidewaysScroll(page);
});
