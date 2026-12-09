import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { formHydrated } from '../support/hydration';
import {
  PROVISION,
  asApi,
  controlsOf,
  expectNotThrottled,
  formWith,
  imp,
  imprestsOf,
  issuesOf,
  iss,
  ledgerRow,
  makeProject,
  open,
  section,
  siteOf,
  siteTenant,
  submit,
  successOf,
  userOf,
} from './_helpers';

/**
 * T-SITE-106: Project › Site and the imprest page on a phone.
 */

const tenantOf = siteTenant('device', ['admin', 'site']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

/** The page does not scroll sideways, naming what is wider than the window when it does. */
async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const wide = Array.from(document.querySelectorAll('body *'))
      .filter((el) => el.getBoundingClientRect().right > width + 1 && el.closest('.tbl-wrap') === null)
      .slice(0, 6)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0] ?? ''}:${String(Math.round(el.getBoundingClientRect().right))}`);
    return { by: document.documentElement.scrollWidth - width, wide };
  });
  expect(overflow.by, `no horizontal page scroll (wider than the window: ${overflow.wide.join(', ')})`).toBeLessThanOrEqual(0);
}

/** Each field starts below the one before and shares its left edge. */
async function expectStacked(fields: Locator[]): Promise<void> {
  const boxes = [];
  for (const f of fields) boxes.push(await f.boundingBox());
  for (let i = 1; i < boxes.length; i += 1) {
    expect(boxes[i]?.y ?? 0, `field ${String(i)} is below field ${String(i - 1)}`).toBeGreaterThan((boxes[i - 1]?.y ?? 0) + (boxes[i - 1]?.height ?? 0) - 1);
    expect(boxes[i]?.x, `field ${String(i)} shares the left edge`).toBe(boxes[0]?.x);
  }
}

test('T-SITE-106 · At 375 px, Project › Site and the imprest page stay usable', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  await iss(asApi(userOf(t, 'site')), prj.id, 'Fire sealant missing at shaft S2', 'blocking');
  await imp(t, prj.id, 'requested');
  const page = await asUser(userOf(t, 'site'));
  await page.setViewportSize({ width: 375, height: 812 });

  // Project › Site
  await open(page, siteOf(prj.id));
  const issueRow = section(page, 'Open site issues').locator('tbody tr').filter({ hasText: 'Fire sealant missing at shaft S2' });
  await expect(issueRow.locator('td[data-label="Severity"]')).toBeVisible();
  await expect(issueRow.locator('td[data-label="Raised"]')).toBeVisible();
  await expectNoSidewaysScroll(page);
  const raise = formWith(page, 'Raise issue');
  await formHydrated(raise.getByRole('button', { name: 'Raise issue', exact: true }));
  await expectStacked([raise.locator('#title'), raise.locator('#severity')]);
  await raise.locator('#title').fill('Loose ceiling tile, bay 4');
  const raiseButton = raise.getByRole('button', { name: 'Raise issue', exact: true });
  await raiseButton.scrollIntoViewIfNeeded();
  await expect(raiseButton).toBeInViewport();
  await submit(page, raise, 'Raise issue');
  await expect(successOf(raise)).toHaveText('Issue raised.');
  expect((await issuesOf(t, prj.id)).map((i) => i.title).sort()).toEqual(['Fire sealant missing at shaft S2', 'Loose ceiling tile, bay 4']);
  await page.reload();
  await expect(section(page, 'Open site issues').locator('tbody tr').filter({ hasText: 'Loose ceiling tile, bay 4' })).toHaveCount(1);
  await expectNoSidewaysScroll(page);

  // the imprest page
  await open(page, controlsOf(prj.id));
  const row = ledgerRow(page, 'Labour advance, false-ceiling crew, week 39');
  await expect(row.locator('td[data-label="Status"]')).toBeVisible();
  await expect(row.locator('td[data-label="Requested"]')).toBeVisible();
  await expectNoSidewaysScroll(page);
  const request = formWith(page, 'Request');
  await formHydrated(request.getByRole('button', { name: 'Request', exact: true }));
  await expectStacked([request.locator('#amountRequested'), request.locator('#purpose')]);
  await request.locator('#amountRequested').fill('12000');
  await request.locator('#purpose').fill('Tea and snacks for the crew');
  const requestButton = request.getByRole('button', { name: 'Request', exact: true });
  await requestButton.scrollIntoViewIfNeeded();
  await expect(requestButton).toBeInViewport();
  await submit(page, request, 'Request');
  await expect(successOf(request)).toHaveText('Requested.');
  expect((await imprestsOf(t, prj.id)).map((i) => [i.purpose, i.requested]).sort()).toEqual(
    [
      ['Labour advance, false-ceiling crew, week 39', '4000000'],
      ['Tea and snacks for the crew', '1200000'],
    ].sort(),
  );
  await page.reload();
  await expect(ledgerRow(page, 'Tea and snacks for the crew')).toHaveCount(1);
  await expect(ledgerRow(page, 'Tea and snacks for the crew').locator('td[data-label="Requested"]')).toHaveText('₹12,000.00');
  await expectNoSidewaysScroll(page);
  await expectNotThrottled(page);
});
