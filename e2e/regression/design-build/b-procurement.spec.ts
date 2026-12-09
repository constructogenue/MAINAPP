import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { expectUnreachable } from '../stock/_helpers';
import { bug } from '../support/known-bugs';
import { isoDate } from '../support/ids';
import {
  BRIEF,
  BRIEF_STATUS,
  PLAN,
  asApi,
  crumbLabels,
  expectOutOfReach,
  expectRoleRead,
  formWith,
  h1,
  hydrated,
  input,
  makeBrief,
  makeProject,
  makeSelection,
  openTab,
  press,
  sectionOf,
  tabPath,
  userOf,
  wide,
  type Tenant,
} from './_helpers-b';
import { expectStatus } from '../support/api';

/** T-DB-169 to T-DB-178: Procurement plan (`procurement/page.tsx`, `services/projects/src/application/procurement-plan.ts`). */

interface PlanWire {
  targetCompletionDate: string | null;
  conflicts: Array<{ itemName: string; leadTimeWeeks: number; daysAvailable: number; daysShort: number; isFrozen: boolean; roomLabel: string }>;
  longLead: Array<{ itemName: string; leadTimeWeeks: number; status: string; roomLabel: string }>;
}

async function plan(tenant: Tenant, projectId: string): Promise<PlanWire> {
  return expectStatus(await asApi(userOf(tenant, 'admin')).get<PlanWire>(PLAN(projectId)), 200, 'read the procurement plan');
}

async function open(page: Page, projectId: string): Promise<void> {
  await openTab(page, projectId, 'procurement', 'Procurement plan');
}

/** A table's rows as their cells. */
async function cells(table: Locator): Promise<string[][]> {
  const out: string[][] = [];
  for (const row of await table.locator('tbody tr').all()) out.push((await row.locator('td').allTextContents()).map((s) => s.trim()));
  return out;
}

const longLead = (page: Page, n: number): Locator => sectionOf(page, `Long-lead items — ${String(n)}`);
const conflicts = (page: Page, n: number): Locator => sectionOf(page, `Cannot arrive in time — ${String(n)}`);

test('T-DB-169 · Procurement plan with no brief target date', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await makeSelection(admin, p.id, 'Task chair', 14);
  await makeSelection(admin, p.id, 'Reception sofa', null);
  const page = await as('admin');
  await open(page, p.id);
  expect(await crumbLabels(page)).toEqual([p.code, 'Procurement']);
  const tabs = page.locator('main nav.subtabs[aria-label="Views"] a');
  await expect(tabs).toHaveText(['Orders', 'Plan']);
  await expect(page.locator('main .notice.warn strong.t')).toHaveText([
    'There is no target completion date, so nothing can be late',
    'There is nothing to fill in on this screen',
  ]);
  await expect(longLead(page, 1)).toHaveCount(1);
  expect(await cells(longLead(page, 1).locator('table'))).toEqual([['Reception', 'Task chair', '14 weeks', 'Proposed']]);
  await expect(page.locator('main section.card h2.ct')).toHaveText(['Long-lead items — 1']);
  expect(await plan(tenant, p.id)).toMatchObject({ targetCompletionDate: null, conflicts: [], longLead: [{ itemName: 'Task chair', leadTimeWeeks: 14 }] });
  expect((await plan(tenant, p.id)).longLead).toHaveLength(1);
  await page.reload();
  await expect(longLead(page, 1)).toHaveCount(1);
});

test('T-DB-170 · Procurement plan: everything arrives in time', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const target = isoDate(1095);
  await makeBrief(admin, p.id, target);
  await makeSelection(admin, p.id, 'Task chair', 14);
  const page = await as('admin');
  await open(page, p.id);
  await expect(page.locator('main .notice:not(.warn) p')).toHaveText(`Everything with a lead time can still arrive before ${target}.`);
  await expect(sectionOf(page, 'Cannot arrive in time')).toHaveCount(0);
  await expect(page.locator('main .notice.warn strong.t')).toHaveText(['There is nothing to fill in on this screen']);
  const read = await plan(tenant, p.id);
  expect(read.conflicts).toEqual([]);
  expect(read.targetCompletionDate).toBe(target);
});

/** Whole days from one `YYYY-MM-DD` day to another. */
function daysFrom(from: string, to: string): number {
  const at = (d: string): number => {
    const [y, m, day] = d.split('-').map(Number) as [number, number, number];
    return Date.UTC(y, m - 1, day);
  };
  return Math.round((at(to) - at(from)) / 86_400_000);
}

test('T-DB-171 · Procurement plan: an item that cannot arrive, frozen and not frozen', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  // 60 days from today in India
  const target = isoDate(60);
  await makeBrief(admin, p.id, target);
  await makeSelection(admin, p.id, 'Imported marble', 20, 'approved');
  await makeSelection(admin, p.id, 'Custom rug', 26);
  const page = await as('admin');
  await open(page, p.id);
  const section = conflicts(page, 2);
  await expect(section).toHaveCount(1);
  await expect(section.locator('p.muted')).toHaveText(`Measured against ${target}, the target completion on the current brief.`);
  const rows = await cells(section.locator('table'));
  const read = await plan(tenant, p.id);
  const byName = new Map(read.conflicts.map((c) => [c.itemName, c]));
  expect(rows).toHaveLength(2);
  expect(read.conflicts).toHaveLength(2);
  await expect(section.locator('.pager .count')).toHaveText('All 2 conflicts');
  await expectNotThrottled(page);
  // daysShort = leadWeeks × 7 − daysAvailable. The server counts days available from the UTC day (CF-RG-33), so between
  // 00:00 and 05:30 IST it has one more day than the 60 the India date gives.
  const check = async (available: number): Promise<void> => {
    expect(rows.find((r) => r[1] === 'Imported marble')).toEqual(['Reception', 'Imported marble', '20 weeks', String(available), `${String(140 - available)} days`, 'Approved — needs an alternative']);
    expect(rows.find((r) => r[1] === 'Custom rug')).toEqual(['Reception', 'Custom rug', '26 weeks', String(available), `${String(182 - available)} days`, 'Not approved yet']);
    expect(byName.get('Imported marble')).toMatchObject({ leadTimeWeeks: 20, daysAvailable: available, daysShort: 140 - available, isFrozen: true });
    expect(byName.get('Custom rug')).toMatchObject({ leadTimeWeeks: 26, daysAvailable: available, daysShort: 182 - available, isFrozen: false });
  };
  await bug('CF-RG-33', {
    symptom: async () => {
      // the UTC day, which is what the server counts from. Between 00:00 and 05:30 IST that is one day behind India's, so
      // this branch tells the bug from its fix only in that window; the rest of the day both are 60 (the figures are still
      // asserted exactly)
      await check(daysFrom(new Date().toISOString().slice(0, 10), target));
    },
    fixed: async () => {
      await check(60);
    },
  });
  await page.reload();
  await expect(conflicts(page, 2)).toHaveCount(1);
});

test('T-DB-172 · Procurement plan reads the current brief, not a superseded one', async ({ tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const first = await makeBrief(admin, p.id, isoDate(30));
  await makeSelection(admin, p.id, 'Imported marble', 20);
  // with v1 alone the item cannot arrive in 30 days
  expect((await plan(tenant, p.id)).conflicts.map((c) => c.itemName)).toEqual(['Imported marble']);
  // v1 is issued, which freezes it (RPT-D-27), so the next save is v2 and v1 is superseded (only the client acknowledges)
  expectStatus(await admin.post(BRIEF_STATUS(first), { status: 'issued' }), 200, 'issue v1');
  const second = await makeBrief(admin, p.id, isoDate(1095));
  expect(second).not.toBe(first);
  const versions = expectStatus(await admin.get<{ items: Array<{ id: string; version: number; status: string }> }>(BRIEF(p.id)), 200, 'list briefs').items;
  expect(versions.map((v) => [v.version, v.status])).toEqual([[2, 'draft'], [1, 'superseded']]);
  const read = await plan(tenant, p.id);
  expect(read.targetCompletionDate).toBe(isoDate(1095));
  expect(read.conflicts).toEqual([]);
});

test('T-DB-173 · Orders and Plan tabs', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const tabs = page.locator('main nav.subtabs[aria-label="Views"]');
  await expect(tabs.getByRole('link', { name: 'Plan', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(tabs.getByRole('link', { name: 'Orders', exact: true })).not.toHaveAttribute('aria-current', /.+/);
  await tabs.getByRole('link', { name: 'Orders', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/orders$`));
  const back = page.locator('main nav.subtabs[aria-label="Views"]').getByRole('link', { name: 'Plan', exact: true });
  await expect(back).toHaveAttribute('href', `/projects/${p.id}/procurement`);
  await expect(page.locator('main nav.subtabs[aria-label="Views"]').getByRole('link', { name: 'Orders', exact: true })).toHaveAttribute('aria-current', 'page');
  await back.click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/procurement$`));
  await expect(h1(page)).toHaveText('Procurement plan');
});

test('T-DB-174 · Procurement plan for roles with and without `purchase_orders`', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await makeBrief(admin, p.id, isoDate(60));
  await makeSelection(admin, p.id, 'Imported marble', 20, 'approved');
  for (const role of ['proc', 'manager'] as const) {
    const page = await as(role);
    await open(page, p.id);
    await expect(conflicts(page, 1)).toHaveCount(1);
    // the plan has its own entry, Procurement › Plan, since CF-TST-05: it is the one lit on the plan
    await expect(page.locator(`nav[aria-label="Main"] a[href="/projects/${p.id}/procurement"]`)).toHaveAttribute('aria-current', 'page');
  }
  const read = await asApi(userOf(tenant, 'zero')).get(PLAN(p.id));
  const shown = expectRoleRead(read);
  const zero = await as('zero');
  await zero.setViewportSize({ width: 1700, height: 1000 });
  await zero.goto(tabPath(p.id, 'procurement'));
  await expectNotThrottled(zero);
  if (shown) {
    await expect(h1(zero)).toHaveText('Procurement plan');
    await expect(conflicts(zero, 1)).toHaveCount(1);
  } else {
    await expectOutOfReach(zero);
    await expect(conflicts(zero, 1)).toHaveCount(0);
  }
});

test('T-DB-175 · L1 Long-lead items: none recorded', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await makeSelection(admin, p.id, 'Reception sofa', null);
  await makeSelection(admin, p.id, 'Task chair', null);
  const page = await as('admin');
  await open(page, p.id);
  const section = longLead(page, 0);
  await expect(section).toHaveCount(1);
  await expect(section.locator('.empty .es-h')).toHaveText('Nothing with a lead time recorded');
  await expect(section.locator('.empty p')).toHaveText(
    'A selection carries how many weeks it takes to arrive, and without that this list cannot be worked out — an empty list here is not the same as no risk.',
  );
  await expect(section.locator('table')).toHaveCount(0);
  expect((await plan(tenant, p.id)).longLead).toEqual([]);
});

test('T-DB-176 · L4 Long-lead items: fixed order, longest lead first, then name', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await makeSelection(admin, p.id, 'Sofa', 6);
  await makeSelection(admin, p.id, 'Task chair', 14);
  await makeSelection(admin, p.id, 'Bar stool', 14);
  const page = await as('admin');
  await open(page, p.id);
  const rows = await cells(longLead(page, 3).locator('table'));
  expect(rows.map((r) => [r[1], r[2]])).toEqual([['Bar stool', '14 weeks'], ['Task chair', '14 weeks'], ['Sofa', '6 weeks']]);
  expect((await plan(tenant, p.id)).longLead.map((i) => i.itemName)).toEqual(['Bar stool', 'Task chair', 'Sofa']);
});

test('T-DB-177 · L6 Long-lead items: a new lead time lands in its place', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await makeSelection(admin, p.id, 'Task chair', 14);
  await makeSelection(admin, p.id, 'Sofa', 6);
  const page = await as('admin');
  await wide(page);
  await page.goto(`/projects/${p.id}/selections`);
  const form = await hydrated(formWith(page.locator('main'), 'Propose it'), 'Propose it');
  await input(form, 'itemName').fill('Imported marble');
  await input(form, 'leadTimeWeeks').fill('20');
  await press(page, form, 'Propose it');
  await expect(page.locator('main section.card h2.ct').first()).toHaveText('Selections — 3');
  await open(page, p.id);
  const rows = await cells(longLead(page, 3).locator('table'));
  expect(rows.map((r) => [r[1], r[2]])).toEqual([['Imported marble', '20 weeks'], ['Task chair', '14 weeks'], ['Sofa', '6 weeks']]);
  expect((await plan(tenant, p.id)).longLead.map((i) => [i.itemName, i.leadTimeWeeks])).toEqual([['Imported marble', 20], ['Task chair', 14], ['Sofa', 6]]);
});

test('T-DB-178 · L7 Procurement plan: an unreachable API is not "nothing late"', async ({ tenant, asUser, testId }) => {
  const p = await makeProject(tenant, testId);
  const dead = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await dead.goto(tabPath(p.id, 'procurement'));
  await expectUnreachable(dead);
  await expect(dead.getByText('Everything with a lead time can still arrive', { exact: false })).toHaveCount(0);
  await expect(dead.getByText('Nothing with a lead time recorded')).toHaveCount(0);
  await expect(dead.getByText('There is no target completion date', { exact: false })).toHaveCount(0);
});
