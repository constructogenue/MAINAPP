import { test, expect } from '../support/fixtures';
import { signIn } from '../support/auth';
import { db } from '../support/db';
import { ORIGIN } from '../support/env';
import { email } from '../support/ids';
import { bug } from '../support/known-bugs';
import { freshTenant } from '../support/tenants';
import { NAVAPATH, PATH, formBy, field, mainNav, okIn, section, submitOf, userOf, tid } from './_helpers-b';

/**
 * T-SET-266: the whole invitation, as a customer would do it — invite on People,
 * redeem from the link in a browser with no session, get a role, sign in again.
 *
 * In the `stack` project because redeeming through the sign-in form submits a
 * credential the server rejects today (CF-NEW-03), which spends the web app's
 * shared sign-in failure budget (report C-8). A tenant of its own: the plan's
 * footnote keeps this invitation-heavy row off the pool's invitation budget.
 */

const NOT_AN_ACCOUNT = 'That credential does not resolve to an account here.';

test('T-SET-266 · Invite, redeem, assign a role, sign in, see the menu', { tag: ['@bug'] }, async ({ browser, tenant, asUser, testId }, testInfo) => {
  const own = await freshTenant(testInfo, ['admin']);
  const neha = email('neha', tid(testId), NAVAPATH);

  // 1. On People, invite as Staff
  const admin = await asUser(userOf(own, 'admin'));
  await admin.goto(PATH.people);
  const form = await formBy(section(admin, 'Invite someone'), 'Create invitation link');
  await field(form, 'email').fill(neha);
  await field(form, 'displayName').fill('Neha Kulkarni');
  await field(form, 'kind').selectOption('staff');
  await submitOf(form).click();
  await expect(okIn(form)).toContainText(`staff invitation for ${neha}, valid until `);
  // the notice ends with the link: the web origin, and a 32-byte base64url token (`invite.ts` acceptInput: 32–256)
  const link = ((await okIn(form).textContent()) ?? '').split(' ').pop() ?? '';
  expect(link, 'the notice carries the invitation link').toMatch(/^http:\/\/localhost:3000\/\?invite=[A-Za-z0-9_-]{32,256}$/);
  const invite = async () => db.one(`SELECT accepted_at, roles FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [own.id, neha]);
  expect((await invite())['accepted_at']).toBeNull();

  // 2. Redeem it in the UI: open the link with no session, sign in as the invitee
  const anon = await browser.newContext({ baseURL: ORIGIN.web, timezoneId: 'Asia/Kolkata', locale: 'en-IN' });
  try {
    const visitor = await anon.newPage();
    await visitor.goto(link);
    await expect(visitor).toHaveURL(/\/sign-in\?next=/);
    await visitor.getByLabel('Credential').fill(neha);
    await visitor.getByRole('button', { name: /sign in/i }).click();
    // attached, not visible: a person just redeemed with no role yet has a menu with nothing in it
    await expect(visitor.getByText(NOT_AN_ACCOUNT).or(visitor.locator('nav.side-nav[aria-label="Main"]')).first()).toBeAttached();
    const refused = (await visitor.getByText(NOT_AN_ACCOUNT).count()) > 0;
    const accepted = (await invite())['accepted_at'];

    await bug(['CF-NEW-03', 'CF-MNY-02'], {
      symptom: async () => {
        if (refused) {
          // CF-NEW-03: nothing in the app reads `?invite=` or calls the accept route
          expect(accepted).toBeNull();
          return;
        }
        // CF-MNY-02: redeemed, but entitled to nothing, and nothing assigns a role
        await admin.goto(PATH.people);
        const row = admin.locator('table.tbl tbody tr').filter({ hasText: neha });
        await expect(row).toHaveCount(1);
        await expect(row.locator('td').nth(2)).toHaveText('No role — entitled to nothing');
        await expect(row.locator('select, input[type="checkbox"], button')).toHaveCount(0);
      },
      fixed: async () => {
        expect(refused).toBe(false);
        expect(accepted).not.toBeNull();
        // 3. assign "Site team" on People, in its table: the invitations below list the same address
        await admin.goto(PATH.people);
        const row = admin.locator('table.tbl').filter({ has: admin.getByRole('columnheader', { name: 'State' }) }).locator('tbody tr').filter({ hasText: neha });
        await expect(row).toHaveCount(1);
        // No control assigns a role today (CF-MNY-02). The fix must give the person's row on People a
        // select labelled "Role", offering the roles by their labels, and a button "Assign role".
        await row.getByRole('combobox', { name: 'Role', exact: true }).selectOption({ label: 'Site team' });
        await row.getByRole('button', { name: 'Assign role', exact: true }).click();
        await expect(row.locator('td').nth(2)).toContainText('site');
        const p = await db.one(`SELECT roles FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [own.id, neha]);
        expect(p['roles']).toEqual(['site']);
        // 4. sign in again: the sidebar is the site team's (T-SHELL-023), as the pool's site login sees it
        await anon.clearCookies();
        await signIn(anon, 'web', neha);
        await visitor.goto('/');
        const site = await asUser(userOf(tenant, 'site'));
        await site.goto('/');
        expect(await mainNav(visitor)).toEqual(await mainNav(site));
      },
    });
  } finally {
    await anon.close();
  }
});
