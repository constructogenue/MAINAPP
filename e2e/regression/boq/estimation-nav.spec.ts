import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db, grantsVersion } from '../support/db';
import { isoDate, todayIST, uniqueCode } from '../support/ids';
import { formHydrated } from '../support/hydration';
import { DEFAULT_ROLES } from '../../../packages/contracts/src/authz';
import {
  PROVISION,
  adminOf,
  bugOnPage,
  makeProject,
  navLink,
  navSectionPages,
  open,
  openNavSection,
  ownTenantOnce,
  ownVendor,
  tradePackage,
  userOf,
} from './_helpers';
import { listTitle } from './_estimation';

/**
 * T-BOQ-144, 146, 147: where "Rate analysis" sits in the menus, what its role module also gates,
 * and the second screen that shares its name.
 *
 * Tenants: the pooled tenant for 144 and 147 (neither counts library rows; 147 needs a vendor, a trade
 * package and an agreed rate, which `estTenant` must never hold). 146 has a tenant of its own, because it
 * takes a module away from a role, which would hide the library from `estTenant`'s designer.
 */

const rolesTenant = ownTenantOnce('est-roles', ['admin', 'designer']);

test('T-BOQ-144 · "Rate analysis" sits under Sales, and the tester asked for it to go', { tag: ['@bug'] }, async ({ as }) => {
  for (const role of ['admin', 'sales'] as const) {
    await test.step(role, async () => {
      const page = await as(role);
      await open(page, '/');
      await openNavSection(page, 'Sales');
      await bugOnPage(page, 'CF-TST-01', {
        symptom: async () => {
          await expect(navSectionPages(page, 'Sales')).toHaveText(['Pipeline', 'Leads', 'Rate analysis']);
        },
        fixed: async () => {
          await expect(navSectionPages(page, 'Sales')).toHaveText(['Pipeline', 'Leads']);
        },
      });
      await page.context().close();
    });
  }
});

test('T-BOQ-146 · The `estimation` role module also gates Takeoff, a coupling any removal must handle', async ({ asUser, testId }) => {
  // PROVISION is the own tenant's first use; the 90 s is the walk after it, which is long: a project made through
  // the API, two signed-in contexts (designer, admin), the Settings › Roles save, and the designer's menu opened
  // twice (straight away, after a reload) over five page loads each. It is a budget for that walk, not a measurement.
  test.setTimeout(PROVISION + 90_000);
  const t = await rolesTenant();
  const designer = DEFAULT_ROLES.find((r) => r.key === 'designer');
  if (designer === undefined) throw new Error('the role catalogue has no designer');
  const admin = adminOf(t);
  const putDesigner = async (modules: readonly string[]): Promise<void> => {
    expectStatus(await admin.put('/api/v1/identity/roles/designer/grants', { modules, actions: [...designer.actions], expectedGrantsVersion: await grantsVersion(t.id, 'designer') }), [200, 204], 'set the designer role');
  };
  // a --reuse run may have left the role stripped
  await putDesigner(designer.modules);
  try {
    const p = await makeProject(t, testId);
    // before: the designer reaches Rate analysis by its address (the menu does not draw it, CF-TST-01), Takeoff and BOQ
    const before = await asUser(userOf(t, 'designer'));
    await open(before, '/');
    await openNavSection(before, 'Sales');
    await expect(navLink(before, 'Rate analysis')).toHaveCount(0);
    await open(before, '/estimation');
    await expect(listTitle(before)).toHaveText('All rate analyses');
    await open(before, `/projects/${p.id}`);
    await openNavSection(before, 'Build');
    await expect(navLink(before, 'Takeoff')).toHaveCount(1);
    await expect(navLink(before, 'BOQ')).toHaveCount(1);

    // as admin, remove the Estimates module (`estimation`) from the designer role, in Settings › Roles
    const adminPage = await asUser(userOf(t, 'admin'));
    await adminPage.goto('/settings/roles');
    const card = adminPage.locator('section.card').filter({ has: adminPage.locator('h2.ct').filter({ hasText: /^Designer$/ }) });
    const form = card.locator('form').filter({ has: adminPage.getByRole('button', { name: 'Save Designer' }) });
    await formHydrated(form);
    const estimates = form.getByRole('checkbox', { name: 'Estimates', exact: true });
    await expect(estimates).toBeChecked();
    await estimates.uncheck();
    const modules = await form.locator('input[name="module"]:checked').count();
    const actions = await form.locator('input[name="action"]:checked').count();
    await form.getByRole('button', { name: 'Save Designer' }).click();
    await expect(form.locator('.notice[role="note"]')).toHaveText(`Saved. designer now has ${String(modules)} modules and ${String(actions)} named permissions, and is recorded as confirmed.`);
    const grants = await db.many(`SELECT grant_key FROM identity.role_grants WHERE tenant_id = $1 AND role_key = 'designer' AND grant_key = 'estimation'`, [t.id]);
    expect(grants).toEqual([]);

    // after: Build › Takeoff leaves the designer's menu (Sales › Rate analysis is already not drawn); BOQ stays
    const after = await asUser(userOf(t, 'designer'));
    for (const pass of ['straight away', 'after a reload']) {
      await open(after, '/');
      if (pass === 'after a reload') await after.reload();
      await openNavSection(after, 'Sales');
      await expect(navLink(after, 'Rate analysis'), pass).toHaveCount(0);
      await expect(navLink(after, 'Leads'), pass).toHaveCount(1);
      await open(after, `/projects/${p.id}`);
      await openNavSection(after, 'Build');
      await expect(navLink(after, 'BOQ'), pass).toHaveCount(1);
      await expect(navLink(after, 'Takeoff'), pass).toHaveCount(0);
    }
  } finally {
    await putDesigner(designer.modules);
  }
});

test('T-BOQ-147 · Two different screens are called "Rate analysis"', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  // an agreed rate, as T-BOQ-072 makes one, so the Agreed rates screen draws its table
  const v = await ownVendor(tenant, testId, 'Prakashvahini Electricals');
  await tradePackage(tenant, 'CEIL', 'Ceilings', 1200);
  expectStatus(
    await adminOf(tenant).post('/api/v1/purchase-orders/rate-contracts', {
      vendorId: v.id,
      number: uniqueCode('RC', testId, 40),
      title: 'Ceilings rates 2026-27',
      status: 'active',
      items: [{ tradeCode: 'CEIL', description: 'False ceiling – gypsum board', uom: 'sqft', contractRate: '11000', validFrom: isoDate(-30), validTo: isoDate(335) }],
    }),
    201,
    'agree a rate with the vendor',
  );
  const page = await as('admin');

  // Rate analysis (/estimation) is not in the menu (CF-TST-01); the tab title carries the name, the page's own title is "All rate analyses"
  await open(page, '/');
  await openNavSection(page, 'Sales');
  await expect(navLink(page, 'Rate analysis')).toHaveCount(0);
  await open(page, '/estimation');
  await expect(page).toHaveTitle('Rate analysis · Construct-O-Genie');
  await expect(listTitle(page)).toHaveText('All rate analyses');

  // Buying › Agreed rates: its comparison table (and its section) is labelled "Rate analysis"
  await open(page, '/vendors/rate-contracts');
  await expect(listTitle(page)).toHaveText('All agreed rates');
  const table = page.getByRole('table', { name: 'Rate analysis' });
  const section = page.getByRole('region', { name: 'Rate analysis' });

  // Plan deviation: the plan exports the second screen from its Export control, which it does not have (CF-RG-37), so the
  // file is fetched by its address, as the signed-in page would (`/export/rates`, `lists.ts` `rates`): that is the check
  // on what the file holds, in both branches. The missing control is the CF-RG-37 half below.
  const res = await page.request.get('/export/rates');
  expect(res.status()).toBe(200);
  const disposition = res.headers()['content-disposition'] ?? '';
  const day = todayIST();
  await bugOnPage(page, 'N-15', {
    symptom: async () => {
      await expect(table).toHaveCount(1);
      await expect(section).toHaveCount(1);
      expect(disposition).toBe(`attachment; filename="rate-analysis-${day}.csv"`);
    },
    fixed: async () => {
      // one name per screen
      await expect(table).toHaveCount(0);
      await expect(section).toHaveCount(0);
      expect(disposition).not.toContain('rate-analysis');
    },
  });
  // CF-RG-37: nothing offers the export. Agreed rates draws no Export control, so the file is only reachable by address.
  const exports = page.locator('a[href^="/export/"]');
  await bugOnPage(page, 'CF-RG-37', {
    symptom: async () => {
      await expect(exports).toHaveCount(0);
    },
    fixed: async () => {
      await expect(exports).toHaveCount(1);
      await expect(exports).toHaveAttribute('href', /^\/export\/rates/);
    },
  });
});
