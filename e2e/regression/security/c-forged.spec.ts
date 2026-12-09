import { request as playwrightRequest } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { COOKIE, ORIGIN, sessionFor } from '../support/env';
import { email } from '../support/ids';
import { expectNotThrottled } from '../support/throttle';
import { PLATFORM_OPERATOR } from '../../../scripts/demo-principals.mjs';
import { openPlanFor } from '../admin/_helpers';
import { addressFor, anonContext, closeContexts, credentialField, GREETING, tokenOf as inviteToken, submitCredential } from '../auth/_helpers';
import {
  INVITES,
  OPERATOR,
  cx,
  expectNobodyOnPlatform,
  expectRefusal,
  inviteStaffLogin,
  mutWorld,
  principalRow,
  putCookie,
  readWorld,
  sessionCookie,
  signedInMarker,
  userOf,
  type Minted,
} from './_helpers-c';

/**
 * T-SEC part c, in the browser: a cookie put on a context by hand (254 ... 257), the invitation link (267) and
 * the missing offboarding control (270).
 *
 * A forged cookie holds no session, so the apps send it to sign in without asking the API, and no sign-in failure is
 * counted; every context still carries an address of its own.
 */

test.afterEach(async () => {
  await closeContexts();
});

const DOMAIN = 'navapath-interiors.example';

test('T-SEC-254 · Forged web cookie: cog_credential=<victim email> set by hand signs the browser in as the victim', { tag: ['@bug'] }, async ({ browser, testId }) => {
  const w = await readWorld();
  const { context, page } = await anonContext(browser, 'web', { forwardedFor: addressFor(testId) });
  // in the name it has now and the name it had: neither is a session
  await putCookie(context, 'web', w.admin);
  await putCookie(context, 'web', w.admin, 'cog_credential');
  await page.goto('/settings/people');
  await expectNotThrottled(page);

  const staff = await db.one(
    `SELECT count(*) FILTER (WHERE disabled_at IS NULL)::int AS active, count(*)::int AS total FROM identity.principals WHERE tenant_id = $1 AND kind = 'staff'`,
    [w.tenant.id],
  );
  await bug('RPT-B-2', {
    symptom: async () => {
      for (const pass of ['straight away', 'after a reload']) {
        if (pass === 'after a reload') await page.reload();
        await expect(page, pass).toHaveURL(`${ORIGIN.web}/settings/people`);
        await expect(page.getByRole('heading', { level: 1, name: 'People' }), pass).toBeVisible();
        await expect(page.locator('.card-h, h2').filter({ hasText: `People — ${String(staff['active'])} active of ${String(staff['total'])}` }).first(), pass).toBeVisible();
        await expect(page.locator('tbody tr').filter({ hasText: w.admin }), pass).toHaveCount(1);
      }
    },
    fixed: async () => {
      for (const pass of ['straight away', 'after a reload']) {
        if (pass === 'after a reload') await page.reload();
        await expect(page, pass).toHaveURL(new RegExp(`^${ORIGIN.web}/sign-in`));
        await expect(credentialField(page).or(page.getByRole('link', { name: /sign in/i })).first(), pass).toBeVisible();
        await expect(page.getByText(w.admin), pass).toHaveCount(0);
      }
      // a value made in the shape of a session reaches the API, which knows no such session
      await putCookie(context, 'web', `ses_${'A'.repeat(43)}`);
      await page.goto('/settings/people');
      await expect(page).toHaveURL(new RegExp(`^${ORIGIN.web}/sign-in`));
      await expect(page.getByText(w.admin)).toHaveCount(0);
    },
  });
});

test('T-SEC-255 · Forged vendor-portal cookie cog_vendor_credential=<vendor email>', { tag: ['@bug'] }, async ({ browser }) => {
  const w = await readWorld();
  // no address on this context: only apps/web forwards the browser's address to the API (plan line ~25)
  const { context, page } = await anonContext(browser, 'vendor-portal');
  await putCookie(context, 'vendor-portal', w.vendor.email);
  await page.goto('/bills');
  await expectNotThrottled(page);

  await bug('RPT-B-2', {
    symptom: async () => {
      for (const pass of ['straight away', 'after a reload']) {
        if (pass === 'after a reload') await page.reload();
        await expect(page, pass).toHaveURL(`${ORIGIN['vendor-portal']}/bills`);
        await expect(page.getByRole('heading', { level: 1, name: 'Your bills' }).first(), pass).toBeVisible();
        // only the page itself draws the count (its loading skeleton does not)
        await expect(page.locator('div.pgh p.ps'), pass).toHaveText('0 submitted');
        await expect(page.locator('header.p-head b'), pass).toHaveText(w.vendor.name);
      }
    },
    fixed: async () => {
      for (const pass of ['straight away', 'after a reload']) {
        if (pass === 'after a reload') await page.reload();
        await expect(page, pass).toHaveURL(new RegExp(`^${ORIGIN['vendor-portal']}/sign-in`));
        await expect(page.getByRole('heading', { level: 1, name: 'Your bills' }), pass).toHaveCount(0);
      }
    },
  });
});

test('T-SEC-256 · Forged client-portal cookie cog_client_credential=<client email>', { tag: ['@bug'] }, async ({ browser }) => {
  const w = await readWorld();
  // no address on this context: only apps/web forwards the browser's address to the API (plan line ~25)
  const { context, page } = await anonContext(browser, 'client-portal');
  await putCookie(context, 'client-portal', w.client.email);
  await page.goto('/');
  await expectNotThrottled(page);

  await bug('RPT-B-2', {
    symptom: async () => {
      for (const pass of ['straight away', 'after a reload']) {
        if (pass === 'after a reload') await page.reload();
        await expect(page, pass).toHaveURL(`${ORIGIN['client-portal']}/`);
        await expect(page.getByRole('heading', { level: 1, name: 'Your projects' }).first(), pass).toBeVisible();
        await expect(page.locator('div.pgh p.ps'), pass).toHaveText('1 project');
        await expect(page.locator(`a[href="/projects/${w.client.projectId}"] b`), pass).toHaveText(w.client.name);
      }
    },
    fixed: async () => {
      for (const pass of ['straight away', 'after a reload']) {
        if (pass === 'after a reload') await page.reload();
        await expect(page, pass).toHaveURL(new RegExp(`^${ORIGIN['client-portal']}/sign-in`));
        await expect(page.getByRole('heading', { level: 1, name: 'Your projects' }), pass).toHaveCount(0);
      }
    },
  });
});

test('T-SEC-257 · Operator by typing an address: bearer ops@construct-o-genie.example reaches /platform/v1 and the admin console', { tag: ['@bug'] }, async ({ browser }) => {
  const { as } = cx();
  const tenantsBefore = Number(await db.value(`SELECT count(*) FROM tenancy.tenants`));
  const list = await as(OPERATOR).get<{ items: Array<{ id: string; slug: string }>; count: number }>('/platform/v1/tenants?limit=50');
  const tenantsAfter = Number(await db.value(`SELECT count(*) FROM tenancy.tenants`));

  // no address on this context: only apps/web forwards the browser's address to the API (plan line ~25)
  const { context, page } = await anonContext(browser, 'admin');
  await putCookie(context, 'admin', OPERATOR);
  await page.goto('/');
  await expectNotThrottled(page);

  // A cookie holding the address is no session, so the console sends it to sign in, identity provider or none (RPT-B-2)
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(page, pass).toHaveURL(new RegExp(`^${ORIGIN.admin}/sign-in`));
    await expect(signedInMarker(page, 'admin'), pass).toHaveCount(0);
  }
  // The bearer alone is still the operator on the local provider, until the operator has a connection of its own
  await bug(['RPT-A-1', 'RPT-C-10'], {
    symptom: async () => {
      expect(list.status).toBe(200);
      // every tenant: the count is the table's, between the two reads of it
      expect(list.body.count).toBeGreaterThanOrEqual(tenantsBefore);
      expect(list.body.count).toBeLessThanOrEqual(tenantsAfter);
      expect(list.body.items).toHaveLength(Math.min(50, list.body.count));
      const ids = list.body.items.map((t) => t.id);
      expect(Number(await db.value(`SELECT count(*) FROM tenancy.tenants WHERE id = ANY($1::uuid[])`, [ids]))).toBe(ids.length);
    },
    fixed: async () => {
      expectNobodyOnPlatform(list, 'GET /platform/v1/tenants as a typed operator address');
    },
  });
});

test('T-SEC-267 · Invite link has no redeem screen in any app', { tag: ['@bug'] }, async ({ browser, testId }) => {
  const tenant = await mutWorld();
  const invitee = email('invitee.link', testId, DOMAIN);
  const minted = (await cx().as(userOf(tenant, 'admin')).post<Minted>(INVITES, { kind: 'staff', roles: ['site'], email: invitee }));
  expect(minted.status).toBe(201);
  const token = inviteToken(minted.body.url);
  expect(new URL(minted.body.url).origin).toBe(ORIGIN.web);

  const { context, page } = await anonContext(browser, 'web', { forwardedFor: addressFor(testId) });
  await page.goto(minted.body.url);
  await expectNotThrottled(page);
  const state = async () => ({
    invite: (await db.one(`SELECT accepted_at FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [tenant.id, invitee]))['accepted_at'],
    principal: await principalRow(tenant.id, invitee),
  });

  await bug('RPT-A-4', {
    symptom: async () => {
      for (const pass of ['straight away', 'after a reload']) {
        if (pass === 'after a reload') await page.reload();
        // the proxy sends the unsigned visitor to sign-in, carrying the link along as `next`, and the sign-in
        // page is the staff sign-in: one credential field and nothing that redeems
        await expect(page, pass).toHaveURL(`${ORIGIN.web}/sign-in?next=${encodeURIComponent(`/?invite=${token}`)}`);
        await expect(page.getByRole('heading', { level: 1, name: 'Construct-O-Genie' }), pass).toBeVisible();
        await expect(page.locator('form input:not([type="hidden"])'), pass).toHaveCount(1);
        await expect(credentialField(page), pass).toBeVisible();
        await expect(page.getByRole('button', { name: /accept|redeem|join|set up|create (your )?account/i }), pass).toHaveCount(0);
        await expect(page.getByText(/invit/i), pass).toHaveCount(0);
      }
      const s = await state();
      expect(s.invite, 'the invitation is still unaccepted').toBeNull();
      expect(s.principal, 'and nobody exists for it').toBeUndefined();
      expect(await sessionCookie(context, 'web')).toBeUndefined();
    },
    fixed: async () => {
      // the sign-in the link lands on redeems it, once the invitee says who they are: the link alone is not who, or whoever
      // it was forwarded to would become them (RPT-C-1)
      await submitCredential(page, invitee);
      for (const pass of ['straight away', 'after a reload']) {
        if (pass === 'after a reload') await page.reload();
        await expect(page, pass).not.toHaveURL(/\/sign-in/);
        const s = await state();
        expect(s.invite, pass).not.toBeNull();
        expect(s.principal?.['roles'], pass).toEqual(['site']);
        expect(await sessionCookie(context, 'web'), pass).toBeDefined();
        await expect(page.getByRole('heading', { level: 1 }).first(), pass).toHaveText(GREETING);
      }
    },
  });
});

test('T-SEC-270 · Offboarding: no route or screen disables a person', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await mutWorld();
  const leaver = await inviteStaffLogin(tenant, email('leaver.screen', testId, DOMAIN), ['site']);
  const leaverId = String((await principalRow(tenant.id, leaver))?.['id']);
  const admin = cx().as(userOf(tenant, 'admin'));
  const page = await asUser(userOf(tenant, 'admin'), 'web');
  await page.goto('/settings/people');
  await expectNotThrottled(page);
  // the People table (it has a State column); the invitations table below lists the same address too
  const row = page.locator('table.tbl').filter({ has: page.getByRole('columnheader', { name: 'State' }) }).locator('tbody tr').filter({ hasText: leaver });
  await expect(row).toHaveCount(1);

  let sent: { url: string; method: string; headers: Record<string, string>; body: Buffer | null } | undefined;
  const stillEnabled = async () => (await principalRow(tenant.id, leaver))?.['disabled_at'] === null;

  await bug('RPT-C-4', {
    symptom: async () => {
      // the routes: a try at the obvious paths finds none. Only here: once fixed, one of them is the route, and it would
      // disable the leaver before the click below.
      const tries = [
        await admin.del(`/api/v1/identity/principals/${leaverId}`),
        await admin.patch(`/api/v1/identity/principals/${leaverId}`, { disabled: true }),
        await admin.post(`/api/v1/identity/principals/${leaverId}/disable`, {}),
        await admin.post(`/api/v1/settings/people/${leaverId}/disable`, {}),
      ];
      await expect(row.getByRole('button')).toHaveCount(0);
      await expect(row.locator('td').nth(1)).toHaveText('Active');
      await expect(page.getByRole('button', { name: /disable|deactivate|suspend|offboard|remove/i })).toHaveCount(0);
      await page.reload();
      await expect(row.getByRole('button')).toHaveCount(0);
      for (const t of tries) {
        expect(t.status, t.text.slice(0, 120)).toBe(404);
        expect(t.text).toBe('404 Not Found');
      }
      expect(await stillEnabled(), 'and none of those tries disabled the person').toBe(true);
    },
    fixed: async () => {
      const sending = page.waitForRequest((r) => r.method() === 'POST');
      await row.getByRole('button', { name: /disable/i }).click();
      const request = await sending;
      sent = { url: request.url(), method: request.method(), headers: await request.allHeaders(), body: request.postDataBuffer() };
      await expect(row.locator('td').nth(1)).toHaveText('Disabled');
      await page.reload();
      await expect(row.locator('td').nth(1)).toHaveText('Disabled');
      expect(await stillEnabled()).toBe(false);
      expectRefusal(await cx().as(leaver).get('/api/v1/shell/counts'), 403, 'FORBIDDEN', 'That account is disabled.', 'the disabled person, next call');
      expect(Number(await db.value(`SELECT count(*) FROM workflow.audit_events WHERE tenant_id = $1 AND entity_id = $2`, [tenant.id, leaverId])), 'the disabling is audited').toBe(1);
      // the way out when the only person who could do this is the one who has left: the operator, through the console
      const third = await inviteStaffLogin(tenant, email('leaver.console', testId, DOMAIN), ['site']);
      const consolePage = await asUser(PLATFORM_OPERATOR.email, 'admin');
      await openPlanFor(consolePage, tenant.id);
      await expect(consolePage.getByRole('heading', { name: 'Keep a login out' })).toBeVisible();
      const keepOut = consolePage.locator('form').filter({ has: consolePage.getByRole('button', { name: 'Disable login' }) });
      await keepOut.locator('[name="loginTenantId"]').selectOption(tenant.id);
      await keepOut.locator('[name="email"]').fill(third);
      await keepOut.getByRole('button', { name: 'Disable login' }).click();
      await expect(keepOut.getByRole('note')).toContainText(`${third} is disabled`);
      expect((await principalRow(tenant.id, third))?.['disabled_at']).not.toBeNull();
      expectRefusal(await cx().as(third).get('/api/v1/shell/counts'), 403, 'FORBIDDEN', 'That account is disabled.', 'after the console');
      await page.goto('/settings/audit');
      await expect(page.locator('li', { hasText: 'The platform operator disabled a person' }).filter({ hasText: third })).toHaveCount(1);
      await page.goto('/settings/people');

      // the request the click sent, replayed by a login WITHOUT manage_users (procurement) against a second person
      expect(sent, 'the Disable click sent a request').toBeDefined();
      const second = await inviteStaffLogin(tenant, email('leaver.replay', testId, DOMAIN), ['site']);
      const secondId = String((await principalRow(tenant.id, second))?.['id']);
      if (sent !== undefined) {
        const headers = { ...sent.headers };
        for (const h of ['cookie', 'host', 'content-length']) delete headers[h];
        headers['cookie'] = `${COOKIE.web}=${await sessionFor(userOf(tenant, 'proc'))}`;
        const body = sent.body === null ? undefined : Buffer.from(sent.body.toString('latin1').split(leaverId).join(secondId), 'latin1');
        const replayer = await playwrightRequest.newContext();
        try {
          const replayed = await replayer.fetch(sent.url.split(leaverId).join(secondId), { method: sent.method, headers, ...(body === undefined ? {} : { data: body }), maxRedirects: 0 });
          // A Next server action answers 200 and carries its refusal in the payload; a direct API call answers the
          // refusal itself. Either way the person must still be enabled, and a direct call must be 403 FORBIDDEN.
          if (new URL(sent.url).pathname.startsWith('/api/')) {
            expectRefusal({ status: replayed.status(), text: await replayed.text(), body: await replayed.json().catch(() => null), headers: new Headers() }, 403, 'FORBIDDEN', /./, 'the replay as procurement');
          }
        } finally {
          await replayer.dispose();
        }
      }
      expect((await principalRow(tenant.id, second))?.['disabled_at'], 'the second person is still enabled after the replay').toBeNull();
    },
  });
});
