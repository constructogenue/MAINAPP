import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { api, expectStatus } from '../support/api';
import { db, sqlFixture } from '../support/db';
import { bug } from '../support/known-bugs';
import { email } from '../support/ids';
import { UNREACHABLE, adminApi, card, makeProject, roleId, userOf } from './_helpers-a';

/** T-SET: People in the pooled tenant — the Works on link, disabling, and a failed read. */

test(`T-SET-064 · People: "Works on" links to the project's team`, async ({ tenant, as, testId }) => {
  const project = await makeProject(tenant, testId, 'Indiranagar showroom fit-out');
  const site = await roleId(tenant, 'site');
  expectStatus(
    await adminApi(tenant).post(`/api/v1/projects/${project.id}/team`, { principalId: site, designation: 'Site engineer' }),
    201,
    'add site to the team',
  );
  const page = await as('admin');
  await page.goto('/settings/people');
  const row = card(page, /^People — /).locator('tbody tr', { hasText: userOf(tenant, 'site') });
  await expect(row).toHaveCount(1);
  const link = row.getByRole('link', { name: project.name });
  await expect(link).toHaveAttribute('href', `/projects/${project.id}/team`);
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/team$`));
});

test('T-SET-065 · People: nobody can be disabled', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const page = await as('admin');
  await page.goto('/settings/people');
  const row = card(page, /^People — /).locator('tbody tr', { hasText: userOf(tenant, 'site') });
  await expect(row).toHaveCount(1);
  await expectNotThrottled(page);
  await bug('RPT-C-4', {
    symptom: async () => {
      await expect(row.getByRole('button')).toHaveCount(0);
      await expect(page.getByRole('button', { name: /disable|deactivate|suspend|offboard|remove/i })).toHaveCount(0);
      for (const path of ['/settings', '/settings/roles', '/settings/client-access', '/settings/vendor-access']) {
        await page.goto(path);
        await expect(page.getByRole('button', { name: /disable|deactivate|suspend|offboard/i }), path).toHaveCount(0);
      }
    },
    fixed: async () => {
      // a leaver of the test's own, so the pool's site user is never the one disabled
      const leaver = email('leaver', testId, 'navapath-interiors.example');
      await sqlFixture(
        'no route creates a staff principal without spending the pool invitation budget',
        tenant.id,
        `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, display_name)
         SELECT s.tenant_id, gen_random_uuid(), 'staff', $2, $2, 'Leaving colleague' FROM (SELECT $1::uuid AS tenant_id) s WHERE s.tenant_id = $1`,
        [leaver],
      );
      await page.goto('/settings/people');
      const leaverRow = card(page, /^People — /).locator('tbody tr', { hasText: leaver });
      await leaverRow.getByRole('button', { name: /disable/i }).click();
      await expect(leaverRow.locator('td').nth(1)).toHaveText('Disabled');
      expect(await db.value(`SELECT disabled_at IS NOT NULL FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, leaver])).toBe(true);
      // That the leaver's next request is refused is T-SEC-270's, with a login that can sign in. This one is planted, with no
      // sign-in mapping, so its answer would be 403 whether or not it were disabled.
      await page.reload();
      await expect(leaverRow.locator('td').nth(1)).toHaveText('Disabled');
      // on the trail, and the trail says who: the pool tenant's log is long, so this leaver's own line
      await page.goto('/settings/audit');
      await expect(page.locator('li', { hasText: 'A person was disabled' }).filter({ hasText: leaver })).toHaveCount(1);
      await page.goto('/settings/people');

      // and let back in, on the same row
      await leaverRow.getByRole('button', { name: 'Enable', exact: true }).click();
      await expect(leaverRow.locator('td').nth(1)).toHaveText('Active');
      await page.reload();
      await expect(leaverRow.locator('td').nth(1)).toHaveText('Active');
      expect(await db.value(`SELECT disabled_at IS NULL FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, leaver])).toBe(true);

      // someone holding a power over payments the administrator does not is not the administrator's to disable: the refusal
      // is on the row, and nothing changed
      const director = userOf(tenant, 'director');
      const directorRow = card(page, /^People — /).locator('tbody tr', { hasText: director });
      await directorRow.getByRole('button', { name: 'Disable', exact: true }).click();
      await expect(directorRow.getByText(/above your own/)).toBeVisible();
      await page.reload();
      await expect(directorRow.locator('td').nth(1)).toHaveText('Active');
      expect(await db.value(`SELECT disabled_at IS NULL FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, director])).toBe(true);

      // a client and a vendor login, each on its own screen: no role to give them, but they can be kept out and let back in
      for (const [kind, path] of [['client', '/settings/client-access'], ['vendor', '/settings/vendor-access']] as const) {
        const login = email(`leaving.${kind}`, testId, 'navapath-interiors.example');
        await sqlFixture(
          `no route creates a ${kind} principal without spending the pool invitation budget`,
          tenant.id,
          `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, display_name)
           SELECT s.tenant_id, gen_random_uuid(), '${kind}', $2, $2, 'Leaving ${kind}' FROM (SELECT $1::uuid AS tenant_id) s`,
          [login],
        );
        const disabled = (): Promise<unknown> => db.value(`SELECT disabled_at IS NOT NULL FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, login]);
        await page.goto(path);
        const row = page.locator('tbody tr', { hasText: login });
        await row.getByRole('button', { name: 'Disable', exact: true }).click();
        await expect(row.locator('td').nth(1).locator('.pill')).toHaveText('Disabled');
        await page.reload();
        await expect(row.locator('td').nth(1).locator('.pill')).toHaveText('Disabled');
        expect(await disabled()).toBe(true);
        await row.getByRole('button', { name: 'Enable', exact: true }).click();
        await expect(row.locator('td').nth(1).locator('.pill')).toHaveText('Active');
        await page.reload();
        await expect(row.locator('td').nth(1).locator('.pill')).toHaveText('Active');
        expect(await disabled()).toBe(false);
      }
    },
  });
});

test('T-SET-070 · L7 people: a failed read', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto('/settings/people');
  await expect(page.getByText(UNREACHABLE)).toBeVisible();
  await expect(page.getByText('Nobody yet')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create invitation link' })).toHaveCount(0);
});
