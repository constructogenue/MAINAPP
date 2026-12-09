import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { ORIGIN, RUN } from '../support/env';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Tenant } from '../support/tenants';
import {
  ERROR_PAGE,
  PROVISION,
  apiOf,
  field,
  forms,
  leadRow,
  openHandover,
  openLead,
  openLeadPage,
  ownTenant,
  submit,
  userOf,
  type Stage,
} from './_helpers-b';
import { expectToldSessionEnded, SESSION_ENDED_SAID } from '../support/auth';

/**
 * T-CRM-212…214: Leads and the board at phone and tablet width, and a session that
 * ends mid-edit.
 *
 * Every test runs in this worker's own tenant (`ownTenant`). The list is narrowed
 * to a test's own leads by their shared suffix (`?q=`), so the rows checked are
 * exactly the five it made.
 */

let own: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  own = await ownTenant();
});

/** No horizontal scroll on the page itself (a table or kanban may scroll inside its card). */
async function expectNoPageScroll(page: Page): Promise<void> {
  const { scroll, client } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(scroll, `the page scrolls sideways: ${String(scroll)} px of content in ${String(client)} px`).toBe(client);
}

/** A drawer fits the viewport, and its submit button can be brought into view. */
async function expectDrawerFits(page: Page, name: string | RegExp, submitLabel: string): Promise<void> {
  const drawer = page.getByRole('dialog', { name });
  await expect(drawer).toBeVisible();
  // measured once its slide-in (`drawer-in`, styles.css) has finished: mid-animation it sits partly off-screen
  await drawer.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((a) => a.finished));
  });
  const box = await drawer.boundingBox();
  const width = page.viewportSize()?.width ?? 0;
  if (box === null) throw new Error('the drawer has no box');
  // fitting the viewport is itself a bound: left edge at or right of 0, right edge at or left of the width
  expect(box.x, "the drawer's left edge").toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, "the drawer's right edge").toBeLessThanOrEqual(width);
  const button = drawer.getByRole('button', { name: submitLabel });
  await button.scrollIntoViewIfNeeded();
  await expect(button).toBeInViewport();
  await expectNoPageScroll(page);
}

const LABEL: Record<string, string> = {
  lead: 'New',
  qualified: 'Qualified',
  proposal_shared: 'Proposal sent',
  negotiation: 'Negotiating',
  won: 'Won',
};

test('T-CRM-212 · Leads at phone width', async ({ asUser, testId }) => {
  const sales = apiOf(own, 'sales');
  const stages: Stage[] = ['lead', 'qualified', 'proposal_shared', 'negotiation', 'negotiation'];
  const made = [];
  for (const [i, stage] of stages.entries()) made.push(await openLead(sales, testId, stage, {}, String(i + 1)));
  const page = await asUser(userOf(own, 'sales'));
  await page.setViewportSize({ width: 375, height: 812 });

  // the list, narrowed to these five by their shared suffix
  await page.goto(`/crm?q=${encodeURIComponent(`${testId} · ${RUN}`)}`);
  const rows = page.getByRole('table', { name: 'Leads' }).locator('tbody tr');
  await expect(rows).toHaveCount(5);
  for (const lead of made) {
    const row = rows.filter({ has: page.locator(`a[href="/crm/${lead.id}"]`) });
    // "<Stage>[ · owner]": these leads have no owner
    await expect(row.locator('.sub.alt')).toHaveText(LABEL[lead.stage] ?? lead.stage);
  }
  await expectNoPageScroll(page);
  // New lead, in its drawer
  await page.getByRole('button', { name: 'New lead' }).first().click();
  await expectDrawerFits(page, 'New lead', 'Add to pipeline');
  await page.keyboard.press('Escape');

  // a lead, and Hand over to delivery
  const first = made[3];
  if (first === undefined) throw new Error('no lead made');
  await openLeadPage(page, first.id);
  await expectNoPageScroll(page);
  await openHandover(page);
  await expectDrawerFits(page, first.clientName, 'Hand it over');
});

test('T-CRM-213 · Board at tablet width', async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'qualified');
  const page = await asUser(userOf(own, 'sales'));
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.goto('/crm/board');
  await expect(page.locator('.kanban')).toBeVisible();
  await expect(page.locator(`.kanban a.kcard[href="/crm/${lead.id}"]`)).toHaveCount(1);
  await expectNoPageScroll(page);
  // every card on the board (the worker's tenant holds other tests' leads too)
  const cards = page.locator('.kanban a.kcard');
  const n = await cards.count();
  for (let i = 0; i < n; i += 1) {
    const box = await cards.nth(i).boundingBox();
    // the tap-target floor (24 px, WCAG 2.5.8) is itself the requirement
    expect(box?.height ?? 0, `card ${String(i)} height`).toBeGreaterThanOrEqual(24);
    expect(box?.width ?? 0, `card ${String(i)} width`).toBeGreaterThanOrEqual(24);
  }
});

test('T-CRM-214 · Session expired mid-edit', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const lead = await openLead(apiOf(own, 'sales'), testId, 'negotiation');
  const before = await leadRow(lead.id);
  const page = await asUser(userOf(own, 'sales'));
  await openLeadPage(page, lead.id);
  await page.context().clearCookies();
  const edit = forms.edit(page);
  const typed = 'Client asked for a revised layout of the 4th floor';
  await field(edit, 'notes').fill(typed);
  await submit(edit).click();
  await expect(page.getByText(ERROR_PAGE).or(page.getByText(/session/i)).first()).toBeVisible();
  await expectNotThrottled(page);
  await bug('N-12', {
    symptom: async () => {
      await expect(page.getByText(ERROR_PAGE).first()).toBeVisible();
      // the typed notes are lost with the page
      await expect(page.locator('textarea[name="notes"]')).toHaveCount(0);
    },
    fixed: async () => {
      await expectToldSessionEnded(page);
      await expect(field(forms.edit(page), 'notes')).toHaveValue(typed);
      // a one-button action that redraws the page after a refusal (`deleteLead`) is answered the same way, beside it: no redraw
      // for a refusal that identifies nobody, whose layout would answer the action with a redirect to sign-in (N-12)
      const remove = page.locator('main form.row-action').filter({ has: page.getByRole('button', { name: 'Delete', exact: true }) });
      await remove.getByRole('button', { name: 'Delete', exact: true }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(remove.getByRole('alert').getByText(SESSION_ENDED_SAID)).toHaveCount(1);
      await expect(remove.getByRole('alert').getByRole('link', { name: 'Sign in again in a new tab', exact: true })).toHaveAttribute('href', '/sign-in');
      await expect(page.getByText(ERROR_PAGE)).toHaveCount(0);
      await expect(page).toHaveURL(`${ORIGIN.web}/crm/${lead.id}`);
      await expect(field(forms.edit(page), 'notes')).toHaveValue(typed);
    },
  });
  expect(await leadRow(lead.id)).toEqual(before);
});
