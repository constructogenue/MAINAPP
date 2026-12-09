import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import {
  accountButton,
  accountMenu,
  newMenu,
  open,
  poolProject,
  searchBox,
  searchLabels,
  searchResults,
  topBar,
  typeSearch,
  userOf,
} from './_helpers';

/**
 * The bar's search over screens, the keyboard model (`/`, `?`, Esc), the
 * theme control and the account menu. Pool tenant, read-only: nobody here
 * changes a preference (the shortcut switch is exercised in
 * `preferences.spec.ts`, on logins of its own).
 */

const help = (page: Page) => page.locator('dialog.help');

/** Put focus on the page itself, not on a control. */
async function focusBody(page: Page): Promise<void> {
  await page.locator('main#content').click({ position: { x: 5, y: 5 } });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

test('T-SHELL-060 · Search: reach a screen by name', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await typeSearch(page, 'numbering');
  const first = searchResults(page).getByRole('option').first();
  await expect(first.locator('span')).toHaveText('Numbering');
  await expect(first.locator('small')).toHaveText('Settings');
  await searchBox(page).press('Enter');
  await expect(page).toHaveURL(/\/settings\/number-series$/);
});

test('T-SHELL-061 · Search: arrow keys and a mouse pick', async ({ as, tenant }) => {
  const project = await poolProject(tenant);
  const page = await as('admin');
  await open(page, '/');
  await typeSearch(page, 'bills');
  // the pool holds one project: "Bills" (exact) first, then that project's Bills
  expect(await searchLabels(page)).toEqual(['Bills', `${project.code} · Bills`]);
  await searchBox(page).press('ArrowDown');
  await searchBox(page).press('Enter');
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/bills$`));
  await expect(searchBox(page)).toHaveValue('');
  await open(page, '/');
  await typeSearch(page, 'bills');
  await searchResults(page).getByRole('option').nth(1).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/bills$`));
  await expect(searchBox(page)).toHaveValue('');
});

test('T-SHELL-062 · Search: Escape clears, then blurs, and never navigates', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/documents');
  const before = page.url();
  await typeSearch(page, 'orders');
  await searchBox(page).press('Escape');
  await expect(searchBox(page)).toHaveValue('');
  await expect(searchResults(page)).toHaveCount(0);
  await expect(searchBox(page)).toBeFocused();
  await searchBox(page).press('Escape');
  await expect(searchBox(page)).not.toBeFocused();
  expect(page.url()).toBe(before);
});

test('T-SHELL-064 · Search: the scope button cycles', async ({ as, tenant }) => {
  const project = await poolProject(tenant);
  const page = await as('admin');
  await open(page, `/projects/${project.id}/boq`);
  const scope = topBar(page).getByRole('button', { name: /^Choose where to search/ });
  await expect(searchBox(page)).toHaveAttribute('placeholder', `Search in ${project.code} ( / )`);
  await scope.click();
  await expect(searchBox(page)).toHaveAttribute('placeholder', 'Search everything ( / )');
  await scope.click();
  await expect(searchBox(page)).toHaveAttribute('placeholder', `Search in BOQ · ${project.code} ( / )`);
  await scope.click();
  await expect(searchBox(page)).toHaveAttribute('placeholder', `Search in ${project.code} ( / )`);
});

/**
 * The page's timers on a clock the test moves, paused once the page is up: the search's close, 120 ms after focus
 * leaves it, is then reached on purpose, after what the test does next, rather than by how fast the test happens to run.
 */
async function onPausedClock(page: Page, path: string): Promise<void> {
  await page.clock.install();
  await open(page, path);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
}

test('T-SHELL-192 · Search: focus back in the box before the close keeps the list open', async ({ as, tenant }) => {
  const project = await poolProject(tenant);
  const page = await as('admin');
  await onPausedClock(page, `/projects/${project.id}/boq`);
  await typeSearch(page, 'BOQ');
  // focus leaves the search for the page: the close is set, and the paused clock holds it
  await page.locator('main#content').click({ position: { x: 5, y: 5 } });
  await expect(searchBox(page)).not.toBeFocused();
  // and comes straight back, as a quick hand does (T-SHELL-071 did, once in several runs: 2026-11-28)
  await searchBox(page).click();
  await expect(searchResults(page)).toBeVisible();
  // past the close and the records read's pause: the read's answer is in the list, so the close has had its turn
  await page.clock.runFor(1000);
  await expect(searchResults(page)).toHaveAttribute('aria-busy', 'false');
  await expect(searchBox(page)).toBeFocused();
  await expect(searchBox(page)).toHaveAttribute('aria-expanded', 'true');
});

test('T-SHELL-193 · Search: the scope button, pressed or reached by Tab, keeps the list open on the new scope', async ({ as, tenant }) => {
  const project = await poolProject(tenant);
  const page = await as('admin');
  await onPausedClock(page, `/projects/${project.id}/boq`);
  const scope = topBar(page).getByRole('button', { name: /^Choose where to search/ });
  // Each step waits for the records read to answer a question the step asked, so its answer comes after the 120 ms
  // close would have run. On a BOQ page "Search in BOQ · <code>" and "Search in <code>" ask the same question (the BOQ
  // has no record kind of its own), so a step that only moves between those two would have nothing new to wait for.
  // By the keyboard: Tab reaches the button, which is still the search; Enter takes "Search in <code>" to everything.
  await typeSearch(page, 'BOQ');
  await searchBox(page).press('Tab');
  await expect(scope).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(searchBox(page)).toHaveAttribute('placeholder', 'Search everything ( / )');
  await page.clock.runFor(1000);
  await expect(searchResults(page)).toHaveAttribute('aria-busy', 'false');
  await expect(searchBox(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(scope).toBeFocused();
  // pressed from the page: the press puts focus in the box, so what is typed next is the search's, not the page's
  await page.keyboard.press('Escape');
  await page.locator('main#content').click({ position: { x: 5, y: 5 } });
  await scope.click();
  await expect(searchBox(page)).toHaveAttribute('placeholder', `Search in BOQ · ${project.code} ( / )`);
  await expect(searchBox(page)).toBeFocused();
  await page.keyboard.type('BOQ');
  await expect(searchBox(page)).toHaveValue('BOQ');
  await expect(searchResults(page)).toBeVisible();
  // pressed with the list open: it stays open on the new scope, and focus stays in the box (the wait is the read the
  // typing asked, which the paused clock has held)
  await scope.click();
  await expect(searchBox(page)).toHaveAttribute('placeholder', `Search in ${project.code} ( / )`);
  await page.clock.runFor(1000);
  await expect(searchResults(page)).toHaveAttribute('aria-busy', 'false');
  await expect(searchBox(page)).toBeFocused();
});

test('T-SHELL-195 · Search: Escape on the scope button clears and closes, then leaves the search', async ({ as, tenant }) => {
  const project = await poolProject(tenant);
  const page = await as('admin');
  await onPausedClock(page, `/projects/${project.id}/boq`);
  const scope = topBar(page).getByRole('button', { name: /^Choose where to search/ });
  const before = page.url();
  await typeSearch(page, 'BOQ');
  await searchBox(page).press('Tab');
  await expect(scope).toBeFocused();
  // the list is the top-most thing: Escape empties the box and closes it, wherever in the search focus is
  await page.keyboard.press('Escape');
  await expect(searchBox(page)).toHaveValue('');
  await expect(searchResults(page)).toHaveCount(0);
  await expect(scope).toBeFocused();
  // then the search itself: the second Escape takes focus out of it, and nothing navigates
  await page.keyboard.press('Escape');
  await expect(scope).not.toBeFocused();
  await expect(searchBox(page)).not.toBeFocused();
  expect(page.url()).toBe(before);
});

test('T-SHELL-196 · Search: a press on a row nobody can choose keeps the list open', async ({ as, tenant }) => {
  const project = await poolProject(tenant);
  const page = await as('admin');
  await onPausedClock(page, `/projects/${project.id}/boq`);
  await typeSearch(page, 'qqqqzz');
  // the read has not answered on the paused clock, so the list's one row says it is searching: a row nobody can choose
  const row = searchResults(page).locator('li.none');
  await expect(row).toHaveText('Searching for “qqqqzz”…');
  // a press where the row is, as a hand makes it (a locator's click waits for the row to be enabled, and it never is)
  const at = await row.boundingBox();
  if (at === null) throw new Error('the "Searching for" row has no box');
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  await page.clock.runFor(1000);
  await expect(searchResults(page)).toHaveAttribute('aria-busy', 'false');
  await expect(row).toHaveText('Nothing matches “qqqqzz” — try a screen, a project code or a setting.');
  await expect(searchBox(page)).toBeFocused();
});

test('T-SHELL-197 · Search: Tab past the scope button leaves the search, the long list no stop of its own', async ({ as }) => {
  const page = await as('admin');
  await onPausedClock(page, '/');
  const scope = topBar(page).getByRole('button', { name: /^Choose where to search/ });
  // twelve options: the list is taller than its 420 px and scrolls, which is what could make it a Tab stop
  await typeSearch(page, 'a');
  await expect(searchResults(page).getByRole('option')).toHaveCount(12);
  await searchBox(page).press('Tab');
  await expect(scope).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(topBar(page).locator('.search :focus')).toHaveCount(0);
  // out of the search, so the close it set runs
  await page.clock.runFor(1000);
  await expect(searchResults(page)).toHaveCount(0);
});

test('T-SHELL-065 · Search: matches outside the scope are marked "elsewhere"', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/purchase-orders');
  await typeSearch(page, 'tax');
  const items = searchResults(page).locator('li');
  await expect(items.nth(0)).toHaveText('Nothing in Orders — elsewhere:');
  // Plan deviation (exact list): the plan names "Tax deducted" next; by the search's
  // own ranking the exact name "Tax" (Settings › Tax) comes first, then "Tax deducted".
  await expect(items.nth(1).locator('span')).toHaveText('Tax');
  await expect(items.nth(2).locator('span')).toHaveText('Tax deducted');
});

test('T-SHELL-067 · `/` focuses the search from the page', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/documents');
  // something in the box, so "its text selected" is observable
  await searchBox(page).fill('orders');
  await focusBody(page);
  await expect(searchBox(page)).not.toBeFocused();
  await page.keyboard.press('/');
  await expect(searchBox(page)).toBeFocused();
  await expect(searchBox(page)).toHaveValue('orders');
  const selection = await searchBox(page).evaluate((el) => [(el as HTMLInputElement).selectionStart, (el as HTMLInputElement).selectionEnd]);
  expect(selection).toEqual([0, 6]);
});

test('T-SHELL-068 · `/` inside a text field types itself', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/tasks');
  await page.locator('header.pgh').getByRole('button', { name: 'New task' }).click();
  const drawer = page.getByRole('dialog', { name: 'New task' });
  await expect(drawer).toBeVisible();
  const title = drawer.locator('[name="title"]');
  await title.click();
  await page.keyboard.type('Site/Recce');
  await expect(title).toHaveValue('Site/Recce');
  await expect(searchBox(page)).not.toBeFocused();
});

test('T-SHELL-069 · L1 search: nothing matches', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await typeSearch(page, 'qqqqzz');
  await expect(searchResults(page).getByRole('option')).toHaveText(['Nothing matches “qqqqzz” — try a screen, a project code or a setting.']);
});

test('T-SHELL-070 · L2 search: a hit, a miss, a partial and a different case', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  for (const typed of ['Tax deducted', 'TAX DEDUCTED', 'deduct']) {
    await typeSearch(page, typed);
    await expect(searchResults(page).getByRole('option').first().locator('span'), typed).toHaveText('Tax deducted');
  }
  await typeSearch(page, 'deductx');
  await expect(searchResults(page).getByRole('option')).toHaveText(['Nothing matches “deductx” — try a screen, a project code or a setting.']);
});

test('T-SHELL-072 · Search ranking (in place of L4): exact, then prefix, then contains', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await typeSearch(page, 'orders');
  const labels = (await searchLabels(page)).map((l) => l.toLowerCase());
  expect(labels[0]).toBe('orders');
  const rank = (l: string): number => (l === 'orders' ? 0 : l.startsWith('orders') ? 1 : l.includes('orders') ? 2 : 3);
  const ranks = labels.map(rank);
  expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
});

test('T-SHELL-075 · `?` opens the keyboard list', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await focusBody(page);
  await page.keyboard.press('?');
  const dialog = page.getByRole('dialog', { name: 'Keyboard' });
  await expect(dialog).toBeVisible();
  await expect(help(page)).toHaveAttribute('open', '');
  await expect(dialog.locator('dt')).toHaveText(['/', '?', 'Esc', 'Tab', '↑ ↓', 'Space']);
});

test('T-SHELL-076 · Escape closes the keyboard list without navigating', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await focusBody(page);
  await page.keyboard.press('?');
  await expect(help(page)).toHaveAttribute('open', '');
  const before = page.url();
  await page.keyboard.press('Escape');
  await expect(help(page)).not.toHaveAttribute('open', /.*/);
  expect(page.url()).toBe(before);
});

test('T-SHELL-077 · The Close button closes the keyboard list', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await focusBody(page);
  await page.keyboard.press('?');
  await page.getByRole('dialog', { name: 'Keyboard' }).getByRole('button', { name: 'Close' }).click();
  await expect(help(page)).not.toHaveAttribute('open', /.*/);
});

test('T-SHELL-078 · `?` inside a field types itself', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await searchBox(page).click();
  await page.keyboard.press('?');
  await expect(searchBox(page)).toHaveValue('?');
  await expect(help(page)).not.toHaveAttribute('open', /.*/);
});

test('T-SHELL-080 · "New · C" advertises a C shortcut that does nothing', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await expect(topBar(page).locator('button.new-sq')).toHaveAttribute('title', 'New · C');
  await focusBody(page);
  await page.keyboard.press('c');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-15', {
    symptom: async () => {
      // proving that nothing opened: give the menu the time a keystroke would take
      await page.waitForTimeout(500);
      await expect(newMenu(page)).toHaveCount(0);
    },
    fixed: async () => {
      await expect(newMenu(page)).toBeVisible();
    },
  });
});

test('T-SHELL-081 · Theme: Dark, Light and System apply', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await accountButton(page).click();
  const html = page.locator('html');
  await accountMenu(page).getByRole('radio', { name: 'Dark' }).check();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await accountMenu(page).getByRole('radio', { name: 'Light' }).check();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await accountMenu(page).getByRole('radio', { name: 'System' }).check();
  await expect(html).not.toHaveAttribute('data-theme', /.*/);
});

test('T-SHELL-082 · The theme control forgets its choice when reopened', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await accountButton(page).click();
  await accountMenu(page).getByRole('radio', { name: 'Dark' }).check();
  await page.keyboard.press('Escape');
  await expect(accountMenu(page)).toHaveCount(0);
  await accountButton(page).click();
  // plainly: the page stays dark
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-15', {
    symptom: async () => {
      await expect(accountMenu(page).getByRole('radio', { name: 'System' })).toBeChecked();
      await expect(accountMenu(page).getByRole('radio', { name: 'Dark' })).not.toBeChecked();
    },
    fixed: async () => {
      await expect(accountMenu(page).getByRole('radio', { name: 'Dark' })).toBeChecked();
    },
  });
});

test('T-SHELL-083 · The theme is not kept across a reload (by design)', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await accountButton(page).click();
  await accountMenu(page).getByRole('radio', { name: 'Dark' }).check();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', /.*/);
  expect(await page.evaluate(() => window.localStorage.length)).toBe(0);
});

test('T-SHELL-084 · Account menu: Your preferences', async ({ as }) => {
  const page = await as('engineer');
  await open(page, '/');
  await accountButton(page).click();
  await accountMenu(page).getByRole('menuitem', { name: /Your preferences/ }).click();
  await expect(page).toHaveURL(/\/preferences$/);
  await expect(page.locator('main h1')).toHaveText('Your preferences');
});

test('T-SHELL-085 · The account menu shows who and where', async ({ as, tenant }) => {
  const page = await as('finance');
  await open(page, '/');
  await accountButton(page).click();
  const menu = accountMenu(page);
  // the name the invitation gave (`finance <slug>`), the role, the tenant's legal name
  await expect(menu.locator('.menu-t')).toHaveText(`finance ${tenant.slug}`);
  await expect(menu.locator('.menu-sub')).toHaveText('finance');
  await expect(menu.locator('.menu-org')).toHaveText(tenant.name);
});

test('T-SHELL-189 · L7 search: a failed search read reads as "nothing matches"', { tag: ['@bug'] }, async ({ as, asUser, tenant }) => {
  // Two layers drop the failure (CF-RG-13): the browser's `search.tsx` reads any
  // non-OK answer as `{items: []}`, and the app's own `/api/search` route answers
  // 200 `{items: []}` when its read of the API fails. The first half fails the
  // browser's fetch; the second makes the upstream read really fail, on the
  // dead-API copy of the app (plan §6).
  const page = await as('proc');
  await page.route('**/api/search**', (route) => route.fulfill({ status: 500, body: 'Internal Server Error' }));
  await open(page, '/purchase-orders');
  const failed = page.waitForResponse((r) => r.url().includes('/api/search?') && r.status() === 500);
  await typeSearch(page, 'PO-0001');
  await failed;

  const dead = await asUser(userOf(tenant, 'proc'), 'web', { dead: true });
  await open(dead, '/purchase-orders');
  const deadAnswer = dead.waitForResponse((r) => r.url().includes('/api/search?') && r.url().includes('q=po-0001'));
  await typeSearch(dead, 'PO-0001');
  await deadAnswer;
  const direct = await dead.request.get('/api/search?q=po-0001&scope=orders');

  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await expectNotThrottled(dead);
  const nothing = ['Nothing matches “PO-0001” — try a screen, a project code or a setting.'];
  await bug('CF-RG-13', {
    symptom: async () => {
      await expect(searchResults(page).getByRole('option')).toHaveText(nothing);
      await expect(searchResults(dead).getByRole('option')).toHaveText(nothing);
      expect(direct.status()).toBe(200);
      expect(await direct.json()).toEqual({ scope: 'orders', items: [] });
    },
    fixed: async () => {
      for (const p of [page, dead]) {
        await expect(searchResults(p)).toContainText('could not be searched');
        await expect(searchResults(p)).not.toContainText('Nothing matches “PO-0001”');
      }
      // a fix may keep 200 and say so in the body; what must go is the silent empty list
      expect(direct.status() === 200 ? await direct.json() : null).not.toEqual({ scope: 'orders', items: [] });
    },
  });
});
