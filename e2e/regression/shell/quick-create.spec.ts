import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import { elementHydrated } from '../support/hydration';
import { makeVendor, newButton, newMenu, open, poolProject, switcherButton, userOf } from './_helpers';

/**
 * The top bar's quick-create ("New · C"): what each role is offered, and where
 * each item lands (CF-CRM-13). Pool tenant, read-only: every row only
 * navigates; nothing is submitted.
 */

async function openNew(page: Page): Promise<Locator> {
  await newButton(page).click();
  const menu = newMenu(page);
  await expect(menu).toBeVisible();
  return menu;
}

async function choose(page: Page, label: string): Promise<void> {
  const menu = await openNew(page);
  await menu.getByRole('menuitem').filter({ has: page.locator('.menu-c > span', { hasText: new RegExp(`^${label}$`) }) }).click();
}

/**
 * CF-CRM-13's data-independent symptom: the page was not brought to the form —
 * still at the top (the window is the scroller) and nothing focused. Whether the
 * form happens to sit below the fold depends on how many rows the list above it
 * holds, which grows in the shared pool, so that is never the symptom.
 */
async function notBroughtToForm(page: Page): Promise<void> {
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('BODY');
}

/** The fix: the form is on screen, and the page moved to it — scrolled, or focus is inside it. */
async function broughtToForm(page: Page, form: Locator): Promise<void> {
  await expect(form).toBeInViewport();
  const scrolled = await page.evaluate(() => window.scrollY > 0);
  const focusedInside = await form.evaluate((f) => f.contains(document.activeElement));
  expect(scrolled || focusedInside, 'the page neither scrolled to the form nor focused it').toBe(true);
}

/** A page's create form: the card titled `title`, holding a `<form>`. */
function formCard(page: Page, title: string | RegExp): Locator {
  return page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: title }) });
}

test('T-SHELL-098 · Quick-create: the administrator\'s menu', async ({ as, tenant }) => {
  const page = await as('admin');
  await open(page, '/');
  const menu = await openNew(page);
  // No "Upload a document" (the plan was corrected to match). The item needs `upload_document` (host `shell.ts` CREATABLE),
  // which the administrator role does not hold (`DEFAULT_ROLES` in
  // `packages/contracts/src/authz.ts`; `me/entitlements` agrees), so it is not drawn. "New order" is drawn: the
  // administrator raises orders since N-05 (migration 0124). "New invoice" is not: raising one needs `approve_payment`
  // (RPT-B-1's grant), which the administrator does not hold.
  await expect(menu.locator('.menu-c > span')).toHaveText([
    'New lead',
    'New project',
    'New variation',
    'New order',
    'New vendor',
    'New agreed rate',
    'Stock receipt',
    'File today’s report',
    'Raise an issue',
    'New task',
  ]);
  const res = await api(userOf(tenant, 'admin')).get<{ groups: Array<{ items: Array<{ key: string }> }> }>('/api/v1/shell/quick-create');
  expect(res.status).toBe(200);
  const keys = res.body.groups.flatMap((g) => g.items.map((i) => i.key));
  expect(keys).toContain('order');
  expect(keys).not.toContain('payment');
  expect(keys).not.toContain('invoice');
});

test('T-SHELL-099 · Quick-create: procurement\'s menu', async ({ as }) => {
  const page = await as('proc');
  await open(page, '/');
  // the whole menu, so "includes New order and New payment" is exact: proc holds
  // create_po and create_payment, and neither `projects` nor `operations`
  await expect((await openNew(page)).locator('.menu-c > span')).toHaveText([
    'New lead',
    'New variation',
    'New order',
    'New vendor',
    'New agreed rate',
    'Stock receipt',
    'New payment',
    // no "New invoice": raising one needs `approve_payment` (RPT-B-1's grant), which proc does not hold
    'New task',
  ]);
});

test('T-SHELL-100 · Quick-create: nothing to create', async ({ as }) => {
  const page = await as('zero');
  await open(page, '/');
  const menu = await openNew(page);
  await expect(menu).toHaveText('Nothing you can create from here.');
});

test('T-SHELL-101 · Quick-create "New lead" opens no drawer', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await choose(page, 'New lead');
  await expect(page).toHaveURL(/\/crm\?new=1$/);
  const drawer = page.getByRole('dialog', { name: 'New lead' });
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-13', {
    symptom: async () => {
      await expect(page.locator('main h1')).toBeVisible();
      await expect(drawer).toBeHidden();
    },
    fixed: async () => {
      await expect(drawer).toBeVisible();
    },
  });
});

test('T-SHELL-102 · Quick-create "New task" opens no drawer', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await choose(page, 'New task');
  await expect(page).toHaveURL(/\/tasks\?new=1$/);
  const drawer = page.getByRole('dialog', { name: 'New task' });
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-13', {
    symptom: async () => {
      await expect(page.locator('main h1')).toHaveText('Tasks');
      await expect(drawer).toBeHidden();
    },
    fixed: async () => {
      await expect(drawer).toBeVisible();
    },
  });
});

test('T-SHELL-103 · Quick-create "New payment" renders no form', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('proc');
  await open(page, '/');
  await choose(page, 'New payment');
  await expect(page).toHaveURL(/\/money\/payments\?new=1$/);
  // the list's own forms (the toolbar's search, the column chooser, the saved views) are not a payment form
  const paymentForm = page
    .locator('main form:not(.lv-q):not(.cols-pop):not(.views-form)')
    .filter({ hasNot: page.locator('button.star, button[aria-label^="Remove the view"]') });
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-13', {
    symptom: async () => {
      await expect(page.locator('main h1')).toBeVisible();
      await expect(page.locator('main section.card.lv-list')).toHaveCount(1);
      await expect(paymentForm).toHaveCount(0);
    },
    fixed: async () => {
      await broughtToForm(page, paymentForm.first());
    },
  });
});

test('T-SHELL-104 · Quick-create "New variation" lands on not-found', { tag: ['@bug'] }, async ({ as, tenant }) => {
  const prj = await poolProject(tenant);
  const page = await as('admin');
  await open(page, '/');
  const menu = await openNew(page);
  const item = menu.getByRole('menuitem').filter({ has: page.locator('.menu-c > span', { hasText: /^New variation$/ }) });
  await expect(item.locator('small')).toHaveText('on a project — you choose which');
  await item.click();
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-13', {
    symptom: async () => {
      await expect(page).toHaveURL(/\/projects\/change-orders\?new=1$/);
      await expect(switcherButton(page)).toHaveText('Project not found');
    },
    fixed: async () => {
      await expect(page).not.toHaveURL(/\/projects\/change-orders/);
      // a project chooser in the page itself (the top bar's scope switcher is not one): CF-CRM-13's `VariationChooser`.
      // Choosing a project must land on that project's variations with the raise form open, not just draw a chooser
      const main = page.locator('main');
      const chooser = main.locator('#variation-project-select');
      await expect(chooser).toBeVisible();
      const launch = main.getByRole('button', { name: 'Open the variation form' });
      await elementHydrated(launch);
      await chooser.selectOption(prj.id);
      await launch.click();
      await expect(page).toHaveURL(new RegExp(`/projects/${prj.id}/change-orders\\?new=1`));
      await expect(page.locator('#raise form')).toBeVisible();
    },
  });
});

test('T-SHELL-105 · Quick-create "New project" renders its form out of view', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await choose(page, 'New project');
  await expect(page).toHaveURL(/\/projects\?new=1$/);
  const form = formCard(page, /^New project$/).locator('#new-project form');
  await expect(form).toHaveCount(1);
  // The symptom (as the plan states it): whether the form is below the fold depends on how
  // many projects the list above it holds (a short list leaves it on screen), so
  // the pinned symptom is the data-independent half: the page is not scrolled to
  // the form and nothing is focused.
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-18', {
    symptom: async () => {
      await notBroughtToForm(page);
    },
    fixed: async () => {
      await broughtToForm(page, form);
      // the first field a person types in: the form's first input is its hidden idempotency key
      await expect(form.locator('input:not([type="hidden"])').first()).toBeFocused();
    },
  });
});

test('T-SHELL-106 · Quick-create "New order" renders its form out of view', { tag: ['@bug'] }, async ({ as, tenant }) => {
  // the form needs an active vendor to raise to: made here, not left to whichever spec made one earlier (as T-SHELL-147)
  await makeVendor(api(userOf(tenant, 'proc')), 'Sri Venkateshwara Plywood Traders', 'quick-new-order');
  const page = await as('proc');
  await open(page, '/');
  await choose(page, 'New order');
  await expect(page).toHaveURL(/\/purchase-orders\?new=1$/);
  const form = formCard(page, /^Raise an order$/).locator('#raise-order form');
  await expect(form).toHaveCount(1);
  // The symptom, as T-SHELL-105: the page is not scrolled to the form.
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-18', {
    symptom: async () => {
      await notBroughtToForm(page);
    },
    fixed: async () => {
      await broughtToForm(page, form);
    },
  });
});

test('T-SHELL-107 · Quick-create "Upload a document"', { tag: ['@bug'] }, async ({ as, tenant }) => {
  // The accountant (the plan was corrected): the administrator holds no
  // `upload_document` and is not offered this item (see T-SHELL-098). The
  // accountant holds it, so the row runs as the accountant.
  const page = await as('accountant');
  await open(page, '/');
  await choose(page, 'Upload a document');
  await expect(page).toHaveURL(/\/documents\?new=1$/);
  const form = page.locator('#register form');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-18', {
    symptom: async () => {
      await expect(form).toHaveCount(1);
      await notBroughtToForm(page);
    },
    fixed: async () => {
      await broughtToForm(page, form);
    },
  });
  // a login that reaches only its own projects files inside one (ADR-0018): across the firm the item is not drawn, and
  // inside a project it opens that project's form
  const prj = await poolProject(tenant);
  const site = await as('site');
  await open(site, '/');
  const menu = await openNew(site);
  await expect(menu.locator('.menu-c > span', { hasText: 'Upload a document' })).toHaveCount(0);
  await open(site, `/projects/${prj.id}`);
  await choose(site, 'Upload a document');
  await expect(site).toHaveURL(new RegExp(`/projects/${prj.id}/documents\\?new=1$`));
  await expect(site.locator('#register form')).toHaveCount(1);
});

test('T-SHELL-108 · Quick-create "New vendor"', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await choose(page, 'New vendor');
  await expect(page).toHaveURL(/\/vendors\?new=1$/);
  const form = page.locator('#register-vendor form');
  await expect(form).toHaveCount(1);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-18', {
    // pinned to the data-independent symptom (see notBroughtToForm)
    symptom: async () => {
      await notBroughtToForm(page);
    },
    fixed: async () => {
      await broughtToForm(page, form);
    },
  });
});

test('T-SHELL-109 · Quick-create "New agreed rate"', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await choose(page, 'New agreed rate');
  await expect(page).toHaveURL(/\/vendors\/rate-contracts\?new=1$/);
  const form = formCard(page, /^Agree a rate$/).locator('#agree-rate form');
  await expect(form).toHaveCount(1);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-18', {
    // pinned to the data-independent symptom (see notBroughtToForm)
    symptom: async () => {
      await notBroughtToForm(page);
    },
    fixed: async () => {
      await broughtToForm(page, form);
    },
  });
});

test('T-SHELL-110 · Quick-create "Stock receipt"', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await choose(page, 'Stock receipt');
  await expect(page).toHaveURL(/\/inventory\?new=receipt$/);
  const receive = formCard(page, /^(Receive|Define an item first)/);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-13', {
    symptom: async () => {
      await expect(page.locator('main h1')).toBeVisible();
      await expect(receive).toHaveCount(0);
    },
    fixed: async () => {
      await broughtToForm(page, receive);
    },
  });
});

test('T-SHELL-111 · Quick-create "File today\'s report"', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await choose(page, 'File today’s report');
  await expect(page).toHaveURL(/\/site-reports\?new=1$/);
  const form = page.locator('#record');
  await expect(form).toHaveCount(1);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-18', {
    // pinned to the data-independent symptom (see notBroughtToForm)
    symptom: async () => {
      await notBroughtToForm(page);
    },
    fixed: async () => {
      await broughtToForm(page, form);
    },
  });
});

test('T-SHELL-112 · Quick-create "Raise an issue"', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await choose(page, 'Raise an issue');
  await expect(page).toHaveURL(/\/site-reports\?new=issue$/);
  const issueForm = formCard(page, /issue/i).locator('form');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-18', {
    symptom: async () => {
      await expect(page.locator('main h1')).toBeVisible();
      await expect(issueForm).toHaveCount(0);
      await expect(page.locator('#record')).toHaveCount(0);
    },
    fixed: async () => {
      await broughtToForm(page, issueForm.first());
    },
  });
});

test('T-SHELL-113 · Quick-create "New invoice"', { tag: ['@bug'] }, async ({ as, tenant }) => {
  await poolProject(tenant);
  // the director: "New invoice" is offered only with `approve_payment` (RPT-B-1's grant), which the administrator lacks
  const page = await as('director');
  await open(page, '/');
  await choose(page, 'New invoice');
  await expect(page).toHaveURL(/\/money\/client-billing\?new=1$/);
  const form = page.locator('#raise form');
  await expect(form).toHaveCount(1);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-18', {
    // pinned to the data-independent symptom (see notBroughtToForm)
    symptom: async () => {
      await notBroughtToForm(page);
    },
    fixed: async () => {
      await broughtToForm(page, form);
    },
  });
});

test('T-SHELL-114 · Inside a project, items marked "on this project" point at firm addresses', { tag: ['@bug'] }, async ({ as, tenant }) => {
  const project = await poolProject(tenant);
  const page = await as('admin');
  await open(page, `/projects/${project.id}`);
  const menu = await openNew(page);
  const item = menu.getByRole('menuitem').filter({ has: page.locator('.menu-c > span', { hasText: /^New variation$/ }) });
  await expect(item.locator('small')).toHaveText('on this project');
  const admin = api(userOf(tenant, 'admin'));
  type Menu = { groups: Array<{ items: Array<{ key: string; href: string }> }> };
  const hrefOf = (m: Menu): string | undefined => m.groups.flatMap((g) => g.items).find((i) => i.key === 'variation')?.href;
  const without = await admin.get<Menu>('/api/v1/shell/quick-create');
  const scoped = await admin.get<Menu>(`/api/v1/shell/quick-create?projectId=${project.id}`);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-13', {
    symptom: async () => {
      await expect(item).toHaveAttribute('href', '/projects/change-orders?new=1');
      // the page carries exactly what the read WITHOUT a projectId answers: the layout never passes one
      expect(hrefOf(without.body)).toBe('/projects/change-orders?new=1');
      expect(hrefOf(scoped.body)).toBe(`/projects/${project.id}/change-orders?new=1`);
    },
    fixed: async () => {
      await expect(item).toHaveAttribute('href', `/projects/${project.id}/change-orders?new=1`);
    },
  });
});
