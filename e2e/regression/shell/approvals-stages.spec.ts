import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { activeChainId } from '../support/db';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import {
  PROVISION,
  approveOrder,
  line,
  makeVendor,
  open,
  ownTenantOnce,
  sendForApproval,
  userOf,
  type OrderRef,
  type VendorRef,
} from './_helpers';

/**
 * The Approvals inbox's filters (L3) and its count (L5), over orders waiting
 * at two different steps.
 *
 * Plan deviation (fixture): "orders at two stages" needs a two-stage purchase
 * order chain, which is tenant configuration, and "1–3 of 3" is a tenant-wide
 * count — so these rows run in a tenant of their own, whose chain is set to
 * two stages (finance, then director) and which holds exactly three pending
 * orders: two at the first step, one at the second.
 */

test.describe.configure({ mode: 'default' });

const STEP1 = 'Commercial check';
const STEP2 = 'Director sign-off';

interface Seeded {
  readonly a: VendorRef;
  readonly b: VendorRef;
  /** At STEP1, vendor A. */
  readonly o1: OrderRef;
  /** At STEP1, vendor B. */
  readonly o2: OrderRef;
  /** At STEP2, vendor A. */
  readonly o3: OrderRef;
}

const stages = ownTenantOnce<Seeded>('two-steps', ['admin', 'director', 'finance', 'proc'], async (tenant: Tenant) => {
  const admin = api(userOf(tenant, 'admin'));
  expectStatus(
    await admin.put('/api/v1/workflow/chains/purchase_order', {
      name: 'Purchase order approval',
      stages: [
        { name: STEP1, sequence: 1, approverRole: 'finance', minApprovals: 1 },
        { name: STEP2, sequence: 2, approverRole: 'director', minApprovals: 1 },
      ],
      expectedChainId: await activeChainId(tenant.id, 'purchase_order'),
    }),
    [200, 201],
    'configure a two-stage chain',
  );
  const proc = api(userOf(tenant, 'proc'));
  const a = await makeVendor(proc, 'Nandi Stone & Marble Works', 'stages-a');
  const b = await makeVendor(proc, 'Tungabhadra Paints & Coatings', 'stages-b');
  const o1 = await sendForApproval(proc, { vendorId: a.id, lines: [line('Kota stone flooring, 25 mm', 80, '95000')] });
  const o2 = await sendForApproval(proc, { vendorId: b.id, lines: [line('Acrylic emulsion, two coats', 300, '18000')] });
  const o3 = await sendForApproval(proc, { vendorId: a.id, lines: [line('Granite counter, 20 mm', 6, '1450000')] });
  await approveOrder(api(userOf(tenant, 'finance')), o3.id, 'Commercials checked');
  return { a, b, o1, o2, o3 };
});

function orderNumbers(page: Page) {
  return page.locator('main table[aria-label="Waiting for you"] tbody tr a.row-id');
}

async function applyFilter(page: Page, label: string, value: string): Promise<void> {
  const fold = page.locator('main details.fwrap').filter({ has: page.locator('summary', { hasText: new RegExp(`^${label}:`) }) });
  // the toolbar may fold its filters behind one button on a narrow card
  await fold.locator('summary').click();
  await fold.locator(`select[name="${label.toLowerCase()}"]`).selectOption(value);
  await fold.getByRole('button', { name: 'Apply' }).click();
}

test('T-SHELL-125 · L3 approvals: filter by Step', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await stages();
  const page = await asUser(userOf(tenant, 'director'));
  await open(page, '/approvals');
  await expect(orderNumbers(page)).toHaveCount(3);
  await applyFilter(page, 'Step', STEP1);
  await expect(page).toHaveURL((u) => u.searchParams.get('step') === STEP1);
  await expect(orderNumbers(page)).toHaveText([data.o1.number, data.o2.number]);
  const chips = page.locator('main .chips .tag');
  await expect(chips).toHaveCount(1);
  await expect(chips.first()).toHaveText(`Step${STEP1}`);
  await page.reload();
  await expect(orderNumbers(page)).toHaveText([data.o1.number, data.o2.number]);
});

test('T-SHELL-126 · L3 approvals: filter by Vendor, then both together', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await stages();
  const page = await asUser(userOf(tenant, 'director'));
  await open(page, '/approvals');
  await applyFilter(page, 'Vendor', data.a.name);
  await expect(orderNumbers(page)).toHaveText([data.o1.number, data.o3.number]);
  await applyFilter(page, 'Step', STEP1);
  await expect(page).toHaveURL((u) => u.searchParams.get('step') === STEP1 && u.searchParams.get('vendor') === data.a.name);
  await expect(orderNumbers(page)).toHaveText([data.o1.number]);
  await expect(page.locator('main .chips .tag')).toHaveText([`Step${STEP1}`, `Vendor${data.a.name}`]);
  // the count says what the filters left, "filtered from" the queue's total
  const count = page.locator('main .pager .count');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-11', {
    // `approvals/page.tsx` passes the queue's total, not the filtered rows, as the pager's total
    symptom: async () => {
      await expect(count).toHaveText('Total 3 orders filtered from 3 · 3 per page · 1–1');
    },
    fixed: async () => {
      // (only the count and its "filtered from" are the row's; the per-page part is not)
      // one item reads in the plural today (CF-RG-31: `list-view.tsx` / `list.tsx` pager)
      await bug('CF-RG-31', {
        symptom: async () => {
          await expect(count).toHaveText(/^Total 1 orders filtered from 3 · .* · 1–1$/);
        },
        fixed: async () => {
          await expect(count).toHaveText(/^Total 1 order filtered from 3 · .* · 1–1$/);
        },
      });
    },
  });
});

test('T-SHELL-143 · L5 approvals: the count, with no pager needed', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await stages();
  const page = await asUser(userOf(tenant, 'director'));
  await open(page, '/approvals');
  await expect(orderNumbers(page)).toHaveCount(3);
  // Plan deviation (exact text): the plan reads "1–3 of 3 orders"; `ListPager` prints
  // the same facts as "Total 3 orders · 3 per page · 1–3".
  await expect(page.locator('main .pager .count')).toHaveText('Total 3 orders · 3 per page · 1–3');
  for (const name of ['Previous page', 'Next page']) {
    // a disabled page link has no href, so it is not a `link` role: found by its label
    const link = page.locator(`main .pager a.pg[aria-label="${name}"]`);
    await expect(link).toHaveAttribute('aria-disabled', 'true');
    await expect(link).not.toHaveAttribute('href', /.*/);
  }
});
