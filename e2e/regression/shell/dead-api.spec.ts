import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { elementHydrated } from '../support/hydration';
import { rerouteActionsToDead } from '../support/dead-api';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { ERROR_PAGE, UNREACHABLE, expectNoCrash, extraUser, open, preferencesOf, userOf } from './_helpers';

/**
 * Every T-SHELL screen with the API unreachable (E5, L7): the dead-API copy of
 * the staff app (plan §2.3, §6), pointed at a closed port. Each must say the
 * API cannot be reached, and never read as an empty list.
 */

async function unreachable(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.locator('main .empty .es-h')).toHaveText(UNREACHABLE);
  await expect(page.locator('main .empty p').first()).toHaveText(
    'The API is not reachable. Nothing was saved. Check your connection and try again — your work on this page is still here.',
  );
  await expectNoCrash(page);
  expect(await page.getByText(ERROR_PAGE).count()).toBe(0);
}

const API_DOWN_WORDS = 'The API is not reachable. Nothing was saved.';

test('T-SHELL-005 · Today with the API unreachable', async ({ asUser, tenant }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await unreachable(page, '/');
});

test('T-SHELL-010 · Approvals with the API unreachable', async ({ asUser, tenant }) => {
  const page = await asUser(userOf(tenant, 'director'), 'web', { dead: true });
  await unreachable(page, '/approvals');
});

test('T-SHELL-014 · Your preferences with the API unreachable', async ({ asUser, tenant }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await unreachable(page, '/preferences');
});

test('T-SHELL-124 · L7 notifications: a failed read does not say "up to date"', async ({ asUser, tenant }) => {
  const page = await asUser(userOf(tenant, 'finance'), 'web', { dead: true });
  await unreachable(page, '/notifications');
  await expect(page.locator('main').getByText('You’re up to date')).toHaveCount(0);
});

test('T-SHELL-138 · E5 decision: API unreachable', async ({ asUser, tenant }) => {
  const page = await asUser(userOf(tenant, 'finance'), 'web', { dead: true });
  await unreachable(page, '/approvals');
  await expect(page.locator('main aside.pane')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
});

test('T-SHELL-145 · L7 approvals: a failed read does not say "Nothing is waiting"', async ({ asUser, tenant }) => {
  const page = await asUser(userOf(tenant, 'director'), 'web', { dead: true });
  await unreachable(page, '/approvals');
  await expect(page.locator('main').getByText('Nothing is waiting')).toHaveCount(0);
});

test('T-SHELL-171 · E5 preferences: API unreachable', { tag: ['@bug'] }, async ({ asUser, tenant }) => {
  // the page itself on the dead-API copy: the page-level state, no Keyboard form
  const dead = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await unreachable(dead, '/preferences');
  await expect(dead.locator('main input[name="on"]')).toHaveCount(0);
  await expect(dead.locator('main').getByRole('button', { name: 'Save' })).toHaveCount(0);

  // the form's own E5: the page served live, its Save answered by the dead-API copy
  // (`rerouteActionsToDead`) — CF-CRM-15's fourth item, "Save says Saved even when
  // the write failed"
  // a login of its own: other tests write the pool admin's preferences (the sidebar's
  // open sections) at the same time, which would move the row this test compares
  const email = await extraUser(tenant, 'admin', 'prefs-e5');
  const before = await preferencesOf(tenant, email);
  const page = await asUser(email);
  await open(page, '/preferences');
  await rerouteActionsToDead(page, 'web');
  const toggle = page.locator('main input[name="on"][role="switch"]');
  const wasOn = await toggle.isChecked();
  await toggle.setChecked(!wasOn);
  await page.locator('main').getByRole('button', { name: 'Save' }).click();
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  // CF-CRM-15's fourth item, closed with RPT-F-1; the ID stays open for its other three, which have their own rows. The page drawn
  // right after the redirect comes from the dead copy too, so it shows the unreachable state; a reload is a plain GET to the live app.
  await expect(page).toHaveURL(/\/preferences\?saved=not$/);
  await expect(page.getByText(UNREACHABLE).or(page.locator('main [role="alert"]')).first()).toBeVisible();
  await page.reload();
  await expect(page.getByText('Not saved. The setting is as it was; try again.')).toBeVisible();
  await expect(page.getByText('Saved — it applies everywhere from now.')).toHaveCount(0);
  expect(await preferencesOf(tenant, email)).toEqual(before);

  // the other two a person presses for: a star, and the columns. Each says so, and nothing moves
  await open(page, '/reports');
  const favourite = page.locator('main').getByRole('button', { name: /^Favourite / }).first();
  await elementHydrated(favourite);
  await favourite.click();
  await expect(page.locator('main .notice[role="alert"]').first()).toContainText(API_DOWN_WORDS);
  await expect(favourite).toHaveAttribute('aria-pressed', 'false');
  // a list with a row, as an empty one draws no column control
  const lead = await api(email).post('/api/v1/projects/leads', { clientName: `Dead API columns ${email}`, stage: 'lead', estimatedValue: '100000', probabilityPct: 10 });
  expect(lead.status, lead.text).toBe(201);
  await open(page, '/crm');
  await page.locator('main details.colwrap summary').click();
  const pop = page.locator('main details.colwrap').getByRole('dialog', { name: 'Columns' });
  await elementHydrated(pop.getByRole('button', { name: 'Apply' }));
  await pop.getByLabel('Owner').uncheck();
  await pop.getByRole('button', { name: 'Apply' }).click();
  await expect(pop.getByRole('alert')).toContainText(API_DOWN_WORDS);
  await expect(pop.getByLabel('Owner')).not.toBeChecked();
  expect(await preferencesOf(tenant, email)).toEqual(before);
});

test('T-SHELL-186 · E5 view: API unreachable', async ({ asUser, tenant }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await unreachable(page, '/crm');
  await expect(page.locator('main summary.view-switch')).toHaveCount(0);
});
