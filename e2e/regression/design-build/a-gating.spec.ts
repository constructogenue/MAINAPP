import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { freshTenant } from '../support/tenants';
import { bug } from '../support/known-bugs';
import { card } from '../projects/_helpers';
import {
  DBP,
  MODULE_KEYS,
  S1,
  addRoomApi,
  addSelectionApi,
  asApi,
  briefAt,
  briefRows,
  expectApiNotThrottled,
  expectNotThrottled,
  h1,
  makeProject,
  moduleStates,
  open,
  pathOf,
  roleBug,
  roleReadBug,
  roomRows,
  sectionOf,
  setModules,
  switchAllOff,
  userOf,
} from './_helpers-a';

/**
 * T-DB-001, 002, 004, 005, 007: module on/off gating, in the project sidebar, on the module URLs and on the Overview's
 * "Milestones this week" card (`apps/web/lib/nav.ts`, `lib/routes.ts`, `services/host/src/api/modules.ts`).
 * T-DB-003 and 006 (the API half of the gate) are in `a-design-build.api.spec.ts`.
 *
 * Plan deviation: T-DB-001 says each switch adds its own sidebar entry, `procurement_plan` to "Procurement plan". The entry
 * is "Plan", under the project's Procurement head (CF-TST-05), so that is the name asserted. Until CF-TST-05 the sidebar had
 * none and this switch was asserted to add nothing. The Orders page's "Plan" tab is drawn whatever the switch says (see the
 * report).
 */

/** The page links of the project sidebar, as labelled (a section's own heading is not one of them). */
async function sidebarPages(page: Page): Promise<string[]> {
  const nav = page.locator('nav[aria-label="Main"]');
  await expect(nav.locator('.nav-back')).toBeVisible();
  return nav.locator('.nav-sec .nav-pages > li a:not(.nav-plus) .nav-t').allTextContents();
}

/** The sidebar entry each switch draws (`NAV_PROJECT`); `procurement_plan`'s is "Plan", under Procurement. */
const ENTRY: Record<(typeof MODULE_KEYS)[number], string | null> = {
  design_brief: 'Brief',
  design_deliverables: 'Design',
  room_selections: 'Selections',
  commercial_agreement: 'Commercials',
  procurement_plan: 'Plan',
  joinery_packages: 'Joinery',
  delivery_milestones: 'Milestones',
  handover: 'Handover',
  warranty: 'Warranty',
  design_timesheets: 'Timesheets',
  client_actions: 'Client actions',
};

test('T-DB-001 · The sidebar hides each tab whose module is off', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin']);
  const admin = asApi(userOf(tenant, 'admin'));
  const p1 = await makeProject(tenant, 'T-DB-001');
  await switchAllOff(admin);
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, `/projects/${p1.id}`);

  const off = await sidebarPages(page);
  const entries = Object.values(ENTRY).filter((e): e is string => e !== null);
  for (const entry of entries) expect(off, `${entry} is hidden with every module off`).not.toContain(entry);
  for (const kept of ['BOQ', 'Takeoff', 'Variations', 'Drawings']) expect(off, `${kept} is not a switchable module`).toContain(kept);
  expect(Object.values(await moduleStates(admin)).filter(Boolean)).toEqual([]);
  // the Orders page's subtabs, with Procurement plan off
  const ordersTabs = async (): Promise<string[]> => {
    await page.goto(`/projects/${p1.id}/orders`);
    const tabs = page.locator('nav.subtabs[aria-label="Views"] a');
    await expect(tabs.first()).toBeVisible();
    return tabs.allTextContents();
  };
  const tabsOff = await ordersTabs();

  const expected = [...off];
  const on: string[] = [];
  for (const key of MODULE_KEYS) {
    await setModules(admin, true, [key]);
    on.push(key);
    const states = await moduleStates(admin);
    expect(Object.keys(states).filter((k) => states[k] === true).sort(), `GET /settings/modules after switching ${key} on`).toEqual([...on].sort());
    await page.reload();
    const entry = ENTRY[key];
    if (entry !== null) expected.push(entry);
    expect((await sidebarPages(page)).sort(), `the sidebar after ${key}`).toEqual([...expected].sort());
  }
  // all eleven on: every entry is there
  const all = await sidebarPages(page);
  for (const entry of entries) expect(all).toContain(entry);
  const tabsOn = await ordersTabs();
  await expectNotThrottled(page);
  await bug('CF-RG-90', {
    // `purchase-orders/tabs.tsx` draws "Plan" whatever `procurement_plan` says; off, it opens a not-found page
    symptom: async () => {
      expect(tabsOff).toEqual(['Orders', 'Plan']);
      expect(tabsOn).toEqual(['Orders', 'Plan']);
    },
    fixed: async () => {
      expect(tabsOff).toEqual(['Orders']);
      expect(tabsOn).toEqual(['Orders', 'Plan']);
    },
  });
});

const MODULE_PAGES = ['brief', 'design', 'selections', 'commercials', 'procurement', 'joinery', 'milestones', 'handover', 'warranty', 'timesheets', 'client-actions'] as const;

test('T-DB-002 · The URL of a switched-off module reads as a broken link', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin']);
  const admin = asApi(userOf(tenant, 'admin'));
  const p1 = await makeProject(tenant, 'T-DB-002');
  await switchAllOff(admin);
  const page = await asUser(userOf(tenant, 'admin'));
  const seen: Array<{ tab: string; heading: string | null; body: string | null; headers: number; text: string }> = [];
  for (const tab of MODULE_PAGES) {
    await page.goto(pathOf(p1.id, tab));
    await expect(page.locator('header.topbar'), tab).toBeVisible();
    // the page has settled once it draws its answer: the not-found state, or the notice that the module is switched off
    // (a project header alone is not enough: the route's loading skeleton draws one before the page has answered)
    await expect(page.locator('main .empty b.es-h').or(page.locator('main .notice', { hasText: /switched off/i })).first(), tab).toBeVisible();
    seen.push({
      tab,
      heading: (await page.locator('main .empty b.es-h').count()) > 0 ? await page.locator('main .empty b.es-h').first().textContent() : null,
      body: (await page.locator('main .empty p').count()) > 0 ? await page.locator('main .empty p').first().textContent() : null,
      headers: await page.locator('main header.pgh').count(),
      text: (await page.locator('main').innerText()).replace(/\s+/g, ' '),
    });
  }
  await expectNotThrottled(page);
  await bug('CF-PRJ-19', {
    symptom: async () => {
      for (const s of seen) {
        expect(s.heading, s.tab).toBe('This page could not be found');
        expect(s.body, s.tab).toBe('The link may be old, or the record may have been removed. Nothing here is hidden from you on purpose — a thing you may not see is refused by name.');
        expect(s.headers, `${s.tab} draws no project header`).toBe(0);
      }
    },
    fixed: async () => {
      for (const s of seen) {
        expect(s.headers, `${s.tab} keeps the project header`).toBe(1);
        expect(s.text, s.tab).toMatch(/switched off/i);
        expect(s.text, `${s.tab} says who can switch it on`).toMatch(/administrator|settings/i);
        expect(s.heading, s.tab).not.toBe('This page could not be found');
      }
    },
  });
});

test('T-DB-004 · Switching a module back on restores its data untouched', async ({ asUser }, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin']);
  const admin = asApi(userOf(tenant, 'admin'));
  const p1 = await makeProject(tenant, 'T-DB-004');
  const v1 = await briefAt(admin, p1.id, 'draft');
  await addRoomApi(admin, v1.id, { roomName: 'Boardroom', areaSqft: 450 });
  await addRoomApi(admin, v1.id, { roomName: 'Pantry', areaSqft: 120 });
  const counts = async (): Promise<{ briefs: number; rooms: number }> => ({ briefs: (await briefRows(tenant, p1.id)).length, rooms: (await roomRows(tenant, v1.id)).length });
  expect(await counts()).toEqual({ briefs: 1, rooms: 2 });

  await setModules(admin, false, ['design_brief']);
  const off = await admin.get<{ code?: string; message?: string }>(`${DBP}/brief/projects/${p1.id}`);
  expect(off.status).toBe(404);
  expect(off.body).toMatchObject({ code: 'NOT_FOUND', message: 'no such route' });
  expect(await counts()).toEqual({ briefs: 1, rooms: 2 });
  await setModules(admin, true, ['design_brief']);

  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, pathOf(p1.id, 'brief'));
  await expect(h1(page)).toHaveText('Brief');
  await expect(sectionOf(page, 'Version 1')).toHaveCount(1);
  await expect(sectionOf(page, 'Rooms').locator('tbody tr td:first-child')).toHaveText(['Boardroom', 'Pantry']);
  expect(await counts()).toEqual({ briefs: 1, rooms: 2 });
  await page.reload();
  await expect(sectionOf(page, 'Rooms').locator('tbody tr td:first-child')).toHaveText(['Boardroom', 'Pantry']);
});

test('T-DB-005 · The Overview\'s milestones card is gated on the role module, not the tenant module', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin']);
  const admin = asApi(userOf(tenant, 'admin'));
  const p1 = await makeProject(tenant, 'T-DB-005');
  // both are in the past: while the module is on they are late, so the card lists them
  for (const m of [
    { name: 'Ceiling grid complete', plannedStart: '2025-12-01', plannedFinish: '2025-12-10' },
    { name: 'Partition framing', plannedStart: '2026-01-05', plannedFinish: '2026-01-20' },
  ]) {
    const made = await admin.post(`${DBP}/milestones/projects/${p1.id}`, m);
    expect(made.status, m.name).toBe(201);
  }
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, `/projects/${p1.id}`);
  const milestones = card(page, 'Milestones this week');
  await expect(milestones.locator('ul.list.day > li a')).toHaveText(['Ceiling grid complete', 'Partition framing']);

  await setModules(admin, false, ['delivery_milestones']);
  await page.reload();
  // the Overview has settled when a card that does not depend on milestones is drawn
  await expect(page.locator('main header.pgh')).toBeVisible();
  await expect(card(page, 'Site this week')).toBeVisible();
  await expectNotThrottled(page);
  // switching the module off deleted nothing
  expect(Number(await db.value(`SELECT count(*)::int FROM projects.delivery_milestones WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, p1.id]))).toBe(2);
  await bug('CF-PRJ-19', {
    // a 404 is read as "nothing due": the module is off, the two milestones are still there
    symptom: async () => {
      await expect(milestones).toHaveCount(1);
      await expect(milestones.locator('.absent p')).toHaveText(
        'No milestone on this project is due or slipping this week. Give each milestone a date and the ones due or slipping show here.',
      );
      await milestones.getByRole('link', { name: 'Milestones', exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/projects/${p1.id}/milestones$`));
      await expect(page.locator('main .empty b.es-h')).toHaveText('This page could not be found');
    },
    fixed: async () => {
      // the plan takes "hidden, or reading that the module is off"; the fix hides it, so that is asserted, on a settled
      // page (Site this week drawn above) and again after a reload
      await expect(milestones).toHaveCount(0);
      await page.reload();
      await expect(card(page, 'Site this week')).toBeVisible();
      await expect(milestones).toHaveCount(0);
    },
  });
});

test('T-DB-007 · Roles without projects or purchase_orders get no menu entry, but the URL works', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const milestone = await admin.post<{ id: string }>(`${DBP}/milestones/projects/${p1.id}`, { name: 'Ceiling grid complete', plannedStart: '2025-12-01', plannedFinish: '2025-12-10' });
  expect(milestone.status).toBe(201);
  expect((await admin.post(`${DBP}/handover/projects/${p1.id}/items`, { kind: 'snag', description: 'Paint touch-up at the pantry door', severity: 'minor' })).status).toBe(201);
  expect((await admin.post(`${DBP}/warranty/projects/${p1.id}`, { title: 'Pantry tap leaks' })).status).toBe(201);
  await addSelectionApi(admin, p1.id, { ...S1, leadTimeWeeks: 14 });
  const writes = async (): Promise<{ milestones: number; items: number; cases: number }> => ({
    milestones: Number(await db.value(`SELECT count(*)::int FROM projects.delivery_milestones WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, p1.id])),
    items: Number(await db.value(`SELECT count(*)::int FROM projects.handover_items WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, p1.id])),
    cases: Number(await db.value(`SELECT count(*)::int FROM projects.warranty_cases WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, p1.id])),
  });
  expect(await writes()).toEqual({ milestones: 1, items: 1, cases: 1 });

  const roles = ['designer', 'sales', 'finance'] as const;
  // What each role lacks decides what it is refused. All three lack `projects`, which gates Milestones, Handover and
  // Warranty. Designer and sales also lack `purchase_orders`, which gates Orders and the Procurement plan; finance has
  // held it since CF-RG-101's fix (the standing decision), so that half is its own and is asserted as present.
  const lacksOrders = (role: (typeof roles)[number]): boolean => role !== 'finance';
  const tabsOf = (role: (typeof roles)[number]): string[] =>
    lacksOrders(role) ? ['milestones', 'handover', 'warranty', 'procurement'] : ['milestones', 'handover', 'warranty'];
  const readsOf = (role: (typeof roles)[number]): string[] =>
    ['GET milestones', 'GET handover', 'GET warranty', ...(lacksOrders(role) ? ['GET procurement plan'] : [])];
  const shown: Array<{ role: string; tab: string; h1: string | null; sections: string[]; refusalStates: number }> = [];
  const api: Array<{ role: string; call: string; status: number; code: unknown }> = [];
  for (const role of roles) {
    const page = await as(role);
    await open(page, `/projects/${p1.id}`);
    const menu = await sidebarPages(page);
    // Orders, and the procurement plan's own entry beside it, are drawn for `purchase_orders`
    const gone = ['Milestones', 'Handover', 'Warranty', ...(lacksOrders(role) ? ['Orders', 'Plan'] : [])];
    for (const entry of gone) expect(menu, `${role}: ${entry} is not in the menu`).not.toContain(entry);
    if (!lacksOrders(role)) {
      expect(menu, `${role} holds purchase_orders: Orders is in the menu`).toContain('Orders');
      expect(menu, `${role} holds purchase_orders: the procurement plan's entry is in the menu`).toContain('Plan');
    }
    for (const tab of tabsOf(role)) {
      await page.goto(pathOf(p1.id, tab));
      await expect(page.locator('header.topbar')).toBeVisible();
      await expect(page.locator('main header.pgh h1.pt').or(page.locator('main .empty b.es-h')).or(page.locator('main [role="alert"]')).first()).toBeVisible();
      shown.push({
        role,
        tab,
        h1: (await page.locator('main header.pgh h1.pt').count()) > 0 ? await page.locator('main header.pgh h1.pt').first().textContent() : null,
        sections: await page.locator('main section.card h2.ct').allTextContents(),
        // the not-found state or a refusal alert, as `expectPageRefused` reads a refused page
        refusalStates: (await page.locator('main .empty b.es-h').filter({ hasText: /could not be found$/ }).count()) + (await page.locator('main [role="alert"]').count()),
      });
    }
    const as_ = asApi(userOf(tenant, role));
    const calls: Array<[string, () => Promise<{ status: number; body: unknown }>]> = [
      ['GET milestones', () => as_.get(`${DBP}/milestones/projects/${p1.id}`)],
      ['POST milestone', () => as_.post(`${DBP}/milestones/projects/${p1.id}`, { name: `${role} milestone`, plannedStart: '2025-12-01', plannedFinish: '2025-12-10' })],
      ['GET handover', () => as_.get(`${DBP}/handover/projects/${p1.id}`)],
      ['POST snag', () => as_.post(`${DBP}/handover/projects/${p1.id}/items`, { kind: 'snag', description: `${role} snag`, severity: 'minor' })],
      ['GET warranty', () => as_.get(`${DBP}/warranty/projects/${p1.id}`)],
      ['POST claim', () => as_.post(`${DBP}/warranty/projects/${p1.id}`, { title: `${role} claim` })],
      ...(lacksOrders(role)
        ? ([['GET procurement plan', () => as_.get(`${DBP}/procurement-plan/projects/${p1.id}`)]] as Array<[string, () => Promise<{ status: number; body: unknown }>]>)
        : []),
    ];
    for (const [call, run] of calls) {
      const res = await run();
      api.push({ role, call, status: res.status, code: (res.body as { code?: unknown } | null)?.code });
    }
  }
  await expectApiNotThrottled();
  const after = await writes();
  const gets = api.filter((a) => a.call.startsWith('GET'));
  const posts = api.filter((a) => a.call.startsWith('POST'));
  // pages and reads: N-01 alone
  await roleReadBug(
    async () => {
      // every URL renders its full page, with its forms
      for (const s of shown) {
        expect(s.h1, `${s.role} ${s.tab}`).toBe({ milestones: 'Milestones', handover: 'Handover', warranty: 'Warranty', procurement: 'Procurement plan' }[s.tab]);
      }
      for (const s of shown.filter((x) => x.tab === 'milestones')) expect(s.sections, `${s.role} milestones`).toContain('Add a milestone');
      for (const s of shown.filter((x) => x.tab === 'handover')) expect(s.sections, `${s.role} handover`).toContain('Raise an item');
      for (const s of shown.filter((x) => x.tab === 'warranty')) expect(s.sections, `${s.role} warranty`).toContain('Raise a claim');
      expect(gets.map((a) => [a.role, a.call, a.status])).toEqual(roles.flatMap((r) => readsOf(r).map((c) => [r, c, 200])));
    },
    async () => {
      for (const s of shown) {
        expect(s.refusalStates, `${s.role} ${s.tab} draws one refusal`).toBe(1);
        expect(s.sections.filter((t) => /^(Add a milestone|Raise an item|Raise a claim)$/.test(t)), `${s.role} ${s.tab} draws none of its forms`).toEqual([]);
      }
      expect(gets.map((a) => [a.role, a.call, a.status, a.code]), 'every read is refused 403').toEqual(gets.map((a) => [a.role, a.call, 403, 'FORBIDDEN']));
    },
  );
  // writes: RPT-B-1 and N-01
  await roleBug(
    async () => {
      expect(posts.map((a) => [a.role, a.call, a.status])).toEqual(roles.flatMap((r) => ['POST milestone', 'POST snag', 'POST claim'].map((c) => [r, c, 201])));
      // the setup's one of each, and one more per role
      const each = 1 + roles.length;
      expect(after).toEqual({ milestones: each, items: each, cases: each });
    },
    async () => {
      expect(posts.map((a) => [a.role, a.call, a.status, a.code]), 'every write is refused 403').toEqual(posts.map((a) => [a.role, a.call, 403, 'FORBIDDEN']));
      expect(after).toEqual({ milestones: 1, items: 1, cases: 1 });
    },
  );
});
