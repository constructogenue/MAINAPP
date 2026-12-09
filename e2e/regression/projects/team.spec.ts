import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import {
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  h1,
  navLink,
  open,
  openSection,
  plantEvening,
  principalId,
  project,
  rawAddTeamMember,
  readMenu,
  teamTable,
  userOf,
} from './_helpers';

/**
 * People › Team (`projects/[projectId]/team/page.tsx`): empty, listed, who may
 * read it, and the API down. Pooled tenant: each row creates its own project.
 */

test('T-PROJ-083 · Team page: empty, for an administrator', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress', { team: false });
  const page = await as('admin');
  await open(page, `/projects/${p.id}`);
  await openSection(page, 'People');
  await navLink(page, 'Team').click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/team$`));
  const empty = page.locator('main .empty');
  await expect(empty.locator('b.es-h')).toHaveText('Nobody is on this project yet');
  // an administrator holds `manage_users`, so the form is below it
  await expect(empty.locator('p').first()).toHaveText('Add the people working on it below. Being on a project does not by itself let anyone add to it.');
  await expectNotThrottled(page);
  await bug('CF-PRJ-14', {
    symptom: async () => {
      await expect(page.locator('main form')).toHaveCount(0);
      await expect(page.locator('main').getByRole('button')).toHaveCount(0);
      await expect(empty.locator('a')).toHaveCount(0);
    },
    fixed: async () => {
      // the control is named: "Add a member" (the Overview card's own label) or "Add a person" (the nav's quick-create)
      const addMember = /^Add a (member|person)$/;
      await expect(page.locator('main').getByRole('button', { name: addMember }).or(page.locator('main').getByRole('link', { name: addMember }))).toHaveCount(1);
    },
  });
});

test('T-PROJ-084 · Team page lists members', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress', { team: false });
  const manager = userOf(tenant, 'manager');
  const site = userOf(tenant, 'site');
  await rawAddTeamMember(tenant, p.id, await principalId(tenant, manager), 'Project manager');
  await rawAddTeamMember(tenant, p.id, await principalId(tenant, site));
  const rows = await db.many(
    `SELECT pr.email, m.designation FROM projects.project_members m JOIN identity.principals pr ON pr.id = m.principal_id
      WHERE m.project_id = $1 ORDER BY m.added_at`,
    [p.id],
  );
  expect(rows.map((r) => r['email'])).toEqual([manager, site]);
  // both members "added" at 20:00 UTC today — 01:30 IST tomorrow — so the UTC and IST days differ (CF-RG-17)
  const days = await plantEvening(tenant.id, 'projects.project_members', 'added_at', 'project_id = $2', [p.id], 0);

  const page = await as('admin');
  await open(page, `/projects/${p.id}/team`);
  const table = teamTable(page);
  // the last head is the Remove column's, named for a screen reader: an administrator holds `manage_users`
  await expect(table.locator('thead th')).toHaveText(['Person', 'On this project', 'Added', 'Actions']);
  await expect(table.locator('tbody tr')).toHaveCount(2);
  const rowOf = (email: string) => table.locator('tbody tr').filter({ has: page.locator('td', { hasText: new RegExp(`^${email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });
  await expect(rowOf(manager).locator('td').nth(1)).toHaveText('Project manager');
  await expect(rowOf(site).locator('td').nth(1)).toHaveText('—');
  // the list is unpaged: a whole list reads "All N" (`Pager`, list.tsx:154)
  await expect(page.locator('main .pager .count')).toHaveText('All 2 members');
  await page.reload();
  await expect(table.locator('tbody tr')).toHaveCount(2);
  // "Added": the page cuts the UTC timestamp (`team/page.tsx:74`, `member.addedAt.slice(0, 10)`)
  await expectNotThrottled(page);
  await bug('CF-RG-17', {
    symptom: async () => {
      for (const email of [manager, site]) await expect(rowOf(email).locator('td').nth(2), email).toHaveText(days.utc);
    },
    fixed: async () => {
      for (const email of [manager, site]) await expect(rowOf(email).locator('td').nth(2), email).toHaveText(days.ist);
    },
  });
});

test('T-PROJ-085 · Team is drawn for proc, then says "no such project"', { tag: ['@bug'] }, async ({ as, apiAs, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  const res = await apiAs('proc').get(`/api/v1/projects/${p.id}/team`);
  expect(res.status).toBe(404);
  const page = await as('proc');
  await open(page, `/projects/${p.id}`);
  const menu = await readMenu(page);
  await expectNotThrottled(page);
  await bug('N-04', {
    symptom: async () => {
      expect(menu.find((m) => m.startsWith('People ('))).toMatch(/^People \(.*\bTeam\b/);
      await openSection(page, 'People');
      await navLink(page, 'Team').click();
      await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/team$`));
      const refusal = page.locator('main .notice.bad[role="alert"]');
      await expect(refusal.locator('strong.t')).toHaveText('Not here');
      await expect(refusal.locator('p').first()).toHaveText('no such project');
    },
    fixed: async () => {
      const drawn = (menu.find((m) => m.startsWith('People (')) ?? '').includes('Team');
      if (drawn) {
        await open(page, `/projects/${p.id}/team`);
        await expect(page.locator('main')).toContainText('You are not on this project');
      }
    },
  });
});

test('T-PROJ-086 · A member who is not an administrator reads the team', async ({ as, apiAs, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress', { team: false });
  const proc = userOf(tenant, 'proc');
  await rawAddTeamMember(tenant, p.id, await principalId(tenant, proc), 'Procurement lead');
  const res = await apiAs('proc').get<{ items: Array<{ email: string }> }>(`/api/v1/projects/${p.id}/team`);
  expect(res.status).toBe(200);
  expect(res.body.items.map((m) => m.email)).toEqual([proc]);
  const page = await as('proc');
  await open(page, `/projects/${p.id}/team`);
  await expect(h1(page)).toHaveText('Team');
  await expect(teamTable(page).locator('tbody tr')).toHaveCount(1);
  await expect(teamTable(page).locator('tbody tr td').nth(0)).toHaveText(proc);
  await expect(teamTable(page).locator('tbody tr td').nth(1)).toHaveText('Procurement lead');
});

test('T-PROJ-088 · Team page with the API down', async ({ asUser, tenant, testId }) => {
  const p = await project(tenant, testId, 'in_progress');
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(`/projects/${p.id}/team`);
  const empty = page.locator('main .empty');
  await expect(empty.locator('b.es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(empty.locator('p').first()).toContainText(UNREACHABLE_BODY);
});
