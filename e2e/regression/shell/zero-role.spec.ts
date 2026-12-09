import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import { h1, open } from './_helpers';

/**
 * A staff login holding no role at all, typing the addresses of screens its
 * (empty) module grants do not reach (N-01: the grants are enforced only by
 * the sidebar). Pool tenant, read-only.
 */

test('T-SHELL-009 · Approvals for a login with no role', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('zero');
  await open(page, '/approvals');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      await expect(h1(page)).toHaveText('Approvals');
      await expect(page.locator('main .stat .l')).toHaveText(['Waiting for approval', 'Oldest waiting', 'Who they wait on']);
      await expect(page.locator('main section.card.lv-list[aria-label="Waiting for you"]')).toHaveCount(1);
    },
    fixed: async () => {
      await expect(page.getByText('Not here', { exact: true })).toBeVisible();
    },
  });
});

test('T-SHELL-012 · Notifications for a login with no role', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('zero');
  await open(page, '/notifications');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      await expect(h1(page)).toHaveText('Notifications');
      await expect(page.locator('main .empty .es-h')).toHaveText('You’re up to date');
    },
    fixed: async () => {
      await expect(page.getByText('Not here', { exact: true })).toBeVisible();
    },
  });
});
