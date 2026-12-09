import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  banner,
  crumbs,
  field,
  h1,
  navLink,
  open,
  openSection,
  principalId,
  project,
  rawAddTeamMember,
  sub,
  success,
  userOf,
  waitAnswered,
  type ProjectWire,
} from './_helpers';

/**
 * The project header every page inside a project carries (`ProjectPageHeader`,
 * `header.tsx`) and its read-only banner (`ReadOnlyBanner`), on Team and BOQ —
 * the Overview uses a bare `PageHeader` — and two writes the banner promises
 * are refused, and are not.
 *
 * Pooled tenant: each row creates and moves its own project.
 *
 * Fixture (the plan's `rawAddTeamMember(project, manager)`): Team is read as
 * `manager`, so the manager is first put on the project's team. The team read answers 404 to anyone neither on
 * the team nor holding `manage_users` (`services/host/src/api/team.ts:59`),
 * and the page then draws that refusal in place of the header (N-04).
 */

async function onTeam(tenant: Tenant, p: ProjectWire): Promise<void> {
  await rawAddTeamMember(tenant, p.id, await principalId(tenant, userOf(tenant, 'manager')), 'Project manager');
}

/** The project's People › Team, reached through its menu (open the Overview, then People › Team). */
async function teamThroughMenu(page: Page, p: ProjectWire): Promise<void> {
  await open(page, `/projects/${p.id}`);
  await openSection(page, 'People');
  await navLink(page, 'Team').click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/team$`));
}

test('T-PROJ-075 · The project header on a page built on ProjectPageHeader', async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress', { originalValue: '1250000000' });
  await onTeam(tenant, p);
  const page = await as('manager');
  await teamThroughMenu(page, p);
  await expect(crumbs(page)).toHaveText([p.code, 'People']);
  await expect(h1(page)).toHaveText('Team');
  await expect(sub(page)).toHaveText(`${p.name} · In progress · contract ₹1,25,00,000.00`);
  await expect(sub(page).locator('.pill')).toHaveText('In progress');
});

test('T-PROJ-076 · The section crumb links to the Overview', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  await onTeam(tenant, p);
  const page = await as('manager');
  await teamThroughMenu(page, p);
  const crumb = crumbs(page).filter({ hasText: /^People$/ });
  // where the crumb points, read before the click (`ProjectPageHeader` gives the section crumb the Overview's address today)
  const target = (await crumb.getAttribute('href')) ?? '';
  await crumb.click();
  await expectNotThrottled(page);
  await bug('N-16', {
    symptom: async () => {
      await expect(page).toHaveURL(new RegExp(`/projects/${p.id}$`));
      await expect(h1(page)).toHaveText('Overview');
    },
    fixed: async () => {
      // The People section has no page of its own: the sidebar holds Team and Timesheets under it (`lib/nav.ts`), so the
      // crumb can only name one of them, and the first, Team, is where this test stands. "The URL changed from Team"
      // therefore cannot be required of every fix (it would rule out one that names Team). What rules a no-op out is
      // the address: read before the click, it is a page inside the project, not the Overview, and it is where the click lands.
      expect(target, 'the People crumb names a page inside the project, not the Overview').toMatch(new RegExp(`^/projects/${p.id}/[a-z-]+$`));
      await expect(page).toHaveURL((u) => u.pathname === target);
      await expect(h1(page)).toBeVisible();
      await expect(h1(page)).not.toHaveText('Overview');
      await expect(crumbs(page).last()).toHaveText('People');
    },
  });
});

test('T-PROJ-077 · Read-only banner on a handed-over project', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'handed_over');
  await onTeam(tenant, p);
  const page = await as('manager');
  for (const path of ['team', 'boq']) {
    await open(page, `/projects/${p.id}/${path}`);
    await expect(banner(page).locator('strong.t'), path).toHaveText(`Read-only · handed over on ${String(p.handedOverOn)}`);
    await expect(banner(page).locator('p'), path).toHaveText(
      `Snags, final bills and retention are still worked from here, from Money. Nothing else on ${p.code} can be raised or changed; everything stays readable and exportable.`,
    );
    // the header drops its primary on a read-only project (`header.tsx:72`), on every page
    await expect(page.locator('main header.pgh .pgh-a a.btn.primary'), path).toHaveCount(0);
  }
  // the BOQ is empty, so its empty state is drawn; and the add form, by its own address
  const emptyAdd = page.locator('main .empty a.btn.primary').filter({ hasText: 'Add a line' });
  const addSection = page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: /^Add a line$/ }) });
  await expect(page.locator('main .empty b.es-h')).toHaveText('No lines yet');
  const emptyAddCount = await emptyAdd.count();
  await open(page, `/projects/${p.id}/boq?new=1#add-line`);
  await expect(banner(page).locator('strong.t')).toHaveText(`Read-only · handed over on ${String(p.handedOverOn)}`);
  await expectNotThrottled(page);
  await bug('CF-RG-19', {
    symptom: async () => {
      expect(emptyAddCount).toBe(1);
      await expect(addSection.locator('form').getByRole('button', { name: 'Add line' })).toHaveCount(1);
    },
    fixed: async () => {
      expect(emptyAddCount).toBe(0);
      await expect(addSection).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Add line' })).toHaveCount(0);
    },
  });
});

test('T-PROJ-078 · Read-only banner on closed and lost projects', async ({ as, tenant, testId }) => {
  const page = await as('manager');
  const admin = await as('admin');
  for (const [state, title] of [
    ['closed', 'Closed · final'],
    ['lost', 'Lost · final'],
  ] as const) {
    const p = await project(tenant, testId, state);
    await onTeam(tenant, p);
    await open(page, `/projects/${p.id}/team`);
    await expect(banner(page).locator('strong.t'), state).toHaveText(title);
    await expect(banner(page).locator('p'), state).toHaveText(`Nothing on ${p.code} can be raised or changed; everything stays readable and exportable.`);
    // and each empty page of it says what cannot be added now, in words true of every state a project is no longer worked in
    // (read as the administrator, who reaches every module)
    for (const [path, said] of [
      ['boq', 'Nothing was added to this BOQ, and no line can be added now.'],
      ['brief', 'No brief was written down, and none can be written now.'],
      ['commercials', 'No agreement was recorded, and none can be recorded now.'],
      ['milestones', 'No milestone was set, and none can be set now.'],
    ] as const) {
      await open(admin, `/projects/${p.id}/${path}`);
      await expect(banner(admin).locator('strong.t'), `${state} ${path}`).toHaveText(title);
      await expect(admin.locator('main').getByText(said, { exact: true }), `${state} ${path}`).toHaveCount(1);
    }
  }
});

test('T-PROJ-080 · The banner\'s promise fails: a selection is saved on a handed-over project', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'handed_over');
  const page = await as('manager');
  await open(page, `/projects/${p.id}/selections`);
  await expect(banner(page).locator('strong.t')).toHaveText(`Read-only · handed over on ${String(p.handedOverOn)}`);
  const rows = async (): Promise<number> =>
    Number(await db.value(`SELECT count(*)::int FROM projects.room_selections WHERE project_id = $1 AND item_name = $2`, [p.id, 'Pantry bench, solid ash']));
  await expectNotThrottled(page);
  await bug(['CF-PRJ-09', 'RPT-D-20'], {
    symptom: async () => {
      // the presses live here: once the defects are closed no form is drawn to press
      const form = page.locator('main form').filter({ has: page.getByRole('button', { name: 'Propose it' }) });
      await formHydrated(field(form, 'itemName'));
      await field(form, 'roomLabel').fill('Pantry');
      await field(form, 'itemName').fill('Pantry bench, solid ash');
      await form.getByRole('button', { name: 'Propose it' }).click();
      await waitAnswered(page, form);
      await expect(success(form)).toHaveText('Pantry bench, solid ash proposed.');
      expect(await rows()).toBe(1);
      await page.reload();
      await expect(page.locator('main').getByText('Pantry bench, solid ash', { exact: true })).toHaveCount(1);
    },
    fixed: async () => {
      // CF-PRJ-09 (this batch): no propose form is drawn on a project no longer worked; the server still refuses
      await expect(page.getByRole('button', { name: 'Propose it' })).toHaveCount(0);
      const res = await api(userOf(tenant, 'manager')).post<{ message: string }>(`/api/v1/design-build/selections/projects/${p.id}`, {
        roomLabel: 'Pantry',
        itemName: 'Pantry bench, solid ash',
        unitPricePaise: '640000',
        quantity: 1,
        leadTimeWeeks: 6,
      });
      expect(res.status).toBe(409);
      expect(res.body.message).toBe(`${p.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`);
      expect(await rows()).toBe(0);
    },
  });
});

test('T-PROJ-081 · A drawing revision is issued on a lost project', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'lost');
  const page = await as('manager');
  await open(page, `/projects/${p.id}/drawings`);
  await expect(banner(page).locator('strong.t')).toHaveText('Lost · final');
  const rows = async (): Promise<number> =>
    Number(await db.value(`SELECT count(*)::int FROM projects.gfc_drawings WHERE project_id = $1 AND drawing_no = 'A-101'`, [p.id]));
  await expectNotThrottled(page);
  await bug(['CF-PRJ-09', 'RPT-D-20'], {
    symptom: async () => {
      // the presses live here: once the defects are closed no form is drawn to press
      const form = page.locator('main form').filter({ has: page.getByRole('button', { name: 'Issue revision' }) });
      await formHydrated(field(form, 'drawingNo'));
      await field(form, 'drawingNo').fill('A-101');
      await field(form, 'title').fill('Reflected ceiling plan, 7th floor');
      await field(form, 'revision').fill('Rev B');
      await form.getByRole('button', { name: 'Issue revision' }).click();
      await waitAnswered(page, form);
      await expect(success(form)).toHaveText('A-101 Rev B issued. Any previous active revision of the same number was superseded in the same transaction.');
      expect(await rows()).toBe(1);
      await page.reload();
      await expect(page.locator('main').getByText('Reflected ceiling plan, 7th floor', { exact: true })).toHaveCount(1);
    },
    fixed: async () => {
      // CF-PRJ-09: no revision form is drawn on a project no longer worked, and the empty register says why there is none;
      // the server still refuses the issue, and nothing is stored. Plan deviation: the plan says "refused with the banner's
      // words"; this asserts the guard's (`ProjectReadOnly`, services/projects/src/application/project-guard.ts), which is
      // what the server refuses with. The banner's own text is a different sentence
      await expect(page.getByRole('button', { name: 'Issue revision' })).toHaveCount(0);
      await expect(page.locator('main').getByText('No drawing was issued, and none can be issued now.', { exact: true })).toHaveCount(1);
      const res = await api(userOf(tenant, 'manager')).post<{ message: string }>(`/api/v1/projects/${p.id}/drawings`, {
        projectId: p.id,
        drawingNo: 'A-101',
        title: 'Reflected ceiling plan, 7th floor',
        revision: 'Rev B',
      });
      expect(res.status).toBe(409);
      expect(res.body.message).toBe(`${p.code} is lost and final: nothing on it can be raised or changed.`);
      expect(await rows()).toBe(0);
    },
  });
});
