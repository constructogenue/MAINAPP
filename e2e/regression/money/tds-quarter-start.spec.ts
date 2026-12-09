import type { Page } from '@playwright/test';
import { DEMO_TENANTS } from '../../../scripts/demo-principals.mjs';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { companyVersion } from '../support/db';
import { todayIST } from '../support/ids';
import { freshTenant } from '../support/tenants';
import { expectNotThrottled } from '../support/throttle';

/**
 * `/money/tds` on the first day of a quarter.
 *
 * On 2026-10-01, the first day of a quarter, the gate's `e2e/screens.spec.ts`
 * reported that `/money/tds` "rendered a shell with no content". The page's
 * month and quarter default to today's, in IST
 * (`services/host/src/api/money.ts:374,383`), so on a quarter's first day both
 * hold no payment yet. The page then drew its two empty cases as bare muted
 * sentences instead of the design system's empty state. The fix draws them as
 * `Empty`, which is what every other list does.
 *
 * The server's clock cannot be pinned from a browser test: `page.clock` moves
 * only the browser. What the page draws depends on the server's date only
 * through the month and quarter it defaults to, so the first day's state is
 * reached by naming that month and quarter:
 * 1. a tenant with a TAN and no payment at all, at its default month and
 *    quarter;
 * 2. the seeded demo tenant, whose payments are dated up to today: the month
 *    that has its latest deductions draws them (an ordinary day), and the
 *    first month of the next quarter draws both empty states — exactly what
 *    its default view is on that quarter's first day, with all its history
 *    behind it. It only reads the demo tenant.
 */

/** The gate's test for "the page drew content" (`e2e/screens.spec.ts:429`); like the gate's, a presence check. */
const SUBSTANTIVE = 'table tbody tr, .notice.absent, .empty, form, article, .kcard, .list li, .hub-card';

/** The month that opens the quarter after `today`'s, and that quarter's key (`2026-27-Q4`). */
function nextQuarterStart(today: string): { period: string; quarter: string } {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  // quarters of the Indian financial year open in April, July, October and January
  const opens = [4, 7, 10, 13];
  const next = opens.find((m) => m > month) ?? 13;
  const y = next === 13 ? year + 1 : year;
  const m = next === 13 ? 1 : next;
  const fyStart = m >= 4 ? y : y - 1;
  const q = m === 4 ? 1 : m === 7 ? 2 : m === 10 ? 3 : 4;
  return { period: `${String(y)}-${String(m).padStart(2, '0')}`, quarter: `${String(fyStart)}-${String((fyStart + 1) % 100).padStart(2, '0')}-Q${String(q)}` };
}

test('Tax deducted on a quarter\'s first day: an empty month and quarter draw the empty state, not a bare shell', async ({ asUser }, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin', 'finance']);
  const admin = tenant.users.admin ?? '';
  const finance = tenant.users.finance ?? '';
  // a TAN, so the challan and the 26Q are drawn as present rather than "No challan without a TAN"
  expectStatus(await api(admin).put('/api/v1/settings/company', { expectedVersion: await companyVersion(tenant.id), tan: 'BLRN12345C' }), [200, 204], 'set the TAN');

  const page = await asUser(finance);
  await page.goto('/money/tds');
  await expectNotThrottled(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Tax deducted');
  // both sections stand, each with the design's empty state, straight away and after a reload
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(page.locator('.empty').filter({ hasText: 'Nothing deducted this month' }), pass).toHaveCount(1);
    await expect(page.locator('.empty').filter({ hasText: 'No payment under a section this quarter' }), pass).toHaveCount(1);
    // and the gate's own content check finds them
    expect(await page.locator(SUBSTANTIVE).count(), pass).toBeGreaterThan(0);
  }
});

interface Challan {
  readonly status: string;
  readonly period: string;
  readonly previous: string;
  readonly lines: ReadonlyArray<{ readonly payments: number }>;
}

/** The quarter key (`2026-27-Q3`) of a month (`2026-10`). */
function quarterOf(period: string): string {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  const fyStart = month >= 4 ? year : year - 1;
  const q = month >= 4 && month <= 6 ? 1 : month >= 7 && month <= 9 ? 2 : month >= 10 ? 3 : 4;
  return `${String(fyStart)}-${String((fyStart + 1) % 100).padStart(2, '0')}-Q${String(q)}`;
}

function challanCard(page: Page, period: string) {
  return page.locator('section.card', { has: page.getByRole('heading', { name: `Challan · ${period}` }) });
}

test("Tax deducted for a tenant with history: the month with its deductions draws them, the next quarter's first month draws the empty states", async ({ asUser }) => {
  const finance = DEMO_TENANTS[0]!.finance.email;
  const reader = api(finance);
  // the latest month, of this one and the five before it, with a deduction
  let challan = expectStatus(await reader.get<Challan>('/api/v1/money/tds/challan'), 200, 'the default challan');
  for (let back = 0; back < 5 && challan.lines.length === 0; back += 1) {
    challan = expectStatus(await reader.get<Challan>(`/api/v1/money/tds/challan?period=${challan.previous}`), 200, 'an earlier challan');
  }
  expect(challan.status, 'the demo tenant has a TAN').toBe('present');
  expect(challan.lines.length, `the demo tenant deducted in ${challan.period} or the five months before`).toBeGreaterThan(0);

  const page = await asUser(finance);
  await page.goto(`/money/tds?period=${challan.period}&quarter=${quarterOf(challan.period)}`);
  await expectNotThrottled(page);
  await expect(challanCard(page, challan.period).locator('table tbody tr')).toHaveCount(challan.lines.length);
  await expect(page.locator('.empty').filter({ hasText: 'Nothing deducted this month' })).toHaveCount(0);

  const next = nextQuarterStart(todayIST());
  await page.goto(`/money/tds?period=${next.period}&quarter=${next.quarter}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Tax deducted');
  await expect(page.locator('.empty').filter({ hasText: 'Nothing deducted this month' })).toHaveCount(1);
  await expect(page.locator('.empty').filter({ hasText: 'No payment under a section this quarter' })).toHaveCount(1);
  expect(await page.locator(SUBSTANTIVE).count()).toBeGreaterThan(0);
});
