import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import type { Role, Tenant } from '../support/tenants';
import { expectOutsideRole } from '../support/reach';
import {
  PROVISION,
  chips,
  createProject,
  emptyState,
  listTitle,
  listTable,
  listedCodes,
  navLink,
  navSection,
  open,
  openSection,
  ownTenantOnce,
  pagerLine,
  search,
  userOf,
  type ProjectList,
} from './_helpers';

/**
 * The Projects list as each role reaches it, and its search (L2).
 *
 * One tenant of this file's own (the plan's "own (as T-PROJ-002)": SKY-01, PRE-01
 * and WDC-01): "the 3 rows render" and "filtered from 3" are tenant-wide counts
 * the pooled tenant cannot hold still. Its tests share one worker
 * (`mode: 'default'`) and one provisioning.
 */

test.describe.configure({ mode: 'default' });

const SKY = { code: 'SKY-01', name: 'Skyline Towers 7th floor fit-out', clientName: 'Akashdeep Realty LLP', originalValue: '12500000000' };
const PRE = { code: 'PRE-01', name: 'Prestige Tech Park pantry refit', clientName: 'Prestige Estates Projects Limited', originalValue: '4500000000' };
const WDC = { code: 'WDC-01', name: 'Whitefield dental clinic interiors', clientName: 'Sushruta Dental Care LLP' };

const own = ownTenantOnce('roles', ['admin', 'director', 'manager', 'engineer', 'site', 'finance', 'proc', 'designer', 'sales', 'zero'], async (tenant: Tenant) => {
  const admin = api(userOf(tenant, 'admin'));
  // created oldest first, so the list (newest first) reads WDC-01, PRE-01, SKY-01
  for (const p of [SKY, PRE, WDC]) await createProject(admin, p);
  return null;
});

const NEWEST_FIRST = ['WDC-01', 'PRE-01', 'SKY-01'];

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await own();
});

/** The Projects section's pages in the sidebar, as their labels. */
async function projectsPages(page: Page): Promise<string[]> {
  return (await navSection(page, 'Projects').locator('.nav-pages .nav-t').allTextContents()).map((s) => s.trim());
}

test('T-PROJ-002 · Projects list for director, manager, engineer and site', async ({ asUser }) => {
  const { tenant } = await own();
  for (const role of ['director', 'manager', 'engineer', 'site'] as const) {
    const page = await asUser(userOf(tenant, role));
    await open(page, '/');
    await openSection(page, 'Projects');
    await expect(navLink(page, 'All projects'), role).toHaveCount(1);
    await navLink(page, 'All projects').click();
    await expect(page, role).toHaveURL(/\/projects$/);
    await expect(listTitle(page), role).toHaveText('All projects');
    expect(await listedCodes(page), role).toEqual(NEWEST_FIRST);
  }
});

/**
 * N-03 and N-01 for one role that holds no `projects` module: the sidebar
 * draws no "All projects", yet the typed URL renders the whole list.
 */
async function noEntryYetTheUrlOpens(page: Page): Promise<void> {
  await open(page, '/');
  const pages = await projectsPages(page);
  await open(page, '/projects');
  await expectNotThrottled(page);
  await bug(['N-03', 'N-01'], {
    symptom: async () => {
      expect(pages).toEqual(['Documents']);
      await expect(listTitle(page)).toHaveText('All projects');
      expect(await listedCodes(page)).toEqual(NEWEST_FIRST);
    },
    fixed: async () => {
      // consistent: the entry and the page both exist, or neither does
      if (pages.includes('All projects')) {
        expect(await listedCodes(page)).toEqual(NEWEST_FIRST);
      } else {
        await expect(listTable(page)).toHaveCount(0);
        // refused, not an empty list: `Refusal` titles a FORBIDDEN answer "Refused"
        const alert = page.locator('main [role="alert"]');
        await expect(alert).toHaveCount(1);
        await expect(alert).toContainText('Refused');
        await expect(alert).toContainText('FORBIDDEN');
      }
    },
  });
}

test('T-PROJ-003 · Finance has no All projects entry, yet the URL opens', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant } = await own();
  await noEntryYetTheUrlOpens(await asUser(userOf(tenant, 'finance')));
});

test('T-PROJ-004 · Proc has no All projects entry, yet the URL opens', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant } = await own();
  await noEntryYetTheUrlOpens(await asUser(userOf(tenant, 'proc')));
});

test('T-PROJ-005 · Designer has no All projects entry and cannot find their projects', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant } = await own();
  await noEntryYetTheUrlOpens(await asUser(userOf(tenant, 'designer')));
});

test('T-PROJ-006 · Sales has no All projects entry, yet the URL opens', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant } = await own();
  await noEntryYetTheUrlOpens(await asUser(userOf(tenant, 'sales')));
});

test('T-PROJ-007 · Zero-role login opens the Projects list', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant } = await own();
  const zero = userOf(tenant, 'zero' as Role);
  const res = await api(zero).get<ProjectList>('/api/v1/projects');
  const page = await asUser(zero);
  await open(page, '/projects');
  await expectNotThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      expect(res.status).toBe(200);
      expect(res.body.count).toBe(3);
      await expect(listTitle(page)).toHaveText('All projects');
      expect(await listedCodes(page)).toEqual(NEWEST_FIRST);
    },
    fixed: async () => {
      expect(res.status).toBe(403);
      await expect(listTable(page)).toHaveCount(0);
      // the plan's N-01 rule (test-plan.md, "N-01, the correct outcome"): a module the role does not reach draws "Not here"
      await expectOutsideRole(page, 'Not here');
    },
  });
});

test('T-PROJ-010 · L2 search by code, name and client, in any case', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant } = await own();
  const manager = userOf(tenant, 'manager');
  const page = await asUser(manager);
  await open(page, '/projects');
  for (const typed of ['SKY', 'skyline', 'AKASHDEEP', '  sky-01  ']) {
    await search(page, typed);
    expect(await listedCodes(page), typed).toEqual(['SKY-01']);
    await expect(chips(page), typed).toHaveCount(1);
    await expect(chips(page).locator('.tk'), typed).toHaveText('Search');
    await expect(chips(page).locator('b'), typed).toHaveText(typed.trim());
    await bug('CF-RG-31', {
      symptom: async () => {
        expect(await pagerLine(page), typed).toBe('Total 1 projects filtered from 3 · 50 per page · 1–1');
      },
      fixed: async () => {
        expect(await pagerLine(page), typed).toBe('Total 1 project filtered from 3 · 50 per page · 1–1');
      },
    });
    const res = await api(manager).get<ProjectList>(`/api/v1/projects?q=${encodeURIComponent(typed)}`);
    expect(res.status, typed).toBe(200);
    expect(res.body.count, typed).toBe(1);
    expect(res.body.items.map((p) => p.code), typed).toEqual(['SKY-01']);
  }
  // and after a reload, the last search still holds
  await page.reload();
  expect(await listedCodes(page)).toEqual(['SKY-01']);
});

test('T-PROJ-011 · L2 miss and clear', async ({ asUser }) => {
  const { tenant } = await own();
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/projects');
  await search(page, 'Zenith');
  await expect(listTable(page)).toHaveCount(0);
  await expect(emptyState(page).locator('b.es-h')).toHaveText('No project matches this filter');
  await expect(emptyState(page).locator('p').first()).toHaveText('Search Zenith. Widen it, or drop one.');
  await emptyState(page).getByRole('link', { name: 'Clear the filter' }).click();
  await expect(page).toHaveURL(/\/projects$/);
  expect(await listedCodes(page)).toEqual(NEWEST_FIRST);
  expect(await pagerLine(page)).toBe('Total 3 projects · 50 per page · 1–3');
});
