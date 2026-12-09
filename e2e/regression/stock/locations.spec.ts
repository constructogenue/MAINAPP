import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { rerouteActionsToDead } from '../support/dead-api';
import { elementHydrated, formHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import { freshTenant } from '../support/tenants';
import { goesTo } from '../orders/_helpers';
import {
  ERROR_PAGE,
  PROVISION,
  STOCK,
  actionPosts,
  asApi,
  bugOnPage,
  bypassRequired,
  expectApiNotThrottled,
  expectCrashPage,
  expectFieldRefused,
  expectNotThrottled,
  expectOwnRefusal,
  expectServerRefusal,
  expectUnreachable,
  holdActions,
  listStock,
  locationCount,
  locationsNamed,
  makeProject,
  nm,
  open,
  padTo,
  registerLocation,
  stockTenant,
  submit,
  subLine,
  successOf,
  userOf,
} from './_helpers';

/**
 * T-INV-067…078: Settings › Stock locations — the register form and Retire (`settings/inventory/*`).
 *
 * Plan deviations written once:
 * - T-INV-074: the plan had this row as `bug:RPT-B-1` (accepted for a role without `manage_settings`); its status is now
 *   `bug:CF-RG-50`. Registering and retiring were fixed as CF-RG-04: the host mounts `requireAction('manage_settings',
 *   ...)` in front of both writes (`services/host/src/app.ts:321-322`), so the API refuses 403 FORBIDDEN, asserted as
 *   plain assertions. The form and the Retire button are still drawn for those roles (CF-RG-50, widened to stock
 *   locations): the UI half is `bug('CF-RG-50')`, and branches on `isOpen('N-01')` because a role with no module
 *   grant reaches the page only while N-01 is open.
 * - T-INV-078: the plan has 30 locations and a pager that pages through them. The page takes 50 a page, so 30 read
 *   "All 30 locations" with no second page; the pager is exercised with 55.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = stockTenant('locations', ['admin', 'proc', 'sales', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const BUTTON = 'Register location';

const form = (page: Page): Locator => page.locator('form').filter({ has: page.getByRole('button', { name: BUTTON, exact: true }) });
const rowOf = (page: Page, name: string): Locator => page.locator('table.tbl tbody tr').filter({ has: page.locator('td').first().getByText(name, { exact: true }) });

async function openPage(page: Page): Promise<Locator> {
  await open(page, '/settings/inventory');
  const f = form(page);
  await expect(f).toBeVisible();
  await formHydrated(f.getByRole('button', { name: BUTTON, exact: true }));
  return f;
}

interface Typed {
  name?: string;
  kind?: 'store' | 'site';
  project?: string;
}

async function fill(f: Locator, v: Typed): Promise<void> {
  if (v.name !== undefined) await f.getByLabel('Name', { exact: true }).fill(v.name);
  if (v.kind !== undefined) await f.locator('#kind').selectOption(v.kind);
  if (v.project !== undefined) await f.locator('#projectId').selectOption({ label: v.project });
}

async function typed(f: Locator): Promise<Record<string, string>> {
  return { name: await f.getByLabel('Name', { exact: true }).inputValue(), kind: await f.locator('#kind').inputValue(), project: await f.locator('#projectId').inputValue() };
}

const retireButton = (page: Page, name: string): Locator => rowOf(page, name).getByRole('button', { name: 'Retire', exact: true });

test('T-INV-067 · Register a store', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const name = nm('Central store', testId);
  const page = await asUser(userOf(t, 'admin'));
  const f = await openPage(page);
  await fill(f, { name, kind: 'store' });
  await submit(page, f, BUTTON);
  await expect(successOf(f)).toHaveText(`${name} registered.`);
  const row = rowOf(page, name);
  await expect(row.locator('td').nth(1)).toHaveText('Store');
  await expect(row.locator('td').nth(2)).toHaveText('In use');
  const rows = await locationsNamed(t, name);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: 'store', projectId: null, retired: false });
  await page.reload();
  await expect(rowOf(page, name).locator('td').nth(2)).toHaveText('In use');
  await expectNotThrottled(page);
});

test('T-INV-068 · Register a site store for a project; the project\'s Stock tab adopts it', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = nm('Hinjewadi site store', testId);
  const page = await asUser(userOf(t, 'admin'));
  await open(page, `/projects/${prj.id}/stock`);
  await expect(page.getByText('No site store for this project yet', { exact: true })).toBeVisible();
  const f = await openPage(page);
  await fill(f, { name: site, kind: 'site', project: `${prj.code} · ${prj.name}` });
  await submit(page, f, BUTTON);
  await expect(successOf(f)).toHaveText(`${site} registered.`);
  const row = rowOf(page, site);
  await expect(row.locator('td').nth(1)).toHaveText(`Site store · ${prj.code}`);
  const rows = await locationsNamed(t, site);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: 'site', projectId: prj.id, retired: false });
  await open(page, `/projects/${prj.id}/stock`);
  await expect(page.getByText('No site store for this project yet', { exact: true })).toHaveCount(0);
  await expect(page.locator('main header.pgh p.ps')).toHaveText(subLine(`materials held in ${site}`, (await listStock(asApi(userOf(t, 'admin')))).summary.belowReorder));
  await expectNotThrottled(page);
});

test('T-INV-069 · E1: a location with no name', async ({ asUser }) => {
  const t = await tenantOf();
  const page = await asUser(userOf(t, 'admin'));
  const f = await openPage(page);
  const before = await locationCount(t);
  expect(await f.getByLabel('Name', { exact: true }).evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  await bypassRequired(f);
  await fill(f, { kind: 'store' });
  await submit(page, f, BUTTON);
  await expectOwnRefusal(f, 'A location needs a name.');
  expect(await locationCount(t)).toBe(before);
  await expectNotThrottled(page);
});

test('T-INV-070 · E3: a duplicate name is refused', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const name = nm('Central store', testId);
  await registerLocation(asApi(userOf(t, 'admin')), name);
  const page = await asUser(userOf(t, 'admin'));
  const f = await openPage(page);
  await fill(f, { name, kind: 'store' });
  await submit(page, f, BUTTON);
  await expectServerRefusal(f, 'A location with that name is already registered.', 'CONFLICT');
  expect(await locationsNamed(t, name)).toHaveLength(1);
  await expectNotThrottled(page);
});

test('T-INV-071 · E3: a 121-character name crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const long = padTo(`${nm('Long location', testId)} `, 121);
  const page = await asUser(userOf(t, 'admin'));
  const f = await openPage(page);
  const before = await locationCount(t);
  await fill(f, { name: long, kind: 'store' });
  await submit(page, f, BUTTON, { crashes: true });
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      expect(await page.getByText(ERROR_PAGE).count()).toBe(0);
      await expectFieldRefused(f, 'Name');
    },
  });
  expect(await locationsNamed(t, long)).toEqual([]);
  expect(await locationCount(t)).toBe(before);
});

/** The plan's `as T-INV-068`: a site store registered for the test's own project. */
async function siteStore(testId: string): Promise<{ prj: Awaited<ReturnType<typeof makeProject>>; site: string; id: string }> {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = nm('Hinjewadi site store', testId);
  return { prj, site, id: await registerLocation(asApi(userOf(t, 'admin')), site, 'site', prj.id) };
}

test('T-INV-072 · Retire a location: marked Retired, and the project falls back', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const { prj, site } = await siteStore(testId);
  const page = await asUser(userOf(t, 'admin'));
  await open(page, `/projects/${prj.id}/stock`);
  await expect(page.locator('main header.pgh p.ps')).toHaveText(subLine(`materials held in ${site}`, (await listStock(asApi(userOf(t, 'admin')))).summary.belowReorder));
  await openPage(page);
  const button = retireButton(page, site);
  await elementHydrated(button);
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await button.click();
  await answered;
  await expect(rowOf(page, site).locator('td').nth(2)).toHaveText('Retired');
  await expect(retireButton(page, site)).toHaveCount(0);
  expect((await locationsNamed(t, site)).map((l) => l.retired)).toEqual([true]);
  await page.reload();
  await expect(rowOf(page, site).locator('td').nth(2)).toHaveText('Retired');
  await open(page, `/projects/${prj.id}/stock`);
  await expect(page.getByText('No site store for this project yet', { exact: true })).toBeVisible();
  await expectNotThrottled(page);
});

test('T-INV-073 · A refused Retire is silent', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const name = nm('Central store', testId);
  const id = await registerLocation(asApi(userOf(t, 'admin')), name);
  const pageA = await asUser(userOf(t, 'admin'));
  const pageB = await asUser(userOf(t, 'admin'));
  await openPage(pageA);
  await openPage(pageB);
  const buttonA = retireButton(pageA, name);
  const buttonB = retireButton(pageB, name);
  await expect(buttonB).toBeVisible();
  await elementHydrated(buttonA);
  await elementHydrated(buttonB);
  const answeredA = pageA.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await buttonA.click();
  await answeredA;
  await expect(rowOf(pageA, name).locator('td').nth(2)).toHaveText('Retired');

  // tab B still shows it in use
  await expect(buttonB).toBeVisible();
  const answeredB = pageB.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await buttonB.click();
  await answeredB;
  await expect(rowOf(pageB, name).locator('td').nth(2)).toHaveText('Retired');
  await expectNotThrottled(pageB);

  await expectApiNotThrottled();
  const again = await asApi(userOf(t, 'admin')).post<{ code?: string; message?: string }>(`${STOCK}/locations/${id}/retire`);
  expect(again.status).toBe(404);
  expect(again.body).toMatchObject({ code: 'NOT_FOUND', message: 'No such active location.' });

  await bug('CF-PO-15', {
    symptom: async () => {
      // (the page's standing costing notice is a note, not an alert)
      await expect(pageB.locator('main [role="alert"]')).toHaveCount(0);
      await expect(pageB.getByText('No such active location.')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(pageB.getByText('No such active location.')).toBeVisible();
    },
  });
});

test('T-INV-074 · E4: roles without manage_settings are refused when they register or retire locations', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const admin = asApi(userOf(t, 'admin'));
  for (const role of ['sales', 'zero'] as const) {
    const key = `${testId}${role}`;
    const central = nm('Central store', key);
    const yard = nm('Wakad yard', key);
    const yardByApi = nm('Wakad yard by API', key);
    const centralId = await registerLocation(admin, central);
    const credential = userOf(t, role);
    const page = await asUser(credential);
    // While N-01 is open the page opens for a role with no module grant (a read), form and Retire included. Once it is
    // fixed the page is refused to them, and only the API half below applies.
    if (isOpen('N-01')) {
      await open(page, '/settings/inventory');
      await expect(page.locator('main header.pgh h1.pt'), role).toHaveText('Stock locations');
      await expect(rowOf(page, central), role).toHaveCount(1);
      const f = form(page);
      const drawn = (await f.count()) > 0;
      const retire = retireButton(page, central);
      const retireDrawn = (await retire.count()) > 0;
      // CF-RG-50: the form and Retire are drawn for a role the server refuses
      await bug('CF-RG-50', {
        symptom: async () => {
          expect(drawn, `${role}: the register form is drawn`).toBe(true);
          expect(retireDrawn, `${role}: Retire is drawn`).toBe(true);
        },
        fixed: async () => {
          expect(drawn, `${role}: no register form`).toBe(false);
          expect(retireDrawn, `${role}: no Retire`).toBe(false);
        },
      });
      if (drawn) {
        await formHydrated(f.getByRole('button', { name: BUTTON, exact: true }));
        await fill(f, { name: yard, kind: 'store' });
        await submit(page, f, BUTTON);
        await expectServerRefusal(f, 'You cannot register a stock location.', 'FORBIDDEN');
      }
      if (retireDrawn) {
        await elementHydrated(retire);
        const alertsBefore = await page.locator('main [role="alert"]').count();
        const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
        await retire.click();
        await answered;
        // the refusal is discarded by the action (CF-PO-15): a click the server refused draws nothing
        await bug('CF-PO-15', {
          symptom: async () => {
            await expect(rowOf(page, central), role).toHaveCount(1);
            await expect(rowOf(page, central).locator('td').nth(2), role).toHaveText('In use');
            await expect(page.locator('main [role="alert"]'), role).toHaveCount(alertsBefore);
            await expect(page.getByText(/You cannot retire a stock location/), role).toHaveCount(0);
          },
          fixed: async () => {
            await expect(page.getByText(/^You cannot retire a stock location\. \(FORBIDDEN, request [^)]+\)$/), role).toBeVisible();
          },
        });
      }
      await expectNotThrottled(page);
    }
    expect(await locationsNamed(t, yard), role).toEqual([]);
    expect((await locationsNamed(t, central)).map((l) => l.retired), role).toEqual([false]);

    // the same by API
    await expectApiNotThrottled();
    const mine = asApi(credential);
    const registered = await mine.post<{ code?: string; message?: string }>(`${STOCK}/locations`, { name: yardByApi, kind: 'store' });
    expect(registered.status, role).toBe(403);
    expect(registered.body, role).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot register a stock location.' });
    const retired = await mine.post<{ code?: string; message?: string }>(`${STOCK}/locations/${centralId}/retire`);
    expect(retired.status, role).toBe(403);
    expect(retired.body, role).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot retire a stock location.' });
    expect(await locationsNamed(t, yardByApi), role).toEqual([]);
    expect((await locationsNamed(t, central)).map((l) => l.retired), role).toEqual([false]);
  }
});

test('T-INV-075 · E5: the locations form with the API down', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const name = nm('Unsaved store', testId);
  const dead = await asUser(userOf(t, 'admin'), 'web', { dead: true });
  await dead.goto('/settings/inventory');
  await expectUnreachable(dead);
  const page = await asUser(userOf(t, 'admin'));
  const f = await openPage(page);
  await rerouteActionsToDead(page, 'web');
  await fill(f, { name, kind: 'store' });
  await submit(page, f, BUTTON);
  await expectOwnRefusal(f, 'The API is not reachable. Nothing was saved.');
  await expect(f).toBeVisible();
  expect(await locationsNamed(t, name)).toEqual([]);
});

test('T-INV-076 · E7: a double click registers one location', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const name = nm('Central store', testId);
  const page = await asUser(userOf(t, 'admin'));
  const f = await openPage(page);
  await fill(f, { name, kind: 'store' });
  // the name is unique per tenant, so a second row could never be written: the calls sent are what show the double
  // click was absorbed
  await holdActions(page);
  const posts = actionPosts(page);
  await f.getByRole('button', { name: BUTTON, exact: true }).dblclick();
  await expect(page.getByRole('button', { name: 'Registering…', exact: true })).toBeDisabled();
  await expect(f.getByRole('button', { name: BUTTON, exact: true })).toBeEnabled();
  expect(posts.count()).toBe(1);
  // one success, possibly followed by the duplicate refusal
  await expect(f.locator('.notice')).toHaveCount(1);
  const shown = (await f.locator('.notice').innerText()).replace(/\s+/g, ' ').trim();
  expect(shown.startsWith(`${name} registered.`) || shown.startsWith('A location with that name is already registered. (CONFLICT, request '), shown).toBe(true);
  expect(await locationsNamed(t, name)).toHaveLength(1);
  await expectNotThrottled(page);
});

test('T-INV-077 · E8: a refused register keeps the typed name and kind', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const name = nm('Central store', testId);
  await registerLocation(asApi(userOf(t, 'admin')), name);
  const page = await asUser(userOf(t, 'admin'));
  const f = await openPage(page);
  const project = `${prj.code} · ${prj.name}`;
  await fill(f, { name, kind: 'site', project });
  const projectId = await f.locator('#projectId').inputValue();
  expect(projectId).toBe(prj.id);
  await submit(page, f, BUTTON);
  await expectServerRefusal(f, 'A location with that name is already registered.', 'CONFLICT');
  await bugOnPage(page, 'CF-PO-12', {
    symptom: async () => {
      expect(await typed(f)).toEqual({ name: '', kind: 'store', project: '' });
    },
    fixed: async () => {
      expect(await typed(f)).toEqual({ name, kind: 'site', project: prj.id });
    },
  });
  expect(await locationsNamed(t, name)).toHaveLength(1);
});

test('T-INV-078 · L1 and L5 on the locations list', async ({ asUser }, testInfo) => {
  test.setTimeout(PROVISION + 240_000);
  const t = await freshTenant(testInfo, ['admin']);
  const admin = asApi(userOf(t, 'admin'));
  const page = await asUser(userOf(t, 'admin'));
  await open(page, '/settings/inventory');
  const empty = page.locator('main .empty');
  await expect(empty).toContainText('No locations registered');
  await expect(empty).toContainText('Register the stores and site stores you keep stock in below. Receipts and issues already recorded keep the store names they were written with.');
  await expect(page.locator('main h2.ct .sub').filter({ hasText: 'registered' })).toHaveText('0 registered');
  await expect(page.locator('table.tbl')).toHaveCount(0);

  const names: string[] = [];
  for (let n = 1; n <= 30; n += 1) {
    const name = `Store ${String(n).padStart(2, '0')}`;
    names.push(name);
    await registerLocation(admin, name);
  }
  const retired = expectStatus(await admin.get<{ items: Array<{ id: string; name: string }> }>(`${STOCK}/locations?limit=200`), 200, 'list').items.find((l) => l.name === 'Store 07');
  expectStatus(await admin.post(`${STOCK}/locations/${retired?.id ?? ''}/retire`), 204, 'retire Store 07');
  await open(page, '/settings/inventory');
  await expect(page.locator('main .pager .count')).toHaveText('All 30 locations');
  await expect(page.locator('main h2.ct .sub').filter({ hasText: 'registered' })).toHaveText('30 registered');
  await expect(page.locator('table.tbl tbody tr')).toHaveCount(30);
  // retired ones are listed too, marked, with nothing to retire
  await expect(rowOf(page, 'Store 07').locator('td').nth(2)).toHaveText('Retired');
  await expect(retireButton(page, 'Store 07')).toHaveCount(0);
  await expect(retireButton(page, 'Store 08')).toHaveCount(1);

  // past 50 the list pages
  for (let n = 31; n <= 55; n += 1) {
    const name = `Store ${String(n).padStart(2, '0')}`;
    names.push(name);
    await registerLocation(admin, name);
  }
  await open(page, '/settings/inventory');
  const next = page.locator('main .pager a[aria-label="Next page"]');
  const prev = page.locator('main .pager a[aria-label="Previous page"]');
  const listed = async (): Promise<string[]> => (await page.locator('table.tbl tbody tr td:first-child').allTextContents()).map((s) => s.trim());
  await expect(page.locator('main .pager .count')).toHaveText('Showing 1–50 of 55 locations');
  expect(await listed()).toEqual(names.slice(0, 50));
  await goesTo(page, () => next.click());
  await expect(page.locator('main .pager .count')).toHaveText('Showing 51–55 of 55 locations');
  expect(await listed()).toEqual(names.slice(50));
  await expect(next).toHaveAttribute('aria-disabled', 'true');
  await goesTo(page, () => prev.click());
  await expect(page.locator('main .pager .count')).toHaveText('Showing 1–50 of 55 locations');
  expect(await listed()).toEqual(names.slice(0, 50));
  await expectNotThrottled(page);
});
