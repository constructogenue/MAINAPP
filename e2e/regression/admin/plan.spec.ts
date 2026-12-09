import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { rerouteActionsToDead } from '../support/dead-api';
import type { Tenant } from '../support/tenants';
import {
  ERROR_PAGE,
  OPERATOR,
  expectNoPost,
  field,
  findOrgRow,
  openPlanFor,
  orgRow,
  planForm,
  planOf,
  rowCells,
} from './_helpers';

/**
 * T-ADM: the Plan form (CTL-344) — `SetPlanForm`, action `setTenantPlan`.
 *
 * Plan deviation: the plan's `rg-adm-plan` pool tenant does not exist; the
 * module's pooled tenant stands in for it. Every test here writes that one
 * tenant's plan, so the file runs its tests in order in one worker (`default`
 * mode — not `serial`, which would skip the rest after a failing bug test).
 * The API-only plan rows (022, 028) use a tenant of their own for the same
 * reason (`platform.api.spec.ts`).
 */
test.describe.configure({ mode: 'default' });

async function setPlanByApi(tenant: Tenant, plan: string | null): Promise<void> {
  expectStatus(await api(OPERATOR).put(`/platform/v1/tenants/${tenant.id}/plan`, { plan }), 200, `set plan ${String(plan)}`);
}

async function choose(form: Locator, tenant: Tenant, plan: string): Promise<void> {
  await field(form, 'tenantId').selectOption(tenant.id);
  await field(form, 'plan').fill(plan);
}

/**
 * The Plan cell of the tenant's row as a save shows it straight away (the Absent renders as "—"). Found by paging
 * forward like `reloadedPlanCell`: the table's first page is the newest organisations, and other workers provision
 * tenants during a run, so the save's own re-render can already have pushed the row to the next page (T-ADM-018, full
 * run of 2026-11-04). The paging only follows the row; what it reads is the cell the save drew.
 */
async function shownPlanCell(page: Page, tenant: Tenant): Promise<Locator> {
  return (await findOrgRow(page, tenant.slug)).locator('td[data-p="2"]');
}

/**
 * The same cell after a reload, found by paging forward. The table lists the newest organisation first and other workers
 * provision tenants throughout a run, so a row seen on the first page can be on the next once it is loaded again
 * (T-ADM-024, full run of 2026-11-04). Later pages are cursor-based and do not shift.
 */
async function reloadedPlanCell(page: Page, tenant: Tenant): Promise<Locator> {
  return (await findOrgRow(page, tenant.slug)).locator('td[data-p="2"]');
}

test('T-ADM-017 · Save a plan', async ({ asUser, tenant }) => {
  await setPlanByApi(tenant, null);
  const page = await asUser(OPERATOR, 'admin');
  const form = await openPlanFor(page, tenant.id);
  await choose(form, tenant, 'Pilot — 12 seats');
  await form.getByRole('button', { name: 'Save plan' }).click();
  await expect(form.getByRole('note')).toHaveText('Plan set to Pilot — 12 seats.');
  await expect(await shownPlanCell(page, tenant)).toHaveText('Pilot — 12 seats');
  expect(await planOf(tenant.id)).toBe('Pilot — 12 seats');

  await page.reload();
  await expect(await reloadedPlanCell(page, tenant)).toHaveText('Pilot — 12 seats');
});

test('T-ADM-018 · Clear a plan', async ({ asUser, tenant }) => {
  await setPlanByApi(tenant, 'Pilot');
  const page = await asUser(OPERATOR, 'admin');
  const form = await openPlanFor(page, tenant.id);
  await expect(await shownPlanCell(page, tenant)).toHaveText('Pilot');
  await choose(form, tenant, '');
  await form.getByRole('button', { name: 'Save plan' }).click();
  await expect(form.getByRole('note')).toHaveText('Plan cleared.');
  await expect(await shownPlanCell(page, tenant)).toHaveText('—');
  expect(await planOf(tenant.id)).toBeNull();

  await page.reload();
  await expect(await reloadedPlanCell(page, tenant)).toHaveText('—');
  expect((await rowCells(orgRow(page, tenant.slug))).planTitle).toBe('No plan has been recorded for this organisation.');
});

test('T-ADM-019 · E1: no organisation chosen', async ({ asUser, tenant }) => {
  await setPlanByApi(tenant, 'Pilot');
  const page = await asUser(OPERATOR, 'admin');
  const form = await openPlanFor(page, tenant.id);
  const select = field(form, 'tenantId');
  await field(form, 'plan').fill('Enterprise');
  await expectNoPost(page, async () => {
    await form.getByRole('button', { name: 'Save plan' }).click();
  });
  expect(await select.evaluate((el) => el.matches(':invalid'))).toBe(true);

  await select.evaluate((el) => el.removeAttribute('required'));
  await form.getByRole('button', { name: 'Save plan' }).click();
  await expect(form.getByRole('alert').locator('strong.t')).toHaveText('Choose an organisation.');
  // no plan changed: the pooled tenant keeps its plan (the only organisation this file writes)
  expect(await planOf(tenant.id)).toBe('Pilot');
  expect(Number(await db.value(`SELECT count(*)::int FROM tenancy.tenant_directory WHERE plan = 'Enterprise' AND tenant_id = $1`, [tenant.id]))).toBe(0);
});

test('T-ADM-020 · E3: a 40-character plan is stored exactly', async ({ asUser, tenant }) => {
  const plan = 'Growth — Whitefield and HSR studios 2026';
  expect(plan.length).toBe(40);
  const page = await asUser(OPERATOR, 'admin');
  const form = await openPlanFor(page, tenant.id);
  await choose(form, tenant, plan);
  await form.getByRole('button', { name: 'Save plan' }).click();
  await expect(form.getByRole('note')).toHaveText(`Plan set to ${plan}.`);
  await expect(await shownPlanCell(page, tenant)).toHaveText(plan);
  expect(Number(await db.value(`SELECT length(plan) FROM tenancy.tenant_directory WHERE tenant_id = $1`, [tenant.id]))).toBe(40);

  await page.reload();
  await expect(await reloadedPlanCell(page, tenant)).toHaveText(plan);
});

test('T-ADM-021 · E3: a plan over 40 characters crashes the page', { tag: ['@bug'] }, async ({ asUser, tenant }) => {
  test.setTimeout(30_000);
  await setPlanByApi(tenant, 'Pilot');
  const plan = 'Growth — Whitefield and HSR studios 2026+';
  expect(plan.length).toBe(41);
  const page = await asUser(OPERATOR, 'admin');
  const form = await openPlanFor(page, tenant.id);
  await choose(form, tenant, plan);
  await form.getByRole('button', { name: 'Save plan' }).click();

  // the server's own answer, over raw fetch (the contract client would refuse the body locally)
  const res = await api(OPERATOR).put<{ code: string; message: string }>(`/platform/v1/tenants/${tenant.id}/plan`, { plan });
  expect(res.status).toBe(400);
  expect(res.body.message).toBe('plan must be up to 40 characters, or null');

  await bug('CF-PTL-09', {
    symptom: async () => {
      await expect(page.getByText(ERROR_PAGE)).toBeVisible();
      expect(await planOf(tenant.id)).toBe('Pilot');
    },
    fixed: async () => {
      await expect(form.getByRole('alert')).toContainText('Plan: at most 40 characters');
      await expect(field(form, 'plan')).toHaveValue(plan);
      expect(await planOf(tenant.id)).toBe('Pilot');
    },
  });
});

test('T-ADM-023 · E5: Save plan with the API unreachable', async ({ asUser, tenant }) => {
  await setPlanByApi(tenant, 'Pilot');
  const page = await asUser(OPERATOR, 'admin');
  const form = await openPlanFor(page, tenant.id);
  await rerouteActionsToDead(page, 'admin');
  await choose(form, tenant, 'Growth');
  await form.getByRole('button', { name: 'Save plan' }).click();
  const alert = form.getByRole('alert');
  await expect(alert.locator('strong.t')).toHaveText('The API is not reachable. Nothing was saved.');
  await expect(alert.locator('p').first()).toHaveText('Nothing was saved.');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Organisations');
  expect(await planOf(tenant.id)).toBe('Pilot');
});

test('T-ADM-024 · E6 and E7: two tabs, and a double click', async ({ asUser, tenant }) => {
  await setPlanByApi(tenant, null);
  const a = await asUser(OPERATOR, 'admin');
  const b = await a.context().newPage();
  const formA = await openPlanFor(a, tenant.id);
  await b.goto(a.url());
  const formB = planForm(b);

  await choose(formA, tenant, 'Pilot');
  await formA.getByRole('button', { name: 'Save plan' }).click();
  await expect(formA.getByRole('note')).toHaveText('Plan set to Pilot.');

  // tab B was loaded before A saved, and is not reloaded
  await choose(formB, tenant, 'Growth');
  await formB.getByRole('button', { name: 'Save plan' }).click();
  await expect(formB.getByRole('note')).toHaveText('Plan set to Growth.');
  expect(await planOf(tenant.id)).toBe('Growth'); // no version: last write wins, by design

  await choose(formA, tenant, 'Scale');
  await formA.getByRole('button', { name: 'Save plan' }).dblclick();
  await expect(formA.getByRole('note')).toHaveText('Plan set to Scale.');

  await a.reload();
  await b.reload();
  await expect(await reloadedPlanCell(a, tenant)).toHaveText('Scale');
  await expect(await reloadedPlanCell(b, tenant)).toHaveText('Scale');
  expect(await planOf(tenant.id)).toBe('Scale');
  expect(Number(await db.value(`SELECT count(*)::int FROM tenancy.tenant_directory WHERE tenant_id = $1`, [tenant.id]))).toBe(1);
});

test('T-ADM-025 · E8: a refused plan wipes the form', { tag: ['@bug'] }, async ({ asUser, tenant }) => {
  const page = await asUser(OPERATOR, 'admin');
  const form = await openPlanFor(page, tenant.id);
  await rerouteActionsToDead(page, 'admin');
  await choose(form, tenant, 'Growth');
  await form.getByRole('button', { name: 'Save plan' }).click();
  await expect(form.getByRole('alert').locator('strong.t')).toHaveText('The API is not reachable. Nothing was saved.');

  await bug('CF-PTL-12', {
    symptom: async () => {
      await expect(field(form, 'tenantId')).toHaveValue('');
      await expect(field(form, 'plan')).toHaveValue('');
    },
    fixed: async () => {
      await expect(field(form, 'tenantId')).toHaveValue(tenant.id);
      await expect(field(form, 'plan')).toHaveValue('Growth');
    },
  });
});

test('T-ADM-027 · The plan input never shows the current plan', { tag: ['@bug'] }, async ({ asUser, tenant }) => {
  await setPlanByApi(tenant, 'Pilot');
  const page = await asUser(OPERATOR, 'admin');
  const form = await openPlanFor(page, tenant.id);
  await field(form, 'tenantId').selectOption(tenant.id);
  const input = field(form, 'plan');

  await bug('CF-PTL-14', {
    symptom: async () => {
      await expect(input).toHaveValue('');
      await expect(input).toHaveAttribute('placeholder', 'Pilot');
    },
    fixed: async () => {
      await expect(input).toHaveValue('Pilot');
    },
  });
});
