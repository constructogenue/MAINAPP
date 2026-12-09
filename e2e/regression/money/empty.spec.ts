import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { expectStatus } from '../support/api';
import {
  PROVISION,
  ownWorld,
  as,
  userOf,
  open,
} from './_helpers';

/**
 * The empty states of the four money lists (L1): T-MNY-015 (Bills, each view),
 * -085 (Payments), -105 (Retention) and -159 (Client billing).
 *
 * The plan's FX-EMPTY: a tenant with its company profile and nothing else that
 * these lists read. Nothing here writes, so every worker's tenant stays empty.
 * (The world also holds two projects and the catalogue, which none of the four
 * lists counts.)
 */

const world = ownWorld('empty', ['admin', 'finance']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const VIEWS = [
  ['due', 'Due', 'Nothing is owed. A bill is due here once it is acknowledged with its taxable value, GST and due date.'],
  ['to_acknowledge', 'To acknowledge', 'No bill is waiting. Vendors send bills from the vendor portal, against orders issued to them.'],
  ['paid', 'Paid', 'No bill has been paid yet.'],
  ['returned', 'Returned', 'No bill has been returned.'],
  ['all', 'All', 'No vendor has sent a bill yet.'],
] as const;

test('T-MNY-015 · Bills L1: each view\'s empty state says what fills it', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'finance'));
  for (const [view, label, text] of VIEWS) {
    const count = expectStatus(await as(w, 'finance').get<{ count: number }>(`/api/v1/purchase-orders/bills?view=${view}`), 200, view).count;
    expect(count, view).toBe(0);
    await open(page, `/money/bills?view=${view}`);
    await expectNotThrottled(page);
    const empty = page.locator('main .empty');
    const said = async (): Promise<void> => {
      await expect(empty, view).toContainText('No bills here');
      await expect(empty, view).toContainText(text);
    };
    if (view === 'due') await said();
    else {
      // CF-RG-51: any view but Due counts as a filter, so the empty list reads as a filtered one (`list.tsx`, `anyFilter`)
      await bug('CF-RG-51', {
        symptom: async () => {
          await expect(empty, view).toContainText('No bill matches this filter');
          await expect(empty, view).toContainText(`View ${label}. Widen it, or drop one.`);
        },
        fixed: said,
      });
    }
  }
});

test('T-MNY-085 · Payments L1: nothing paid yet', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/payments');
  await expectNotThrottled(page);
  const empty = page.locator('main .empty');
  await expect(empty).toContainText('Nothing paid yet');
  await expect(empty.getByRole('link', { name: 'Bills' })).toHaveAttribute('href', '/money/bills');
  await expect(page.locator('main .lv-q')).toHaveCount(0);
  await expect(page.locator('main .pager')).toHaveCount(0);
});

test('T-MNY-105 · Retention L1: nothing recorded', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/retention');
  await expectNotThrottled(page);
  const empty = page.locator('main .empty');
  await expect(empty).toContainText('No retention recorded');
  await expect(empty.getByRole('link', { name: 'Record a holding' })).toHaveCount(1);
  await expect(page.locator('main .lv-q')).toHaveCount(0);
  await expect(page.locator('main .pager')).toHaveCount(0);
});

test('T-MNY-159 · Client billing L1: no invoices yet', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/client-billing');
  await expectNotThrottled(page);
  const empty = page.locator('main .empty');
  await expect(empty).toContainText('No invoices raised yet');
  await expect(empty.getByRole('link', { name: 'Raise an invoice' })).toHaveCount(1);
  await expect(page.locator('main .lv-q')).toHaveCount(0);
  await expect(page.locator('main .pager')).toHaveCount(0);
});
