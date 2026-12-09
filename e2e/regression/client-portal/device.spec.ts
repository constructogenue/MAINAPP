import { test, expect } from '../support/fixtures';
import { clientLogin, makeProject, open, projectUrl, raiseInvoice, waitingCO, staff, readyCard, CO03 } from './_helpers';
import type { Page } from '@playwright/test';

/** T-CP-055: the client portal at phone width (375 × 812). */

async function expectNoHorizontalScroll(page: Page, where: string): Promise<void> {
  const widths = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  expect(widths.scroll, `${where}: the page scrolls sideways`).toBeLessThanOrEqual(widths.client);
}

/** Every visible control is at least 24 × 24 CSS pixels (WCAG 2.5.8). */
async function expectControlsBigEnough(page: Page, where: string): Promise<void> {
  const small = await page.evaluate(() => {
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll('a[href], button, input, select, textarea, summary'))) {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (el instanceof HTMLInputElement && el.type === 'hidden') continue;
      if (r.width < 24 || r.height < 24) out.push(`${el.tagName.toLowerCase()} "${(el.textContent ?? el.getAttribute('aria-label') ?? '').trim().slice(0, 30)}" ${String(Math.round(r.width))}×${String(Math.round(r.height))}`);
    }
    return out;
  });
  expect(small, `${where}: controls under 24px`).toEqual([]);
}

test('T-CP-055 · Phone width, 375 px', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  await waitingCO(staff(tenant, 'admin'), pa.id, CO03);
  await raiseInvoice(tenant, pa, { taxable: '25000000' });
  const page = await asUser(ca.email, 'client-portal');
  await page.setViewportSize({ width: 375, height: 812 });

  await open(page, projectUrl(pa.id));
  await expect(page.getByRole('heading', { level: 1, name: 'Progress' })).toBeVisible();
  await expectNoHorizontalScroll(page, 'Progress');
  await expectControlsBigEnough(page, 'Progress');
  // the stats stack: one column, each below the one before
  const boxes = await page.locator('.stats .stat').evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) }; }));
  expect(boxes).toHaveLength(4);
  expect(new Set(boxes.map((b) => b.x)).size, 'the four stats share one left edge').toBe(1);
  expect(new Set(boxes.map((b) => b.w)).size, 'the four stats share one width').toBe(1);
  for (let i = 1; i < boxes.length; i += 1) expect(boxes[i]?.y ?? 0, `stat ${String(i)} is below stat ${String(i - 1)}`).toBeGreaterThan(boxes[i - 1]?.y ?? 0);

  await open(page, projectUrl(pa.id, 'variations'));
  const c = await readyCard(page, 'CO-03');
  await expectNoHorizontalScroll(page, 'Variations');
  await expectControlsBigEnough(page, 'Variations');
  // Approve and Decline are full width: each as wide as the card's form
  const form = await c.locator('form').boundingBox();
  const approve = await c.getByRole('button', { name: 'Approve CO-03', exact: true }).boundingBox();
  const decline = await c.getByRole('button', { name: 'Decline', exact: true }).boundingBox();
  expect(form).not.toBeNull();
  for (const [name, box] of [['Approve', approve], ['Decline', decline]] as const) {
    expect(box, name).not.toBeNull();
    expect(Math.round(box?.width ?? 0), `${name} spans the form`).toBeGreaterThanOrEqual(Math.round((form?.width ?? 0) - 1));
  }

  await open(page, projectUrl(pa.id, 'billing'));
  await expect(page.getByRole('heading', { level: 1, name: 'Billing' })).toBeVisible();
  await expectNoHorizontalScroll(page, 'Billing');
  await expectControlsBigEnough(page, 'Billing');
});
