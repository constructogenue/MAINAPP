import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { uniqueName } from '../support/ids';
import type { Tenant } from '../support/tenants';
import { PROVISION_TIMEOUT, alerts, card, formWith, makeProject, saved, userOf, workerTenant } from './_helpers-a';
import { formHydrated } from '../support/hydration';

/**
 * T-SET-127–130: Stock locations (CTL-306, CTL-307).
 *
 * Plan deviation: fixture `pool` → the worker tenant (`workerTenant`). The
 * locations list is paged (50) and the Project choice reads 200 projects; the
 * pooled tenant gains both on every run of every settings spec, so a new
 * location need not be on the first page there (review rule 5). Names are
 * per-run unique: the server refuses a name already used.
 */

test.describe.configure({ mode: 'default' });

let tenant: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await workerTenant();
});

function locationRow(page: Page, name: string): Locator {
  return card(page, /^Stock locations/).locator('tbody tr').filter({ has: page.locator('td[data-p="1"]', { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });
}

async function location(name: string): Promise<Array<Record<string, unknown>>> {
  return db.many(`SELECT kind, project_id, retired_at IS NOT NULL AS retired FROM procurement.stock_locations WHERE tenant_id = $1 AND name = $2`, [tenant.id, name]);
}

async function registerByApi(name: string): Promise<string> {
  return expectStatus(await api(userOf(tenant, 'admin')).post<{ id: string }>('/api/v1/purchase-orders/stock/locations', { name, kind: 'store' }), 201, 'register').id;
}

test('T-SET-127 · Stock locations: register a store', async ({ asUser, testId }) => {
  const name = uniqueName('Whitefield central store', testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/inventory');
  const form = formWith(card(page, /^Stock locations/), 'Register location');
  await formHydrated(form);
  await form.locator('[name="name"]').fill(name);
  await form.locator('select[name="kind"]').selectOption({ label: 'A store — the office or the yard' });
  await form.getByRole('button', { name: 'Register location' }).click();
  await expect(saved(form)).toHaveText(`${name} registered.`);
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    const row = locationRow(page, name);
    await expect(row, pass).toHaveCount(1);
    await expect(row.locator('td[data-label="Kind"]'), pass).toHaveText('Store');
    await expect(row.locator('td[data-label="State"]'), pass).toHaveText('In use');
  }
  expect(await location(name)).toEqual([{ kind: 'store', project_id: null, retired: false }]);
});

test('T-SET-128 · Stock locations: a site store on a project', async ({ asUser, testId }) => {
  const project = await makeProject(tenant, testId, 'Whitefield tech park fit-out');
  const name = uniqueName('WFD-01 site store', testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/inventory');
  const form = formWith(card(page, /^Stock locations/), 'Register location');
  await formHydrated(form);
  await form.locator('[name="name"]').fill(name);
  await form.locator('select[name="kind"]').selectOption({ label: 'A site store — on one project' });
  await form.locator('select[name="projectId"]').selectOption({ label: `${project.code} · ${project.name}` });
  await form.getByRole('button', { name: 'Register location' }).click();
  await expect(saved(form)).toHaveText(`${name} registered.`);
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(locationRow(page, name).locator('td[data-label="Kind"]'), pass).toHaveText(`Site store · ${project.code}`);
  }
  expect(await location(name)).toEqual([{ kind: 'site', project_id: project.id, retired: false }]);
});

test('T-SET-129 · Stock locations: retire', async ({ asUser, testId }) => {
  const name = uniqueName('Whitefield central store', testId);
  await registerByApi(name);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/inventory');
  await locationRow(page, name).getByRole('button', { name: 'Retire' }).click();
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(locationRow(page, name).locator('td[data-label="State"]'), pass).toHaveText('Retired');
    await expect(locationRow(page, name).getByRole('button', { name: 'Retire' }), pass).toHaveCount(0);
  }
  expect(await location(name)).toEqual([{ kind: 'store', project_id: null, retired: true }]);
});

test('T-SET-130 · Stock locations: a refused retire says nothing', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const name = uniqueName('Whitefield central store', testId);
  const id = await registerByApi(name);
  const a = await asUser(userOf(tenant, 'admin'));
  const b = await asUser(userOf(tenant, 'admin'));
  await a.goto('/settings/inventory');
  await b.goto('/settings/inventory');
  await locationRow(a, name).getByRole('button', { name: 'Retire' }).click();
  await expect(locationRow(a, name).locator('td[data-label="State"]')).toHaveText('Retired');
  const answered = b.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/settings/inventory');
  await locationRow(b, name).getByRole('button', { name: 'Retire' }).click();
  await answered;
  // the same retire, replayed as admin: what tab B's action received and discarded
  const replay = await api(userOf(tenant, 'admin')).post(`/api/v1/purchase-orders/stock/locations/${id}/retire`, {});
  expect(replay.status).toBe(404);
  expect(replay.body).toMatchObject({ code: 'NOT_FOUND', message: 'No such active location.' });
  await expectNotThrottled(b);
  await bug('CF-PO-15', {
    symptom: async () => {
      await expect(locationRow(b, name).locator('td[data-label="State"]')).toHaveText('Retired');
      await expect(alerts(b)).toHaveCount(0);
      await expect(b.locator('.notice[role="note"]').filter({ hasText: /already|retired/i })).toHaveCount(0);
    },
    fixed: async () => {
      await expect(b.getByText(/already retired|no such active location/i).first()).toBeVisible();
    },
  });
});
