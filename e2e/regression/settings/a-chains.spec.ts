import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { api, expectStatus } from '../support/api';
import { bug } from '../support/known-bugs';
import { RUN } from '../support/env';
import { uniqueName } from '../support/ids';
import { activeChainId } from '../support/db';
import type { Tenant } from '../support/tenants';
import { DEFAULT_CHAIN, PROVISION_TIMEOUT, activeChain, card, formWith, refused, restoreChain, saved, userOf, workerTenant } from './_helpers-a';
import { formHydrated } from '../support/hydration';

/**
 * T-SET-080–084: Approval steps (CTL-288), one chain per row.
 *
 * Plan deviation: fixture `pool` → the worker tenant (`workerTenant`), because
 * the `b-*` chain rows (174–181) replace the same chains in the pooled tenant
 * at the same moment. Each row starts from a chain it writes through the API,
 * uses its own entity type where the plan leaves it open (083 on BOQ
 * schedules, 084 on Site imprest), and every chain is put back afterwards.
 * T-SET-086 (a payment actually paid) is in `a-chains-own.spec.ts`.
 */

test.describe.configure({ mode: 'default' });

let tenant: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await workerTenant();
});

test.afterAll(async () => {
  for (const type of Object.keys(DEFAULT_CHAIN)) await restoreChain(tenant, type);
});

interface Stage {
  name: string;
  sequence: number;
  approverRole: string;
  minApprovals: number;
  approvalCeilingPaise: string | null;
}

async function putChain(entityType: string, name: string, stages: Array<Omit<Stage, 'sequence' | 'approvalCeilingPaise'> & { approvalCeilingPaise?: string | null }>): Promise<void> {
  expectStatus(
    await api(userOf(tenant, 'admin')).put(`/api/v1/workflow/chains/${entityType}`, {
      name,
      stages: stages.map((s, i) => ({ approvalCeilingPaise: null, ...s, sequence: i + 1 })),
      expectedChainId: await activeChainId(tenant.id, entityType),
    }),
    [200, 201, 204],
    `put ${entityType} chain`,
  );
}

function chainForm(page: Page, section: string): Locator {
  return formWith(card(page, new RegExp(`^${section}$`)), 'Save chain');
}

function stageName(form: Locator, n: number): Locator {
  return form.getByLabel(`Stage ${String(n)} name`, { exact: true });
}
function stageRole(form: Locator, n: number): Locator {
  return form.getByLabel(`Stage ${String(n)} approver role`, { exact: true });
}
function stageQuorum(form: Locator, n: number): Locator {
  return form.getByLabel(`Stage ${String(n)} approvers needed`, { exact: true });
}
function stageCeiling(form: Locator, n: number): Locator {
  return form.getByLabel(`Stage ${String(n)} signs alone up to, in rupees`, { exact: true });
}

/** The Stepper preview above the form: each step's name and its note. */
async function expectPreview(page: Page, section: string, steps: Array<[string, string]>): Promise<void> {
  const items = card(page, new RegExp(`^${section}$`)).locator('ol.stepper li');
  await expect(items).toHaveCount(steps.length);
  await expect(items.locator('b')).toHaveText(steps.map(([name]) => name));
  await expect(items.locator('small')).toHaveText(steps.map(([, note]) => note));
}

/**
 * Each row first puts a chain whose name sorts after every earlier version
 * (`<base> · <RUN> · 08n previous`), and the form opens on it, the chain in
 * force; the row then saves under a name that sorts before it. The superseded
 * chain therefore sorts last by name, the order CF-RG-08 drew from: an
 * adversarial setup, under which the page must still draw the chain in force.
 */
function previousName(testId: string): string {
  return `Purchase order approval · ${RUN} · ${testId.slice(-3)} previous`;
}

test('T-SET-080 · Chain: save the purchase-order chain', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await putChain('purchase_order', previousName(testId), [{ name: 'Accounts check', approverRole: 'accountant', minApprovals: 1 }]);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/approvals');
  const form = chainForm(page, 'Purchase orders');
  await formHydrated(form);
  await expect(stageName(form, 1)).toHaveValue('Accounts check');
  await form.locator('[name="name"]').fill('Purchase order approval');
  await stageName(form, 1).fill('Finance check');
  await stageRole(form, 1).selectOption({ label: 'Finance' });
  await stageQuorum(form, 1).fill('1');
  await stageCeiling(form, 1).fill('');
  await form.getByRole('button', { name: 'Save chain' }).click();
  await expect(saved(form)).toHaveText('Saved. Purchase order approval now has 1 stage, and it applies to requests from now on.');
  const chain = await activeChain(tenant, 'purchase_order');
  expect(chain.name).toBe('Purchase order approval');
  expect(chain.stages).toEqual([{ name: 'Finance check', sequence: 1, approver_role: 'finance', min_approvals: 1, ceiling: null }]);
  // the preview, straight away and after a reload
  await expectNotThrottled(page);
  await bug('CF-RG-08', {
    symptom: async () => {
      await expectPreview(page, 'Purchase orders', [['Accounts check', 'Accountant · 1 approver']]);
      await page.reload();
      await expectPreview(page, 'Purchase orders', [['Accounts check', 'Accountant · 1 approver']]);
    },
    fixed: async () => {
      await expectPreview(page, 'Purchase orders', [['Finance check', 'Finance · 1 approver']]);
      await page.reload();
      await expectPreview(page, 'Purchase orders', [['Finance check', 'Finance · 1 approver']]);
      await expect(stageName(chainForm(page, 'Purchase orders'), 1)).toHaveValue('Finance check');
    },
  });
});

test('T-SET-081 · Chain: a ceiling in Indian grouping becomes paise', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const previous = previousName(testId);
  await putChain('purchase_order', previous, [{ name: 'Finance check', approverRole: 'finance', minApprovals: 1 }]);
  const name = `Purchase order approval · ${RUN} · ${testId.slice(-3)}`; // sorts just before `previous`
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/approvals');
  const form = chainForm(page, 'Purchase orders');
  await formHydrated(form);
  await expect(form.locator('[name="name"]')).toHaveValue(previous);
  await form.locator('[name="name"]').fill(name);
  await stageCeiling(form, 1).fill('5,00,000');
  await stageName(form, 2).fill('Director sign-off');
  await stageRole(form, 2).selectOption({ label: 'Director' });
  await form.getByRole('button', { name: 'Save chain' }).click();
  await expect(saved(form)).toHaveText(`Saved. ${name} now has 2 stages, and it applies to requests from now on.`);
  const chain = await activeChain(tenant, 'purchase_order');
  expect(chain.name).toBe(name);
  expect(chain.stages).toEqual([
    { name: 'Finance check', sequence: 1, approver_role: 'finance', min_approvals: 1, ceiling: '50000000' },
    { name: 'Director sign-off', sequence: 2, approver_role: 'director', min_approvals: 1, ceiling: null },
  ]);
  // re-read on the page after a reload
  await page.reload();
  await expectNotThrottled(page);
  await bug('CF-RG-08', {
    symptom: async () => {
      await expectPreview(page, 'Purchase orders', [['Finance check', 'Finance · 1 approver']]);
      await expect(chainForm(page, 'Purchase orders').locator('[name="name"]')).toHaveValue(previous);
    },
    fixed: async () => {
      await expectPreview(page, 'Purchase orders', [
        ['Finance check', 'Finance · 1 approver'],
        ['Director sign-off', 'Director · 1 approver'],
      ]);
      await expect(chainForm(page, 'Purchase orders').locator('[name="name"]')).toHaveValue(name);
    },
  });
});

test('T-SET-082 · Chain: the approver role snaps back, and the next save writes the old one', { tag: ['@bug'] }, async ({ asUser }) => {
  await restoreChain(tenant, 'payment_request');
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/approvals');
  const form = chainForm(page, 'Payment requests');
  await formHydrated(form);
  await expect(stageRole(form, 2)).toHaveValue('finance');
  await stageRole(form, 2).selectOption({ label: 'Director' });
  await form.getByRole('button', { name: 'Save chain' }).click();
  await expect(saved(form)).toHaveText('Saved. Payment approval now has 2 stages, and it applies to requests from now on.');
  // plainly: the first save wrote Director
  expect((await activeChain(tenant, 'payment_request')).stages[1]?.['approver_role']).toBe('director');
  const shownAfterSave = await stageRole(form, 2).inputValue();
  await form.locator('[name="name"]').fill('Payment approval (renamed)');
  await form.getByRole('button', { name: 'Save chain' }).click();
  await expect(saved(form)).toHaveText('Saved. Payment approval (renamed) now has 2 stages, and it applies to requests from now on.');
  const chain = await activeChain(tenant, 'payment_request');
  expect(chain.name).toBe('Payment approval (renamed)');
  await expectNotThrottled(page);
  // the form reset (CF-MNY-03) decides what the page draws after a save; the page
  // draws the chain in force although several versions share its name (CF-RG-08, fixed)
  await bug('CF-MNY-03', {
    symptom: async () => {
      expect(shownAfterSave).toBe('finance');
      expect(chain.stages[1]?.['approver_role']).toBe('finance');
    },
    fixed: async () => {
      expect(shownAfterSave).toBe('director');
      expect(chain.stages[1]?.['approver_role']).toBe('director');
      await page.reload();
      await expect(stageRole(chainForm(page, 'Payment requests'), 2)).toHaveValue('director');
    },
  });
});

test('T-SET-083 · Chain: clearing a stage shifts the roles', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  // a name of its own, sorting after every earlier version, so the page draws this chain (see T-SET-080)
  const name = uniqueName('BOQ approval', testId);
  await putChain('boq_schedule', name, [
    { name: 'Finance check', approverRole: 'finance', minApprovals: 1 },
    { name: 'Director sign-off', approverRole: 'director', minApprovals: 1 },
    { name: 'Accounts posting', approverRole: 'accountant', minApprovals: 1 },
  ]);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/approvals');
  const form = chainForm(page, 'BOQ schedules');
  await formHydrated(form);
  await expect(stageName(form, 2)).toHaveValue('Director sign-off');
  await stageName(form, 2).fill('');
  await form.getByRole('button', { name: 'Save chain' }).click();
  await expect(saved(form)).toHaveText(`Saved. ${name} now has 2 stages, and it applies to requests from now on.`);
  // plainly: the first save dropped the Director stage and kept Accounts posting as the accountant's
  expect((await activeChain(tenant, 'boq_schedule')).stages.map((s) => [s['name'], s['approver_role']])).toEqual([
    ['Finance check', 'finance'],
    ['Accounts posting', 'accountant'],
  ]);
  const rowTwoRole = await stageRole(form, 2).inputValue();
  const second = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/settings/approvals');
  await form.getByRole('button', { name: 'Save chain' }).click();
  await second;
  // two or three stages: which version the page drew after the first save decides it (T-SET-080's finding)
  await expect(saved(form)).toBeVisible();
  expect([2, 3].map((n) => `Saved. ${name} now has ${String(n)} stages, and it applies to requests from now on.`)).toContain((await saved(form).innerText()).trim());
  const after = await activeChain(tenant, 'boq_schedule');
  await expectNotThrottled(page);
  // as T-SET-082: CF-MNY-03's symptom while it is open
  await bug('CF-MNY-03', {
    symptom: async () => {
      // row 2 still holds the Director select, and the second save gives stage 2 the Director role
      expect(rowTwoRole).toBe('director');
      expect(after.stages[1]?.['approver_role']).toBe('director');
    },
    fixed: async () => {
      expect(rowTwoRole).toBe('accountant');
      expect(after.stages.map((s) => [s['name'], s['approver_role']])).toEqual([
        ['Finance check', 'finance'],
        ['Accounts posting', 'accountant'],
      ]);
    },
  });
});

test('T-SET-084 · Chain: "Approvers needed" 0 becomes 1 without a word', { tag: ['@bug'] }, async ({ asUser }) => {
  await restoreChain(tenant, 'site_imprest');
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/approvals');
  const form = chainForm(page, 'Site imprest');
  await formHydrated(form);
  await stageQuorum(form, 1).fill('0');
  await form.getByRole('button', { name: 'Save chain' }).click();
  await expect(saved(form).or(refused(form))).toBeVisible();
  const chain = await activeChain(tenant, 'site_imprest');
  expect(chain.stages[0]?.['min_approvals']).toBe(1);
  await expectNotThrottled(page);
  await bug('CF-MNY-16', {
    symptom: async () => {
      await expect(saved(form)).toHaveText('Saved. Imprest sanction now has 1 stage, and it applies to requests from now on.');
      await page.reload();
      await expect(stageQuorum(chainForm(page, 'Site imprest'), 1)).toHaveValue('1');
    },
    fixed: async () => {
      // either refused ("at least 1"), or the message says what it saved
      if ((await refused(form).count()) > 0) await expect(refused(form)).toContainText('at least 1');
      else await expect(saved(form)).toContainText('1 approver');
    },
  });
});
