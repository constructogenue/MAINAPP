import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { briefRead, db } from '../support/db';
import type { Tenant } from '../support/tenants';
import { PROVISION_TIMEOUT, card, makeProject, ownTenantOnce, refusal, saved, userOf, type ProjectRef } from './_helpers-a';
import { formHydrated } from '../support/hydration';

/**
 * T-SET-007 and 088–090: Modules (CTL-289), in a tenant of its own (plan
 * fixture `own` for 088–090, because turning modules off changes the whole
 * layout). T-SET-007's plan fixture is `pool`; it runs here (deviation)
 * because `provisionTenant` switches every module on, so "0 of 11 on" holds
 * only in a tenant whose modules have been switched off — which this file's
 * tenant does first, through the API.
 *
 * The module the plan calls "Design brief" is titled "Client brief and rooms".
 */

test.describe.configure({ mode: 'default' });

const BRIEF = 'Client brief and rooms';

async function setModule(tenant: Tenant, key: string, enabled: boolean): Promise<void> {
  expectStatus(await api(userOf(tenant, 'admin')).put(`/api/v1/settings/modules/${key}`, { enabled }), 200, `${enabled ? 'enable' : 'disable'} ${key}`);
}

const own = ownTenantOnce('modules', ['admin'], async (tenant) => {
  const list = expectStatus(await api(userOf(tenant, 'admin')).get<{ items: Array<{ key: string }> }>('/api/v1/settings/modules'), 200, 'modules');
  for (const m of list.items) await setModule(tenant, m.key, false);
});
let tenant: Tenant;
let project: ProjectRef;

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await own();
  project = await makeProject(tenant, 'T-SET-089', 'HSR Layout residence interiors');
});

function moduleRow(page: Page, title: string): Locator {
  return card(page, /^Optional modules — /).locator('tbody tr').filter({ has: page.locator('td[data-p="1"]', { hasText: new RegExp(`^${title}$`) }) });
}

async function enabled(key: string): Promise<boolean> {
  return Boolean(await db.value(`SELECT enabled FROM tenancy.tenant_modules WHERE tenant_id = $1 AND module_key = $2`, [tenant.id, key]));
}

test('T-SET-007 · Modules renders', async ({ asUser }) => {
  expect(Number(await db.value(`SELECT count(*)::int FROM tenancy.tenant_modules WHERE tenant_id = $1 AND enabled`, [tenant.id]))).toBe(0);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/modules');
  const modules = card(page, /^Optional modules — /);
  await expect(modules.locator('h2.ct')).toHaveText('Optional modules — 0 of 11 on');
  await expect(modules.locator('tbody tr')).toHaveCount(11);
  await expect(modules.locator('tbody td[data-p="2"] .pill')).toHaveText(Array.from({ length: 11 }, () => 'Off'));
  const titles = await modules.locator('tbody td[data-p="1"]').allInnerTexts();
  await expect(modules.getByRole('button')).toHaveText(titles.map((t) => `Turn on ${t.trim()}`));
});

test('T-SET-088 · Modules: turn one on', async ({ asUser }) => {
  await setModule(tenant, 'design_brief', false);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/modules');
  const row = moduleRow(page, BRIEF);
  await formHydrated(row.locator('form'));
  await row.getByRole('button', { name: `Turn on ${BRIEF}` }).click();
  await expect(saved(row.locator('form'))).toHaveText('That module is on. It is in the navigation now.');
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(moduleRow(page, BRIEF).locator('td[data-p="2"] .pill'), pass).toHaveText('On');
    await expect(card(page, /^Optional modules — /).locator('h2.ct'), pass).toHaveText('Optional modules — 1 of 11 on');
    await expect(moduleRow(page, BRIEF).getByRole('button'), pass).toHaveText(`Turn off ${BRIEF}`);
  }
  expect(await enabled('design_brief')).toBe(true);
});

test('T-SET-089 · Modules: a module turned on is in the project menu', async ({ asUser }) => {
  await setModule(tenant, 'design_brief', true);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto(`/projects/${project.id}`);
  const brief = page.getByRole('navigation', { name: 'Main' }).locator(`a[href="/projects/${project.id}/brief"]`);
  await expect(brief).toHaveCount(1);
  await expect(brief.locator('.nav-t')).toHaveText('Brief');
  await page.goto(`/projects/${project.id}/brief`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Brief');
  await expect(refusal(page, 'Not here')).toHaveCount(0);
});

test('T-SET-090 · Modules: turning one off deletes nothing', async ({ asUser }) => {
  await setModule(tenant, 'design_brief', true);
  const scope = 'Reception, three cabins, an open office for 40 and a pantry';
  expectStatus(
    await api(userOf(tenant, 'admin')).put(`/api/v1/design-build/brief/projects/${project.id}`, { ...(await briefRead(project.id)), engagementType: 'Design and build', scopeSummary: scope }),
    [200, 201],
    'write the brief',
  );
  const briefs = async () =>
    db.many(
      `SELECT to_jsonb(b) - 'updated_at' AS row FROM projects.client_briefs b WHERE b.tenant_id = $1 AND b.project_id = $2 ORDER BY b.id`,
      [tenant.id, project.id],
    );
  const before = await briefs();
  expect(before).toHaveLength(1);

  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/modules');
  await formHydrated(moduleRow(page, BRIEF).locator('form'));
  await moduleRow(page, BRIEF).getByRole('button', { name: `Turn off ${BRIEF}` }).click();
  await expect(saved(moduleRow(page, BRIEF).locator('form'))).toHaveText('That module is off. Nothing was deleted — turning it back on returns the work.');
  expect(await enabled('design_brief')).toBe(false);
  await page.reload();
  await expect(moduleRow(page, BRIEF).locator('td[data-p="2"] .pill')).toHaveText('Off');

  await page.goto(`/projects/${project.id}/brief`);
  // with the module off, every route of it answers 404 and the page says the module is switched off, keeping the
  // project header (CF-PRJ-19, `projects/[projectId]/module-off.tsx`), and shows nothing of the brief
  await expect(page.locator('main .notice', { hasText: 'Client brief and rooms is switched off' })).toBeVisible();
  await expect(page.locator('main header.pgh')).toHaveCount(1);
  await expect(page.locator('p', { hasText: scope })).toHaveCount(0);
  // and the route itself answers 404 while the module is off (the brief is kept, not served)
  const offRead = await api(userOf(tenant, 'admin')).get(`/api/v1/design-build/brief/projects/${project.id}`);
  expect(offRead.status, offRead.text).toBe(404);

  await page.goto('/settings/modules');
  await formHydrated(moduleRow(page, BRIEF).locator('form'));
  await moduleRow(page, BRIEF).getByRole('button', { name: `Turn on ${BRIEF}` }).click();
  await expect(saved(moduleRow(page, BRIEF).locator('form'))).toHaveText('That module is on. It is in the navigation now.');
  expect(await enabled('design_brief')).toBe(true);
  await page.goto(`/projects/${project.id}/brief`);
  await expect(page.locator('p', { hasText: scope })).toHaveText(scope);
  await page.reload();
  await expect(page.locator('p', { hasText: scope })).toHaveText(scope);
  expect(await briefs()).toEqual(before);
});
