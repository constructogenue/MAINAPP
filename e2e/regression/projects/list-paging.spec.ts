import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { PROVISION, createProject, listTable, listedCodes, open, ownTenantOnce, pagerCount, pagerLine, userOf } from './_helpers';

/**
 * The Projects list's pager (L5).
 *
 * Own tenant (plan `rg-proj-paging`): "Total 30 projects" and the ranges are
 * tenant-wide, so the 30 projects live in a tenant of this file's own.
 */

test.describe.configure({ mode: 'default' });

const own = ownTenantOnce('paging', ['admin', 'manager'], async (tenant) => {
  const admin = api(userOf(tenant, 'admin'));
  for (let n = 1; n <= 30; n += 1) {
    const code = `HSR-${String(n).padStart(2, '0')}`;
    await createProject(admin, { code, name: `HSR Layout floor ${String(n)} fit-out`, clientName: 'Brigade Enterprises Limited' });
  }
  return null;
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await own();
});

test('T-PROJ-015 · L5 pager', async ({ asUser }) => {
  const { tenant } = await own();
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/projects');
  await page.locator('main .pager summary.per').click();
  await page.getByRole('dialog', { name: 'Rows per page' }).getByRole('link', { name: '12 per page' }).click();
  await expect(page).toHaveURL(/[?&]limit=12(&|$)/);

  const next = page.locator('main .pager').getByRole('link', { name: 'Next page' });
  const prev = page.locator('main .pager').getByRole('link', { name: 'Previous page' });
  const seen: string[][] = [];

  expect(await pagerLine(page)).toBe('Total 30 projects · 12 per page · 1–12');
  seen.push(await listedCodes(page));
  await next.click();
  await expect(pagerCount(page)).toContainText('· 13–24');
  expect(await pagerLine(page)).toBe('Total 30 projects · 12 per page · 13–24');
  seen.push(await listedCodes(page));
  await next.click();
  await expect(pagerCount(page)).toContainText('· 25–30');
  expect(await pagerLine(page)).toBe('Total 30 projects · 12 per page · 25–30');
  seen.push(await listedCodes(page));
  await expect(listTable(page).locator('tbody tr')).toHaveCount(6);
  await prev.click();
  await expect(pagerCount(page)).toContainText('· 13–24');
  expect(await pagerLine(page)).toBe('Total 30 projects · 12 per page · 13–24');
  const back = await listedCodes(page);

  // newest first: HSR-30 … HSR-01, twelve to a page
  const codes = (from: number, to: number): string[] => Array.from({ length: from - to + 1 }, (_, i) => `HSR-${String(from - i).padStart(2, '0')}`);
  expect(seen).toEqual([codes(30, 19), codes(18, 7), codes(6, 1)]);
  expect(back).toEqual(codes(18, 7));
  // no repeats, and together the pages are every project in the database
  const union = seen.flat();
  expect(new Set(union).size).toBe(30);
  const inDb = (await db.many(`SELECT code FROM projects.projects WHERE tenant_id = $1 ORDER BY code`, [tenant.id])).map((r) => String(r['code']));
  expect([...union].sort()).toEqual(inDb);
});
