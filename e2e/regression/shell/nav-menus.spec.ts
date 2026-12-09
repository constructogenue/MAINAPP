import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import { uniqueName } from '../support/ids';

/**
 * A role without the Projects module that holds a project section reaches All projects through it (N-03): its Projects
 * group reads All projects and Documents.
 */
const PROJECTS_VIA_SECTIONS = 'Projects (All projects, Documents)';
import {
  financeOrderEntries,
  h1,
  mainNav,
  makeVendor,
  navLink,
  navSection,
  poolProject,
  raiseOrder,
  readMenu,
  switcherButton,
  topBar,
  userOf,
  open,
  openSection,
} from './_helpers';

/**
 * The sidebar at the firm level, per role (`navFor()` over `lib/routes.ts`),
 * the gear, "Configure features", the current-entry marking, the "+" pill,
 * the arrow keys and the skip link. Pool tenant: every row here only reads,
 * or writes a draft order (which moves no tenant-wide figure).
 */

// Rate analysis is not drawn under Sales (CF-TST-01); /estimation stays reachable by its address
const SALES2 = 'Sales (Pipeline, Leads)';
const MONEY5 = 'Money (Bills, Payments, Tax deducted, Client billing, Retention)';

const ADMIN_MENU = [
  'Today',
  'Approvals',
  SALES2,
  'Projects (All projects, Documents)',
  'Procurement (Orders, Stock, Vendors, Agreed rates)',
  'Site (Daily reports, Measurements & imprest)',
  MONEY5,
  'Reports',
];

test('T-SHELL-016 · Firm menu: administrator', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  expect(await readMenu(page)).toEqual(ADMIN_MENU);
});

test('T-SHELL-017 · Firm menu: director', async ({ as }) => {
  const page = await as('director');
  await open(page, '/');
  expect(await readMenu(page)).toEqual(ADMIN_MENU);
});

test('T-SHELL-018 · Firm menu: finance', async ({ as, tenant }) => {
  const page = await as('finance');
  await open(page, '/');
  // CF-RG-101: Orders and the firm's Approvals follow finance's `purchase_orders` grant, which it lacks while the entry
  // is open and may hold once it is closed (`financeOrderEntries`); the rest of the menu is the same either way
  const { orders } = await financeOrderEntries(tenant);
  expect(await readMenu(page)).toEqual([
    'Today',
    ...(orders ? ['Approvals'] : []),
    SALES2,
    PROJECTS_VIA_SECTIONS,
    orders ? 'Procurement (Orders, Stock, Vendors, Agreed rates)' : 'Procurement (Stock, Vendors, Agreed rates)',
    'Site (Measurements & imprest)',
    MONEY5,
    // finance holds Reports and, since CF-RG-79 (migration 0124), "See analytics", which the entry answers to
    'Reports',
  ]);
});

const ACCOUNTANT_MENU = [
  'Today',
  'Approvals',
  SALES2,
  PROJECTS_VIA_SECTIONS,
  'Procurement (Orders, Stock, Vendors, Agreed rates)',
  'Site (Measurements & imprest)',
  MONEY5,
];

test('T-SHELL-019 · Firm menu: accountant', async ({ as }) => {
  const page = await as('accountant');
  await open(page, '/');
  expect(await readMenu(page)).toEqual(ACCOUNTANT_MENU);
});

test('T-SHELL-020 · Firm menu: proc', async ({ as }) => {
  const page = await as('proc');
  await open(page, '/');
  expect(await readMenu(page)).toEqual(ACCOUNTANT_MENU);
});

test('T-SHELL-021 · Firm menu: manager', async ({ as }) => {
  const page = await as('manager');
  await open(page, '/');
  expect(await readMenu(page)).toEqual([
    'Today',
    'Approvals',
    SALES2,
    'Projects (All projects, Documents)',
    'Procurement (Orders, Stock, Vendors, Agreed rates)',
    'Site (Daily reports, Measurements & imprest)',
    'Money (Client billing)',
  ]);
});

// N-06 (migration 0124): site and engineer see the orders due on site (Orders, and the firm's Approvals that the same
// module answers to) and no longer the sales pipeline; with Rate analysis gone from the menu (CF-TST-01) they have no Sales section at all
const ENGINEER_MENU = [
  'Today',
  'Approvals',
  'Projects (All projects, Documents)',
  'Procurement (Orders, Stock)',
  'Site (Daily reports, Measurements & imprest)',
  'Money (Client billing)',
];

test('T-SHELL-022 · Firm menu: engineer', async ({ as }) => {
  const page = await as('engineer');
  await open(page, '/');
  expect(await readMenu(page)).toEqual(ENGINEER_MENU);
});

test('T-SHELL-023 · Firm menu: site', async ({ as }) => {
  const page = await as('site');
  await open(page, '/');
  expect(await readMenu(page)).toEqual(ENGINEER_MENU);
});

// N-06 (migration 0124): the designer no longer sees stock or imprest; it keeps client billing (Client actions)
const DESIGNER_MENU = ['Today', SALES2, PROJECTS_VIA_SECTIONS, 'Money (Client billing)'];

test('T-SHELL-024 · Firm menu: designer', async ({ as }) => {
  const page = await as('designer');
  await open(page, '/');
  expect(await readMenu(page)).toEqual(DESIGNER_MENU);
});

test('T-SHELL-025 · Firm menu: sales', async ({ as }) => {
  const page = await as('sales');
  await open(page, '/');
  // N-06 (migration 0124): Today and Sales; All projects, through takeoff, the one project section `estimation` gives
  expect(await readMenu(page)).toEqual(['Today', SALES2, 'Projects (All projects)']);
});

test('T-SHELL-026 · Firm menu: no role', async ({ as }) => {
  const page = await as('zero');
  await open(page, '/');
  await expect(mainNav(page).locator('a')).toHaveCount(0);
  const foot = page.locator('aside.side .foot');
  // "Configure features" is drawn only with `manage_settings` (T-SHELL-087, N-01)
  await expect(foot.getByRole('link', { name: 'Configure features' })).toHaveCount(0);
  await expect(foot.getByRole('button', { name: 'Collapse the sidebar to its icons' })).toHaveText('Collapse');
});

test('T-SHELL-007 · Approvals for finance: the page works, the menu omits it', { tag: ['@bug'] }, async ({ as, tenant }) => {
  const page = await as('finance');
  await open(page, '/');
  // plainly: the page itself renders for finance, who is the approver on the default chain
  await open(page, '/approvals');
  await expect(h1(page)).toHaveText('Approvals');
  await open(page, '/');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  // CF-RG-101 (rule 12): a fix that grants finance the `purchase_orders` module draws Approvals for it, which ends this
  // symptom for finance while N-02 stays open for proc and admin (T-SHELL-008, T-SHELL-033)
  const { orders } = await financeOrderEntries(tenant);
  await bug('N-02', {
    symptom: async () => {
      await expect(navLink(page, 'Approvals')).toHaveCount(orders ? 1 : 0);
      await expect(page.locator('aside.side a[href="/approvals"]')).toHaveCount(orders ? 1 : 0);
    },
    fixed: async () => {
      await expect(navLink(page, 'Approvals')).toHaveCount(1);
    },
  });
});

test('T-SHELL-034 · Finance has no All projects', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('finance');
  await open(page, '/');
  const projects = navSection(page, 'Projects');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-03', {
    symptom: async () => {
      await expect(projects.locator('.nav-pages .nav-t')).toHaveText(['Documents']);
    },
    fixed: async () => {
      await expect(projects.locator('.nav-pages .nav-t')).toContainText(['All projects']);
    },
  });
});

test('T-SHELL-035 · The sales menu is mostly other people\'s work', { tag: ['@bug'] }, async ({ as, tenant }) => {
  const page = await as('sales');
  await open(page, '/');
  const grants = (
    await db.many(`SELECT grant_key FROM identity.role_grants WHERE tenant_id = $1 AND role_key = 'sales' AND grant_kind = 'module' ORDER BY grant_key`, [tenant.id])
  ).map((r) => String(r['grant_key']));
  const labels = (await mainNav(page).locator('.nav-pages .nav-t').allTextContents()).map((s) => s.trim());
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-06', {
    symptom: async () => {
      // All projects is drawn because sales holds project sections (N-03 reaches the list through any of them)
      expect(labels).toEqual(['Pipeline', 'Leads', 'All projects', 'Documents', 'Stock', 'Measurements & imprest', 'Client billing']);
      expect(grants).toEqual([
        'boq',
        'change_orders',
        'client_billing',
        'crm',
        'dashboard',
        'design_build',
        'documents',
        'estimation',
        'inventory',
        'project_team',
        'site_controls',
      ]);
    },
    fixed: async () => {
      expect(labels).not.toContain('Stock');
      expect(labels).not.toContain('Measurements & imprest');
      expect(labels).not.toContain('Client billing');
      // exactly what the fix gives (N-06, migration 0124): Today and Sales, and All projects through takeoff
      expect(labels).toEqual(['Pipeline', 'Leads', 'All projects']);
      expect(grants).toEqual(['crm', 'dashboard', 'estimation']);
    },
  });
});

test('T-SHELL-036 · Sales lists "Rate analysis", which the tester asked to remove', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  const sales = navSection(page, 'Sales');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-TST-01', {
    symptom: async () => {
      await expect(sales.locator('.nav-pages .nav-t')).toHaveText(['Pipeline', 'Leads', 'Rate analysis']);
    },
    fixed: async () => {
      await expect(sales.locator('.nav-pages .nav-t')).toHaveText(['Pipeline', 'Leads']);
    },
  });
});

test('T-SHELL-037 · Two different screens are called "Rate analysis"', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  // the rate library is not in the menu (CF-TST-01): it is reached by its address
  await open(page, '/estimation');
  await expect(page).toHaveURL(/\/estimation$/);
  // the document title arrives with the client navigation's metadata
  await expect(page).toHaveTitle(/ · Construct-O-Genie$/);
  const estimationTitle = await page.title();
  await open(page, '/');
  await openSection(page, 'Procurement');
  await navLink(page, 'Agreed rates').click();
  await expect(page).toHaveURL(/\/vendors\/rate-contracts$/);
  const comparison = page.locator('main section.card.lv-list');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-15', {
    symptom: async () => {
      expect(estimationTitle).toBe('Rate analysis · Construct-O-Genie');
      await expect(comparison).toHaveAttribute('aria-label', 'Rate analysis');
    },
    fixed: async () => {
      // N-15: one name per screen, exactly: the rate library keeps "Rate analysis", Agreed rates' comparison is "Agreed rates"
      expect(estimationTitle).toBe('Rate analysis · Construct-O-Genie');
      await expect(comparison).toHaveAttribute('aria-label', 'Agreed rates');
    },
  });
});

test('T-SHELL-039 · Breadcrumbs and the lit entry name the wrong place', { tag: ['@bug'] }, async ({ as, tenant }) => {
  const project = await poolProject(tenant);
  const page = await as('admin');
  await open(page, '/approvals');
  // counted once the queue has arrived: `approvals/loading.tsx` streams first, its header with no crumbs and no tabs,
  // and the frame is interactive before the page is (a count does not wait; it once read the loading header, 0)
  await expect(page.locator('main nav[aria-label="Views"] a[aria-current="page"]')).toHaveText('Approvals');
  const approvalsCrumbs = await page.locator('main nav[aria-label="Breadcrumb"]').count();
  await open(page, `/projects/${project.id}/documents`);
  const lit = mainNav(page).locator('a[aria-current]');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-16', {
    symptom: async () => {
      expect(approvalsCrumbs).toBe(0);
      await expect(lit).toHaveCount(1);
      await expect(lit.locator('.nav-t')).toHaveText('Drawings');
      await expect(lit).toHaveAttribute('aria-current', 'true');
    },
    fixed: async () => {
      expect(approvalsCrumbs).toBe(1);
      await expect(lit.locator('.nav-t')).toHaveText('Documents');
    },
  });
});

test('T-SHELL-040 · The switcher says "All projects" on a project\'s own data', { tag: ['@bug'] }, async ({ as, tenant }) => {
  const project = await poolProject(tenant);
  const page = await as('admin');
  await open(page, '/');
  await openSection(page, 'Site');
  await navLink(page, 'Measurements & imprest').click();
  await expect(page).toHaveURL(/\/site-controls$/);
  // "choose the pool project": the page's own chooser links to ?projectId=
  await open(page, `/site-controls?projectId=${project.id}`);
  await expect(h1(page)).toHaveText('Measurements & imprest');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-18', {
    symptom: async () => {
      await expect(switcherButton(page)).toHaveText('All projects');
    },
    fixed: async () => {
      await expect(switcherButton(page)).toContainText(project.code);
    },
  });
  // an id in the address that is not among the shell's projects draws the firm's shell (`shellProjectIdOf`), not "Project not found"
  // (that is for an id in the path: T-SHELL-057)
  await open(page, '/site-controls?projectId=00000000-0000-4000-8000-000000000000');
  // the page itself answers getProject's NOT_FOUND with its `Refusal` (a bad Notice titled "Not here" holding the code and the
  // request id), and draws no heading of its own; the shell around it is the firm's
  const refused = page.locator('main .notice').filter({ has: page.locator('strong.t', { hasText: /^Not here$/ }) });
  await expect(refused).toHaveCount(1);
  await expect(refused.locator('code')).toContainText('NOT_FOUND · request');
  await expect(page.locator('main h1')).toHaveCount(0);
  await expect(switcherButton(page)).toHaveText('All projects');
  await expect(switcherButton(page)).not.toHaveText('Project not found');
  expect((await readMenu(page))[0]).toBe('Today');
});

test('T-SHELL-031 · Team is drawn for finance, then refuses them', { tag: ['@bug'] }, async ({ as, tenant }) => {
  const project = await poolProject(tenant);
  const page = await as('finance');
  await open(page, `/projects/${project.id}`);
  const team = navLink(page, 'Team');
  await openSection(page, 'People');
  await team.click();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/team$`));
  const res = await api(userOf(tenant, 'finance')).get(`/api/v1/projects/${project.id}/team`);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-04', {
    symptom: async () => {
      await expect(page.getByText('Not here', { exact: true })).toBeVisible();
      await expect(page.getByText('Copy details for support', { exact: true })).toBeVisible();
      expect(res.status).toBe(404);
    },
    fixed: async () => {
      // either the entry is gone, or the page says finance is not on the team
      await open(page, `/projects/${project.id}`);
      const drawn = await navLink(page, 'Team').count();
      if (drawn === 1) {
        await open(page, `/projects/${project.id}/team`);
        await expect(page.getByText(/not on (this|the) team/i)).toBeVisible();
      } else {
        expect(drawn).toBe(0);
      }
    },
  });
});

test('T-SHELL-015 · An unknown address gets the framework\'s bare 404', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  const response = await page.goto('/no-such-page');
  expect(response?.status()).toBe(404);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('RPT-F-2', {
    symptom: async () => {
      await expect(page.getByText('This page could not be found.')).toBeVisible();
      await expect(page.getByRole('heading', { name: '404' })).toBeVisible();
      await expect(topBar(page)).toHaveCount(0);
    },
    fixed: async () => {
      await expect(topBar(page)).toBeVisible();
      await expect(page.locator('main').getByRole('link', { name: /Today/ })).toHaveAttribute('href', '/');
      // and the icon a browser asks for on every page does not go through the shell to learn there is none
      expect((await page.request.get('/favicon.ico')).status()).toBe(204);
    },
  });
});

test('T-SHELL-041 · The brand link goes home', async ({ as }) => {
  const page = await as('engineer');
  await open(page, '/documents');
  await topBar(page).getByRole('link', { name: 'Construct-O-Genie, home' }).click();
  await expect(page).toHaveURL(/:\d+\/$/);
  await expect(h1(page)).toHaveText(/^Good (morning|afternoon|evening)$/);
});

test('T-SHELL-086 · The gear opens Settings for an administrator', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  const gear = topBar(page).getByRole('link', { name: 'Settings' });
  await expect(gear).not.toHaveAttribute('aria-current', /.*/);
  await gear.click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(h1(page)).toHaveText('Settings');
  for (const path of ['/settings', '/settings/company', '/settings/modules', '/settings/number-series', '/settings/people']) {
    await open(page, path);
    await expect(topBar(page).getByRole('link', { name: 'Settings' }), path).toHaveAttribute('aria-current', 'page');
  }
});

test('T-SHELL-087 · The gear and "Configure features" are drawn for finance', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('finance');
  await open(page, '/');
  const gear = topBar(page).getByRole('link', { name: 'Settings' });
  const configure = page.locator('aside.side .foot').getByRole('link', { name: 'Configure features' });
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      await expect(gear).toBeVisible();
      await expect(configure).toBeVisible();
      await gear.click();
      await expect(page).toHaveURL(/\/settings$/);
      await expect(h1(page)).toHaveText('Settings');
      await open(page, '/');
      await page.locator('aside.side .foot').getByRole('link', { name: 'Configure features' }).click();
      await expect(page).toHaveURL(/\/settings\/modules$/);
      await expect(h1(page)).toHaveText('Modules');
    },
    fixed: async () => {
      await expect(gear).toHaveCount(0);
      await expect(configure).toHaveCount(0);
    },
  });
});

test('T-SHELL-088 · "Configure features" opens Modules', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await page.locator('aside.side .foot').getByRole('link', { name: 'Configure features' }).click();
  await expect(page).toHaveURL(/\/settings\/modules$/);
  await expect(h1(page)).toHaveText('Modules');
});

test('T-SHELL-091 · A record page lights its list', async ({ as, tenant, testId }) => {
  const proc = api(userOf(tenant, 'proc'));
  const vendor = await makeVendor(proc, uniqueName('Vistaar Plywood Traders', testId), testId);
  // a draft: it moves no tenant-wide figure in the shared pool
  const order = await raiseOrder(proc, { vendorId: vendor.id });
  const page = await as('proc');
  await open(page, `/purchase-orders/${order.id}`);
  const orders = navLink(page, 'Orders');
  await expect(orders).toHaveAttribute('aria-current', 'true');
  await expect(mainNav(page).locator('a[aria-current="page"]')).toHaveCount(0);
});

test('T-SHELL-093 · The current entry\'s "+" raises its record', async ({ as }) => {
  const page = await as('proc');
  await open(page, '/purchase-orders');
  const plus = mainNav(page).getByRole('link', { name: 'New order' });
  await expect(plus).toHaveAttribute('href', '/purchase-orders?new=1');
  await plus.click();
  await expect(page).toHaveURL(/\/purchase-orders\?new=1$/);
  const form = page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: /^Raise an order$/ }) });
  await expect(form.locator('#raise-order form')).toHaveCount(1);
});

test('T-SHELL-094 · The "+" beside Leads opens nothing', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await open(page, '/crm');
  await mainNav(page).getByRole('link', { name: 'New lead' }).click();
  await expect(page).toHaveURL(/\/crm\?new=1$/);
  const drawer = page.getByRole('dialog', { name: 'New lead' });
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-13', {
    symptom: async () => {
      await expect(drawer).toBeHidden();
    },
    fixed: async () => {
      await expect(drawer).toBeVisible();
      // the form's first input is now its hidden idempotency key, which can hold no focus: the first field a person can type in
      await expect(drawer.locator('input:not([type="hidden"]), select, textarea').first()).toBeFocused();
    },
  });
});

test('T-SHELL-096 · Sidebar arrow keys', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  const today = navLink(page, 'Today');
  await today.focus();
  await page.keyboard.press('ArrowDown');
  await expect(navLink(page, 'Approvals')).toBeFocused();
  await page.keyboard.press('End');
  // the last visible control of the tree: Reports (every section folded at /)
  await expect(navLink(page, 'Reports')).toBeFocused();
  await page.keyboard.press('Home');
  await expect(today).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(today).toBeFocused();
});

test('T-SHELL-097 · Skip to content', async ({ as }) => {
  const page = await as('admin');
  await open(page, '/');
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to content' });
  await expect(skip).toBeFocused();
  await expect(skip).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.locator('main#content')).toBeFocused();
});
