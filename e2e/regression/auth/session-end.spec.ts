import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { ORIGIN } from '../support/env';
import { bug } from '../support/known-bugs';
import { expectToldSessionEnded, signIn, signInAgainLink, signInThroughForm } from '../support/auth';
import { uniqueName } from '../support/ids';
import { ERROR_PAGE, closeContexts, principalByEmail, userOf } from './_helpers';

/**
 * T-AUTH: a server-action form submitted after the session has ended (N-12).
 * `context.clearCookies()` stands in for the cookie's expiry, or a sign-out in
 * another tab. The form's action runs (the proxy sends a POST on to it), the API
 * sees no credential, and the form says so beside what was typed, with a way to
 * sign in again in a new tab; signed in there, the same press sends it. A reload
 * instead goes to sign-in and back to the page, without what was typed.
 */

test.afterEach(async () => {
  await closeContexts();
});

const SESSION_ENDED = /session (has )?ended|sign in again/i;

interface TaskWire {
  readonly id: string;
  readonly title: string;
}

/** A task's row on `/tasks`, expanded (the list's rows are `<details>`: `tasks/page.tsx`). */
async function openTask(page: Page, title: string): Promise<Locator> {
  const li = page.locator('ul.list.tasks > li').filter({ has: page.locator('summary').getByText(title, { exact: true }) });
  await expect(li).toHaveCount(1);
  await li.locator('summary').click();
  await expect(li.locator('details')).toHaveAttribute('open', '');
  return li;
}

test('T-AUTH-025 · A form submitted after the session ended (Tasks)', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  // a short ceiling rather than the minute: the symptom was a crash, and the fix answers at once
  test.setTimeout(30_000);
  const admin = api(userOf(tenant, 'admin'));
  const site = await principalByEmail(tenant.id, userOf(tenant, 'site'));
  const task = expectStatus(
    await admin.post<TaskWire>('/api/v1/workflow/tasks', { title: uniqueName('Walk the site with the fire consultant', testId), assignedTo: String(site?.['id']) }),
    201,
    'raise task',
  );
  try {
    const page = await as('site');
    await page.goto('/tasks');
    const li = await openTask(page, task.title);
    await li.locator('[name="notes"]').fill('Site visit moved to Thursday');
    await page.context().clearCookies();
    await li.getByRole('button', { name: 'Save task' }).click();
    await expect(page.getByText(ERROR_PAGE).or(page.getByText(SESSION_ENDED)).first()).toBeVisible();
    const crashed = await page.getByText(ERROR_PAGE).count();

    // plainly, either way: nothing was written without a session
    const row = await db.one(`SELECT notes FROM workflow.tasks WHERE id = $1`, [task.id]);
    expect(row['notes']).toBe('');

    await bug('N-12', {
      symptom: async () => {
        expect(crashed).toBe(1);
        // reload, sign in again, come back: the note is gone
        await page.reload();
        await expect(page).toHaveURL(/\/sign-in\?next=%2Ftasks/);
        await signIn(page.context(), 'web', userOf(tenant, 'site'));
        await page.goto('/tasks');
        const again = await openTask(page, task.title);
        await expect(again.locator('[name="notes"]')).toHaveValue('');
      },
      fixed: async () => {
        expect(crashed).toBe(0);
        await expectToldSessionEnded(page);
        await expect(li.locator('[name="notes"]')).toHaveValue('Site visit moved to Thursday');
        // the way back keeps the note: sign-in opens in a new tab, this page stays, and once signed in there, through that tab's
        // own form, the same press saves it
        const [signInTab] = await Promise.all([page.context().waitForEvent('page'), signInAgainLink(page).click()]);
        await expect(signInTab).toHaveURL(`${ORIGIN.web}/sign-in`);
        await signInThroughForm(signInTab, 'web', userOf(tenant, 'site'));
        await expect(signInTab).not.toHaveURL(/\/sign-in/);
        await signInTab.close();
        await expect(li.locator('[name="notes"]')).toHaveValue('Site visit moved to Thursday');
        await li.getByRole('button', { name: 'Save task' }).click();
        await expect(page.locator('main').getByText('Saved.', { exact: true })).toBeVisible();
        await expect.poll(async () => (await db.one(`SELECT notes FROM workflow.tasks WHERE id = $1`, [task.id]))['notes']).toBe('Site visit moved to Thursday');
        // and the page says so after a reload
        await page.reload();
        const again = await openTask(page, task.title);
        await expect(again.locator('[name="notes"]')).toHaveValue('Site visit moved to Thursday');
      },
    });
  } finally {
    await admin.del(`/api/v1/workflow/tasks/${task.id}`);
  }
});

test('T-AUTH-026 · A form submitted after the session ended (Company)', { tag: ['@bug'] }, async ({ tenant, as }) => {
  // a short ceiling rather than the minute: the symptom was a crash, and the fix answers at once
  test.setTimeout(30_000);
  const typed = '4th Floor, Prestige Obelisk, Kasturba Road, Bengaluru 560001';
  const read = async () => (await db.maybe(`SELECT address FROM tenancy.company_profile WHERE tenant_id = $1`, [tenant.id]))?.['address'] ?? null;
  const before = await read();
  expect(before).not.toBe(typed);

  const page = await as('admin');
  await page.goto('/settings/company');
  const address = page.getByLabel('Registered address');
  await address.fill(typed);
  await page.context().clearCookies();
  await page.getByRole('button', { name: 'Save these details' }).click();
  await expect(page.getByText(ERROR_PAGE).or(page.getByText(SESSION_ENDED)).first()).toBeVisible();
  const crashed = await page.getByText(ERROR_PAGE).count();

  // plainly, either way: the stored address is unchanged
  expect(await read()).toBe(before);

  await bug('N-12', {
    symptom: async () => {
      expect(crashed).toBe(1);
      await page.reload();
      await expect(page).toHaveURL(/\/sign-in\?next=%2Fsettings%2Fcompany/);
      await signIn(page.context(), 'web', userOf(tenant, 'admin'));
      await page.goto('/settings/company');
      // the typed address is lost: the field holds what was stored before
      await expect(page.getByLabel('Registered address')).toHaveValue(String(before ?? ''));
    },
    fixed: async () => {
      expect(crashed).toBe(0);
      await expectToldSessionEnded(page);
      await expect(address).toHaveValue(typed);
      // a reload instead goes to sign-in, keeping the way back to this page (but not what was typed)
      await page.reload();
      await expect(page).toHaveURL(`${ORIGIN.web}/sign-in?next=%2Fsettings%2Fcompany`);
    },
  });
});
