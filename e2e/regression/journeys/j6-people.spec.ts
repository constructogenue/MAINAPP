import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { inviteStaff, type Tenant } from '../support/tenants';
import { readMenu } from '../projects/_helpers';
import { PATH, alertIn, section } from '../settings/_helpers-b';
import { REPORTS, newReportForm, reportsOf, submit, successOf, wide } from '../site/_helpers';
import { followInvitation, inviteThroughPeople } from './_helpers-j5j6j7';
import { PROVISION, addTeamMember, asApi, bugJoint, journeyTenant, open, principalId, projectAt, tokenOf, userOf } from './_helpers';

/**
 * T-JRN-072 to 077: J6, the administrator brings a new person in, in a tenant of its own (`journeyTenant('people')`: the
 * administrator, and a proc login made through the admin's invitation API, as the pool makes its roles). One serial block.
 *
 * Plan deviations written once:
 * - **T-JRN-072's address.** "ritwik.deshpande@<tenant>.example" is `ritwik.deshpande@<tenant slug>.example`.
 * - **T-JRN-073's sign-in** is made from a browser whose `X-Forwarded-For` is an address of its own (`failureContext`), so
 *   the one failed sign-in is charged to a bucket nobody shares.
 * - **T-JRN-076's day.** The plan's "<date>" is a literal past day, 2026-09-30, so the run does not depend on the hour it starts.
 *   The team is added through `POST /api/v1/projects/:id/team` as the administrator (a fixture: the screen is T-PROJ-069's).
 * - **T-JRN-077's fixed branch.** A caller without `manage_users` is refused at the invitation, so there is no login to redeem or
 *   sign in as: the fixed branch asserts the refusal and that no invitation was written. Three IDs bear on the answer (N-07, RPT-B-1 and
 *   RPT-C-1), so by rule 24 today's exact answer is asserted only while all three are open, and only the status, the code and
 *   "nothing written" once any is closed.
 */

test.describe.serial('J6 · the administrator brings a new person in', () => {
  let t: Tenant;
  /** The link on the notice of the Ritwik invitation (T-JRN-072), and his address. */
  let link: string;
  let ritwik: string;
  let kavya: string;

  test.beforeAll(async () => {
    test.setTimeout(PROVISION);
    t = await journeyTenant('people', ['admin']);
    await inviteStaff(asApi(userOf(t, 'admin')), `proc.${t.slug}@regress.example`, ['proc'], 'Procurement');
    ritwik = `ritwik.deshpande@${t.slug}.example`;
    kavya = `kavya.menon@${t.slug}.example`;
  });

  const invite = async (email: string): Promise<Record<string, unknown>> =>
    db.one(`SELECT accepted_at, roles, kind, display_name FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [t.id, email]);
  const principalsWith = async (email: string): Promise<number> =>
    Number(await db.value(`SELECT count(*)::int FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [t.id, email]));

  test('T-JRN-072 · J6.1 The admin invites a staff member', async ({ asUser }) => {
    const page = await asUser(userOf(t, 'admin'));
    link = await inviteThroughPeople(page, ritwik, 'Ritwik Deshpande');

    const stored = await invite(ritwik);
    expect([stored['accepted_at'], stored['roles'], stored['kind'], stored['display_name']]).toEqual([null, [], 'staff', 'Ritwik Deshpande']);

    for (const reloaded of [false, true]) {
      if (reloaded) await page.reload();
      const row = section(page, 'Outstanding invitations').locator('table.tbl tbody tr').filter({ hasText: ritwik });
      await expect(row).toHaveCount(1);
      await expect(row.locator('td').nth(1)).toHaveText('Waiting to be accepted');
      await expect(row.locator('td').nth(3)).toHaveText('none');
    }
    await expectNotThrottled(page);
  });

  test('T-JRN-073 · J6.2 The link cannot be redeemed from any app', { tag: ['@bug'] }, async ({ browser, testId }) => {
    await followInvitation(browser, testId, link, ritwik, async (page, refused, landedOn) => {
      await bug('CF-NEW-03', {
        symptom: async () => {
          expect(landedOn).toMatch(/\/sign-in\?next=/);
          expect(refused).toBe(true);
          expect((await invite(ritwik))['accepted_at']).toBeNull();
          expect(await principalsWith(ritwik)).toBe(0);
        },
        fixed: async () => {
          expect(refused).toBe(false);
          await expect(page.locator('nav.side-nav[aria-label="Main"]')).toBeAttached();
          expect((await invite(ritwik))['accepted_at']).not.toBeNull();
          expect(await principalsWith(ritwik)).toBe(1);
        },
      });
    });
  });

  test('T-JRN-074 · J6.3 No screen gives a person a role', { tag: ['@bug'] }, async ({ asUser }) => {
    const page = await asUser(userOf(t, 'admin'));
    await open(page, PATH.people);
    await expect(page.locator('main header.pgh h1.pt')).toHaveText('People');
    await expect(section(page, 'Outstanding invitations').locator('table.tbl tbody tr').filter({ hasText: ritwik })).toHaveCount(1);
    const notice = page.getByText('Roles are on the Roles & permissions tab for the same reason.');
    await open(page, PATH.roles);
    await expect(page.locator('main header.pgh h1.pt')).toHaveText('Roles');
    await expectNotThrottled(page);
    await bug('CF-MNY-02', {
      symptom: async () => {
        await expect(page.getByRole('combobox', { name: 'Role', exact: true })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Assign role', exact: true })).toHaveCount(0);
        await open(page, PATH.people);
        await expect(notice).toHaveCount(1);
        await expect(page.getByRole('combobox', { name: 'Role', exact: true })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Assign role', exact: true })).toHaveCount(0);
      },
      fixed: async () => {
        // the control T-SET-266 specifies: a select labelled "Role" and a button "Assign role" on the person's row
        await open(page, PATH.people);
        const control = page.getByRole('combobox', { name: 'Role', exact: true }).first();
        await expect(control).toBeVisible();
        await expect(control.locator('option', { hasText: 'Site team' })).toHaveCount(1);
      },
    });
  });

  test('T-JRN-075 · J6.4 Workaround: an API invite with a role, redeemed; his menu matches the role', async ({ asUser }) => {
    const admin = asApi(userOf(t, 'admin'));
    const invited = expectStatus(
      await admin.post<{ url: string }>('/api/v1/identity/invites', { email: kavya, kind: 'staff', roles: ['site'], displayName: 'Kavya Menon' }),
      201,
      'invite Kavya as site',
    );
    expectStatus(await asApi(kavya).post('/invite/v1/accept', { token: tokenOf(invited.url) }), 201, 'redeem Kavya');
    const stored = await db.one(`SELECT roles FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [t.id, kavya]);
    expect(stored['roles']).toEqual(['site']);
    expect((await invite(kavya))['accepted_at']).not.toBeNull();

    const page = await asUser(kavya);
    for (const reloaded of [false, true]) {
      if (reloaded) await page.reload();
      else await open(page, '/');
      // the site role's firm menu (by job since N-06, migration 0124): Today, Approvals and Buying › Orders for the
      // orders due on site, Projects, Site › Daily reports and Measurements & imprest, and no Money ›
      // Bills or Payments (Money holds Client billing only)
      expect(await readMenu(page)).toEqual([
        'Today',
        'Approvals',
        'Projects (All projects, Documents)',
        'Procurement (Orders, Stock)',
        'Site (Daily reports, Measurements & imprest)',
        'Money (Client billing)',
      ]);
    }
    await expectNotThrottled(page);
  });

  test('T-JRN-076 · J6.5 Hand-off: the new site login files a report on her project', async ({ asUser }) => {
    const project = await projectAt(t, { code: 'PPL-01', name: 'Pushpavati Labs fit-out, Whitefield', clientName: 'Pushpavati Labs Private Limited' });
    const kavyaId = await principalId(t, kavya);
    await addTeamMember(t, project.id, kavya, 'Site engineer');

    const page = await asUser(kavya);
    await wide(page);
    await open(page, `${REPORTS}?new=1&project=${project.id}#record`);
    const form = newReportForm(page);
    await expect(form).toBeVisible();
    await formHydrated(form.getByRole('button', { name: 'Record report', exact: true }));
    await form.locator('#projectId').selectOption({ label: `${project.code} — ${project.name}` });
    await form.locator('#reportDate').fill('2026-09-30');
    await form.getByRole('button', { name: 'Add a row', exact: true }).click();
    await form.getByLabel('Row 1 floor', { exact: true }).fill('Ground');
    await form.getByLabel('Row 1 trade', { exact: true }).fill('Carpenter');
    await form.getByLabel('Row 1 count', { exact: true }).fill('5');
    await submit(page, form, 'Record report');
    await expect(successOf(form)).toHaveText('Recorded for 2026-09-30.');
    const stored = await reportsOf(t, project.id);
    expect(stored.map((r) => [r.day, r.createdBy])).toEqual([['2026-09-30', kavyaId]]);

    // People › Team lists her, straight away and after a reload, as she reads it (the plan's "As Kavya"): she is on the
    // team, so N-04 (the Team page says "no such project" to anyone not on it) does not bear on her view
    for (const reloaded of [false, true]) {
      if (reloaded) await page.reload();
      else await open(page, `/projects/${project.id}/team`);
      await expect(page.locator('main header.pgh h1.pt')).toHaveText('Team');
      const row = page.locator('main table tbody tr').filter({ hasText: kavya });
      await expect(row).toHaveCount(1);
      await expect(row.locator('td').nth(1)).toHaveText('Site engineer');
    }
    await expectNotThrottled(page);
  });

  test('T-JRN-077 · J6.6 A proc login can mint an Administrator invitation', { tag: ['@bug'] }, async ({ asUser }) => {
    const proc = `proc.${t.slug}@regress.example`;
    const rogue = `rogue.admin@${t.slug}.example`;
    const res = await asApi(proc).post<{ url?: string; code?: string }>('/api/v1/identity/invites', { email: rogue, kind: 'staff', roles: ['admin'] });
    const rows = await db.many(`SELECT created_by::text AS created_by, roles FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [t.id, rogue]);
    // N-07, RPT-C-1 and RPT-B-1 can each introduce the refusal (rule 24): today's exact answer while all are open; once any
    // closes, the refusal and that nothing was written (the wording waits for the fix)
    const shared = async (): Promise<void> => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(rows).toEqual([]);
    };
    const today = async (): Promise<void> => {
      expect(res.status).toBe(201);
      expect(rows).toEqual([{ created_by: await principalId(t, proc), roles: ['admin'] }]);
      expectStatus(await asApi(rogue).post('/invite/v1/accept', { token: tokenOf(res.body.url ?? '') }), 201, 'redeem the Administrator invitation');
      const made = await db.one(`SELECT roles FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [t.id, rogue]);
      expect(made['roles']).toEqual(['admin']);

      // signed in, the new login has the Administrator's menu and Settings
      const page = await asUser(rogue);
      const real = await asUser(userOf(t, 'admin'));
      await open(page, '/');
      await open(real, '/');
      const menu = await readMenu(page);
      expect(menu).toEqual(await readMenu(real));
      expect(menu).toContain('Approvals');
      await open(page, PATH.people);
      await expect(page.locator('main header.pgh h1.pt')).toHaveText('People');
      await expect(alertIn(page.locator('main'))).toHaveCount(0);
      await expectNotThrottled(page);
    };
    await bugJoint(['N-07', 'RPT-C-1', 'RPT-B-1'], { today, shared });
  });
});
